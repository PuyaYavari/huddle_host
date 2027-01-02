// Progress and planning (host 0006): the feature overview the lead keeps from the docs, with
// the host's question counts; the planning topics between the owner and the lead, with
// proposals the owner applies or rejects; the plan order; and the plan history from git.
// The lead works through tools (coordinator.ts); the app through the messages handled here.
import { EventEmitter } from "node:events";
import type { ClientMessage, FeatureView, HostMessage, WithoutId } from "@huddle/protocol";
import { commitsDiff, planCommits } from "./git.js";
import type { HostExtension } from "./host.js";
import { silentLogger, type Logger } from "./log.js";
import type { Developer, Store } from "./store.js";

type Row = Record<string, unknown>;
type Topic = Extract<HostMessage, { type: "topic" }>["topic"];
type Proposal = Extract<HostMessage, { type: "proposal.changed" }>["proposal"];
type Message = Extract<HostMessage, { type: "planning.message" }>["message"];
type QueueEntry = Extract<HostMessage, { type: "queue" }>["questions"][number];

export interface FeatureInput {
  key: string;
  level: "product" | "project" | "plan";
  parent?: string | null;
  group?: string | null;
  name: string;
  status: string;
  description: string;
  milestones: { text: string; done: boolean }[];
  docs: string[];
}

export interface ProposalChangeInput {
  what: string;
  before: string;
  after: string;
}

/** How soon a lead event is handled: high goes first (owner's planning), low after everything else. */
export type Priority = "high" | "normal" | "low";

export interface PlanningOptions {
  store: Store;
  codebase: string;
  /** Pushes to everyone connected, and to the owner only. */
  broadcast: (message: WithoutId<HostMessage>) => void;
  sendToOwner: (message: WithoutId<HostMessage>) => void;
  /** Open questions, for the owner's boxes by feature (the desk's queue). */
  queue?: () => QueueEntry[];
  log?: Logger;
  now?: () => Date;
  /** Changes close together share one overview.changed push. */
  pushDelayMs?: number;
}

const UNANSWERED = ["held", "review", "open", "assigned"];
const RECENT = 12;

/** "./a\\b.md" → "a/b.md" */
export function normPath(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\//, "").trim();
}

/** Whether a question's topic belongs to a feature document (the doc itself, or inside a doc folder given with a trailing "/"). */
function onDoc(topic: string, doc: string): boolean {
  const t = normPath(topic);
  const d = normPath(doc);
  return d.endsWith("/") ? t.startsWith(d) : t === d;
}

export class Planning extends EventEmitter<{ lead: [text: string, priority: Priority] }> implements HostExtension {
  readonly types = [
    "overview.get",
    "overview.refresh",
    "planning.topics",
    "planning.topic",
    "planning.open",
    "planning.send",
    "proposal.apply",
    "proposal.reject",
    "plan.reorder",
    "plan.history",
    "questions.byFeature",
  ];
  /** Developers see the overview and the order; everything else is the owner's (decision 8). */
  readonly ownerOnly = this.types.filter((t) => t !== "overview.get");

  private building = false;
  private leadIsWorking = false;
  private pendingKeys = new Set<string>();
  private pendingOrder = false;
  private pushTimer: NodeJS.Timeout | null = null;
  /** The setup discussion of a new project (host 0010), while it lasts: the lead answers it with other tools. */
  setupTopic: number | null = null;

  constructor(private readonly opts: PlanningOptions) {
    super();
  }

  private get db() {
    return this.opts.store.db;
  }

  private iso(): string {
    return (this.opts.now ?? (() => new Date()))().toISOString();
  }

  private log(level: "info" | "warn", text: string): void {
    (this.opts.log ?? silentLogger)(level, text);
  }

  private toLead(text: string, priority: Priority = "normal"): void {
    this.emit("lead", text, priority);
  }

  // ---- the app's messages ----------------------------------------------------------

  handle(developer: Developer, m: ClientMessage) {
    switch (m.type) {
      case "overview.get":
        return { type: "overview" as const, ...this.overview() };
      case "overview.refresh":
        this.toLead("The owner asks for a full refresh of the feature overview: read the feature indexes, the plan and each feature's document, and call set_feature for every feature whose name, status, description, milestones or docs changed (remove_feature for any that no longer exist), then set_plan_order.");
        return { type: "ok" as const };
      case "planning.topics":
        this.defaultTopics();
        return { type: "topics" as const, topics: this.topicList() };
      case "planning.topic":
        return { type: "topic" as const, ...this.topicFull(m.topicId) };
      case "planning.open": {
        const id = this.open({ ...(m.subject ? { subject: m.subject } : {}), ...(m.feature ? { feature: m.feature } : {}) }, "owner");
        return { type: "topic" as const, ...this.topicFull(id) };
      }
      case "planning.send":
        this.ownerWrites(m.topicId, m.text);
        return { type: "ok" as const };
      case "proposal.apply":
        this.apply(m.proposalId);
        return { type: "ok" as const };
      case "proposal.reject":
        this.reject(m.proposalId, m.reason);
        return { type: "ok" as const };
      case "plan.reorder":
        this.reorder(m.keys, developer.name);
        return { type: "ok" as const };
      case "plan.history":
        return { type: "history" as const, items: this.history(m.limit ?? 100) };
      case "questions.byFeature":
        return { type: "feature.questions" as const, groups: this.questionsByFeature() };
      default:
        return undefined;
    }
  }

  // ---- the overview (decisions 1, 2, 13) ---------------------------------------------

  private features(): FeatureView[] {
    const rows = this.db.prepare("SELECT * FROM features ORDER BY key").all() as Row[];
    const counts = this.topicCounts();
    const own = new Map<string, { unanswered: number; total: number }>();
    for (const r of rows) {
      const docs = JSON.parse(String(r.docs)) as string[];
      const c = { unanswered: 0, total: 0 };
      for (const [topic, n] of counts) {
        if (!docs.some((d) => onDoc(topic, d))) continue;
        c.unanswered += n.unanswered;
        c.total += n.total;
      }
      own.set(String(r.key), c);
    }
    return rows.map((r) => {
      const key = String(r.key);
      const c = { ...own.get(key)! };
      if (r.level === "product") {
        for (const child of rows.filter((x) => x.parent === key)) {
          const cc = own.get(String(child.key))!;
          c.unanswered += cc.unanswered;
          c.total += cc.total;
        }
      }
      return {
        key,
        level: r.level as FeatureView["level"],
        parent: (r.parent as string | null) ?? null,
        group: (r.group_name as string | null) ?? null,
        name: String(r.name),
        status: String(r.status),
        description: String(r.description),
        milestones: JSON.parse(String(r.milestones)) as FeatureView["milestones"],
        docs: JSON.parse(String(r.docs)) as string[],
        questions: c,
        updatedAt: String(r.updated_at),
      };
    });
  }

  /** Questions per topic path: unanswered and total (dropped ones don't count). */
  private topicCounts(): Map<string, { unanswered: number; total: number }> {
    const out = new Map<string, { unanswered: number; total: number }>();
    const rows = this.db.prepare("SELECT t.path AS path, q.state AS state, COUNT(*) AS n FROM questions q JOIN topics t ON t.id = q.topic_id WHERE q.state <> 'dropped' GROUP BY t.path, q.state").all() as Row[];
    for (const r of rows) {
      const c = out.get(String(r.path)) ?? { unanswered: 0, total: 0 };
      c.total += Number(r.n);
      if (UNANSWERED.includes(String(r.state))) c.unanswered += Number(r.n);
      out.set(String(r.path), c);
    }
    return out;
  }

  private plan(): { order: string[]; files: string[]; since: Record<string, string> } {
    const r = this.db.prepare("SELECT * FROM plan WHERE id = 1").get() as Row | undefined;
    return r ? { order: JSON.parse(String(r.ordering)), files: JSON.parse(String(r.files)), since: JSON.parse(String(r.history_since)) } : { order: [], files: [], since: {} };
  }

  overview(): { features: FeatureView[]; order: string[]; building: boolean } {
    const features = this.features();
    return { features, order: this.plan().order, building: this.building && features.length === 0 };
  }

  get isEmpty(): boolean {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM features").get() as Row).n === 0;
  }

  /** At start: an empty overview is built by the lead (decision 13). */
  startCheck(): void {
    if (!this.isEmpty) return;
    this.building = true;
    this.toLead(
      "The feature overview (Progress and Planning in the app) is empty: build it. Read the codebase's feature indexes, its plan and each feature's document, then call set_feature for every product feature, every project feature (parent: its product feature) and every plan item that has no folder yet (level \"plan\"), with a short description, a milestone checklist (e.g. discussed, documents agreed, built, tested, confirmed, plus the steps its document lists) and its documents. Then set_plan_order with the plan's order and the plan's files.",
      "low",
    );
  }

  setFeature(f: FeatureInput): void {
    if (!f.key.trim()) throw new Error("a feature needs a key");
    if (f.parent && f.parent === f.key) throw new Error("a feature can't be its own parent");
    this.db
      .prepare(
        `INSERT INTO features (key, level, parent, group_name, name, status, description, milestones, docs, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET level = excluded.level, parent = excluded.parent, group_name = excluded.group_name, name = excluded.name, status = excluded.status,
           description = excluded.description, milestones = excluded.milestones, docs = excluded.docs, updated_at = excluded.updated_at`,
      )
      .run(f.key, f.level, f.parent ?? null, f.group ?? null, f.name, f.status, f.description, JSON.stringify(f.milestones), JSON.stringify(f.docs.map(normPath)), this.iso());
    this.changed([f.key]);
  }

  removeFeature(key: string): void {
    const r = this.db.prepare("DELETE FROM features WHERE key = ?").run(key);
    if (r.changes === 0) throw new Error(`no feature ${key}`);
    this.changed([key]);
  }

  setPlanOrder(keys: string[], files?: string[]): void {
    const p = this.plan();
    this.db
      .prepare("INSERT INTO plan (id, ordering, files) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET ordering = excluded.ordering, files = excluded.files")
      .run(JSON.stringify(keys), JSON.stringify((files ?? p.files).map(normPath)));
    this.changed([], true);
  }

  /** Collects changes and pushes them together, so the app highlights what changed (decision 9). */
  private changed(keys: string[], order = false): void {
    for (const k of keys) this.pendingKeys.add(k);
    this.pendingOrder ||= order;
    if (this.pushTimer) return;
    this.pushTimer = setTimeout(() => {
      this.pushTimer = null;
      const msg = { type: "overview.changed" as const, keys: [...this.pendingKeys], order: this.pendingOrder };
      this.pendingKeys.clear();
      this.pendingOrder = false;
      if (!this.isEmpty) this.building = false;
      this.opts.broadcast(msg);
    }, this.opts.pushDelayMs ?? 300);
  }

  // ---- after a pull (decision 10) -----------------------------------------------------

  /** What a pull brought: the lead refreshes only the features it touched (low priority). */
  afterPull(files: string[]): void {
    if (!files.length) return;
    const norm = files.map(normPath);
    const rows = this.features();
    // A file counts for a feature if it's one of its docs, or in its own feature folder (features/NNNN-name/).
    const folderOf = (d: string) => (/features\/\d{4}-[^/]+\/$/.test(d.replace(/[^/]*$/, "")) ? d.replace(/[^/]*$/, "") : null);
    const touched = rows.filter((f) => f.docs.some((d) => norm.some((x) => (d.endsWith("/") ? x.startsWith(d) : x === d || (folderOf(d) !== null && x.startsWith(folderOf(d)!))))));
    const planFiles = this.plan().files;
    const planChanged = norm.some((x) => planFiles.includes(x));
    const known = rows.flatMap((f) => f.docs.map((d) => d.replace(/[^/]*$/, "")));
    const fresh = [...new Set(norm.map((x) => /^(.*?features\/\d{4}-[^/]+\/)/.exec(x)?.[1]).filter((x): x is string => !!x && !known.some((k) => k === x)))];
    if (!touched.length && !planChanged && !fresh.length) return;
    const parts = [
      touched.length ? `refresh ${touched.map((f) => `${f.key} (${f.name})`).join(", ")}` : "",
      planChanged ? "the plan files changed: check set_plan_order" : "",
      fresh.length ? `new feature docs: ${fresh.join(", ")} (add them with set_feature)` : "",
    ].filter(Boolean);
    this.toLead(`A pull brought others' doc changes. For the feature overview: ${parts.join("; ")}.`, "low");
  }

  // ---- topics (decisions 4-7, 14) ---------------------------------------------------

  private defaultTopics(): void {
    for (const subject of ["Feature order", "Future of the project"]) {
      const exists = this.db.prepare("SELECT id FROM planning_topics WHERE subject = ? AND feature IS NULL").get(subject);
      if (!exists) this.db.prepare("INSERT INTO planning_topics (subject, feature, started_by, why, created_at) VALUES (?, NULL, 'owner', NULL, ?)").run(subject, this.iso());
    }
  }

  private orderTopic(): number {
    this.defaultTopics();
    return Number((this.db.prepare("SELECT id FROM planning_topics WHERE subject = 'Feature order' AND feature IS NULL").get() as Row).id);
  }

  private topicView(r: Row): Topic {
    const last = this.db.prepare("SELECT sender, at FROM planning_messages WHERE topic_id = ? ORDER BY id DESC LIMIT 1").get(r.id as number) as Row | undefined;
    const open = (this.db.prepare("SELECT COUNT(*) AS n FROM proposals WHERE topic_id = ? AND state IN ('open', 'applying')").get(r.id as number) as Row).n;
    return {
      id: Number(r.id),
      subject: String(r.subject),
      feature: (r.feature as string | null) ?? null,
      startedBy: r.started_by as "owner" | "lead",
      why: (r.why as string | null) ?? null,
      createdAt: String(r.created_at),
      lastAt: last ? String(last.at) : String(r.created_at),
      lastFrom: last ? (last.sender as "owner" | "lead") : null,
      openProposals: Number(open),
    };
  }

  private topicRow(id: number): Row {
    const r = this.db.prepare("SELECT * FROM planning_topics WHERE id = ?").get(id) as Row | undefined;
    if (!r) throw new Error(`no planning topic ${id}`);
    return r;
  }

  topicList(): Topic[] {
    return (this.db.prepare("SELECT * FROM planning_topics ORDER BY id").all() as Row[]).map((r) => this.topicView(r)).sort((a, b) => b.lastAt.localeCompare(a.lastAt));
  }

  private messages(topicId: number, limit?: number): Message[] {
    const rows = (limit
      ? (this.db.prepare("SELECT * FROM planning_messages WHERE topic_id = ? ORDER BY id DESC LIMIT ?").all(topicId, limit) as Row[]).reverse()
      : (this.db.prepare("SELECT * FROM planning_messages WHERE topic_id = ? ORDER BY id").all(topicId) as Row[]));
    return rows.map((r) => ({ id: Number(r.id), topicId, from: r.sender as "owner" | "lead", text: String(r.text), at: String(r.at), ...(r.quick_replies ? { quickReplies: JSON.parse(String(r.quick_replies)) as string[] } : {}) }));
  }

  /** A whole topic as text, for a lead that takes it over (host 0010 decision 11). */
  transcript(topicId: number): string {
    return this.messages(topicId).map((m) => `${m.from}: ${m.text}`).join("\n");
  }

  private proposalView(r: Row): Proposal {
    return {
      id: Number(r.id),
      topicId: Number(r.topic_id),
      title: String(r.title),
      why: String(r.why),
      changes: JSON.parse(String(r.changes)),
      state: r.state as Proposal["state"],
      reason: (r.reason as string | null) ?? null,
      commits: JSON.parse(String(r.commits)),
      diff: (r.diff as string | null) ?? null,
      createdAt: String(r.created_at),
      decidedAt: (r.decided_at as string | null) ?? null,
    };
  }

  private proposalRow(id: number): Row {
    const r = this.db.prepare("SELECT * FROM proposals WHERE id = ?").get(id) as Row | undefined;
    if (!r) throw new Error(`no proposal ${id}`);
    return r;
  }

  topicFull(id: number): { topic: Topic; messages: Message[]; proposals: Proposal[]; leadWorking: boolean } {
    const r = this.topicRow(id);
    return {
      topic: this.topicView(r),
      messages: this.messages(id),
      proposals: (this.db.prepare("SELECT * FROM proposals WHERE topic_id = ? ORDER BY id").all(id) as Row[]).map((p) => this.proposalView(p)),
      leadWorking: this.leadIsWorking,
    };
  }

  /** Starts a topic, or finds a feature's topic (decision 14). */
  open(spec: { subject?: string; feature?: string }, by: "owner" | "lead", why?: string): number {
    if (spec.feature) {
      const existing = this.db.prepare("SELECT id FROM planning_topics WHERE feature = ? ORDER BY id LIMIT 1").get(spec.feature) as Row | undefined;
      if (existing) return Number(existing.id);
    }
    const name = spec.feature ? ((this.db.prepare("SELECT name FROM features WHERE key = ?").get(spec.feature) as Row | undefined)?.name as string | undefined) : undefined;
    const subject = spec.subject ?? (name ? `${spec.feature} ${name}` : spec.feature!);
    const res = this.db
      .prepare("INSERT INTO planning_topics (subject, feature, started_by, why, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(subject, spec.feature ?? null, by, why ?? null, this.iso());
    return Number(res.lastInsertRowid);
  }

  /** A message Huddle writes itself: stored, without telling the lead or notifying anyone (host 0010 decision 13). */
  seedMessage(topicId: number, from: "owner" | "lead", text: string): void {
    this.db.prepare("INSERT INTO planning_messages (topic_id, sender, text, at) VALUES (?, ?, ?, ?)").run(topicId, from, text, this.iso());
  }

  private addMessage(topicId: number, from: "owner" | "lead", text: string, quickReplies?: string[]): Message {
    this.topicRow(topicId);
    const at = this.iso();
    const quick = quickReplies?.length ? quickReplies : null;
    const res = this.db.prepare("INSERT INTO planning_messages (topic_id, sender, text, at, quick_replies) VALUES (?, ?, ?, ?, ?)").run(topicId, from, text, at, quick ? JSON.stringify(quick) : null);
    const message = { id: Number(res.lastInsertRowid), topicId, from, text, at, ...(quick ? { quickReplies: quick } : {}) };
    this.opts.sendToOwner({ type: "planning.message", topic: this.topicView(this.topicRow(topicId)), message });
    return message;
  }

  /** The topic as the lead gets it with each planning event (decision 4). */
  private context(topicId: number): string {
    const t = this.topicView(this.topicRow(topicId));
    const recent = this.messages(topicId, RECENT).map((m) => `  ${m.from}: ${m.text.length > 1500 ? `${m.text.slice(0, 1500)}…` : m.text}`);
    const open = (this.db.prepare("SELECT * FROM proposals WHERE topic_id = ? AND state IN ('open', 'applying') ORDER BY id").all(topicId) as Row[]).map((p) => `  proposal ${String(p.id)} (${String(p.state)}): ${String(p.title)}`);
    return [
      `Topic ${t.id} "${t.subject}"${t.feature ? ` (feature ${t.feature})` : ""}${t.why ? `, added by you because: ${t.why}` : ""}.`,
      recent.length ? `Recent messages:\n${recent.join("\n")}` : "No messages yet.",
      open.length ? `Open proposals:\n${open.join("\n")}` : "",
    ]
      .filter(Boolean)
      .join("\n");
  }

  ownerWrites(topicId: number, text: string): void {
    this.addMessage(topicId, "owner", text);
    if (topicId === this.setupTopic) {
      this.toLead(`The owner writes in the setup discussion.\n${this.context(topicId)}\nAnswer with reply_owner, or show_setup when you have enough.`, "high");
      return;
    }
    this.toLead(
      `Planning: the owner writes in a topic.\n${this.context(topicId)}\nAnswer with reply_topic (topicId ${topicId}; markdown is fine). To suggest a change to the plan or to a feature, make it a proposal with propose (title, why, changes before → after): the owner applies or rejects it.`,
      "high",
    );
  }

  leadReply(topicId: number, text: string, quickReplies?: string[]): void {
    this.addMessage(topicId, "lead", text, quickReplies);
  }

  leadOpen(subject: string, feature: string | undefined, why: string, text: string): number {
    const id = this.open({ subject, ...(feature ? { feature } : {}) }, "lead", why);
    this.addMessage(id, "lead", text);
    return id;
  }

  // ---- proposals (decisions 3, 5, 6) ------------------------------------------------

  private pushProposal(id: number): void {
    this.opts.sendToOwner({ type: "proposal.changed", proposal: this.proposalView(this.proposalRow(id)) });
  }

  propose(topicId: number, title: string, why: string, changes: ProposalChangeInput[]): number {
    this.topicRow(topicId);
    if (!changes.length) throw new Error("a proposal needs at least one change");
    const res = this.db
      .prepare("INSERT INTO proposals (topic_id, title, why, changes, state, created_at) VALUES (?, ?, ?, ?, 'open', ?)")
      .run(topicId, title, why, JSON.stringify(changes), this.iso());
    const id = Number(res.lastInsertRowid);
    this.pushProposal(id);
    return id;
  }

  apply(id: number): void {
    const p = this.proposalRow(id);
    if (p.state !== "open") throw new Error(`proposal ${id} is ${String(p.state)}`);
    this.db.prepare("UPDATE proposals SET state = 'applying', decided_at = ? WHERE id = ?").run(this.iso(), id);
    this.pushProposal(id);
    const changes = (JSON.parse(String(p.changes)) as ProposalChangeInput[]).map((c) => `  - ${c.what}: ${c.before} → ${c.after}`).join("\n");
    this.toLead(
      `Planning: the owner APPLIED proposal ${id} "${String(p.title)}".\nChanges:\n${changes}\n${this.context(Number(p.topic_id))}\nRead the current docs first. If it still fits, make the changes in the docs, commit_docs, update the overview (set_feature / set_plan_order), then call proposal_applied with the commits. If the docs changed so that it no longer fits, call proposal_superseded saying why, and propose again.`,
      "high",
    );
  }

  reject(id: number, reason?: string): void {
    const p = this.proposalRow(id);
    if (p.state !== "open") throw new Error(`proposal ${id} is ${String(p.state)}`);
    this.db.prepare("UPDATE proposals SET state = 'rejected', reason = ?, decided_at = ? WHERE id = ?").run(reason ?? null, this.iso(), id);
    this.pushProposal(id);
    this.toLead(
      `Planning: the owner rejected proposal ${id} "${String(p.title)}"${reason ? `: "${reason}"` : " (no reason given)"}.\n${this.context(Number(p.topic_id))}${reason ? "\nAnswer in the topic with reply_topic, or propose something else." : ""}`,
      reason ? "high" : "low",
    );
  }

  async applied(id: number, commits: string[]): Promise<void> {
    const p = this.proposalRow(id);
    if (p.state !== "applying") throw new Error(`proposal ${id} is ${String(p.state)}, not being applied`);
    const diff = commits.length ? await commitsDiff(this.opts.codebase, commits) : "";
    this.db.prepare("UPDATE proposals SET state = 'applied', commits = ?, diff = ?, decided_at = ? WHERE id = ?").run(JSON.stringify(commits), diff, this.iso(), id);
    await this.recordHistory();
    for (const ref of commits) this.db.prepare("UPDATE plan_history SET proposal_id = ?, why = ? WHERE commit_ref = ? OR commit_ref LIKE ?").run(id, String(p.title), ref, `%@${ref.split("@").pop()}%`);
    this.pushProposal(id);
  }

  superseded(id: number, why: string): void {
    const p = this.proposalRow(id);
    if (p.state !== "applying" && p.state !== "open") throw new Error(`proposal ${id} is ${String(p.state)}`);
    this.db.prepare("UPDATE proposals SET state = 'superseded', reason = ?, decided_at = ? WHERE id = ?").run(why, this.iso(), id);
    this.pushProposal(id);
  }

  // ---- reorder (decision 7) -----------------------------------------------------------

  reorder(keys: string[], by: string): void {
    const known = new Set((this.db.prepare("SELECT key FROM features").all() as Row[]).map((r) => String(r.key)));
    const unknown = keys.filter((k) => !known.has(k));
    if (unknown.length) throw new Error(`unknown features: ${unknown.join(", ")}`);
    if (new Set(keys).size !== keys.length) throw new Error("a feature appears twice in the order");
    const before = this.plan().order;
    this.setPlanOrder(keys);
    const names = new Map((this.db.prepare("SELECT key, name FROM features").all() as Row[]).map((r) => [String(r.key), String(r.name)]));
    const list = (ks: string[]) => ks.map((k, i) => `${i + 1}. ${k} ${names.get(k) ?? ""}`.trim()).join("\n");
    const topic = this.orderTopic();
    this.addMessage(topic, "owner", `${by} reordered the plan:\n${list(keys)}`);
    this.toLead(
      `Planning: the owner dragged the plan into a new order.\nBefore:\n${list(before)}\nNow:\n${list(keys)}\nWrite the new order into the plan documents and commit_docs (the overview already shows it). If it breaks a dependency (a feature needing one that now comes later), say so in topic ${topic} with reply_topic, and propose a fix.`,
      "high",
    );
  }

  // ---- the plan history (decisions 8, 9) --------------------------------------------

  /** Records new commits touching the plan files; called after the lead's turns and pulls. */
  async recordHistory(): Promise<void> {
    const p = this.plan();
    if (!p.files.length) return;
    try {
      const { commits, seen } = await planCommits(this.opts.codebase, p.files, p.since);
      for (const c of commits) {
        const proposal = (this.db.prepare("SELECT id, title FROM proposals WHERE commits LIKE ?").get(`%${c.ref.split("@").pop()}%`) as Row | undefined) ?? null;
        this.db
          .prepare("INSERT OR IGNORE INTO plan_history (commit_ref, at, why, files, diff, proposal_id) VALUES (?, ?, ?, ?, ?, ?)")
          .run(c.ref, c.at, proposal ? String(proposal.title) : c.message, JSON.stringify(c.files), c.diff, proposal ? Number(proposal.id) : null);
      }
      this.db.prepare("UPDATE plan SET history_since = ? WHERE id = 1").run(JSON.stringify(seen));
    } catch (e) {
      this.log("warn", `plan history: ${(e as Error).message}`);
    }
  }

  history(limit: number): Extract<HostMessage, { type: "history" }>["items"] {
    return (this.db.prepare("SELECT * FROM plan_history ORDER BY at DESC, id DESC LIMIT ?").all(limit) as Row[]).map((r) => ({
      id: Number(r.id),
      at: String(r.at),
      why: String(r.why),
      commit: String(r.commit_ref),
      files: JSON.parse(String(r.files)),
      diff: String(r.diff),
      proposalId: (r.proposal_id as number | null) ?? null,
    }));
  }

  /** Drops a change push that hasn't gone out (shutdown). */
  stop(): void {
    if (this.pushTimer) clearTimeout(this.pushTimer);
    this.pushTimer = null;
  }

  // ---- the lead's turns -------------------------------------------------------------

  leadWorking(working: boolean): void {
    if (this.leadIsWorking === working) return;
    this.leadIsWorking = working;
    this.opts.sendToOwner({ type: "planning.lead", working });
  }

  // ---- the owner's questions by feature (product 0003 decision 10) -------------------

  /** The feature a question's topic belongs to: a project feature over its product feature. */
  private featureOf(topic: string, features: FeatureView[]): FeatureView | null {
    const hits = features.filter((f) => f.docs.some((d) => onDoc(topic, d)));
    return hits.find((f) => f.level === "project") ?? hits[0] ?? null;
  }

  questionsByFeature(): Extract<HostMessage, { type: "feature.questions" }>["groups"] {
    const features = this.features();
    const order = this.plan().order;
    const groups = new Map<string | null, { key: string | null; name: string; unanswered: QueueEntry[]; answered: Extract<HostMessage, { type: "feature.questions" }>["groups"][number]["answered"] }>();
    const group = (f: FeatureView | null) => {
      const key = f?.key ?? null;
      if (!groups.has(key)) groups.set(key, { key, name: f ? `${f.key} ${f.name}` : "General", unanswered: [], answered: [] });
      return groups.get(key)!;
    };
    for (const q of this.opts.queue?.() ?? []) group(this.featureOf(q.topic, features)).unanswered.push(q);
    const answered = this.db
      .prepare(
        "SELECT q.id AS qid, q.text AS text, t.path AS path, d.name AS by, a.summary AS answer, a.at AS at FROM answers a JOIN questions q ON q.id = a.question_id JOIN topics t ON t.id = q.topic_id JOIN developers d ON d.id = a.developer_id WHERE a.kind = 'answer' AND q.state = 'answered' ORDER BY a.at DESC",
      )
      .all() as Row[];
    for (const a of answered) group(this.featureOf(String(a.path), features)).answered.push({ questionId: Number(a.qid), text: String(a.text), by: String(a.by), answer: String(a.answer), at: String(a.at) });
    // Plan order first (a project feature sorts with its product feature), then the rest by key, General last.
    const rank = (key: string | null): number => {
      if (key === null) return Number.MAX_SAFE_INTEGER;
      const i = order.indexOf(key);
      if (i >= 0) return i;
      const parent = features.find((f) => f.key === key)?.parent;
      const j = parent ? order.indexOf(parent) : -1;
      return j >= 0 ? j + 0.5 : order.length + 1;
    };
    return [...groups.values()].sort((a, b) => rank(a.key) - rank(b.key) || String(a.key).localeCompare(String(b.key)));
  }
}
