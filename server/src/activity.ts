// Agent activity (host 0009, product 0007): what the lead and the builder are doing. Each run
// (a lead turn, a builder run) and its steps are kept 7 days; the builder's progress notes stay
// on the feature. Steps are plain words made here from the tool calls, never file contents or
// command output (decision 2). The apps get the status in `status.agents` and the details
// with `agents.get` (owners also see the steps and each run's usage, product 0007 decision 1).
import { EventEmitter } from "node:events";
import { basename } from "node:path";
import type { AgentStatus, ClientMessage } from "@huddle/protocol";
import type { HostExtension } from "./host.js";
import type { Developer, Store } from "./store.js";

type Agent = "lead" | "builder";
type Row = Record<string, unknown>;

export const KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const STEP_MAX = 300;

interface Current {
  runId: number;
  feature?: string;
  since: string;
  state: "working" | "waiting" | "paused";
  detail?: string;
  lastStep?: { text: string; at: string };
}

export interface ActivityOptions {
  store: Store;
  now?: () => Date;
}

/** Emits "changed" when a status line changes (the host broadcasts, throttled). */
export class AgentActivity extends EventEmitter implements HostExtension {
  readonly types = ["agents.get"];
  private readonly current = new Map<Agent, Current>();
  private pausedFor: string | null = null;
  private readonly now: () => Date;

  constructor(private readonly opts: ActivityOptions) {
    super();
    this.now = opts.now ?? (() => new Date());
    // Runs cut off by a stop or a crash never got an end.
    this.db.prepare("UPDATE agent_runs SET ended_at = started_at WHERE ended_at IS NULL").run();
    this.prune();
  }

  private get db() {
    return this.opts.store.db;
  }

  private iso(): string {
    return this.now().toISOString();
  }

  /** Decision 5: steps and runs older than 7 days go; progress notes stay. */
  prune(): void {
    const cutoff = new Date(this.now().getTime() - KEEP_MS).toISOString();
    this.db.prepare("DELETE FROM agent_steps WHERE at < ?").run(cutoff);
    this.db.prepare("DELETE FROM agent_runs WHERE ended_at IS NOT NULL AND ended_at < ?").run(cutoff); // their steps go with them
  }

  runStarted(agent: Agent, feature?: string): void {
    const at = this.iso();
    const res = this.db.prepare("INSERT INTO agent_runs (agent, feature, started_at) VALUES (?, ?, ?)").run(agent, feature ?? null, at);
    this.current.set(agent, { runId: Number(res.lastInsertRowid), ...(feature ? { feature } : {}), since: at, state: this.pausedFor ? "paused" : "working", ...(this.pausedFor ? { detail: this.pausedFor } : {}) });
    this.emit("changed");
  }

  /** The run's share of the session's usage (the SDK reports session totals; the coordinator gives the difference). */
  runEnded(agent: Agent, usage: { tokensIn: number; tokensOut: number; cost: number }): void {
    const c = this.current.get(agent);
    if (!c) return;
    this.db
      .prepare("UPDATE agent_runs SET ended_at = ?, input_tokens = ?, output_tokens = ?, cost_usd = ? WHERE id = ?")
      .run(this.iso(), Math.round(usage.tokensIn), Math.round(usage.tokensOut), usage.cost, c.runId);
    this.current.delete(agent);
    this.emit("changed");
  }

  /** A tool call, as the session makes it. */
  step(agent: Agent, tool: string, input: Record<string, unknown>, subagent = false): void {
    const c = this.current.get(agent);
    if (!c) return;
    const text = describeStep(tool, input);
    if (!text) return;
    const line = (subagent ? `helper: ${text}` : text).slice(0, STEP_MAX);
    const at = this.iso();
    this.db.prepare("INSERT INTO agent_steps (run_id, agent, at, text) VALUES (?, ?, ?, ?)").run(c.runId, agent, at, line);
    c.lastStep = { text: line, at };
    this.emit("changed");
  }

  /** The agent waits for someone (decision 1); `null` when it carries on. */
  waiting(agent: Agent, what: string | null): void {
    const c = this.current.get(agent);
    if (!c || c.state === "paused") return;
    if (what) {
      c.state = "waiting";
      c.detail = `waiting for ${what}`;
    } else {
      c.state = "working";
      delete c.detail;
    }
    this.emit("changed");
  }

  paused(reason: string | null): void {
    this.pausedFor = reason;
    for (const c of this.current.values()) {
      if (reason) {
        c.state = "paused";
        c.detail = reason;
      } else if (c.state === "paused") {
        c.state = "working";
        delete c.detail;
      }
    }
    this.emit("changed");
  }

  /** The builder's report_progress, kept on the feature for good (decision 3). */
  note(feature: string, text: string): void {
    this.db.prepare("INSERT INTO progress_notes (feature, at, text) VALUES (?, ?, ?)").run(feature, this.iso(), text.slice(0, 4000));
    this.emit("changed");
  }

  /** The status lines, builder first. */
  agents(): AgentStatus[] {
    const out: AgentStatus[] = [];
    for (const agent of ["builder", "lead"] as const) {
      const c = this.current.get(agent);
      if (!c) continue;
      out.push({ agent, state: c.state, ...(c.feature ? { feature: c.feature } : {}), since: c.since, ...(c.lastStep ? { lastStep: c.lastStep } : {}), ...(c.detail ? { detail: c.detail } : {}) });
    }
    return out;
  }

  /** For the hub's project cards (hub 0003): the builder wins over the lead. */
  cardActivity(): "building" | "lead" | undefined {
    return this.current.has("builder") ? "building" : this.current.has("lead") ? "lead" : undefined;
  }

  /** The feature the builder works on now, or last worked on. */
  private currentFeature(): string | undefined {
    const c = this.current.get("builder");
    if (c?.feature) return c.feature;
    const r = this.db.prepare("SELECT feature FROM agent_runs WHERE agent = 'builder' AND feature IS NOT NULL ORDER BY id DESC LIMIT 1").get() as Row | undefined;
    return r ? String(r.feature) : undefined;
  }

  notes(feature: string): { feature: string; at: string; text: string }[] {
    return (this.db.prepare("SELECT feature, at, text FROM progress_notes WHERE feature = ? ORDER BY id DESC LIMIT 200").all(feature) as Row[])
      .reverse()
      .map((r) => ({ feature: String(r.feature), at: String(r.at), text: String(r.text) }));
  }

  details(owner: boolean, feature?: string) {
    const f = feature ?? this.currentFeature();
    return {
      agents: this.agents(),
      ...(f ? { feature: f } : {}),
      notes: f ? this.notes(f) : [],
      ...(owner
        ? {
            steps: (this.db.prepare("SELECT agent, at, text FROM agent_steps ORDER BY id DESC LIMIT 300").all() as Row[]).reverse().map((r) => ({ agent: r.agent as Agent, at: String(r.at), text: String(r.text) })),
            runs: (this.db.prepare("SELECT * FROM agent_runs ORDER BY id DESC LIMIT 100").all() as Row[]).map((r) => ({
              agent: r.agent as Agent,
              ...(r.feature ? { feature: String(r.feature) } : {}),
              startedAt: String(r.started_at),
              ...(r.ended_at ? { endedAt: String(r.ended_at) } : {}),
              tokensIn: Number(r.input_tokens),
              tokensOut: Number(r.output_tokens),
              cost: Number(r.cost_usd),
            })),
          }
        : {}),
    };
  }

  handle(developer: Developer, m: ClientMessage) {
    if (m.type !== "agents.get") return;
    return { type: "agents" as const, replyTo: m.id, ...this.details(developer.role === "owner", m.feature) };
  }
}

// ---- steps in plain words (decision 2) ----------------------------------------------------

const str = (v: unknown) => (typeof v === "string" ? v : "");
const file = (v: unknown) => (str(v) ? basename(str(v).replace(/\\/g, "/")) : "a file");
const lines = (v: unknown) => (str(v) ? str(v).split("\n").length : 0);

/** Long tokens and key=value secrets become "…"; cut to `max`. */
export function scrub(text: string, max = 80): string {
  const clean = text
    .replace(/\s+/g, " ")
    .replace(/\b(bearer|basic)\s+\S+/gi, "$1 …")
    .replace(/([\w-]*(?:token|key|secret|password|passwd|pwd|auth)[\w-]*\s*[=:]\s*)(?!…)\S+/gi, "$1…")
    .replace(/[A-Za-z0-9+/_-]{32,}={0,2}/g, "…")
    .trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

/** One step, or null for tool calls not worth a line (loading tools, reading the queue). */
export function describeStep(tool: string, input: Record<string, unknown>): string | null {
  const name = tool.replace(/^mcp__huddle__/, "");
  switch (name) {
    case "Read":
      return `read ${file(input.file_path)}`;
    case "Edit":
    case "MultiEdit": {
      const edits = Array.isArray(input.edits) ? (input.edits as Record<string, unknown>[]) : [input];
      const added = edits.reduce((n, e) => n + lines(e.new_string), 0);
      const removed = edits.reduce((n, e) => n + lines(e.old_string), 0);
      return `edited ${file(input.file_path)} (+${added} −${removed})`;
    }
    case "Write":
      return `wrote ${file(input.file_path)} (${lines(input.content)} lines)`;
    case "NotebookEdit":
      return `edited ${file(input.notebook_path)}`;
    case "Grep":
    case "Glob":
      return "searched the code";
    case "Bash":
    case "PowerShell":
      return `ran a command: ${scrub(str(input.description) || str(input.command))}`;
    case "WebFetch":
    case "WebSearch":
      return "looked something up on the web";
    case "Task":
    case "Agent":
      return `started a helper: ${scrub(str(input.description), 60)}`;
    case "TodoWrite":
      return "updated its to-do list";
    case "ask":
      return `asked the team: ${scrub(str(input.text), 100)}`;
    case "ask_lead":
      return "asked the lead";
    case "answer_builder":
      return "answered the builder";
    case "report_progress":
      return `reported progress: ${scrub(str(input.text), 100)}`;
    case "report_done":
      return "reported the feature built, ready to try";
    case "commit_code":
    case "commit_docs":
      return `committed: ${scrub(str(input.message).split("\n")[0] ?? "", 80)}${input.push ? " (pushed)" : ""}`;
    case "queue_build":
      return `queued a build: ${scrub(str(input.command), 60)}`;
    case "client_command":
      return `asked ${scrub(str(input.developer), 40)} to run ${scrub(str(input.command), 50)}`;
    case "request_approval":
    case "request_approval_wait":
      return "asked an owner for approval";
    case "start_builder":
      return `started the builder on ${file(input.feature)}`;
    case "set_feature":
    case "set_plan_order":
      return "updated the feature overview";
    case "reply_message":
    case "reply_topic":
    case "reply_clarification":
      return "replied to a message";
    case "ToolSearch":
    case "read_queue":
    case "read_answers":
    case "read_overview":
    case "topic_state":
      return null;
    default:
      return name.startsWith("mcp__") ? null : `used ${name}`;
  }
}
