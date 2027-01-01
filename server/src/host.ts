// The host's connection layer (host feature 0001): WebSockets from clients over Tailscale
// and localhost, invites and tokens, one device per developer, heartbeat, and the
// owner's actions. Later features plug in through `restore` and the events.
import { EventEmitter } from "node:events";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { basename } from "node:path";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import {
  checkVersion,
  newId,
  parseClientMessage,
  PASS_HEADER,
  PROTOCOL_VERSION,
  verifyPass,
  type Pass,
  type Device,
  type WaitingForPc,
  type AgentStatus,
  type ClientMessage,
  type HostMessage,
  type RefusedReason,
  type WithoutId,
} from "@huddle/protocol";
import { WebSocket, WebSocketServer } from "ws";
import { silentLogger, type Logger } from "./log.js";
import { serveGit } from "./gitserve.js";
import { readShared } from "./shared.js";
import type { AppReleases } from "./apps.js";
import { isAllowedRemote, isLoopback, sameAddress } from "./net.js";
import { Desk, DeskError } from "./desk.js";
import { Store, StoreError, type Developer } from "./store.js";

export const DEFAULT_PORT = 7420;

export interface HostOptions {
  store: Store;
  /** Addresses to listen on: the Tailscale IP and 127.0.0.1 (decisions 2, 10). Port 0 picks a free one. */
  listen: { host: string; port: number }[];
  log?: Logger;
  /** Decision 11: ping every 15 s, offline after 45 s of silence. */
  heartbeatMs?: number;
  deadAfterMs?: number;
  /** How long a new connection has to say hello or join. */
  helloTimeoutMs?: number;
  /** How long a state query waits for its reply. */
  queryTimeoutMs?: number;
  /** Failed joins allowed per address in 10 minutes. */
  maxFailedJoins?: number;
  now?: () => Date;
  /** Filled by later features: what a developer gets back after a reconnect (decision 8). */
  restore?: (developer: Developer) => Record<string, unknown>;
  /** Questions and routing (host 0002). Without it, question messages are refused. */
  desk?: Desk;
  /** How often the desk's hand-on sweep runs. */
  sweepMs?: number;
  /** The codebase folder; when given, its clone is served read-only at /git/root (host 0004 decision 1). */
  codebase?: string;
  /** The desktop app's published builds: /download, /app/, the version in the welcome (host 0005). */
  app?: AppReleases;
  /** Treat connections from this machine as the host's own computer (default true); tests that play remote developers on one machine turn it off. */
  localDevelopers?: boolean;
  /**
   * Behind the hub (host 0007): the key of the hub's passes. Then every connection must carry a
   * valid pass (hub 0001 decision 2); joins, invites and revokes belong to the hub.
   */
  hubKey?: Buffer;
}

/** Message handlers later features plug in (host 0004: commands, recommended changes, build jobs). */
export interface HostExtension {
  types: string[];
  ownerOnly?: string[];
  /** Returns the reply (default: ok); throwing replies with a conflict error. */
  handle(developer: Developer, message: ClientMessage): ({ type: HostMessage["type"] } & Record<string, unknown>) | void | undefined;
  /** A developer signed in (deliver what waited for them). */
  connected?(developer: Developer): void;
}

interface Connection {
  ws: WebSocket;
  remote: string;
  lastSeen: number;
  developer: Developer | null;
  helloTimer: NodeJS.Timeout | null;
  /** Behind the hub: who the hub says this is (host 0007). */
  pass: Pass | null;
}

type HostState = "running" | "paused" | "stopping" | "shutting_down";

/** Approvals of outward steps (host 0003 decision 4), plugged in by the coordinator. */
export interface ApprovalHandler {
  pending(): { approvalId: number; requestedBy: "lead" | "builder"; what: string; why: string }[];
  decide(approvalId: number, approve: boolean, note?: string): void;
}

export interface HostEvents {
  online: [developer: Developer];
  offline: [developer: Developer];
  /** A message for the project's owners (approvals, planning), e.g. for phone notifications (host 0008 decision 5). */
  toOwner: [message: WithoutId<HostMessage>];
}

export class Host extends EventEmitter<HostEvents> {
  private readonly store: Store;
  private readonly log: Logger;
  private readonly opts: Required<Omit<HostOptions, "store" | "log" | "restore" | "listen" | "desk" | "codebase" | "app" | "localDevelopers" | "hubKey">>;
  private readonly hubKey: Buffer | null;
  private readonly localDevelopers: boolean;
  private readonly app: AppReleases | null;
  readonly desk: Desk | null;
  private readonly codebase: string | null;
  private sweeper: NodeJS.Timeout | null = null;
  private readonly listenOn: { host: string; port: number }[];
  private readonly restore: (developer: Developer) => Record<string, unknown>;
  private readonly servers: Server[] = [];
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 });
  private readonly connections = new Set<Connection>();
  /** The one live connection per developer (decision 6). */
  private readonly online = new Map<number, Connection>();
  private readonly failedJoins = new Map<string, number[]>();
  private readonly pendingQueries = new Map<string, { resolve: (s: Record<string, unknown>) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private heartbeat: NodeJS.Timeout | null = null;
  private state: HostState = "running";
  private stateReason: string | undefined;

  constructor(options: HostOptions) {
    super();
    this.store = options.store;
    this.log = options.log ?? silentLogger;
    this.listenOn = options.listen;
    this.restore = options.restore ?? (() => ({}));
    this.desk = options.desk ?? null;
    this.codebase = options.codebase ?? null;
    this.app = options.app ?? null;
    this.localDevelopers = options.localDevelopers ?? true;
    this.hubKey = options.hubKey ?? null;
    this.desk?.attach(
      (developerId, message) => {
        const conn = this.online.get(developerId);
        if (conn) this.send(conn, message);
        // Questions changed: what waits for each PC may have too (host 0008 decision 6).
        if (message.type === "waiting") this.scheduleStatus();
      },
      (developerId) => this.online.has(developerId),
      (developerId) => this.deviceOf(developerId),
    );
    this.opts = {
      heartbeatMs: options.heartbeatMs ?? 15_000,
      deadAfterMs: options.deadAfterMs ?? 45_000,
      helloTimeoutMs: options.helloTimeoutMs ?? 10_000,
      queryTimeoutMs: options.queryTimeoutMs ?? 10_000,
      maxFailedJoins: options.maxFailedJoins ?? 10,
      sweepMs: options.sweepMs ?? 15_000,
      now: options.now ?? (() => new Date()),
    };
  }

  // ---- lifecycle --------------------------------------------------------------

  async start(): Promise<{ host: string; port: number }[]> {
    const bound: { host: string; port: number }[] = [];
    for (const { host, port } of this.listenOn) {
      const server = createServer((req, res) => {
        // The clone, read-only (host 0004), and the desktop app (host 0005); nothing else over plain HTTP.
        const pass = this.passOf(req);
        const authenticate = (token: string) => {
          // Behind the hub, the hub checked the token and vouches with its pass (host 0007).
          if (this.hubKey) return pass ? this.store.hubDeveloper(pass, this.opts.now()) : null;
          const found = this.store.developerByToken(token);
          return found && "developer" in found && !found.developer.revoked ? found.developer : null;
        };
        if (isAllowedRemote(req.socket.remoteAddress ?? "")) {
          if (this.app && this.app.serve(req, res, authenticate, this.codebaseName)) return;
          if (this.codebase && serveGit(req, res, { codebase: this.codebase, authenticate, log: (m) => this.log("info", m) })) return;
        }
        res.writeHead(404).end();
      });
      server.on("upgrade", (req, socket, head) => this.upgrade(req, socket, head));
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => resolve());
      });
      this.servers.push(server);
      const addr = server.address() as AddressInfo;
      bound.push({ host, port: addr.port });
      this.log("info", `listening on ws://${host}:${addr.port}/ws`);
    }
    this.heartbeat = setInterval(() => this.beat(), this.opts.heartbeatMs);
    // A build published by `huddle-host publish-app` (its own process) is announced to everyone connected.
    this.app?.watch((version) => {
      this.log("info", `desktop app ${version} published`);
      for (const c of this.online.values()) this.send(c, { type: "app.available", version });
    });
    if (this.desk) {
      this.sweeper = setInterval(() => {
        try {
          this.desk!.sweep();
        } catch (e) {
          this.log("error", `sweep failed: ${(e as Error).message}`);
        }
      }, this.opts.sweepMs);
    }
    return bound;
  }

  async stop(): Promise<void> {
    this.setState("shutting_down");
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.app?.stop();
    if (this.sweeper) clearInterval(this.sweeper);
    // Wait until every socket has closed, so no close handler touches the store after this.
    await Promise.all(
      [...this.connections].map(
        (c) =>
          new Promise<void>((resolve) => {
            if (c.ws.readyState === WebSocket.CLOSED) return resolve();
            const force = setTimeout(() => c.ws.terminate(), 1000);
            c.ws.once("close", () => {
              clearTimeout(force);
              resolve();
            });
            c.ws.close(1001, "host shutting down");
          }),
      ),
    );
    for (const q of this.pendingQueries.values()) {
      clearTimeout(q.timer);
      q.reject(new Error("host shutting down"));
    }
    this.pendingQueries.clear();
    await Promise.all(this.servers.map((s) => new Promise<void>((r) => { s.closeAllConnections(); s.close(() => r()); })));
    this.wss.close();
    this.log("info", "stopped");
  }

  private approvals: ApprovalHandler | null = null;
  private extensions: HostExtension[] = [];

  use(extension: HostExtension): void {
    this.extensions.push(extension);
  }

  /** Sends to one developer if they're connected; false otherwise. */
  /** A connection from this machine: localhost or one of the addresses the host listens on. Behind the hub, the pass says. */
  private isLocalConn(conn: Connection): boolean {
    return this.hubKey ? conn.pass?.local === true : this.isLocalRemote(conn.remote);
  }

  private isLocalRemote(remote: string): boolean {
    if (this.localDevelopers === false) return false;
    return isLoopback(remote) || this.listenOn.some((l) => sameAddress(l.host, remote));
  }

  /** The device a connected developer uses (product 0005 decision 8): the hub's pass says; a PC otherwise. */
  deviceOf(developerId: number): Device | null {
    const conn = this.online.get(developerId);
    return conn ? (conn.pass?.device ?? "pc") : null;
  }

  private waitingForPcOf: ((developerId: number) => WaitingForPc[]) | null = null;

  /** What waits for each person's PC, for their status (host 0008 decision 6). */
  setWaitingForPc(fn: (developerId: number) => WaitingForPc[]): void {
    this.waitingForPcOf = fn;
  }

  private agentsNow: (() => AgentStatus[]) | null = null;
  private agentsTimer: NodeJS.Timeout | null = null;

  /** What the agents are doing, for everyone's status (host 0009). */
  setAgents(fn: () => AgentStatus[]): void {
    this.agentsNow = fn;
  }

  /** The agents' status changed: everyone gets it, at most about once a second (host 0009 decision 6). */
  agentsChanged(): void {
    if (this.agentsTimer) return;
    this.agentsTimer = setTimeout(() => {
      this.agentsTimer = null;
      this.broadcastStatus();
    }, 1000);
    this.agentsTimer.unref?.();
  }

  /** Sends everyone their status again, e.g. after what waits for their PC changed. */
  refreshStatus(): void {
    this.broadcastStatus();
  }

  private statusTimer: NodeJS.Timeout | null = null;

  /** A status refresh a moment later, once for a burst of changes. */
  private scheduleStatus(): void {
    if (this.statusTimer || !this.waitingForPcOf) return;
    this.statusTimer = setTimeout(() => {
      this.statusTimer = null;
      this.broadcastStatus();
    }, 100);
    this.statusTimer.unref?.();
  }

  /** Whether a developer is connected from the host's own computer (host 0004 decision 10). */
  isLocal(developerId: number): boolean {
    const conn = this.online.get(developerId);
    return !!conn && this.isLocalConn(conn);
  }

  // ---- behind the hub (host 0007) ---------------------------------------------

  /** Closes a person's connection: their access was removed or changed at the hub. */
  disconnectHub(hubId: number, reason: string, elsewhere?: Device): void {
    for (const [developerId, conn] of this.online) {
      if (this.store.hubIdOf(developerId) === hubId) this.refuse(conn, elsewhere ? "duplicate" : "revoked", reason);
    }
  }

  /** Who is connected and what waits for whom, for the hub's badges (product 0004 decision 14). */
  hubState(): { connected: number[]; waiting: { hubId: number; questions: number; pc?: number }[] } {
    const connected = [...this.online.keys()].map((id) => this.store.hubIdOf(id)).filter((h): h is number => h !== null);
    const waiting = this.desk
      ? this.store.hubDevelopers().map((d) => {
          const pc = this.waitingForPcOf?.(d.id).length ?? 0;
          return { hubId: d.hubId, questions: this.desk!.waitingFor(d.id).count, ...(pc ? { pc } : {}) };
        })
      : [];
    return { connected, waiting };
  }

  sendTo(developerId: number, message: WithoutId<HostMessage>): boolean {
    const conn = this.online.get(developerId);
    if (!conn || conn.ws.readyState !== WebSocket.OPEN) return false;
    this.send(conn, message);
    return true;
  }

  private requiresField(): { requires?: Record<string, string> } {
    if (!this.codebase) return {};
    try {
      const r = readShared(this.codebase).requires;
      return r ? { requires: r } : {};
    } catch {
      return {}; // a broken huddle.json shouldn't stop anyone from signing in
    }
  }

  /** The codebase's folder name, e.g. "Game" (the default folder of a developer's copy). */
  get codebaseName(): string {
    return this.codebase ? basename(this.codebase) : "Huddle";
  }

  isOnline(developerId: number): boolean {
    return this.online.has(developerId);
  }

  attachApprovals(handler: ApprovalHandler): void {
    this.approvals = handler;
  }

  /** Sends to everyone connected (the feature overview changed, host 0006). */
  broadcast(message: WithoutId<HostMessage>): void {
    for (const c of this.online.values()) if (c.developer) this.send(c, message);
  }

  /** Sends to every connected owner (approvals). */
  sendToOwner(message: WithoutId<HostMessage>): void {
    for (const c of this.online.values()) if (c.developer?.role === "owner") this.send(c, message);
    this.emit("toOwner", message);
  }

  /** Host running, or paused e.g. at the usage limit (product decision 25). */
  setState(state: HostState, reason?: string): void {
    this.state = state;
    this.stateReason = reason;
    this.broadcastStatus();
  }

  onlineDevelopers(): Developer[] {
    return [...this.online.values()].map((c) => c.developer!);
  }

  /** Asks a connected client about its state; the host keeps none itself (product decision 22). */
  query(developerName: string, what: string): Promise<Record<string, unknown>> {
    const conn = [...this.online.values()].find((c) => c.developer!.name.toLowerCase() === developerName.toLowerCase());
    if (!conn) return Promise.reject(new Error(`${developerName} is not connected`));
    const id = newId();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingQueries.delete(id);
        reject(new Error(`${developerName} didn't answer the state query in time`));
      }, this.opts.queryTimeoutMs);
      this.pendingQueries.set(id, { resolve, reject, timer });
      this.send(conn, { type: "state.query", id, what } as HostMessage);
    });
  }

  // ---- connections ------------------------------------------------------------

  private upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const remote = req.socket.remoteAddress;
    if (!isAllowedRemote(remote)) {
      this.log("warn", `refused a connection from ${remote ?? "unknown"}: not Tailscale or localhost`);
      socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    if (new URL(req.url ?? "/", "http://host").pathname !== "/ws") {
      socket.end("HTTP/1.1 404 Not Found\r\n\r\n");
      return;
    }
    const pass = this.passOf(req);
    if (this.hubKey && !pass) {
      this.log("warn", `refused a connection from ${remote}: no valid pass from the hub`);
      socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
      return;
    }
    this.wss.handleUpgrade(req, socket, head, (ws) => this.accept(ws, remote!, pass));
  }

  /** Behind the hub: the pass on a forwarded request, if valid (hub 0001 decision 2). */
  private passOf(req: IncomingMessage): Pass | null {
    if (!this.hubKey) return null;
    const h = req.headers[PASS_HEADER];
    return verifyPass(Array.isArray(h) ? h[0] : h, this.hubKey, this.opts.now().getTime());
  }

  private accept(ws: WebSocket, remote: string, pass: Pass | null = null): void {
    const conn: Connection = { ws, remote, lastSeen: Date.now(), developer: null, helloTimer: null, pass };
    this.connections.add(conn);
    conn.helloTimer = setTimeout(() => this.refuse(conn, "timeout", "no hello received in time"), this.opts.helloTimeoutMs);
    ws.on("pong", () => (conn.lastSeen = Date.now()));
    ws.on("ping", () => (conn.lastSeen = Date.now()));
    ws.on("message", (data, isBinary) => {
      conn.lastSeen = Date.now();
      if (isBinary) return this.reject(conn, undefined, "bad_message", "binary messages aren't supported");
      this.handle(conn, data.toString());
    });
    ws.on("close", () => this.closed(conn));
    ws.on("error", (e) => this.log("warn", `connection error from ${remote}: ${e.message}`));
  }

  private closed(conn: Connection): void {
    if (conn.helloTimer) clearTimeout(conn.helloTimer);
    this.connections.delete(conn);
    const d = conn.developer;
    if (d && this.online.get(d.id) === conn) {
      this.online.delete(d.id);
      this.store.touch(d.id, this.opts.now());
      this.log("info", `${d.name} disconnected`);
      this.emit("offline", d);
      this.broadcastStatus();
    }
  }

  /** Pings everyone; a connection silent for 45 s counts as gone (decision 11). */
  private beat(): void {
    const now = Date.now();
    for (const c of this.connections) {
      if (now - c.lastSeen > this.opts.deadAfterMs) {
        this.log("info", `${c.developer?.name ?? c.remote} timed out`);
        c.ws.terminate();
      } else if (c.ws.readyState === WebSocket.OPEN) {
        c.ws.ping();
      }
    }
  }

  private handle(conn: Connection, raw: string): void {
    const parsed = parseClientMessage(raw);
    if (!parsed.ok) {
      if (!conn.developer) return this.refuse(conn, "bad_message", `bad first message: ${parsed.error}`);
      // A newer client minor version may send types this host doesn't know yet.
      return this.reject(conn, parsed.id, parsed.type && !KNOWN_TYPES.has(parsed.type) ? "unknown_type" : "bad_message", parsed.error);
    }
    const m = parsed.message;
    if (!conn.developer) {
      if (m.type === "hello") return this.hello(conn, m);
      if (m.type === "join") return this.join(conn, m);
      return this.refuse(conn, "bad_message", "say hello or join first", m.id);
    }
    switch (m.type) {
      case "hello":
      case "join":
        return this.reject(conn, m.id, "bad_message", "already connected");
      case "invite.create":
        return this.inviteCreate(conn, m);
      case "developer.revoke":
        return this.revoke(conn, m);
      case "developers.list":
        return this.listDevelopers(conn, m);
      case "state.reply": {
        const q = this.pendingQueries.get(m.replyTo);
        if (!q) return;
        clearTimeout(q.timer);
        this.pendingQueries.delete(m.replyTo);
        return m.error !== undefined ? q.reject(new Error(m.error)) : q.resolve(m.state ?? {});
      }
      case "messages.history":
        return this.send(conn, { type: "messages", replyTo: m.id, entries: this.store.messageHistory(conn.developer!.id) });
      case "approval.decision": {
        if (!this.ownerOnly(conn, m.id)) return;
        if (!this.approvals) return this.reject(conn, m.id, "not_allowed", "nothing on this host asks for approvals");
        try {
          this.approvals.decide(m.approvalId, m.approve, m.note);
          return this.send(conn, { type: "ok", replyTo: m.id });
        } catch (e) {
          return this.reject(conn, m.id, "conflict", (e as Error).message);
        }
      }
      default: {
        const ext = this.extensions.find((e) => e.types.includes(m.type));
        if (ext) return this.extensionMessage(conn, ext, m);
        return this.deskMessage(conn, m);
      }
    }
  }

  private extensionMessage(conn: Connection, ext: HostExtension, m: ClientMessage): void {
    if (ext.ownerOnly?.includes(m.type) && !this.ownerOnly(conn, m.id)) return;
    try {
      const reply = ext.handle(conn.developer!, m);
      // Output chunks stream without replies; files are acknowledged, so a client sends them one at a time.
      if (m.type === "command.output") return;
      this.send(conn, reply ? { ...reply, replyTo: m.id } as WithoutId<HostMessage> : { type: "ok", replyTo: m.id });
    } catch (e) {
      this.reject(conn, m.id, "conflict", (e as Error).message);
    }
  }

  /** Question messages (host 0002), handed to the desk. */
  private deskMessage(conn: Connection, m: ClientMessage): void {
    const desk = this.desk;
    if (!desk) return this.reject(conn, m.id, "not_allowed", "this host has no question desk");
    const me = conn.developer!;
    const ownerOnly = ["collision.decide", "queue.list", "question.handOn", "activity.list"];
    if (ownerOnly.includes(m.type) && !this.ownerOnly(conn, m.id)) return;
    try {
      switch (m.type) {
        case "batch.request": {
          const batch = desk.requestBatch(me.id);
          return this.send(conn, batch ? { ...batch, replyTo: m.id } : { type: "batch.none", replyTo: m.id });
        }
        case "batch.answers": {
          desk.submit(me.id, m.batchId, m.answers, m.stop ?? false);
          this.send(conn, { type: "ok", replyTo: m.id });
          if (m.next && !m.stop) {
            // "Submit and get next batch" (product decision 21).
            const batch = desk.requestBatch(me.id);
            this.send(conn, batch ?? { type: "batch.none" });
          }
          return;
        }
        case "question.clarify":
          desk.clarify(me.id, m.batchId, m.questionId, m.text);
          return this.send(conn, { type: "ok", replyTo: m.id });
        case "lead.message":
          desk.messageLead(me.id, m.text, m.questionId);
          return this.send(conn, { type: "ok", replyTo: m.id });
        case "collision.choice":
          desk.collisionChoice(me.id, m.collisionId, m.choice);
          return this.send(conn, { type: "ok", replyTo: m.id });
        case "collision.decide":
          desk.collisionDecide(m.collisionId, { answerId: m.answerId, text: m.text });
          return this.send(conn, { type: "ok", replyTo: m.id });
        case "queue.list":
          return this.send(conn, { type: "queue", replyTo: m.id, questions: desk.queue() });
        case "question.handOn":
          desk.handOn(m.questionId, m.to);
          return this.send(conn, { type: "ok", replyTo: m.id });
        case "activity.list":
          return this.send(conn, { type: "activity", replyTo: m.id, entries: desk.activity(m.limit ?? 50) });
      }
    } catch (e) {
      if (e instanceof DeskError) return this.reject(conn, m.id, e.code, e.message);
      this.log("error", `desk error: ${(e as Error).stack ?? e}`);
      this.reject(conn, m.id, "bad_message", "the host couldn't do that");
    }
  }

  private versionOk(conn: Connection, m: { id: string; version: string }): boolean {
    const v = checkVersion(m.version);
    if (v.ok) return true;
    const message =
      v.update === "client"
        ? `this host speaks protocol ${PROTOCOL_VERSION}; update the Huddle client`
        : `this client speaks protocol ${m.version}, newer than the host's ${PROTOCOL_VERSION}; the host needs updating`;
    this.refuse(conn, "version_mismatch", message, m.id, v.update);
    return false;
  }

  private hello(conn: Connection, m: Extract<ClientMessage, { type: "hello" }>): void {
    if (!this.versionOk(conn, m)) return;
    // Behind the hub the pass says who this is; the token was the hub's business (host 0007).
    if (this.hubKey) return this.signIn(conn, this.store.hubDeveloper(conn.pass!, this.opts.now()), m.id);
    const found = this.store.developerByToken(m.token);
    if (!found) return this.refuse(conn, "bad_token", "unknown token; join again with an invite code", m.id);
    if ("replaced" in found) {
      return this.refuse(conn, "replaced", "this developer has joined from another device; this one is signed out", m.id);
    }
    if (found.developer.revoked) return this.refuse(conn, "revoked", "your access to this host was revoked", m.id);
    this.signIn(conn, found.developer, m.id);
  }

  private join(conn: Connection, m: Extract<ClientMessage, { type: "join" }>): void {
    if (!this.versionOk(conn, m)) return;
    if (this.hubKey) return this.refuse(conn, "bad_message", "join at the hub: this project's host takes its people from there", m.id);
    if (this.tooManyFailedJoins(conn.remote)) {
      return this.refuse(conn, "too_many_attempts", "too many wrong invite codes; wait a few minutes", m.id);
    }
    const r = this.store.redeemInvite(m.code, this.opts.now());
    if (!r.ok) {
      this.failedJoin(conn.remote);
      return this.refuse(conn, r.reason, r.message, m.id);
    }
    this.log("info", r.newDevice ? `${r.developer.name} joined from a new device` : `${r.developer.name} joined as ${r.developer.role}`);
    if (r.newDevice) {
      const old = this.online.get(r.developer.id);
      if (old) this.refuse(old, "replaced", "you joined from another device; this one is signed out");
    }
    this.signIn(conn, r.developer, m.id, r.token);
  }

  private signIn(conn: Connection, developer: Developer, replyTo: string, token?: string): void {
    if (conn.helloTimer) clearTimeout(conn.helloTimer);
    conn.helloTimer = null;
    const previous = this.online.get(developer.id);
    if (previous && previous !== conn) {
      // Same token again: the old connection is stale or a second copy of the client (decision 6).
      this.online.delete(developer.id);
      this.refuse(previous, "duplicate", "you connected again from another window or computer with the same sign-in; this one is closed");
    }
    conn.developer = developer;
    this.online.set(developer.id, conn);
    this.store.touch(developer.id, this.opts.now());
    this.log("info", `${developer.name} connected from ${conn.remote}`);
    this.send(conn, {
      type: "welcome",
      replyTo,
      developer: { name: developer.name, role: developer.role },
      ...(token ? { token } : {}),
      status: this.statusBody(developer.id),
      restore: this.restore(developer),
      codebase: this.codebaseName,
      ...(this.app?.latest() ? { app: { version: this.app.latest()!.version } } : {}),
      ...this.requiresField(),
      // On the host's own computer the app uses the codebase itself (host 0004 decision 10).
      ...(this.codebase && this.isLocalConn(conn) ? { local: { codebase: this.codebase } } : {}),
    });
    this.emit("online", developer);
    this.broadcastStatus(conn);
    // Their open batch, collisions waiting on them, the lead's replies, the waiting count (decision 8).
    this.desk?.connected(developer);
    for (const ext of this.extensions) ext.connected?.(developer);
    if (developer.role === "owner" && this.approvals) {
      for (const a of this.approvals.pending()) this.send(conn, { type: "approval", ...a });
    }
  }

  // ---- owner actions ----------------------------------------------------------

  private ownerOnly(conn: Connection, id: string): boolean {
    if (conn.developer!.role === "owner") return true;
    this.reject(conn, id, "not_allowed", "only the owner can do this");
    return false;
  }

  private inviteCreate(conn: Connection, m: Extract<ClientMessage, { type: "invite.create" }>): void {
    if (!this.ownerOnly(conn, m.id)) return;
    if (this.hubKey) return this.reject(conn, m.id, "not_allowed", "invites are made at the hub (its Users tab)");
    try {
      const spec = m.forDeveloper !== undefined ? { forDeveloper: m.forDeveloper } : { name: m.name!, role: m.role ?? "developer" };
      const { code, invite } = this.store.createInvite(spec, this.opts.now());
      this.log("info", `invite created for ${invite.name}${invite.developerId !== null ? " (new device)" : ` as ${invite.role}`}`);
      this.send(conn, {
        type: "invite.code",
        replyTo: m.id,
        code,
        developer: invite.name,
        role: invite.role,
        newDevice: invite.developerId !== null,
        expiresAt: invite.expiresAt,
      });
    } catch (e) {
      this.storeError(conn, m.id, e);
    }
  }

  private revoke(conn: Connection, m: Extract<ClientMessage, { type: "developer.revoke" }>): void {
    if (!this.ownerOnly(conn, m.id)) return;
    if (this.hubKey) return this.reject(conn, m.id, "not_allowed", "people are managed at the hub (its Users and Access tabs)");
    try {
      const d = this.store.revoke(m.developer, this.opts.now());
      this.log("info", `${d.name} was revoked`);
      const live = this.online.get(d.id);
      if (live) this.refuse(live, "revoked", "your access to this host was revoked");
      this.send(conn, { type: "ok", replyTo: m.id });
    } catch (e) {
      this.storeError(conn, m.id, e);
    }
  }

  private listDevelopers(conn: Connection, m: Extract<ClientMessage, { type: "developers.list" }>): void {
    if (!this.ownerOnly(conn, m.id)) return;
    this.send(conn, {
      type: "developers",
      replyTo: m.id,
      developers: this.store.developers().map((d) => ({
        name: d.name,
        role: d.role,
        createdAt: d.createdAt,
        lastSeenAt: d.lastSeenAt,
        online: this.online.has(d.id),
        revoked: d.revoked,
      })),
    });
  }

  // ---- sending ----------------------------------------------------------------

  /** The status for one person: the shared part, plus what waits for their PC (2.1). */
  private statusBody(developerId?: number) {
    const waiting = developerId !== undefined && this.waitingForPcOf ? this.waitingForPcOf(developerId) : [];
    return {
      state: this.state,
      ...(this.stateReason ? { reason: this.stateReason } : {}),
      online: this.onlineDevelopers().map((d) => ({ name: d.name, role: d.role, ...(this.hubKey ? { device: this.deviceOf(d.id) ?? "pc" } : {}) })),
      ...(waiting.length ? { waitingForPc: waiting.slice(0, 50) } : {}),
      ...(this.agentsNow ? { agents: this.agentsNow() } : {}),
    };
  }

  private broadcastStatus(except?: Connection): void {
    for (const c of this.online.values()) if (c !== except && c.developer) this.send(c, { type: "status", ...this.statusBody(c.developer.id) });
  }

  private send(conn: Connection, message: WithoutId<HostMessage> | HostMessage): void {
    if (conn.ws.readyState !== WebSocket.OPEN) return;
    conn.ws.send(JSON.stringify({ id: newId(), ...message }));
  }

  private reject(conn: Connection, replyTo: string | undefined, code: "bad_message" | "not_allowed" | "not_found" | "conflict" | "unknown_type", message: string): void {
    // The protocol caps an error's text at 500 characters (a long list of expected types would pass it).
    this.send(conn, { type: "error", ...(replyTo ? { replyTo } : {}), code, message: message.length > 500 ? `${message.slice(0, 497)}...` : message });
  }

  private storeError(conn: Connection, replyTo: string, e: unknown): void {
    if (e instanceof StoreError) return this.reject(conn, replyTo, e.code, e.message);
    this.log("error", `store error: ${(e as Error).message}`);
    this.reject(conn, replyTo, "bad_message", "the host couldn't do that");
  }

  /** Refuses with a reason and closes (decision 7 and friends). */
  private refuse(conn: Connection, reason: RefusedReason, message: string, replyTo?: string, update?: "client" | "host"): void {
    this.send(conn, {
      type: "refused",
      ...(replyTo ? { replyTo } : {}),
      reason,
      message,
      hostVersion: PROTOCOL_VERSION,
      ...(update ? { update } : {}),
    });
    if (conn.developer && this.online.get(conn.developer.id) === conn) {
      this.online.delete(conn.developer.id);
      this.store.touch(conn.developer.id, this.opts.now());
      this.emit("offline", conn.developer);
      this.broadcastStatus(conn);
    }
    conn.developer = null;
    conn.ws.close(4000, reason);
  }

  private tooManyFailedJoins(remote: string): boolean {
    const cutoff = Date.now() - 10 * 60_000;
    const recent = (this.failedJoins.get(remote) ?? []).filter((t) => t > cutoff);
    this.failedJoins.set(remote, recent);
    return recent.length >= this.opts.maxFailedJoins;
  }

  private failedJoin(remote: string): void {
    const list = this.failedJoins.get(remote) ?? [];
    list.push(Date.now());
    this.failedJoins.set(remote, list);
  }
}

const KNOWN_TYPES = new Set([
  "hello", "join", "invite.create", "developer.revoke", "developers.list", "state.reply",
  "batch.request", "batch.answers", "question.clarify", "lead.message", "collision.choice",
  "collision.decide", "queue.list", "question.handOn", "activity.list",
]);
