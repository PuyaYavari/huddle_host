// The Huddle protocol: every message between a host and its clients, as zod schemas.
// Decisions: host feature 0001 (JSON messages with typed, versioned schemas; the major
// version must match, minor versions stay compatible). Later features add their own
// message types and fields here (host 0001 decision 12).
import { randomUUID } from "node:crypto";
import { z } from "zod";

/** "major.minor". A different major refuses the connection; a newer minor only adds. */
export const PROTOCOL_VERSION = "1.0";

/** The host checks a client's version when it says hello or joins (decision 7). */
export function checkVersion(
  clientVersion: string,
  hostVersion: string = PROTOCOL_VERSION,
): { ok: true } | { ok: false; update: "client" | "host" } {
  const major = (v: string) => Number.parseInt(v.split(".")[0] ?? "", 10);
  const c = major(clientVersion);
  const h = major(hostVersion);
  if (Number.isNaN(c) || c < h) return { ok: false, update: "client" };
  if (c > h) return { ok: false, update: "host" };
  return { ok: true };
}

export function newId(): string {
  return randomUUID();
}

// ---- building blocks -------------------------------------------------------

const id = z.string().min(1).max(64);
const replyTo = id;
export const Role = z.enum(["owner", "developer"]);
export type Role = z.infer<typeof Role>;
/** Developer names are how people see each other; unique per host, case-insensitive. */
export const DeveloperName = z.string().trim().min(1).max(40);
const ClientInfo = z.object({ name: z.string().max(40), version: z.string().max(40) });
const Version = z.string().regex(/^\d+\.\d+$/);

export const HostState = z.enum(["running", "paused", "shutting_down"]);
export const OnlineDeveloper = z.object({ name: DeveloperName, role: Role });

// ---- client → host ----------------------------------------------------------

export const Hello = z.object({
  type: z.literal("hello"),
  id,
  version: Version,
  token: z.string().min(1).max(200),
  client: ClientInfo,
});

export const Join = z.object({
  type: z.literal("join"),
  id,
  version: Version,
  code: z.string().min(1).max(40),
  client: ClientInfo,
});

/** Owner only: a code for a new developer (name, role) or a new device of an existing one. */
export const InviteCreate = z
  .object({
    type: z.literal("invite.create"),
    id,
    name: DeveloperName.optional(),
    role: Role.optional(),
    forDeveloper: DeveloperName.optional(),
  })
  .refine((m) => (m.name === undefined) !== (m.forDeveloper === undefined), {
    message: "give either name (a new developer) or forDeveloper (a new device)",
  });

export const DeveloperRevoke = z.object({ type: z.literal("developer.revoke"), id, developer: DeveloperName });

export const DevelopersList = z.object({ type: z.literal("developers.list"), id });

/** The answer to a host's state query; the host stores no client state, it asks (product decision 22). */
export const StateReply = z.object({
  type: z.literal("state.reply"),
  id,
  replyTo,
  state: z.record(z.string(), z.unknown()).optional(),
  error: z.string().max(500).optional(),
});

export const ClientMessage = z.discriminatedUnion("type", [
  Hello,
  Join,
  InviteCreate,
  DeveloperRevoke,
  DevelopersList,
  StateReply,
]);
export type ClientMessage = z.infer<typeof ClientMessage>;

// ---- host → client ----------------------------------------------------------

export const Status = z.object({
  type: z.literal("status"),
  id,
  state: HostState,
  /** Why the host is paused (e.g. the usage limit, product decision 25). */
  reason: z.string().max(500).optional(),
  online: z.array(OnlineDeveloper),
});

export const Welcome = z.object({
  type: z.literal("welcome"),
  id,
  replyTo,
  developer: OnlineDeveloper,
  /** Only after a join: the long-lived token the client stores (decision 4). */
  token: z.string().optional(),
  status: Status.omit({ type: true, id: true }),
  /** What to pick up after a reconnect (decision 8); later features add their fields. */
  restore: z.object({}).catchall(z.unknown()),
});

export const RefusedReason = z.enum([
  "bad_token",
  "revoked",
  "version_mismatch",
  /** The same token connected again (another window of the client?): this connection closes, the token stays valid. */
  "duplicate",
  /** The developer joined from a new device: this device's token no longer works. */
  "replaced",
  "bad_code",
  "expired_code",
  "too_many_attempts",
  "timeout",
  "bad_message",
]);
export type RefusedReason = z.infer<typeof RefusedReason>;

/** The host refuses and closes the connection. */
export const Refused = z.object({
  type: z.literal("refused"),
  id,
  replyTo: replyTo.optional(),
  reason: RefusedReason,
  message: z.string().max(500),
  hostVersion: Version,
  /** On a version mismatch: which side needs updating. */
  update: z.enum(["client", "host"]).optional(),
});

export const InviteCode = z.object({
  type: z.literal("invite.code"),
  id,
  replyTo,
  code: z.string(),
  developer: DeveloperName,
  role: Role,
  newDevice: z.boolean(),
  expiresAt: z.iso.datetime(),
});

export const Developers = z.object({
  type: z.literal("developers"),
  id,
  replyTo,
  developers: z.array(
    z.object({
      name: DeveloperName,
      role: Role,
      createdAt: z.iso.datetime(),
      lastSeenAt: z.iso.datetime().nullable(),
      online: z.boolean(),
      revoked: z.boolean(),
    }),
  ),
});

export const StateQuery = z.object({
  type: z.literal("state.query"),
  id,
  /** What the host wants to know, e.g. "client" (client version and platform). */
  what: z.string().min(1).max(60),
});

export const Ok = z.object({ type: z.literal("ok"), id, replyTo });

export const ErrorCode = z.enum(["bad_message", "not_allowed", "not_found", "conflict", "unknown_type"]);
export const ErrorMessage = z.object({
  type: z.literal("error"),
  id,
  replyTo: replyTo.optional(),
  code: ErrorCode,
  message: z.string().max(500),
});

export const HostMessage = z.discriminatedUnion("type", [
  Welcome,
  Refused,
  Status,
  InviteCode,
  Developers,
  StateQuery,
  Ok,
  ErrorMessage,
]);
export type HostMessage = z.infer<typeof HostMessage>;

// ---- parsing ----------------------------------------------------------------

export type Parsed<T> = { ok: true; message: T } | { ok: false; error: string; type?: string; id?: string };

function parseWith<T>(schema: z.ZodType<T>, raw: string): Parsed<T> {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return { ok: false, error: "not JSON" };
  }
  const result = schema.safeParse(data);
  if (result.success) return { ok: true, message: result.data };
  const obj = (typeof data === "object" && data !== null ? data : {}) as Record<string, unknown>;
  return {
    ok: false,
    error: z.prettifyError(result.error),
    type: typeof obj.type === "string" ? obj.type : undefined,
    id: typeof obj.id === "string" ? obj.id : undefined,
  };
}

export const parseClientMessage = (raw: string) => parseWith(ClientMessage, raw);
export const parseHostMessage = (raw: string) => parseWith(HostMessage, raw);

/** Distributes Omit over a union, so each message type keeps its own fields. */
export type WithoutId<T> = T extends unknown ? Omit<T, "id"> : never;
