// Host 0006 tests: the feature overview with question counts, planning topics, proposals,
// the reorder, the plan history from git, what a pull brought, the owner's questions by
// feature, the protocol (owner-only parts), and the coordinator's planning tools and priorities.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentRunner, ToolDef, Turn, TurnResult } from "../src/agent.js";
import { Coordinator } from "../src/coordinator.js";
import { Desk } from "../src/desk.js";
import { Host } from "../src/host.js";
import { Planning, type Priority } from "../src/planning.js";
import { Store } from "../src/store.js";
import { TestClient } from "./client.js";

const g = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

function write(dir: string, files: Record<string, string>) {
  for (const [f, c] of Object.entries(files)) {
    mkdirSync(join(dir, f, ".."), { recursive: true });
    writeFileSync(join(dir, f), c);
  }
}

let store: Store;
let desk: Desk;
let planning: Planning;
let codebase: string;
let toAll: Record<string, unknown>[];
let toOwner: Record<string, unknown>[];
let lead: { text: string; priority: Priority }[];

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

const VILLAGERS = "features/0003-villagers/README.md";
const BRAIN = "mod/features/0007-brain/README.md";
const LIFE = "mod/features/0008-life/README.md";

function feature(key: string, extra: Partial<Parameters<Planning["setFeature"]>[0]> = {}) {
  planning.setFeature({ key, level: "project", name: key, status: "Discussing", description: "", milestones: [], docs: [], ...extra });
}

function seed() {
  feature("product/0003", { level: "product", name: "Villager AI", group: "Villager AI", docs: [VILLAGERS], milestones: [{ text: "discussed", done: true }, { text: "built", done: false }] });
  feature("mod/0007", { parent: "product/0003", name: "Brain", status: "Done", docs: [BRAIN] });
  feature("mod/0008", { parent: "product/0003", name: "Offline life", docs: [LIFE] });
  feature("plan/languages", { level: "plan", name: "Languages", status: "Not scheduled" });
}

beforeEach(() => {
  store = new Store(":memory:");
  codebase = mkdtempSync(join(tmpdir(), "huddle-0006-"));
  write(codebase, { [VILLAGERS]: "# Villagers\n", [BRAIN]: "# Brain\n", [LIFE]: "# Life\n" });
  desk = new Desk({ store, codebase });
  desk.attach(() => {}, () => true);
  toAll = [];
  toOwner = [];
  lead = [];
  planning = new Planning({ store, codebase, broadcast: (m) => toAll.push(m), sendToOwner: (m) => toOwner.push(m), queue: () => desk.queue(), pushDelayMs: 5 });
  planning.on("lead", (text, priority) => lead.push({ text, priority }));
});

afterEach(() => {
  planning.stop();
  store.close();
});

describe("the overview (decisions 1, 2, 13)", () => {
  it("is built by the lead when empty, then holds features with question counts; a product feature adds its project features'", async () => {
    planning.startCheck();
    expect(lead[0]).toMatchObject({ priority: "low", text: expect.stringContaining("is empty: build it") });
    expect(planning.overview().building).toBe(true);
    seed();
    planning.setPlanOrder(["mod/0008", "plan/languages"], ["features/README.md"]);
    const q1 = desk.ask({ topic: LIFE, text: "Sleep?", options: ["Yes", "No"], createdBy: "lead" });
    desk.ask({ topic: LIFE, text: "Eat?", options: ["Yes", "No"], createdBy: "lead" });
    desk.ask({ topic: VILLAGERS, text: "Names?", options: ["Yes", "No"], createdBy: "lead" });
    desk.drop(q1, "moot");
    const o = planning.overview();
    expect(o.building).toBe(false);
    expect(o.order).toEqual(["mod/0008", "plan/languages"]);
    const byKey = Object.fromEntries(o.features.map((f) => [f.key, f]));
    expect(byKey["mod/0008"]!.questions).toEqual({ unanswered: 1, total: 1 });
    expect(byKey["product/0003"]!.questions).toEqual({ unanswered: 2, total: 2 });
    expect(byKey["product/0003"]!.milestones).toEqual([{ text: "discussed", done: true }, { text: "built", done: false }]);
    expect(byKey["plan/languages"]!.level).toBe("plan");
    await tick();
    expect(toAll.at(-1)).toMatchObject({ type: "overview.changed", order: true });
    expect((toAll as { keys: string[] }[]).flatMap((m) => m.keys)).toEqual(expect.arrayContaining(["product/0003", "mod/0008"]));
  });

  it("removes a feature", () => {
    seed();
    planning.removeFeature("plan/languages");
    expect(planning.overview().features.map((f) => f.key)).not.toContain("plan/languages");
    expect(() => planning.removeFeature("nope")).toThrow(/no feature/);
  });
});

describe("topics (decisions 4, 7, 14)", () => {
  it("has Feature order and Future; the owner's message reaches the lead first, with the recent history", () => {
    seed();
    const r = planning.handle({ id: 1, name: "Puya", role: "owner" } as never, { type: "planning.topics", id: "x" } as never) as { topics: { subject: string; id: number }[] };
    expect(r.topics.map((t) => t.subject).sort()).toEqual(["Feature order", "Future of the project"]);
    const future = r.topics.find((t) => t.subject === "Future of the project")!.id;
    planning.ownerWrites(future, "Should we release in spring?");
    planning.leadReply(future, "Spring works if 0008 lands first.");
    planning.ownerWrites(future, "And languages?");
    const ev = lead.at(-1)!;
    expect(ev.priority).toBe("high");
    expect(ev.text).toContain('Topic ' + future + ' "Future of the project"');
    expect(ev.text).toContain("owner: Should we release in spring?");
    expect(ev.text).toContain("lead: Spring works if 0008 lands first.");
    expect(toOwner.filter((m) => m.type === "planning.message")).toHaveLength(3);
    const full = planning.topicFull(future);
    expect(full.messages.map((m) => m.from)).toEqual(["owner", "lead", "owner"]);
    expect(full.topic.lastFrom).toBe("owner");
  });

  it("opens a feature's topic once, and the lead can add a topic with why", () => {
    seed();
    const a = planning.open({ feature: "mod/0008" }, "owner");
    expect(planning.open({ feature: "mod/0008" }, "owner")).toBe(a);
    expect(planning.topicFull(a).topic.subject).toBe("mod/0008 Offline life");
    const b = planning.leadOpen("Does 0008 need 0006?", undefined, "Adrian's answer on Q12 suggests it", "Adrian says villagers hide in safe districts at night.");
    const t = planning.topicFull(b);
    expect(t.topic).toMatchObject({ startedBy: "lead", why: "Adrian's answer on Q12 suggests it", lastFrom: "lead" });
    expect(toOwner.at(-1)).toMatchObject({ type: "planning.message", topic: { id: b } });
  });

  it("tells the owner when the lead works", () => {
    planning.leadWorking(true);
    planning.leadWorking(true);
    planning.leadWorking(false);
    expect(toOwner.filter((m) => m.type === "planning.lead").map((m) => m.working)).toEqual([true, false]);
  });
});

describe("proposals (decisions 3, 5, 6)", () => {
  it("apply goes to the lead, which marks it applied with its commits; the diff is attached", async () => {
    g(codebase, "init", "-q", "-b", "master");
    g(codebase, "config", "user.email", "t@e");
    g(codebase, "config", "user.name", "t");
    write(codebase, { "features/README.md": "1. 0006\n2. 0008\n" });
    g(codebase, "add", "-A");
    g(codebase, "commit", "-qm", "plan");
    seed();
    planning.setPlanOrder(["mod/0008"], ["features/README.md"]);
    await planning.recordHistory(); // the history starts here
    const topic = planning.open({ subject: "Order" }, "owner");
    const id = planning.propose(topic, "0008 first", "Villagers need it sooner", [{ what: "Plan order", before: "0006, 0008", after: "0008, 0006" }]);
    expect(toOwner.at(-1)).toMatchObject({ type: "proposal.changed", proposal: { id, state: "open" } });
    planning.apply(id);
    expect(lead.at(-1)!.priority).toBe("high");
    expect(lead.at(-1)!.text).toContain("APPLIED proposal");
    expect(lead.at(-1)!.text).toContain("Plan order: 0006, 0008 → 0008, 0006");
    expect(() => planning.apply(id)).toThrow(/applying/);
    write(codebase, { "features/README.md": "1. 0008\n2. 0006\n" });
    g(codebase, "commit", "-qam", "Plan: 0008 before 0006");
    const hash = g(codebase, "rev-parse", "HEAD");
    await planning.applied(id, [`.@${hash}`]);
    const p = planning.topicFull(topic).proposals[0]!;
    expect(p).toMatchObject({ state: "applied", commits: [`.@${hash}`] });
    expect(p.diff).toContain("+1. 0008");
    const h = planning.history(10);
    expect(h).toHaveLength(1);
    expect(h[0]).toMatchObject({ commit: `.@${hash}`, why: "0008 first", proposalId: id, files: ["features/README.md"] });
    expect(h[0]!.diff).toContain("-1. 0006");
  });

  it("reject with a reason goes to the lead first; without one, last; a superseded proposal says why", () => {
    const topic = planning.open({ subject: "Order" }, "owner");
    const a = planning.propose(topic, "A", "why", [{ what: "x", before: "1", after: "2" }]);
    const b = planning.propose(topic, "B", "why", [{ what: "x", before: "1", after: "3" }]);
    const c = planning.propose(topic, "C", "why", [{ what: "x", before: "1", after: "4" }]);
    planning.reject(a, "Too early");
    expect(lead.at(-1)).toMatchObject({ priority: "high", text: expect.stringContaining('"Too early"') });
    planning.reject(b);
    expect(lead.at(-1)!.priority).toBe("low");
    planning.apply(c);
    planning.superseded(c, "0006 was merged meanwhile");
    expect(planning.topicFull(topic).proposals.map((p) => [p.state, p.reason])).toEqual([
      ["rejected", "Too early"],
      ["rejected", null],
      ["superseded", "0006 was merged meanwhile"],
    ]);
    expect(() => planning.propose(topic, "D", "why", [])).toThrow(/at least one change/);
  });
});

describe("reorder (decision 7)", () => {
  it("shows the new order at once, writes it in the order topic and asks the lead to put it in the docs", () => {
    seed();
    planning.setPlanOrder(["mod/0007", "mod/0008"]);
    planning.reorder(["mod/0008", "mod/0007"], "Puya");
    expect(planning.overview().order).toEqual(["mod/0008", "mod/0007"]);
    expect(lead.at(-1)!.priority).toBe("high");
    expect(lead.at(-1)!.text).toContain("Before:\n1. mod/0007 Brain\n2. mod/0008 Offline life");
    const order = planning.topicList().find((t) => t.subject === "Feature order")!;
    expect(planning.topicFull(order.id).messages[0]!.text).toContain("Puya reordered the plan:\n1. mod/0008 Offline life");
    expect(() => planning.reorder(["mod/0008", "nope"], "Puya")).toThrow(/unknown features: nope/);
    expect(() => planning.reorder(["mod/0008", "mod/0008"], "Puya")).toThrow(/twice/);
  });
});

describe("the plan history (decisions 8, 9)", () => {
  it("starts when the plan files are named, then lists every commit touching them, also in a submodule", async () => {
    const sub = join(codebase, "..", `${codebase.split(/[\\/]/).pop()}-mod`);
    for (const dir of [codebase, sub]) {
      mkdirSync(dir, { recursive: true });
      g(dir, "init", "-q", "-b", "master");
      g(dir, "config", "user.email", "t@e");
      g(dir, "config", "user.name", "t");
    }
    write(sub, { "features/README.md": "mod index\n" });
    g(sub, "add", "-A");
    g(sub, "commit", "-qm", "mod index");
    write(codebase, { "features/README.md": "plan\n", "other.md": "x\n" });
    g(codebase, "add", "-A");
    g(codebase, "commit", "-qm", "root");
    g(codebase, "-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "game");
    g(codebase, "commit", "-qm", "add mod");
    planning.setPlanOrder([], ["features/README.md", "game/features/README.md"]);
    await planning.recordHistory();
    expect(planning.history(10)).toEqual([]);
    write(codebase, { "other.md": "y\n" });
    g(codebase, "commit", "-qam", "not the plan");
    write(codebase, { "features/README.md": "plan 2\n" });
    g(codebase, "commit", "-qam", "Plan: languages added");
    write(join(codebase, "game"), { "features/README.md": "mod index 2\n" });
    g(join(codebase, "game"), "-c", "user.email=t@e", "-c", "user.name=t", "commit", "-qam", "mod: 0009 added");
    await planning.recordHistory();
    await planning.recordHistory(); // nothing twice
    const h = planning.history(10);
    expect(h.map((x) => x.why).sort()).toEqual(["Plan: languages added", "mod: 0009 added"]);
    expect(h.find((x) => x.why === "mod: 0009 added")).toMatchObject({ files: ["game/features/README.md"], commit: expect.stringMatching(/^game@[0-9a-f]{40}$/) });
  });
});

describe("after a pull (decision 10)", () => {
  it("asks the lead to refresh only the features touched, the plan, and new feature folders", () => {
    seed();
    planning.setPlanOrder(["mod/0008"], ["features/README.md"]);
    planning.afterPull(["mod/features/0008-life/design.md", "features/README.md", "mod/features/0009-new/README.md", "src/Main.java"]);
    const ev = lead.at(-1)!;
    expect(ev.priority).toBe("low");
    expect(ev.text).toContain("refresh mod/0008 (Offline life)");
    expect(ev.text).not.toContain("mod/0007");
    expect(ev.text).toContain("the plan files changed");
    expect(ev.text).toContain("new feature docs: mod/features/0009-new/");
    const before = lead.length;
    planning.afterPull(["src/Main.java"]);
    expect(lead.length).toBe(before);
  });
});

describe("the owner's questions by feature (product 0003 decision 10)", () => {
  it("groups open and answered questions by feature, in plan order, General last", () => {
    seed();
    planning.setPlanOrder(["mod/0008", "mod/0007"]);
    const adrian = store.redeemInvite(store.createInvite({ name: "Adrian", role: "developer" }, new Date()).code, new Date());
    if (!("developer" in adrian)) throw new Error("no developer");
    desk.ask({ topic: LIFE, text: "Sleep?", options: ["Yes", "No"], createdBy: "lead" });
    const b = desk.requestBatch(adrian.developer.id)!;
    const sleep = b.questions.find((q) => q.text === "Sleep?")!;
    desk.submit(adrian.developer.id, b.batchId, [{ questionId: sleep.id, kind: "answer", choices: [0] }], true);
    desk.ask({ topic: "general", text: "Tabs?", options: ["Yes", "No"], createdBy: "lead" });
    desk.ask({ topic: BRAIN, text: "Brain?", options: ["Yes", "No"], createdBy: "lead" });
    const groups = planning.questionsByFeature();
    expect(groups.map((x) => x.key)).toEqual(["mod/0008", "mod/0007", null]);
    expect(groups[0]).toMatchObject({ name: "mod/0008 Offline life", unanswered: [], answered: [{ text: "Sleep?", by: "Adrian", answer: expect.stringContaining("Yes") }] });
    expect(groups[1]!.unanswered.map((q) => q.text)).toEqual(["Brain?"]);
    expect(groups[2]).toMatchObject({ name: "General", unanswered: [{ text: "Tabs?" }] });
  });
});

describe("the protocol (decision 11)", () => {
  let host: Host;
  let url: string;
  const clients: TestClient[] = [];

  async function joinAs(name: string, role: "owner" | "developer") {
    const { code } = store.createInvite({ name, role }, new Date());
    const c = await TestClient.connect(url);
    clients.push(c);
    c.join(code);
    await c.next("welcome");
    return c;
  }

  beforeEach(async () => {
    host = new Host({ store, listen: [{ host: "127.0.0.1", port: 0 }], codebase, localDevelopers: false });
    planning = new Planning({ store, codebase, broadcast: (m) => host.broadcast(m), sendToOwner: (m) => host.sendToOwner(m), queue: () => desk.queue(), pushDelayMs: 5 });
    host.use(planning);
    url = `ws://127.0.0.1:${(await host.start())[0]!.port}/ws`;
  });

  afterEach(async () => {
    for (const c of clients.splice(0)) c.close();
    await host.stop();
  });

  it("everyone gets the overview and its changes; planning is the owner's", async () => {
    const dev = await joinAs("Adrian", "developer");
    const owner = await joinAs("Puya", "owner");
    seed();
    expect((await dev.request({ type: "overview.get" }, "overview")).features).toHaveLength(4);
    planning.setFeature({ key: "mod/0008", level: "project", parent: "product/0003", name: "Offline life", status: "Agreed", description: "d", milestones: [], docs: [LIFE] });
    expect(await dev.next("overview.changed", (m) => m.keys.includes("mod/0008"))).toMatchObject({ order: false });
    expect(await dev.request({ type: "planning.topics" }, "error")).toMatchObject({ code: "not_allowed" });
    expect(await dev.request({ type: "plan.reorder", keys: ["mod/0008"] }, "error")).toMatchObject({ code: "not_allowed" });
    const topics = await owner.request({ type: "planning.topics" }, "topics");
    const future = topics.topics.find((t) => t.subject === "Future of the project")!;
    await owner.request({ type: "planning.send", topicId: future.id, text: "Spring?" }, "ok");
    expect(await owner.next("planning.message")).toMatchObject({ message: { from: "owner", text: "Spring?" } });
    const opened = await owner.request({ type: "planning.open", feature: "mod/0008" }, "topic");
    expect(opened.topic.subject).toBe("mod/0008 Offline life");
    expect(await owner.request({ type: "proposal.apply", proposalId: 99 }, "error")).toMatchObject({ code: "conflict", message: "no proposal 99" });
    expect(await owner.request({ type: "plan.history" }, "history")).toMatchObject({ items: [] });
    expect(await owner.request({ type: "questions.byFeature" }, "feature.questions")).toMatchObject({ groups: [] });
  });
});

describe("the coordinator (decisions 4, 7, 13)", () => {
  class Runner implements AgentRunner {
    turns: Turn[] = [];
    scripts: ((turn: Turn, call: (name: string, args?: Record<string, unknown>) => Promise<string>) => Promise<void>)[] = [];
    async run(turn: Turn): Promise<TurnResult> {
      this.turns.push(turn);
      const call = async (name: string, args: Record<string, unknown> = {}) => {
        const t = turn.tools.find((x: ToolDef) => x.name === name);
        if (!t) throw new Error(`no tool ${name}`);
        return t.handler(args);
      };
      await this.scripts.shift()?.(turn, call);
      return { sessionId: "s", costUsd: 0, inputTokens: 1, outputTokens: 1, contextTokens: 10, text: "" };
    }
  }
  const fakeHost = { setState() {}, sendToOwner() {} };

  it("builds the empty overview through set_feature, answers topics with reply_topic, and puts the owner's planning first", async () => {
    const runner = new Runner();
    const coord = new Coordinator({ store, desk, host: fakeHost as unknown as Host, runner, codebase, debounceMs: 30, planning, upstreamCheckMs: 0 });
    runner.scripts.push(async (turn, call) => {
      expect(turn.prompt).toContain("is empty: build it");
      await call("set_feature", { key: "mod/0008", level: "project", name: "Offline life", status: "Discussing", description: "Villagers live on.", milestones: [{ text: "discussed", done: false }], docs: [LIFE] });
      await call("set_plan_order", { keys: ["mod/0008"], files: ["features/README.md"] });
    });
    coord.start();
    await coord.idle();
    expect(planning.overview().features.map((f) => f.key)).toEqual(["mod/0008"]);
    expect(toOwner.filter((m) => m.type === "planning.lead").map((m) => m.working)).toEqual([true, false]);

    // A normal event and the owner's message arrive together: the owner's comes first in the prompt.
    const topic = planning.open({ subject: "Spring" }, "owner");
    runner.scripts.push(async (turn, call) => {
      expect(turn.prompt.indexOf("Planning: the owner writes")).toBeLessThan(turn.prompt.indexOf("something else"));
      await call("reply_topic", { topicId: topic, text: "Yes, spring." });
      await call("propose", { topicId: topic, title: "Release in spring", why: "0008 is nearly done", changes: [{ what: "Plan", before: "no date", after: "spring" }] });
    });
    coord.event("something else");
    planning.ownerWrites(topic, "Release in spring?");
    await coord.idle();
    const t = planning.topicFull(topic);
    expect(t.messages.map((m) => m.text)).toEqual(["Release in spring?", "Yes, spring."]);
    expect(t.proposals[0]).toMatchObject({ title: "Release in spring", state: "open" });

    // Low-priority events wait for a turn of their own.
    runner.scripts.push(async (turn) => expect(turn.prompt).toContain("normal one"));
    runner.scripts.push(async (turn) => expect(turn.prompt).toContain("refresh later"));
    coord.event("refresh later", "low");
    coord.event("normal one");
    await coord.idle();
    expect(runner.turns.at(-2)!.prompt).not.toContain("refresh later");
    await coord.stop();
  });
});
