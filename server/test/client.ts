// A scripted client for the integration tests: sends messages and waits for replies.
import { newId, parseHostMessage, PROTOCOL_VERSION, type HostMessage } from "@huddle/protocol";
import { WebSocket } from "ws";

export class TestClient {
  readonly ws: WebSocket;
  readonly received: HostMessage[] = [];
  private waiters: { match: (m: HostMessage) => boolean; resolve: (m: HostMessage) => void }[] = [];
  readonly closed: Promise<{ code: number; reason: string }>;
  readonly opened: Promise<void>;

  constructor(url: string, opts: { autoPong?: boolean; headers?: Record<string, string> } = {}) {
    this.ws = new WebSocket(url, { autoPong: opts.autoPong ?? true, ...(opts.headers ? { headers: opts.headers } : {}) });
    this.opened = new Promise((resolve, reject) => {
      this.ws.once("open", () => resolve());
      this.ws.once("error", reject);
    });
    this.closed = new Promise((resolve) => this.ws.once("close", (code, reason) => resolve({ code, reason: reason.toString() })));
    this.ws.on("message", (data) => {
      const p = parseHostMessage(data.toString());
      if (!p.ok) throw new Error(`host sent a bad message: ${p.error}`);
      this.received.push(p.message);
      const i = this.waiters.findIndex((w) => w.match(p.message));
      if (i >= 0) this.waiters.splice(i, 1)[0]!.resolve(p.message);
    });
  }

  static async connect(url: string, opts?: { autoPong?: boolean; headers?: Record<string, string> }): Promise<TestClient> {
    const c = new TestClient(url, opts);
    await c.opened;
    return c;
  }

  send(message: Record<string, unknown>): string {
    const id = (message.id as string) ?? newId();
    this.ws.send(JSON.stringify({ id, ...message }));
    return id;
  }

  /** The next message (already received or still to come) that matches. */
  next<T extends HostMessage["type"]>(type: T, match: (m: Extract<HostMessage, { type: T }>) => boolean = () => true, timeoutMs = 5000): Promise<Extract<HostMessage, { type: T }>> {
    const test = (m: HostMessage) => m.type === type && match(m as Extract<HostMessage, { type: T }>);
    const i = this.received.findIndex(test);
    if (i >= 0) return Promise.resolve(this.received.splice(i, 1)[0] as Extract<HostMessage, { type: T }>);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no ${type} within ${timeoutMs} ms`)), timeoutMs);
      this.waiters.push({
        match: test,
        resolve: (m) => {
          clearTimeout(timer);
          const j = this.received.indexOf(m);
          if (j >= 0) this.received.splice(j, 1);
          resolve(m as Extract<HostMessage, { type: T }>);
        },
      });
    });
  }

  /** Sends a request and waits for the reply to it. */
  async request<T extends HostMessage["type"]>(message: Record<string, unknown>, type: T) {
    const id = this.send(message);
    return this.next(type, (m) => "replyTo" in m && m.replyTo === id);
  }

  hello(token: string, version = PROTOCOL_VERSION) {
    return this.send({ type: "hello", version, token, client: { name: "test", version: "0" } });
  }

  join(code: string, version = PROTOCOL_VERSION) {
    return this.send({ type: "join", version, code, client: { name: "test", version: "0" } });
  }

  close() {
    this.ws.close();
  }
}
