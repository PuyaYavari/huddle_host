// Committing on the host (host 0003): each session commits only its own part, in the repo
// it names (a codebase can hold several, e.g. submodules), and pushes when allowed.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import type { Role } from "./agent.js";
import { isLeadPath } from "./ownership.js";

export function git(cwd: string, args: string[], timeoutMs = 120_000): Promise<{ code: number; out: string }> {
  return new Promise((done) => {
    execFile("git", args, { cwd, timeout: timeoutMs, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === "number" ? ((err as { code: number }).code) : 1) : 0;
      // Only the end: `git status --porcelain` starts with a space for an unstaged change, and it counts.
      done({ code, out: `${stdout}${stderr}`.trimEnd() });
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
  const lead = (path: string) => isLeadPath(rel ? `${rel}/${path}` : path);
  const mine = (await changes(repo)).filter((c) => c.submodule || (req.role === "lead" ? lead(c.path) : !lead(c.path)));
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

/** Whether a repo has no remote: a project started local only (host 0010 decision 6). */
export async function isLocalOnly(codebase: string, repo: string): Promise<boolean> {
  const r = await git(resolve(codebase, repo || "."), ["remote"]);
  return r.code === 0 && r.out.trim() === "";
}

/** Brings the clone up to date before the lead works from the docs (host 0003 requirement); quiet when there's no upstream. */
export async function pullIfTracking(repo: string): Promise<string | null> {
  const upstream = await git(repo, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]);
  if (upstream.code !== 0) return null;
  const pull = await git(repo, ["pull", "--ff-only", "--recurse-submodules"]);
  return pull.code === 0 ? null : `git pull failed: ${pull.out.split("\n").slice(-2).join(" ")}`;
}

// ---- what changed (host 0006 decisions 8-10) ------------------------------------------

/** The codebase's repos: "." and each submodule's folder. */
export async function repos(codebase: string): Promise<string[]> {
  const r = await git(codebase, ["config", "-f", ".gitmodules", "--get-regexp", "^submodule\\..*\\.path$"]);
  const subs = r.code === 0 ? r.out.split(/\r?\n/).map((l) => l.split(" ")[1]).filter((p): p is string => !!p && existsSync(join(codebase, p, ".git"))) : [];
  return [".", ...subs];
}

/** Each repo's HEAD, to see what a pull brought. */
export async function heads(codebase: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const repo of await repos(codebase)) {
    const r = await git(resolve(codebase, repo), ["rev-parse", "HEAD"]);
    if (r.code === 0) out[repo] = r.out.trim();
  }
  return out;
}

const prefixed = (repo: string, path: string) => (repo === "." ? path : `${repo}/${path}`).replace(/\\/g, "/");

/** Files changed between two sets of HEADs, as paths in the codebase (e.g. "mod/features/0006/README.md"). */
export async function changedFiles(codebase: string, before: Record<string, string>, after: Record<string, string>): Promise<string[]> {
  const files: string[] = [];
  for (const [repo, head] of Object.entries(after)) {
    const old = before[repo];
    if (!old || old === head) continue;
    const r = await git(resolve(codebase, repo), ["diff", "--name-only", old, head]);
    if (r.code === 0) files.push(...r.out.split(/\r?\n/).filter(Boolean).map((f) => prefixed(repo, f)));
  }
  return files;
}

/** Which repo a codebase path is in, and the path inside it. */
export function splitRepo(path: string, repoList: string[]): { repo: string; inner: string } {
  const p = path.replace(/\\/g, "/");
  const sub = repoList.filter((r) => r !== "." && p.startsWith(`${r}/`)).sort((a, b) => b.length - a.length)[0];
  return sub ? { repo: sub, inner: p.slice(sub.length + 1) } : { repo: ".", inner: p };
}

export interface PlanCommit {
  ref: string;
  at: string;
  message: string;
  files: string[];
  diff: string;
}

const DIFF_CAP = 200 * 1024;

/**
 * Commits touching the plan files since the last ones seen (decision 9), per repo. A repo seen
 * for the first time only records where it is: the history starts then, not with the whole past.
 */
export async function planCommits(codebase: string, files: string[], since: Record<string, string>): Promise<{ commits: PlanCommit[]; seen: Record<string, string> }> {
  const repoList = await repos(codebase);
  const byRepo = new Map<string, string[]>();
  for (const f of files) {
    const { repo, inner } = splitRepo(f, repoList);
    byRepo.set(repo, [...(byRepo.get(repo) ?? []), inner]);
  }
  const commits: PlanCommit[] = [];
  const seen = { ...since };
  for (const [repo, inner] of byRepo) {
    const cwd = resolve(codebase, repo);
    const head = await git(cwd, ["rev-parse", "HEAD"]);
    if (head.code !== 0) continue;
    const from = since[repo];
    seen[repo] = head.out.trim();
    if (!from || from === seen[repo]) continue;
    const log = await git(cwd, ["log", "--reverse", "--format=%H%x1f%cI%x1f%s", `${from}..HEAD`, "--", ...inner]);
    if (log.code !== 0) continue;
    for (const line of log.out.split(/\r?\n/).filter(Boolean)) {
      const [hash, at, message] = line.split("\x1f") as [string, string, string];
      const names = await git(cwd, ["show", "--format=", "--name-only", hash, "--", ...inner]);
      const diff = await git(cwd, ["show", "--format=", hash, "--", ...inner]);
      commits.push({
        ref: `${repo}@${hash}`,
        at: new Date(at).toISOString(),
        message: message ?? "",
        files: names.out.split(/\r?\n/).filter(Boolean).map((f) => prefixed(repo, f)),
        diff: diff.out.length > DIFF_CAP ? `${diff.out.slice(0, DIFF_CAP)}\n… (cut at 200 KB)` : diff.out,
      });
    }
  }
  return { commits, seen };
}

/** The diff of whole commits ("<repo>@<hash>"), for an applied proposal. */
export async function commitsDiff(codebase: string, refs: string[]): Promise<string> {
  let out = "";
  for (const ref of refs) {
    const [repo, hash] = ref.includes("@") ? (ref.split("@") as [string, string]) : [".", ref];
    const r = await git(resolve(codebase, repo), ["show", "--format=commit %H%n%s%n", hash]);
    out += (r.code === 0 ? r.out : `(${ref}: ${r.out})`) + "\n";
  }
  return out.length > DIFF_CAP ? `${out.slice(0, DIFF_CAP)}\n… (cut at 200 KB)` : out;
}
