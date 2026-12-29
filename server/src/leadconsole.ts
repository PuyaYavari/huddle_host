// A stand-in for the lead until host 0003 brings the real one: the person at the host
// types what the lead's tools will do (ask, release, drop, reply, mark a collision) and
// sees what the lead will be told. Started with `huddle-host start --lead-console`.
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { CommandCenter } from "./commands.js";
import { Desk, DeskError, type AskSpec } from "./desk.js";
import type { BuildQueue } from "./jobs.js";
import type { Recommendations } from "./recommendations.js";

const HELP = `Lead console (stand-in for the lead, host 0003). Commands:
  ask {"topic":"general","text":"…","options":["Recommended","Other"],"group":"g1","multiSelect":false,"dependsOn":[1]}
  load <file.json>              ask every question in a JSON array of the same shape
  release <id> [{"text":"…"}]   release a held question after review, optionally rewritten
  drop <id> [reason]            drop a question
  clar <id> <reply>             reply to a "question about this"
  reply <id> <reply>            reply to a message to the lead
  collide <answerId> <answerId> <note>
  answers                       recent answers with their ids
  queue                         open questions
  cmd <developer> <command…>    run a named command from huddle.json (or a command line) on a client (host 0004)
  stop <commandId>              stop it
  job <command…>                run a build or test in the host's build queue
  rec <id> accept|reject <reason>   decide a recommended change by hand
  help`;

export interface ConsoleExtras {
  commands?: CommandCenter;
  jobs?: BuildQueue;
  recommendations?: Recommendations;
  dataDir?: string;
}

export function startLeadConsole(desk: Desk, print: (line: string) => void = console.log, extras: ConsoleExtras = {}): void {
  print(HELP);
  extras.commands?.on("decided", (d) => print(`[lead] ${d.developer} ${d.decision === "declined" ? "declined" : `approved (${d.decision})`} command ${d.commandId}`));
  extras.commands?.on("report", (r) => print(`[lead] ${r.developer} reports on command ${r.commandId}: ${r.text}`));
  extras.commands?.on("outcome", (o) => print(`[lead] ${CommandCenter.describe(o, extras.dataDir ?? ".")}`));
  extras.recommendations?.on("received", (r) => print(`[lead] recommendation ${r.id} from ${r.developer}: ${r.note} (${r.files.join(", ")}; diff at ${r.diffFile})  → rec ${r.id} accept|reject <reason>`));
  desk.on("answered", (a) => print(`[lead] answer ${a.answerId} to Q${a.questionId} by ${a.by}: ${a.answer}`));
  desk.on("skipped", (s) => print(`[lead] Q${s.questionId} skipped by ${s.developer}: ${s.reason}`));
  desk.on("passed", (p) => print(`[lead] Q${p.questionId} passed on by ${p.developer}${p.reason ? `: ${p.reason}` : ""}`));
  desk.on("handedOn", (h) => print(`[lead] Q${h.questionId} handed on from ${h.from ?? "nobody"}`));
  desk.on("review", (q) => print(`[lead] Q${q}'s links are answered: review it, then "release ${q}" or "drop ${q}"`));
  desk.on("clarification", (c) => print(`[lead] clarification ${c.id} on Q${c.questionId} from ${c.developer}: ${c.text}  → clar ${c.id} <reply>`));
  desk.on("message", (m) => print(`[lead] message ${m.id} from ${m.developer}: ${m.text}  → reply ${m.id} <reply>`));
  desk.on("collisionSettled", (c) => print(`[lead] collision ${c.id} settled (${c.how}): ${c.outcome}`));

  const rl = createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    try {
      const [word, ...rest] = line.trim().split(/\s+/);
      if (word === "cmd" && extras.commands) {
        const [dev, ...cmd] = rest;
        extras.commands
          .send({ developer: dev ?? "", command: cmd.join(" "), why: "asked from the lead console", askedBy: "lead" })
          .then((id) => print(`command ${id} sent`), (e: Error) => print(`error: ${e.message}`));
        return;
      }
      if (word === "stop" && extras.commands) return extras.commands.cancel(Number(rest[0]));
      if (word === "job" && extras.jobs) {
        const j = extras.jobs.queue("lead", rest.join(" "));
        print(`job ${j.jobId} queued`);
        void j.done.then((r) => print(`[lead] job ${r.jobId} ${r.state === "cancelled" ? "cancelled" : `exit ${r.exitCode}`}:\n${r.tail.split("\n").slice(-10).join("\n")}`));
        return;
      }
      if (word === "rec" && extras.recommendations) {
        const [id, verdict, ...reason] = rest;
        extras.recommendations.decide(Number(id), verdict === "accept", reason.join(" ") || verdict || "");
        return print(`recommendation ${id} ${verdict}ed`);
      }
      run(desk, line.trim(), print);
    } catch (e) {
      print(e instanceof DeskError || e instanceof SyntaxError ? `error: ${e.message}` : `error: ${(e as Error).stack}`);
    }
  });
}

function run(desk: Desk, line: string, print: (line: string) => void): void {
  const [cmd = "", ...rest] = line.split(/\s+/);
  const arg = line.slice(cmd.length).trim();
  switch (cmd.toLowerCase()) {
    case "":
      return;
    case "help":
      return print(HELP);
    case "ask": {
      const id = desk.ask({ ...(JSON.parse(arg) as AskSpec), createdBy: "lead console" });
      return print(`asked Q${id} (${desk.questionInfo(id).state})`);
    }
    case "load": {
      const specs = JSON.parse(readFileSync(arg, "utf8")) as AskSpec[];
      const ids: number[] = [];
      for (const spec of specs) {
        // dependsOn in a file may refer to earlier entries as "#1", "#2" (1-based).
        const deps = (spec.dependsOn ?? []).map((d) => (typeof d === "string" && /^#\d+$/.test(d) ? ids[Number((d as string).slice(1)) - 1]! : d));
        ids.push(desk.ask({ ...spec, dependsOn: deps, createdBy: "lead console" }));
      }
      return print(`asked ${ids.map((i) => `Q${i} (${desk.questionInfo(i).state})`).join(", ")}`);
    }
    case "release": {
      const id = Number(rest[0]);
      const json = arg.slice(rest[0]!.length).trim();
      desk.release(id, json ? JSON.parse(json) : undefined);
      return print(`released Q${id}`);
    }
    case "drop":
      desk.drop(Number(rest[0]), rest.slice(1).join(" ") || undefined);
      return print(`dropped Q${rest[0]}`);
    case "clar":
      desk.replyClarification(Number(rest[0]), rest.slice(1).join(" "));
      return print("replied");
    case "reply":
      desk.replyMessage(Number(rest[0]), rest.slice(1).join(" "));
      return print("replied");
    case "collide": {
      const id = desk.markCollision(Number(rest[0]), Number(rest[1]), rest.slice(2).join(" ") || "these answers contradict each other");
      return print(`collision ${id}: both people are asked to agree`);
    }
    case "answers":
      for (const a of desk.answers(20).reverse()) print(`  answer ${a.answerId}  Q${a.questionId} "${a.question}"  ${a.by}: ${a.answer}`);
      return;
    case "queue":
      for (const q of desk.queue()) {
        const who = q.assignedTo ? `with ${q.assignedTo}` : q.target ? `kept for ${q.target}` : q.heldOn.length ? `held on ${q.heldOn.map((h) => `Q${h}`).join(", ")}` : "";
        print(`  Q${q.id}  ${q.state}  ${q.topic}  "${q.text}"  ${who}`);
      }
      return;
    default:
      print(`unknown command "${cmd}"; type help`);
  }
}
