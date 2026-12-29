// The codebase's shared Huddle settings, huddle.json at its root (host 0004 decision 8). Read
// each time they're needed, so a change the builder commits takes effect without a restart.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface NamedCommand {
  run: string;
  /** Folder inside the codebase to run in. */
  cwd?: string;
  /** Files (or folders) to send back after it ends (decision 6). */
  files?: string[];
}

export interface SharedConfig {
  commands: Record<string, NamedCommand>;
  handOnMinutes?: number;
  ageLimitMinutes?: number;
  /** What the commands need on a developer's machine: a known tool and a minimum version, e.g. {"java": ">=17"} (client 0004 decision 12). */
  requires?: Record<string, string>;
}

export function readShared(codebase: string): SharedConfig {
  const file = join(codebase, "huddle.json");
  if (!existsSync(file)) return { commands: {} };
  const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  const commands: Record<string, NamedCommand> = {};
  for (const [name, c] of Object.entries((raw.commands as Record<string, unknown>) ?? {})) {
    const o = (typeof c === "string" ? { run: c } : c) as Record<string, unknown>;
    if (typeof o.run !== "string" || !o.run.trim()) continue;
    commands[name] = {
      run: o.run,
      ...(typeof o.cwd === "string" ? { cwd: o.cwd } : {}),
      ...(Array.isArray(o.files) ? { files: o.files.filter((f): f is string => typeof f === "string") } : {}),
    };
  }
  const requires: Record<string, string> = {};
  if (raw.requires && typeof raw.requires === "object") {
    for (const [tool, v] of Object.entries(raw.requires as Record<string, unknown>)) if (typeof v === "string" && v.trim()) requires[tool] = v.trim();
  }
  return {
    commands,
    ...(Object.keys(requires).length ? { requires } : {}),
    ...(typeof raw.handOnMinutes === "number" ? { handOnMinutes: raw.handOnMinutes } : {}),
    ...(typeof raw.ageLimitMinutes === "number" ? { ageLimitMinutes: raw.ageLimitMinutes } : {}),
  };
}

/** A named command from huddle.json, or the text itself as a one-off (decision 3). */
export function resolveCommand(codebase: string, command: string): { name?: string } & NamedCommand {
  const named = readShared(codebase).commands[command];
  return named ? { name: command, ...named } : { run: command };
}
