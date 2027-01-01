// The host's build queue (host 0004 decision 7, product decision 18): builds and tests run one
// at a time in the host's clone, first in first out. The lead and the builder queue jobs; the
// owner sees the queue and can cancel a job.
import { spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { TAIL_LINES, type ClientMessage } from "@huddle/protocol";
import type { HostExtension } from "./host.js";
import { silentLogger, type Logger } from "./log.js";
import { resolveCommand } from "./shared.js";
import type { Developer, Store } from "./store.js";

export interface JobResult {
  jobId: number;
  what: string;
  state: "done" | "cancelled";
  exitCode: number | null;
  tail: string;
  log: string;
}

type Row = Record<string, unknown>;

/** Kills a process and its children (gradle forks; Windows needs taskkill). */
export function killTree(child: ChildProcess): void {
  if (child.pid === undefined || child.exitCode !== null) return;
  if (process.platform === "win32") spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
  else child.kill("SIGTERM");
}

/** Keeps the last `n` lines of a stream. */
export class Tail {
  private lines: string[] = [];
  private partial = "";
  constructor(private readonly n = TAIL_LINES) {}
  push(chunk: string): void {
    const parts = (this.partial + chunk).split(/\r?\n/);
    this.partial = parts.pop() ?? "";
    this.lines.push(...parts);
    if (this.lines.length > this.n) this.lines.splice(0, this.lines.length - this.n);
  }
  toString(): string {
    return [...this.lines, ...(this.partial ? [this.partial] : [])].slice(-this.n).join("\n");
  }
}

export class BuildQueue implements HostExtension {
  readonly types = ["jobs.list", "job.cancel"];
  readonly ownerOnly = ["jobs.list", "job.cancel"];
  private running: { id: number; child: ChildProcess } | null = null;
  private waiters = new Map<number, (r: JobResult) => void>();
  /** Holds by commands on the host's own computer: no job runs while one is held (host 0004 decision 11). */
  private held = false;
  private holdWaiters: (() => void)[] = [];
  /** Finishing before the host stops (host 0007 decision 1): no new job starts. */
  private finishing: (() => void) | null = null;

  constructor(
    private readonly opts: { store: Store; codebase: string; dataDir: string; log?: Logger; now?: () => Date; onDone?: (r: JobResult & { queuedBy: string }) => void },
  ) {
    this.db.prepare("UPDATE build_jobs SET state = 'cancelled', cancelled_by = 'host restarted' WHERE state IN ('waiting', 'running')").run();
  }

  private get db() {
    return this.opts.store.db;
  }

  private get log(): Logger {
    return this.opts.log ?? silentLogger;
  }

  private iso(): string {
    return (this.opts.now ?? (() => new Date()))().toISOString();
  }

  /** Queues a job; `done` resolves when it has run (or was cancelled). */
  queue(queuedBy: "lead" | "builder", command: string): { jobId: number; position: number; done: Promise<JobResult> } {
    const cmd = resolveCommand(this.opts.codebase, command);
    const what = cmd.name ?? cmd.run;
    const res = this.db
      .prepare("INSERT INTO build_jobs (queued_by, what, run, cwd, state, queued_at) VALUES (?, ?, ?, ?, 'waiting', ?)")
      .run(queuedBy, what, cmd.run, cmd.cwd ?? null, this.iso());
    const jobId = Number(res.lastInsertRowid);
    const position = Number((this.db.prepare("SELECT COUNT(*) AS n FROM build_jobs WHERE state IN ('waiting', 'running') AND id < ?").get(jobId) as Row).n);
    const done = new Promise<JobResult>((r) => this.waiters.set(jobId, r));
    this.log("info", `job ${jobId} queued by the ${queuedBy}: ${what}${position ? ` (${position} ahead)` : ""}`);
    this.next();
    return { jobId, position, done };
  }

  list(): { id: number; queuedBy: "lead" | "builder"; what: string; state: "waiting" | "running" | "done" | "cancelled"; queuedAt: string; exitCode: number | null; tail?: string }[] {
    return (this.db.prepare("SELECT * FROM build_jobs ORDER BY id DESC LIMIT 30").all() as Row[]).reverse().map((r) => ({
      id: Number(r.id),
      queuedBy: r.queued_by as "lead" | "builder",
      what: String(r.what),
      state: r.state as "waiting" | "running" | "done" | "cancelled",
      queuedAt: String(r.queued_at),
      exitCode: r.exit_code == null ? null : Number(r.exit_code),
      ...(r.tail ? { tail: lastLines(String(r.tail)) } : {}),
    }));
  }

  cancel(jobId: number, by: string): void {
    const r = this.db.prepare("SELECT * FROM build_jobs WHERE id = ?").get(jobId) as Row | undefined;
    if (!r) throw new Error(`no job ${jobId}`);
    if (r.state === "waiting") {
      this.db.prepare("UPDATE build_jobs SET state = 'cancelled', cancelled_by = ?, ended_at = ? WHERE id = ?").run(by, this.iso(), jobId);
      this.log("info", `job ${jobId} cancelled by ${by} before it ran`);
      this.settle({ jobId, what: String(r.what), state: "cancelled", exitCode: null, tail: "", log: this.logFile(jobId) }, String(r.queued_by));
    } else if (r.state === "running" && this.running?.id === jobId) {
      this.db.prepare("UPDATE build_jobs SET cancelled_by = ? WHERE id = ?").run(by, jobId);
      killTree(this.running.child);
    } else throw new Error(`job ${jobId} has already ${String(r.state) === "done" ? "run" : "been cancelled"}`);
  }

  handle(developer: Developer, m: ClientMessage) {
    if (m.type === "jobs.list") return { type: "jobs" as const, jobs: this.list() };
    if (m.type === "job.cancel") this.cancel(m.jobId, developer.name);
    return undefined;
  }

  private logFile(jobId: number): string {
    const dir = join(this.opts.dataDir, "jobs");
    mkdirSync(dir, { recursive: true });
    return join(dir, `${jobId}.log`);
  }

  private settle(r: JobResult, queuedBy: string): void {
    this.waiters.get(r.jobId)?.(r);
    this.waiters.delete(r.jobId);
    this.opts.onDone?.({ ...r, queuedBy });
  }

  private next(): void {
    if (this.finishing && !this.running) return this.finishing();
    if (this.running || this.held || this.finishing) return;
    const holder = this.holdWaiters.shift();
    if (holder) return holder();
    const r = this.db.prepare("SELECT * FROM build_jobs WHERE state = 'waiting' ORDER BY id LIMIT 1").get() as Row | undefined;
    if (!r) return;
    const jobId = Number(r.id);
    const file = this.logFile(jobId);
    const tail = new Tail();
    this.db.prepare("UPDATE build_jobs SET state = 'running', started_at = ? WHERE id = ?").run(this.iso(), jobId);
    this.log("info", `job ${jobId} running: ${String(r.run)}`);
    const child = spawn(String(r.run), { cwd: resolve(this.opts.codebase, String(r.cwd ?? ".")), shell: true, windowsHide: true, env: process.env });
    this.running = { id: jobId, child };
    const out = (d: Buffer) => {
      const s = d.toString();
      tail.push(s);
      appendFileSync(file, s);
    };
    child.stdout?.on("data", out);
    child.stderr?.on("data", out);
    const end = (exitCode: number | null, error?: string) => {
      if (this.running?.id !== jobId) return;
      this.running = null;
      if (error) tail.push(`\n${error}\n`);
      const row = this.db.prepare("SELECT cancelled_by FROM build_jobs WHERE id = ?").get(jobId) as Row;
      const cancelled = row.cancelled_by != null;
      this.db.prepare("UPDATE build_jobs SET state = ?, ended_at = ?, exit_code = ?, tail = ? WHERE id = ?").run(cancelled ? "cancelled" : "done", this.iso(), exitCode, tail.toString(), jobId);
      this.log("info", `job ${jobId} ${cancelled ? `cancelled by ${String(row.cancelled_by)}` : `ended with exit code ${exitCode}`}`);
      this.settle({ jobId, what: String(r.what), state: cancelled ? "cancelled" : "done", exitCode, tail: tail.toString(), log: file }, String(r.queued_by));
      this.next();
    };
    child.on("error", (e) => end(null, `couldn't start: ${e.message}`));
    child.on("close", (code) => end(code));
  }

  /**
   * Waits until no job runs, then keeps jobs from starting until the returned release is called:
   * a command run in the codebase itself never shares the folder with a build (host 0004 decision 11).
   */
  hold(): Promise<() => void> {
    return new Promise((resolveHold) => {
      const grant = () => {
        this.held = true;
        let released = false;
        resolveHold(() => {
          if (released) return;
          released = true;
          this.held = false;
          this.next();
        });
      };
      if (!this.running && !this.held) grant();
      else this.holdWaiters.push(grant);
    });
  }

  /** Whether a job is running now. */
  get busy(): boolean {
    return this.running !== null;
  }

  /** Starts no new job and resolves once the running one has ended; waiting jobs stay queued (host 0007 decision 1). */
  finish(): Promise<void> {
    return new Promise((done) => {
      this.finishing = done;
      if (!this.running) done();
    });
  }

  /** Stops a running job (host shutdown). */
  stop(): void {
    if (this.running) killTree(this.running.child);
  }
}

/** The end of a job's output for the owner's Build tab: the last 60 lines, at most 8000 characters. */
export function lastLines(text: string, lines = 60, max = 8000): string {
  const end = text.replace(/\s+$/, "").split(/\r?\n/).slice(-lines).join("\n");
  return end.length > max ? end.slice(-max) : end;
}
