import { describe, expect, it } from "vitest";
import { checkVersion, parseClientMessage, parseHostMessage, PROTOCOL_VERSION } from "../src/index.js";

const client = { name: "huddle-client", version: "0.1.0" };
const now = new Date().toISOString();

// One valid example of every message type (host 0001 decision 14).
const clientMessages = [
  { type: "hello", id: "1", version: PROTOCOL_VERSION, token: "t", client },
  { type: "join", id: "2", version: PROTOCOL_VERSION, code: "ABCD-EFGH", client },
  { type: "invite.create", id: "3", name: "Adrian", role: "developer" },
  { type: "invite.create", id: "4", forDeveloper: "Adrian" },
  { type: "developer.revoke", id: "5", developer: "Adrian" },
  { type: "developers.list", id: "6" },
  { type: "state.reply", id: "7", replyTo: "q", state: { commit: "abc" } },
  { type: "state.reply", id: "8", replyTo: "q", error: "no clone yet" },
];

const status = { state: "running", online: [{ name: "Puya", role: "owner" }] };
const hostMessages = [
  { type: "welcome", id: "1", replyTo: "a", developer: { name: "Puya", role: "owner" }, status, restore: {} },
  { type: "welcome", id: "2", replyTo: "a", developer: { name: "Adrian", role: "developer" }, token: "t", status, restore: { batch: null } },
  { type: "refused", id: "3", reason: "version_mismatch", message: "update", hostVersion: "1.0", update: "client" },
  { type: "status", id: "4", ...status },
  { type: "status", id: "5", state: "paused", reason: "usage limit", online: [] },
  { type: "invite.code", id: "6", replyTo: "a", code: "ABCD-EFGH", developer: "Adrian", role: "developer", newDevice: false, expiresAt: now },
  { type: "developers", id: "7", replyTo: "a", developers: [{ name: "Puya", role: "owner", createdAt: now, lastSeenAt: null, online: true, revoked: false }] },
  { type: "state.query", id: "8", what: "client" },
  { type: "ok", id: "9", replyTo: "a" },
  { type: "error", id: "10", code: "not_allowed", message: "no" },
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
