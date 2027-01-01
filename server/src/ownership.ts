// Who may change what on the host (host 0003 decision 3): the lead owns the docs, the
// builder owns the code (everything else). Commits and pushes only go through the
// commit tools, so Huddle can keep each to its part and follow the push rules (decision 4).
import { isAbsolute, relative, resolve } from "node:path";
import type { Role } from "./agent.js";

/** Docs are Markdown files. */
export function isDocPath(path: string): boolean {
  return /\.(md|mdx|markdown)$/i.test(path);
}

/**
 * The lead's files: the docs, plus huddle.json at the codebase root (Huddle's settings for the
 * codebase, which the lead reviews and commits when the hub owner saves it: product 0004 decision 19).
 * `rel` is the path inside the codebase.
 */
export function isLeadPath(rel: string): boolean {
  return isDocPath(rel) || rel.replace(/\\/g, "/").replace(/^\.\//, "") === "huddle.json";
}

const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const GIT_WRITES = /\bgit\s+(?:-C\s+\S+\s+)?(commit|push|reset\s+--hard|rebase|merge|clean|filter-branch|update-ref|tag)\b/;

/** null to allow the call, or the reason it's refused (shown to the session). */
export function guard(role: Role, codebase: string, toolName: string, input: Record<string, unknown>): string | null {
  if (EDIT_TOOLS.has(toolName)) {
    const raw = String(input.file_path ?? input.notebook_path ?? input.path ?? "");
    if (!raw) return null;
    const abs = resolve(codebase, raw);
    const rel = relative(codebase, abs);
    if (rel.startsWith("..") || isAbsolute(rel)) return `${raw} is outside the codebase; work only in ${codebase}`;
    const doc = isLeadPath(rel);
    if (role === "lead" && !doc) return `the builder owns the code (${rel}); the lead only edits docs and huddle.json. Tell the builder through answer_builder or start_builder.`;
    if (role === "builder" && doc) return `the lead owns the docs (${rel}); send what changed with report_progress and the lead writes it.`;
    return null;
  }
  if (toolName === "Bash") {
    const cmd = String(input.command ?? "");
    const m = GIT_WRITES.exec(cmd);
    if (m) return `"git ${m[1]}" isn't run directly on the host: use ${role === "lead" ? "commit_docs" : "commit_code"} (it commits only your part and follows the push rules).`;
  }
  return null;
}
