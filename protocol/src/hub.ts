// The hub (product feature 0004, hub 0001, host 0007): the pass a hub gives its hosts, the
// messages between the hub and a host over the child process's IPC channel, and the
// messages between the desktop app and the hub. Same rules as the host's protocol: zod
// schemas, one version for everything (PROTOCOL_VERSION).
import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { GithubAccount, GithubChoice, SetupCard, SetupProgress, SetupState } from "./setup.js";

const id = z.string().min(1).max(64);
const replyTo = id;
const Version = z.string().regex(/^\d+\.\d+$/);
const Name = z.string().trim().min(1).max(40);
const ClientInfo = z.object({ name: z.string().max(40), version: z.string().max(40) });
/** A project's id: a short slug, also its path under /p/<id>/ (hub 0001 decision 10). */
export const ProjectId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/);
const ProjectRole = z.enum(["owner", "developer"]);
const PersonId = z.number().int().positive();

// ---- the pass (hub 0001 decision 2) -----------------------------------------

/** The header the hub adds to a forwarded request; a host trusts nothing else for who someone is. */
export const PASS_HEADER = "x-huddle-pass";
/** How long a pass can open a connection (hub 0001 decision 2). */
export const PASS_LIFETIME_MS = 60_000;

export const Pass = z.object({
  /** The person's id at the hub. */
  hubId: PersonId,
  name: Name,
  /** Their role on this project. */
  role: ProjectRole,
  /** Expiry, ms since the epoch. */
  exp: z.number().int(),
  /** The connection comes from the hub's own computer (host 0004 decision 10 behind the hub). */
  local: z.boolean().optional(),
  /** 2.1: the device the person connects from (product 0005 decision 8); absent means a PC. */
  device: z.enum(["pc", "phone"]).optional(),
});
export type Pass = z.infer<typeof Pass>;

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64url");

/** `<base64url JSON>.<base64url HMAC-SHA256>`. */
export function signPass(pass: Pass, key: Buffer): string {
  const body = b64(JSON.stringify(pass));
  return `${body}.${createHmac("sha256", key).update(body).digest("base64url")}`;
}

/** The pass if the signature is right and it hasn't expired; otherwise null. */
export function verifyPass(header: string | undefined, key: Buffer, now: number = Date.now()): Pass | null {
  if (!header) return null;
  const dot = header.indexOf(".");
  if (dot <= 0) return null;
  const body = header.slice(0, dot);
  const sig = Buffer.from(header.slice(dot + 1), "base64url");
  const want = createHmac("sha256", key).update(body).digest();
  if (sig.length !== want.length || !timingSafeEqual(sig, want)) return null;
  try {
    const p = Pass.safeParse(JSON.parse(Buffer.from(body, "base64url").toString("utf8")));
    if (!p.success || p.data.exp < now) return null;
    return p.data;
  } catch {
    return null;
  }
}

// ---- hub ↔ host, over IPC (hub 0001 decision 1, host 0007) -------------------

export const ProjectSettings = z.object({
  /** The lead's and builder's model; absent: the SDK's default. */
  model: z.string().max(100).optional(),
  effort: z.enum(["low", "medium", "high", "xhigh", "max"]).optional(),
  /** Whether the builder runs (product 0004 decision 19). */
  builder: z.boolean().default(true),
});
export type ProjectSettings = z.infer<typeof ProjectSettings>;

/** 2.3: a project being set up (host 0010): the discussion, or filling in the docs after the creation. */
export const HostSetup = z.object({
  name: z.string().max(100),
  phase: z.enum(["discuss", "write"]),
  /** What was created on GitHub; null: local only. Only with phase "write". */
  github: GithubChoice.nullable().optional(),
});
export type HostSetup = z.infer<typeof HostSetup>;

export const HubToHost = z.discriminatedUnion("type", [
  /** First message: the pass key (never on the host's disk) and the project's settings. */
  z.object({ type: z.literal("init"), key: z.string().min(16), projectId: ProjectId, settings: ProjectSettings, setup: HostSetup.optional() }),
  /** Another lead hit the usage limit: pause until then (product 0004 decision 17). */
  z.object({ type: z.literal("pause"), reason: z.string().max(500), until: z.number().int() }),
  z.object({ type: z.literal("resume") }),
  /** Close this person's connection (access removed or changed, product 0004 decision 11). */
  z.object({
    type: z.literal("disconnect"),
    hubId: PersonId,
    reason: z.string().max(200),
    /** 2.1: they now use their other device (hub 0002 decision 5): refused as "duplicate", so apps don't reconnect. */
    elsewhere: z.enum(["pc", "phone"]).optional(),
  }),
  /** Finish the current work, take no new work, then exit (host 0007 decision 1). */
  z.object({ type: z.literal("stop") }),
  /** Something for the lead, e.g. "commit the huddle.json the owner saved" (product 0004 decision 19). */
  z.object({ type: z.literal("event"), text: z.string().min(1).max(4000) }),
]);
export type HubToHost = z.infer<typeof HubToHost>;

export const HostToHub = z.discriminatedUnion("type", [
  /** Listening on 127.0.0.1 at this port. */
  z.object({ type: z.literal("ready"), port: z.number().int().positive() }),
  z.object({
    type: z.literal("state"),
    /** Hub ids of the people connected now. */
    connected: z.array(PersonId),
    /** What waits for each known person (badges, product 0004 decision 14). */
    waiting: z.array(z.object({ hubId: PersonId, questions: z.number().int().nonnegative(), pc: z.number().int().nonnegative().optional() })),
    /** The lead or builder is working, or events wait: not idle (product 0004 decision 5). */
    busy: z.boolean(),
    /** 2.2: which agent is working, for the project cards (hub 0003): the builder wins over the lead. */
    activity: z.enum(["building", "lead"]).optional(),
  }),
  /** Usage of one finished turn (product 0004 decision 17). */
  z.object({ type: z.literal("usage"), tokensIn: z.number().int().nonnegative(), tokensOut: z.number().int().nonnegative(), cost: z.number().nonnegative() }),
  /** This host's lead hit the usage limit. */
  z.object({ type: z.literal("limit"), reason: z.string().max(500), until: z.number().int() }),
  /**
   * 2.1: something to tell people on their phones (hub 0002 decision 7, host 0008 decision 5);
   * the hub decides who gets a push. New questions come from the waiting counts in `state`.
   */
  z.object({
    type: z.literal("notify"),
    hubIds: z.array(PersonId).min(1).max(200),
    /** 2.2: "built" (ready to try) and "stopped" (paused or failing), host 0009 decision 7. */
    kind: z.enum(["pc", "approval", "planning", "built", "stopped"]),
    text: z.string().min(1).max(300),
    /** Where tapping it leads in the app (client 0007 decision 3), e.g. a Planning topic id. */
    topicId: z.number().int().positive().optional(),
  }),
  /** Stopping: what it still waits for (host 0007 decision 1). */
  z.object({ type: z.literal("stopping"), waitingFor: z.array(z.enum(["lead", "builder"])) }),
  /** 2.3: the owner confirmed the setup card: the hub creates the structure (host 0010 decision 4). */
  z.object({ type: z.literal("setup.confirmed"), card: SetupCard, github: GithubChoice.nullable() }),
  /** 2.3: the lead has filled in the docs: the project is ready (host 0010 decision 14). */
  z.object({ type: z.literal("setup.done") }),
]);
export type HostToHub = z.infer<typeof HostToHub>;

// ---- app ↔ hub (hub 0001 decisions 8, 11) -----------------------------------

export const ProjectState = z.enum(["asleep", "starting", "running", "stopping", "failed"]);
export type ProjectState = z.infer<typeof ProjectState>;

/** A project as a person sees it in the picker (product 0004 decision 10). */
export const ProjectCard = z.object({
  id: ProjectId,
  name: z.string().max(100),
  role: ProjectRole,
  state: ProjectState,
  /** Questions waiting for this person there. */
  waiting: z.number().int().nonnegative(),
  /** 2.1: things there that wait for this person's PC (host 0008 decision 6, client 0007 decision 8). */
  waitingForPc: z.number().int().nonnegative().optional(),
  /** 2.2: the project's agents at work (hub 0003 decision 1). */
  activity: z.enum(["building", "lead"]).optional(),
  /** 2.3: still being set up (only the hub owner sees it, client 0009 decision 11). */
  setup: SetupState.optional(),
});
export type ProjectCard = z.infer<typeof ProjectCard>;

export const Grant = z.object({ projectId: ProjectId, role: ProjectRole });

/** 2.1: a person's signed-in devices: one PC and one phone at most (hub 0002 decision 1). */
export const DeviceKind = z.enum(["pc", "phone"]);
export const DeviceInfo = z.object({ kind: DeviceKind, name: z.string().max(80).nullable(), lastSeen: z.iso.datetime().nullable(), online: z.boolean() });
export type DeviceInfo = z.infer<typeof DeviceInfo>;

/** 2.1: whether phones can reach the hub over HTTPS (hub 0002 decision 6). */
export const PhonesSetup = z.object({
  /** https://<machine>.<tailnet>.ts.net/ when known. */
  url: z.string().max(300).nullable(),
  /** `tailscale serve` forwards HTTPS to the hub. */
  ready: z.boolean(),
  /** What to do when not ready, e.g. the command to run. */
  hint: z.string().max(500).nullable(),
});
export type PhonesSetup = z.infer<typeof PhonesSetup>;

/** A Web Push subscription from the phone's browser (hub 0002 decision 4). */
export const PushSubscription = z.object({
  endpoint: z.url().max(1000),
  keys: z.object({ p256dh: z.string().max(200), auth: z.string().max(100) }),
});

/** The hub owner's view (hub 0001 decision 11). */
export const HubView = z.object({
  projects: z.array(
    z.object({
      id: ProjectId,
      name: z.string().max(100),
      root: z.string().max(500),
      state: ProjectState,
      idleMinutes: z.number().int().positive(),
      alwaysOn: z.boolean(),
      settings: ProjectSettings,
      startedAt: z.iso.datetime().nullable(),
      /** Why it failed: the last log lines (product 0004 decision 18). */
      error: z.string().max(4000).nullable(),
      connected: z.array(Name),
      waitingFor: z.array(z.enum(["lead", "builder"])),
      /** 2.3: still being set up, the creation's or a publishing's steps, and whether the lead looks stuck writing the docs. */
      setup: SetupState.optional(),
      progress: SetupProgress.optional(),
      stuck: z.boolean().optional(),
      /** 2.3: started here without GitHub; "Publish to GitHub" is offered (hub 0004 decision 6). */
      localOnly: z.boolean().optional(),
    }),
  ),
  people: z.array(
    z.object({
      id: PersonId,
      name: Name,
      hubOwner: z.boolean(),
      device: z.string().max(80).nullable(),
      lastSeen: z.iso.datetime().nullable(),
      online: z.boolean(),
      /** 2.1: their PC and phone sign-ins. */
      devices: z.array(DeviceInfo).optional(),
    }),
  ),
  access: z.array(z.object({ personId: PersonId, projectId: ProjectId, role: ProjectRole })),
  /** The last 30 days. */
  usage: z.array(z.object({ projectId: ProjectId, day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), tokensIn: z.number().int(), tokensOut: z.number().int(), cost: z.number() })),
  /** Every lead paused at the usage limit (product 0004 decision 17). */
  paused: z.object({ reason: z.string(), until: z.number().int() }).nullable(),
  /** 2.1: phones' HTTPS address and whether it's set up. */
  phones: PhonesSetup.optional(),
});
export type HubView = z.infer<typeof HubView>;

const HubHello = z.object({ type: z.literal("hello"), id, version: Version, token: z.string().min(1).max(200), client: ClientInfo });
const HubJoin = z.object({ type: z.literal("join"), id, version: Version, code: z.string().min(1).max(40), client: ClientInfo });
/** 2.1: a phone's first sign-in with the code from the person's PC app (hub 0002 decision 2). */
const HubPair = z.object({ type: z.literal("pair"), id, version: Version, code: z.string().min(1).max(40), client: ClientInfo });

export const HubClientMessage = z.discriminatedUnion("type", [
  HubHello,
  HubJoin,
  HubPair,
  /** 2.1: the PC app asks for a pairing code for the person's phone (hub 0002 decision 2). */
  z.object({ type: z.literal("hub.pair.create"), id }),
  /** 2.1: the phone's push subscription, or null to stop pushes (hub 0002 decision 4). */
  z.object({ type: z.literal("hub.push.subscribe"), id, subscription: PushSubscription.nullable() }),
  /** 2.1: sign out one device: your own phone, or (hub owner) anyone's PC or phone (hub 0002 decision 1). */
  z.object({ type: z.literal("hub.device.revoke"), id, personId: PersonId.optional(), kind: DeviceKind }),
  /** Open a project: the hub wakes its host and answers hub.ready (hub 0001 decision 8). */
  z.object({ type: z.literal("hub.open"), id, projectId: ProjectId }),
  // The hub owner's requests (hub 0001 decision 11).
  z.object({ type: z.literal("hub.state"), id }),
  z.object({ type: z.literal("hub.project.add"), id, name: z.string().trim().min(1).max(100), root: z.string().min(1).max(500) }),
  z.object({
    type: z.literal("hub.project.update"),
    id,
    projectId: ProjectId,
    idleMinutes: z.number().int().min(5).max(7 * 24 * 60).optional(),
    alwaysOn: z.boolean().optional(),
    settings: ProjectSettings.optional(),
  }),
  z.object({ type: z.literal("hub.project.remove"), id, projectId: ProjectId }),
  z.object({ type: z.literal("hub.project.start"), id, projectId: ProjectId }),
  z.object({ type: z.literal("hub.project.stop"), id, projectId: ProjectId }),
  z.object({ type: z.literal("hub.project.huddleJson"), id, projectId: ProjectId, text: z.string().min(2).max(100_000) }),
  // 2.3: starting a project (hub 0004), the hub owner's too.
  /** The folder for a name (or the one typed), and whether it can be used. */
  z.object({ type: z.literal("hub.setup.check"), id, name: z.string().max(100), root: z.string().max(500).optional() }),
  /** Whether gh is ready on the hub's computer, and the accounts to choose from. */
  z.object({ type: z.literal("hub.github"), id }),
  /** Makes the folder and adds the project as "setting up"; answers hub.project. */
  z.object({ type: z.literal("hub.setup.start"), id, name: z.string().trim().min(1).max(100), root: z.string().min(1).max(500) }),
  z.object({ type: z.literal("hub.setup.cancel"), id, projectId: ProjectId }),
  /** After a failed step: again, with new names, or local only (null). Absent: the same choice. */
  z.object({ type: z.literal("hub.setup.retry"), id, projectId: ProjectId, github: GithubChoice.nullable().optional() }),
  /** "Open anyway" while the docs are being written. */
  z.object({ type: z.literal("hub.setup.open"), id, projectId: ProjectId }),
  /** A local project's repositories, created on GitHub now. */
  z.object({ type: z.literal("hub.project.publish"), id, projectId: ProjectId, github: GithubChoice }),
  z.object({ type: z.literal("hub.invite.create"), id, name: Name, grants: z.array(Grant).max(100) }),
  z.object({ type: z.literal("hub.person.remove"), id, personId: PersonId }),
  z.object({ type: z.literal("hub.person.revoke"), id, personId: PersonId }),
  z.object({ type: z.literal("hub.access.set"), id, personId: PersonId, projectId: ProjectId, role: ProjectRole.nullable() }),
  z.object({ type: z.literal("hub.activity"), id, limit: z.number().int().min(1).max(500).optional() }),
]);
export type HubClientMessage = z.infer<typeof HubClientMessage>;

export const HubActivityEntry = z.object({
  at: z.iso.datetime(),
  kind: z.string().max(40),
  person: Name.nullable(),
  projectId: ProjectId.nullable(),
  text: z.string().max(1000),
});

export const HubMessage = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("hub.welcome"),
    id,
    replyTo,
    person: z.object({ id: PersonId, name: Name, hubOwner: z.boolean() }),
    /** Only after a join: the token the app stores. */
    token: z.string().optional(),
    projects: z.array(ProjectCard),
    /** The newest desktop app the hub serves. */
    app: z.object({ version: z.string().max(40) }).optional(),
    /** On the hub's own computer: every project's real root folder (product 0004 decision 12). */
    local: z.record(ProjectId, z.string().max(500)).optional(),
    /** 2.1: the device this connection signed in as. */
    device: DeviceKind.optional(),
    /** 2.1: this person's devices. */
    devices: z.array(DeviceInfo).optional(),
    /** 2.1: the hub's Web Push public key, for a phone to subscribe. */
    push: z.object({ publicKey: z.string().max(200) }).optional(),
    /** 2.1: the phones' HTTPS address and whether it's set up. */
    phones: PhonesSetup.optional(),
  }),
  /** 2.2: a project's build is ready to try, or its agents stopped (hub 0003 decision 2): the app shows a notice. */
  z.object({ type: z.literal("hub.notice"), id, projectId: ProjectId, kind: z.enum(["built", "stopped"]), text: z.string().max(300) }),
  /** 2.1: this person's devices changed (a phone paired, signed out, came online). */
  z.object({ type: z.literal("hub.devices"), id, devices: z.array(DeviceInfo) }),
  /** 2.1: a pairing code for a phone, valid 10 minutes, and the address the QR opens. */
  z.object({ type: z.literal("hub.pair"), id, replyTo, code: z.string().max(40), url: z.string().max(500).nullable(), expiresAt: z.iso.datetime() }),
  /** The person's project cards changed (state, access, badges). */
  z.object({ type: z.literal("hub.projects"), id, projects: z.array(ProjectCard) }),
  /** The project's host is ready: connect to this path on the hub (e.g. /p/game/ws). */
  z.object({
    type: z.literal("hub.ready"),
    id,
    replyTo,
    projectId: ProjectId,
    path: z.string().max(200),
    git: z.string().max(200),
    /** 2.1: a single-use ticket for 60 s, for browsers that can't send an Authorization header: add `?ticket=` to path. */
    ticket: z.string().max(100).optional(),
  }),
  /** The hub owner's view: a reply to hub.state, and pushed to hub owners after every change. */
  z.object({ type: z.literal("hub.view"), id, replyTo: replyTo.optional(), view: HubView }),
  z.object({ type: z.literal("hub.invite"), id, replyTo, code: z.string(), name: Name, expiresAt: z.iso.datetime() }),
  /** After hub.project.add: the project, and a starter huddle.json when it has none (product 0004 decision 19). */
  z.object({ type: z.literal("hub.project"), id, replyTo, projectId: ProjectId, starter: z.string().optional() }),
  /** 2.3: the reply to hub.setup.check. */
  z.object({ type: z.literal("hub.setup.checked"), id, replyTo, root: z.string().max(500), problem: z.string().max(500).nullable() }),
  /** 2.3: the reply to hub.github. */
  z.object({ type: z.literal("hub.github"), id, replyTo, ready: z.boolean(), reason: z.string().max(500).nullable(), accounts: z.array(GithubAccount).max(200) }),
  /** 2.3: the reply to hub.setup.cancel: the folder, when it was kept because it holds other files. */
  z.object({ type: z.literal("hub.setup.cancelled"), id, replyTo, keptFolder: z.string().max(500).nullable() }),
  z.object({ type: z.literal("hub.activity"), id, replyTo, entries: z.array(HubActivityEntry) }),
  z.object({ type: z.literal("ok"), id, replyTo }),
  z.object({
    type: z.literal("error"),
    id,
    replyTo: replyTo.optional(),
    code: z.enum(["bad_message", "not_allowed", "not_found", "conflict", "unknown_type", "unavailable"]),
    message: z.string().max(500),
  }),
  z.object({
    type: z.literal("refused"),
    id,
    replyTo: replyTo.optional(),
    reason: z.enum(["bad_token", "revoked", "version_mismatch", "duplicate", "replaced", "bad_code", "expired_code", "too_many_attempts", "timeout", "bad_message"]),
    message: z.string().max(500),
    hostVersion: Version,
    update: z.enum(["client", "host"]).optional(),
    /** 2.1, with "duplicate": the person now uses their other device (hub 0002 decision 5). */
    elsewhere: DeviceKind.optional(),
  }),
  z.object({ type: z.literal("app.available"), id, version: z.string().max(40) }),
]);
export type HubMessage = z.infer<typeof HubMessage>;
