// The Huddle protocol: every message between a host and its clients, as zod schemas.
// Decisions: host feature 0001 (JSON messages with typed, versioned schemas; the major
// version must match, minor versions stay compatible). Later features add their own
// message types and fields here (host 0001 decision 12).
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { HubClientMessage, HubMessage } from "./hub.js";
import { GithubChoice, SetupCard, SetupFolder } from "./setup.js";

export * from "./hub.js";
export * from "./setup.js";

/** "major.minor". A different major refuses the connection; a newer minor only adds. */
/** 2.0: the hub (product 0004): apps talk to the hub, hosts sit behind it (decision 22). */
/** 2.3: starting a project (product 0008). */
export const PROTOCOL_VERSION = "2.3";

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

/** "stopping": finishing the current work before it stops (host 0007 decision 1). */
export const HostState = z.enum(["running", "paused", "stopping", "shutting_down"]);
/** The kind of device a connection comes from (product 0005 decision 8; the hub's pass says). */
export const Device = z.enum(["pc", "phone"]);
export type Device = z.infer<typeof Device>;

export const OnlineDeveloper = z.object({ name: DeveloperName, role: Role, device: Device.optional() });

/** Something that waits for this person's PC (product 0005 decision 10, host 0008 decision 6). */
export const WaitingForPc = z.object({
  kind: z.enum(["command", "question"]),
  title: z.string().max(300),
  /** Why it needs the PC (the lead's needsPc reason, or the command's why). */
  reason: z.string().max(500),
  since: z.iso.datetime(),
  /** Kept for this person (true) or open to anyone on a PC (false). */
  yours: z.boolean(),
});
export type WaitingForPc = z.infer<typeof WaitingForPc>;

// ---- questions and answers (host 0002) -------------------------------------

export const OTHER_MAX = 4000; // host 0002 decision 13
const Text = z.string().trim().min(1).max(OTHER_MAX);
const QuestionId = z.number().int().positive();

export const QuestionOption = z.object({
  label: z.string().trim().min(1).max(200),
  description: z.string().max(1000).optional(),
});

/** What someone else answered, shown as context or in a collision. */
export const AnswerView = z.object({
  answerId: z.number().int().positive(),
  questionId: QuestionId,
  question: z.string(),
  answer: z.string(),
  by: DeveloperName,
  at: z.iso.datetime(),
});
export type AnswerView = z.infer<typeof AnswerView>;

export const Clarification = z.object({
  id: z.number().int().positive(),
  text: z.string(),
  reply: z.string().nullable(),
});

/** A question as a developer sees it. The first option is the recommended one. */
export const QuestionView = z.object({
  id: QuestionId,
  topic: z.string(),
  text: z.string(),
  options: z.array(QuestionOption).min(1),
  multiSelect: z.boolean(),
  /** For a handed-on, passed or follow-up question: why it came to you and what was answered before (decision 16). */
  context: z
    .object({
      note: z.string().optional(),
      related: z.array(AnswerView),
    })
    .optional(),
  clarifications: z.array(Clarification),
});
export type QuestionView = z.infer<typeof QuestionView>;

/** How one question of a batch was handled (host 0002 decision 9). */
export const AnswerInput = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("answer"),
    questionId: QuestionId,
    /** Indexes into the options; empty only with Other. */
    choices: z.array(z.number().int().nonnegative()),
    other: Text.optional(),
  }),
  z.object({ kind: z.literal("skip"), questionId: QuestionId, reason: z.string().trim().min(1).max(500) }),
  z.object({ kind: z.literal("pass"), questionId: QuestionId, reason: z.string().trim().max(500).optional() }),
]);
export type AnswerInput = z.infer<typeof AnswerInput>;

export const QueueEntry = z.object({
  id: QuestionId,
  topic: z.string(),
  text: z.string(),
  state: z.enum(["held", "review", "open", "assigned"]),
  assignedTo: DeveloperName.nullable(),
  /** For whom it's kept (a follow-up or a skipped question). */
  target: DeveloperName.nullable(),
  waitingSince: z.iso.datetime(),
  heldOn: z.array(QuestionId),
});

export const ActivityEntry = z.object({
  at: z.iso.datetime(),
  kind: z.string(),
  developer: DeveloperName.nullable(),
  questionId: QuestionId.nullable(),
  text: z.string(),
});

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

/** "Get next question batch" (product decision 21). */
export const BatchRequest = z.object({ type: z.literal("batch.request"), id });

export const BatchAnswers = z.object({
  type: z.literal("batch.answers"),
  id,
  batchId: z.number().int().positive(),
  answers: z.array(AnswerInput),
  /** "Submit and get next batch". */
  next: z.boolean(),
  /** "Stop here": the questions not in `answers` go back to the available questions (1.6). */
  stop: z.boolean().optional(),
}).refine((m) => m.answers.length > 0 || m.stop === true, { message: "answers can be empty only when stopping" });

/** "Question about this" (host 0002 decision 10). */
export const QuestionClarify = z.object({
  type: z.literal("question.clarify"),
  id,
  batchId: z.number().int().positive(),
  questionId: QuestionId,
  text: Text,
});

/** Free text to the lead, any time (host 0002 decision 14). */
export const LeadMessage = z.object({ type: z.literal("lead.message"), id, text: Text, questionId: QuestionId.optional() });

/** A side of a collision: keep my answer, take theirs, or leave it to the owner (product decision 9). */
export const CollisionChoice = z.object({
  type: z.literal("collision.choice"),
  id,
  collisionId: z.number().int().positive(),
  choice: z.enum(["mine", "theirs", "owner"]),
});

/** Owner: settles a collision with one of the two answers or a text of their own. */
export const CollisionDecide = z
  .object({
    type: z.literal("collision.decide"),
    id,
    collisionId: z.number().int().positive(),
    answerId: z.number().int().positive().optional(),
    text: Text.optional(),
  })
  .refine((m) => (m.answerId === undefined) !== (m.text === undefined), { message: "give either answerId or text" });

/** Owner: approves or declines an outward step the host's Claude asked for (host 0003 decision 4). */
export const ApprovalDecision = z.object({
  type: z.literal("approval.decision"),
  id,
  approvalId: z.number().int().positive(),
  approve: z.boolean(),
  note: z.string().trim().max(1000).optional(),
});

export const QueueList = z.object({ type: z.literal("queue.list"), id });

// ---- commands, recommended changes, build jobs: client side (host 0004, client 0003) ----

export const TAIL_LINES = 200; // host 0004 decision 6
export const FILE_MAX = 10 * 1024 * 1024; // host 0004 decision 6
export const DIFF_MAX = 1024 * 1024; // a recommended change (host 0003 decision 6)
const CommandId = z.number().int().positive();

/** The developer's answer to a command (product decision 6): once, always for this named command, or no. */
export const CommandDecision = z.object({
  type: z.literal("command.decision"),
  id,
  commandId: CommandId,
  decision: z.enum(["once", "always", "declined"]),
  reason: z.string().trim().max(1000).optional(),
});

/** Output while it runs (decision 5), in chunks. */
export const CommandOutput = z.object({ type: z.literal("command.output"), id, commandId: CommandId, chunk: z.string().max(64 * 1024) });

/** What the developer sees while testing, typed in the Report box (decision 5). */
export const CommandReport = z.object({ type: z.literal("command.report"), id, commandId: CommandId, text: Text });

/** A file the named command declares, one per message (decision 6). */
export const CommandFile = z.object({
  type: z.literal("command.file"),
  id,
  commandId: CommandId,
  path: z.string().min(1).max(500),
  size: z.number().int().nonnegative().max(FILE_MAX),
  data: z.string(), // base64
});

export const CommandResult = z.object({
  type: z.literal("command.result"),
  id,
  commandId: CommandId,
  /** null when it couldn't start, was cancelled or killed by a signal. */
  exitCode: z.number().int().nullable(),
  /** The last lines of output (decision 6). */
  tail: z.string(),
  /** Files that were declared but too big or missing. */
  skipped: z.array(z.object({ path: z.string(), why: z.string() })),
  /** Set when local changes were put aside before fetching (decision 4). */
  stashed: z.string().optional(),
  error: z.string().max(2000).optional(),
});

/** A recommended code change (product decision 28): a diff of text files against the commit the client has. */
export const RecommendationSend = z.object({
  type: z.literal("recommendation"),
  id,
  base: z.string().regex(/^[0-9a-f]{40}$/),
  diff: z.string().min(1).max(DIFF_MAX),
  note: Text,
});

/** Owner: the build queue (decision 7). */
export const JobsList = z.object({ type: z.literal("jobs.list"), id });
export const JobCancel = z.object({ type: z.literal("job.cancel"), id, jobId: z.number().int().positive() });

/** Owner: hand a question on by hand, to someone or back to routing (decision 12). */
export const QuestionHandOn = z.object({ type: z.literal("question.handOn"), id, questionId: QuestionId, to: DeveloperName.optional() });

export const ActivityList = z.object({ type: z.literal("activity.list"), id, limit: z.number().int().min(1).max(500).optional() });

/** Your own conversation with the lead: messages, replies, clarifications (host 0005, client 0004 decision 10). */
export const MessagesHistory = z.object({ type: z.literal("messages.history"), id });

// ---- progress and planning: client side (host 0006, client 0005) -------------

const TopicId = z.number().int().positive();
const ProposalId = z.number().int().positive();
export const FeatureKey = z.string().trim().min(1).max(120);

/** The feature overview and the plan order (everyone; decisions 1-4, 8). */
export const OverviewGet = z.object({ type: z.literal("overview.get"), id });
/** Owner: asks the lead to refresh the whole overview (decision 11). */
export const OverviewRefresh = z.object({ type: z.literal("overview.refresh"), id });
/** Owner: the planning topics (decision 14). */
export const PlanningTopics = z.object({ type: z.literal("planning.topics"), id });
/** Owner: one topic with its messages and proposals. */
export const PlanningTopic = z.object({ type: z.literal("planning.topic"), id, topicId: TopicId });
/** Owner: starts a topic with a subject, or opens a feature's topic (made if it isn't there yet). */
export const PlanningOpen = z
  .object({ type: z.literal("planning.open"), id, subject: z.string().trim().min(1).max(200).optional(), feature: FeatureKey.optional() })
  .refine((m) => m.subject !== undefined || m.feature !== undefined, { message: "give a subject or a feature" });
/** Owner: writes in a topic; the lead answers next (decision 7). */
export const PlanningSend = z.object({ type: z.literal("planning.send"), id, topicId: TopicId, text: Text });
/** Owner: applies a proposal; the lead makes the change (decision 3). */
export const ProposalApply = z.object({ type: z.literal("proposal.apply"), id, proposalId: ProposalId });
/** Owner: rejects a proposal, optionally saying why (decision 6). */
export const ProposalReject = z.object({ type: z.literal("proposal.reject"), id, proposalId: ProposalId, reason: z.string().trim().max(OTHER_MAX).optional() });
/** Owner: a new plan order, dragged in the app (decision 7). */
export const PlanReorder = z.object({ type: z.literal("plan.reorder"), id, keys: z.array(FeatureKey).min(1).max(500) });
/** Owner: the plan history (decision 8). */
export const PlanHistory = z.object({ type: z.literal("plan.history"), id, limit: z.number().int().min(1).max(500).optional() });
/** Owner: open and answered questions grouped by feature (product 0003 decision 10). */
export const QuestionsByFeature = z.object({ type: z.literal("questions.byFeature"), id });

/** 2.2: the agents' details for the panel (host 0009 decision 6): notes on a feature, and for owners steps and runs. */
export const AgentsGet = z.object({ type: z.literal("agents.get"), id, feature: FeatureKey.optional() });

// ---- setting up a new project: client side (host 0010), 2.3 --------------------

/** Hub owner: the setup's state and cards; the messages are its planning topic's. */
export const SetupGet = z.object({ type: z.literal("setup.get"), id });
/** Hub owner: "Show the setup": the lead makes the card from what it knows (decision 15). */
export const SetupShow = z.object({ type: z.literal("setup.show"), id });
/** Hub owner: confirms the newest card, with edited folder names (old → new) and the GitHub choice (null: local only). */
export const SetupConfirm = z.object({
  type: z.literal("setup.confirm"),
  id,
  cardId: z.number().int().positive(),
  folders: z.record(SetupFolder, SetupFolder).optional(),
  github: GithubChoice.nullable(),
});

export const ClientMessage = z.discriminatedUnion("type", [
  Hello,
  Join,
  InviteCreate,
  DeveloperRevoke,
  DevelopersList,
  StateReply,
  BatchRequest,
  BatchAnswers,
  QuestionClarify,
  LeadMessage,
  CollisionChoice,
  CollisionDecide,
  QueueList,
  QuestionHandOn,
  ActivityList,
  ApprovalDecision,
  CommandDecision,
  CommandOutput,
  CommandReport,
  CommandFile,
  CommandResult,
  RecommendationSend,
  JobsList,
  JobCancel,
  MessagesHistory,
  OverviewGet,
  OverviewRefresh,
  PlanningTopics,
  PlanningTopic,
  PlanningOpen,
  PlanningSend,
  ProposalApply,
  ProposalReject,
  PlanReorder,
  PlanHistory,
  QuestionsByFeature,
  AgentsGet,
  SetupGet,
  SetupShow,
  SetupConfirm,
]);
export type ClientMessage = z.infer<typeof ClientMessage>;

// ---- host → client ----------------------------------------------------------

/** 2.2: what one of the project's agents is doing (host 0009 decision 1). */
export const AgentStatus = z.object({
  agent: z.enum(["lead", "builder"]),
  state: z.enum(["working", "waiting", "paused"]),
  /** The feature it works on (the builder's feature document), if any. */
  feature: z.string().max(300).optional(),
  /** When this run started. */
  since: z.iso.datetime(),
  /** The last step in plain words, and when; the app shows "thinking" when it's a while ago. */
  lastStep: z.object({ text: z.string().max(300), at: z.iso.datetime() }).optional(),
  /** What it waits for ("the lead", "someone to try it", "an approval") or why it's paused. */
  detail: z.string().max(300).optional(),
});
export type AgentStatus = z.infer<typeof AgentStatus>;

export const Status = z.object({
  type: z.literal("status"),
  id,
  state: HostState,
  /** Why the host is paused (e.g. the usage limit, product decision 25). */
  reason: z.string().max(500).optional(),
  online: z.array(OnlineDeveloper),
  /** 2.1: what waits for this person's PC; present when anything does (host 0008 decision 6). */
  waitingForPc: z.array(WaitingForPc).max(50).optional(),
  /** 2.2: the agents at work; absent or empty when both are idle (host 0009). */
  agents: z.array(AgentStatus).max(2).optional(),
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
  /** The codebase's name, e.g. for the default folder of a developer's copy (host 0005). */
  codebase: z.string().max(200).optional(),
  /** The newest desktop app the host serves, absent if none is published (client 0004 decision 9). */
  app: z.object({ version: z.string().max(40) }).optional(),
  /** What the codebase's commands need (huddle.json), for the app's setup checks (client 0004 decisions 7, 12). */
  requires: z.record(z.string().max(40), z.string().max(40)).optional(),
  /** Present when the app runs on the host's own computer: it uses the codebase itself, no copy (1.7, host 0004 decision 10). */
  local: z.object({ codebase: z.string().max(1000) }).optional(),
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

/** `ref`: the id of what the request made, e.g. a recommendation. */
export const Ok = z.object({ type: z.literal("ok"), id, replyTo, ref: z.number().int().positive().optional() });

export const ErrorCode = z.enum(["bad_message", "not_allowed", "not_found", "conflict", "unknown_type"]);
export const ErrorMessage = z.object({
  type: z.literal("error"),
  id,
  replyTo: replyTo.optional(),
  code: ErrorCode,
  message: z.string().max(500),
});

export const Batch = z.object({
  type: z.literal("batch"),
  id,
  replyTo: replyTo.optional(),
  batchId: z.number().int().positive(),
  questions: z.array(QuestionView).min(1),
  deliveredAt: z.iso.datetime(),
});

export const BatchNone = z.object({ type: z.literal("batch.none"), id, replyTo: replyTo.optional() });

/** A delivered batch was taken back (handed on after the timer, or by the owner). */
export const BatchWithdrawn = z.object({
  type: z.literal("batch.withdrawn"),
  id,
  batchId: z.number().int().positive(),
  questionIds: z.array(QuestionId),
  reason: z.string(),
});

/** A question in a delivered batch changed (rewritten by the lead, a clarification reply). */
export const BatchUpdated = z.object({ type: z.literal("batch.updated"), id, batchId: z.number().int().positive(), question: QuestionView });

/** How many questions you could get now (client 0002 decision 2). */
export const Waiting = z.object({ type: z.literal("waiting"), id, count: z.number().int().nonnegative(), topics: z.number().int().nonnegative() });

export const LeadReply = z.object({
  type: z.literal("lead.reply"),
  id,
  messageId: z.number().int().positive(),
  message: z.string(),
  reply: z.string(),
});

export const Collision = z.object({
  type: z.literal("collision"),
  id,
  collisionId: z.number().int().positive(),
  note: z.string(),
  /** For the two people: their own answer and the other one. For the owner: both, as a and b. */
  role: z.enum(["side", "owner"]),
  a: AnswerView,
  b: AnswerView,
});

export const CollisionSettled = z.object({
  type: z.literal("collision.settled"),
  id,
  collisionId: z.number().int().positive(),
  outcome: z.string(),
  how: z.enum(["agreed", "owner"]),
});

/** The lead's reply to a "question about this" whose batch is no longer open (submitted, handed on). */
export const ClarificationReply = z.object({
  type: z.literal("clarification.reply"),
  id,
  clarificationId: z.number().int().positive(),
  questionId: QuestionId,
  question: z.string(),
  text: z.string(),
  reply: z.string(),
});

/** To the owner: the host's Claude asks to take an outward step that isn't handed over (host 0003 decision 4). */
export const Approval = z.object({
  type: z.literal("approval"),
  id,
  approvalId: z.number().int().positive(),
  requestedBy: z.enum(["lead", "builder"]),
  what: z.string(),
  why: z.string(),
});

export const Queue = z.object({ type: z.literal("queue"), id, replyTo, questions: z.array(QueueEntry) });

/** Run something in the client's clone of the host's codebase (product decisions 5, 19). */
export const Command = z.object({
  type: z.literal("command"),
  id,
  commandId: CommandId,
  /** A named command from huddle.json (decision 3); absent for a one-off, which always asks. */
  name: z.string().max(80).optional(),
  run: z.string().min(1).max(2000),
  /** Folder inside the codebase to run in. */
  cwd: z.string().max(500).optional(),
  /** Files to send back after it ends (decision 6). */
  files: z.array(z.string().max(500)).max(50),
  /** The commit to fetch and check out first (decision 19); the host's clone is at /git/<path>. */
  commit: z.string().regex(/^[0-9a-f]{40}$/),
  /** Who asked and why, shown to the developer. */
  why: z.string().max(2000),
  /** What the codebase's commands need, from huddle.json (client 0004 decision 12), e.g. {"java": ">=17"}. */
  requires: z.record(z.string().max(40), z.string().max(40)).optional(),
});

export const CommandCancel = z.object({ type: z.literal("command.cancel"), id, commandId: CommandId });

export const RecommendationOutcome = z.object({
  type: z.literal("recommendation.outcome"),
  id,
  recommendationId: z.number().int().positive(),
  accepted: z.boolean(),
  reason: z.string(),
  /** The host's commit that applied it. */
  commit: z.string().optional(),
});

export const JobEntry = z.object({
  id: z.number().int().positive(),
  queuedBy: z.enum(["lead", "builder"]),
  what: z.string(),
  state: z.enum(["waiting", "running", "done", "cancelled"]),
  queuedAt: z.iso.datetime(),
  exitCode: z.number().int().nullable(),
  /** 2.2: the last lines of a finished job's output, so an owner can see why it failed (client 0008 decision 7). */
  tail: z.string().max(8000).optional(),
});
export const Jobs = z.object({ type: z.literal("jobs"), id, replyTo, jobs: z.array(JobEntry) });

export const Activity = z.object({ type: z.literal("activity"), id, replyTo, entries: z.array(ActivityEntry) });

/** The owner published a new desktop app (client 0004 decisions 9, 11). */
export const AppAvailable = z.object({ type: z.literal("app.available"), id, version: z.string().max(40) });

/** One entry of the conversation with the lead: a message (optionally about a question) or a clarification. */
export const HistoryEntry = z.object({
  kind: z.enum(["message", "clarification"]),
  /** The message or clarification id. */
  ref: z.number().int().positive(),
  at: z.iso.datetime(),
  text: z.string(),
  reply: z.string().nullable(),
  repliedAt: z.iso.datetime().nullable(),
  questionId: QuestionId.nullable(),
  /** The question's text, for a clarification or a message about a question. */
  question: z.string().nullable(),
});
export type HistoryEntry = z.infer<typeof HistoryEntry>;
export const Messages = z.object({ type: z.literal("messages"), id, replyTo, entries: z.array(HistoryEntry) });

// ---- progress and planning: host side (host 0006, client 0005) ----------------

export const Milestone = z.object({ text: z.string().max(300), done: z.boolean() });
/** One feature of the overview the lead keeps (decision 1), with the host's question counts (decision 2). */
export const FeatureView = z.object({
  key: FeatureKey,
  /** product feature, project feature, or a plan item without a folder yet. */
  level: z.enum(["product", "project", "plan"]),
  parent: FeatureKey.nullable(),
  group: z.string().max(120).nullable(),
  name: z.string().max(200),
  status: z.string().max(80),
  description: z.string().max(8000),
  milestones: z.array(Milestone).max(50),
  docs: z.array(z.string().max(500)).max(50),
  /** Questions on its docs; a product feature includes its project features'. */
  questions: z.object({ unanswered: z.number().int().nonnegative(), total: z.number().int().nonnegative() }),
  updatedAt: z.iso.datetime(),
});
export type FeatureView = z.infer<typeof FeatureView>;
export const Overview = z.object({
  type: z.literal("overview"),
  id,
  replyTo,
  features: z.array(FeatureView),
  /** The plan order, by key. */
  order: z.array(FeatureKey),
  /** True while the lead builds the first overview (client 0005 decision 6). */
  building: z.boolean(),
});
/** Pushed when features or the order changed, so the app can highlight them (decision 9). */
export const OverviewChanged = z.object({ type: z.literal("overview.changed"), id, keys: z.array(FeatureKey), order: z.boolean() });

export const TopicView = z.object({
  id: TopicId,
  subject: z.string(),
  feature: FeatureKey.nullable(),
  startedBy: z.enum(["owner", "lead"]),
  /** Why the lead added it (decision 14). */
  why: z.string().nullable(),
  createdAt: z.iso.datetime(),
  lastAt: z.iso.datetime(),
  lastFrom: z.enum(["owner", "lead"]).nullable(),
  openProposals: z.number().int().nonnegative(),
});
export const PlanningMessageView = z.object({ id: z.number().int().positive(), topicId: TopicId, from: z.enum(["owner", "lead"]), text: z.string(), at: z.iso.datetime(),
  /** 2.3: suggested answers, the recommended one first (host 0010 decision 10). */
  quickReplies: z.array(z.string().max(200)).max(6).optional(),
});
export const ProposalChange = z.object({ what: z.string().max(300), before: z.string().max(4000), after: z.string().max(4000) });
export const ProposalView = z.object({
  id: ProposalId,
  topicId: TopicId,
  title: z.string(),
  why: z.string(),
  changes: z.array(ProposalChange),
  state: z.enum(["open", "applying", "applied", "rejected", "superseded"]),
  /** The reject reason, or why the lead couldn't apply it. */
  reason: z.string().nullable(),
  commits: z.array(z.string()),
  diff: z.string().nullable(),
  createdAt: z.iso.datetime(),
  decidedAt: z.iso.datetime().nullable(),
});
export const Topics = z.object({ type: z.literal("topics"), id, replyTo, topics: z.array(TopicView) });
export const Topic = z.object({
  type: z.literal("topic"),
  id,
  replyTo,
  topic: TopicView,
  messages: z.array(PlanningMessageView),
  proposals: z.array(ProposalView),
  /** The lead is in a turn: a new message waits for the next one (decision 7). */
  leadWorking: z.boolean(),
});
/** Pushed to the owner: a new message in a topic (also a topic the lead added). */
export const PlanningMessage = z.object({ type: z.literal("planning.message"), id, topic: TopicView, message: PlanningMessageView });
export const ProposalChanged = z.object({ type: z.literal("proposal.changed"), id, proposal: ProposalView });
/** Pushed to the owner when the lead starts or ends a turn. */
export const PlanningLead = z.object({ type: z.literal("planning.lead"), id, working: z.boolean() });

export const HistoryItem = z.object({
  id: z.number().int().positive(),
  at: z.iso.datetime(),
  why: z.string(),
  /** "<repo>@<hash>", repo "." for the root. */
  commit: z.string(),
  files: z.array(z.string()),
  diff: z.string(),
  proposalId: ProposalId.nullable(),
});
export const History = z.object({ type: z.literal("history"), id, replyTo, items: z.array(HistoryItem) });

export const AnsweredView = z.object({ questionId: QuestionId, text: z.string(), by: DeveloperName, answer: z.string(), at: z.iso.datetime() });
export const FeatureQuestions = z.object({
  type: z.literal("feature.questions"),
  id,
  replyTo,
  /** In plan order; key null is "General" (questions on no known feature), last. */
  groups: z.array(z.object({ key: FeatureKey.nullable(), name: z.string(), unanswered: z.array(QueueEntry), answered: z.array(AnsweredView) })),
});

export const ProgressNote = z.object({ feature: z.string().max(300), at: z.iso.datetime(), text: z.string().max(4000) });
export const AgentStep = z.object({ agent: z.enum(["lead", "builder"]), at: z.iso.datetime(), text: z.string().max(300) });
export const AgentRun = z.object({
  agent: z.enum(["lead", "builder"]),
  feature: z.string().max(300).optional(),
  startedAt: z.iso.datetime(),
  endedAt: z.iso.datetime().optional(),
  tokensIn: z.number().int().nonnegative(),
  tokensOut: z.number().int().nonnegative(),
  cost: z.number().nonnegative(),
});
/** 2.2: the reply to agents.get; steps and runs only for owners (product 0007 decisions 1, 2). */
export const Agents = z.object({
  type: z.literal("agents"),
  id,
  replyTo,
  agents: z.array(AgentStatus).max(2),
  /** The feature the notes are about: the one asked for, else the builder's. */
  feature: z.string().max(300).optional(),
  notes: z.array(ProgressNote).max(200),
  steps: z.array(AgentStep).max(300).optional(),
  runs: z.array(AgentRun).max(100).optional(),
});

/** 2.3: a new project's setup (host 0010). The messages are in the planning topic `topicId`. */
export const SetupView = z.object({
  name: z.string().max(100),
  topicId: TopicId,
  state: z.enum(["discussing", "confirmed", "writing", "done"]),
  cards: z.array(
    z.object({
      id: z.number().int().positive(),
      card: SetupCard,
      state: z.enum(["shown", "replaced", "confirmed"]),
      at: z.iso.datetime(),
      /** The newest message when it was shown: where it sits in the conversation. */
      afterMessage: z.number().int().nonnegative(),
    }),
  ),
});
export type SetupView = z.infer<typeof SetupView>;
export const Setup = z.object({ type: z.literal("setup"), id, replyTo, setup: SetupView });
/** Pushed to the owner when a card is shown or the state changes. */
export const SetupChanged = z.object({ type: z.literal("setup.changed"), id, setup: SetupView });

export const HostMessage = z.discriminatedUnion("type", [
  Welcome,
  Refused,
  Status,
  InviteCode,
  Developers,
  StateQuery,
  Ok,
  ErrorMessage,
  Batch,
  BatchNone,
  BatchWithdrawn,
  BatchUpdated,
  Waiting,
  LeadReply,
  Collision,
  CollisionSettled,
  ClarificationReply,
  Approval,
  Queue,
  Activity,
  Command,
  CommandCancel,
  RecommendationOutcome,
  Jobs,
  AppAvailable,
  Messages,
  Overview,
  OverviewChanged,
  Topics,
  Topic,
  PlanningMessage,
  ProposalChanged,
  PlanningLead,
  History,
  FeatureQuestions,
  Agents,
  Setup,
  SetupChanged,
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
export const parseHubClientMessage = (raw: string) => parseWith(HubClientMessage, raw);
export const parseHubMessage = (raw: string) => parseWith(HubMessage, raw);

/** Distributes Omit over a union, so each message type keeps its own fields. */
export type WithoutId<T> = T extends unknown ? Omit<T, "id"> : never;
