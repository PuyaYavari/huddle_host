// The desk (host feature 0002): questions, their links, routing, batches, hand-on,
// clarifications, messages to the lead, collisions and the activity log. The lead (host
// 0003) works it through the "lead API" methods; the Host forwards client messages to
// the "developer API" methods and delivers what the desk sends through `notify`.
import { EventEmitter } from "node:events";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, normalize } from "node:path";
import type { AnswerInput, AnswerView, Device, HostMessage, QuestionView, WithoutId } from "@huddle/protocol";
import type { Developer, Store } from "./store.js";

export const BATCH_SIZE = 4; // product decision 23
export const DEFAULT_HAND_ON_MS = 60 * 60_000; // product decision 21
export const DEFAULT_AGE_LIMIT_MS = 15 * 60_000; // host 0002 decision 15

export class DeskError extends Error {
  constructor(
    readonly code: "bad_message" | "not_allowed" | "not_found" | "conflict",
    message: string,
  ) {
    super(message);
  }
}

export interface Option {
  label: string;
  description?: string;
}

/** What the lead gives the `ask` tool (host 0002 decision 3). The first option is the recommended one. */
export interface AskSpec {
  topic: string;
  text: string;
  options: (Option | string)[];
  multiSelect?: boolean;
  /** Questions with the same group and topic are delivered together. */
  group?: string;
  /** Questions this one depends on; it's held until they're answered (decision 8). */
  dependsOn?: number[];
  /** A developer's name: the question is for them only and waits for them (host 0002 decision 16). */
  for?: string;
  /** Answering needs the codebase, the game or a build: why (host 0008 decision 1). Never batched for a phone. */
  needsPc?: string;
  createdBy?: string;
}

export interface Rewrite {
  text?: string;
  options?: (Option | string)[];
  multiSelect?: boolean;
}

export interface DeskEvents {
  /** A held question's links are all answered: the lead may rewrite, drop or release it (decision 8). */
  review: [questionId: number];
  answered: [answer: AnswerView];
  skipped: [info: { questionId: number; developer: string; reason: string }];
  passed: [info: { questionId: number; developer: string; reason?: string }];
  handedOn: [info: { questionId: number; from: string | null; note: string }];
  clarification: [info: { id: number; questionId: number; developer: string; text: string }];
  message: [info: { id: number; developer: string; text: string; questionId: number | null }];
  collisionSettled: [info: { id: number; outcome: string; how: "agreed" | "owner" }];
}

type Row = Record<string, unknown>;
type Notify = (developerId: number, message: WithoutId<HostMessage>) => void;

interface QuestionRow {
  id: number;
  topic_id: number;
  text: string;
  options: string;
  multi_select: number;
  group_key: string | null;
  state: string;
  target_id: number | null;
  target_since: string | null;
  /** Addressed by the lead to this developer: kept for them, never handed on by the timer. */
  for_id: number | null;
  skipped_by: number | null;
  context_note: string | null;
  batch_id: number | null;
  created_at: string;
  opened_at: string | null;
  /** Why answering needs a PC (host 0008 decision 1), or null. */
  needs_pc: string | null;
}

export interface DeskOptions {
  store: Store;
  /** The codebase folder: topics are feature documents in it (decision 4). */
  codebase: string;
  handOnMs?: number;
  /** A question waiting longer than this goes ahead of the topic preference (host 0002 decision 15). */
  ageLimitMs?: number;
  now?: () => Date;
}

function toOptions(options: (Option | string)[]): Option[] {
  return options.map((o) => (typeof o === "string" ? { label: o } : o));
}

export class Desk extends EventEmitter<DeskEvents> {
  private readonly store: Store;
  private readonly codebase: string;
  readonly handOnMs: number;
  readonly ageLimitMs: number;
  private readonly now: () => Date;
  private notify: Notify = () => {};
  private isOnline: (developerId: number) => boolean = () => false;
  private deviceOf: (developerId: number) => Device | null = () => null;
  private claimerCache = new Map<string, { mtimeMs: number; names: string[] }>();

  constructor(options: DeskOptions) {
    super();
    this.store = options.store;
    this.codebase = options.codebase;
    this.handOnMs = options.handOnMs ?? DEFAULT_HAND_ON_MS;
    this.ageLimitMs = options.ageLimitMs ?? DEFAULT_AGE_LIMIT_MS;
    this.now = options.now ?? (() => new Date());
  }

  /** The Host connects the desk to its clients. */
  attach(notify: Notify, isOnline: (developerId: number) => boolean, deviceOf?: (developerId: number) => Device | null): void {
    this.notify = notify;
    this.isOnline = isOnline;
    if (deviceOf) this.deviceOf = deviceOf;
  }

  private onPhone(developerId: number): boolean {
    return this.deviceOf(developerId) === "phone";
  }

  private get db() {
    return this.store.db;
  }

  private iso(): string {
    return this.now().toISOString();
  }

  // ---- lead API ---------------------------------------------------------------

  /** Adds a question (decision 3). Held while any question it depends on is unanswered. */
  ask(spec: AskSpec): number {
    const text = spec.text?.trim();
    if (!text) throw new DeskError("bad_message", "a question needs text");
    const options = toOptions(spec.options ?? []);
    if (options.length < 2 || options.length > 6) throw new DeskError("bad_message", "a question needs 2 to 6 options, the recommended one first");
    const deps = [...new Set(spec.dependsOn ?? [])];
    const forDev = spec.for?.trim() ? this.store.developerByName(spec.for.trim()) : null;
    if (spec.for?.trim() && (!forDev || forDev.revoked)) throw new DeskError("not_found", `no developer named ${spec.for}`);
    // "For Bob: ..." in the text without `for` would go to anyone; make the asker address it instead.
    if (!forDev) {
      const named = this.store.developers().find((d) => !d.revoked && new RegExp(`^(for|to|@)\\s*${d.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}])`, "iu").test(text));
      if (named) throw new DeskError("bad_message", `the question starts with "${text.slice(0, named.name.length + 4)}" but isn't addressed: set \`for\` to "${named.name}" so only they get it, and leave the name out of the text`);
    }
    const id = this.store.transaction(() => {
      for (const d of deps) {
        if (!this.db.prepare("SELECT 1 FROM questions WHERE id = ?").get(d)) throw new DeskError("not_found", `no question ${d} to depend on`);
      }
      const topicId = this.topicId(spec.topic);
      const now = this.iso();
      const res = this.db
        .prepare(
          `INSERT INTO questions (topic_id, text, options, multi_select, group_key, state, for_id, needs_pc, created_by, created_at)
           VALUES (?, ?, ?, ?, ?, 'held', ?, ?, ?, ?)`,
        )
        .run(topicId, text, JSON.stringify(options), spec.multiSelect ? 1 : 0, spec.group ?? null, forDev?.id ?? null, spec.needsPc?.trim() || null, spec.createdBy ?? "lead", now);
      const qid = Number(res.lastInsertRowid);
      for (const d of deps) this.db.prepare("INSERT INTO question_links (question_id, depends_on) VALUES (?, ?)").run(qid, d);
      this.log("asked", null, qid, text);
      // Links already answered when asked: the lead wrote it knowing them; route it to who answered.
      if (this.unansweredLinks(qid).length === 0) this.open(qid, forDev?.id ?? (deps.length ? this.linkAnswerer(qid) : null), null);
      return qid;
    });
    this.changed();
    return id;
  }

  /** Releases a question the lead reviewed, optionally rewritten; it goes to whoever gave the linked answer (decision 8). */
  release(questionId: number, rewrite?: Rewrite): void {
    this.store.transaction(() => {
      const q = this.question(questionId);
      if (q.state !== "review" && q.state !== "held") throw new DeskError("conflict", `question ${questionId} is ${q.state}, not waiting for review`);
      if (this.unansweredLinks(questionId).length) throw new DeskError("conflict", `question ${questionId} still waits on ${this.unansweredLinks(questionId).join(", ")}`);
      if (rewrite) this.applyRewrite(questionId, rewrite);
      this.open(questionId, q.for_id ?? this.linkAnswerer(questionId), null);
      this.log("released", null, questionId, rewrite ? "released, rewritten" : "released");
    });
    this.changed();
  }

  /** Rewrites a question that isn't answered yet; a delivered one is updated in the holder's batch. */
  rewrite(questionId: number, rewrite: Rewrite): void {
    let holder: { developerId: number; batchId: number } | null = null;
    this.store.transaction(() => {
      const q = this.question(questionId);
      if (!["held", "review", "open", "assigned"].includes(q.state)) throw new DeskError("conflict", `question ${questionId} is ${q.state}`);
      this.applyRewrite(questionId, rewrite);
      this.log("rewritten", null, questionId, rewrite.text ?? "options changed");
      if (q.state === "assigned" && q.batch_id !== null) {
        const b = this.db.prepare("SELECT developer_id FROM batches WHERE id = ?").get(q.batch_id) as Row;
        holder = { developerId: Number(b.developer_id), batchId: q.batch_id };
      }
    });
    if (holder) {
      const h = holder as { developerId: number; batchId: number };
      this.notify(h.developerId, { type: "batch.updated", batchId: h.batchId, question: this.questionView(questionId, h.developerId) });
    }
  }

  /** Who works on a topic, and its questions and answers, for the lead (read_topic_state). */
  topicState(topic: string): { topic: string; claimers: string[]; members: string[]; questions: { id: number; text: string; state: string; answers: string[] }[] } {
    const path = this.normalizeTopic(topic);
    const t = this.db.prepare("SELECT id FROM topics WHERE path = ?").get(path) as Row | undefined;
    const members = t
      ? (this.db.prepare("SELECT developer_id FROM topic_members WHERE topic_id = ?").all(Number(t.id)) as Row[]).map((r) => this.store.developerById(Number(r.developer_id))!.name)
      : [];
    const questions = t
      ? (this.db.prepare("SELECT id, text, state FROM questions WHERE topic_id = ? ORDER BY id").all(Number(t.id)) as Row[]).map((r) => ({
          id: Number(r.id),
          text: String(r.text),
          state: String(r.state),
          answers: (this.db.prepare("SELECT a.summary, d.name FROM answers a JOIN developers d ON d.id = a.developer_id WHERE a.question_id = ? ORDER BY a.id").all(Number(r.id)) as Row[]).map(
            (a) => `${a.name}: ${a.summary}`,
          ),
        }))
      : [];
    return { topic: path, claimers: this.claimers(path), members, questions };
  }

  /** Drops a question; it may have become moot (decision 8). */
  drop(questionId: number, reason = "dropped by the lead"): void {
    this.store.transaction(() => {
      const q = this.question(questionId);
      if (q.state === "answered" || q.state === "dropped") throw new DeskError("conflict", `question ${questionId} is already ${q.state}`);
      if (q.state === "assigned") this.removeFromBatch(q, reason);
      this.db.prepare("UPDATE questions SET state = 'dropped', batch_id = NULL WHERE id = ?").run(questionId);
      this.log("dropped", null, questionId, reason);
    });
    this.changed();
  }

  /**
   * The lead's reply to a "question about this", optionally rewriting the question (decision 10).
   * Shown in the batch while it's open; otherwise as a notice, now or when they connect.
   */
  replyClarification(clarificationId: number, reply: string, rewrite?: Rewrite): void {
    let developerId = 0;
    this.store.transaction(() => {
      const c = this.db.prepare("SELECT * FROM clarifications WHERE id = ?").get(clarificationId) as Row | undefined;
      if (!c) throw new DeskError("not_found", `no clarification ${clarificationId}`);
      if (c.reply != null) throw new DeskError("conflict", `clarification ${clarificationId} already has a reply`);
      const questionId = Number(c.question_id);
      const batchId = Number(c.batch_id);
      this.db.prepare("UPDATE clarifications SET reply = ?, replied_at = ? WHERE id = ?").run(reply, this.iso(), clarificationId);
      if (rewrite) this.applyRewrite(questionId, rewrite);
      this.resumeTimerIfClear(batchId);
      this.log("clarified", null, questionId, reply);
      developerId = Number(c.developer_id);
    });
    this.deliverClarifications(developerId);
  }

  /** Sends clarification replies not yet seen: in the open batch, or as a notice. */
  private deliverClarifications(developerId: number): void {
    if (!this.isOnline(developerId)) return;
    const rows = this.db
      .prepare("SELECT * FROM clarifications WHERE developer_id = ? AND reply IS NOT NULL AND reply_delivered = 0 ORDER BY id")
      .all(developerId) as Row[];
    const active = this.activeBatchRow(developerId)?.id;
    for (const r of rows) {
      const questionId = Number(r.question_id);
      const inOpenBatch = active === Number(r.batch_id) && this.batchQuestionIds(active).includes(questionId);
      if (inOpenBatch) {
        this.notify(developerId, { type: "batch.updated", batchId: active!, question: this.questionView(questionId, developerId) });
      } else {
        this.notify(developerId, {
          type: "clarification.reply",
          clarificationId: Number(r.id),
          questionId,
          question: this.question(questionId).text,
          text: String(r.text),
          reply: String(r.reply),
        });
      }
      this.db.prepare("UPDATE clarifications SET reply_delivered = 1 WHERE id = ?").run(Number(r.id));
    }
  }

  /** The lead's reply to a free-text message (decision 14); delivered now or when they connect. */
  replyMessage(messageId: number, reply: string): void {
    const m = this.db.prepare("SELECT * FROM messages_to_lead WHERE id = ?").get(messageId) as Row | undefined;
    if (!m) throw new DeskError("not_found", `no message ${messageId}`);
    this.db.prepare("UPDATE messages_to_lead SET reply = ?, replied_at = ?, reply_delivered = 0 WHERE id = ?").run(reply, this.iso(), messageId);
    this.log("replied", Number(m.developer_id), null, reply);
    this.deliverReplies(Number(m.developer_id));
  }

  /** The lead marks two answers as contradicting (decision 7); the two people are asked to agree. */
  markCollision(answerA: number, answerB: number, note: string): number {
    const id = this.store.transaction(() => {
      const a = this.answerRow(answerA);
      const b = this.answerRow(answerB);
      if (a.kind !== "answer" || b.kind !== "answer") throw new DeskError("bad_message", "a collision is between two answers, not skips or passes");
      if (a.developer_id === b.developer_id) throw new DeskError("conflict", "both answers are from the same person: ask them instead");
      const res = this.db
        .prepare("INSERT INTO collisions (answer_a, answer_b, note, state, created_at) VALUES (?, ?, ?, 'asking', ?)")
        .run(answerA, answerB, note, this.iso());
      const cid = Number(res.lastInsertRowid);
      this.log("collision", null, Number(a.question_id), `answers ${answerA} and ${answerB}: ${note}`);
      return cid;
    });
    const c = this.collisionRow(id);
    this.deliverCollision(c, Number(this.answerRow(answerA).developer_id));
    this.deliverCollision(c, Number(this.answerRow(answerB).developer_id));
    return id;
  }

  /** Recent answers, for the lead to read and compare. */
  answers(limit = 50): AnswerView[] {
    return (this.db.prepare("SELECT id FROM answers WHERE kind = 'answer' ORDER BY id DESC LIMIT ?").all(limit) as Row[]).map((r) => this.answerView(Number(r.id)));
  }

  questionInfo(questionId: number): { id: number; topic: string; text: string; state: string; options: Option[] } {
    const q = this.question(questionId);
    return { id: q.id, topic: this.topicPath(q.topic_id), text: q.text, state: q.state, options: JSON.parse(q.options) as Option[] };
  }

  // ---- developer API (called by the Host for a client's messages) ---------------

  /** "Get next question batch": the person's open batch again, or a new one, or null (decisions 5-6). */
  requestBatch(developerId: number): WithoutId<Extract<HostMessage, { type: "batch" }>> | null {
    const batchId = this.store.transaction(() => {
      const active = this.activeBatchRow(developerId);
      if (active) return active.id;
      const candidates = this.candidates(developerId);
      if (candidates.length === 0) return null;
      const first = candidates[0]!;
      const picked =
        first.group_key === null
          ? [first]
          : candidates.filter((q) => q.topic_id === first.topic_id && q.group_key === first.group_key).slice(0, BATCH_SIZE);
      const now = this.iso();
      const res = this.db.prepare("INSERT INTO batches (developer_id, delivered_at) VALUES (?, ?)").run(developerId, now);
      const bid = Number(res.lastInsertRowid);
      picked.forEach((q, i) => {
        this.db.prepare("INSERT INTO batch_questions (batch_id, question_id, position) VALUES (?, ?, ?)").run(bid, q.id, i);
        this.db.prepare("UPDATE questions SET state = 'assigned', batch_id = ? WHERE id = ?").run(bid, q.id);
      });
      this.log("delivered", developerId, null, `batch ${bid}: questions ${picked.map((q) => q.id).join(", ")}`);
      return bid;
    });
    if (batchId === null) return null;
    this.changed();
    return this.batchMessage(batchId, developerId);
  }

  /** The batch someone is answering, if any: re-sent after a reconnect (host 0001 decision 8). */
  activeBatch(developerId: number): WithoutId<Extract<HostMessage, { type: "batch" }>> | null {
    const b = this.activeBatchRow(developerId);
    return b ? this.batchMessage(b.id, developerId) : null;
  }

  /** Submit: every question answered, skipped or passed (decision 9). Answers are final (decision 11). */
  submit(developerId: number, batchId: number, inputs: AnswerInput[], stop = false): void {
    const answered: AnswerView[] = [];
    const later: (() => void)[] = [];
    this.store.transaction(() => {
      const b = this.activeBatchRow(developerId);
      if (!b || b.id !== batchId) throw new DeskError("conflict", `batch ${batchId} isn't yours to answer (handed on or already submitted?)`);
      const qids = this.batchQuestionIds(batchId);
      const given = inputs.map((a) => a.questionId);
      if (new Set(given).size !== given.length) throw new DeskError("bad_message", "a question is answered twice");
      const missing = qids.filter((q) => !given.includes(q));
      const extra = given.filter((q) => !qids.includes(q));
      if (missing.length && !stop) throw new DeskError("bad_message", `questions ${missing.join(", ")} need an answer, a skip or a pass`);
      if (extra.length) throw new DeskError("bad_message", `questions ${extra.join(", ")} aren't in this batch`);
      const dev = this.store.developerById(developerId)!;
      const now = this.iso();
      for (const input of inputs) {
        const q = this.question(input.questionId);
        const options = JSON.parse(q.options) as Option[];
        let summary: string;
        if (input.kind === "answer") {
          const choices = [...new Set(input.choices)];
          if (choices.some((c) => c >= options.length)) throw new DeskError("bad_message", `question ${q.id} has no such option`);
          if (!q.multi_select && choices.length > 1) throw new DeskError("bad_message", `question ${q.id} takes one option`);
          if (!q.multi_select && choices.length === 1 && input.other) throw new DeskError("bad_message", `question ${q.id} takes one option or Other, not both`);
          if (choices.length === 0 && !input.other) throw new DeskError("bad_message", `question ${q.id} needs an option or Other text`);
          summary = [...choices.map((c) => options[c]!.label), ...(input.other ? [`Other: ${input.other}`] : [])].join("; ");
          const res = this.db
            .prepare("INSERT INTO answers (question_id, batch_id, developer_id, kind, choices, other, summary, at) VALUES (?, ?, ?, 'answer', ?, ?, ?, ?)")
            .run(q.id, batchId, developerId, JSON.stringify(choices), input.other ?? null, summary, now);
          this.db.prepare("UPDATE questions SET state = 'answered', batch_id = NULL, answered_at = ? WHERE id = ?").run(now, q.id);
          this.db.prepare("INSERT OR IGNORE INTO topic_members (topic_id, developer_id, first_answered_at) VALUES (?, ?, ?)").run(q.topic_id, developerId, now);
          this.log("answered", developerId, q.id, summary);
          answered.push(this.answerView(Number(res.lastInsertRowid)));
          // Held questions that waited on this one may now be reviewed (decision 8).
          for (const r of this.db.prepare("SELECT question_id FROM question_links WHERE depends_on = ?").all(q.id) as Row[]) {
            const dep = this.question(Number(r.question_id));
            if (dep.state === "held" && this.unansweredLinks(dep.id).length === 0) {
              this.db.prepare("UPDATE questions SET state = 'review' WHERE id = ?").run(dep.id);
              later.push(() => this.emit("review", dep.id));
            }
          }
        } else if (input.kind === "skip") {
          summary = `skipped: ${input.reason}`;
          this.db
            .prepare("INSERT INTO answers (question_id, batch_id, developer_id, kind, reason, summary, at) VALUES (?, ?, ?, 'skip', ?, ?, ?)")
            .run(q.id, batchId, developerId, input.reason, summary, now);
          // Comes back to the same person later (decision 9).
          this.db
            .prepare("UPDATE questions SET state = 'open', batch_id = NULL, target_id = ?, target_since = ?, skipped_by = ?, context_note = ? WHERE id = ?")
            .run(developerId, now, developerId, `You skipped this earlier: ${input.reason}`, q.id);
          this.log("skipped", developerId, q.id, input.reason);
          later.push(() => this.emit("skipped", { questionId: q.id, developer: dev.name, reason: input.reason }));
        } else {
          summary = `passed${input.reason ? `: ${input.reason}` : ""}`;
          this.db
            .prepare("INSERT INTO answers (question_id, batch_id, developer_id, kind, reason, summary, at) VALUES (?, ?, ?, 'pass', ?, ?, ?)")
            .run(q.id, batchId, developerId, input.reason ?? null, summary, now);
          // "Ask someone else": back to routing, never to them again, with context; no longer addressed to anyone.
          this.db.prepare("UPDATE questions SET for_id = NULL WHERE id = ?").run(q.id);
          this.reroute(q.id, developerId, `${dev.name} passed this on${input.reason ? `: ${input.reason}` : ""}`);
          this.log("passed", developerId, q.id, input.reason ?? "");
          later.push(() => this.emit("passed", { questionId: q.id, developer: dev.name, reason: input.reason }));
        }
      }
      // "Stop here": the rest goes back to the available questions, kept for whoever it was kept for (host 0002 decision 17).
      for (const qid of missing) {
        this.db.prepare("UPDATE questions SET state = 'open', batch_id = NULL WHERE id = ?").run(qid);
        this.log("returned", developerId, qid, `${dev.name} stopped before answering it`);
      }
      this.db.prepare("UPDATE batches SET submitted_at = ? WHERE id = ?").run(now, batchId);
    });
    for (const a of answered) this.emit("answered", a);
    for (const f of later) f();
    this.changed();
  }

  /** "Question about this": goes to the lead; the hand-on timer pauses (decision 10). */
  clarify(developerId: number, batchId: number, questionId: number, text: string): number {
    const id = this.store.transaction(() => {
      const b = this.activeBatchRow(developerId);
      if (!b || b.id !== batchId) throw new DeskError("conflict", `batch ${batchId} isn't yours to answer`);
      if (!this.batchQuestionIds(batchId).includes(questionId)) throw new DeskError("bad_message", `question ${questionId} isn't in this batch`);
      const now = this.iso();
      const res = this.db
        .prepare("INSERT INTO clarifications (question_id, batch_id, developer_id, text, asked_at) VALUES (?, ?, ?, ?, ?)")
        .run(questionId, batchId, developerId, text, now);
      this.db.prepare("UPDATE batches SET paused_since = COALESCE(paused_since, ?) WHERE id = ?").run(now, batchId);
      this.log("asked lead", developerId, questionId, text);
      return Number(res.lastInsertRowid);
    });
    this.emit("clarification", { id, questionId, developer: this.store.developerById(developerId)!.name, text });
    return id;
  }

  /** A free-text message to the lead, any time (decision 14). */
  messageLead(developerId: number, text: string, questionId?: number): number {
    if (questionId !== undefined && !this.db.prepare("SELECT 1 FROM questions WHERE id = ?").get(questionId)) {
      throw new DeskError("not_found", `no question ${questionId}`);
    }
    const res = this.db
      .prepare("INSERT INTO messages_to_lead (developer_id, question_id, text, sent_at) VALUES (?, ?, ?, ?)")
      .run(developerId, questionId ?? null, text, this.iso());
    const id = Number(res.lastInsertRowid);
    this.log("message", developerId, questionId ?? null, text);
    this.emit("message", { id, developer: this.store.developerById(developerId)!.name, text, questionId: questionId ?? null });
    return id;
  }

  /** One side's choice in a collision (product decision 9): both pick the same answer → agreed; otherwise the owner decides. */
  collisionChoice(developerId: number, collisionId: number, choice: "mine" | "theirs" | "owner"): void {
    let escalate = false;
    let agreedOn: number | null = null;
    this.store.transaction(() => {
      const c = this.collisionRow(collisionId);
      if (c.state !== "asking") throw new DeskError("conflict", `collision ${collisionId} is no longer asking its two sides`);
      const a = this.answerRow(c.answer_a);
      const b = this.answerRow(c.answer_b);
      const side = Number(a.developer_id) === developerId ? "a" : Number(b.developer_id) === developerId ? "b" : null;
      if (!side) throw new DeskError("not_allowed", "this collision isn't between you and someone else");
      const mine = side === "a" ? c.answer_a : c.answer_b;
      const theirs = side === "a" ? c.answer_b : c.answer_a;
      const value = choice === "owner" ? "owner" : String(choice === "mine" ? mine : theirs);
      this.db.prepare(`UPDATE collisions SET choice_${side} = ? WHERE id = ?`).run(value, collisionId);
      this.log("collision choice", developerId, Number(a.question_id), `collision ${collisionId}: ${choice}`);
      const fresh = this.collisionRow(collisionId);
      if (value === "owner") escalate = true;
      else if (fresh.choice_a !== null && fresh.choice_b !== null) {
        if (fresh.choice_a === fresh.choice_b) agreedOn = Number(fresh.choice_a);
        else escalate = true;
      }
      if (escalate) this.db.prepare("UPDATE collisions SET state = 'owner' WHERE id = ?").run(collisionId);
    });
    if (agreedOn !== null) this.settle(collisionId, this.answerRow(agreedOn).summary, "agreed");
    else if (escalate) {
      const owner = this.store.owner();
      if (owner) this.deliverCollision(this.collisionRow(collisionId), owner.id);
    }
  }

  /** The owner settles a collision with one of the answers or their own text. */
  collisionDecide(collisionId: number, decision: { answerId?: number; text?: string }): void {
    const c = this.collisionRow(collisionId);
    if (c.state === "settled") throw new DeskError("conflict", `collision ${collisionId} is already settled`);
    let outcome: string;
    if (decision.answerId !== undefined) {
      if (decision.answerId !== c.answer_a && decision.answerId !== c.answer_b) throw new DeskError("bad_message", "that answer isn't part of this collision");
      outcome = this.answerRow(decision.answerId).summary;
    } else outcome = decision.text!;
    this.settle(collisionId, outcome, "owner");
  }

  // ---- owner API --------------------------------------------------------------

  /** Open questions with who has them and since when (decision 12). */
  queue(): Extract<HostMessage, { type: "queue" }>["questions"] {
    const rows = this.db
      .prepare("SELECT * FROM questions WHERE state IN ('held', 'review', 'open', 'assigned') ORDER BY id")
      .all() as unknown as QuestionRow[];
    return rows.map((q) => {
      const batch = q.batch_id !== null ? (this.db.prepare("SELECT developer_id FROM batches WHERE id = ?").get(q.batch_id) as Row | undefined) : undefined;
      return {
        id: q.id,
        topic: this.topicPath(q.topic_id),
        text: q.text,
        state: q.state as "held" | "review" | "open" | "assigned",
        assignedTo: batch ? this.store.developerById(Number(batch.developer_id))!.name : null,
        target: q.target_id !== null ? this.store.developerById(q.target_id)!.name : null,
        waitingSince: q.opened_at ?? q.created_at,
        heldOn: this.unansweredLinks(q.id),
      };
    });
  }

  /** The owner hands a question on by hand: to someone, or back to routing (decision 12). */
  handOn(questionId: number, toName?: string): void {
    this.store.transaction(() => {
      const q = this.question(questionId);
      if (q.state !== "open" && q.state !== "assigned") throw new DeskError("conflict", `question ${questionId} is ${q.state}; only open or delivered questions can be handed on`);
      const to = toName !== undefined ? this.store.developerByName(toName) : null;
      if (toName !== undefined && (!to || to.revoked)) throw new DeskError("not_found", `no developer named ${toName}`);
      let from: number | null = q.target_id;
      if (q.state === "assigned") from = this.removeFromBatch(q, "handed on by the owner");
      const fromName = from !== null ? this.store.developerById(from)!.name : null;
      const note = `Handed on by the owner${fromName ? ` from ${fromName}` : ""}`;
      this.reroute(questionId, from, note, to?.id ?? null);
      this.log("handed on", from, questionId, to ? `${note} to ${to.name}` : note);
    });
    this.changed();
  }

  activity(limit = 50): Extract<HostMessage, { type: "activity" }>["entries"] {
    const rows = this.db.prepare("SELECT * FROM activity ORDER BY id DESC LIMIT ?").all(limit) as Row[];
    return rows.map((r) => ({
      at: String(r.at),
      kind: String(r.kind),
      developer: r.developer_id != null ? this.store.developerById(Number(r.developer_id))!.name : null,
      questionId: r.question_id != null ? Number(r.question_id) : null,
      text: String(r.text),
    }));
  }

  // ---- connection hooks and housekeeping ----------------------------------------

  /** How many questions this person could get now, and from how many topics (client 0002 decision 2). */
  waitingFor(developerId: number): { count: number; topics: number } {
    const c = this.candidates(developerId);
    return { count: c.length, topics: new Set(c.map((q) => q.topic_id)).size };
  }

  /**
   * The batch follows its person to the phone without the questions that need a PC (product 0005
   * decision 19): those leave the batch and stay kept for them until their PC is back (or the hand-on time).
   */
  private keepPcQuestions(developerId: number): void {
    const batch = this.activeBatchRow(developerId);
    if (!batch) return;
    const pc = this.batchQuestionIds(batch.id).map((id) => this.question(id)).filter((q) => q.needs_pc);
    if (pc.length === 0) return;
    this.store.transaction(() => {
      for (const q of pc) {
        this.db.prepare("UPDATE batch_questions SET removed = 1 WHERE batch_id = ? AND question_id = ?").run(batch.id, q.id);
        this.reroute(q.id, null, q.context_note ?? "", developerId);
      }
      if (this.batchQuestionIds(batch.id).length === 0) this.db.prepare("UPDATE batches SET withdrawn_at = ? WHERE id = ?").run(this.iso(), batch.id);
    });
    this.changed();
  }

  /**
   * What waits for this person's PC (host 0008 decision 6): open questions that need a PC and
   * that they could get, kept-for-them ones first.
   */
  waitingForPc(developerId: number): { questionId: number; title: string; reason: string; since: string; yours: boolean }[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM questions q WHERE q.state = 'open' AND q.needs_pc IS NOT NULL AND (q.target_id IS NULL OR q.target_id = ?)
           AND NOT EXISTS (SELECT 1 FROM question_excludes e WHERE e.question_id = q.id AND e.developer_id = ?)`,
      )
      .all(developerId, developerId) as unknown as QuestionRow[];
    return this.rank(developerId, rows).map((q) => ({
      questionId: q.id,
      title: q.text.length > 300 ? `${q.text.slice(0, 297)}...` : q.text,
      reason: q.needs_pc!,
      since: q.opened_at ?? q.created_at,
      yours: q.target_id === developerId,
    }));
  }

  /** Everything owed to someone who just connected: their open batch, collisions, replies, the waiting count. */
  connected(developer: Developer): void {
    if (this.onPhone(developer.id)) this.keepPcQuestions(developer.id);
    const batch = this.activeBatch(developer.id);
    if (batch) this.notify(developer.id, batch);
    const pending = this.db.prepare("SELECT * FROM collisions WHERE state != 'settled'").all() as Row[];
    for (const r of pending) {
      const c = this.collisionRow(Number(r.id));
      const a = Number(this.answerRow(c.answer_a).developer_id);
      const b = Number(this.answerRow(c.answer_b).developer_id);
      const waitingOnMe =
        (c.state === "asking" && ((a === developer.id && c.choice_a === null) || (b === developer.id && c.choice_b === null))) ||
        (c.state === "owner" && developer.role === "owner");
      if (waitingOnMe) this.deliverCollision(c, developer.id);
    }
    this.deliverReplies(developer.id);
    this.deliverClarifications(developer.id);
    this.notify(developer.id, { type: "waiting", ...this.waitingFor(developer.id) });
  }

  /**
   * Runs every few seconds: a delivered batch unanswered past the timer (minus paused time)
   * goes back to routing with context, for everyone including whoever had it (host 0002 decision
   * 19); a question kept for someone who stays away that long goes back to routing too.
   */
  sweep(): void {
    const now = this.now().getTime();
    let changed = false;
    const withdrawn: { developerId: number; batchId: number; questionIds: number[] }[] = [];
    this.store.transaction(() => {
      const active = this.db.prepare("SELECT * FROM batches WHERE submitted_at IS NULL AND withdrawn_at IS NULL").all() as Row[];
      for (const b of active) {
        const paused = Number(b.paused_ms) + (b.paused_since ? now - Date.parse(String(b.paused_since)) : 0);
        if (now - Date.parse(String(b.delivered_at)) - paused < this.handOnMs) continue;
        const developerId = Number(b.developer_id);
        const name = this.store.developerById(developerId)!.name;
        const qids = this.batchQuestionIds(Number(b.id));
        this.db.prepare("UPDATE batches SET withdrawn_at = ? WHERE id = ?").run(new Date(now).toISOString(), Number(b.id));
        const minutes = Math.round(this.handOnMs / 60_000);
        for (const qid of qids) {
          if (this.question(qid).for_id === developerId) {
            // Addressed to them: it waits for them instead (host 0002 decision 16).
            this.reroute(qid, null, `Still waiting for you: no answer within ${minutes} min`, developerId);
            this.log("returned", developerId, qid, `no answer within ${minutes} min; kept for ${name}`);
            continue;
          }
          this.reroute(qid, null, `${name} had this question and didn't answer within ${minutes} min`);
          this.log("returned", developerId, qid, `no answer within ${minutes} min; offered to everyone again`);
        }
        withdrawn.push({ developerId, batchId: Number(b.id), questionIds: qids });
        changed = true;
      }
      const kept = this.db.prepare("SELECT * FROM questions WHERE state = 'open' AND target_id IS NOT NULL").all() as unknown as QuestionRow[];
      for (const q of kept) {
        // On the phone, a question that needs a PC counts them as away (host 0008 / product 0005 decision 9).
        if (this.isOnline(q.target_id!) && !(q.needs_pc && this.onPhone(q.target_id!))) continue;
        if (q.for_id === q.target_id) continue; // addressed to them: only the owner hands it on (host 0002 decision 16)
        if (now - Date.parse(q.target_since ?? q.opened_at ?? q.created_at) < this.handOnMs) continue;
        const name = this.store.developerById(q.target_id!)!.name;
        this.db.prepare("UPDATE questions SET target_id = NULL, target_since = NULL, skipped_by = NULL, context_note = ? WHERE id = ?").run(`Was kept for ${name}, who has been away`, q.id);
        this.log("handed on", q.target_id, q.id, `kept for ${name}, who has been away`);
        changed = true;
      }
    });
    for (const w of withdrawn) {
      this.notify(w.developerId, { type: "batch.withdrawn", batchId: w.batchId, questionIds: w.questionIds, reason: `no answer within ${Math.round(this.handOnMs / 60_000)} min. You can still get them until someone else does.` });
      for (const q of w.questionIds) this.emit("handedOn", { questionId: q, from: this.store.developerById(w.developerId)!.name, note: "no answer in time; anyone can get it now, them included" });
    }
    if (changed) this.changed();
  }

  // ---- internals ----------------------------------------------------------------

  private question(id: number): QuestionRow {
    const q = this.db.prepare("SELECT * FROM questions WHERE id = ?").get(id) as unknown as QuestionRow | undefined;
    if (!q) throw new DeskError("not_found", `no question ${id}`);
    return q;
  }

  private topicId(path: string): number {
    const p = this.normalizeTopic(path);
    if (p !== "general") {
      const file = join(this.codebase, p);
      if (!existsSync(file) || !statSync(file).isFile()) throw new DeskError("not_found", `topic ${p} isn't a file in the codebase`);
    }
    this.db.prepare("INSERT OR IGNORE INTO topics (path) VALUES (?)").run(p);
    return Number((this.db.prepare("SELECT id FROM topics WHERE path = ?").get(p) as Row).id);
  }

  private normalizeTopic(path: string): string {
    const p = (path ?? "").trim();
    if (!p || p.toLowerCase() === "general") return "general";
    const n = normalize(p).replace(/\\/g, "/").replace(/^\.\//, "");
    if (n.startsWith("../") || n.startsWith("/") || /^[a-z]:/i.test(n)) throw new DeskError("bad_message", "a topic is a path inside the codebase");
    return n;
  }

  private topicPath(topicId: number): string {
    return String((this.db.prepare("SELECT path FROM topics WHERE id = ?").get(topicId) as Row).path);
  }

  /** Who claims a feature, from its document's status line, e.g. "**Status:** In progress (Alice)" (decision 5). */
  claimers(topicPath: string): string[] {
    if (topicPath === "general") return [];
    const file = join(this.codebase, topicPath);
    try {
      const { mtimeMs } = statSync(file);
      const cached = this.claimerCache.get(file);
      if (cached && cached.mtimeMs === mtimeMs) return cached.names;
      const m = /\*\*Status:\*\*\s*In progress\s*\(([^)]*)\)/i.exec(readFileSync(file, "utf8"));
      const names = m ? m[1]!.split(/,|&|\band\b/).map((s) => s.trim()).filter(Boolean) : [];
      this.claimerCache.set(file, { mtimeMs, names });
      this.db.prepare("UPDATE topics SET last_claimers = ? WHERE path = ?").run(names.join(", "), topicPath);
      return names;
    } catch {
      return [];
    }
  }

  private worksOn(developerId: number, topicId: number): boolean {
    // "general" is a catch-all, not a feature anyone works on: answering there gives no preference.
    if (this.topicPath(topicId) === "general") return false;
    if (this.db.prepare("SELECT 1 FROM topic_members WHERE topic_id = ? AND developer_id = ?").get(topicId, developerId)) return true;
    const name = this.store.developerById(developerId)?.name.toLowerCase();
    return this.claimers(this.topicPath(topicId)).some((c) => c.toLowerCase() === name);
  }

  /**
   * What this person could get, best first (decisions 5-6, product decision 13): questions kept
   * for them (follow-ups to their answers), then questions waiting longer than the age limit
   * (decision 15), then topics they work on, then the oldest; their own skipped questions last.
   */
  private candidates(developerId: number): QuestionRow[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM questions q WHERE q.state = 'open' AND (q.target_id IS NULL OR q.target_id = ?)
           AND NOT EXISTS (SELECT 1 FROM question_excludes e WHERE e.question_id = q.id AND e.developer_id = ?)`,
      )
      .all(developerId, developerId) as unknown as QuestionRow[];
    return this.rank(developerId, this.onPhone(developerId) ? rows.filter((q) => !q.needs_pc) : rows);
  }

  private rank(developerId: number, rows: QuestionRow[]): QuestionRow[] {
    const now = this.now().getTime();
    const overdue = (q: QuestionRow) => now - Date.parse(q.opened_at ?? q.created_at) > this.ageLimitMs;
    const rank = (q: QuestionRow) =>
      q.skipped_by === developerId ? 3 : q.target_id === developerId ? 0 : overdue(q) ? 0.5 : this.worksOn(developerId, q.topic_id) ? 1 : 2;
    const ranked = rows.map((q) => ({ q, r: rank(q) }));
    ranked.sort((x, y) => x.r - y.r || (x.q.opened_at ?? "").localeCompare(y.q.opened_at ?? "") || x.q.id - y.q.id);
    return ranked.map((x) => x.q);
  }

  private unansweredLinks(questionId: number): number[] {
    return (
      this.db
        .prepare("SELECT l.depends_on FROM question_links l JOIN questions q ON q.id = l.depends_on WHERE l.question_id = ? AND q.state != 'answered'")
        .all(questionId) as Row[]
    ).map((r) => Number(r.depends_on));
  }

  /** Whoever gave the latest answer to a question this one depends on. */
  private linkAnswerer(questionId: number): number | null {
    const r = this.db
      .prepare(
        `SELECT a.developer_id FROM answers a JOIN question_links l ON l.depends_on = a.question_id
         WHERE l.question_id = ? AND a.kind = 'answer' ORDER BY a.id DESC LIMIT 1`,
      )
      .get(questionId) as Row | undefined;
    return r ? Number(r.developer_id) : null;
  }

  private open(questionId: number, target: number | null, note: string | null): void {
    const now = this.iso();
    this.db
      .prepare("UPDATE questions SET state = 'open', opened_at = COALESCE(opened_at, ?), target_id = ?, target_since = ?, context_note = COALESCE(?, context_note) WHERE id = ?")
      .run(now, target, target !== null ? now : null, note, questionId);
  }

  /** Back to routing, never to `exclude` again, kept for `target` if given, with a note for the next person. */
  private reroute(questionId: number, exclude: number | null, note: string, target: number | null = null): void {
    if (exclude !== null) this.db.prepare("INSERT OR IGNORE INTO question_excludes (question_id, developer_id) VALUES (?, ?)").run(questionId, exclude);
    if (target !== null) this.db.prepare("DELETE FROM question_excludes WHERE question_id = ? AND developer_id = ?").run(questionId, target);
    this.db
      .prepare("UPDATE questions SET state = 'open', batch_id = NULL, target_id = ?, target_since = ?, skipped_by = NULL, context_note = ? WHERE id = ?")
      .run(target, target !== null ? this.iso() : null, note, questionId);
  }

  /** Takes one question out of its delivered batch; returns who had it. */
  private removeFromBatch(q: QuestionRow, reason: string): number | null {
    if (q.batch_id === null) return null;
    const b = this.db.prepare("SELECT * FROM batches WHERE id = ?").get(q.batch_id) as Row;
    const developerId = Number(b.developer_id);
    this.db.prepare("UPDATE batch_questions SET removed = 1 WHERE batch_id = ? AND question_id = ?").run(q.batch_id, q.id);
    if (this.batchQuestionIds(q.batch_id).length === 0) this.db.prepare("UPDATE batches SET withdrawn_at = ? WHERE id = ?").run(this.iso(), q.batch_id);
    const batchId = q.batch_id;
    queueMicrotask(() => this.notify(developerId, { type: "batch.withdrawn", batchId, questionIds: [q.id], reason }));
    return developerId;
  }

  private applyRewrite(questionId: number, rewrite: Rewrite): void {
    const q = this.question(questionId);
    const options = rewrite.options ? toOptions(rewrite.options) : (JSON.parse(q.options) as Option[]);
    if (options.length < 2 || options.length > 6) throw new DeskError("bad_message", "a question needs 2 to 6 options");
    this.db
      .prepare("UPDATE questions SET text = ?, options = ?, multi_select = ? WHERE id = ?")
      .run(rewrite.text?.trim() || q.text, JSON.stringify(options), rewrite.multiSelect === undefined ? q.multi_select : rewrite.multiSelect ? 1 : 0, questionId);
  }

  private resumeTimerIfClear(batchId: number): void {
    const open = this.db.prepare("SELECT 1 FROM clarifications WHERE batch_id = ? AND reply IS NULL").get(batchId);
    if (open) return;
    const b = this.db.prepare("SELECT paused_since FROM batches WHERE id = ?").get(batchId) as Row;
    if (!b.paused_since) return;
    const extra = this.now().getTime() - Date.parse(String(b.paused_since));
    this.db.prepare("UPDATE batches SET paused_ms = paused_ms + ?, paused_since = NULL WHERE id = ?").run(Math.max(0, extra), batchId);
  }

  private activeBatchRow(developerId: number): { id: number } | null {
    const r = this.db
      .prepare("SELECT id FROM batches WHERE developer_id = ? AND submitted_at IS NULL AND withdrawn_at IS NULL ORDER BY id DESC LIMIT 1")
      .get(developerId) as Row | undefined;
    return r ? { id: Number(r.id) } : null;
  }

  private batchQuestionIds(batchId: number): number[] {
    return (this.db.prepare("SELECT question_id FROM batch_questions WHERE batch_id = ? AND removed = 0 ORDER BY position").all(batchId) as Row[]).map((r) =>
      Number(r.question_id),
    );
  }

  private batchMessage(batchId: number, developerId: number): WithoutId<Extract<HostMessage, { type: "batch" }>> {
    const b = this.db.prepare("SELECT delivered_at FROM batches WHERE id = ?").get(batchId) as Row;
    return {
      type: "batch",
      batchId,
      questions: this.batchQuestionIds(batchId).map((q) => this.questionView(q, developerId)),
      deliveredAt: String(b.delivered_at),
    };
  }

  private questionView(questionId: number, developerId: number): QuestionView {
    const q = this.question(questionId);
    const related = (
      this.db
        .prepare(
          `SELECT a.id FROM answers a JOIN question_links l ON l.depends_on = a.question_id
           WHERE l.question_id = ? AND a.kind = 'answer' ORDER BY a.id`,
        )
        .all(questionId) as Row[]
    ).map((r) => this.answerView(Number(r.id)));
    const clarifications = (
      this.db.prepare("SELECT id, text, reply FROM clarifications WHERE question_id = ? AND developer_id = ? ORDER BY id").all(questionId, developerId) as Row[]
    ).map((r) => ({ id: Number(r.id), text: String(r.text), reply: (r.reply as string | null) ?? null }));
    return {
      id: q.id,
      topic: this.topicPath(q.topic_id),
      text: q.text,
      options: JSON.parse(q.options) as Option[],
      multiSelect: q.multi_select === 1,
      ...(q.context_note || related.length ? { context: { ...(q.context_note ? { note: q.context_note } : {}), related } } : {}),
      clarifications,
    };
  }

  private answerRow(id: number): { id: number; question_id: number; developer_id: number; kind: string; summary: string; at: string } {
    const r = this.db.prepare("SELECT * FROM answers WHERE id = ?").get(id) as Row | undefined;
    if (!r) throw new DeskError("not_found", `no answer ${id}`);
    return { id: Number(r.id), question_id: Number(r.question_id), developer_id: Number(r.developer_id), kind: String(r.kind), summary: String(r.summary), at: String(r.at) };
  }

  private answerView(id: number): AnswerView {
    const a = this.answerRow(id);
    return {
      answerId: a.id,
      questionId: a.question_id,
      question: this.question(a.question_id).text,
      answer: a.summary,
      by: this.store.developerById(a.developer_id)!.name,
      at: a.at,
    };
  }

  private collisionRow(id: number): { id: number; answer_a: number; answer_b: number; note: string; state: string; choice_a: string | null; choice_b: string | null } {
    const r = this.db.prepare("SELECT * FROM collisions WHERE id = ?").get(id) as Row | undefined;
    if (!r) throw new DeskError("not_found", `no collision ${id}`);
    return {
      id: Number(r.id),
      answer_a: Number(r.answer_a),
      answer_b: Number(r.answer_b),
      note: String(r.note),
      state: String(r.state),
      choice_a: (r.choice_a as string | null) ?? null,
      choice_b: (r.choice_b as string | null) ?? null,
    };
  }

  /** Sends a collision to one of its sides (their answer first) or to the owner. */
  private deliverCollision(c: ReturnType<Desk["collisionRow"]>, developerId: number): void {
    const a = this.answerView(c.answer_a);
    const b = this.answerView(c.answer_b);
    const aDev = this.answerRow(c.answer_a).developer_id;
    const bDev = this.answerRow(c.answer_b).developer_id;
    const isSide = c.state === "asking" && (developerId === aDev || developerId === bDev);
    const [first, second] = isSide && developerId === bDev ? [b, a] : [a, b];
    this.notify(developerId, { type: "collision", collisionId: c.id, note: c.note, role: isSide ? "side" : "owner", a: first, b: second });
  }

  private settle(collisionId: number, outcome: string, how: "agreed" | "owner"): void {
    const c = this.collisionRow(collisionId);
    this.db.prepare("UPDATE collisions SET state = 'settled', outcome = ?, how = ?, settled_at = ? WHERE id = ?").run(outcome, how, this.iso(), collisionId);
    this.log("collision settled", null, this.answerRow(c.answer_a).question_id, `collision ${collisionId} (${how}): ${outcome}`);
    const people = new Set([this.answerRow(c.answer_a).developer_id, this.answerRow(c.answer_b).developer_id]);
    const owner = this.store.owner();
    if (owner && how === "owner") people.add(owner.id);
    for (const p of people) this.notify(p, { type: "collision.settled", collisionId, outcome, how });
    this.emit("collisionSettled", { id: collisionId, outcome, how });
  }

  private deliverReplies(developerId: number): void {
    if (!this.isOnline(developerId)) return;
    const rows = this.db.prepare("SELECT * FROM messages_to_lead WHERE developer_id = ? AND reply IS NOT NULL AND reply_delivered = 0").all(developerId) as Row[];
    for (const r of rows) {
      this.notify(developerId, { type: "lead.reply", messageId: Number(r.id), message: String(r.text), reply: String(r.reply) });
      this.db.prepare("UPDATE messages_to_lead SET reply_delivered = 1 WHERE id = ?").run(Number(r.id));
    }
  }

  private log(kind: string, developerId: number | null, questionId: number | null, text: string): void {
    this.db.prepare("INSERT INTO activity (at, kind, developer_id, question_id, text) VALUES (?, ?, ?, ?, ?)").run(this.iso(), kind, developerId, questionId, text);
  }

  /** Something changed the queue: tell everyone online how much waits for them. */
  private changed(): void {
    for (const d of this.store.developers()) {
      if (this.isOnline(d.id)) this.notify(d.id, { type: "waiting", ...this.waitingFor(d.id) });
    }
  }
}
