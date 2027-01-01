// Host 0007 Behind the hub: passes instead of tokens, people keyed by the hub's id, the hub's
// disconnects and badges, git with a pass, and the --hub process: init, ready, state, a
// careful stop.
import { PASS_HEADER, PASS_LIFETIME_MS, signPass, verifyPass, HostToHub, type Pass } from "@huddle/protocol";
import { execFileSync, fork, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Desk } from "../src/desk.js";
import { BuildQueue } from "../src/jobs.js";
import { Host } from "../src/host.js";
import { Store } from "../src/store.js";
import { TestClient } from "./client.js";

const key = randomBytes(32);
const pass = (p: Partial<Pass> & { hubId: number; name: string }): string =>
  signPass({ role: "developer", exp: Date.now() + PASS_LIFETIME_MS, ...p }, key);

describe("the pass (hub 0001 decision 2)", () => {
  it("verifies a signed pass, and refuses a changed, wrongly signed or expired one", () => {
    const p: Pass = { hubId: 3, name: "Adrian", role: "developer", exp: Date.now() + 1000 };
    const s = signPass(p, key);
    expect(verifyPass(s, key)).toEqual(p);
    const [body, sig] = s.split(".");
    const forged = Buffer.from(JSON.stringify({ ...p, role: "owner" })).toString("base64url");
    expect(verifyPass(`${forged}.${sig}`, key)).toBeNull();
    expect(verifyPass(`${body}.${sig}`, randomBytes(32))).toBeNull();
    expect(verifyPass(s, key, Date.now() + 5000)).toBeNull();
    expect(verifyPass(undefined, key)).toBeNull();
    expect(verifyPass("nonsense", key)).toBeNull();
  });
});

let store: Store;
let host: Host;
let desk: Desk;
let port: number;
let codebase: string;
const clients: TestClient[] = [];

async function connect(header?: string) {
  const c = await TestClient.connect(`ws://127.0.0.1:${port}/ws`, header ? { headers: { [PASS_HEADER]: header } } : {});
  clients.push(c);
  return c;
}

beforeEach(async () => {
  store = new Store(":memory:");
  codebase = mkdtempSync(join(tmpdir(), "huddle-h7-"));
  desk = new Desk({ store, codebase });
  host = new Host({ store, listen: [{ host: "127.0.0.1", port: 0 }], desk, codebase, hubKey: key });
  port = (await host.start())[0]!.port;
});

afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  await host.stop();
  store.close();
});

describe("a host behind the hub (host 0007)", () => {
  it("refuses a connection without a valid pass", async () => {
    await expect(connect()).rejects.toThrow(/401/);
    await expect(connect(pass({ hubId: 1, name: "X", exp: Date.now() - 1 }))).rejects.toThrow(/401/);
  });

  it("signs in whoever the pass names, whatever the token, keyed by the hub's id", async () => {
    const c = await connect(pass({ hubId: 7, name: "Adrian" }));
    c.hello("anything");
    const w = await c.next("welcome");
    expect(w.developer).toEqual({ name: "Adrian", role: "developer" });
    const d = store.developers().find((x) => x.name === "Adrian")!;
    expect(store.hubIdOf(d.id)).toBe(7);
    c.close();
    await c.closed;
    // Renamed and made owner at the hub: same row.
    const again = await connect(pass({ hubId: 7, name: "Adi", role: "owner" }));
    again.hello("x");
    expect((await again.next("welcome")).developer).toEqual({ name: "Adi", role: "owner" });
    expect(store.developers()).toHaveLength(1);
  });

  it("links an adopted host's existing developer by name (hub 0001 decision 6)", async () => {
    const { code } = store.createInvite({ name: "Puya", role: "owner" }, new Date());
    const r = store.redeemInvite(code, new Date());
    if (!r.ok) throw new Error();
    const id = desk.ask({ topic: "general", text: "Kept for Puya?", options: ["A", "B"] });
    expect(id).toBeGreaterThan(0);
    const c = await connect(pass({ hubId: 1, name: "puya", role: "owner" }));
    c.hello("x");
    await c.next("welcome");
    expect(store.hubIdOf(r.developer.id)).toBe(1);
    expect(store.developers()).toHaveLength(1);
  });

  it("leaves joins, invites and revokes to the hub", async () => {
    const j = await connect(pass({ hubId: 2, name: "New" }));
    j.join("ABCD-EFGH");
    expect((await j.next("refused")).message).toMatch(/join at the hub/);
    const o = await connect(pass({ hubId: 1, name: "Puya", role: "owner" }));
    o.hello("x");
    await o.next("welcome");
    expect((await o.request({ type: "invite.create", name: "Z", role: "developer" }, "error")).message).toMatch(/at the hub/);
    expect((await o.request({ type: "developer.revoke", developer: "Puya" }, "error")).message).toMatch(/at the hub/);
  });

  it("closes a person's connection when the hub says so, and reports who is here and what waits", async () => {
    desk.ask({ topic: "general", text: "Q1?", options: ["A", "B"] });
    const a = await connect(pass({ hubId: 4, name: "Adrian" }));
    a.hello("x");
    await a.next("welcome");
    const s = host.hubState();
    expect(s.connected).toEqual([4]);
    expect(s.waiting).toEqual([{ hubId: 4, questions: 1 }]);
    host.disconnectHub(4, "your access to this project was removed");
    const refused = await a.next("refused");
    expect(refused.reason).toBe("revoked");
    expect(refused.message).toMatch(/access/);
    await a.closed;
    expect(host.hubState().connected).toEqual([]);
  });

  it("uses the pass for the local flag: the hub's own computer gets the codebase itself", async () => {
    const c = await connect(pass({ hubId: 1, name: "Puya", role: "owner", local: true }));
    c.hello("x");
    expect((await c.next("welcome")).local).toEqual({ codebase });
    const r = await connect(pass({ hubId: 2, name: "Adrian" }));
    r.hello("x");
    expect((await r.next("welcome")).local).toBeUndefined();
  });

  it("serves the clone over git with the hub's pass", async () => {
    execFileSync("git", ["init", "-q", "-b", "master"], { cwd: codebase });
    writeFileSync(join(codebase, "a.txt"), "hi\n");
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "add", "."], { cwd: codebase });
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "one"], { cwd: codebase });
    const url = `http://127.0.0.1:${port}/git/root/info/refs?service=git-upload-pack`;
    const auth = `Basic ${Buffer.from("x:hubtoken").toString("base64")}`;
    expect((await fetch(url, { headers: { authorization: auth } })).status).toBe(401);
    const ok = await fetch(url, { headers: { authorization: auth, [PASS_HEADER]: pass({ hubId: 2, name: "Adrian" }) } });
    expect(ok.status).toBe(200);
  });
});

describe("the build queue finishing before a stop (host 0007 decision 1)", () => {
  it("lets the running job end, starts no new one, and keeps the waiting one", async () => {
    const data = mkdtempSync(join(tmpdir(), "huddle-h7jobs-"));
    const jobs = new BuildQueue({ store, codebase, dataDir: data });
    const first = jobs.queue("lead", `node -e "setTimeout(() => {}, 300)"`);
    const second = jobs.queue("lead", `node -e "0"`);
    expect(jobs.busy).toBe(true);
    let finished = false;
    const f = jobs.finish().then(() => (finished = true));
    await new Promise((r) => setTimeout(r, 50));
    expect(finished).toBe(false);
    expect((await first.done).state).toBe("done");
    await f;
    expect(jobs.busy).toBe(false);
    expect(jobs.list().find((j) => j.id === second.jobId)!.state).toBe("waiting");
  });
});

describe("huddle-host start --hub (host 0007)", () => {
  const cli = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "cli.js");
  let child: ChildProcess | null = null;
  afterEach(() => {
    if (child && child.exitCode === null) child.kill();
    child = null;
  });

  it("waits for init, listens on localhost, reports its state, and stops carefully when asked", async () => {
    const dir = mkdtempSync(join(tmpdir(), "huddle-h7cli-"));
    const data = mkdtempSync(join(tmpdir(), "huddle-h7data-"));
    const got: HostToHub[] = [];
    const waitFor = (type: HostToHub["type"], ms = 10_000) =>
      new Promise<HostToHub>((resolve, reject) => {
        const have = got.find((m) => m.type === type);
        if (have) return resolve(have);
        const t = setTimeout(() => reject(new Error(`no ${type}`)), ms);
        child!.on("message", (m) => {
          const p = HostToHub.safeParse(m);
          if (p.success && p.data.type === type) {
            clearTimeout(t);
            resolve(p.data);
          }
        });
      });
    child = fork(cli, ["start", "--hub", "--codebase", dir, "--data", data, "--port", "0"], { stdio: ["ignore", "ignore", "pipe", "ipc"] });
    child.on("message", (m) => {
      const p = HostToHub.safeParse(m);
      if (p.success) got.push(p.data);
    });
    child.send({ type: "init", key: key.toString("base64"), projectId: "test", settings: { builder: true } });
    const ready = (await waitFor("ready")) as Extract<HostToHub, { type: "ready" }>;
    const c = await TestClient.connect(`ws://127.0.0.1:${ready.port}/ws`, { headers: { [PASS_HEADER]: pass({ hubId: 9, name: "Puya", role: "owner" }) } });
    c.hello("x");
    await c.next("welcome");
    const state = (await new Promise<HostToHub>((resolve) => {
      const look = () => {
        const s = got.filter((m) => m.type === "state").at(-1) as Extract<HostToHub, { type: "state" }> | undefined;
        if (s && s.connected.includes(9)) return resolve(s);
        setTimeout(look, 50);
      };
      look();
    })) as Extract<HostToHub, { type: "state" }>;
    expect(state.busy).toBe(false);
    const exited = new Promise<number | null>((r) => child!.once("exit", (code) => r(code)));
    child.send({ type: "stop" });
    const status = await c.next("status", (m) => m.state === "stopping");
    expect(status.reason).toMatch(/finishing the current work/);
    expect(await waitFor("stopping")).toEqual({ type: "stopping", waitingFor: [] });
    expect(await exited).toBe(0);
    c.close();
  }, 30_000);
});
