// Host 0004 tests ("Testing"): git over HTTP with a token (clone, fetch an exact commit, a
// submodule, refusals), commands with a scripted client, the build queue, recommended changes.
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CommandCenter, type CommandOutcome } from "../src/commands.js";
import { Host } from "../src/host.js";
import { BuildQueue, Tail } from "../src/jobs.js";
import { Recommendations } from "../src/recommendations.js";
import { Store } from "../src/store.js";
import { TestClient } from "./client.js";

const g = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
/** Async, for anything that talks to the host: a sync call would block the host in this same process. */
const ga = (cwd: string, ...args: string[]) =>
  new Promise<{ ok: boolean; out: string }>((done) =>
    execFile("git", args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" } }, (err, stdout, stderr) =>
      done({ ok: !err, out: `${stdout}${stderr}` }),
    ),
  );
const gaOk = async (cwd: string, ...args: string[]) => {
  const r = await ga(cwd, ...args);
  if (!r.ok) throw new Error(`git ${args.slice(2).join(" ")}: ${r.out}`);
  return r.out;
};

function repo(dir: string, files: Record<string, string>) {
  mkdirSync(dir, { recursive: true });
  g(dir, "init", "-q", "-b", "master");
  g(dir, "config", "user.email", "t@example.com");
  g(dir, "config", "user.name", "t");
  for (const [f, c] of Object.entries(files)) {
    mkdirSync(join(dir, f, ".."), { recursive: true });
    writeFileSync(join(dir, f), c);
  }
  g(dir, "add", "-A");
  g(dir, "commit", "-qm", "first");
}

let store: Store;
let host: Host;
let base: string;
let codebase: string;
let dataDir: string;
let httpBase: string;
let url: string;
let commands: CommandCenter;
let jobs: BuildQueue;
let recs: Recommendations;
const clients: TestClient[] = [];

async function joinAs(name: string, role: "owner" | "developer" = "developer") {
  const { code } = store.createInvite({ name, role }, new Date());
  const c = await TestClient.connect(url);
  clients.push(c);
  c.join(code);
  const welcome = await c.next("welcome");
  return { c, token: welcome.token! };
}

beforeEach(async () => {
  base = mkdtempSync(join(tmpdir(), "huddle-0004-"));
  codebase = join(base, "codebase");
  dataDir = join(base, "data");
  repo(join(base, "sub-origin"), { "Sub.java": "class Sub {}\n" });
  repo(codebase, {
    "README.md": "# codebase\n",
    "huddle.json": JSON.stringify({ commands: { hello: { run: "node -e \"console.log('hi')\"", files: ["out.txt"] }, slow: { run: 'node -e "setTimeout(()=>{},5000)"' } } }),
  });
  g(codebase, "-c", "protocol.file.allow=always", "submodule", "add", "-q", join(base, "sub-origin"), "mod");
  g(codebase, "commit", "-qm", "add mod");
  store = new Store(":memory:");
  host = new Host({ store, listen: [{ host: "127.0.0.1", port: 0 }], codebase });
  const send = (id: number, m: Record<string, unknown> & { type: string }) => host.sendTo(id, m as never);
  jobs = new BuildQueue({ store, codebase, dataDir });
  // As cli.ts wires it: commands for this machine wait for the build queue (decision 11).
  commands = new CommandCenter({ store, codebase, dataDir, send, exclusive: (id) => (host.isLocal(id) ? jobs.hold() : null) });
  recs = new Recommendations({ store, dataDir, send });
  host.use(commands);
  host.use(jobs);
  host.use(recs);
  const [bound] = await host.start();
  httpBase = `http://127.0.0.1:${bound!.port}`;
  url = `ws://127.0.0.1:${bound!.port}/ws`;
});

afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  jobs.stop();
  await host.stop();
  store.close();
});

describe("git over HTTP (decision 1)", () => {
  it("clones with a token, fetches an exact commit and the submodule, refuses push", async () => {
    const { token } = await joinAs("Bob");
    const auth = ["-c", `http.extraHeader=Authorization: Bearer ${token}`];
    const clone = join(base, "clone");
    await gaOk(base, ...auth, "clone", "-q", `${httpBase}/git/root`, clone);
    expect(readFileSync(join(clone, "README.md"), "utf8")).toContain("codebase");

    // A commit that isn't a branch tip any more can still be fetched.
    writeFileSync(join(codebase, "a.txt"), "1");
    g(codebase, "add", "a.txt");
    g(codebase, "commit", "-qm", "a");
    const sha = g(codebase, "rev-parse", "HEAD");
    g(codebase, "reset", "-q", "--hard", "HEAD~1");
    await gaOk(clone, ...auth, "fetch", "-q", "origin", sha);
    g(clone, "checkout", "-q", "--detach", sha);
    expect(readFileSync(join(clone, "a.txt"), "utf8")).toBe("1");

    // The submodule comes from the host too.
    g(clone, "config", "submodule.mod.url", `${httpBase}/git/root/mod`);
    await gaOk(clone, ...auth, "submodule", "update", "--init", "-q");
    expect(existsSync(join(clone, "mod", "Sub.java"))).toBe(true);

    writeFileSync(join(clone, "b.txt"), "2");
    g(clone, "add", "b.txt");
    g(clone, "commit", "-qm", "b");
    const push = await ga(clone, ...auth, "push", "origin", "HEAD:refs/heads/x");
    expect(push.ok).toBe(false);
    expect(push.out).toMatch(/403|read-only/);
  });

  it("refuses a missing, wrong or revoked token, and paths outside the codebase", async () => {
    const { token } = await joinAs("Bob");
    expect((await fetch(`${httpBase}/git/root/info/refs?service=git-upload-pack`)).status).toBe(401);
    expect((await fetch(`${httpBase}/git/root/info/refs?service=git-upload-pack`, { headers: { authorization: "Bearer nope" } })).status).toBe(401);
    const ok = await fetch(`${httpBase}/git/root/info/refs?service=git-upload-pack`, { headers: { authorization: `Bearer ${token}` } });
    expect(ok.status).toBe(200);
    expect(await ok.text()).toContain("# service=git-upload-pack");
    expect((await fetch(`${httpBase}/git/root/..%2F..%2Fx/info/refs?service=git-upload-pack`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(404);
    store.revoke("Bob", new Date());
    expect((await fetch(`${httpBase}/git/root/info/refs?service=git-upload-pack`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(401);
  });
});

describe("commands (decisions 3, 5, 6)", () => {
  it("sends a named command with the host's commit; decision, output, report, file and result come back", async () => {
    const { c } = await joinAs("Bob");
    const outcomes: CommandOutcome[] = [];
    const reports: string[] = [];
    commands.on("outcome", (o) => outcomes.push(o));
    commands.on("report", (r) => reports.push(r.text));
    const id = await commands.send({ developer: "Bob", command: "hello", why: "see it work", askedBy: "lead" });
    const cmd = await c.next("command");
    expect(cmd).toMatchObject({ commandId: id, name: "hello", run: "node -e \"console.log('hi')\"", files: ["out.txt"], why: "see it work" });
    expect(cmd.commit).toBe(g(codebase, "rev-parse", "HEAD"));
    await c.request({ type: "command.decision", commandId: id, decision: "once" }, "ok");
    c.send({ type: "command.output", commandId: id, chunk: "hi\n" });
    await c.request({ type: "command.report", commandId: id, text: "the window opened" }, "ok");
    await c.request({ type: "command.file", commandId: id, path: "out.txt", size: 2, data: Buffer.from("ok").toString("base64") }, "ok");
    await c.request({ type: "command.result", commandId: id, exitCode: 0, tail: "hi", skipped: [] }, "ok");
    expect(reports).toEqual(["the window opened"]);
    expect(outcomes[0]).toMatchObject({ commandId: id, state: "done", exitCode: 0, tail: "hi", askedBy: "lead" });
    expect(readFileSync(outcomes[0]!.files[0]!, "utf8")).toBe("ok");
    expect(readFileSync(join(dataDir, "commands", String(id), "output.log"), "utf8")).toBe("hi\n");
    expect(CommandCenter.describe(outcomes[0]!, dataDir)).toContain("ended with exit code 0");
  });

  it("a one-off command; a decline; another developer can't answer it; offline developers can't be sent one", async () => {
    const { c } = await joinAs("Bob");
    const { c: eve } = await joinAs("Eve");
    const outcomes: CommandOutcome[] = [];
    commands.on("outcome", (o) => outcomes.push(o));
    const id = await commands.send({ developer: "Bob", command: "npm test", why: "x", askedBy: "builder", builderRequest: 7 });
    const cmd = await c.next("command");
    expect(cmd.name).toBeUndefined();
    const err = await eve.request({ type: "command.decision", commandId: id, decision: "once" }, "error");
    expect(err.message).toMatch(/wasn't sent to you/);
    await c.request({ type: "command.decision", commandId: id, decision: "declined", reason: "busy" }, "ok");
    expect(outcomes[0]).toMatchObject({ state: "declined", reason: "busy", builderRequest: 7 });
    store.createInvite({ name: "Away", role: "developer" }, new Date());
    await expect(commands.send({ developer: "Nobody", command: "x", why: "x", askedBy: "lead" })).rejects.toThrow(/no developer/);
  });

  it("cancel goes to the client", async () => {
    const { c } = await joinAs("Bob");
    const id = await commands.send({ developer: "Bob", command: "slow", why: "x", askedBy: "lead" });
    await c.next("command");
    await c.request({ type: "command.decision", commandId: id, decision: "always" }, "ok");
    commands.cancel(id);
    expect((await c.next("command.cancel")).commandId).toBe(id);
  });
});

describe("the build queue (decision 7)", () => {
  it("runs jobs one at a time in order; the owner lists and cancels", async () => {
    const a = jobs.queue("builder", 'node -e "setTimeout(()=>console.log(\'A\'),300)"');
    const b = jobs.queue("lead", "node -e \"console.log('B'); process.exit(3)\"");
    const c = jobs.queue("lead", "node -e \"console.log('C')\"");
    expect(b.position).toBe(1);
    const { c: owner } = await joinAs("Alice", "owner");
    const list = await owner.request({ type: "jobs.list" }, "jobs");
    expect(list.jobs.map((j) => j.state)).toEqual(["running", "waiting", "waiting"]);
    await owner.request({ type: "job.cancel", jobId: c.jobId }, "ok");
    const ra = await a.done;
    const rb = await b.done;
    const rc = await c.done;
    expect(ra).toMatchObject({ state: "done", exitCode: 0, tail: "A" });
    expect(rb).toMatchObject({ state: "done", exitCode: 3, tail: "B" });
    expect(rc.state).toBe("cancelled");
    // A finished job carries the end of its output, so the owner sees why it failed (client 0008 decision 7).
    const after = await owner.request({ type: "jobs.list" }, "jobs");
    expect(after.jobs.find((j) => j.id === b.jobId)).toMatchObject({ exitCode: 3, tail: "B" });
    const { c: dev } = await joinAs("Bob");
    expect((await dev.request({ type: "jobs.list" }, "error")).code).toBe("not_allowed");
  });

  it("cancels a running job and uses named commands", async () => {
    const slow = jobs.queue("builder", "slow");
    await new Promise((r) => setTimeout(r, 300));
    jobs.cancel(slow.jobId, "Alice");
    expect((await slow.done).state).toBe("cancelled");
    expect((await jobs.queue("builder", "hello").done).tail).toBe("hi");
  });

  it("keeps the last lines", () => {
    const t = new Tail(3);
    t.push("1\n2\n3\n4");
    t.push("5\n6");
    expect(t.toString()).toBe("3\n45\n6");
  });
});

describe("the host's own computer (decisions 10, 11)", () => {
  it("tells an app on this machine to use the codebase itself", async () => {
    const { code } = store.createInvite({ name: "Alice", role: "owner" }, new Date());
    const c = await TestClient.connect(url);
    clients.push(c);
    c.join(code);
    const w = await c.next("welcome");
    expect(w.local).toEqual({ codebase });
  });

  it("a command for this machine waits for a running build, and builds wait for the command", async () => {
    const local = commands;
    const { c } = await joinAs("Alice", "owner");
    const outcomes: CommandOutcome[] = [];
    local.on("outcome", (o) => outcomes.push(o));
    const build = jobs.queue("builder", 'node -e "setTimeout(()=>{},400)"');
    const id = await local.send({ developer: "Alice", command: "hello", why: "try it", askedBy: "lead" });
    // Not sent while the build runs.
    const arriving = c.next("command");
    const early = await Promise.race([arriving.then(() => "sent"), new Promise((r) => setTimeout(() => r("waiting"), 200))]);
    expect(early).toBe("waiting");
    await build.done;
    const cmd = await arriving;
    expect(cmd.commandId).toBe(id);
    // While it runs, a new build waits.
    const second = jobs.queue("builder", "node -e \"console.log('after')\"");
    await new Promise((r) => setTimeout(r, 200));
    const list = await c.request({ type: "jobs.list" }, "jobs");
    expect(list.jobs.at(-1)!.state).toBe("waiting");
    await c.request({ type: "command.decision", commandId: id, decision: "once" }, "ok");
    await c.request({ type: "command.result", commandId: id, exitCode: 0, tail: "hi", skipped: [] }, "ok");
    expect(outcomes[0]).toMatchObject({ commandId: id, state: "done" });
    expect((await second.done).tail).toBe("after");
  });

  it("a command cancelled while it waits is never sent", async () => {
    const local = commands;
    await joinAs("Alice", "owner");
    const outcomes: CommandOutcome[] = [];
    local.on("outcome", (o) => outcomes.push(o));
    const build = jobs.queue("builder", 'node -e "setTimeout(()=>{},300)"');
    const id = await local.send({ developer: "Alice", command: "hello", why: "x", askedBy: "lead" });
    local.cancel(id);
    await build.done;
    await new Promise((r) => setTimeout(r, 50));
    expect(outcomes[0]).toMatchObject({ commandId: id, state: "cancelled", error: "cancelled before it was sent" });
    expect((await jobs.queue("builder", "hello").done).tail).toBe("hi");
  });
});

describe("recommended changes (host 0003 decision 6)", () => {
  const diff = "diff --git a/mod/Sub.java b/mod/Sub.java\n--- a/mod/Sub.java\n+++ b/mod/Sub.java\n@@ -1 +1 @@\n-class Sub {}\n+class Sub { int x; }\n";

  it("receives a diff and tells the sender the outcome, now or when they're back", async () => {
    const { c, token } = await joinAs("Bob");
    const got: number[] = [];
    recs.on("received", (r) => got.push(r.id));
    const ok = await c.request({ type: "recommendation", base: "a".repeat(40), diff, note: "a field" }, "ok");
    expect(ok.ref).toBe(1);
    expect(got).toEqual([1]);
    expect(recs.info(1)).toMatchObject({ developer: "Bob", files: ["mod/Sub.java"], state: "received" });
    expect(readFileSync(recs.diffFile(1), "utf8")).toBe(diff);
    recs.decide(1, true, "good idea", "b".repeat(40));
    expect(await c.next("recommendation.outcome")).toMatchObject({ recommendationId: 1, accepted: true, commit: "b".repeat(40) });
    expect(() => recs.decide(1, false, "x")).toThrow(/already accepted/);

    await c.request({ type: "recommendation", base: "a".repeat(40), diff, note: "again" }, "ok");
    c.close();
    await c.closed;
    await new Promise((r) => setTimeout(r, 50)); // the host sees the close
    recs.decide(2, false, "already done");
    const back = await TestClient.connect(url);
    clients.push(back);
    back.hello(token);
    expect(await back.next("recommendation.outcome")).toMatchObject({ recommendationId: 2, accepted: false, reason: "already done" });
  });

  it("refuses binary files", async () => {
    const { c } = await joinAs("Bob");
    const err = await c.request({ type: "recommendation", base: "a".repeat(40), diff: "diff --git a/x.png b/x.png\nBinary files a/x.png and b/x.png differ\n", note: "pic" }, "error");
    expect(err.message).toMatch(/only text files/);
  });
});
