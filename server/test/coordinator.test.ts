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
    writeFileSync(join(repo, "src", "a.ts"), "export {};\n");
    const lead = await commitOwn({ role: "lead", codebase: repo, repo: ".", message: "docs", push: false });
    expect(lead).toMatch(/committed \w{7} in \. \(1 file/);
    expect(g(repo, "show", "--name-only", "--format=", "HEAD")).toBe("README.md");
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
