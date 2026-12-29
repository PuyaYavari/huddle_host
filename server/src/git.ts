// Committing on the host (host 0003): each session commits only its own part, in the repo
// it names (a codebase can hold several, e.g. submodules), and pushes when allowed.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import type { Role } from "./agent.js";
import { isDocPath } from "./ownership.js";

export function git(cwd: string, args: string[], timeoutMs = 120_000): Promise<{ code: number; out: string }> {
  return new Promise((done) => {
    execFile("git", args, { cwd, timeout: timeoutMs, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === "number" ? ((err as { code: number }).code) : 1) : 0;
      done({ code, out: `${stdout}${stderr}`.trim() });
    });
  });
}

/** Paths git reports as changed, relative to the repo, with submodule folders marked. */
async function changes(repo: string): Promise<{ path: string; submodule: boolean }[]> {
  const status = await git(repo, ["status", "--porcelain", "-uall", "-z"]);
  if (status.code !== 0) throw new Error(`git status failed: ${status.out}`);
  const subs = new Set(
    (await git(repo, ["config", "-f", ".gitmodules", "--get-regexp", "path"])).out
      .split(/\r?\n/)
      .map((l) => l.split(" ")[1])
      .filter(Boolean) as string[],
  );
  const entries = status.out.split("\0").filter(Boolean);
  const out: { path: string; submodule: boolean }[] = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    const path = e.slice(3);
    if (e[0] === "R" || e[0] === "C") i++; // a rename's old path follows; skip it
    out.push({ path, submodule: subs.has(path) });
  }
  return out;
}

export interface CommitRequest {
  role: Role;
  codebase: string;
  /** The repo folder inside the codebase ("." for the codebase itself). */
  repo: string;
  message: string;
  push: boolean;
}

/** Commits this role's changed files (docs for the lead, the rest for the builder; submodule pointers for both). */
export async function commitOwn(req: CommitRequest): Promise<string> {
  const repo = resolve(req.codebase, req.repo || ".");
  const rel = relative(req.codebase, repo);
  if (rel.startsWith("..")) throw new Error(`${req.repo} is outside the codebase`);
  if (!existsSync(join(repo, ".git"))) throw new Error(`${req.repo || "."} isn't a git repository`);
  const mine = (await changes(repo)).filter((c) => c.submodule || (req.role === "lead" ? isDocPath(c.path) : !isDocPath(c.path)));
  const others = (await changes(repo)).length - mine.length;
  if (mine.length === 0) return `nothing of yours to commit in ${req.repo || "."}${others ? ` (${others} changed file(s) belong to the ${req.role === "lead" ? "builder" : "lead"})` : ""}`;
  const add = await git(repo, ["add", "-A", "--", ...mine.map((c) => c.path)]);
  if (add.code !== 0) throw new Error(`git add failed: ${add.out}`);
  const commit = await git(repo, ["commit", "-m", req.message, "--", ...mine.map((c) => c.path)]);
  if (commit.code !== 0) throw new Error(`git commit failed: ${commit.out}`);
  const hash = (await git(repo, ["rev-parse", "HEAD"])).out;
  let pushed = "";
  if (req.push) {
    const p = await git(repo, ["push", "--set-upstream", "origin", "HEAD"]);
    pushed = p.code === 0 ? "; pushed" : `; push failed: ${p.out.split("\n").slice(-3).join(" ")}`;
  }
  return `committed ${hash.slice(0, 7)} in ${req.repo || "."} (${mine.length} file(s))${pushed}`;
}

/** Brings the clone up to date before the lead works from the docs (host 0003 requirement); quiet when there's no upstream. */
export async function pullIfTracking(repo: string): Promise<string | null> {
  const upstream = await git(repo, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]);
  if (upstream.code !== 0) return null;
  const pull = await git(repo, ["pull", "--ff-only", "--recurse-submodules"]);
  return pull.code === 0 ? null : `git pull failed: ${pull.out.split("\n").slice(-2).join(" ")}`;
}
