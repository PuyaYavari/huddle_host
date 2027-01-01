// Agent activity (host 0009): the status per agent, steps in plain words with nothing secret in
// them, progress notes, usage per run, 7-day retention, and the coordinator's hooks, with a
// scripted fake agent (no Claude calls).
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { AgentActivity, describeStep, KEEP_MS, scrub } from "../src/activity.js";
import type { AgentRunner, ToolDef, Turn, TurnResult } from "../src/agent.js";
import { Coordinator } from "../src/coordinator.js";
import { Desk } from "../src/desk.js";
import type { Host } from "../src/host.js";
import { Store, type Developer } from "../src/store.js";

const owner = { role: "owner" } as Developer;
const dev = { role: "developer" } as Developer;

describe("steps in plain words (decision 2)", () => {
  it("says what was done, with the key detail", () => {
    expect(describeStep("Read", { file_path: "D:\\Game\\mod\\src\\Mind.java" })).toBe("read Mind.java");
    expect(describeStep("Edit", { file_path: "/g/Needs.java", old_string: "a\nb", new_string: "a\nb\nc\nd" })).toBe("edited Needs.java (+4 −2)");
    expect(describeStep("Write", { file_path: "x/Food.java", content: "1\n2\n3" })).toBe("wrote Food.java (3 lines)");
    expect(describeStep("Grep", { pattern: "secret" })).toBe("searched the code");
    expect(describeStep("Bash", { command: "cd mod && gradlew test", description: "Run the tests" })).toBe("ran a command: Run the tests");
    expect(describeStep("mcp__huddle__commit_code", { message: "Offline food\n\nCo-Authored-By: x", push: true })).toBe("committed: Offline food (pushed)");
    expect(describeStep("mcp__huddle__report_progress", { text: "hooks done" })).toBe("reported progress: hooks done");
    expect(describeStep("mcp__huddle__ask_lead", { question: "Which block?" })).toBe("asked the lead");
  });

  it("leaves out tool calls not worth a line", () => {
    expect(describeStep("ToolSearch", { query: "select:x" })).toBeNull();
    expect(describeStep("mcp__huddle__read_queue", {})).toBeNull();
    expect(describeStep("mcp__other__thing", {})).toBeNull();
  });

  it("never shows secrets, contents or long commands", () => {
    expect(scrub("curl -H 'Authorization: Bearer abc.def' https://x")).not.toContain("abc.def");
    expect(scrub("export API_KEY=sk-live-123 && run")).not.toContain("sk-live-123");
    expect(scrub("git push https://ghp_0123456789abcdefghijklmnopqrstuvwxyz@github.com/x")).not.toContain("ghp_0123456789");
    expect(scrub("password=hunter2 login")).not.toContain("hunter2");
    expect(scrub("x".repeat(10) + " " + "y ".repeat(100)).length).toBeLessThanOrEqual(80);
    const edit = describeStep("Edit", { file_path: "a.ts", old_string: "const token = 'zzz'", new_string: "const token = 'yyy'" })!;
    expect(edit).not.toContain("yyy");
    expect(edit).not.toContain("zzz");
  });
});

describe("the tracker", () => {
  let store: Store;
  let now: Date;
  let a: AgentActivity;
  beforeEach(() => {
    store = new Store(":memory:");
    now = new Date("2027-01-01T20:00:00Z");
    a = new AgentActivity({ store, now: () => now });
  });

  it("keeps a status per agent: working, the last step, waiting, paused", () => {
    let changes = 0;
    a.on("changed", () => changes++);
    expect(a.agents()).toEqual([]);
    a.runStarted("builder", "mod/features/0008-x/README.md");
    a.step("builder", "Read", { file_path: "Mind.java" });
    expect(a.agents()).toEqual([{ agent: "builder", state: "working", feature: "mod/features/0008-x/README.md", since: now.toISOString(), lastStep: { text: "read Mind.java", at: now.toISOString() } }]);
    expect(a.cardActivity()).toBe("building");
    a.waiting("builder", "the lead's answer");
    expect(a.agents()[0]).toMatchObject({ state: "waiting", detail: "waiting for the lead's answer" });
    a.waiting("builder", null);
    a.runStarted("lead");
    a.paused("paused: usage limit; back at about 21:00");
    expect(a.agents().map((x) => [x.agent, x.state])).toEqual([["builder", "paused"], ["lead", "paused"]]);
    a.paused(null);
    expect(a.agents().map((x) => x.state)).toEqual(["working", "working"]);
    a.runEnded("builder", { tokensIn: 1000, tokensOut: 50, cost: 0.2 });
    expect(a.cardActivity()).toBe("lead");
    expect(changes).toBeGreaterThan(5);
  });

  it("shows developers the status and notes, owners also the steps and usage", () => {
    a.runStarted("builder", "f/README.md");
    a.step("builder", "Read", { file_path: "A.java" });
    a.note("f/README.md", "hooks done");
    a.runEnded("builder", { tokensIn: 1000, tokensOut: 50, cost: 0.25 });
    const forDev = a.handle(dev, { type: "agents.get", id: "1" })!;
    expect(forDev).toMatchObject({ type: "agents", replyTo: "1", feature: "f/README.md", notes: [{ text: "hooks done" }] });
    expect(forDev).not.toHaveProperty("steps");
    expect(forDev).not.toHaveProperty("runs");
    const forOwner = a.handle(owner, { type: "agents.get", id: "2" })!;
    expect(forOwner.steps).toEqual([{ agent: "builder", at: now.toISOString(), text: "read A.java" }]);
    expect(forOwner.runs).toEqual([{ agent: "builder", feature: "f/README.md", startedAt: now.toISOString(), endedAt: now.toISOString(), tokensIn: 1000, tokensOut: 50, cost: 0.25 }]);
  });

  it("keeps steps and runs 7 days, notes for good; ends runs cut off by a restart", () => {
    a.runStarted("builder", "f/README.md");
    a.step("builder", "Read", { file_path: "A.java" });
    a.note("f/README.md", "kept");
    a.runStarted("lead"); // never ended: the host stopped
    now = new Date(now.getTime() + KEEP_MS + 60_000);
    const again = new AgentActivity({ store, now: () => now });
    expect(again.agents()).toEqual([]);
    const d = again.details(true, "f/README.md");
    expect(d.steps).toEqual([]);
    expect(d.runs).toEqual([]);
    expect(d.notes.map((n) => n.text)).toEqual(["kept"]);
  });
});

// ---- the coordinator's hooks --------------------------------------------------------------

type Script = (turn: Turn, call: (name: string, args?: Record<string, unknown>) => Promise<string>) => Promise<Partial<TurnResult> | void>;

class FakeRunner implements AgentRunner {
  scripts: Record<string, Script[]> = { lead: [], builder: [] };
  async run(turn: Turn): Promise<TurnResult> {
    const script = this.scripts[turn.role]!.shift();
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      turn.onStep?.(`mcp__huddle__${name}`, args, false);
      const t = turn.tools.find((x: ToolDef) => x.name === name);
      if (!t) throw new Error(`no tool ${name}`);
      return t.handler(args);
    };
    turn.onStep?.("Read", { file_path: "Mind.java" }, false);
    const extra = (script ? await script(turn, call) : undefined) ?? {};
    return { sessionId: turn.resume ?? `sdk-${turn.role}`, costUsd: 0.01, inputTokens: 100, outputTokens: 20, contextTokens: 1000, text: "", ...extra };
  }
}

class FakeHost {
  setState() {}
  broadcast() {}
  sendToOwner() {}
  sendTo() {
    return true;
  }
  isOnline() {
    return true;
  }
  on() {
    return this;
  }
}

describe("the coordinator reports activity", () => {
  it("tracks the builder's run, its notes and its waits, and sends 'built'", async () => {
    const store = new Store(":memory:");
    const codebase = mkdtempSync(join(tmpdir(), "huddle-activity-"));
    const desk = new Desk({ store, codebase });
    desk.attach(() => {}, () => true);
    const activity = new AgentActivity({ store });
    const runner = new FakeRunner();
    const notified: [string, string][] = [];
    const seen: string[] = [];
    let builderId = 0;
    runner.scripts.lead.push(async (_t, call) => {
      builderId = Number(/builder (\d+)/.exec(await call("start_builder", { feature: "mod/features/0008-offline-villager-life/README.md" }))![1]);
    });
    runner.scripts.builder.push(async (_t, call) => {
      await call("report_progress", { text: "catch-up written" });
      await call("report_done", { summary: "villagers catch up", howToTry: "leave and come back" });
    });
    // The builder's events may reach the lead in one turn or several.
    const lead: Script = async (turn, call) => {
      if (!turn.prompt.includes("reports it done")) return;
      seen.push(JSON.stringify(activity.agents()));
      await call("build_feedback", { builderId, confirmed: true, notes: "works" });
    };
    runner.scripts.lead.push(lead, lead, lead);
    const coord = new Coordinator({ store, desk, host: new FakeHost() as unknown as Host, runner, codebase, debounceMs: 10, activity, onNotify: (k, t) => notified.push([k, t]) });
    coord.start();
    coord.event("go");
    const end = Date.now() + 3000;
    while (!store.db.prepare("SELECT 1 FROM builder_queue WHERE state = 'done'").get()) {
      if (Date.now() > end) throw new Error("timed out");
      await new Promise((r) => setTimeout(r, 5));
    }
    await coord.idle();
    expect(seen.join()).toContain('"state":"waiting"');
    expect(seen.join()).toContain("waiting for someone to try it");
    expect(notified).toEqual([["built", "0008 offline villager life is built and ready to try: villagers catch up"]]);
    const d = activity.details(true);
    expect(d.notes.map((n) => n.text)).toEqual(["catch-up written"]);
    expect(d.steps!.map((s) => s.text)).toEqual(expect.arrayContaining(["read Mind.java", "reported progress: catch-up written", "reported the feature built, ready to try"]));
    expect(d.runs!.filter((r) => r.agent === "builder")).toHaveLength(1);
    expect(d.runs!.every((r) => r.endedAt)).toBe(true);
    expect(activity.agents()).toEqual([]);
    await coord.stop();
  });
});
