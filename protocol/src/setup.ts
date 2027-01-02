// Starting a project (product 0008; host 0010, hub 0004, client 0009), protocol 2.3: the setup card
// the lead shows, the owner's GitHub choice, the creation's steps, and the rules for names that
// become folders and repositories. Used by all three, so a name is judged the same everywhere.
import { z } from "zod";

/** Names Windows or the structure itself already uses. */
const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d|features|node_modules|claude\.md|readme\.md|huddle\.json)$/i;

/** A sub-project's folder inside the root. */
export const SetupFolder = z
  .string()
  .regex(/^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,38}[A-Za-z0-9_-])?$/, "a folder name: letters, digits, - _ . (at most 40)")
  .refine((f) => !RESERVED.test(f.split(".")[0]!) && !RESERVED.test(f), { message: "that folder name is reserved" });

export const GithubAccount = z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/, "not a GitHub account name");
export const RepoName = z
  .string()
  .regex(/^[A-Za-z0-9._-]{1,100}$/, "a repository name: letters, digits, - _ . (at most 100)")
  .refine((n) => !/^\.{1,2}$/.test(n) && !/\.git$/i.test(n) && !n.startsWith("-"), { message: "GitHub doesn't allow that repository name" });

export const SetupProject = z.object({
  name: z.string().trim().min(1).max(60),
  folder: SetupFolder,
  /** What it is, in a sentence. */
  role: z.string().trim().min(1).max(500),
  stack: z.string().trim().max(200),
});

const unique = (folders: string[]) => new Set(folders.map((f) => f.toLowerCase())).size === folders.length;

/** What the lead learned (host 0010 decision 2). */
export const SetupCard = z
  .object({
    goal: z.string().trim().min(1).max(2000),
    users: z.string().trim().max(1000),
    /** "multi": a root repository with a submodule per project; "single": one repository (product decision 16). */
    layout: z.enum(["multi", "single"]),
    projects: z.array(SetupProject).min(1).max(12),
    decisions: z.array(z.string().trim().min(1).max(500)).max(40),
    undecided: z.array(z.string().trim().min(1).max(500)).max(40),
  })
  .refine((c) => unique(c.projects.map((p) => p.folder)), { message: "two projects have the same folder" })
  .refine((c) => c.layout === "multi" || c.projects.length === 1, { message: "a single repository holds one project" });
export type SetupCard = z.infer<typeof SetupCard>;

/** Where the repositories go on GitHub; null instead of this means local only (product decisions 2, 6). */
export const GithubChoice = z.object({
  account: GithubAccount,
  visibility: z.enum(["private", "public"]),
  /** The root repository (or the only one). */
  root: RepoName,
  /** Each sub-project's repository, by folder; empty for a single repository. */
  repos: z.record(SetupFolder, RepoName),
});
export type GithubChoice = z.infer<typeof GithubChoice>;

/** Why a GitHub choice doesn't fit these sub-project folders, or null. */
export function githubProblem(g: GithubChoice, folders: string[]): string | null {
  const missing = folders.find((f) => !g.repos[f]);
  if (missing) return `no repository name for ${missing}`;
  const names = [g.root, ...folders.map((f) => g.repos[f]!)].map((n) => n.toLowerCase());
  return new Set(names).size === names.length ? null : "two repositories have the same name";
}

export const SetupStep = z.object({
  key: z.string().max(80),
  label: z.string().max(200),
  state: z.enum(["waiting", "running", "done", "failed"]),
  error: z.string().max(1000).optional(),
});
export type SetupStep = z.infer<typeof SetupStep>;

/** setting-up: the discussion; creating, failed: the hub's steps; writing-docs: the lead fills in the docs. */
export const SetupState = z.enum(["setting-up", "creating", "failed", "writing-docs"]);
export type SetupState = z.infer<typeof SetupState>;

/** The creation (or a later publishing) as the hub owner sees it. */
export const SetupProgress = z.object({
  steps: z.array(SetupStep).max(40),
  github: GithubChoice.nullable(),
  /** Repositories that exist on GitHub already ("account/name"): these can't be renamed, and local only is no longer offered. */
  created: z.array(z.string().max(200)),
  /** Sub-project folders, for the names to edit. */
  folders: z.array(z.string().max(40)),
});
export type SetupProgress = z.infer<typeof SetupProgress>;

/** A version of a name that works as a folder and a repository ("Köşe Oyunu" → "Kose-Oyunu"). */
export function safeName(name: string): string {
  const s = name
    .replace(/ı/g, "i")
    .replace(/ß/g, "ss")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[-._]+|[-._]+$/g, "")
    .slice(0, 40)
    .replace(/[-._]+$/, "");
  return !s || RESERVED.test(s) ? "project" : s;
}

/** Default repository names: the product as prefix, so two products never clash (hub 0004 decision 8). */
export function defaultRepos(name: string, folders: string[], layout: "multi" | "single"): { root: string; repos: Record<string, string> } {
  const safe = safeName(name);
  if (layout === "single") return { root: safe, repos: {} };
  return { root: `${safe}_Root`, repos: Object.fromEntries(folders.map((f) => [f, `${safe.toLowerCase()}_${f}`])) };
}
