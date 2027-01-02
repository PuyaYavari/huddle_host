import { describe, expect, it } from "vitest";
import { checkVersion, defaultRepos, githubProblem, HostToHub, HubToHost, parseClientMessage, parseHostMessage, parseHubClientMessage, parseHubMessage, PROTOCOL_VERSION, safeName, SetupFolder } from "../src/index.js";

const client = { name: "huddle-client", version: "0.1.0" };
const now = new Date().toISOString();
const SHA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

// One valid example of every message type (host 0001 decision 14).
const clientMessages = [
  { type: "hello", id: "1", version: PROTOCOL_VERSION, token: "t", client },
  { type: "join", id: "2", version: PROTOCOL_VERSION, code: "ABCD-EFGH", client },
  { type: "invite.create", id: "3", name: "Bob", role: "developer" },
  { type: "invite.create", id: "4", forDeveloper: "Bob" },
  { type: "developer.revoke", id: "5", developer: "Bob" },
  { type: "developers.list", id: "6" },
  { type: "state.reply", id: "7", replyTo: "q", state: { commit: "abc" } },
  { type: "state.reply", id: "8", replyTo: "q", error: "no clone yet" },
  { type: "batch.request", id: "9" },
  {
    type: "batch.answers", id: "10", batchId: 1, next: true,
    answers: [
      { kind: "answer", questionId: 1, choices: [0] },
      { kind: "answer", questionId: 2, choices: [], other: "line one\nline two" },
      { kind: "skip", questionId: 3, reason: "need to check" },
      { kind: "pass", questionId: 4 },
    ],
  },
  { type: "batch.answers", id: "10b", batchId: 2, next: false, stop: true, answers: [] },
  { type: "question.clarify", id: "11", batchId: 1, questionId: 2, text: "Which module?" },
  { type: "lead.message", id: "12", text: "Something else" },
  { type: "collision.choice", id: "13", collisionId: 1, choice: "theirs" },
  { type: "collision.decide", id: "14", collisionId: 1, answerId: 3 },
  { type: "collision.decide", id: "15", collisionId: 1, text: "Both" },
  { type: "queue.list", id: "16" },
  { type: "question.handOn", id: "17", questionId: 5, to: "Alice" },
  { type: "activity.list", id: "18", limit: 20 },
  { type: "approval.decision", id: "19", approvalId: 1, approve: false, note: "not yet" },
  { type: "command.decision", id: "20", commandId: 1, decision: "declined", reason: "busy" },
  { type: "command.output", id: "21", commandId: 1, chunk: "BUILD SUCCESSFUL\n" },
  { type: "command.report", id: "22", commandId: 1, text: "the urn spins" },
  { type: "command.file", id: "23", commandId: 1, path: "run/logs/latest.log", size: 2, data: "b2s=" },
  { type: "command.result", id: "24", commandId: 1, exitCode: 0, tail: "done", skipped: [{ path: "x", why: "not there" }], stashed: "the codebase" },
  { type: "recommendation", id: "25", base: SHA, diff: "diff --git a/x b/x\n", note: "a fix" },
  { type: "jobs.list", id: "26" },
  { type: "messages.history", id: "27" },
  { type: "job.cancel", id: "27", jobId: 2 },
  { type: "overview.get", id: "40" },
  { type: "overview.refresh", id: "41" },
  { type: "planning.topics", id: "42" },
  { type: "planning.topic", id: "43", topicId: 1 },
  { type: "planning.open", id: "44", feature: "mod/0008" },
  { type: "planning.open", id: "45", subject: "Release in spring?" },
  { type: "planning.send", id: "46", topicId: 1, text: "Why 0008 first?" },
  { type: "proposal.apply", id: "47", proposalId: 2 },
  { type: "proposal.reject", id: "48", proposalId: 2, reason: "Too early" },
  { type: "plan.reorder", id: "49", keys: ["mod/0008", "mod/0006"] },
  { type: "plan.history", id: "50", limit: 20 },
  { type: "questions.byFeature", id: "51" },
  { type: "setup.get", id: "52" },
  { type: "setup.show", id: "53" },
  { type: "setup.confirm", id: "54", cardId: 1, folders: { backend: "api" }, github: { account: "alice", visibility: "private", root: "Game_Root", repos: { api: "game_api" } } },
  { type: "setup.confirm", id: "55", cardId: 1, github: null },
];

const answerView = { answerId: 1, questionId: 1, question: "Q?", answer: "Yes", by: "Bob", at: now };
const questionView = {
  id: 1, topic: "general", text: "Q?", options: [{ label: "Yes", description: "recommended" }, { label: "No" }],
  multiSelect: false, context: { note: "Handed on", related: [answerView] }, clarifications: [{ id: 1, text: "?", reply: null }],
};

const setupView = {
  name: "Game", topicId: 1, state: "discussing",
  cards: [{ id: 1, card: { goal: "A daily puzzle", users: "Commuters", layout: "multi", projects: [{ name: "Backend", folder: "backend", role: "The API", stack: "Kotlin" }], decisions: [], undecided: ["Name"] }, state: "shown", at: now, afterMessage: 2 }],
};
const status = { state: "running", online: [{ name: "Alice", role: "owner" }] };
const feature = {
  key: "mod/0008", level: "project", parent: "product/0003", group: "Villager AI", name: "Offline life", status: "Discussing", description: "Villagers live on.",
  milestones: [{ text: "discussed", done: true }], docs: ["mod/features/0008/README.md"], questions: { unanswered: 2, total: 5 }, updatedAt: now,
};
const topicView = { id: 1, subject: "Feature order", feature: null, startedBy: "lead", why: "Bob's answer", createdAt: now, lastAt: now, lastFrom: "lead", openProposals: 1 };
const proposal = { id: 2, topicId: 1, title: "0008 first", why: "needed sooner", changes: [{ what: "Plan order", before: "0006, 0008", after: "0008, 0006" }], state: "applied", reason: null, commits: [".@abc"], diff: "+1. 0008", createdAt: now, decidedAt: now };
const message = { id: 3, topicId: 1, from: "owner", text: "Why?", at: now };
const queueEntry = { id: 1, topic: "general", text: "Q?", state: "open", assignedTo: null, target: null, waitingSince: now, heldOn: [] };
const hostMessages = [
  { type: "overview", id: "60", replyTo: "a", features: [feature], order: ["mod/0008"], building: false },
  { type: "overview.changed", id: "61", keys: ["mod/0008"], order: true },
  { type: "topics", id: "62", replyTo: "a", topics: [topicView] },
  { type: "topic", id: "63", replyTo: "a", topic: topicView, messages: [message], proposals: [proposal], leadWorking: true },
  { type: "planning.message", id: "64", topic: topicView, message },
  { type: "planning.message", id: "64b", topic: topicView, message: { ...message, quickReplies: ["Android", "Both"] } },
  { type: "setup.changed", id: "64c", setup: setupView },
  { type: "setup", id: "64d", replyTo: "a", setup: setupView },
  { type: "proposal.changed", id: "65", proposal },
  { type: "planning.lead", id: "66", working: false },
  { type: "history", id: "67", replyTo: "a", items: [{ id: 1, at: now, why: "0008 first", commit: ".@abc", files: ["features/README.md"], diff: "-x\n+y", proposalId: 2 }] },
  { type: "feature.questions", id: "68", replyTo: "a", groups: [{ key: null, name: "General", unanswered: [queueEntry], answered: [{ questionId: 2, text: "Q2?", by: "Bob", answer: "Yes", at: now }] }] },
  { type: "welcome", id: "1", replyTo: "a", developer: { name: "Alice", role: "owner" }, status, restore: {} },
  { type: "welcome", id: "2", replyTo: "a", developer: { name: "Bob", role: "developer" }, token: "t", status, restore: { batch: null } },
  { type: "welcome", id: "3", replyTo: "a", developer: { name: "Bob", role: "developer" }, status, restore: {}, codebase: "Game", app: { version: "0.2.0" } },
  { type: "refused", id: "3", reason: "version_mismatch", message: "update", hostVersion: "1.0", update: "client" },
  { type: "status", id: "4", ...status },
  { type: "status", id: "5", state: "paused", reason: "usage limit", online: [] },
  { type: "invite.code", id: "6", replyTo: "a", code: "ABCD-EFGH", developer: "Bob", role: "developer", newDevice: false, expiresAt: now },
  { type: "developers", id: "7", replyTo: "a", developers: [{ name: "Alice", role: "owner", createdAt: now, lastSeenAt: null, online: true, revoked: false }] },
  { type: "state.query", id: "8", what: "client" },
  { type: "ok", id: "9", replyTo: "a" },
  { type: "error", id: "10", code: "not_allowed", message: "no" },
  { type: "batch", id: "11", replyTo: "a", batchId: 1, questions: [questionView], deliveredAt: now },
  { type: "batch.none", id: "12", replyTo: "a" },
  { type: "batch.withdrawn", id: "13", batchId: 1, questionIds: [1], reason: "handed on" },
  { type: "batch.updated", id: "14", batchId: 1, question: questionView },
  { type: "waiting", id: "15", count: 3, topics: 2 },
  { type: "lead.reply", id: "16", messageId: 1, message: "m", reply: "r" },
  { type: "collision", id: "17", collisionId: 1, note: "n", role: "side", a: answerView, b: { ...answerView, answerId: 2, by: "Alice" } },
  { type: "collision.settled", id: "18", collisionId: 1, outcome: "Yes", how: "agreed" },
  { type: "clarification.reply", id: "21", clarificationId: 1, questionId: 1, question: "Q?", text: "?", reply: "!" },
  { type: "approval", id: "22", approvalId: 1, requestedBy: "lead", what: "git push", why: "share the docs" },
  { type: "command", id: "23", commandId: 1, name: "run-game", run: "gradlew runClient", cwd: "mod", files: ["run/logs/latest.log"], commit: SHA, why: "try it" },
  { type: "command.cancel", id: "24", commandId: 1 },
  { type: "recommendation.outcome", id: "25", recommendationId: 1, accepted: true, reason: "taken", commit: SHA },
  { type: "jobs", id: "26", replyTo: "a", jobs: [{ id: 1, queuedBy: "builder", what: "test", state: "done", queuedAt: now, exitCode: 0 }] },
  { type: "ok", id: "27", replyTo: "a", ref: 3 },
  { type: "queue", id: "19", replyTo: "a", questions: [{ id: 1, topic: "general", text: "Q?", state: "held", assignedTo: null, target: null, waitingSince: now, heldOn: [2] }] },
  { type: "activity", id: "20", replyTo: "a", entries: [{ at: now, kind: "answered", developer: "Bob", questionId: 1, text: "Yes" }] },
  { type: "app.available", id: "30", version: "0.2.0" },
  {
    type: "messages",
    id: "31",
    replyTo: "a",
    entries: [
      { kind: "message", ref: 1, at: now, text: "Hi", reply: "Hello", repliedAt: now, questionId: null, question: null },
      { kind: "clarification", ref: 2, at: now, text: "For what?", reply: null, repliedAt: null, questionId: 3, question: "Which colour?" },
    ],
  },
];

describe("protocol", () => {
  it.each(clientMessages)("client message $type round-trips", (m) => {
    const parsed = parseClientMessage(JSON.stringify(m));
    expect(parsed).toEqual({ ok: true, message: m });
  });

  it.each(hostMessages)("host message $type round-trips", (m) => {
    const parsed = parseHostMessage(JSON.stringify(m));
    expect(parsed).toEqual({ ok: true, message: m });
  });

  it.each([
    ["not JSON", "{nope"],
    ["unknown type", JSON.stringify({ type: "teleport", id: "1" })],
    ["missing id", JSON.stringify({ type: "developers.list" })],
    ["bad version", JSON.stringify({ type: "hello", id: "1", version: "one", token: "t", client })],
    ["bad role", JSON.stringify({ type: "invite.create", id: "1", name: "X", role: "admin" })],
    ["name and forDeveloper", JSON.stringify({ type: "invite.create", id: "1", name: "X", forDeveloper: "Y" })],
    ["neither name nor forDeveloper", JSON.stringify({ type: "invite.create", id: "1" })],
    ["empty answers without stop", JSON.stringify({ type: "batch.answers", id: "1", batchId: 1, answers: [], next: false })],
    ["Other text too long", JSON.stringify({ type: "batch.answers", id: "1", batchId: 1, next: false, answers: [{ kind: "answer", questionId: 1, choices: [], other: "x".repeat(4001) }] })],
    ["skip without a reason", JSON.stringify({ type: "batch.answers", id: "1", batchId: 1, next: false, answers: [{ kind: "skip", questionId: 1 }] })],
    ["decide with both answer and text", JSON.stringify({ type: "collision.decide", id: "1", collisionId: 1, answerId: 1, text: "x" })],
  ])("refuses a bad client message: %s", (_, raw) => {
    expect(parseClientMessage(raw).ok).toBe(false);
  });

  it("reports type and id of a bad message so the host can answer it", () => {
    const r = parseClientMessage(JSON.stringify({ type: "developer.revoke", id: "x1" }));
    expect(r).toMatchObject({ ok: false, type: "developer.revoke", id: "x1" });
  });

  it("ignores unknown fields from a newer minor version", () => {
    const r = parseClientMessage(JSON.stringify({ type: "developers.list", id: "1", extra: true }));
    expect(r).toEqual({ ok: true, message: { type: "developers.list", id: "1" } });
  });

  it("checks versions: major must match, minor may differ", () => {
    expect(checkVersion("1.0", "1.0")).toEqual({ ok: true });
    expect(checkVersion("1.3", "1.0")).toEqual({ ok: true });
    expect(checkVersion("0.9", "1.0")).toEqual({ ok: false, update: "client" });
    expect(checkVersion("2.0", "1.0")).toEqual({ ok: false, update: "host" });
    expect(checkVersion("x", "1.0")).toEqual({ ok: false, update: "client" });
  });
});

// The hub (product 0004): one valid example of every hub message, and the IPC messages.
const hubClientMessages = [
  { type: "hello", id: "1", version: PROTOCOL_VERSION, token: "t", client },
  { type: "join", id: "2", version: PROTOCOL_VERSION, code: "ABCD-EFGH", client },
  { type: "hub.open", id: "3", projectId: "game" },
  { type: "hub.state", id: "4" },
  { type: "hub.project.add", id: "5", name: "Notes", root: "D:\\Proj\\Notes" },
  { type: "hub.project.update", id: "6", projectId: "e-care", idleMinutes: 60, alwaysOn: true, settings: { model: "claude-opus-5-6", effort: "high", builder: false } },
  { type: "hub.project.remove", id: "7", projectId: "e-care" },
  { type: "hub.project.start", id: "8", projectId: "e-care" },
  { type: "hub.project.stop", id: "9", projectId: "e-care" },
  { type: "hub.project.huddleJson", id: "10", projectId: "e-care", text: "{}" },
  { type: "hub.invite.create", id: "11", name: "Sam", grants: [{ projectId: "e-care", role: "developer" }] },
  { type: "hub.person.remove", id: "12", personId: 3 },
  { type: "hub.person.revoke", id: "13", personId: 3 },
  { type: "hub.access.set", id: "14", personId: 3, projectId: "e-care", role: null },
  { type: "hub.activity", id: "15", limit: 20 },
];
const card = { id: "game", name: "Game", role: "owner", state: "asleep", waiting: 2 };
const hubMessages = [
  { type: "hub.welcome", id: "1", replyTo: "1", person: { id: 1, name: "Alice", hubOwner: true }, projects: [card], app: { version: "0.4.0" }, local: { game: "D:\\Proj\\Game" } },
  { type: "hub.projects", id: "2", projects: [card] },
  { type: "hub.ready", id: "3", replyTo: "3", projectId: "game", path: "/p/game/ws", git: "/p/game/git/root" },
  {
    type: "hub.view",
    id: "4",
    view: {
      projects: [{ id: "game", name: "Game", root: "D:\\Proj\\Game", state: "running", idleMinutes: 120, alwaysOn: false, settings: { builder: true }, startedAt: now, error: null, connected: ["Alice"], waitingFor: [] }],
      people: [{ id: 1, name: "Alice", hubOwner: true, device: "PC", lastSeen: now, online: true }],
      access: [{ personId: 2, projectId: "game", role: "developer" }],
      usage: [{ projectId: "game", day: "2027-01-01", tokensIn: 100, tokensOut: 20, cost: 0.5 }],
      paused: null,
    },
  },
  { type: "hub.invite", id: "5", replyTo: "11", code: "ABCD-EFGH", name: "Sam", expiresAt: now },
  { type: "hub.project", id: "6", replyTo: "5", projectId: "e-care", starter: "{}" },
  { type: "hub.activity", id: "7", replyTo: "15", entries: [{ at: now, kind: "started", person: null, projectId: "game", text: "started" }] },
  { type: "ok", id: "8", replyTo: "9" },
  { type: "error", id: "9", code: "unavailable", message: "Game failed to start" },
  { type: "refused", id: "10", reason: "version_mismatch", message: "update", hostVersion: PROTOCOL_VERSION, update: "client" },
  { type: "app.available", id: "11", version: "0.4.1" },
];

describe("starting a project (2.3)", () => {
  it("makes names safe as folders and repositories", () => {
    expect(safeName("Köşe Oyunu!")).toBe("Kose-Oyunu");
    expect(safeName("con")).toBe("project");
    expect(defaultRepos("Game", ["backend", "app"], "multi")).toEqual({ root: "Game_Root", repos: { backend: "game_backend", app: "game_app" } });
    expect(defaultRepos("Game", ["app"], "single")).toEqual({ root: "Game", repos: {} });
  });
  it("refuses folders outside the root, reserved names and repeated repositories", () => {
    for (const f of ["../x", "a/b", "con", "features", ".git", "-x", ""]) expect(SetupFolder.safeParse(f).success, f).toBe(false);
    const g = { account: "alice", visibility: "private" as const, root: "Game", repos: { app: "game" } };
    expect(githubProblem(g, ["app"])).toMatch(/same name/);
    expect(githubProblem(g, ["app", "web"])).toMatch(/web/);
    expect(githubProblem({ ...g, root: "Game_Root" }, ["app"])).toBeNull();
  });
});

describe("the hub's messages (product 0004)", () => {
  it.each(hubClientMessages.map((m) => [m.type, m] as const))("parses app → hub %s", (_, m) => {
    expect(parseHubClientMessage(JSON.stringify(m))).toEqual({ ok: true, message: m });
  });
  it.each(hubMessages.map((m) => [m.type, m] as const))("parses hub → app %s", (_, m) => {
    expect(parseHubMessage(JSON.stringify(m)).ok).toBe(true);
  });
  it("refuses a bad project id and an unknown role", () => {
    expect(parseHubClientMessage(JSON.stringify({ type: "hub.open", id: "1", projectId: "Bad Id" })).ok).toBe(false);
    expect(parseHubClientMessage(JSON.stringify({ type: "hub.access.set", id: "1", personId: 1, projectId: "x", role: "admin" })).ok).toBe(false);
  });
  it("parses the IPC messages between hub and host", () => {
    expect(HubToHost.parse({ type: "init", key: "a".repeat(44), projectId: "game", settings: {} })).toMatchObject({ settings: { builder: true } });
    expect(HubToHost.parse({ type: "stop" })).toEqual({ type: "stop" });
    expect(HostToHub.parse({ type: "state", connected: [1], waiting: [{ hubId: 1, questions: 2 }], busy: false })).toBeTruthy();
    expect(HostToHub.safeParse({ type: "usage", tokensIn: -1, tokensOut: 0, cost: 0 }).success).toBe(false);
  });
});
