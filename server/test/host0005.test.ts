// Host 0005 tests: publishing the desktop app (keeps the last builds, latest.yml last), the
// download page and update files over HTTP (token rules), the welcome's codebase and app
// version, app.available after a publish, the messages history, requires with commands.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AppReleases, KEEP_BUILDS, parseLatestYml } from "../src/apps.js";
import { CommandCenter } from "../src/commands.js";
import { Desk } from "../src/desk.js";
import { Host } from "../src/host.js";
import { readShared } from "../src/shared.js";
import { Store } from "../src/store.js";
import { TestClient } from "./client.js";

const g = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

/** A fake electron-builder output folder for one version. */
function build(base: string, version: string): string {
  const dir = join(base, `release-${version}`);
  mkdirSync(dir, { recursive: true });
  const installer = `Huddle-Setup-${version}.exe`;
  writeFileSync(join(dir, installer), `installer ${version}`);
  writeFileSync(join(dir, installer + ".blockmap"), `blockmap ${version}`);
  writeFileSync(
    join(dir, "latest.yml"),
    `version: ${version}\nfiles:\n  - url: ${installer}\n    sha512: abc\n    size: 12\npath: ${installer}\nsha512: abc\nreleaseDate: '2026-12-29T20:00:00.000Z'\n`,
  );
  return dir;
}

describe("parseLatestYml", () => {
  it("reads the top-level version and path", () => {
    expect(parseLatestYml("version: 0.2.0\nfiles:\n  - url: a.exe\npath: Huddle-Setup-0.2.0.exe\n")).toEqual({ version: "0.2.0", path: "Huddle-Setup-0.2.0.exe" });
    expect(parseLatestYml("version: '1.0.0'\npath: 'x.exe'\n")).toEqual({ version: "1.0.0", path: "x.exe" });
  });
  it("refuses a file without them, or a path with folders", () => {
    expect(parseLatestYml("files: []\n")).toBeNull();
    expect(parseLatestYml("version: 1.0.0\npath: ../evil.exe\n")).toBeNull();
  });
});

describe("AppReleases.publish", () => {
  it("copies a build, keeps the last builds and drops older files", () => {
    const base = mkdtempSync(join(tmpdir(), "huddle-0005-"));
    const apps = new AppReleases(join(base, "data"));
    expect(apps.latest()).toBeNull();
    for (const v of ["0.1.0", "0.2.0", "0.3.0", "0.4.0"]) apps.publish(build(base, v));
    expect(apps.latest()!.version).toBe("0.4.0");
    expect(apps.releases().map((r) => r.version)).toEqual(["0.2.0", "0.3.0", "0.4.0"].slice(-KEEP_BUILDS));
    expect(existsSync(join(apps.dir, "Huddle-Setup-0.1.0.exe"))).toBe(false);
    expect(existsSync(join(apps.dir, "Huddle-Setup-0.2.0.exe.blockmap"))).toBe(true);
    expect(readFileSync(join(apps.dir, "latest.yml"), "utf8")).toContain("version: 0.4.0");
  });

  it("refuses a folder without a build, or with the installer missing", () => {
    const base = mkdtempSync(join(tmpdir(), "huddle-0005-"));
    const apps = new AppReleases(join(base, "data"));
    expect(() => apps.publish(join(base, "nothing"))).toThrow(/build the app first/);
    const dir = build(base, "0.1.0");
    writeFileSync(join(dir, "latest.yml"), "version: 0.1.0\npath: Missing.exe\n");
    expect(() => apps.publish(dir)).toThrow(/Missing.exe is missing/);
  });
});

let store: Store;
let host: Host;
let base: string;
let codebase: string;
let apps: AppReleases;
let desk: Desk;
let commands: CommandCenter;
let httpBase: string;
let url: string;
const clients: TestClient[] = [];

async function joinAs(name: string, role: "owner" | "developer" = "developer") {
  const { code } = store.createInvite({ name, role }, new Date());
  const c = await TestClient.connect(url);
  clients.push(c);
  c.join(code);
  const welcome = await c.next("welcome");
  return { c, token: welcome.token!, welcome };
}

beforeEach(async () => {
  base = mkdtempSync(join(tmpdir(), "huddle-0005-"));
  codebase = join(base, "MyGame");
  mkdirSync(codebase);
  g(codebase, "init", "-q", "-b", "master");
  g(codebase, "config", "user.email", "t@example.com");
  g(codebase, "config", "user.name", "t");
  writeFileSync(join(codebase, "huddle.json"), JSON.stringify({ commands: { hello: { run: "node -v" } }, requires: { java: ">=17", bad: 3 } }));
  g(codebase, "add", "-A");
  g(codebase, "commit", "-qm", "first");
  store = new Store(":memory:");
  apps = new AppReleases(join(base, "data"), { watchMs: 100 });
  desk = new Desk({ store, codebase });
  host = new Host({ store, listen: [{ host: "127.0.0.1", port: 0 }], codebase, app: apps, desk });
  commands = new CommandCenter({ store, codebase, dataDir: join(base, "data"), send: (id, m) => host.sendTo(id, m as never) });
  host.use(commands);
  const [bound] = await host.start();
  httpBase = `http://127.0.0.1:${bound!.port}`;
  url = `ws://127.0.0.1:${bound!.port}/ws`;
});

afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  await host.stop();
  store.close();
});

describe("the download page and update files", () => {
  it("answers 404 with a note until a build is published, then links the installer", async () => {
    let r = await fetch(`${httpBase}/download`);
    expect(r.status).toBe(404);
    expect(await r.text()).toContain("publish-app");
    apps.publish(build(base, "0.2.0"));
    r = await fetch(`${httpBase}/download`);
    expect(r.status).toBe(200);
    const html = await r.text();
    expect(html).toContain("Huddle for MyGame");
    expect(html).toContain('href="/app/Huddle-Setup-0.2.0.exe"');
    expect(html).toContain("Run anyway");
  });

  it("serves the installer without login, latest.yml only with a token, nothing else", async () => {
    apps.publish(build(base, "0.2.0"));
    const { token } = await joinAs("Adrian");
    const installer = await fetch(`${httpBase}/app/Huddle-Setup-0.2.0.exe`);
    expect(installer.status).toBe(200);
    expect(await installer.text()).toBe("installer 0.2.0");
    expect((await fetch(`${httpBase}/app/latest.yml`)).status).toBe(401);
    expect((await fetch(`${httpBase}/app/latest.yml`, { headers: { Authorization: "Bearer nope" } })).status).toBe(401);
    const yml = await fetch(`${httpBase}/app/latest.yml`, { headers: { Authorization: `Bearer ${token}` } });
    expect(yml.status).toBe(200);
    expect(await yml.text()).toContain("version: 0.2.0");
    expect((await fetch(`${httpBase}/app/releases.json`)).status).toBe(404);
    expect((await fetch(`${httpBase}/app/..%2Fhuddle.db`)).status).toBe(404);
    expect((await fetch(`${httpBase}/app/Huddle-Setup-0.2.0.exe`, { method: "POST" })).status).toBe(405);
  });
});

describe("the welcome and app.available", () => {
  it("names the codebase, and the newest app once one is published", async () => {
    const first = await joinAs("Puya", "owner");
    expect(first.welcome.codebase).toBe("MyGame");
    expect(first.welcome.app).toBeUndefined();
    apps.publish(build(base, "0.3.0"));
    const announced = await first.c.next("app.available");
    expect(announced.version).toBe("0.3.0");
    const second = await joinAs("Adrian");
    expect(second.welcome.app).toEqual({ version: "0.3.0" });
    expect(second.welcome.requires).toEqual({ java: ">=17" });
  });
});

describe("messages.history", () => {
  it("returns your own messages and clarifications with their replies, oldest first", async () => {
    const { c } = await joinAs("Adrian");
    const other = await joinAs("Puya", "owner");
    await c.request({ type: "lead.message", text: "Where is the plan?" }, "ok");
    await other.c.request({ type: "lead.message", text: "Not Adrian's" }, "ok");
    const mine = store.messageHistory(store.developerByName("Adrian")!.id)[0]!;
    desk.replyMessage(mine.ref, "In features/README.md");
    await c.next("lead.reply");
    desk.ask({ topic: "general", text: "Which colour?", options: ["Red (Recommended)", "Blue"] });
    const batch = await c.request({ type: "batch.request" }, "batch");
    await c.request({ type: "question.clarify", batchId: batch.batchId, questionId: batch.questions[0]!.id, text: "For what?" }, "ok");
    const history = await c.request({ type: "messages.history" }, "messages");
    expect(history.entries.map((e) => [e.kind, e.text, e.reply])).toEqual([
      ["message", "Where is the plan?", "In features/README.md"],
      ["clarification", "For what?", null],
    ]);
    expect(history.entries[1]!.question).toBe("Which colour?");
  });
});

describe("requires", () => {
  it("is read from huddle.json (strings only) and sent with each command", async () => {
    expect(readShared(codebase).requires).toEqual({ java: ">=17" });
    const { c } = await joinAs("Adrian");
    await commands.send({ developer: "Adrian", command: "hello", why: "test", askedBy: "owner" });
    const cmd = await c.next("command");
    expect(cmd.requires).toEqual({ java: ">=17" });
  });
});
