// The Claude side of the host (host feature 0003): one lead session woken by events, and
// one builder at a time. The lead owns the docs and runs every discussion through the
// desk; the builder owns the code, asks the lead and waits, and ends when a developer
// confirms its feature. Usage limits pause the host until they reset.
import { z } from "zod";
import type { AgentRunner, Role, ToolDef, Turn, TurnResult } from "./agent.js";
import type { Desk, Option } from "./desk.js";
import { commitOwn, pullIfTracking } from "./git.js";
import type { Host } from "./host.js";
import { silentLogger, type Logger } from "./log.js";
import { guard } from "./ownership.js";
import type { Store } from "./store.js";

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
  }

  private get db() {
    return this.store.db;
  }

  private iso(): string {
    return this.now().toISOString();
  }

  // ---- lifecycle ----------------------------------------------------------------

  start(): void {
    const d = this.desk;
    d.on("answered", (a) => this.event(`${a.by} answered Q${a.questionId} "${a.question}": ${a.answer} (answer ${a.answerId}). Check it against linked answers and the docs; write it into the docs.`));
    d.on("review", (q) => this.event(`Q${q}'s linked questions are answered: review it, then release_question (optionally rewritten) or drop_question.`));
    d.on("skipped", (s) => this.event(`${s.developer} skipped Q${s.questionId}: ${s.reason} (it comes back to them later).`));
    d.on("passed", (p) => this.event(`${p.developer} passed Q${p.questionId} on${p.reason ? `: ${p.reason}` : ""}.`));
    d.on("handedOn", (h) => this.event(`Q${h.questionId} was handed on from ${h.from ?? "nobody"} (${h.note}).`));
    d.on("clarification", (c) => this.event(`Clarification ${c.id} on Q${c.questionId} from ${c.developer}: "${c.text}". Answer with reply_clarification (you may rewrite the question).`));
    d.on("message", (m) => this.event(`Message ${m.id} from ${m.developer}${m.questionId ? ` (about Q${m.questionId})` : ""}: "${m.text}". Answer with reply_message; act on it if it asks for something.`));
    d.on("collisionSettled", (c) => this.event(`Collision ${c.id} was settled (${c.how === "agreed" ? "the two agreed" : "the owner decided"}): ${c.outcome}. Write the outcome into the docs.`));

    // After a restart: waiting approvals and builder questions lost their waiters.
    const lost = this.db.prepare("SELECT id, what FROM approvals WHERE state = 'waiting' AND requested_by = 'lead'").all() as Row[];
    this.db.prepare("UPDATE approvals SET state = 'declined', note = 'the host restarted before a decision', decided_at = ? WHERE state = 'waiting'").run(this.iso());
    for (const r of lost) this.event(`Approval ${String(r.id)} ("${String(r.what)}") was lost when the host restarted; ask again if it's still needed.`);
    this.db.prepare("UPDATE builder_questions SET handling = 'lost: host restarted' WHERE answer IS NULL AND handling IS NULL").run();
    const building = this.db.prepare("SELECT id FROM builder_queue WHERE state = 'building'").get() as Row | undefined;
    if (building) this.runBuilder(Number(building.id), "The host restarted. Any ask_lead, report_done or request_approval call you were waiting on was lost: check where you are and carry on (ask again if needed).");
    else this.maybeStartBuilder();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    if (this.resumeTimer) clearTimeout(this.resumeTimer);
    await Promise.allSettled([this.leadRunning, this.builderRunning]);
  }

  /** Something the lead should know; events close together share one turn (decision 1). */
  event(text: string): void {
    this.events.push(text);
    this.log("info", `lead event: ${text.slice(0, 140)}`);
    this.schedule();
  }

  private schedule(): void {
    if (this.stopped || this.paused || this.leadRunning || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.leadRunning = this.leadLoop().finally(() => {
        this.leadRunning = null;
        if (this.events.length) this.schedule();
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
    while (this.events.length && !this.paused && !this.stopped) {
      const batch = this.events.splice(0);
      const pullError = await pullIfTracking(this.codebase);
      if (pullError) this.log("warn", pullError);
      const session = this.currentSession("lead");
      const handover = session ? null : this.lastHandover();
      const prompt = [
        handover ? `You take over as the lead. Hand-over from the previous lead:\n${handover}\n` : session ? "" : "You are starting as the lead of this codebase. Read its CLAUDE.md and the feature index to see where things are.\n",
        `New events (${this.iso()}):`,
        ...batch.map((e) => `- ${e}`),
        "",
        "Act on them with your tools, then end your turn.",
      ].join("\n");
      const result = await this.runTurn("lead", prompt, session, this.leadTools(), LEAD_INSTRUCTIONS);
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
      LEAD_INSTRUCTIONS,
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
    if (this.stopped || this.paused || this.builderRunning) return;
    const next = this.db.prepare("SELECT * FROM builder_queue WHERE state = 'waiting' ORDER BY id LIMIT 1").get() as Row | undefined;
    if (!next) return;
    const id = Number(next.id);
    this.db.prepare("UPDATE builder_queue SET state = 'building', started_at = ? WHERE id = ?").run(this.iso(), id);
    const note = next.note ? `\nThe lead's note: ${String(next.note)}` : "";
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
      const done = this.confirmed.has(builderId);
      this.db.prepare("UPDATE builder_queue SET state = ?, ended_at = ? WHERE id = ?").run(done ? "done" : "stopped", this.iso(), builderId);
      if (sessionRow) this.db.prepare("UPDATE sessions SET ended_at = ?, end_reason = ? WHERE id = ?").run(this.iso(), done ? "confirmed" : (result.error ?? "ended"), sessionRow.id);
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

  // ---- usage limits (product decision 25) -------------------------------------------

  private pause(reason: string, resetsAt?: number): void {
    if (this.paused) return;
    const until = resetsAt ? resetsAt * 1000 : Date.now() + this.limitRetryMs;
    this.paused = { reason, until };
    const when = new Date(until).toLocaleString();
    this.log("warn", `paused: ${reason}; trying again at ${when}`);
    this.host.setState("paused", `${reason}; back at about ${when}`);
    this.resumeTimer = setTimeout(() => this.resume(), Math.max(1000, until - Date.now()));
  }

  resume(): void {
    if (!this.paused) return;
    this.paused = null;
    this.log("info", "resuming after the usage limit");
    this.host.setState("running");
    const building = this.db.prepare("SELECT id FROM builder_queue WHERE state = 'building'").get() as Row | undefined;
    if (building && !this.builderRunning) this.runBuilder(Number(building.id), "The host was paused at the usage limit and has resumed: carry on where you were.");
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
      guard: (name, input) => guard(role, this.codebase, name, input),
    };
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
    // The SDK reports a resumed session's usage cumulatively: these are session totals.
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
          "Add a question for the developers (host 0002). The FIRST option is the recommended one. Use the same `group` for related questions of one topic so they're delivered together (up to 4). Put question ids it depends on in `dependsOn`: it's held until they're answered, then you review it. topic: the feature document's path in the codebase, or \"general\".",
        schema: {
          topic: z.string(),
          text: z.string(),
          options: z.array(optionSchema).min(2).max(6),
          multiSelect: z.boolean().optional(),
          group: z.string().optional(),
          dependsOn: z.array(z.number().int()).optional(),
        },
        handler: async (a) => {
          const id = d.ask({ topic: String(a.topic), text: String(a.text), options: opts(a.options), multiSelect: Boolean(a.multiSelect), ...(a.group ? { group: String(a.group) } : {}), ...(a.dependsOn ? { dependsOn: a.dependsOn as number[] } : {}), createdBy: "lead" });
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
        handler: async (a) => {
          const id = Number(a.builderQuestionId);
          const r = this.db.prepare("SELECT answer FROM builder_questions WHERE id = ?").get(id) as Row | undefined;
          if (!r) throw new Error(`no builder question ${id}`);
          if (r.answer != null) throw new Error(`builder question ${id} is already answered`);
          this.db.prepare("UPDATE builder_questions SET answer = ?, handling = ?, question_id = ?, answered_at = ? WHERE id = ?").run(String(a.answer), String(a.handling), a.questionId ? Number(a.questionId) : null, this.iso(), id);
          const w = this.builderAnswers.get(id);
          this.builderAnswers.delete(id);
          w?.resolve(String(a.answer));
          return w ? "sent to the builder" : "recorded (the builder isn't waiting on it any more)";
        },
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
      this.approvalTool("lead"),
      {
        name: "commit_docs",
        description:
          "Commit your doc changes (Markdown only) in a repo of the codebase (`repo`: its folder, \".\" for the root; commit submodules first, then the root). push: only if the codebase's CLAUDE.md hands pushing over (quote the rule in handedOverBy) or the owner approved it (approvalId).",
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
          return answer;
        },
      },
      {
        name: "report_progress",
        description: "Tell the lead what you've built or decided, so it can write it into the docs (you can't edit docs).",
        schema: { text: z.string() },
        handler: async (a) => {
          this.event(`Builder progress on ${feature}: ${String(a.text)}`);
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
          const r = await fb;
          return r.confirmed ? `Confirmed by the developer (${r.notes}). Your work on ${feature} is done: end your run.` : `Not yet: ${r.notes}\nFix it, test, commit and report_done again.`;
        },
      },
      this.approvalTool("builder"),
      {
        name: "commit_code",
        description:
          "Commit your code changes (everything but Markdown docs) in a repo of the codebase (`repo`: its folder, \".\" for the root; submodules first, then the root). push: only if the codebase's CLAUDE.md hands pushing over (quote the rule in handedOverBy) or the owner approved it (approvalId).",
        schema: { message: z.string(), repo: z.string().optional(), push: z.boolean().optional(), handedOverBy: z.string().optional(), approvalId: z.number().int().optional() },
        handler: (a) => this.commit("builder", a),
      },
    ];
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
        const r = await this.requestApproval(role, String(a.what), String(a.why));
        return r.approve ? `approved (approval ${r.approvalId})${r.note ? `: ${r.note}` : ""}` : `declined${r.note ? `: ${r.note}` : ""}`;
      },
    };
  }

  private async commit(role: Role, a: Record<string, unknown>): Promise<string> {
    const wantsPush = Boolean(a.push);
    const handedOver = typeof a.handedOverBy === "string" && a.handedOverBy.trim().length > 0;
    if (wantsPush && !handedOver && !this.approved(a.approvalId as number | undefined)) {
      throw new Error("pushing needs the codebase's rule that hands it over (handedOverBy) or an approved request_approval (approvalId)");
    }
    const result = await commitOwn({ role, codebase: this.codebase, repo: String(a.repo ?? "."), message: String(a.message), push: wantsPush });
    this.log("info", `${role} ${result}${wantsPush ? ` (push: ${handedOver ? `handed over: ${String(a.handedOverBy).slice(0, 80)}` : `approval ${String(a.approvalId)}`})` : ""}`);
    return result;
  }
}

const LEAD_INSTRUCTIONS = `
# You are the lead of Huddle on this codebase
Several developers work on this codebase through Huddle: they answer question batches in a terminal client. You run on the host machine, in the host's clone. Nobody reads your text replies: people only see what you send through your Huddle tools (mcp__huddle__*).

- Follow the codebase's CLAUDE.md for the development process. Where it says to ask the user (e.g. with AskUserQuestion), use the \`ask\` tool instead: the first option is the recommended one; group related questions of one topic with the same \`group\` (about 4 per batch); link a question to the earlier questions it depends on with \`dependsOn\`.
- The topic of a question is the feature document it belongs to (its path), or "general".
- You own the docs (Markdown files) and nothing else. The builder owns the code. Never edit code; tell the builder instead.
- Write every decision into the feature documents as answers arrive: the decision, why, who answered and when. Commit with \`commit_docs\` after a batch of answers is written.
- Check each new answer against the answers it's linked to and the decisions in the docs; on a contradiction, \`mark_collision\` naming both answers.
- When a project feature is agreed, start its builder with \`start_builder\`. Answer the builder's questions with \`answer_builder\`: from the docs if they say; clarify with it if unclear; else ask the developers (whoever gave the related answers). A question that would change an agreed doc goes to the people who decided it before you answer.
- When the builder reports done, ask a developer to try it and confirm (an \`ask\` question), then \`build_feedback\`.
- Outward steps the CLAUDE.md doesn't hand over (pushes, releases, accounts, secrets) need \`request_approval\` first; the decision comes later as an event.
- Keep turns short. When there is nothing to do, end your turn.
`;

const BUILDER_INSTRUCTIONS = `
# You are the builder of Huddle on this codebase
You build one agreed project feature on the host machine, in the host's clone, following the codebase's CLAUDE.md. Nobody reads your text replies: you reach people only through the lead, with your Huddle tools (mcp__huddle__*).

- You own the code: everything but the Markdown docs. You can't edit docs; send what changed with \`report_progress\` and the lead writes it.
- Anything unclear or missing in the feature document: \`ask_lead\` and wait. If building it needs to differ from the agreed document, ask the lead before doing it.
- Run the tests yourself. Commit with \`commit_code\` (never git commit/push in Bash).
- When the feature is built and tested: \`report_done\` with what was built and how a developer can try it; it waits for a developer's feedback. Fix what comes back and report again; when you're told it's confirmed, end your run.
- Outward steps the CLAUDE.md doesn't hand over need \`request_approval\`.
`;
