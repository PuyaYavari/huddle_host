// Commands to clients (host 0004, product decisions 5-6 and 19): the host sends a command with
// the exact commit to fetch; the developer approves it; output streams back; the result, the
// declared files and the developer's reports come back and are kept. Every command is logged.
import { EventEmitter } from "node:events";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import type { ClientMessage } from "@huddle/protocol";
import { git } from "./git.js";
import type { HostExtension } from "./host.js";
import { silentLogger, type Logger } from "./log.js";
import { readShared, resolveCommand } from "./shared.js";
import type { Developer, Store } from "./store.js";

export interface CommandOutcome {
  commandId: number;
  developer: string;
  what: string;
  state: "done" | "declined" | "cancelled";
  exitCode: number | null;
  tail: string;
  files: string[];
  skipped: { path: string; why: string }[];
  reason?: string;
  stashed?: string;
  error?: string;
  builderRequest: number | null;
  askedBy: string;
}

export interface CommandEvents {
  outcome: [outcome: CommandOutcome];
  report: [info: { commandId: number; developer: string; what: string; text: string }];
  decided: [info: { commandId: number; developer: string; what: string; decision: string }];
  /** Held until the developer is on a PC (host 0008 decision 2), or released to it. */
  held: [info: { commandId: number; developerId: number; developer: string; what: string; why: string }];
  released: [info: { commandId: number; developerId: number }];
}

export interface CommandCenterOptions {
  store: Store;
  codebase: string;
  dataDir: string;
  send: (developerId: number, message: Record<string, unknown> & { type: string }) => boolean;
  /** For a developer on the host's own computer: waits for the build queue and holds it (host 0004 decision 11); null otherwise. */
  exclusive?: (developerId: number) => Promise<() => void> | null;
  /** The device a connected developer uses: on a phone, commands wait for their PC (host 0008 decision 2). */
  deviceOf?: (developerId: number) => "pc" | "phone" | null;
  log?: Logger;
  now?: () => Date;
}

type Row = Record<string, unknown>;

export class CommandCenter extends EventEmitter<CommandEvents> implements HostExtension {
  readonly types = ["command.decision", "command.output", "command.report", "command.file", "command.result"];
  private readonly store: Store;
  private readonly codebase: string;
  private readonly dataDir: string;
  private readonly sendTo: CommandCenterOptions["send"];
  private readonly log: Logger;
  private readonly now: () => Date;
  private readonly exclusive: CommandCenterOptions["exclusive"];
  private readonly deviceOf: NonNullable<CommandCenterOptions["deviceOf"]>;
  /** Build-queue holds of commands run on the host's own computer, by command id. */
  private readonly holds = new Map<number, { developerId: number; release: (() => void) | null; cancelled: boolean }>();

  constructor(opts: CommandCenterOptions) {
    super();
    this.store = opts.store;
    this.codebase = opts.codebase;
    this.dataDir = opts.dataDir;
    this.sendTo = opts.send;
    this.log = opts.log ?? silentLogger;
    this.now = opts.now ?? (() => new Date());
    this.exclusive = opts.exclusive;
    this.deviceOf = opts.deviceOf ?? (() => null);
    // Commands that were under way when the host stopped: a late result is still taken. Held ones keep waiting.
    this.store.db.prepare("UPDATE commands SET state = 'lost' WHERE state IN ('sent', 'running') AND waiting_for_pc = 0").run();
  }

  private get db() {
    return this.store.db;
  }

  private iso(): string {
    return this.now().toISOString();
  }

  /** Sends a command to a connected developer; resolves the commit to the host's HEAD if not given. */
  async send(spec: { developer: string; command: string; why: string; askedBy: "lead" | "builder" | "owner"; commit?: string; builderRequest?: number }): Promise<number> {
    const dev = this.store.developerByName(spec.developer);
    if (!dev || dev.revoked) throw new Error(`no developer named ${spec.developer}`);
    const cmd = resolveCommand(this.codebase, spec.command);
    // What the codebase's commands need; the client checks it before running (client 0004 decision 12).
    const requires = readShared(this.codebase).requires;
    let commit = spec.commit;
    if (!commit) {
      const head = await git(this.codebase, ["rev-parse", "HEAD"]);
      if (head.code !== 0) throw new Error(`can't read the host's commit: ${head.out}`);
      commit = head.out.trim();
    }
    if (!/^[0-9a-f]{40}$/.test(commit)) {
      const full = await git(this.codebase, ["rev-parse", "--verify", `${commit}^{commit}`]);
      if (full.code !== 0) throw new Error(`unknown commit ${commit}`);
      commit = full.out.trim();
    }
    const res = this.db
      .prepare(
        `INSERT INTO commands (developer_id, name, run, cwd, files, commit_hash, why, asked_by, builder_request, state, sent_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'sent', ?)`,
      )
      .run(dev.id, cmd.name ?? null, cmd.run, cmd.cwd ?? null, JSON.stringify(cmd.files ?? []), commit, spec.why, spec.askedBy, spec.builderRequest ?? null, this.iso());
    const id = Number(res.lastInsertRowid);
    const message = this.message(this.row(id), requires);
    if (this.deviceOf(dev.id) === "phone") {
      // On the phone: it waits for their PC, whoever asked (host 0008 decision 2).
      this.db.prepare("UPDATE commands SET waiting_for_pc = 1 WHERE id = ?").run(id);
      this.log("info", `command ${id} to ${dev.name}: held until they're on a PC (${cmd.name ?? cmd.run})`);
      this.emit("held", { commandId: id, developerId: dev.id, developer: dev.name, what: cmd.name ?? cmd.run, why: spec.why });
      return id;
    }
    const waitFor = this.exclusive?.(dev.id) ?? null;
    if (waitFor) {
      // On the host's own computer: sent once no build runs, and builds wait until it ends.
      const hold = { developerId: dev.id, release: null as (() => void) | null, cancelled: false };
      this.holds.set(id, hold);
      this.log("info", `command ${id} to ${dev.name} (on the host's computer): waits for the build queue`);
      void waitFor.then((release) => {
        hold.release = release;
        const r = this.row(id);
        if (hold.cancelled || !this.sendTo(dev.id, message)) {
          const error = hold.cancelled ? "cancelled before it was sent" : `${dev.name} isn't connected`;
          this.finish(r, dev, { state: "cancelled", exitCode: null, tail: "", files: [], skipped: [], error });
          return;
        }
        this.log("info", `command ${id} to ${dev.name}: ${cmd.name ?? cmd.run} at ${commit!.slice(0, 7)} (${spec.askedBy}: ${spec.why.slice(0, 80)})`);
      });
      return id;
    }
    const sent = this.sendTo(dev.id, message);
    if (!sent) {
      this.db.prepare("UPDATE commands SET state = 'lost', error = 'not connected' WHERE id = ?").run(id);
      throw new Error(`${dev.name} isn't connected`);
    }
    this.log("info", `command ${id} to ${dev.name}: ${cmd.name ?? cmd.run} at ${commit.slice(0, 7)} (${spec.askedBy}: ${spec.why.slice(0, 80)})`);
    return id;
  }

  /** The message a client runs a command from, built from its row. */
  private message(r: Row, requires = readShared(this.codebase).requires) {
    return {
      type: "command",
      commandId: Number(r.id),
      ...(r.name ? { name: String(r.name) } : {}),
      run: String(r.run),
      ...(r.cwd ? { cwd: String(r.cwd) } : {}),
      files: JSON.parse(String(r.files)) as string[],
      commit: String(r.commit_hash),
      why: String(r.why),
      ...(requires ? { requires } : {}),
    };
  }

  /** Whether a command waits for its developer's PC. */
  isHeld(commandId: number): boolean {
    return Number(this.row(commandId).waiting_for_pc) === 1;
  }

  /** Commands waiting for this developer's PC, oldest first (host 0008 decision 6). */
  heldFor(developerId: number): { commandId: number; what: string; why: string; since: string }[] {
    return (
      this.db.prepare("SELECT * FROM commands WHERE developer_id = ? AND waiting_for_pc = 1 AND state = 'sent' ORDER BY id").all(developerId) as Row[]
    ).map((r) => ({ commandId: Number(r.id), what: this.what(r), why: String(r.why), since: String(r.sent_at) }));
  }

  /** The developer is on a PC now: their held commands go out, oldest first (host 0008 decision 4). */
  releaseFor(developerId: number): number {
    const rows = this.db.prepare("SELECT * FROM commands WHERE developer_id = ? AND waiting_for_pc = 1 AND state = 'sent' ORDER BY id").all(developerId) as Row[];
    let sent = 0;
    for (const r of rows) {
      if (!this.sendTo(developerId, this.message(r))) break;
      this.db.prepare("UPDATE commands SET waiting_for_pc = 0, sent_at = ? WHERE id = ?").run(this.iso(), Number(r.id));
      this.log("info", `command ${String(r.id)} released to ${this.store.developerById(developerId)?.name ?? developerId}: they're on a PC`);
      this.emit("released", { commandId: Number(r.id), developerId });
      sent++;
    }
    return sent;
  }

  cancel(commandId: number): void {
    const hold = this.holds.get(commandId);
    if (hold && !hold.release) {
      hold.cancelled = true; // still waiting for the build queue: never sent
      this.log("info", `command ${commandId} cancelled while waiting for the build queue`);
      return;
    }
    const r = this.row(commandId);
    if (r.state !== "sent" && r.state !== "running") throw new Error(`command ${commandId} isn't running (${String(r.state)})`);
    if (Number(r.waiting_for_pc) === 1) {
      // Never sent: it just stops waiting.
      this.db.prepare("UPDATE commands SET waiting_for_pc = 0 WHERE id = ?").run(commandId);
      this.finish(r, this.store.developerById(Number(r.developer_id))!, { state: "cancelled", exitCode: null, tail: "", files: [], skipped: [], error: "cancelled while waiting for their PC" });
      return;
    }
    this.sendTo(Number(r.developer_id), { type: "command.cancel", commandId });
    this.log("info", `command ${commandId} cancel sent`);
  }

  list(limit = 20): Row[] {
    return this.db.prepare("SELECT id, developer_id, name, run, state, exit_code, sent_at FROM commands ORDER BY id DESC LIMIT ?").all(limit) as Row[];
  }

  private row(commandId: number): Row {
    const r = this.db.prepare("SELECT * FROM commands WHERE id = ?").get(commandId) as Row | undefined;
    if (!r) throw new Error(`no command ${commandId}`);
    return r;
  }

  private folder(commandId: number): string {
    const dir = join(this.dataDir, "commands", String(commandId));
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  private what(r: Row): string {
    return String(r.name ?? r.run);
  }

  handle(developer: Developer, m: ClientMessage): void {
    if (!("commandId" in m)) return;
    const r = this.row(m.commandId);
    if (Number(r.developer_id) !== developer.id) throw new Error(`command ${m.commandId} wasn't sent to you`);
    switch (m.type) {
      case "command.decision": {
        const declined = m.decision === "declined";
        this.db.prepare("UPDATE commands SET decision = ?, reason = ?, state = ?, started_at = ? WHERE id = ?").run(m.decision, m.reason ?? null, declined ? "declined" : "running", declined ? null : this.iso(), m.commandId);
        this.log("info", `command ${m.commandId}: ${developer.name} ${declined ? `declined${m.reason ? ` (${m.reason})` : ""}` : `approved (${m.decision})`}`);
        this.emit("decided", { commandId: m.commandId, developer: developer.name, what: this.what(r), decision: m.decision });
        if (declined) this.finish(r, developer, { state: "declined", exitCode: null, tail: "", files: [], skipped: [], ...(m.reason ? { reason: m.reason } : {}) });
        return;
      }
      case "command.output":
        appendFileSync(join(this.folder(m.commandId), "output.log"), m.chunk);
        return;
      case "command.report":
        this.db.prepare("INSERT INTO command_reports (command_id, text, at) VALUES (?, ?, ?)").run(m.commandId, m.text, this.iso());
        this.log("info", `command ${m.commandId}: ${developer.name} reports: ${m.text.slice(0, 120)}`);
        this.emit("report", { commandId: m.commandId, developer: developer.name, what: this.what(r), text: m.text });
        return;
      case "command.file": {
        const safe = normalize(m.path).replace(/^(\.\.[\\/])+/, "").replace(/^[\\/]+/, "").replace(/:/g, "_");
        const target = join(this.folder(m.commandId), "files", safe);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, Buffer.from(m.data, "base64"));
        const got = JSON.parse(String(r.files_received ?? "[]")) as string[];
        got.push(target);
        this.db.prepare("UPDATE commands SET files_received = ? WHERE id = ?").run(JSON.stringify(got), m.commandId);
        return;
      }
      case "command.result": {
        const files = JSON.parse(String(r.files_received ?? "[]")) as string[];
        const cancelled = m.error === "cancelled";
        this.finish(r, developer, {
          state: cancelled ? "cancelled" : "done",
          exitCode: m.exitCode,
          tail: m.tail,
          files,
          skipped: m.skipped,
          ...(m.stashed ? { stashed: m.stashed } : {}),
          ...(m.error ? { error: m.error } : {}),
        });
        return;
      }
    }
  }

  private finish(r: Row, developer: Developer, o: Omit<CommandOutcome, "commandId" | "developer" | "what" | "builderRequest" | "askedBy">): void {
    const id = Number(r.id);
    this.holds.get(id)?.release?.();
    this.holds.delete(id);
    this.db
      .prepare("UPDATE commands SET state = ?, ended_at = ?, exit_code = ?, tail = ?, stashed = ?, error = ? WHERE id = ?")
      .run(o.state, this.iso(), o.exitCode, o.tail, o.stashed ?? null, o.error ?? null, id);
    if (o.state !== "declined") this.log("info", `command ${id} ended: exit ${o.exitCode ?? "-"}${o.error ? `, ${o.error}` : ""}; ${o.files.length} file(s)`);
    this.emit("outcome", {
      commandId: id,
      developer: developer.name,
      what: this.what(r),
      builderRequest: r.builder_request == null ? null : Number(r.builder_request),
      askedBy: String(r.asked_by),
      ...o,
    });
  }

  /** A developer on the host's computer went offline: their commands stop holding the build queue. */
  developerGone(developerId: number): void {
    for (const h of this.holds.values()) if (h.developerId === developerId && h.release) h.release();
  }

  /** The outcome in words, for the lead or the builder. */
  static describe(o: CommandOutcome, outputDir: string): string {
    if (o.state === "declined") return `${o.developer} declined command ${o.commandId} (${o.what})${o.reason ? `: ${o.reason}` : ""}.`;
    const tail = o.tail.split(/\r?\n/).slice(-40).join("\n");
    return [
      `Command ${o.commandId} (${o.what}) on ${o.developer}'s machine ${o.state === "cancelled" ? "was cancelled" : `ended with exit code ${o.exitCode ?? "none"}`}${o.error && o.state !== "cancelled" ? ` (${o.error})` : ""}.`,
      o.stashed ? `Their local changes were put aside first: ${o.stashed}.` : "",
      o.files.length ? `Files received: ${o.files.join(", ")}` : "",
      o.skipped.length ? `Not sent: ${o.skipped.map((s) => `${s.path} (${s.why})`).join(", ")}` : "",
      `Full output: ${join(outputDir, "commands", String(o.commandId), "output.log")}`,
      `Last lines:\n${tail}`,
    ]
      .filter(Boolean)
      .join("\n");
  }
}
