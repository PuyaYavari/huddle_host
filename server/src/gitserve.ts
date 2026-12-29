// The host's clone, served read-only to clients over git's smart HTTP protocol (host 0004
// decision 1): the same port as the WebSocket, fetch only, the client's token as login.
// URLs: /git/root/info/refs and /git/root/git-upload-pack for the codebase itself, and
// /git/root/<path> for a repository inside it (a submodule such as PuyaCraft's mod/).
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isAbsolute, join, relative, resolve } from "node:path";
import { createGunzip } from "node:zlib";
import type { Developer } from "./store.js";

export interface GitServeOptions {
  codebase: string;
  /** The developer a token belongs to, or null (revoked, replaced, unknown). */
  authenticate: (token: string) => Developer | null;
  log?: (message: string) => void;
}

const ROUTE = /^\/git\/root(\/.*?)?\/(info\/refs|git-upload-pack|git-receive-pack)$/;

function tokenOf(req: IncomingMessage): string | null {
  const h = req.headers.authorization;
  if (!h) return null;
  const bearer = /^Bearer\s+(\S+)$/i.exec(h);
  if (bearer) return bearer[1]!;
  const basic = /^Basic\s+(\S+)$/i.exec(h);
  if (basic) {
    const decoded = Buffer.from(basic[1]!, "base64").toString("utf8");
    return decoded.slice(decoded.indexOf(":") + 1) || null; // the password is the token
  }
  return null;
}

function pktLine(s: string): string {
  return (s.length + 4).toString(16).padStart(4, "0") + s;
}

/** Handles a /git/ request; false when the URL isn't one (the caller answers 404). */
export function serveGit(req: IncomingMessage, res: ServerResponse, opts: GitServeOptions): boolean {
  const url = new URL(req.url ?? "/", "http://host");
  const m = ROUTE.exec(url.pathname);
  if (!m) return false;
  const deny = (code: number, text: string) => {
    res.writeHead(code, { "Content-Type": "text/plain", ...(code === 401 ? { "WWW-Authenticate": 'Basic realm="Huddle"' } : {}) }).end(text + "\n");
  };
  const token = tokenOf(req);
  const developer = token ? opts.authenticate(token) : null;
  if (!developer) return deny(401, "a valid Huddle token is needed"), true;

  const service = m[2] === "info/refs" ? url.searchParams.get("service") : m[2];
  if (service !== "git-upload-pack") return deny(403, "this host is read-only: fetch only"), true;

  const rel = decodeURIComponent((m[1] ?? "").replace(/^\//, ""));
  const repo = resolve(opts.codebase, rel || ".");
  const inside = relative(opts.codebase, repo);
  if (inside.startsWith("..") || isAbsolute(inside) || !existsSync(join(repo, ".git"))) return deny(404, "no such repository"), true;

  const advertise = m[2] === "info/refs";
  if (advertise && req.method !== "GET") return deny(405, "GET only"), true;
  if (!advertise && req.method !== "POST") return deny(405, "POST only"), true;

  // Clients ask for exact commits (product decision 19), which may not be a branch tip.
  const args = ["-c", "uploadpack.allowAnySHA1InWant=true", "upload-pack", "--stateless-rpc", ...(advertise ? ["--advertise-refs"] : []), repo];
  const git = spawn("git", args, { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  let err = "";
  git.stderr.on("data", (d: Buffer) => (err += d.toString()));
  git.on("error", (e) => {
    opts.log?.(`git serve failed: ${e.message}`);
    if (!res.headersSent) deny(500, "git failed");
  });
  git.on("close", (code) => {
    if (code !== 0) opts.log?.(`git upload-pack for ${developer.name} exited ${code}: ${err.trim().slice(0, 300)}`);
  });
  res.writeHead(200, {
    "Content-Type": `application/x-git-upload-pack-${advertise ? "advertisement" : "result"}`,
    "Cache-Control": "no-cache",
  });
  if (advertise) {
    res.write(pktLine("# service=git-upload-pack\n") + "0000");
    git.stdin.end();
  } else {
    const body = req.headers["content-encoding"] === "gzip" ? req.pipe(createGunzip()) : req;
    body.pipe(git.stdin);
  }
  git.stdout.pipe(res);
  if (!advertise) opts.log?.(`${developer.name} fetched ${rel || "the codebase"}`);
  return true;
}
