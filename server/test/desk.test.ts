// Desk tests (host 0002 "Testing"): routing, batching, held questions, skip/pass, hand-on,
// paused timer, concurrency, collisions, owner view.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HostMessage } from "@huddle/protocol";
import { beforeEach, describe, expect, it } from "vitest";
import { Desk, DeskError } from "../src/desk.js";
import { MIGRATIONS, Store, type Developer } from "../src/store.js";

let store: Store;
let desk: Desk;
let codebase: string;
let clock: Date;
let sent: { to: string; message: Record<string, unknown> }[];
const online = new Set<number>();
const dev: Record<string, Developer> = {};

const MIN = 60_000;
const advance = (ms: number) => (clock = new Date(clock.getTime() + ms));

function addDeveloper(name: string, role: "owner" | "developer" = "developer"): Developer {
  const { code } = store.createInvite({ name, role }, clock);
  const r = store.redeemInvite(code, clock);
  if (!r.ok) throw new Error(r.message);
  online.add(r.developer.id);
  return (dev[name] = r.developer);
}

function feature(path: string, status: string) {
  mkdirSync(join(codebase, path, ".."), { recursive: true });
  writeFileSync(join(codebase, path), `# A feature\n\n**Status:** ${status} · **Project:** x\n`);
}

const ask = (text: string, extra: Partial<Parameters<Desk["ask"]>[0]> = {}) =>
  desk.ask({ topic: "general", text, options: ["Yes (Recommended)", "No"], ...extra });

function batchOf(name: string) {
  const b = desk.requestBatch(dev[name]!.id);
  return b ? { id: b.batchId, q: b.questions.map((q) => q.id), questions: b.questions } : null;
}

const answerAll = (name: string, b: { id: number; q: number[] }, choice = 0) =>
  desk.submit(dev[name]!.id, b.id, b.q.map((questionId) => ({ kind: "answer" as const, questionId, choices: [choice] })));

const sentTo = (name: string, type: HostMessage["type"]) => sent.filter((s) => s.to === name && s.message.type === type);

beforeEach(() => {
  store = new Store(":memory:");
  codebase = mkdtempSync(join(tmpdir(), "huddle-codebase-"));
  clock = new Date("2026-12-29T10:00:00Z");
  sent = [];
  online.clear();
  desk = new Desk({ store, codebase, handOnMs: 60 * MIN, now: () => clock });
  desk.attach(
    (id, message) => sent.push({ to: store.developerById(id)!.name, message: message as Record<string, unknown> }),
    (id) => online.has(id),
  );
  addDeveloper("Alice", "owner");
  addDeveloper("Bob");
});

describe("asking", () => {
  it("migrates from empty and checks the question", () => {
    expect(() => desk.ask({ topic: "general", text: "", options: ["a", "b"] })).toThrow(DeskError);
    expect(() => desk.ask({ topic: "general", text: "Q", options: ["only one"] })).toThrow("2 to 6 options");
    expect(() => desk.ask({ topic: "features/none.md", text: "Q", options: ["a", "b"] })).toThrow("isn't a file");
    expect(() => desk.ask({ topic: "../outside.md", text: "Q", options: ["a", "b"] })).toThrow("inside the codebase");
    expect(() => ask("Q", { dependsOn: [99] })).toThrow("no question 99");
    const id = ask("Ready?");
    expect(desk.questionInfo(id)).toMatchObject({ state: "open", topic: "general" });
  });
});

describe("routing", () => {
  it("batches a group of related questions from one topic, up to 4; ungrouped questions go alone", () => {
    const g = [1, 2, 3, 4, 5].map((i) => ask(`G${i}`, { group: "g" }));
    const lone = ask("Lone");
    const b1 = batchOf("Bob")!;
    expect(b1.q).toEqual(g.slice(0, 4));
    const b2 = batchOf("Alice")!;
    expect(b2.q).toEqual([g[4]]);
    answerAll("Alice", b2);
    expect(batchOf("Alice")!.q).toEqual([lone]);
  });

  it("asking again returns the same open batch, and nothing when the queue is empty", () => {
    const q = ask("Q");
    expect(batchOf("Bob")!.q).toEqual([q]);
    expect(batchOf("Bob")!.q).toEqual([q]);
    expect(batchOf("Alice")).toBeNull();
  });

  it("prefers topics the person works on (claimer or earlier answer), then the oldest", () => {
    feature("features/a.md", "In progress (Bob)");
    feature("features/b.md", "Agreed");
    const old = ask("Old general");
    advance(MIN);
    const mine = ask("On Bob's feature", { topic: "features/a.md" });
    expect(batchOf("Bob")!.q).toEqual([mine]);
    expect(batchOf("Alice")!.q).toEqual([old]);

    answerAll("Alice", batchOf("Alice")!);

    // Answering in a topic makes Alice a member of it: its next question beats an older general one.
    const g = ask("General, older");
    advance(MIN);
    const b1 = ask("B1", { topic: "features/b.md" });
    expect(batchOf("Alice")!.q).toEqual([g]); // not a member of b yet: oldest first
    answerAll("Alice", batchOf("Alice")!);
    const g2 = ask("General, older again");
    advance(MIN);
    expect(batchOf("Alice")!.q).toEqual([b1]);
    answerAll("Alice", batchOf("Alice")!);
    advance(MIN);
    const b2 = ask("B2", { topic: "features/b.md" });
    expect(batchOf("Alice")!.q).toEqual([b2]); // member now: b first, though g2 is older
    expect(g2).toBeGreaterThan(0);
  });

  it("two people asking at once never get the same question", () => {
    ask("Only one");
    const a = desk.requestBatch(dev.Bob!.id);
    const p = desk.requestBatch(dev.Alice!.id);
    expect([a, p].filter(Boolean)).toHaveLength(1);
  });

  it("tells everyone online how many questions wait for them", () => {
    sent = [];
    ask("Q1", { group: "x" });
    ask("Q2", { group: "x" });
    const w = sentTo("Bob", "waiting").at(-1)!.message;
    expect(w).toMatchObject({ count: 2, topics: 1 });
    expect(desk.waitingFor(dev.Alice!.id)).toEqual({ count: 2, topics: 1 });
  });
});

describe("held questions (decision 8)", () => {
  it("holds a dependent question until its link is answered, then the lead releases it to whoever answered", () => {
    const first = ask("Which engine?");
    const follow = ask("Which engine version?", { dependsOn: [first] });
    expect(desk.questionInfo(follow).state).toBe("held");
    const reviewed: number[] = [];
    desk.on("review", (q) => reviewed.push(q));

    const b = batchOf("Alice")!;
    expect(b.q).toEqual([first]);
    expect(batchOf("Bob")).toBeNull(); // held: delivered to nobody
    answerAll("Alice", b);
    expect(reviewed).toEqual([follow]);
    expect(desk.questionInfo(follow).state).toBe("review");
    expect(() => desk.release(first)).toThrow(DeskError);

    desk.release(follow, { text: "Which version of the engine you picked?" });
    expect(batchOf("Bob")).toBeNull(); // kept for Alice, who gave the answer
    const pb = batchOf("Alice")!;
    expect(pb.questions[0]).toMatchObject({ id: follow, text: "Which version of the engine you picked?" });
    expect(pb.questions[0]!.context!.related[0]).toMatchObject({ questionId: first, by: "Alice", answer: "Yes (Recommended)" });
  });

  it("a question whose links are already answered goes straight to whoever answered them", () => {
    const first = ask("First");
    answerAll("Bob", batchOf("Bob")!);
    const follow = ask("Follow-up", { dependsOn: [first] });
    expect(batchOf("Alice")).toBeNull();
    expect(batchOf("Bob")!.q).toEqual([follow]);
  });

  it("the lead can drop a question that became moot", () => {
    const first = ask("First");
    const follow = ask("Follow-up", { dependsOn: [first] });
    desk.drop(follow, "moot after the first answer");
    expect(desk.questionInfo(follow).state).toBe("dropped");
    expect(desk.queue().map((q) => q.id)).toEqual([first]);
  });
});

describe("answering (decisions 9, 11, 13)", () => {
  it("needs every question handled, valid choices, and refuses a second submit", () => {
    const [a, b] = [ask("A", { group: "g" }), ask("B", { group: "g", multiSelect: true })];
    const batch = batchOf("Bob")!;
    const id = dev.Bob!.id;
    expect(() => desk.submit(id, batch.id, [{ kind: "answer", questionId: a, choices: [0] }])).toThrow(`questions ${b} need`);
    expect(() => desk.submit(id, batch.id, [{ kind: "answer", questionId: a, choices: [5] }, { kind: "pass", questionId: b }])).toThrow("no such option");
    expect(() => desk.submit(id, batch.id, [{ kind: "answer", questionId: a, choices: [0, 1] }, { kind: "pass", questionId: b }])).toThrow("takes one option");
    expect(() => desk.submit(id, batch.id, [{ kind: "answer", questionId: a, choices: [] }, { kind: "pass", questionId: b }])).toThrow("needs an option or Other");
    expect(() => desk.submit(dev.Alice!.id, batch.id, [])).toThrow("isn't yours");
    desk.submit(id, batch.id, [
      { kind: "answer", questionId: a, choices: [], other: "Neither:\nsomething else" },
      { kind: "answer", questionId: b, choices: [0, 1] },
    ]);
    expect(desk.answers().map((x) => x.answer)).toEqual(["Yes (Recommended); No", "Other: Neither:\nsomething else"]);
    expect(() => desk.submit(id, batch.id, [{ kind: "answer", questionId: a, choices: [0] }])).toThrow("isn't yours");
  });

  it("a skipped question comes back to the same person, after their other questions", () => {
    const s = ask("Skip me");
    const other = ask("Another");
    const b = batchOf("Bob")!;
    expect(b.q).toEqual([s]);
    desk.submit(dev.Bob!.id, b.id, [{ kind: "skip", questionId: s, reason: "need to check the code" }]);
    expect(batchOf("Alice")!.q).toEqual([other]); // the skipped one is kept for Bob
    const back = batchOf("Bob")!;
    expect(back.q).toEqual([s]);
    expect(back.questions[0]!.context!.note).toContain("need to check the code");
  });

  it("a passed question goes to someone else, with context, and never back to the passer", () => {
    const q = ask("Pass me");
    const b = batchOf("Bob")!;
    desk.submit(dev.Bob!.id, b.id, [{ kind: "pass", questionId: q, reason: "Alice knows the build" }]);
    expect(batchOf("Bob")).toBeNull();
    const pb = batchOf("Alice")!;
    expect(pb.questions[0]!.context!.note).toBe("Bob passed this on: Alice knows the build");
  });
});

describe("hand-on (decision 16) and the paused timer (decision 10)", () => {
  it("offers an unanswered batch to everyone after the timer, with context, and tells the holder", () => {
    const q = ask("Slow one");
    const b = batchOf("Bob")!;
    advance(59 * MIN);
    desk.sweep();
    expect(batchOf("Bob")!.id).toBe(b.id); // not yet
    advance(2 * MIN);
    desk.sweep();
    expect(sentTo("Bob", "batch.withdrawn")[0]!.message).toMatchObject({ batchId: b.id, questionIds: [q] });
    const pb = batchOf("Alice")!;
    expect(pb.questions[0]!.context!.note).toBe("Bob had this question and didn't answer within 60 min");
    expect(() => desk.submit(dev.Bob!.id, b.id, [{ kind: "answer", questionId: q, choices: [0] }])).toThrow("isn't yours");
  });

  it("gives a timed-out question back to the same person if nobody else took it (decision 19)", () => {
    const q = ask("Away for lunch");
    const first = batchOf("Bob")!;
    online.delete(dev.Bob!.id);
    advance(61 * MIN);
    desk.sweep();
    online.add(dev.Bob!.id);
    expect(desk.waitingFor(dev.Bob!.id).count).toBe(1);
    const again = batchOf("Bob")!;
    expect(again.id).not.toBe(first.id);
    expect(again.questions.map((x) => x.id)).toEqual([q]);
    // "Ask someone else" still rules them out.
    desk.submit(dev.Bob!.id, again.id, [{ kind: "pass", questionId: q }]);
    expect(desk.waitingFor(dev.Bob!.id).count).toBe(0);
    expect(desk.waitingFor(dev.Alice!.id).count).toBe(1);
  });

  it("lifts only the timer's exclusions from an older store", () => {
    const [timer, passed, byOwner] = [ask("Timer"), ask("Passed"), ask("Owner")];
    const bob = dev.Bob!.id;
    const log = store.db.prepare("INSERT INTO activity (at, kind, developer_id, question_id, text) VALUES ('2027-01-01', ?, ?, ?, ?)");
    for (const q of [timer, passed, byOwner]) {
      store.db.prepare("INSERT INTO question_excludes (question_id, developer_id) VALUES (?, ?)").run(q!, bob);
      log.run("handed on", bob, q!, "no answer within 60 min");
    }
    log.run("passed", bob, passed!, "");
    log.run("handed on", bob, byOwner!, "Handed on by the owner from Bob");
    store.db.exec(MIGRATIONS.find((m) => m.startsWith("DELETE FROM question_excludes"))!);
    expect(store.db.prepare("SELECT question_id AS q FROM question_excludes ORDER BY q").all().map((r) => Number(r.q))).toEqual([passed, byOwner]);
  });

  it("pauses the timer while a clarification waits for the lead, and delivers the reply in the batch", () => {
    const q = ask("Unclear");
    const b = batchOf("Bob")!;
    advance(30 * MIN);
    const cid = desk.clarify(dev.Bob!.id, b.id, q, "Which module do you mean?");
    advance(120 * MIN); // the lead is slow
    desk.sweep();
    expect(sentTo("Bob", "batch.withdrawn")).toHaveLength(0);
    desk.replyClarification(cid, "The networking module.", { text: "Unclear (networking module)" });
    const update = sentTo("Bob", "batch.updated")[0]!.message as Extract<HostMessage, { type: "batch.updated" }>;
    expect(update.question).toMatchObject({ text: "Unclear (networking module)", clarifications: [{ text: "Which module do you mean?", reply: "The networking module." }] });
    advance(29 * MIN);
    desk.sweep();
    expect(sentTo("Bob", "batch.withdrawn")).toHaveLength(0);
    advance(2 * MIN);
    desk.sweep();
    expect(sentTo("Bob", "batch.withdrawn")).toHaveLength(1);
  });

  it("a question kept for someone who stays away that long goes back to routing", () => {
    const s = ask("Kept");
    const b = batchOf("Bob")!;
    desk.submit(dev.Bob!.id, b.id, [{ kind: "skip", questionId: s, reason: "later" }]);
    online.delete(dev.Bob!.id);
    advance(61 * MIN);
    desk.sweep();
    const pb = batchOf("Alice")!;
    expect(pb.questions[0]!.context!.note).toBe("Was kept for Bob, who has been away");
  });
});

describe("clarification replies after the batch is gone (found in the live try)", () => {
  it("arrive as a notice when the batch was submitted, or on connect when offline", () => {
    const q = ask("Unclear");
    const b = batchOf("Bob")!;
    const c1 = desk.clarify(dev.Bob!.id, b.id, q, "Will this count?");
    answerAll("Bob", b); // submitted before the lead replied
    desk.replyClarification(c1, "Yes.");
    expect(sentTo("Bob", "batch.updated")).toHaveLength(0);
    expect(sentTo("Bob", "clarification.reply")[0]!.message).toMatchObject({ questionId: q, text: "Will this count?", reply: "Yes." });

    const q2 = ask("Another");
    const b2 = batchOf("Bob")!;
    const c2 = desk.clarify(dev.Bob!.id, b2.id, q2, "And this?");
    online.delete(dev.Bob!.id);
    desk.replyClarification(c2, "Later.");
    expect(sentTo("Bob", "batch.updated")).toHaveLength(0);
    online.add(dev.Bob!.id);
    desk.connected(dev.Bob!);
    // Still in the open batch: shown there, once.
    expect(sentTo("Bob", "batch.updated")).toHaveLength(1);
    desk.connected(dev.Bob!);
    expect(sentTo("Bob", "batch.updated")).toHaveLength(1);
  });
});

describe("messages to the lead (decision 14)", () => {
  it("stores the message and delivers the reply now or on connect", () => {
    const got: string[] = [];
    desk.on("message", (m) => got.push(`${m.developer}: ${m.text}`));
    const mid = desk.messageLead(dev.Bob!.id, "Shouldn't we discuss saving first?");
    expect(got).toEqual(["Bob: Shouldn't we discuss saving first?"]);
    online.delete(dev.Bob!.id);
    desk.replyMessage(mid, "Good point, adding it as a topic.");
    expect(sentTo("Bob", "lead.reply")).toHaveLength(0);
    online.add(dev.Bob!.id);
    desk.connected(dev.Bob!);
    expect(sentTo("Bob", "lead.reply")[0]!.message).toMatchObject({ reply: "Good point, adding it as a topic." });
    desk.connected(dev.Bob!);
    expect(sentTo("Bob", "lead.reply")).toHaveLength(1); // only once
  });
});

describe("collisions (product decision 9)", () => {
  function twoAnswers() {
    const qa = ask("Storage?");
    const qb = ask("Storage format?");
    answerAll("Bob", batchOf("Bob")!, 0);
    answerAll("Alice", batchOf("Alice")!, 1);
    const [b, a] = desk.answers();
    return { a: a!.answerId, b: b!.answerId, qa, qb };
  }

  it("both pick the same answer: agreed", () => {
    const { a, b } = twoAnswers();
    const settled: string[] = [];
    desk.on("collisionSettled", (c) => settled.push(`${c.how}: ${c.outcome}`));
    const cid = desk.markCollision(a, b, "one says JSON, the other SQLite");
    const toBob = sentTo("Bob", "collision")[0]!.message as Extract<HostMessage, { type: "collision" }>;
    expect(toBob).toMatchObject({ role: "side", a: { by: "Bob" }, b: { by: "Alice" } });
    expect(sentTo("Alice", "collision")[0]!.message).toMatchObject({ a: { by: "Alice" }, b: { by: "Bob" } });
    desk.collisionChoice(dev.Bob!.id, cid, "theirs");
    expect(settled).toEqual([]);
    desk.collisionChoice(dev.Alice!.id, cid, "mine");
    expect(settled).toEqual(["agreed: No"]);
    expect(sentTo("Bob", "collision.settled")).toHaveLength(1);
    expect(() => desk.collisionChoice(dev.Alice!.id, cid, "mine")).toThrow("no longer asking");
  });

  it("they disagree: the owner decides", () => {
    addDeveloper("Eve");
    const qa = ask("X?");
    const qb = ask("Y?");
    answerAll("Bob", batchOf("Bob")!, 0);
    answerAll("Eve", batchOf("Eve")!, 1);
    const [eve, bob] = desk.answers();
    expect([qa, qb].length).toBe(2);
    const cid = desk.markCollision(bob!.answerId, eve!.answerId, "contradiction");
    expect(() => desk.collisionChoice(dev.Alice!.id, cid, "mine")).toThrow("isn't between you");
    desk.collisionChoice(dev.Bob!.id, cid, "mine");
    desk.collisionChoice(dev.Eve!.id, cid, "mine");
    expect(sentTo("Alice", "collision")[0]!.message).toMatchObject({ role: "owner" });
    desk.collisionDecide(cid, { text: "Both, behind a setting" });
    expect(sentTo("Eve", "collision.settled")[0]!.message).toMatchObject({ outcome: "Both, behind a setting", how: "owner" });
  });

  it("refuses a collision between one person's own answers", () => {
    const q1 = ask("Q1", { group: "g" });
    const q2 = ask("Q2", { group: "g" });
    answerAll("Bob", batchOf("Bob")!);
    const [x, y] = desk.answers();
    expect([q1, q2].length).toBe(2);
    expect(() => desk.markCollision(x!.answerId, y!.answerId, "self")).toThrow("same person");
  });
});

describe("owner view (decision 12)", () => {
  it("lists open questions with who has them, hands one on, and keeps the activity log", () => {
    const first = ask("First");
    const follow = ask("Follow", { dependsOn: [first] });
    const b = batchOf("Bob")!;
    expect(desk.queue()).toMatchObject([
      { id: first, state: "assigned", assignedTo: "Bob" },
      { id: follow, state: "held", heldOn: [first] },
    ]);
    desk.handOn(first, "Alice");
    expect(desk.queue()[0]).toMatchObject({ id: first, state: "open", target: "Alice" });
    expect(batchOf("Alice")!.q).toEqual([first]);
    expect(() => desk.submit(dev.Bob!.id, b.id, [{ kind: "answer", questionId: first, choices: [0] }])).toThrow("isn't yours");
    expect(desk.activity(3).map((e) => e.kind)).toEqual(["delivered", "handed on", "delivered"]);
  });
});

describe("age limit (decision 15)", () => {
  it("a question waiting longer than the limit goes ahead of the developer's topics", () => {
    feature("mod/features/0008-x/README.md", "In progress (Bob)");
    const old = ask("About mod 0006?");
    advance(16 * MIN);
    const mine = ask("About my feature?", { topic: "mod/features/0008-x/README.md" });
    const b1 = batchOf("Bob")!;
    expect(b1.q).toEqual([old]);
    answerAll("Bob", b1);
    // Under the limit, the topic preference still wins.
    ask("Another general one?");
    expect(batchOf("Bob")!.q).toEqual([mine]);
  });
});

describe("questions for one developer (host 0002 decision 16)", () => {
  it("refuses a question addressed only in its text, so it doesn't go to someone else", () => {
    expect(() => ask("For Bob: did the siege test pass?")).toThrow(/set `for` to "Bob"/);
    expect(() => ask("for bob, when can you run it?")).toThrow(/set `for` to "Bob"/);
    expect(() => ask("@Bob did it pass?")).toThrow(/set `for` to "Bob"/);
    // Not a name: a word that only starts like one, or a name later in the text.
    expect(ask("For Bobsleds, which texture?")).toBeGreaterThan(0);
    expect(ask("Should Bob's fix ship first?")).toBeGreaterThan(0);
    expect(ask("For Bob: did it pass?", { for: "Bob" })).toBeGreaterThan(0);
  });
  it("goes only to them, waits while they're away, and only the owner hands it on", () => {
    expect(() => ask("For nobody", { for: "Zed" })).toThrow("no developer named Zed");
    const q = ask("Did the siege test pass?", { for: "Bob" });
    expect(batchOf("Alice")).toBeNull();
    online.delete(dev.Bob!.id);
    advance(5 * 60 * MIN);
    desk.sweep();
    expect(batchOf("Alice")).toBeNull();
    online.add(dev.Bob!.id);
    const b = batchOf("Bob")!;
    expect(b.q).toEqual([q]);
    // Not answered within the timer: it stays theirs instead of being handed on.
    advance(61 * MIN);
    desk.sweep();
    expect(batchOf("Alice")).toBeNull();
    expect(batchOf("Bob")!.q).toEqual([q]);
    desk.handOn(q, "Alice");
    expect(batchOf("Alice")!.q).toEqual([q]);
  });

  it("a held question for someone is released to them, not to whoever answered its link", () => {
    const first = ask("First");
    const second = ask("Second", { dependsOn: [first], for: "Bob" });
    answerAll("Alice", batchOf("Alice")!);
    desk.release(second);
    expect(batchOf("Alice")).toBeNull();
    expect(batchOf("Bob")!.q).toEqual([second]);
  });

  it("passing it on makes it an ordinary question", () => {
    const q = ask("Yours?", { for: "Bob" });
    const b = batchOf("Bob")!;
    desk.submit(dev.Bob!.id, b.id, [{ kind: "pass", questionId: q, reason: "Alice knows" }]);
    expect(batchOf("Alice")!.q).toEqual([q]);
  });
});

describe("stop here (host 0002 decision 17)", () => {
  it("submits what's answered; the rest goes back for later or for someone else", () => {
    const ids = [ask("A", { group: "g" }), ask("B", { group: "g" }), ask("C", { group: "g" })];
    const b = batchOf("Bob")!;
    expect(b.q).toEqual(ids);
    expect(() => desk.submit(dev.Bob!.id, b.id, [{ kind: "answer", questionId: ids[0]!, choices: [0] }])).toThrow("need an answer");
    desk.submit(dev.Bob!.id, b.id, [{ kind: "answer", questionId: ids[0]!, choices: [0] }], true);
    expect(desk.questionInfo(ids[0]!).state).toBe("answered");
    expect(batchOf("Alice")!.q).toEqual([ids[1], ids[2]]);
    expect(desk.activity().some((e) => e.text === "Bob stopped before answering it")).toBe(true);
  });

  it("with nothing answered, the whole batch goes back", () => {
    const q = ask("Alone");
    const b = batchOf("Bob")!;
    desk.submit(dev.Bob!.id, b.id, [], true);
    expect(batchOf("Bob")!.q).toEqual([q]);
  });
});
