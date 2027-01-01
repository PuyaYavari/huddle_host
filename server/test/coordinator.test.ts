// Coordinator tests (host 0003 "Testing"): a scripted fake agent stands in for Claude, so the
// lead loop, the builder's blocking tools, approvals, usage limits, the fresh lead, ownership
// and commits are tested for free and repeatably.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentRunner, ToolDef, Turn, TurnResult } from "../src/agent.js";
import { Coordinator } from "../src/coordinator.js";
import { Desk } from "../src/desk.js";
import { commitOwn } from "../src/git.js";
import type { Host } from "../src/host.js";
import { guard } from "../src/ownership.js";
import { Store } from "../src/store.js";

type Script = (turn: Turn, call: (name: string, args?: Record<string, unknown>) => Promise<string>) => Promise<Partial<TurnResult> | void>;

/** Runs each turn through the next script for its role (or a default that does nothing). */
class FakeRunner implements AgentRunner {
  turns: Turn[] = [];
  scripts: Record<string, Script[]> = { lead: [], builder: [] };
  private n = 0;

  async run(turn: Turn): Promise<TurnResult> {
    this.turns.push(turn);
    const script = this.scripts[turn.role]!.shift();
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const t = turn.tools.find((x: ToolDef) => x.name === name);
      if (!t) throw new Error(`no tool ${name} for the ${turn.role}`);
      return t.handler(args);
    };
    const extra = (script ? await script(turn, call) : undefined) ?? {};
    return {
      sessionId: turn.resume ?? `sdk-${turn.role}-${++this.n}`,
      costUsd: 0.01,
      inputTokens: 100,
      outputTokens: 20,
      contextTokens: 1000,
      text: "",
      ...extra,
    };
  }

  of(role: string) {
    return this.turns.filter((t) => t.role === role);
  }
}

class FakeHost {
  states: { state: string; reason?: string }[] = [];
  toOwner: Record<string, unknown>[] = [];
  setState(state: string, reason?: string) {
    this.states.push({ state, ...(reason ? { reason } : {}) });
  }
  sendToOwner(m: Record<string, unknown>) {
    this.toOwner.push(m);
  }
}

let store: Store;
let desk: Desk;
let host: FakeHost;
let runner: FakeRunner;
let coord: Coordinator;
let codebase: string;

const until = async (cond: () => boolean, ms = 2000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
};

function make(opts: Partial<ConstructorParameters<typeof Coordinator>[0]> = {}) {
  coord = new Coordinator({ store, desk, host: host as unknown as Host, runner, codebase, debounceMs: 10, ...opts });
  coord.start();
}

beforeEach(() => {
  store = new Store(":memory:");
  codebase = mkdtempSync(join(tmpdir(), "huddle-coord-"));
  desk = new Desk({ store, codebase });
  desk.attach(() => {}, () => true);
  host = new FakeHost();
  runner = new FakeRunner();
});

afterEach(async () => {
  await coord?.stop();
  store.close();
});

describe("the lead", () => {
  it("gets events that arrive together in one turn and acts through its tools", async () => {
    runner.scripts.lead.push(async (turn, call) => {
      expect(turn.prompt).toContain("first thing");
      expect(turn.prompt).toContain("second thing");
      await call("ask", { topic: "general", text: "Tabs or spaces?", options: ["Spaces (Recommended)", "Tabs"] });
    });
    make();
    coord.event("first thing");
    coord.event("second thing");
    await coord.idle();
    expect(runner.of("lead")).toHaveLength(1);
    expect(desk.queue().map((q) => q.text)).toEqual(["Tabs or spaces?"]);
  });

  it("resumes its session and records usage", async () => {
    make();
    coord.event("one");
    await coord.idle();
    coord.event("two");
    await coord.idle();
    const [a, b] = runner.of("lead");
    expect(a!.resume).toBeUndefined();
    expect(b!.resume).toBe("sdk-lead-1");
    expect(coord.usage()).toEqual([expect.objectContaining({ role: "lead", costUsd: 0.01, ended: false })]);
  });

  it("is told about desk events: answers and messages", async () => {
    make();
    const id = desk.ask({ topic: "general", text: "Q?", options: ["A", "B"] });
    const { code } = store.createInvite({ name: "Adrian", role: "developer" }, new Date());
    const r = store.redeemInvite(code, new Date());
    if (!r.ok) throw new Error();
    const batch = desk.requestBatch(r.developer.id)!;
    desk.submit(r.developer.id, batch.batchId, [{ kind: "answer", questionId: id, choices: [1] }]);
    desk.messageLead(r.developer.id, "hello lead");
    await coord.idle();
    const prompt = runner.of("lead")[0]!.prompt;
    expect(prompt).toContain(`Adrian answered Q${id}`);
    expect(prompt).toContain('"hello lead"');
  });

  it("pauses the host at a usage limit, keeps the events and retries after the reset", async () => {
    runner.scripts.lead.push(async () => ({ limit: { reason: "five_hour limit reached", resetsAt: Math.floor(Date.now() / 1000) + 3600 } }));
    make();
    coord.event("important");
    await coord.idle();
    expect(coord.isPaused).toBe(true);
    expect(host.states.at(-1)).toMatchObject({ state: "paused" });
    coord.event("while paused");
    await new Promise((r) => setTimeout(r, 40));
    expect(runner.of("lead")).toHaveLength(1); // nothing runs while paused
    coord.resume();
    await coord.idle();
    expect(host.states.at(-1)).toEqual({ state: "running" });
    const retry = runner.of("lead")[1]!;
    expect(retry.prompt).toContain("important");
    expect(retry.prompt).toContain("while paused");
  });

  it("hands over to a fresh lead when its context passes the limit", async () => {
    runner.scripts.lead.push(async () => ({ contextTokens: 5000 }));
    runner.scripts.lead.push(async (turn) => {
      expect(turn.tools).toHaveLength(0);
      return { text: "Waiting on Q3 from Adrian." };
    });
    make({ leadContextLimit: 4000 });
    coord.event("big");
    await coord.idle();
    coord.event("next");
    await coord.idle();
    const fresh = runner.of("lead")[2]!;
    expect(fresh.resume).toBeUndefined();
    expect(fresh.prompt).toContain("Waiting on Q3 from Adrian.");
    expect(coord.usage().map((u) => u.ended)).toEqual([true, false]);
  });
});

describe("the builder", () => {
  it("asks the lead and waits; reports done and ends when a developer confirms", async () => {
    let builderId = 0;
    runner.scripts.lead.push(async (_t, call) => {
      const r = await call("start_builder", { feature: "mod/features/0009-x/README.md" });
      builderId = Number(/builder (\d+)/.exec(r)![1]);
    });
    let answer = "";
    let feedback = "";
    runner.scripts.builder.push(async (turn, call) => {
      expect(turn.prompt).toContain("mod/features/0009-x/README.md");
      answer = await call("ask_lead", { question: "Which block id?" });
      feedback = await call("report_done", { summary: "built", howToTry: "run the game" });
      return { text: "done" };
    });
    runner.scripts.lead.push(async (turn, call) => {
      expect(turn.prompt).toContain('"Which block id?"');
      const id = Number(/builder question (\d+)/.exec(turn.prompt)![1]);
      await call("answer_builder", { builderQuestionId: id, answer: "puya_craft:urn", handling: "from the docs" });
    });
    runner.scripts.lead.push(async (turn, call) => {
      expect(turn.prompt).toContain("reports it done");
      await call("build_feedback", { builderId, confirmed: true, notes: "Puya tried it" });
    });
    make();
    coord.event("go");
    await until(() => runner.of("lead").length >= 4);
    await coord.idle();
    expect(answer).toBe("puya_craft:urn");
    expect(feedback).toContain("Confirmed");
    expect(runner.of("lead")[3]!.prompt).toContain("finished: confirmed");
    const row = store.db.prepare("SELECT state FROM builder_queue").get() as { state: string };
    expect(row.state).toBe("done");
  });

  it("runs one builder at a time", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    runner.scripts.builder.push(async () => {
      await gate;
    });
    make();
    coord.queueBuilder("a/README.md");
    coord.queueBuilder("b/README.md");
    await until(() => runner.of("builder").length === 1);
    await new Promise((r) => setTimeout(r, 30));
    expect(runner.of("builder")).toHaveLength(1);
    release();
    await until(() => runner.of("builder").length === 2);
    expect(runner.of("builder")[1]!.prompt).toContain("b/README.md");
  });

  it("tells the lead when a builder stops without confirmation", async () => {
    runner.scripts.builder.push(async () => ({ text: "gave up", error: "error_max_turns" }));
    make();
    coord.queueBuilder("a/README.md");
    await until(() => runner.of("lead").length === 1);
    expect(runner.of("lead")[0]!.prompt).toContain("stopped before its feature was confirmed (error_max_turns)");
  });
});

describe("approvals and pushes", () => {
  it("the lead asks the owner without waiting; the decision comes as an event", async () => {
    let result = "";
    runner.scripts.lead.push(async (_t, call) => {
      result = await call("request_approval", { what: "push mod master", why: "release" });
    });
    make();
    coord.event("go");
    await coord.idle();
    expect(result).toMatch(/^approval \d+ asked/);
    expect(host.toOwner[0]).toMatchObject({ type: "approval", requestedBy: "lead", what: "push mod master" });
    expect(coord.pendingApprovals()).toHaveLength(1);
    const id = Number(host.toOwner[0]!.approvalId);
    coord.decideApproval(id, true, "go ahead");
    await until(() => runner.of("lead").length === 2);
    await coord.idle();
    expect(runner.of("lead")[1]!.prompt).toContain(`The owner approved approval ${id} ("push mod master"): go ahead. Go ahead (pass approvalId ${id}).`);
    expect(() => coord.decideApproval(id, false)).toThrow(/already approved/);
  });

  it("the builder waits for the owner's decision", async () => {
    let result = "";
    runner.scripts.builder.push(async (_t, call) => {
      result = await call("request_approval", { what: "push the tag", why: "confirmed" });
    });
    make();
    coord.queueBuilder("a/README.md");
    await until(() => host.toOwner.length === 1);
    expect(result).toBe("");
    const id = Number(host.toOwner[0]!.approvalId);
    coord.decideApproval(id, false, "not yet");
    await until(() => result !== "");
    expect(result).toBe("declined: not yet");
  });

  it("refuses a push without a hand-over or an approval", async () => {
    let error = "";
    runner.scripts.lead.push(async (_t, call) => {
      await call("commit_docs", { message: "x", push: true }).catch((e: Error) => (error = e.message));
    });
    make();
    coord.event("go");
    await coord.idle();
    expect(error).toMatch(/handedOverBy|approvalId/);
  });

  it("declines approvals that were waiting when the host restarted", async () => {
    store.db.prepare("INSERT INTO approvals (requested_by, what, why, state, requested_at) VALUES ('lead', 'push', 'x', 'waiting', '2026-12-29')").run();
    make();
    expect(coord.pendingApprovals()).toHaveLength(0);
    // The lead is told it was lost.
    const r = store.db.prepare("SELECT state, note FROM approvals").get() as { state: string; note: string };
    expect(r).toEqual({ state: "declined", note: "the host restarted before a decision" });
    await coord.idle();
    expect(runner.of("lead")[0]!.prompt).toContain('Approval 1 ("push") was lost when the host restarted');
  });
});

describe("ownership", () => {
  const cb = "D:/code";
  it("lets the lead edit docs only and the builder everything else", () => {
    expect(guard("lead", cb, "Edit", { file_path: "D:/code/features/README.md" })).toBeNull();
    expect(guard("lead", cb, "Write", { file_path: "D:/code/src/a.ts" })).toMatch(/builder owns the code/);
    expect(guard("builder", cb, "Edit", { file_path: "src/a.ts" })).toBeNull();
    expect(guard("builder", cb, "Edit", { file_path: "CLAUDE.md" })).toMatch(/lead owns the docs/);
    expect(guard("builder", cb, "Write", { file_path: "D:/elsewhere/x.ts" })).toMatch(/outside the codebase/);
    // huddle.json at the root is the lead's (product 0004 decision 19); one in a subfolder is code.
    expect(guard("lead", cb, "Edit", { file_path: "D:/code/huddle.json" })).toBeNull();
    expect(guard("builder", cb, "Edit", { file_path: "huddle.json" })).toMatch(/lead owns the docs/);
    expect(guard("lead", cb, "Edit", { file_path: "D:/code/mod/huddle.json" })).toMatch(/builder owns the code/);
  });
  it("sends git writes through the commit tools", () => {
    expect(guard("builder", cb, "Bash", { command: "git commit -m x" })).toMatch(/commit_code/);
    expect(guard("lead", cb, "Bash", { command: "git -C mod push" })).toMatch(/commit_docs/);
    expect(guard("builder", cb, "Bash", { command: "git status && npm test" })).toBeNull();
  });
});

describe("commits", () => {
  const g = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  it("commits only the role's own files", async () => {
    const repo = mkdtempSync(join(tmpdir(), "huddle-git-"));
    g(repo, "init", "-q", "-b", "master");
    g(repo, "config", "user.email", "t@example.com");
    g(repo, "config", "user.name", "t");
    mkdirSync(join(repo, "src"));
    writeFileSync(join(repo, "README.md"), "# doc\n");
    writeFileSync(join(repo, "huddle.json"), "{}\n");
    writeFileSync(join(repo, "src", "a.ts"), "export {};\n");
    const lead = await commitOwn({ role: "lead", codebase: repo, repo: ".", message: "docs", push: false });
    expect(lead).toMatch(/committed \w{7} in \. \(2 file/);
    expect(g(repo, "show", "--name-only", "--format=", "HEAD")).toBe("README.md\nhuddle.json");
    expect(g(repo, "status", "--porcelain", "-uall")).toBe("?? src/a.ts");
    const builder = await commitOwn({ role: "builder", codebase: repo, repo: ".", message: "code", push: false });
    expect(builder).toMatch(/1 file/);
    expect(await commitOwn({ role: "lead", codebase: repo, repo: ".", message: "x", push: false })).toMatch(/nothing of yours/);
    expect(readFileSync(join(repo, "src", "a.ts"), "utf8")).toContain("export");
  });
});

describe("the tool-call log", () => {
  it("shows the telling field of a tool call in one short line", async () => {
    const { summarize } = await import("../src/agent.js");
    expect(summarize({ command: "gradlew.bat build\n  --offline" })).toBe("gradlew.bat build --offline");
    expect(summarize({ file_path: "src/a.ts", old_string: "x" })).toBe("src/a.ts");
    expect(summarize({ a: 1 })).toBe('{"a":1}');
    expect(summarize({ text: "x".repeat(300) })).toHaveLength(160);
  });
});

describe("host 0004 tools", () => {
  const sent: { to: number; m: Record<string, unknown> }[] = [];
  let commands: import("../src/commands.js").CommandCenter;
  let jobs: import("../src/jobs.js").BuildQueue;
  let recs: import("../src/recommendations.js").Recommendations;
  let adrian: import("../src/store.js").Developer;

  async function setup() {
    const { CommandCenter } = await import("../src/commands.js");
    const { BuildQueue } = await import("../src/jobs.js");
    const { Recommendations } = await import("../src/recommendations.js");
    sent.length = 0;
    const send = (to: number, m: Record<string, unknown>) => (sent.push({ to, m }), true);
    const dataDir = join(codebase, ".data");
    commands = new CommandCenter({ store, codebase, dataDir, send });
    jobs = new BuildQueue({ store, codebase, dataDir });
    recs = new Recommendations({ store, dataDir, send });
    const { code } = store.createInvite({ name: "Adrian", role: "developer" }, new Date());
    const r = store.redeemInvite(code, new Date());
    if (!r.ok) throw new Error();
    adrian = r.developer;
    make({ commands, jobs, recommendations: recs, dataDir });
  }

  it("the builder asks for a client run; the lead sends it; the builder gets the result", async () => {
    await setup();
    let result = "";
    runner.scripts.builder.push(async (_t, call) => {
      result = await call("client_command", { command: "run-game", why: "see the urn" });
    });
    const sha = "c".repeat(40);
    runner.scripts.lead.push(async (turn, call) => {
      const bq = Number(/builder question (\d+)/.exec(turn.prompt)![1]);
      await call("client_command", { developer: "Adrian", command: "run-game", why: "the builder wants to see the urn", commit: sha, builderQuestionId: bq });
    });
    coord.queueBuilder("a/README.md");
    await until(() => sent.length === 1);
    const cmd = sent[0]!.m as { commandId: number; commit: string };
    expect(sent[0]!.to).toBe(adrian.id);
    expect(cmd.commit).toBe(sha);
    commands.handle(adrian, { type: "command.decision", id: "1", commandId: cmd.commandId, decision: "once" });
    commands.handle(adrian, { type: "command.result", id: "2", commandId: cmd.commandId, exitCode: 0, tail: "urn placed", skipped: [] });
    await until(() => result !== "");
    expect(result).toContain("ended with exit code 0");
    expect(result).toContain("urn placed");
    await until(() => runner.of("lead").length >= 2);
    expect(runner.of("lead")[1]!.prompt).toContain("The builder has been given this result");
  });

  it("the builder's build waits in the queue for its result", async () => {
    await setup();
    let result = "";
    runner.scripts.builder.push(async (_t, call) => {
      result = await call("queue_build", { command: "node -e \"console.log('built')\"" });
    });
    coord.queueBuilder("a/README.md");
    await until(() => result !== "", 10_000);
    expect(result).toMatch(/Build job 1 .* ended with exit code 0/);
    expect(result).toContain("built");
  });

  it("a recommendation goes to the lead, then to the builder, who decides; the sender is told", async () => {
    await setup();
    const diff = "diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -1 +1 @@\n-a\n+b\n";
    runner.scripts.lead.push(async (turn, call) => {
      expect(turn.prompt).toContain("Recommendation 1 from Adrian");
      await call("review_recommendation", { recommendationId: 1, view: "fits decision 3" });
    });
    runner.scripts.builder.push(async (turn, call) => {
      expect(turn.prompt).toContain("Review recommended code change 1 from Adrian");
      expect(turn.prompt).toContain("fits decision 3");
      await call("decide_recommendation", { recommendationId: 1, accepted: true, reason: "taken", commit: "d".repeat(40) });
    });
    recs.handle(adrian, { type: "recommendation", id: "1", base: "e".repeat(40), diff, note: "rename" });
    await until(() => sent.some((s) => s.m.type === "recommendation.outcome"));
    expect(sent.find((s) => s.m.type === "recommendation.outcome")!.m).toMatchObject({ recommendationId: 1, accepted: true });
    await until(() => (store.db.prepare("SELECT state FROM builder_queue").get() as { state: string }).state === "done");
  });
});

describe("behind the hub (host 0007)", () => {
  it("reports each turn's share of the usage, and its own usage limit", async () => {
    const usage: { tokensIn: number; tokensOut: number; cost: number }[] = [];
    const limits: { reason: string; until: number }[] = [];
    runner.scripts.lead.push(async () => ({ inputTokens: 100, outputTokens: 20, costUsd: 0.01 }));
    runner.scripts.lead.push(async () => ({ inputTokens: 250, outputTokens: 50, costUsd: 0.03 }));
    const resetsAt = Math.floor(Date.now() / 1000) + 3600;
    runner.scripts.lead.push(async () => ({ limit: { reason: "usage limit", resetsAt } }));
    make({ onUsage: (u) => usage.push(u), onLimit: (reason, until) => limits.push({ reason, until }) });
    coord.event("one");
    await coord.idle();
    coord.event("two");
    await coord.idle();
    // Session totals 100 → 250: the second turn used 150 in, 30 out.
    expect(usage[0]).toEqual({ tokensIn: 100, tokensOut: 20, cost: 0.01 });
    expect(usage[1]!.tokensIn).toBe(150);
    expect(usage[1]!.tokensOut).toBe(30);
    expect(usage[1]!.cost).toBeCloseTo(0.02);
    coord.event("three");
    await until(() => limits.length === 1);
    expect(limits[0]).toEqual({ reason: "usage limit", until: resetsAt * 1000 });
  });

  it("pauses when the hub says so, without reporting a limit of its own", async () => {
    const limits: unknown[] = [];
    make({ onLimit: (r) => limits.push(r) });
    coord.pauseFor("PuyaCraft's lead hit the usage limit", Date.now() + 60_000);
    expect(coord.isPaused).toBe(true);
    expect(host.states.at(-1)).toMatchObject({ state: "paused" });
    coord.event("waits");
    await new Promise((r) => setTimeout(r, 40));
    expect(runner.of("lead")).toHaveLength(0);
    expect(limits).toEqual([]);
    coord.resume();
    await coord.idle();
    expect(runner.of("lead")).toHaveLength(1);
  });

  it("starts no builder when the project switched it off", async () => {
    make({ builder: false });
    coord.queueBuilder("features/0001/README.md");
    await new Promise((r) => setTimeout(r, 30));
    expect(runner.of("builder")).toHaveLength(0);
    expect(coord.busy).toBe(false);
  });

  it("keeps events that waited at a stop for the next start", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "huddle-pending-"));
    let release!: () => void;
    runner.scripts.lead.push(() => new Promise<void>((r) => (release = r)));
    make({ dataDir });
    coord.event("first");
    await until(() => runner.of("lead").length === 1);
    expect(coord.working()).toEqual(["lead"]);
    expect(coord.busy).toBe(true);
    coord.event("came in while stopping");
    coord.event("a refresh", "low");
    const stopped = coord.stop();
    release(); // the running turn finishes; nothing new starts
    await stopped;
    expect(runner.of("lead")).toHaveLength(1);
    // The next start picks them up.
    runner.scripts.lead.push(async (turn) => {
      expect(turn.prompt).toContain("came in while stopping");
    });
    make({ dataDir });
    await coord.idle();
    // One turn for the waiting event, then one for the low-priority refresh.
    expect(runner.of("lead")).toHaveLength(3);
    expect(runner.of("lead")[2]!.prompt).toContain("a refresh");
  });
});
