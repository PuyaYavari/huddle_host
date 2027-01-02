#!/usr/bin/env node
// huddle-host: start the host for a codebase, or manage invites from the host machine.
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { HostToHub, HubToHost, type HostSetup, type ProjectSettings } from "@huddle/protocol";
import { SdkAgentRunner } from "./agent.js";
import { AppReleases, KEEP_BUILDS } from "./apps.js";
import { CommandCenter } from "./commands.js";
import { Coordinator } from "./coordinator.js";
import { BuildQueue } from "./jobs.js";
import { AgentActivity } from "./activity.js";
import { Planning } from "./planning.js";
import { Recommendations } from "./recommendations.js";
import { ProjectSetup } from "./setup.js";
import { DEFAULT_AGE_LIMIT_MS, DEFAULT_HAND_ON_MS, Desk } from "./desk.js";
import { DEFAULT_PORT, Host } from "./host.js";
import { startLeadConsole } from "./leadconsole.js";
import { createLogger } from "./log.js";
import { tailscaleIp } from "./net.js";
import { dataDirFor } from "./paths.js";
import { Store, StoreError } from "./store.js";

const USAGE = `Usage:
  huddle-host start [--codebase <dir>] [--port ${DEFAULT_PORT}] [--data <dir>] [--tailscale-ip <ip> | --local-only] [--lead | --lead-console]
  huddle-host invite --name <name> [--role developer|owner]   invite a new developer (the first owner too)
  huddle-host invite --for <name>                             a new device for an existing developer
  huddle-host developers                                      list developers
  huddle-host publish-app [--from <folder>]                   publish the desktop app built with \`npm run dist\` in client/
                                                              (default --from: the client's release folder next to this host)
  huddle-host export-people                                   the developers and their token hashes as JSON (for the hub's adopt)
  --hub           started by the hub (host 0007): settings and the pass key come over IPC; localhost only
  --lead          run the Claude lead and builder (host config: <data>/host.json)
  --lead-console  type the lead's actions yourself, for trying things
Common: --codebase <dir> (default: the current folder), --data <dir> (default: a Huddle folder per codebase)`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    codebase: { type: "string" },
    data: { type: "string" },
    port: { type: "string" },
    "tailscale-ip": { type: "string" },
    "local-only": { type: "boolean" },
    "lead-console": { type: "boolean" },
    lead: { type: "boolean" },
    hub: { type: "boolean" },
    name: { type: "string" },
    role: { type: "string" },
    for: { type: "string" },
    from: { type: "string" },
    help: { type: "boolean", short: "h" },
  },
});

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

const command = positionals[0];
if (values.help || !command) {
  console.log(USAGE);
  process.exit(values.help ? 0 : 1);
}

const codebase = resolve(values.codebase ?? ".");
if (!existsSync(codebase) || !statSync(codebase).isDirectory()) fail(`not a folder: ${codebase}`);
const dataDir = resolve(values.data ?? dataDirFor(codebase));
const store = new Store(join(dataDir, "huddle.db"));

switch (command) {
  case "start": {
    const port = values.port ? Number(values.port) : DEFAULT_PORT;
    if (!Number.isInteger(port) || port < 0 || port > 65535) fail(`bad port: ${values.port}`);
    const log = createLogger(join(dataDir, "huddle.log"));
    const listen = [{ host: "127.0.0.1", port }];
    // Behind the hub (host 0007): wait for its init (the pass key, the settings) over IPC.
    const hub = values.hub ? await hubInit() : null;
    if (!values["local-only"] && !hub) {
      const ip = values["tailscale-ip"] ?? (await tailscaleIp());
      if (ip) listen.push({ host: ip, port });
      else log("warn", "Tailscale isn't running (or `tailscale` isn't on the PATH): listening on localhost only");
    }
    // Shared settings live in huddle.json in the codebase (host 0004 decision 8): handOnMinutes, ageLimitMinutes so far.
    let handOnMs = DEFAULT_HAND_ON_MS;
    let ageLimitMs = DEFAULT_AGE_LIMIT_MS;
    const configFile = join(codebase, "huddle.json");
    if (existsSync(configFile)) {
      try {
        const shared = JSON.parse(readFileSync(configFile, "utf8")) as { handOnMinutes?: unknown; ageLimitMinutes?: unknown };
        if (typeof shared.handOnMinutes === "number" && shared.handOnMinutes > 0) handOnMs = shared.handOnMinutes * 60_000;
        if (typeof shared.ageLimitMinutes === "number" && shared.ageLimitMinutes > 0) ageLimitMs = shared.ageLimitMinutes * 60_000;
      } catch (e) {
        fail(`huddle.json isn't valid JSON: ${(e as Error).message}`);
      }
    }
    const desk = new Desk({ store, codebase, handOnMs, ageLimitMs });
    const host = new Host({ store, listen, log, desk, codebase, ...(hub ? { hubKey: hub.key } : { app: new AppReleases(dataDir) }) });
    // Host 0004: commands to clients, the build queue, recommended changes.
    const send = (id: number, m: Record<string, unknown> & { type: string }) => host.sendTo(id, m as never);
    const jobs = new BuildQueue({ store, codebase, dataDir, log });
    // Commands for the host's own computer run in the codebase itself: in line with builds (host 0004 decision 11).
    const commands = new CommandCenter({
      store, codebase, dataDir, send, log,
      exclusive: (id) => (host.isLocal(id) ? jobs.hold() : null),
      deviceOf: (id) => host.deviceOf(id),
    });
    host.on("offline", (d) => commands.developerGone(d.id));
    // PC-only work (host 0008): what waits for each person's PC, in their status (decision 6).
    host.setWaitingForPc((id) => [
      ...commands.heldFor(id).map((c) => ({ kind: "command" as const, title: c.what, reason: c.why, since: c.since, yours: true })),
      ...desk.waitingForPc(id).map((q) => ({ kind: "question" as const, title: q.title, reason: q.reason, since: q.since, yours: q.yours })),
    ]);
    commands.on("held", () => host.refreshStatus());
    commands.on("released", () => host.refreshStatus());
    commands.on("outcome", () => host.refreshStatus());
    const lastDevice = new Map<number, "pc" | "phone">();
    const released = new Map<number, number>();
    host.on("online", (d) => {
      // On a PC: held commands go out now (decision 4). Runs before the lead hears the switch.
      released.set(d.id, host.deviceOf(d.id) === "pc" ? commands.releaseFor(d.id) : 0);
      host.refreshStatus();
    });
    const recommendations = new Recommendations({ store, dataDir, send, log });
    host.use(commands);
    host.use(jobs);
    host.use(recommendations);
    // Host 0006: the feature overview, planning topics, proposals, the plan history.
    const planning = new Planning({ store, codebase, log, broadcast: (m) => host.broadcast(m), sendToOwner: (m) => host.sendToOwner(m), queue: () => desk.queue() });
    host.use(planning);
    // Host 0010: a new project being set up (the hub says so), or one whose docs weren't finished yet.
    const setup = hub && (hub.setup || ProjectSetup.unfinished(store))
      ? new ProjectSetup({ store, planning, ...(hub.setup ? { setup: hub.setup } : {}), sendToOwner: (m) => host.sendToOwner(m), toHub })
      : null;
    if (setup) host.use(setup);
    // Host 0009: what the lead and the builder are doing, in everyone's status.
    const activity = new AgentActivity({ store });
    host.use(activity);
    host.setAgents(() => activity.agents());
    activity.on("changed", () => host.agentsChanged());
    setInterval(() => activity.prune(), 24 * 60 * 60 * 1000).unref();
    // "built" and "stopped" notifications, set up behind the hub below (host 0009 decision 7).
    let hubNotify: ((kind: "built" | "stopped", text: string) => void) | null = null;
    let bound: { host: string; port: number }[] = [];
    try {
      bound = await host.start();
    } catch (e) {
      fail(`couldn't start: ${(e as Error).message}`);
    }
    log("info", `codebase ${codebase}; data in ${dataDir}`);
    log("info", `hand-on timer: ${Math.round(handOnMs / 60_000)} min`);
    if (!store.owner() && !hub) log("info", "no owner yet: run `huddle-host invite --name <you> --role owner` and join with the code");
    if (values.lead && values["lead-console"]) fail("give --lead or --lead-console, not both");
    let coordinator: Coordinator | null = null;
    if (values["lead-console"]) startLeadConsole(desk, console.log, { commands, jobs, recommendations, dataDir });
    if (values.lead) {
      const cfg = readHostConfig(join(dataDir, "host.json"));
      // Behind the hub its per-project settings win (product 0004 decision 19).
      const model = hub?.settings.model ?? cfg.model;
      const effort = hub?.settings.effort;
      const runner = new SdkAgentRunner({ cwd: codebase, billing: cfg.billing, ...(model ? { model } : {}), ...(effort ? { effort } : {}), log: (line) => log("info", line) });
      coordinator = new Coordinator({
        store, desk, host, runner, codebase, log, commands, jobs, recommendations, dataDir, planning, activity,
        ...(setup ? { setup } : {}),
        onNotify: (kind: "built" | "stopped", text: string) => hubNotify?.(kind, text),
        ...(cfg.leadContextLimit ? { leadContextLimit: cfg.leadContextLimit } : {}),
        ...(hub
          ? {
              builder: hub.settings.builder,
              onUsage: (u: { tokensIn: number; tokensOut: number; cost: number }) => toHub({ type: "usage", ...u }),
              onLimit: (reason: string, until: number) => toHub({ type: "limit", reason: reason.slice(0, 500), until }),
            }
          : {}),
      });
      host.attachApprovals({ pending: () => coordinator!.pendingApprovals(), decide: (id, ok, note) => coordinator!.decideApproval(id, ok, note) });
      // The lead hears phone/PC switches, low priority (host 0008 decision 3).
      const lead = coordinator;
      host.on("online", (d) => {
        const now = host.deviceOf(d.id) ?? "pc";
        const before = lastDevice.get(d.id);
        lastDevice.set(d.id, now);
        if (now === "phone" && before !== "phone") lead.event(`${d.name} is on their phone: commands and questions that need a PC wait for their PC.`, "low");
        else if (now === "pc" && before === "phone") lead.event(`${d.name} is back on their PC${released.get(d.id) ? `: ${released.get(d.id)} held command(s) went to them` : ""}.`, "low");
      });
      commands.on("held", (c) => lead.event(`Command ${c.commandId} (${c.what}) for ${c.developer} is held until they're on a PC; it runs then.`, "low"));
      coordinator.start();
      if (!setup?.discussing) coordinator.event("The host started. Check the feature index, the docs and the open questions (read_queue), and carry on with whatever is due.");
      log("info", `lead: ${cfg.billing === "subscription" ? "Claude subscription (claude login)" : "API key"}${cfg.model ? `, model ${cfg.model}` : ""}`);
    }
    const shutdown = async () => {
      jobs.stop();
      await coordinator?.stop();
      await host.stop();
      store.close();
      process.exit(0);
    };
    if (!hub) {
      process.on("SIGINT", shutdown);
      process.on("SIGTERM", shutdown);
      break;
    }
    // ---- behind the hub (host 0007) ----
    /** Finishes the current work, takes no new work, then exits: nothing is lost (decision 1). */
    let stopping = false;
    const stopGracefully = async (why: string) => {
      if (stopping) return;
      stopping = true;
      log("info", `stopping (${why}): finishing the current work first`);
      host.setState("stopping", "finishing the current work, then stopping");
      const report = () => {
        const w = new Set(coordinator?.working() ?? []);
        if (jobs.busy) w.add("builder"); // a build or test job counts as the builder's work
        toHub({ type: "stopping", waitingFor: [...w] });
      };
      report();
      const ticker = setInterval(report, 2000);
      await coordinator?.stop();
      await jobs.finish();
      clearInterval(ticker);
      await host.stop();
      store.close();
      log("info", "stopped");
      process.exit(0);
    };
    process.on("message", (raw) => {
      const m = HubToHost.safeParse(raw);
      if (!m.success) return log("warn", `bad message from the hub: ${m.error.message.slice(0, 200)}`);
      switch (m.data.type) {
        case "pause":
          coordinator?.pauseFor(m.data.reason, m.data.until);
          break;
        case "resume":
          coordinator?.resume();
          break;
        case "disconnect":
          host.disconnectHub(m.data.hubId, m.data.reason, m.data.elsewhere);
          break;
        case "stop":
          void stopGracefully("the hub asked");
          break;
        case "event":
          coordinator?.event(m.data.text);
          break;
        case "init":
          break;
      }
    });
    // The hub went away (or Ctrl+C in its console): stop the same careful way.
    process.on("disconnect", () => void stopGracefully("the hub is gone"));
    process.on("SIGINT", () => void stopGracefully("Ctrl+C"));
    process.on("SIGTERM", () => void stopGracefully("SIGTERM"));
    let last = "";
    const sendState = () => {
      if (stopping) return;
      const working = activity.cardActivity();
      const s = { ...host.hubState(), busy: (coordinator?.busy ?? false) || jobs.busy, ...(working ? { activity: working } : {}) };
      const json = JSON.stringify(s);
      if (json === last) return;
      last = json;
      toHub({ type: "state", ...s });
    };
    setInterval(sendState, 2000).unref();
    host.on("online", sendState);
    host.on("offline", sendState);
    activity.on("changed", sendState);
    // Phone notifications: the hub decides who gets a push (hub 0002 decision 7, host 0008 decision 5).
    const owners = () => store.developers().filter((d) => d.role === "owner" && !d.revoked).map((d) => store.hubIdOf(d.id)).filter((h): h is number => h !== null);
    const everyone = () => store.developers().filter((d) => !d.revoked).map((d) => store.hubIdOf(d.id)).filter((h): h is number => h !== null);
    const notify = (hubIds: number[], kind: "pc" | "approval" | "planning" | "built" | "stopped", text: string, topicId?: number) => {
      if (hubIds.length && !stopping) toHub({ type: "notify", hubIds, kind, text: text.slice(0, 300), ...(topicId ? { topicId } : {}) });
    };
    hubNotify = (kind, text) => notify(kind === "built" ? everyone() : owners(), kind, text);
    commands.on("held", (c) => {
      const h = store.hubIdOf(c.developerId);
      if (h !== null) notify([h], "pc", `Needs your PC: ${c.what} (${c.why})`);
    });
    host.on("toOwner", (m) => {
      if (m.type === "approval") notify(owners(), "approval", `The lead asks: ${m.what}`);
      else if (m.type === "setup.changed" && m.setup.state === "discussing") notify(owners(), "planning", `The setup of ${m.setup.name} is ready to confirm`, m.setup.topicId);
      else if (m.type === "planning.message" && m.message.from === "lead") notify(owners(), "planning", `${m.topic.subject}: ${m.message.text}`, m.topic.id);
      else if (m.type === "proposal.changed" && m.proposal.state === "open") notify(owners(), "planning", `Proposal: ${m.proposal.title}`, m.proposal.topicId);
    });
    toHub({ type: "ready", port: bound[0]!.port });
    sendState();
    break;
  }
  case "export-people": {
    console.log(JSON.stringify({ codebase, people: store.exportPeople() }));
    store.close();
    break;
  }
  case "invite": {
    try {
      const spec = values.for
        ? { forDeveloper: values.for }
        : values.name
          ? { name: values.name, role: (values.role ?? "developer") as "owner" | "developer" }
          : fail("give --name <name> or --for <name>");
      if ("role" in spec && spec.role !== "owner" && spec.role !== "developer") fail(`bad role: ${spec.role}`);
      const { code, invite } = store.createInvite(spec, new Date());
      console.log(`Invite code for ${invite.name} (${invite.developerId !== null ? "new device" : invite.role}): ${code}`);
      console.log(`Single use; expires ${new Date(invite.expiresAt).toLocaleString()}.`);
      console.log(`They install the Huddle app from http://<this machine's Tailscale address>:7420/download (or your --port), then enter that address and the code.`);
    } catch (e) {
      fail(e instanceof StoreError ? e.message : String(e));
    }
    store.close();
    break;
  }
  case "developers": {
    for (const d of store.developers()) {
      console.log(`${d.name}  ${d.role}${d.revoked ? "  (revoked)" : ""}  last seen ${d.lastSeenAt ?? "never"}`);
    }
    store.close();
    break;
  }
  case "publish-app": {
    // The client's electron-builder output, next to this host: <Huddle>/client/release (host 0005).
    const here = dirname(fileURLToPath(import.meta.url));
    const from = resolve(values.from ?? join(here, "..", "..", "..", "client", "release"));
    try {
      const r = new AppReleases(dataDir).publish(from);
      console.log(`Published Huddle ${r.version} (${r.installer}); the last ${KEEP_BUILDS} builds are kept.`);
      console.log(`Connected apps are told within a few seconds if the host is running. Download page: http://<this machine's Tailscale address>:${DEFAULT_PORT}/download`);
    } catch (e) {
      fail((e as Error).message);
    }
    store.close();
    break;
  }
  default:
    fail(USAGE);
}

/** Sends to the hub over IPC (host 0007). */
function toHub(m: HostToHub): void {
  if (process.connected) process.send?.(HostToHub.parse(m));
}

/** Waits for the hub's init: the pass key and the project's settings (hub 0001 decisions 1, 2). */
function hubInit(): Promise<{ key: Buffer; settings: ProjectSettings; setup?: HostSetup }> {
  if (!process.send) fail("--hub: this host must be started by the hub (no IPC channel)");
  return new Promise((done) => {
    const timer = setTimeout(() => fail("--hub: no init from the hub within 30 s"), 30_000);
    const onMessage = (raw: unknown) => {
      const m = HubToHost.safeParse(raw);
      if (!m.success || m.data.type !== "init") return;
      clearTimeout(timer);
      process.off("message", onMessage);
      done({ key: Buffer.from(m.data.key, "base64"), settings: m.data.settings, ...(m.data.setup ? { setup: m.data.setup } : {}) });
    };
    process.on("message", onMessage);
  });
}

/** Host-only settings (host 0004 decision 8): billing, model, the lead's context limit. */
function readHostConfig(file: string): { billing: "subscription" | "apiKey"; model?: string; leadContextLimit?: number } {
  if (!existsSync(file)) return { billing: "subscription" };
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  } catch (e) {
    fail(`host.json isn't valid JSON: ${(e as Error).message}`);
  }
  const billing = raw.billing ?? "subscription";
  if (billing !== "subscription" && billing !== "apiKey") fail(`host.json: billing must be "subscription" or "apiKey"`);
  return {
    billing,
    ...(typeof raw.model === "string" ? { model: raw.model } : {}),
    ...(typeof raw.leadContextLimit === "number" ? { leadContextLimit: raw.leadContextLimit } : {}),
  };
}
