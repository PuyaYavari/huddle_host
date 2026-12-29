// Where a codebase's Huddle data lives: outside the codebase, one folder per codebase
// (host 0002 decision 2). Overridable with --data.
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";

export function dataRoot(): string {
  if (process.env.HUDDLE_HOME) return process.env.HUDDLE_HOME;
  if (process.platform === "win32") return join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "Huddle", "host");
  if (process.platform === "darwin") return join(homedir(), "Library", "Application Support", "Huddle", "host");
  return join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"), "huddle", "host");
}

/** e.g. …/Huddle/host/PuyaCraft-1a2b3c4d: readable name plus a hash of the full path. */
export function dataDirFor(codebase: string): string {
  const abs = resolve(codebase);
  const tag = createHash("sha256").update(abs.toLowerCase()).digest("hex").slice(0, 8);
  return join(dataRoot(), `${basename(abs) || "codebase"}-${tag}`);
}
