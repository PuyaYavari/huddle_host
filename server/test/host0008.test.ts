// Host 0008 PC-only work: the device of each connection (from the hub's pass), questions that need
// a PC kept out of phone batches and handed on after the hand-on time, the batch following its
// person to the phone, commands held until the person is on a PC, and the waitingForPc status.
import { PASS_HEADER, PASS_LIFETIME_MS, signPass, type Pass } from "@huddle/protocol";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CommandCenter } from "../src/commands.js";
import { Desk } from "../src/desk.js";
import { Host } from "../src/host.js";
import { Store } from "../src/store.js";
import { TestClient } from "./client.js";

const key = randomBytes(32);
const pass = (p: Partial<Pass> & { hubId: number; name: string }): string =>
  signPass({ role: "developer", exp: Date.now() + PASS_LIFETIME_MS, ...p }, key);

let store: Store;
let host: Host;
let desk: Desk;
let commands: CommandCenter;
let port: number;
let codebase: string;
let clock = Date.now();
const clients: TestClient[] = [];

async function signIn(hubId: number, name: string, device?: "pc" | "phone") {
  const c = await TestClient.connect(`ws://127.0.0.1:${port}/ws`, { headers: { [PASS_HEADER]: pass({ hubId, name, ...(device ? { device } : {}) }) } });
  clients.push(c);
  c.hello("x");
  const welcome = await c.next("welcome");
  return { c, welcome };
}

const devId = (name: string) => store.developers().find((d) => d.name === name)!.id;

function ask(text: string, extra: Record<string, unknown> = {}): number {
  const id = desk.ask({ topic: "general", text, options: ["Yes", "No"], createdBy: "lead", ...extra });
  return id;
}

beforeEach(async () => {
  clock = Date.now();
  store = new Store(":memory:");
  codebase = mkdtempSync(join(tmpdir(), "huddle-h8-"));
  const g = (...args: string[]) => execFileSync("git", args, { cwd: codebase, encoding: "utf8" });
  g("init", "-q", "-b", "master");
  g("config", "user.email", "t@example.com");
  g("config", "user.name", "t");
  writeFileSync(join(codebase, "huddle.json"), JSON.stringify({ commands: { "run-game": { run: "echo game" } } }));
  g("add", "-A");
  g("commit", "-qm", "init");
  desk = new Desk({ store, codebase, handOnMs: 60_000, now: () => new Date(clock) });
  host = new Host({ store, listen: [{ host: "127.0.0.1", port: 0 }], desk, codebase, hubKey: key });
  const send = (id: number, m: Record<string, unknown> & { type: string }) => host.sendTo(id, m as never);
  commands = new CommandCenter({ store, codebase, dataDir: codebase, send, deviceOf: (id) => host.deviceOf(id) });
  host.use(commands);
  // As the CLI wires it (host 0008 decisions 4, 6).
  host.setWaitingForPc((id) => [
    ...commands.heldFor(id).map((c) => ({ kind: "command" as const, title: c.what, reason: c.why, since: c.since, yours: true })),
    ...desk.waitingForPc(id).map((q) => ({ kind: "question" as const, title: q.title, reason: q.reason, since: q.since, yours: q.yours })),
  ]);
  host.on("online", (d) => {
    if (host.deviceOf(d.id) === "pc") commands.releaseFor(d.id);
    host.refreshStatus();
  });
  commands.on("held", () => host.refreshStatus());
  port = (await host.start())[0]!.port;
});

afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  await host.stop();
  store.close();
});

describe("PC-only work (host 0008)", () => {
  it("knows each connection's device from the pass and shows it in the online list", async () => {
    const puya = await signIn(1, "Puya", "pc");
    await signIn(2, "Adrian", "phone");
    expect(host.deviceOf(devId("Adrian"))).toBe("phone");
    expect(host.deviceOf(devId("Puya"))).toBe("pc");
    const s = await puya.c.next("status", (m) => m.online.length === 2);
    expect(s.online).toEqual(expect.arrayContaining([{ name: "Adrian", role: "developer", device: "phone" }, { name: "Puya", role: "developer", device: "pc" }]));
  });

  it("keeps questions that need a PC out of a phone's batch and lists them as waiting for the PC", async () => {
    ask("Does the pottery wheel spin?", { needsPc: "run the game and check the pottery wheel" });
    ask("Which name do you prefer?");
    const phone = await signIn(2, "Adrian", "phone");
    expect(phone.welcome.status.waitingForPc).toEqual([
      expect.objectContaining({ kind: "question", title: "Does the pottery wheel spin?", reason: "run the game and check the pottery wheel", yours: false }),
    ]);
    const b = await phone.c.request({ type: "batch.request" }, "batch");
    expect(b.questions.map((q) => q.text)).toEqual(["Which name do you prefer?"]);
    phone.c.close();
    await phone.c.closed;
    // On the PC the same person gets it.
    const pc = await signIn(2, "Adrian", "pc");
    const restored = await pc.c.next("batch");
    expect(restored.questions.map((q) => q.text)).toEqual(["Which name do you prefer?"]);
    expect(desk.waitingForPc(devId("Adrian"))).toHaveLength(1);
  });

  it("lets the batch follow its person to the phone without the PC questions, kept for them, then handed on", async () => {
    ask("Does the pottery wheel spin?", { needsPc: "run the game", group: "g" });
    ask("Which name do you prefer?", { group: "g" });
    const pc = await signIn(2, "Adrian", "pc");
    const b = await pc.c.request({ type: "batch.request" }, "batch");
    expect(b.questions).toHaveLength(2);
    pc.c.close();
    await pc.c.closed;
    const phone = await signIn(2, "Adrian", "phone");
    const restored = await phone.c.next("batch");
    expect(restored.questions.map((q) => q.text)).toEqual(["Which name do you prefer?"]);
    expect(phone.welcome.status.waitingForPc).toBeUndefined(); // computed before the batch was pruned
    expect(desk.waitingForPc(devId("Adrian"))).toEqual([expect.objectContaining({ title: "Does the pottery wheel spin?", yours: true })]);
    // Puya on a PC doesn't get it while it's kept for Adrian ...
    const puya = await signIn(1, "Puya", "pc");
    await puya.c.request({ type: "batch.request" }, "batch.none");
    // ... until the hand-on time passes with Adrian still on his phone.
    clock += 61_000;
    desk.sweep();
    const handed = await puya.c.request({ type: "batch.request" }, "batch");
    // (His unanswered phone batch is handed on too, as any batch is after the hand-on time.)
    expect(handed.questions.map((q) => q.text)).toContain("Does the pottery wheel spin?");
  });

  it("refreshes the status when the lead asks a question that needs a PC, so the phone's list is current", async () => {
    const phone = await signIn(3, "Adrian", "phone");
    ask("Does the pottery wheel spin?", { needsPc: "run the game" });
    const s = await phone.c.next("status", (m) => (m.waitingForPc ?? []).length > 0);
    expect(s.waitingForPc).toEqual([expect.objectContaining({ kind: "question", title: "Does the pottery wheel spin?", reason: "run the game" })]);
  });

  it("holds a command for someone on the phone and sends it when they're on a PC", async () => {
    const phone = await signIn(2, "Adrian", "phone");
    const id = await commands.send({ developer: "Adrian", command: "run-game", why: "try the pottery wheel", askedBy: "lead" });
    expect(commands.isHeld(id)).toBe(true);
    const s = await phone.c.next("status", (m) => (m.waitingForPc ?? []).length > 0);
    expect(s.waitingForPc).toEqual([expect.objectContaining({ kind: "command", title: "run-game", reason: "try the pottery wheel", yours: true })]);
    expect(phone.c.received.some((m) => m.type === "command")).toBe(false);
    phone.c.close();
    await phone.c.closed;
    const pc = await signIn(2, "Adrian", "pc");
    const cmd = await pc.c.next("command");
    expect(cmd).toMatchObject({ commandId: id, name: "run-game", why: "try the pottery wheel" });
    expect(commands.isHeld(id)).toBe(false);
    expect(commands.heldFor(devId("Adrian"))).toEqual([]);
  });

  it("keeps held commands across a restart, and cancels one that waits without sending it", async () => {
    await signIn(2, "Adrian", "phone");
    const a = await commands.send({ developer: "Adrian", command: "run-game", why: "one", askedBy: "lead" });
    const b = await commands.send({ developer: "Adrian", command: "run-game", why: "two", askedBy: "lead" });
    // A new command center on the same store, as after a restart: held ones aren't marked lost.
    const again = new CommandCenter({ store, codebase, dataDir: codebase, send: () => true });
    expect(again.heldFor(devId("Adrian")).map((c) => c.commandId)).toEqual([a, b]);
    const outcomes: string[] = [];
    again.on("outcome", (o) => outcomes.push(`${o.commandId}:${o.state}`));
    again.cancel(a);
    expect(outcomes).toEqual([`${a}:cancelled`]);
    expect(again.heldFor(devId("Adrian")).map((c) => c.commandId)).toEqual([b]);
  });
});
