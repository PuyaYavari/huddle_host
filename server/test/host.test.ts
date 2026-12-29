import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Host } from "../src/host.js";
import { isAllowedRemote, isTailscale } from "../src/net.js";
import { Store } from "../src/store.js";
import { TestClient } from "./client.js";

let store: Store;
let host: Host;
let url: string;
const clients: TestClient[] = [];

async function startHost(opts: Partial<ConstructorParameters<typeof Host>[0]> = {}) {
  host = new Host({ store, listen: [{ host: "127.0.0.1", port: 0 }], ...opts });
  const [bound] = await host.start();
  url = `ws://127.0.0.1:${bound!.port}/ws`;
}

async function client(opts?: { autoPong?: boolean }) {
  const c = await TestClient.connect(url, opts);
  clients.push(c);
  return c;
}

/** Joins with a fresh invite; returns the connected client and its token. */
async function joinAs(name: string, role: "owner" | "developer" = "developer") {
  const { code } = store.createInvite({ name, role }, new Date());
  const c = await client();
  c.join(code);
  const welcome = await c.next("welcome");
  return { c, token: welcome.token!, welcome };
}

beforeEach(async () => {
  store = new Store(":memory:");
  await startHost();
});

afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  await host.stop();
  store.close();
});

describe("joining and signing in", () => {
  it("joins with a one-time code, gets a token, and signs in with it later", async () => {
    const { c, token, welcome } = await joinAs("Puya", "owner");
    expect(welcome.developer).toEqual({ name: "Puya", role: "owner" });
    expect(token).toMatch(/^[\w-]{40,}$/);
    expect(welcome.status.online).toEqual([{ name: "Puya", role: "owner" }]);
    c.close();
    await c.closed;

    const again = await client();
    again.hello(token);
    const w2 = await again.next("welcome");
    expect(w2.token).toBeUndefined();
    expect(w2.developer.name).toBe("Puya");
  });

  it("refuses a used, unknown or expired code", async () => {
    const { code } = store.createInvite({ name: "Adrian", role: "developer" }, new Date());
    await joinAs("Puya", "owner");
    const a = await client();
    a.join(code.toLowerCase().replace("-", " ")); // typed loosely: still fine
    await a.next("welcome");

    const b = await client();
    b.join(code);
    expect((await b.next("refused")).reason).toBe("bad_code");

    const c = await client();
    c.join("ZZZZ-ZZZZ");
    expect((await c.next("refused")).reason).toBe("bad_code");

    const old = store.createInvite({ name: "Late", role: "developer" }, new Date(Date.now() - 25 * 3600_000));
    const d = await client();
    d.join(old.code);
    expect((await d.next("refused")).reason).toBe("expired_code");
  });

  it("limits wrong codes per address", async () => {
    await host.stop();
    await startHost({ maxFailedJoins: 2 });
    for (let i = 0; i < 2; i++) {
      const c = await client();
      c.join("ZZZZ-ZZZZ");
      expect((await c.next("refused")).reason).toBe("bad_code");
    }
    const { code } = store.createInvite({ name: "Adrian", role: "developer" }, new Date());
    const c = await client();
    c.join(code);
    expect((await c.next("refused")).reason).toBe("too_many_attempts");
  });

  it("refuses an unknown token", async () => {
    const c = await client();
    c.hello("not-a-token");
    expect((await c.next("refused")).reason).toBe("bad_token");
    expect((await c.closed).code).toBe(4000);
  });

  it("refuses a different major version and says which side to update", async () => {
    const c = await client();
    c.hello("x", "0.9");
    const r = await c.next("refused");
    expect(r).toMatchObject({ reason: "version_mismatch", update: "client", hostVersion: "1.0" });

    const d = await client();
    d.join("x", "2.0");
    expect(await d.next("refused")).toMatchObject({ reason: "version_mismatch", update: "host" });
  });

  it("accepts a newer minor version", async () => {
    const { token } = await joinAs("Puya", "owner");
    const c = await client();
    c.hello(token, "1.7");
    await c.next("welcome");
  });

  it("refuses when the first message isn't hello or join, or never comes", async () => {
    const c = await client();
    c.send({ type: "developers.list" });
    expect((await c.next("refused")).reason).toBe("bad_message");

    await host.stop();
    await startHost({ helloTimeoutMs: 100 });
    const d = await client();
    expect((await d.next("refused")).reason).toBe("timeout");
  });
});

describe("one device per developer", () => {
  it("a second connection with the same token replaces the first", async () => {
    const { c, token } = await joinAs("Adrian");
    const second = await client();
    second.hello(token);
    await second.next("welcome");
    expect((await c.next("refused")).reason).toBe("duplicate");
    expect(host.onlineDevelopers().map((d) => d.name)).toEqual(["Adrian"]);
  });

  it("a new-device invite gives a new token and signs the old device out", async () => {
    const { c: oldDevice, token: oldToken } = await joinAs("Adrian");
    const { code } = store.createInvite({ forDeveloper: "Adrian" }, new Date());
    const newDevice = await client();
    newDevice.join(code);
    const w = await newDevice.next("welcome");
    expect(w.token).not.toBe(oldToken);
    expect((await oldDevice.next("refused")).reason).toBe("replaced");

    const retry = await client();
    retry.hello(oldToken);
    expect((await retry.next("refused")).reason).toBe("replaced");
  });
});

describe("owner actions", () => {
  it("the owner invites, lists and revokes; a revoked developer is cut off", async () => {
    const { c: owner } = await joinAs("Puya", "owner");
    const invite = await owner.request({ type: "invite.create", name: "Adrian" }, "invite.code");
    expect(invite).toMatchObject({ developer: "Adrian", role: "developer", newDevice: false });
    expect(invite.code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);

    const adrian = await client();
    adrian.join(invite.code);
    const { token } = await adrian.next("welcome");
    await owner.next("status", (s) => s.online.length === 2);

    const list = await owner.request({ type: "developers.list" }, "developers");
    expect(list.developers.map((d) => [d.name, d.online])).toEqual([["Puya", true], ["Adrian", true]]);

    await owner.request({ type: "developer.revoke", developer: "Adrian" }, "ok");
    expect((await adrian.next("refused")).reason).toBe("revoked");
    await owner.next("status", (s) => s.online.length === 1);

    const again = await client();
    again.hello(token);
    expect((await again.next("refused")).reason).toBe("revoked");

    // A new-device invite lets a revoked developer back in.
    const back = await owner.request({ type: "invite.create", forDeveloper: "Adrian" }, "invite.code");
    const returning = await client();
    returning.join(back.code);
    await returning.next("welcome");
  });

  it("refuses owner actions from developers, a second owner, duplicates and revoking the owner", async () => {
    const { c: owner } = await joinAs("Puya", "owner");
    const { c: dev } = await joinAs("Adrian");
    expect(await dev.request({ type: "invite.create", name: "Eve" }, "error")).toMatchObject({ code: "not_allowed" });
    expect(await dev.request({ type: "developers.list" }, "error")).toMatchObject({ code: "not_allowed" });
    expect(await owner.request({ type: "invite.create", name: "Boss", role: "owner" }, "error")).toMatchObject({ code: "conflict" });
    expect(await owner.request({ type: "invite.create", name: "adrian" }, "error")).toMatchObject({ code: "conflict" });
    expect(await owner.request({ type: "invite.create", forDeveloper: "Nobody" }, "error")).toMatchObject({ code: "not_found" });
    expect(await owner.request({ type: "developer.revoke", developer: "Puya" }, "error")).toMatchObject({ code: "not_allowed" });
  });

  it("answers bad and unknown messages after sign-in with an error, keeping the connection", async () => {
    const { c } = await joinAs("Puya", "owner");
    expect(await c.request({ type: "developer.revoke" }, "error")).toMatchObject({ code: "bad_message" });
    expect(await c.request({ type: "teleport" }, "error")).toMatchObject({ code: "unknown_type" });
    await c.request({ type: "developers.list" }, "developers");
  });
});

describe("status, restore and state queries", () => {
  it("tells everyone who is online and when the host pauses", async () => {
    const { c: owner } = await joinAs("Puya", "owner");
    const { c: dev } = await joinAs("Adrian");
    await owner.next("status", (s) => s.online.some((d) => d.name === "Adrian"));
    host.setState("paused", "usage limit reached");
    expect(await dev.next("status", (s) => s.state === "paused")).toMatchObject({ reason: "usage limit reached" });
    dev.close();
    await owner.next("status", (s) => s.online.length === 1 && s.state === "paused");
  });

  it("sends what later features restore after a reconnect", async () => {
    await host.stop();
    await startHost({ restore: (d) => ({ batch: { for: d.name } }) });
    const { welcome } = await joinAs("Adrian");
    expect(welcome.restore).toEqual({ batch: { for: "Adrian" } });
  });

  it("asks a client about its state instead of storing it", async () => {
    const { c } = await joinAs("Adrian");
    const answer = host.query("adrian", "client");
    const q = await c.next("state.query");
    expect(q.what).toBe("client");
    c.send({ type: "state.reply", replyTo: q.id, state: { version: "0.1.0" } });
    expect(await answer).toEqual({ version: "0.1.0" });

    const failing = host.query("Adrian", "checkout");
    const q2 = await c.next("state.query");
    c.send({ type: "state.reply", replyTo: q2.id, error: "no clone yet" });
    await expect(failing).rejects.toThrow("no clone yet");
    await expect(host.query("Nobody", "client")).rejects.toThrow("not connected");
  });
});

describe("heartbeat", () => {
  it("drops a connection that stops answering pings and marks the developer offline", async () => {
    await host.stop();
    await startHost({ heartbeatMs: 50, deadAfterMs: 200 });
    const { c: owner } = await joinAs("Puya", "owner");
    const silent = await client({ autoPong: false });
    const { code } = store.createInvite({ name: "Adrian", role: "developer" }, new Date());
    silent.join(code);
    await silent.next("welcome");
    const offline = new Promise((r) => host.once("offline", r));
    await silent.closed;
    await offline;
    await owner.next("status", (s) => s.online.length === 1);
    // The owner keeps answering pings and stays.
    expect(host.onlineDevelopers().map((d) => d.name)).toEqual(["Puya"]);
    const seen = store.developerByName("Adrian")!.lastSeenAt;
    expect(seen).not.toBeNull();
  });
});

describe("network", () => {
  it("lets only Tailscale and localhost in", () => {
    expect(isAllowedRemote("127.0.0.1")).toBe(true);
    expect(isAllowedRemote("::1")).toBe(true);
    expect(isAllowedRemote("::ffff:127.0.0.1")).toBe(true);
    expect(isAllowedRemote("100.101.102.103")).toBe(true);
    expect(isAllowedRemote("fd7a:115c:a1e0::1")).toBe(true);
    expect(isAllowedRemote("192.168.1.10")).toBe(false);
    expect(isAllowedRemote("100.63.0.1")).toBe(false);
    expect(isAllowedRemote("100.128.0.1")).toBe(false);
    expect(isAllowedRemote(undefined)).toBe(false);
    expect(isTailscale("8.8.8.8")).toBe(false);
  });
});
