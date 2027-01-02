// Host 0010 tests: setting up a new project: the fixed opening, quick replies, card checks, the
// confirmation, what the lead may use before it, restarts, the fresh lead that fills in the docs,
// pushes covered only by the setup, and a project without a remote. No Claude calls, no GitHub.
import { PASS_HEADER, PASS_LIFETIME_MS, defaultRepos, parseHostMessage, safeName, signPass, type GithubChoice, type HostSetup } from "@huddle/protocol";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentRunner, Turn, TurnResult } from "../src/agent.js";
import { Coordinator } from "../src/coordinator.js";
import { Desk } from "../src/desk.js";
import { Host } from "../src/host.js";
import { Planning } from "../src/planning.js";
import { ProjectSetup } from "../src/setup.js";
import { Store } from "../src/store.js";
import { TestClient } from "./client.js";

type Call = (name: string, args?: Record<string, unknown>) => Promise<string>;
type Script = (turn: Turn, call: Call) => Promise<Partial<TurnResult> | void>;

class FakeRunner implements AgentRunner {
  turns: Turn[] = [];
  scripts: Script[] = [];
  /** What a script threw (the coordinator takes it for a failed turn): checked after each test. */
  errors: unknown[] = [];
  async run(turn: Turn): Promise<TurnResult> {
    this.turns.push(turn);
    const script = this.scripts.shift();
    const call: Call = async (name, args = {}) => {
      const t = turn.tools.find((x) => x.name === name);
      if (!t) throw new Error(`no tool ${name}`);
      return t.handler(args);
    };
    const extra = (script ? await script(turn, call).catch((e: unknown) => void this.errors.push(e)) : undefined) ?? {};
    return { sessionId: turn.resume ?? `sdk-${this.turns.length}`, costUsd: 0, inputTokens: 1, outputTokens: 1, contextTokens: 1, text: "", ...extra };
  }
}

class FakeHost {
  setState() {}
  broadcast() {}
  sendToOwner() {}
  sendTo = () => true;
  isOnline = () => true;
  on() {
    return this;
  }
}

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const tmp = (p: string) => mkdtempSync(join(tmpdir(), `huddle-setup-${p}-`));

const CARD = {
  goal: "A daily puzzle game",
  users: "Commuters",
  layout: "multi",
  projects: [
    { name: "Backend", folder: "backend", role: "The API", stack: "Kotlin" },
    { name: "App", folder: "app", role: "The phone app", stack: "Flutter" },
  ],
  decisions: ["Android first: most players have it"],
  undecided: ["Accounts"],
};
const GITHUB: GithubChoice = { account: "alice", visibility: "private", root: "Game_Root", repos: { backend: "game_backend", app: "game_app" } };

interface Rig {
  store: Store;
  planning: Planning;
  setup: ProjectSetup;
  runner: FakeRunner;
  coord: Coordinator;
  toHub: Record<string, unknown>[];
  toOwner: Record<string, unknown>[];
  codebase: string;
  dataDir: string;
}

const open: Rig[] = [];
/** Like the cli: one host run on this store; give the store and folders of an earlier one for a restart. */
function rig(setup: HostSetup | undefined, from?: Rig, scripts: Script[] = []): Rig {
  const store = from?.store ?? new Store(":memory:");
  const codebase = from?.codebase ?? tmp("code");
  const dataDir = from?.dataDir ?? tmp("data");
  const toOwner: Record<string, unknown>[] = [];
  const toHub: Record<string, unknown>[] = [];
  const planning = new Planning({ store, codebase, broadcast: () => {}, sendToOwner: (m) => toOwner.push(m), pushDelayMs: 1 });
  const s = new ProjectSetup({ store, planning, ...(setup ? { setup } : {}), sendToOwner: (m) => toOwner.push(m), toHub: (m) => toHub.push(m) });
  const runner = new FakeRunner();
  runner.scripts = scripts;
  const desk = new Desk({ store, codebase });
  desk.attach(() => {}, () => true);
  const coord = new Coordinator({ store, desk, host: new FakeHost() as unknown as Host, runner, codebase, dataDir, planning, setup: s, debounceMs: 1, upstreamCheckMs: 0 });
  coord.start();
  const r = { store, planning, setup: s, runner, coord, toHub, toOwner, codebase, dataDir };
  open.push(r);
  return r;
}

const send = (r: Rig, m: Record<string, unknown>) => r.setup.handle({} as never, { id: "1", ...m } as never);

afterEach(async () => {
  for (const r of open.splice(0)) {
    await r.coord.stop();
    r.planning.stop();
    if (r.runner.errors.length) throw r.runner.errors[0];
  }
});

const DISCUSS: HostSetup = { name: "Game", phase: "discuss" };

describe("names", () => {
  it("makes safe folder and repository names, with the product as prefix", () => {
    expect(safeName("Köşe Oyunu")).toBe("Kose-Oyunu");
    expect(safeName("Işık/..\\x")).toBe("Isik-..-x");
    expect(safeName("CON")).toBe("project");
    expect(safeName("???")).toBe("project");
    expect(defaultRepos("My Game", ["app"], "multi")).toEqual({ root: "My-Game_Root", repos: { app: "my-game_app" } });
    expect(defaultRepos("Game", ["app"], "single")).toEqual({ root: "Game", repos: {} });
  });
});

describe("the discussion", () => {
  it("opens with Huddle's own message and starts no lead turn for it", async () => {
    const r = rig(DISCUSS);
    await new Promise((x) => setTimeout(x, 20));
    expect(r.runner.turns).toHaveLength(0);
    const t = r.planning.topicFull(r.setup.topicId);
    expect(t.topic.subject).toBe("Set up Game");
    expect(t.messages).toHaveLength(1);
    expect(t.messages[0]!.text).toContain("Tell me about Game");
    expect(r.toOwner).toEqual([]);
  });

  it("gives the lead only the conversation, with quick replies, and refuses every other tool", async () => {
    let refused: (string | null)[] = [];
    const r = rig(DISCUSS, undefined, [
      async (turn, call) => {
        refused = ["Read", "Write", "Bash", "Task", "Glob"].map((n) => turn.guard(n, { command: "ls", file_path: "a.md" }));
        expect(turn.guard("WebSearch", {})).toBeNull();
        expect(turn.guard("mcp__huddle__reply_owner", {})).toBeNull();
        await call("reply_owner", { text: "Which platform first?", quickReplies: ["Android", "Both"] });
      },
    ]);
    r.planning.ownerWrites(r.setup.topicId, "A puzzle game");
    await r.coord.idle();
    const turn = r.runner.turns[0]!;
    expect(turn.tools.map((t) => t.name)).toEqual(["reply_owner", "show_setup"]);
    expect(turn.prompt).toContain("A puzzle game");
    expect(turn.prompt).not.toContain("CLAUDE.md");
    expect(refused.every((x) => x?.includes("still being discussed"))).toBe(true);
    expect(r.planning.topicFull(r.setup.topicId).messages.at(-1)).toMatchObject({ from: "lead", quickReplies: ["Android", "Both"] });
  });

  it("asks the lead for the card on 'Show the setup'", async () => {
    const r = rig(DISCUSS, undefined, [async (_t, call) => void (await call("show_setup", CARD))]);
    send(r, { type: "setup.show" });
    await r.coord.idle();
    expect(r.setup.view().cards).toMatchObject([{ state: "shown", card: { goal: "A daily puzzle game" } }]);
    const pushed = r.toOwner.find((m) => m.type === "setup.changed");
    expect(parseHostMessage(JSON.stringify({ id: "x", ...pushed })).ok).toBe(true);
  });

  it("checks the card", () => {
    const r = rig(DISCUSS);
    const p = CARD.projects;
    expect(() => r.setup.show({ ...CARD, projects: [] })).toThrow();
    expect(() => r.setup.show({ ...CARD, projects: [p[0], { ...p[1], folder: "BACKEND" }] })).toThrow(/same folder/);
    for (const folder of ["../x", "a/b", "features", "con", ".git", "-x", "a b"]) expect(() => r.setup.show({ ...CARD, projects: [{ ...p[0], folder }] }), folder).toThrow();
    expect(() => r.setup.show({ ...CARD, layout: "single" })).toThrow(/one project/);
    expect(r.setup.view().cards).toEqual([]);
  });

  it("confirms only the newest card, once, with the edited names", () => {
    const r = rig(DISCUSS);
    const first = r.setup.show(CARD);
    const second = r.setup.show({ ...CARD, goal: "Better" });
    expect(r.setup.view().cards.map((c) => c.state)).toEqual(["replaced", "shown"]);
    expect(() => send(r, { type: "setup.confirm", cardId: first, github: null })).toThrow(/newer/);
    // The GitHub names go by the edited folders.
    expect(() => send(r, { type: "setup.confirm", cardId: second, folders: { app: "mobile" }, github: GITHUB })).toThrow(/mobile/);
    const github = { ...GITHUB, repos: { backend: "game_backend", mobile: "game_mobile" } };
    send(r, { type: "setup.confirm", cardId: second, folders: { app: "mobile" }, github });
    expect(r.toHub).toHaveLength(1);
    expect(r.toHub[0]).toMatchObject({ type: "setup.confirmed", github, card: { goal: "Better", projects: [{ folder: "backend" }, { folder: "mobile" }] } });
    expect(() => send(r, { type: "setup.confirm", cardId: second, github: null })).toThrow(/already confirmed/);
    expect(() => r.setup.show(CARD)).toThrow(/already confirmed/);
  });

  it("carries on after a restart, and sends a confirmation the hub missed again", () => {
    const a = rig(DISCUSS);
    const card = a.setup.show(CARD);
    const b = rig(DISCUSS, a);
    expect(b.planning.topicFull(b.setup.topicId).messages).toHaveLength(1);
    expect(b.toHub).toEqual([]);
    send(b, { type: "setup.confirm", cardId: card, github: null });
    const c = rig(DISCUSS, b);
    expect(c.toHub).toMatchObject([{ type: "setup.confirmed", github: null }]);
  });
});

/** A confirmed setup whose structure the hub has created. */
async function created(github: GithubChoice | null, scripts: Script[], remote: boolean): Promise<Rig> {
  const a = rig(DISCUSS);
  a.store.db.prepare("INSERT INTO sessions (role, sdk_session_id, started_at) VALUES ('lead', 'old', 'x')").run();
  a.planning.ownerWrites(a.setup.topicId, "We settled on Android because of my phone");
  const card = a.setup.show(CARD);
  await a.coord.idle();
  send(a, { type: "setup.confirm", cardId: card, github });
  await a.coord.stop(); // the hub stops this host before it creates anything
  writeFileSync(join(a.dataDir, "pending-events.json"), JSON.stringify({ events: ["an old message"] }));
  git(a.codebase, "init", "-q", "-b", "master");
  git(a.codebase, "config", "user.name", "t");
  git(a.codebase, "config", "user.email", "t@t");
  writeFileSync(join(a.codebase, "CLAUDE.md"), "# Game\n");
  git(a.codebase, "add", ".");
  git(a.codebase, "commit", "-qm", "one");
  if (remote) {
    const bare = tmp("bare");
    git(bare, "init", "-q", "--bare", "-b", "master");
    git(a.codebase, "remote", "add", "origin", bare);
    git(a.codebase, "push", "-qu", "origin", "master");
  }
  return rig({ name: "Game", phase: "write", github }, a, scripts);
}

describe("filling in the docs", () => {
  it("starts a fresh lead with the card and the whole discussion; its pushes are covered until it's done", async () => {
    const r: Rig = await created(
      GITHUB,
      [
        async (turn, call) => {
          expect(turn.resume).toBeUndefined();
          expect(turn.prompt).toContain("We settled on Android");
          expect(turn.prompt).toContain("A daily puzzle game");
          expect(turn.prompt).toContain("https://github.com/alice/game_backend");
          expect(turn.prompt).not.toContain("an old message");
          expect(turn.guard("Read", {})).toBeNull();
          writeFileSync(join(r.codebase, "CLAUDE.md"), "# Game\nThe goal.\n");
          expect(await call("commit_docs", { message: "Docs", push: true })).toMatch(/pushed$/);
          expect(await call("setup_done")).toContain("ready");
          writeFileSync(join(r.codebase, "CLAUDE.md"), "# Game\nMore.\n");
          await expect(call("commit_docs", { message: "More", push: true })).rejects.toThrow(/approved/);
        },
      ],
      true,
    );
    await r.coord.idle();
    expect(r.runner.turns.length).toBeGreaterThan(0);
    expect(r.toHub).toEqual([{ type: "setup.done" }]);
    expect(r.setup.state).toBe("done");
    expect(existsSync(join(r.dataDir, "pending-events.json"))).toBe(false);
    expect(ProjectSetup.unfinished(r.store)).toBe(false);
  });

  it("commits locally and says so when the project has no remote", async () => {
    let said = "";
    const r: Rig = await created(
      null,
      [
        async (turn, call) => {
          expect(turn.prompt).toContain("local only");
          writeFileSync(join(r.codebase, "README.md"), "Game\n");
          said = await call("commit_docs", { message: "Docs", push: true });
        },
      ],
      false,
    );
    await r.coord.idle();
    expect(said).toMatch(/^committed .*not pushed: this project is local only/);
    // Opened anyway and restarted before it was done: the docs are still to be written.
    const again = rig(undefined, r);
    await again.coord.idle();
    expect(again.runner.turns[0]!.prompt).toContain("Fill in the docs now");
    expect(again.runner.turns[0]!.tools.some((t) => t.name === "setup_done")).toBe(true);
  });
});

describe("over the protocol", () => {
  it("is the owner's only", async () => {
    const key = randomBytes(32);
    const store = new Store(":memory:");
    const codebase = tmp("ws");
    const desk = new Desk({ store, codebase });
    const host = new Host({ store, listen: [{ host: "127.0.0.1", port: 0 }], desk, codebase, hubKey: key });
    const planning = new Planning({ store, codebase, broadcast: () => {}, sendToOwner: () => {} });
    host.use(new ProjectSetup({ store, planning, setup: DISCUSS, sendToOwner: () => {}, toHub: () => {} }));
    const port = (await host.start())[0]!.port;
    for (const [role, type] of [["owner", "setup"], ["developer", "error"]] as const) {
      const pass = signPass({ hubId: role === "owner" ? 1 : 2, name: role, role, exp: Date.now() + PASS_LIFETIME_MS }, key);
      const c = await TestClient.connect(`ws://127.0.0.1:${port}/ws`, { headers: { [PASS_HEADER]: pass } });
      c.hello("x");
      await c.next("welcome");
      c.send({ type: "setup.get", id: "s1" } as never);
      expect(await c.next(type)).toMatchObject({ replyTo: "s1" });
      c.close();
    }
    await host.stop();
    store.close();
  });
});
