// The Claude side of the host (host feature 0003): one lead session woken by events, and
// one builder at a time. The lead owns the docs and runs every discussion through the
// desk; the builder owns the code, asks the lead and waits, and ends when a developer
// confirms its feature. Usage limits pause the host until they reset.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { AgentRunner, Role, ToolDef, Turn, TurnResult } from "./agent.js";
import { CommandCenter } from "./commands.js";
import type { BuildQueue, JobResult } from "./jobs.js";
import type { Recommendations } from "./recommendations.js";
import type { Desk, Option } from "./desk.js";
import { changedFiles, commitOwn, heads, isLocalOnly, pullIfTracking } from "./git.js";
import type { Host } from "./host.js";
import { silentLogger, type Logger } from "./log.js";
import { guard } from "./ownership.js";
import type { Planning, Priority } from "./planning.js";
import type { Store } from "./store.js";
import type { AgentActivity } from "./activity.js";
import { SETUP_INSTRUCTIONS, type ProjectSetup } from "./setup.js";

export interface CoordinatorOptions {
  store: Store;
  desk: Desk;
  host: Host;
  runner: AgentRunner;
  codebase: string;
  log?: Logger;
  /** Events arriving within this time share one lead turn (decision 1). */
  debounceMs?: number;
  /** Start a fresh lead when its context passes this many tokens (decision 11). */
  leadContextLimit?: number;
  /** When a limit gives no reset time, try again after this long. */
  limitRetryMs?: number;
  now?: () => Date;
  /** Host 0004: commands to clients, the build queue, recommended changes, and where their files go. */
  commands?: CommandCenter;
  jobs?: BuildQueue;
  recommendations?: Recommendations;
  dataDir?: string;
  /** Host 0006: the feature overview, planning topics, proposals and plan history. */
  planning?: Planning;
  /** How often to look for others' changes upstream while the lead is idle (host 0006 decision 10); 0 turns it off. */
  upstreamCheckMs?: number;
  /** Behind the hub (host 0007): the builder can be switched off per project (product 0004 decision 19). */
  builder?: boolean;
  /** Each finished turn's usage (product 0004 decision 17). */
  onUsage?: (u: { tokensIn: number; tokensOut: number; cost: number }) => void;
  /** This host's lead or builder hit the usage limit (until: ms since the epoch). */
  onLimit?: (reason: string, until: number) => void;
  /** Host 0009: what the agents are doing. */
  activity?: AgentActivity;
  /** Host 0009 decision 7: "built" goes to everyone on the project, "stopped" to owners. */
  onNotify?: (kind: "built" | "stopped", text: string) => void;
  /** Host 0010: a new project being set up: the discussion, then filling in the docs. */
  setup?: ProjectSetup;
}

type Row = Record<string, unknown>;

interface Waiter<T> {
  resolve: (v: T) => void;
}

const optionSchema = z.union([z.string(), z.object({ label: z.string(), description: z.string().optional() })]);

export class Coordinator {
  private readonly store: Store;
  private readonly desk: Desk;
  private readonly host: Host;
  private readonly runner: AgentRunner;
  private readonly codebase: string;
  private readonly log: Logger;
  private readonly debounceMs: number;
  private readonly leadContextLimit: number;
  private readonly limitRetryMs: number;
  private readonly now: () => Date;
  private readonly commands: CommandCenter | null;
  private readonly jobs: BuildQueue | null;
  private readonly recs: Recommendations | null;
  private readonly dataDir: string;
  private readonly planning: Planning | null;
  private readonly upstreamCheckMs: number;
  private readonly builderOn: boolean;
  private readonly onUsage: CoordinatorOptions["onUsage"];
  private readonly onLimit: CoordinatorOptions["onLimit"];
  private readonly activity: AgentActivity | null;
  private readonly onNotify: CoordinatorOptions["onNotify"];
  private readonly setup: ProjectSetup | null;
  /** The builder's builds that failed in a row (a third sends "stopped", decision 7). */
  private upstreamTimer: NodeJS.Timeout | null = null;

  private events: string[] = [];
  private timer: NodeJS.Timeout | null = null;
  private leadRunning: Promise<void> | null = null;
  private builderRunning: Promise<void> | null = null;
  private paused: { reason: string; until: number | null } | null = null;
  private resumeTimer: NodeJS.Timeout | null = null;
  private stopped = false;

  private builderAnswers = new Map<number, Waiter<string>>();
  private feedback = new Map<number, Waiter<{ confirmed: boolean; notes: string }>>();
  private approvalWaiters = new Map<number, Waiter<{ approve: boolean; note?: string }>>();
  /** Set when the builder's feature was confirmed, so its run can end as done. */
  private confirmed = new Set<number>();

  constructor(opts: CoordinatorOptions) {
    this.store = opts.store;
    this.desk = opts.desk;
    this.host = opts.host;
    this.runner = opts.runner;
    this.codebase = opts.codebase;
    this.log = opts.log ?? silentLogger;
    this.debounceMs = opts.debounceMs ?? 2000;
    this.leadContextLimit = opts.leadContextLimit ?? 200_000;
    this.limitRetryMs = opts.limitRetryMs ?? 15 * 60_000;
    this.now = opts.now ?? (() => new Date());
    this.commands = opts.commands ?? null;
    this.jobs = opts.jobs ?? null;
    this.recs = opts.recommendations ?? null;
    this.dataDir = opts.dataDir ?? ".";
    this.planning = opts.planning ?? null;
    this.upstreamCheckMs = opts.upstreamCheckMs ?? 10 * 60_000;
    this.builderOn = opts.builder ?? true;
    this.onUsage = opts.onUsage;
    this.onLimit = opts.onLimit;
    this.activity = opts.activity ?? null;
    this.onNotify = opts.onNotify;
    this.setup = opts.setup ?? null;
  }

  /** Lead events that waited when the host stopped (host 0007 decision 1), picked up at the next start. */
  private get pendingFile(): string {
    return join(this.dataDir, "pending-events.json");
  }

  private get db() {
    return this.store.db;
  }

  private iso(): string {
    return this.now().toISOString();
  }

  // ---- lifecycle ----------------------------------------------------------------

  start(): void {
    if (this.setup) {
      if (this.setup.begin()) {
        // The structure was just created: a fresh lead, without the discussion's session and leftovers (host 0010 decision 11).
        this.db.prepare("UPDATE sessions SET ended_at = ?, end_reason = 'setup' WHERE role = 'lead' AND ended_at IS NULL").run(this.iso());
        rmSync(this.pendingFile, { force: true });
      }
      this.setup.on("lead", (text, priority) => this.event(text, priority));
      if (this.setup.discussing) {
        // Only the conversation: no overview, no builder, nothing to pull (host 0010 decision 9).
        this.planning?.on("lead", (text, priority) => this.event(text, priority));
        this.restoreEvents();
        return;
      }
      if (this.setup.state === "writing") this.event(this.setup.writingEvent(), "high");
    }
    this.commands?.on("outcome", (o) => {
      const text = CommandCenter.describe(o, this.dataDir);
      if (o.builderRequest !== null) this.answerBuilderQuestion(o.builderRequest, text, `client command ${o.commandId}`);
      this.event(text + (o.builderRequest !== null ? "\n(The builder has been given this result.)" : ""));
    });
    this.commands?.on("report", (r) => this.event(`${r.developer} reports while running command ${r.commandId} (${r.what}): "${r.text}"`));
    this.recs?.on("received", (r) =>
      this.event(
        `Recommendation ${r.id} from ${r.developer}: "${r.note}". It changes ${r.files.join(", ")} against ${r.base.slice(0, 7)}; the diff is at ${r.diffFile}. Read it, check it against the decisions in the docs, then give your view with review_recommendation: the builder decides (it owns the code). Ask ${r.developer} first if something is unclear.`,
      ),
    );
    const d = this.desk;
    d.on("answered", (a) => this.event(`${a.by} answered Q${a.questionId} "${a.question}": ${a.answer} (answer ${a.answerId}). Check it against linked answers and the docs; write it into the docs.`));
    d.on("review", (q) => this.event(`Q${q}'s linked questions are answered: review it, then release_question (optionally rewritten) or drop_question.`));
    d.on("skipped", (s) => this.event(`${s.developer} skipped Q${s.questionId}: ${s.reason} (it comes back to them later).`));
    d.on("passed", (p) => this.event(`${p.developer} passed Q${p.questionId} on${p.reason ? `: ${p.reason}` : ""}.`));
    d.on("handedOn", (h) => this.event(`Q${h.questionId} was handed on from ${h.from ?? "nobody"} (${h.note}).`));
    d.on("clarification", (c) => this.event(`Clarification ${c.id} on Q${c.questionId} from ${c.developer}: "${c.text}". Answer with reply_clarification (you may rewrite the question).`));
    d.on("message", (m) => this.event(`Message ${m.id} from ${m.developer}${m.questionId ? ` (about Q${m.questionId})` : ""}: "${m.text}". Answer with reply_message; act on it if it asks for something.`));
    if (this.planning) {
      this.planning.on("lead", (text, priority) => this.event(text, priority));
      this.planning.startCheck();
      if (this.upstreamCheckMs > 0) {
        this.upstreamTimer = setInterval(() => void this.checkUpstream(), this.upstreamCheckMs);
        this.upstreamTimer.unref?.();
      }
    }
    d.on("collisionSettled", (c) => this.event(`Collision ${c.id} was settled (${c.how === "agreed" ? "the two agreed" : "the owner decided"}): ${c.outcome}. Write the outcome into the docs.`));

    this.restoreEvents();

    // After a restart: waiting approvals and builder questions lost their waiters.
    const lost = this.db.prepare("SELECT id, what FROM approvals WHERE state = 'waiting' AND requested_by = 'lead'").all() as Row[];
    this.db.prepare("UPDATE approvals SET state = 'declined', note = 'the host restarted before a decision', decided_at = ? WHERE state = 'waiting'").run(this.iso());
    for (const r of lost) this.event(`Approval ${String(r.id)} ("${String(r.what)}") was lost when the host restarted; ask again if it's still needed.`);
    this.db.prepare("UPDATE builder_questions SET handling = 'lost: host restarted' WHERE answer IS NULL AND handling IS NULL").run();
    const building = this.db.prepare("SELECT id FROM builder_queue WHERE state = 'building'").get() as Row | undefined;
    if (building && this.builderOn) this.runBuilder(Number(building.id), "The host restarted. Any ask_lead, report_done or request_approval call you were waiting on was lost: check where you are and carry on (ask again if needed).");
    else this.maybeStartBuilder();
  }

  /** Events that waited when the host last stopped (host 0007 decision 1). */
  private restoreEvents(): void {
    if (existsSync(this.pendingFile)) {
      try {
        const saved = JSON.parse(readFileSync(this.pendingFile, "utf8")) as { events?: string[]; low?: string[] };
        for (const e of saved.events ?? []) this.event(e);
        for (const e of saved.low ?? []) this.event(e, "low");
      } catch (e) {
        this.log("warn", `couldn't read the events saved at the last stop: ${(e as Error).message}`);
      }
      rmSync(this.pendingFile, { force: true });
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    if (this.upstreamTimer) clearInterval(this.upstreamTimer);
    if (this.resumeTimer) clearTimeout(this.resumeTimer);
    await Promise.allSettled([this.leadRunning, this.builderRunning]);
    // Nothing waiting is lost: the next start picks it up (host 0007 decision 1).
    if (this.events.length || this.lowEvents.length) {
      try {
        writeFileSync(this.pendingFile, JSON.stringify({ events: this.events, low: this.lowEvents }));
      } catch (e) {
        this.log("warn", `couldn't save the waiting events: ${(e as Error).message}`);
      }
    }
  }

  /** What is still working (host 0007: the hub shows what a stopping host waits for). */
  working(): ("lead" | "builder")[] {
    return [...(this.leadRunning || this.timer ? (["lead"] as const) : []), ...(this.builderRunning ? (["builder"] as const) : [])];
  }

  /** Not idle: the lead or builder works, or events wait (product 0004 decision 5). */
  get busy(): boolean {
    return this.working().length > 0 || this.events.length > 0;
  }

  /** Something the lead should know; events close together share one turn (decision 1). The owner's planning goes first (host 0006 decision 7), overview refreshes last. */
  private lowEvents: string[] = [];

  event(text: string, priority: Priority = "normal"): void {
    if (priority === "high") this.events.unshift(text);
    else if (priority === "low") this.lowEvents.push(text);
    else this.events.push(text);
    this.log("info", `lead event${priority !== "normal" ? ` (${priority})` : ""}: ${text.slice(0, 140)}`);
    this.schedule();
  }

  /** Low-priority events join a turn only when nothing else is waiting. */
  private takeEvents(): string[] {
    if (this.events.length) return this.events.splice(0);
    return this.lowEvents.splice(0);
  }

  private get hasEvents(): boolean {
    return this.events.length > 0 || this.lowEvents.length > 0;
  }

  /** Pulls and tells the planning what others changed (host 0006 decision 10). */
  private async pullAndSee(): Promise<void> {
    const before = this.planning ? await heads(this.codebase) : {};
    const pullError = await pullIfTracking(this.codebase);
    if (pullError) this.log("warn", pullError);
    if (!this.planning) return;
    const after = await heads(this.codebase);
    const files = await changedFiles(this.codebase, before, after);
    if (files.length) {
      this.planning.afterPull(files);
      await this.planning.recordHistory();
    }
  }

  /** While the lead is idle: look upstream now and then, so merged work shows in the overview. */
  private async checkUpstream(): Promise<void> {
    if (this.stopped || this.paused || this.leadRunning || this.timer) return;
    try {
      await this.pullAndSee();
    } catch (e) {
      this.log("warn", `upstream check: ${(e as Error).message}`);
    }
  }

  private schedule(): void {
    if (this.stopped || this.paused || this.leadRunning || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.leadRunning = this.leadLoop().finally(() => {
        this.leadRunning = null;
        if (this.hasEvents) this.schedule();
      });
    }, this.debounceMs);
  }

  /** Resolves when the lead has no events left and isn't running (for tests and shutdown). */
  async idle(): Promise<void> {
    for (;;) {
      if (this.timer) await new Promise((r) => setTimeout(r, this.debounceMs + 5));
      else if (this.leadRunning) await this.leadRunning;
      else return;
    }
  }

  // ---- the lead -------------------------------------------------------------------

  private async leadLoop(): Promise<void> {
    this.planning?.leadWorking(true);
    try {
      await this.leadTurns();
    } finally {
      this.planning?.leadWorking(false);
    }
  }

  private async leadTurns(): Promise<void> {
    while (this.hasEvents && !this.paused && !this.stopped) {
      const batch = this.takeEvents();
      const talking = this.setup?.discussing ?? false;
      if (!talking) await this.pullAndSee();
      const session = this.currentSession("lead");
      const handover = session ? null : this.lastHandover();
      const prompt = [
        handover ? `You take over as the lead. Hand-over from the previous lead:\n${handover}\n` : session || talking ? "" : "You are starting as the lead of this codebase. Read its CLAUDE.md and the feature index to see where things are.\n",
        `New events (${this.iso()}):`,
        ...batch.map((e) => `- ${e}`),
        "",
        "Act on them with your tools, then end your turn.",
      ].join("\n");
      const result = await this.runTurn("lead", prompt, session, talking ? this.setup!.discussionTools() : this.leadTools(), talking ? SETUP_INSTRUCTIONS : LEAD_INSTRUCTIONS);
      await this.planning?.recordHistory();
      if (result.limit) {
        this.events.unshift(...batch); // nothing is lost: they're handled after the pause
        this.pause(result.limit.reason, result.limit.resetsAt);
        return;
      }
      if (result.error) this.log("warn", `lead turn ended with ${result.error}`);
      if (result.contextTokens > this.leadContextLimit) await this.freshLead();
    }
  }

  /** Decision 11: between turns, the old lead writes a hand-over and a new session takes over. */
  private async freshLead(): Promise<void> {
    const session = this.currentSession("lead");
    if (!session) return;
    this.log("info", "lead context is large: starting a fresh lead");
    const r = await this.runTurn(
      "lead",
      "Your context is getting large, so a fresh lead session will take over after this turn. Write a short hand-over (at most 30 lines): what's under way, what you're waiting for, anything not yet in the docs or the store. Reply with the hand-over only; use no tools.",
      session,
      [],
      this.setup?.discussing ? SETUP_INSTRUCTIONS : LEAD_INSTRUCTIONS,
    );
    this.db.prepare("UPDATE sessions SET ended_at = ?, end_reason = 'context', handover = ? WHERE id = ?").run(this.iso(), r.text || "(no hand-over written)", session.id);
  }

  private lastHandover(): string | null {
    const r = this.db.prepare("SELECT handover FROM sessions WHERE role = 'lead' AND handover IS NOT NULL ORDER BY id DESC LIMIT 1").get() as Row | undefined;
    return r ? String(r.handover) : null;
  }

  // ---- the builder ----------------------------------------------------------------

  /** Queues a builder for an agreed project feature; one builds at a time (decision 2). */
  queueBuilder(feature: string, note?: string): number {
    const res = this.db.prepare("INSERT INTO builder_queue (feature, note, state, queued_at) VALUES (?, ?, 'waiting', ?)").run(feature, note ?? null, this.iso());
    const id = Number(res.lastInsertRowid);
    this.maybeStartBuilder();
    return id;
  }

  private maybeStartBuilder(): void {
    if (this.stopped || this.paused || this.builderRunning || !this.builderOn) return;
    const next = this.db.prepare("SELECT * FROM builder_queue WHERE state = 'waiting' ORDER BY id LIMIT 1").get() as Row | undefined;
    if (!next) return;
    const id = Number(next.id);
    this.db.prepare("UPDATE builder_queue SET state = 'building', started_at = ? WHERE id = ?").run(this.iso(), id);
    const note = next.note ? `\nThe lead's note: ${String(next.note)}` : "";
    const rec = /^recommendation:(\d+)$/.exec(String(next.feature));
    if (rec && this.recs) {
      const r = this.recs.info(Number(rec[1]));
      this.recs.reviewing(r.id);
      this.runBuilder(
        id,
        `Review recommended code change ${r.id} from ${r.developer}: "${r.note}". It's a diff against commit ${r.base} (files: ${r.files.join(", ")}), saved at ${r.diffFile}.\nThe lead's view: ${String(next.note ?? "(none)")}\nYou own the code: decide whether to take it. If you take it, apply it on the right branch (\`git apply --3way\` or by hand, in your own words where needed), run the tests, and commit_code crediting ${r.developer} in the message. Then call decide_recommendation (accepted with the commit, or rejected with the reason; ${r.developer} is told) and end your run. Questions for ${r.developer} go through ask_lead.`,
      );
      return;
    }
    this.runBuilder(
      id,
      `Build the agreed project feature documented at ${String(next.feature)}, end to end, following the codebase's CLAUDE.md (branches, tests, commits).${note}\nStart by reading the feature document and the project's CLAUDE.md.`,
    );
  }

  private runBuilder(builderId: number, prompt: string): void {
    const row = this.db.prepare("SELECT * FROM builder_queue WHERE id = ?").get(builderId) as Row;
    const feature = String(row.feature);
    this.builderRunning = (async () => {
      const session = row.session_id ? this.sessionById(Number(row.session_id)) : null;
      const result = await this.runTurn("builder", prompt, session, this.builderTools(builderId, feature), BUILDER_INSTRUCTIONS, feature);
      const sessionRow = this.currentSession("builder");
      if (sessionRow) this.db.prepare("UPDATE builder_queue SET session_id = ? WHERE id = ?").run(sessionRow.id, builderId);
      if (result.limit) {
        this.pause(result.limit.reason, result.limit.resetsAt);
        return; // stays "building"; resumed after the pause
      }
      const recId = /^recommendation:(\d+)$/.exec(feature)?.[1];
      const done = recId && this.recs ? ["accepted", "rejected"].includes(this.recs.info(Number(recId)).state) : this.confirmed.has(builderId);
      this.db.prepare("UPDATE builder_queue SET state = ?, ended_at = ? WHERE id = ?").run(done ? "done" : "stopped", this.iso(), builderId);
      if (sessionRow) this.db.prepare("UPDATE sessions SET ended_at = ?, end_reason = ? WHERE id = ?").run(this.iso(), done ? "confirmed" : (result.error ?? "ended"), sessionRow.id);
      if (recId) {
        if (!done) this.event(`The builder stopped before deciding recommendation ${recId} (${result.error ?? "it ended its run"}). Its last words: ${result.text.slice(0, 500) || "(none)"}.`);
        return;
      }
      if (!done) this.onNotify?.("stopped", `The builder of ${featureName(feature)} stopped before the feature was confirmed${result.error ? ` (${result.error.slice(0, 120)})` : ""}.`);
      this.event(
        done
          ? `The builder for ${feature} finished: confirmed. Update the docs (status, what was built, commits) per the codebase's rules.`
          : `The builder for ${feature} stopped before its feature was confirmed (${result.error ?? "it ended its run"}). Its last words: ${result.text.slice(0, 500) || "(none)"}. Decide whether to start_builder again.`,
      );
    })().finally(() => {
      this.builderRunning = null;
      this.maybeStartBuilder();
    });
  }

  /** Gives a waiting builder its answer (from the lead, or a client command's result). */
  private answerBuilderQuestion(id: number, answer: string, handling: string, questionId?: number): boolean {
    const r = this.db.prepare("SELECT answer FROM builder_questions WHERE id = ?").get(id) as Row | undefined;
    if (!r) throw new Error(`no builder question ${id}`);
    if (r.answer != null) throw new Error(`builder question ${id} is already answered`);
    this.db.prepare("UPDATE builder_questions SET answer = ?, handling = ?, question_id = ?, answered_at = ? WHERE id = ?").run(answer, handling, questionId ?? null, this.iso(), id);
    const w = this.builderAnswers.get(id);
    this.builderAnswers.delete(id);
    w?.resolve(answer);
    return Boolean(w);
  }

  // ---- usage limits (product decision 25) -------------------------------------------

  private pause(reason: string, resetsAt?: number, fromHub = false): void {
    if (this.paused) return;
    const until = resetsAt ? resetsAt * 1000 : Date.now() + this.limitRetryMs;
    if (!fromHub) this.onLimit?.(reason, until);
    this.paused = { reason, until };
    const when = new Date(until).toLocaleString();
    this.log("warn", `paused: ${reason}; trying again at ${when}`);
    this.host.setState("paused", `${reason}; back at about ${when}`);
    this.activity?.paused(`paused: ${reason}; back at about ${when}`);
    if (!fromHub) this.onNotify?.("stopped", `The agents are paused: ${reason}. They carry on at about ${when}.`);
    this.resumeTimer = setTimeout(() => this.resume(), Math.max(1000, until - Date.now()));
  }

  /** The hub pauses this lead because another one hit the usage limit (product 0004 decision 17). */
  pauseFor(reason: string, until: number): void {
    this.pause(reason, Math.ceil(until / 1000), true);
  }

  resume(): void {
    if (!this.paused) return;
    this.paused = null;
    this.log("info", "resuming after the usage limit");
    this.activity?.paused(null);
    this.host.setState("running");
    const building = this.db.prepare("SELECT id FROM builder_queue WHERE state = 'building'").get() as Row | undefined;
    if (building && !this.builderRunning && this.builderOn) this.runBuilder(Number(building.id), "The host was paused at the usage limit and has resumed: carry on where you were.");
    else this.maybeStartBuilder();
    this.schedule();
  }

  get isPaused(): boolean {
    return this.paused !== null;
  }

  // ---- approvals (decision 4) ----------------------------------------------------------

  /** Asks the owner for an outward step that isn't handed over, and waits for the decision. */
  requestApproval(requestedBy: Role, what: string, why: string): Promise<{ approvalId: number; approve: boolean; note?: string }> {
    return this.openApproval(requestedBy, what, why).decision;
  }

  /** Records the request, tells the owner, and gives its id at once with the decision to come. */
  private openApproval(requestedBy: Role, what: string, why: string): { id: number; decision: Promise<{ approvalId: number; approve: boolean; note?: string }> } {
    const res = this.db
      .prepare("INSERT INTO approvals (requested_by, what, why, state, requested_at) VALUES (?, ?, ?, 'waiting', ?)")
      .run(requestedBy, what, why, this.iso());
    const id = Number(res.lastInsertRowid);
    this.log("info", `approval ${id} asked by the ${requestedBy}: ${what}`);
    this.host.sendToOwner({ type: "approval", approvalId: id, requestedBy, what, why });
    const decision = new Promise<{ approvalId: number; approve: boolean; note?: string }>((resolve) =>
      this.approvalWaiters.set(id, { resolve: (d) => resolve({ approvalId: id, ...d }) }),
    );
    return { id, decision };
  }

  pendingApprovals(): { approvalId: number; requestedBy: "lead" | "builder"; what: string; why: string }[] {
    return (this.db.prepare("SELECT * FROM approvals WHERE state = 'waiting' ORDER BY id").all() as Row[]).map((r) => ({
      approvalId: Number(r.id),
      requestedBy: r.requested_by as "lead" | "builder",
      what: String(r.what),
      why: String(r.why),
    }));
  }

  decideApproval(id: number, approve: boolean, note?: string): void {
    const r = this.db.prepare("SELECT state FROM approvals WHERE id = ?").get(id) as Row | undefined;
    if (!r) throw new Error(`no approval ${id}`);
    if (r.state !== "waiting") throw new Error(`approval ${id} was already ${String(r.state)}`);
    this.db.prepare("UPDATE approvals SET state = ?, note = ?, decided_at = ? WHERE id = ?").run(approve ? "approved" : "declined", note ?? null, this.iso(), id);
    this.log("info", `approval ${id} ${approve ? "approved" : "declined"}${note ? `: ${note}` : ""}`);
    this.approvalWaiters.get(id)?.resolve({ approve, ...(note ? { note } : {}) });
    this.approvalWaiters.delete(id);
  }

  private approved(id: number | undefined): boolean {
    if (!id) return false;
    const r = this.db.prepare("SELECT state FROM approvals WHERE id = ?").get(id) as Row | undefined;
    return r?.state === "approved";
  }

  // ---- running a turn and recording its usage (product decision 27) ------------------

  private async runTurn(role: Role, prompt: string, session: { id: number; sdk: string | null } | null, tools: ToolDef[], instructions: string, feature?: string): Promise<TurnResult> {
    let sessionId = session?.id;
    if (!sessionId) {
      const res = this.db.prepare("INSERT INTO sessions (role, feature, started_at) VALUES (?, ?, ?)").run(role, feature ?? null, this.iso());
      sessionId = Number(res.lastInsertRowid);
    }
    const turn: Turn = {
      role,
      prompt,
      ...(session?.sdk ? { resume: session.sdk } : {}),
      tools,
      instructions,
      guard: (name, input) => (this.setup?.discussing ? this.setup.guard(name) : null) ?? guard(role, this.codebase, name, input),
      onStep: (name, input, subagent) => this.activity?.step(role, name, input, subagent),
    };
    this.activity?.runStarted(role, feature);
    const before = this.db.prepare("SELECT input_tokens, output_tokens, cost_usd FROM sessions WHERE id = ?").get(sessionId) as Row | undefined;
    let result: TurnResult;
    try {
      result = await this.runner.run(turn);
    } catch (e) {
      result = { sessionId: session?.sdk ?? null, costUsd: 0, inputTokens: 0, outputTokens: 0, contextTokens: 0, error: (e as Error).message, text: "" };
    }
    this.db
      .prepare(
        "UPDATE sessions SET sdk_session_id = COALESCE(?, sdk_session_id), input_tokens = ?, output_tokens = ?, context_tokens = ?, cost_usd = ? WHERE id = ?",
      )
      .run(result.sessionId, result.inputTokens, result.outputTokens, result.contextTokens, result.costUsd, sessionId);
    // The SDK reports a resumed session's usage cumulatively: these are session totals; the hub and the run get this turn's share.
    const d = (now: number, was: unknown) => Math.max(0, now - Number(was ?? 0));
    const share = { tokensIn: d(result.inputTokens, before?.input_tokens), tokensOut: d(result.outputTokens, before?.output_tokens), cost: d(result.costUsd, before?.cost_usd) };
    this.onUsage?.(share);
    this.activity?.runEnded(role, share);
    this.log("info", `${role} turn done; session so far: ${result.inputTokens} in / ${result.outputTokens} out tokens, ~$${result.costUsd.toFixed(3)} at API prices; context now ${result.contextTokens}${result.error ? `; ${result.error}` : ""}`);
    return result;
  }

  private currentSession(role: Role): { id: number; sdk: string | null } | null {
    const r = this.db.prepare("SELECT id, sdk_session_id FROM sessions WHERE role = ? AND ended_at IS NULL ORDER BY id DESC LIMIT 1").get(role) as Row | undefined;
    return r ? { id: Number(r.id), sdk: (r.sdk_session_id as string | null) ?? null } : null;
  }

  private sessionById(id: number): { id: number; sdk: string | null } | null {
    const r = this.db.prepare("SELECT id, sdk_session_id, ended_at FROM sessions WHERE id = ?").get(id) as Row | undefined;
    return r && r.ended_at == null ? { id: Number(r.id), sdk: (r.sdk_session_id as string | null) ?? null } : null;
  }

  /** Usage per session, for the owner and the log. */
  usage(): { role: string; feature: string | null; costUsd: number; inputTokens: number; outputTokens: number; ended: boolean }[] {
    return (this.db.prepare("SELECT * FROM sessions ORDER BY id").all() as Row[]).map((r) => ({
      role: String(r.role),
      feature: (r.feature as string | null) ?? null,
      costUsd: Number(r.cost_usd),
      inputTokens: Number(r.input_tokens),
      outputTokens: Number(r.output_tokens),
      ended: r.ended_at != null,
    }));
  }

  // ---- tools ---------------------------------------------------------------------------

  /** The lead's tools (API table, decision 8). */
  leadTools(): ToolDef[] {
    const d = this.desk;
    const ok = (s: string) => Promise.resolve(s);
    const opts = (o: unknown) => (o as (string | Option)[]) ?? [];
    return [
      {
        name: "ask",
        description:
          "Add a question for the developers (host 0002). The FIRST option is the recommended one. Use the same `group` for related questions of one topic so they're delivered together (up to 4). Put question ids it depends on in `dependsOn`: it's held until they're answered, then you review it. topic: the feature document's path in the codebase, or \"general\". For a question only one developer can answer (e.g. about something they did), set `for` to their name: it waits for them and nobody else gets it (don't write \"for X\" in the text instead). If answering needs a PC with the codebase (running the game, a build, looking at their local result), set `needsPc` to a short reason shown to them (e.g. \"run the game and check the pottery wheel\"): it's never given to someone on their phone.",
        schema: {
          topic: z.string(),
          text: z.string(),
          options: z.array(optionSchema).min(2).max(6),
          multiSelect: z.boolean().optional(),
          group: z.string().optional(),
          dependsOn: z.array(z.number().int()).optional(),
          for: z.string().optional(),
          needsPc: z.string().optional(),
        },
        handler: async (a) => {
          const id = d.ask({ topic: String(a.topic), text: String(a.text), options: opts(a.options), multiSelect: Boolean(a.multiSelect), ...(a.group ? { group: String(a.group) } : {}), ...(a.dependsOn ? { dependsOn: a.dependsOn as number[] } : {}), ...(a.for ? { for: String(a.for) } : {}), ...(a.needsPc ? { needsPc: String(a.needsPc) } : {}), createdBy: "lead" });
          return `Q${id} added (${d.questionInfo(id).state})`;
        },
      },
      {
        name: "rewrite_question",
        description: "Change a question's text or options before it's answered (a delivered one is updated in the developer's batch).",
        schema: { questionId: z.number().int(), text: z.string().optional(), options: z.array(optionSchema).min(2).max(6).optional(), multiSelect: z.boolean().optional() },
        handler: async (a) => {
          d.rewrite(Number(a.questionId), { ...(a.text ? { text: String(a.text) } : {}), ...(a.options ? { options: opts(a.options) } : {}), ...(a.multiSelect !== undefined ? { multiSelect: Boolean(a.multiSelect) } : {}) });
          return ok(`Q${a.questionId} rewritten`);
        },
      },
      {
        name: "release_question",
        description: "Release a held question whose links are answered (optionally rewritten); it goes to whoever gave the linked answer.",
        schema: { questionId: z.number().int(), text: z.string().optional(), options: z.array(optionSchema).min(2).max(6).optional() },
        handler: async (a) => {
          d.release(Number(a.questionId), a.text || a.options ? { ...(a.text ? { text: String(a.text) } : {}), ...(a.options ? { options: opts(a.options) } : {}) } : undefined);
          return ok(`Q${a.questionId} released`);
        },
      },
      {
        name: "drop_question",
        description: "Drop a question that became moot.",
        schema: { questionId: z.number().int(), reason: z.string() },
        handler: async (a) => {
          d.drop(Number(a.questionId), String(a.reason));
          return ok(`Q${a.questionId} dropped`);
        },
      },
      {
        name: "reply_clarification",
        description: "Answer a developer's \"question about this\"; optionally rewrite the question at the same time.",
        schema: { clarificationId: z.number().int(), reply: z.string(), text: z.string().optional(), options: z.array(optionSchema).min(2).max(6).optional() },
        handler: async (a) => {
          d.replyClarification(Number(a.clarificationId), String(a.reply), a.text || a.options ? { ...(a.text ? { text: String(a.text) } : {}), ...(a.options ? { options: opts(a.options) } : {}) } : undefined);
          return ok("replied");
        },
      },
      {
        name: "reply_message",
        description: "Answer a developer's message to the lead.",
        schema: { messageId: z.number().int(), reply: z.string() },
        handler: async (a) => {
          d.replyMessage(Number(a.messageId), String(a.reply));
          return ok("replied");
        },
      },
      {
        name: "mark_collision",
        description: "Two answers (by different people) contradict each other: they're asked to agree, else the owner decides. Name the answer ids and what contradicts.",
        schema: { answerA: z.number().int(), answerB: z.number().int(), note: z.string() },
        handler: async (a) => ok(`collision ${d.markCollision(Number(a.answerA), Number(a.answerB), String(a.note))} opened`),
      },
      {
        name: "read_answers",
        description: "Recent answers (newest first) with their ids, questions and who gave them.",
        schema: { limit: z.number().int().min(1).max(200).optional() },
        handler: async (a) => ok(JSON.stringify(d.answers(Number(a.limit ?? 30)), null, 1)),
      },
      {
        name: "read_topic_state",
        description: "A topic's claimers, members, and its questions with their states and answers.",
        schema: { topic: z.string() },
        handler: async (a) => ok(JSON.stringify(d.topicState(String(a.topic)), null, 1)),
      },
      {
        name: "read_queue",
        description: "Open questions: held, waiting for review, open, delivered (with whom), kept for whom.",
        schema: {},
        handler: async () => ok(JSON.stringify(d.queue(), null, 1)),
      },
      {
        name: "start_builder",
        description: "Start the builder for an agreed PROJECT feature (its document path). If a builder is running it waits its turn. The builder owns the code; you keep the docs.",
        schema: { feature: z.string(), note: z.string().optional() },
        handler: async (a) => ok(`builder ${this.queueBuilder(String(a.feature), a.note ? String(a.note) : undefined)} queued for ${a.feature}`),
      },
      {
        name: "answer_builder",
        description: "Reply to the builder's question (it waits). Say how you handled it: answered from the docs, after clarifying, or with a developer's answer (give the question id).",
        schema: { builderQuestionId: z.number().int(), answer: z.string(), handling: z.string(), questionId: z.number().int().optional() },
        handler: async (a) =>
          this.answerBuilderQuestion(Number(a.builderQuestionId), String(a.answer), String(a.handling), a.questionId ? Number(a.questionId) : undefined)
            ? "sent to the builder"
            : "recorded (the builder isn't waiting on it any more)",
      },
      {
        name: "build_feedback",
        description: "After a developer tried the builder's feature: confirmed (the builder ends) or the issues to fix (it fixes them and reports again).",
        schema: { builderId: z.number().int(), confirmed: z.boolean(), notes: z.string() },
        handler: async (a) => {
          const id = Number(a.builderId);
          const w = this.feedback.get(id);
          if (!w) throw new Error(`builder ${id} isn't waiting for feedback`);
          this.feedback.delete(id);
          if (a.confirmed) this.confirmed.add(id);
          w.resolve({ confirmed: Boolean(a.confirmed), notes: String(a.notes) });
          return a.confirmed ? "the builder is told it's confirmed and ends" : "the builder is told what to fix";
        },
      },
      ...this.leadCommandTools(),
      ...this.planningTools(),
      ...(this.setup?.writingTools() ?? []),
      this.approvalTool("lead"),
      {
        name: "commit_docs",
        description:
          "Commit your doc changes (Markdown, and huddle.json at the codebase root) in a repo of the codebase (`repo`: its folder, \".\" for the root; commit submodules first, then the root). push: only if the codebase's CLAUDE.md hands pushing over (quote the rule in handedOverBy) or the owner approved it (approvalId).",
        schema: { message: z.string(), repo: z.string().optional(), push: z.boolean().optional(), handedOverBy: z.string().optional(), approvalId: z.number().int().optional() },
        handler: (a) => this.commit("lead", a),
      },
    ];
  }

  /** The builder's tools; build queue, client commands and recommended changes come with host 0004. */
  builderTools(builderId: number, feature: string): ToolDef[] {
    return [
      {
        name: "ask_lead",
        description: "Ask the lead (it answers from the docs, clarifies with you, or asks a developer). Waits for the answer, which can take a while.",
        schema: { question: z.string() },
        handler: async (a) => {
          const res = this.db.prepare("INSERT INTO builder_questions (builder_id, text, asked_at) VALUES (?, ?, ?)").run(builderId, String(a.question), this.iso());
          const id = Number(res.lastInsertRowid);
          const answer = new Promise<string>((resolve) => this.builderAnswers.set(id, { resolve }));
          this.event(`The builder of ${feature} asks (builder question ${id}): "${String(a.question)}". Answer with answer_builder: from the docs if they say; if it's unclear, clarify; otherwise ask the developers (whoever gave the related answers). If it would change an agreed doc, ask the people who decided it first.`);
          this.activity?.waiting("builder", "the lead's answer");
          try {
            return await answer;
          } finally {
            this.activity?.waiting("builder", null);
          }
        },
      },
      {
        name: "report_progress",
        description: "Tell the lead what you've built or decided, so it can write it into the docs (you can't edit docs).",
        schema: { text: z.string() },
        handler: async (a) => {
          this.event(`Builder progress on ${feature}: ${String(a.text)}`);
          this.activity?.note(feature, String(a.text));
          return "the lead is told";
        },
      },
      {
        name: "report_done",
        description:
          "The feature is built and your tests pass: say what was built and how a developer can try it. Waits until a developer has tried it: then you're told it's confirmed (end your run) or what to fix (fix it and report_done again).",
        schema: { summary: z.string(), howToTry: z.string() },
        handler: async (a) => {
          const fb = new Promise<{ confirmed: boolean; notes: string }>((resolve) => this.feedback.set(builderId, { resolve }));
          this.event(`The builder of ${feature} (builder ${builderId}) reports it done: ${String(a.summary)}\nHow to try: ${String(a.howToTry)}\nAsk a developer to try it and confirm (an ask question); then call build_feedback.`);
          this.activity?.waiting("builder", "someone to try it");
          this.onNotify?.("built", `${featureName(feature)} is built and ready to try: ${String(a.summary).slice(0, 160)}`);
          const r = await fb;
          this.activity?.waiting("builder", null);
          return r.confirmed ? `Confirmed by the developer (${r.notes}). Your work on ${feature} is done: end your run.` : `Not yet: ${r.notes}\nFix it, test, commit and report_done again.`;
        },
      },
      ...this.builderCommandTools(builderId, feature),
      this.approvalTool("builder"),
      {
        name: "commit_code",
        description:
          "Commit your code changes (everything but Markdown docs and the root huddle.json) in a repo of the codebase (`repo`: its folder, \".\" for the root; submodules first, then the root). push: only if the codebase's CLAUDE.md hands pushing over (quote the rule in handedOverBy) or the owner approved it (approvalId).",
        schema: { message: z.string(), repo: z.string().optional(), push: z.boolean().optional(), handedOverBy: z.string().optional(), approvalId: z.number().int().optional() },
        handler: (a) => this.commit("builder", a),
      },
    ];
  }

  /** Host 0004 tools for the lead: client commands, the build queue, recommended changes. */
  private leadCommandTools(): ToolDef[] {
    const tools: ToolDef[] = [];
    const commands = this.commands;
    if (commands) {
      tools.push(
        {
          name: "client_command",
          description:
            "Have a developer run something in their clone of the host's codebase: a named command from huddle.json (e.g. \"run-game\") or a one-off command line. Their client first fetches and checks out `commit` (default: the host's HEAD), and they approve it. Returns at once; the result (exit code, last lines, declared files) comes as an event, and so do their reports while it runs. For the builder's request, pass builderQuestionId: the builder gets the result.",
          schema: { developer: z.string(), command: z.string(), why: z.string(), commit: z.string().optional(), builderQuestionId: z.number().int().optional() },
          handler: async (a) => {
            const id = await commands.send({
              developer: String(a.developer),
              command: String(a.command),
              why: String(a.why),
              askedBy: a.builderQuestionId ? "builder" : "lead",
              ...(a.commit ? { commit: String(a.commit) } : {}),
              ...(a.builderQuestionId ? { builderRequest: Number(a.builderQuestionId) } : {}),
            });
            if (commands.isHeld(id)) return `command ${id} is held until ${a.developer} is on a PC (they're on their phone); it runs then, and the result comes as an event. Carry on meanwhile.`;
            return `command ${id} sent to ${a.developer}; the result comes as an event`;
          },
        },
        {
          name: "cancel_command",
          description: "Stop a command running on a developer's machine.",
          schema: { commandId: z.number().int() },
          handler: async (a) => {
            commands.cancel(Number(a.commandId));
            return "cancel sent";
          },
        },
      );
    }
    const jobs = this.jobs;
    if (jobs) {
      tools.push({
        name: "queue_build",
        description: "Run a build or test on the host, in the build queue (one at a time): a named command from huddle.json or a command line, in the host's clone. Returns at once; the result comes as an event.",
        schema: { command: z.string(), why: z.string() },
        handler: async (a) => {
          const j = jobs.queue("lead", String(a.command));
          void j.done.then((r) => this.event(this.describeJob(r)));
          return `job ${j.jobId} queued${j.position ? ` (${j.position} ahead)` : ""}; the result comes as an event`;
        },
      });
    }
    const recs = this.recs;
    if (recs) {
      tools.push({
        name: "review_recommendation",
        description: "Pass a recommended code change to the builder with your view (decisions it touches, anything the sender clarified). The builder decides and the sender is told; it runs when the builder is free.",
        schema: { recommendationId: z.number().int(), view: z.string() },
        handler: async (a) => {
          const r = recs.info(Number(a.recommendationId));
          if (r.state === "accepted" || r.state === "rejected") throw new Error(`recommendation ${r.id} was already ${r.state}`);
          const id = this.queueBuilder(`recommendation:${r.id}`, String(a.view));
          return `recommendation ${r.id} queued for the builder (builder ${id})`;
        },
      });
    }
    return tools;
  }

  /** Host 0006 tools for the lead: the feature overview, planning topics, proposals. */
  private planningTools(): ToolDef[] {
    const p = this.planning;
    if (!p) return [];
    const milestone = z.object({ text: z.string(), done: z.boolean() });
    const change = z.object({ what: z.string(), before: z.string(), after: z.string() });
    return [
      {
        name: "set_feature",
        description:
          "Add or update one feature of the overview shown in the app's Progress and Planning (host 0006). key: a stable id, e.g. \"product/0003\", \"mod/0008\", or \"plan/languages\" for a plan item without a folder. level: product, project (parent: its product feature's key) or plan. group: the feature group's name, if any. status as in the docs (Discussing, Agreed, In progress (<name>), Done, Postponed, Dropped; plan items: Agreed or Not scheduled). description: a few sentences, markdown. milestones: a short checklist, done or not (e.g. discussed, documents agreed, built, tested, confirmed, plus the steps its document lists). docs: its documents' paths in the codebase (questions on them count for it). Call it whenever a feature's docs change.",
        schema: {
          key: z.string(),
          level: z.enum(["product", "project", "plan"]),
          parent: z.string().optional(),
          group: z.string().optional(),
          name: z.string(),
          status: z.string(),
          description: z.string(),
          milestones: z.array(milestone).max(50),
          docs: z.array(z.string()).max(50),
        },
        handler: async (a) => {
          p.setFeature({
            key: String(a.key),
            level: a.level as "product" | "project" | "plan",
            parent: a.parent ? String(a.parent) : null,
            group: a.group ? String(a.group) : null,
            name: String(a.name),
            status: String(a.status),
            description: String(a.description),
            milestones: a.milestones as { text: string; done: boolean }[],
            docs: (a.docs as string[]) ?? [],
          });
          return `feature ${a.key} set`;
        },
      },
      {
        name: "remove_feature",
        description: "Remove a feature from the overview (e.g. a plan item that became a numbered feature under another key).",
        schema: { key: z.string() },
        handler: async (a) => {
          p.removeFeature(String(a.key));
          return `feature ${a.key} removed`;
        },
      },
      {
        name: "set_plan_order",
        description:
          "The plan's order, by feature key: what's next first (agreed items in order, then unscheduled ones), as the plan documents say. files: the plan's documents (e.g. features/README.md and the project indexes): every commit touching them shows in the plan history.",
        schema: { keys: z.array(z.string()), files: z.array(z.string()).optional() },
        handler: async (a) => {
          p.setPlanOrder(a.keys as string[], a.files as string[] | undefined);
          return "plan order set";
        },
      },
      {
        name: "read_overview",
        description: "The feature overview as the app shows it: features with status, milestones, docs and question counts, and the plan order.",
        schema: {},
        handler: async () => JSON.stringify(p.overview(), null, 1),
      },
      {
        name: "reply_topic",
        description: "Answer the owner in a planning topic (markdown is fine: lists, tables).",
        schema: { topicId: z.number().int(), text: z.string() },
        handler: async (a) => {
          p.leadReply(Number(a.topicId), String(a.text));
          return "sent to the owner";
        },
      },
      {
        name: "open_topic",
        description:
          "Add a planning topic for the owner when a planning matter comes up: in a planning talk, or from what developers raise while working (answers, messages, recommendations), e.g. a dependency between features, a scope that grew, an order that no longer fits. feature: the feature's key if it's about one (its existing topic is used). why: one line on what raised it. message: your first message.",
        schema: { subject: z.string(), feature: z.string().optional(), why: z.string(), message: z.string() },
        handler: async (a) => `topic ${p.leadOpen(String(a.subject), a.feature ? String(a.feature) : undefined, String(a.why), String(a.message))} opened`,
      },
      {
        name: "propose",
        description:
          "Propose a change to the plan or a feature in a planning topic; the owner applies or rejects it. title: short. why: the reason. changes: each with what changes and before → after in a few lines (e.g. what \"Plan order\", before \"0006, 0008\", after \"0008, 0006\"). Applying comes back to you as an event to carry out.",
        schema: { topicId: z.number().int(), title: z.string(), why: z.string(), changes: z.array(change).min(1).max(20) },
        handler: async (a) => `proposal ${p.propose(Number(a.topicId), String(a.title), String(a.why), a.changes as { what: string; before: string; after: string }[])} shown to the owner`,
      },
      {
        name: "proposal_applied",
        description: "You carried out an applied proposal: give its commits as \"<repo>@<hash>\" (repo \".\" for the root, e.g. \"mod@1a2b3c4\"). The diff is attached for the owner.",
        schema: { proposalId: z.number().int(), commits: z.array(z.string()) },
        handler: async (a) => {
          await p.applied(Number(a.proposalId), a.commits as string[]);
          return `proposal ${a.proposalId} marked applied`;
        },
      },
      {
        name: "proposal_superseded",
        description: "An applied (or open) proposal no longer fits the current docs: say why; then propose again if there's a new way.",
        schema: { proposalId: z.number().int(), why: z.string() },
        handler: async (a) => {
          p.superseded(Number(a.proposalId), String(a.why));
          return `proposal ${a.proposalId} superseded`;
        },
      },
    ];
  }

  /** Host 0004 tools for the builder. */
  private builderCommandTools(builderId: number, feature: string): ToolDef[] {
    const tools: ToolDef[] = [];
    if (this.commands) {
      tools.push({
        name: "client_command",
        description:
          "Ask for something to be run on a developer's machine (e.g. a named command from huddle.json such as \"run-game\", to see the feature working there). The lead picks who. Waits for the result: exit code, last lines, declared files.",
        schema: { command: z.string(), why: z.string(), commit: z.string().optional() },
        handler: async (a) => {
          const res = this.db
            .prepare("INSERT INTO builder_questions (builder_id, text, asked_at) VALUES (?, ?, ?)")
            .run(builderId, `client command: ${String(a.command)} (${String(a.why)})`, this.iso());
          const id = Number(res.lastInsertRowid);
          const answer = new Promise<string>((resolve) => this.builderAnswers.set(id, { resolve }));
          this.event(
            `The builder of ${feature} asks for a client run (builder question ${id}): \`${String(a.command)}\`${a.commit ? ` at ${String(a.commit)}` : ""}. Why: ${String(a.why)}. Pick a connected developer and call client_command with builderQuestionId ${id}${a.commit ? ` and commit ${String(a.commit)}` : ""}; if nobody can, tell the builder with answer_builder.`,
          );
          return answer;
        },
      });
    }
    const jobs = this.jobs;
    if (jobs) {
      tools.push({
        name: "queue_build",
        description: "Run a build or test on the host through the build queue (one at a time, so builds never overlap): a named command from huddle.json or a command line. Waits for the result.",
        schema: { command: z.string() },
        handler: async (a) => {
          const r = await jobs.queue("builder", String(a.command)).done;
          return this.describeJob(r);
        },
      });
    }
    const recs = this.recs;
    if (recs) {
      tools.push({
        name: "decide_recommendation",
        description: "Accept (with the commit that applied it) or reject (with the reason) a recommended code change; the sender is told.",
        schema: { recommendationId: z.number().int(), accepted: z.boolean(), reason: z.string(), commit: z.string().optional() },
        handler: async (a) => {
          recs.decide(Number(a.recommendationId), Boolean(a.accepted), String(a.reason), a.commit ? String(a.commit) : undefined);
          const r = recs.info(Number(a.recommendationId));
          this.event(`The builder ${a.accepted ? "accepted" : "rejected"} recommendation ${r.id} from ${r.developer}: ${String(a.reason)}${a.commit ? ` (commit ${String(a.commit)})` : ""}. Write it into the docs if it touches a decision.`);
          return `${r.developer} is told. End your run.`;
        },
      });
    }
    return tools;
  }

  private describeJob(r: JobResult): string {
    const tail = r.tail.split(/\r?\n/).slice(-60).join("\n");
    return `Build job ${r.jobId} (${r.what}) ${r.state === "cancelled" ? "was cancelled" : `ended with exit code ${r.exitCode}`}. Full log: ${r.log}\nLast lines:\n${tail}`;
  }

  private approvalTool(role: Role): ToolDef {
    if (role === "lead") {
      // The lead doesn't wait (decision 14): other events keep coming; the decision is an event.
      return {
        name: "request_approval",
        description:
          "Ask the owner before an outward step the codebase's CLAUDE.md doesn't hand over (a push, a release, anything with accounts or secrets). Returns at once with the approval id; the owner's decision comes later as an event. Carry on with other work meanwhile; do the step only once it's approved (pass the approvalId).",
        schema: { what: z.string(), why: z.string() },
        handler: async (a) => {
          const what = String(a.what);
          const { id, decision } = this.openApproval("lead", what, String(a.why));
          void decision.then((d) =>
            this.event(`The owner ${d.approve ? "approved" : "declined"} approval ${id} ("${what}")${d.note ? `: ${d.note}` : ""}.${d.approve ? ` Go ahead (pass approvalId ${id}).` : ""}`),
          );
          return `approval ${id} asked; the owner's decision will come as an event`;
        },
      };
    }
    return {
      name: "request_approval",
      description: "Ask the owner before an outward step the codebase's CLAUDE.md doesn't hand over (a push, a release, anything with accounts or secrets). Waits for the decision; returns the approval id to pass on.",
      schema: { what: z.string(), why: z.string() },
      handler: async (a) => {
        this.activity?.waiting(role, "an owner's approval");
        const r = await this.requestApproval(role, String(a.what), String(a.why)).finally(() => this.activity?.waiting(role, null));
        return r.approve ? `approved (approval ${r.approvalId})${r.note ? `: ${r.note}` : ""}` : `declined${r.note ? `: ${r.note}` : ""}`;
      },
    };
  }

  private async commit(role: Role, a: Record<string, unknown>): Promise<string> {
    const localOnly = Boolean(a.push) && (await isLocalOnly(this.codebase, String(a.repo ?? ".")));
    const wantsPush = Boolean(a.push) && !localOnly;
    const covered = role === "lead" && (this.setup?.mayPush ?? false); // the setup's confirmation (host 0010 decision 5)
    const handedOver = typeof a.handedOverBy === "string" && a.handedOverBy.trim().length > 0;
    if (wantsPush && !covered && !handedOver && !this.approved(a.approvalId as number | undefined)) {
      throw new Error("pushing needs the codebase's rule that hands it over (handedOverBy) or an approved request_approval (approvalId)");
    }
    const result = await commitOwn({ role, codebase: this.codebase, repo: String(a.repo ?? "."), message: String(a.message), push: wantsPush });
    this.log("info", `${role} ${result}${wantsPush ? ` (push: ${covered ? "covered by the setup's confirmation" : handedOver ? `handed over: ${String(a.handedOverBy).slice(0, 80)}` : `approval ${String(a.approvalId)}`})` : ""}`);
    return localOnly ? `${result}; not pushed: this project is local only (no remote)` : result;
  }
}

const LEAD_INSTRUCTIONS = `
# You are the lead of Huddle on this codebase
Several developers work on this codebase through Huddle: they answer question batches in the Huddle desktop app. You run on the host machine, in the host's clone. Nobody reads your text replies: people only see what you send through your Huddle tools (mcp__huddle__*).

- Follow the codebase's CLAUDE.md for the development process. Where it says to ask the user (e.g. with AskUserQuestion), use the \`ask\` tool instead: the first option is the recommended one; group related questions of one topic with the same \`group\` (about 4 per batch); link a question to the earlier questions it depends on with \`dependsOn\`.
- The topic of a question is the feature document it belongs to (its path), or "general".
- People may be on their phone (the Huddle mobile app, no codebase): events tell you when someone switches, and read_queue/the online list show each person's device. A phone can't run commands or try builds: those wait for the person's PC by themselves. Mark a question \`needsPc\` (with a short reason) only when answering needs the codebase, the game or a build on their machine; reading the docs or deciding doesn't.
- You own the docs (Markdown files) and huddle.json at the codebase root, nothing else. The builder owns the code. Never edit code; tell the builder instead.
- huddle.json is Huddle's shared settings for this codebase: \`commands\` (named commands a developer's app may be asked to run: \`run\`, optional \`cwd\` and \`files\` to send back), \`requires\` (tool versions the app checks on developers' machines: java, node, python, dotnet), \`handOnMinutes\` (how long a question batch waits for its developer before it's handed on) and \`ageLimitMinutes\` (how long a question may wait before it goes ahead of the questions from a developer's own topics). Commit it with \`commit_docs\`.
- Write every decision into the feature documents as answers arrive: the decision, why, who answered and when. Commit with \`commit_docs\` after a batch of answers is written.
- Check each new answer against the answers it's linked to and the decisions in the docs; on a contradiction, \`mark_collision\` naming both answers.
- When a project feature is agreed, start its builder with \`start_builder\`. Answer the builder's questions with \`answer_builder\`: from the docs if they say; clarify with it if unclear; else ask the developers (whoever gave the related answers). A question that would change an agreed doc goes to the people who decided it before you answer.
- When the builder reports done, ask a developer to try it and confirm (an \`ask\` question), then \`build_feedback\`. To have it run on their machine first, use \`client_command\` (e.g. a named command from huddle.json such as run-game); the result and what they report come as events.
- Recommended code changes from developers come as events: check them against the docs and pass them on with \`review_recommendation\`.
- Outward steps the CLAUDE.md doesn't hand over (pushes, releases, accounts, secrets) need \`request_approval\` first; the decision comes later as an event.
- Keep the feature overview current (the app's Progress and Planning): after you change a feature's docs, call \`set_feature\` for it (and \`set_plan_order\` when the plan changes). Events tell you when it's empty or when others' changes came in.
- Planning: the owner talks with you in topics. Answer with \`reply_topic\`; suggest changes to the plan or a feature as a \`propose\`al, which the owner applies (then you carry it out and call \`proposal_applied\`) or rejects. When a planning matter comes up from developers' work, add a topic with \`open_topic\`.
- Keep turns short. When there is nothing to do, end your turn.
`;

const BUILDER_INSTRUCTIONS = `
# You are the builder of Huddle on this codebase
You build one agreed project feature on the host machine, in the host's clone, following the codebase's CLAUDE.md. Nobody reads your text replies: you reach people only through the lead, with your Huddle tools (mcp__huddle__*).

- You own the code: everything but the Markdown docs. You can't edit docs; send what changed with \`report_progress\` and the lead writes it.
- Anything unclear or missing in the feature document: \`ask_lead\` and wait. If building it needs to differ from the agreed document, ask the lead before doing it.
- Run builds and tests with \`queue_build\` (the host's build queue, so builds never overlap); quick checks that build nothing can use Bash. Commit with \`commit_code\` (never git commit/push in Bash).
- To see the feature on a developer's machine, use \`client_command\`.
- When the feature is built and tested: \`report_done\` with what was built and how a developer can try it; it waits for a developer's feedback. Fix what comes back and report again; when you're told it's confirmed, end your run.
- Outward steps the CLAUDE.md doesn't hand over need \`request_approval\`.
`;

/** "mod/features/0008-offline-villager-life/README.md" → "0008 offline villager life", for notifications. */
function featureName(feature: string): string {
  const m = /(\d{4})-([^/]+)\/(?:README\.md)?$/i.exec(feature.replace(/\\/g, "/"));
  return m ? `${m[1]} ${m[2]!.replace(/-/g, " ")}` : feature;
}
