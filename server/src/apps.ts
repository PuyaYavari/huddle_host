// The desktop app the host serves (host 0005; product 0002 decisions 5, 6, 15, 19; client 0004
// decisions 9, 11): builds published into <data>/app with `huddle-host publish-app`, the
// download page at /download (no login), and electron-builder's update files at /app/.
// latest.yml needs a token (a running app's update check); the installers don't (they hold no
// secrets, and the download page links to them).
import { copyFileSync, createReadStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, unwatchFile, watchFile, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename, join } from "node:path";
import type { Developer } from "./store.js";

/** How many published builds are kept for rollback (client 0004 decision 11). */
export const KEEP_BUILDS = 3;

export interface Release {
  version: string;
  /** The installer, as named in latest.yml. */
  installer: string;
  /** Every file this release brought (the installer and its .blockmap). */
  files: string[];
  publishedAt: string;
}

/** version and path from electron-builder's latest.yml (a flat YAML file; only top-level keys are read). */
export function parseLatestYml(text: string): { version: string; path: string } | null {
  const top = (key: string) => {
    const m = new RegExp(`^${key}:\\s*['"]?([^'"\\r\\n]+?)['"]?\\s*$`, "m").exec(text);
    return m ? m[1]! : undefined;
  };
  const version = top("version");
  const path = top("path");
  if (!version || !path || basename(path) !== path) return null;
  return { version, path };
}

const SAFE_NAME = /^[A-Za-z0-9._ -]+$/;

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function tokenOf(req: IncomingMessage): string | null {
  const m = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "");
  return m ? m[1]! : null;
}

export class AppReleases {
  readonly dir: string;
  private watching = false;

  private readonly watchMs: number;

  constructor(dataDir: string, options: { watchMs?: number } = {}) {
    this.dir = join(dataDir, "app");
    this.watchMs = options.watchMs ?? 2000;
  }

  private get listFile(): string {
    return join(this.dir, "releases.json");
  }

  releases(): Release[] {
    if (!existsSync(this.listFile)) return [];
    try {
      return JSON.parse(readFileSync(this.listFile, "utf8")) as Release[];
    } catch {
      return [];
    }
  }

  /** The newest published build, or null. */
  latest(): Release | null {
    return this.releases().at(-1) ?? null;
  }

  /**
   * Copies a build from electron-builder's output folder: the installer and its .blockmap
   * first, latest.yml last (so a running app never sees a version whose installer isn't
   * there yet). Keeps the last KEEP_BUILDS builds.
   */
  publish(fromDir: string, now = new Date()): Release {
    const yml = join(fromDir, "latest.yml");
    if (!existsSync(yml)) throw new Error(`no latest.yml in ${fromDir}: build the app first (npm run dist in client/)`);
    const text = readFileSync(yml, "utf8");
    const parsed = parseLatestYml(text);
    if (!parsed) throw new Error(`${yml} has no version or path`);
    if (!SAFE_NAME.test(parsed.path)) throw new Error(`unexpected installer name: ${parsed.path}`);
    const installer = join(fromDir, parsed.path);
    if (!existsSync(installer)) throw new Error(`${parsed.path} is missing in ${fromDir}`);
    mkdirSync(this.dir, { recursive: true });
    const files = [parsed.path];
    if (existsSync(installer + ".blockmap")) files.push(parsed.path + ".blockmap");
    for (const f of files) copyFileSync(join(fromDir, f), join(this.dir, f));
    const release: Release = { version: parsed.version, installer: parsed.path, files, publishedAt: now.toISOString() };
    const list = this.releases().filter((r) => r.version !== release.version);
    list.push(release);
    const dropped = list.splice(0, Math.max(0, list.length - KEEP_BUILDS));
    const keep = new Set(list.flatMap((r) => r.files));
    for (const r of dropped) for (const f of r.files) if (!keep.has(f)) rmSync(join(this.dir, f), { force: true });
    writeFileSync(this.listFile, JSON.stringify(list, null, 2));
    const tmp = join(this.dir, "latest.yml.tmp");
    writeFileSync(tmp, text);
    renameSync(tmp, join(this.dir, "latest.yml"));
    return release;
  }

  /** Calls back when a new build is published (polls latest.yml; publish-app runs as its own process). */
  watch(onNew: (version: string) => void, intervalMs = this.watchMs): void {
    let known = this.latest()?.version;
    this.watching = true;
    watchFile(join(this.dir, "latest.yml"), { interval: intervalMs }, () => {
      const v = this.latest()?.version;
      if (v && v !== known) {
        known = v;
        onNew(v);
      }
    });
  }

  stop(): void {
    if (this.watching) unwatchFile(join(this.dir, "latest.yml"));
    this.watching = false;
  }

  /** Handles /download and /app/...; false for any other URL. */
  serve(req: IncomingMessage, res: ServerResponse, authenticate: (token: string) => Developer | null, codebaseName: string): boolean {
    const url = new URL(req.url ?? "/", "http://host");
    if (url.pathname !== "/download" && !url.pathname.startsWith("/app/")) return false;
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { "Content-Type": "text/plain" }).end("GET only\n");
      return true;
    }
    const latest = this.latest();
    if (url.pathname === "/download") {
      res.writeHead(latest ? 200 : 404, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" }).end(this.page(latest, codebaseName));
      return true;
    }
    const name = decodeURIComponent(url.pathname.slice("/app/".length));
    if (name === "latest.yml") {
      const token = tokenOf(req);
      if (!token || !authenticate(token)) {
        res.writeHead(401, { "Content-Type": "text/plain" }).end("a valid Huddle token is needed\n");
        return true;
      }
      return this.file(res, req, "latest.yml", "text/yaml"), true;
    }
    const known = new Set(this.releases().flatMap((r) => r.files));
    if (!SAFE_NAME.test(name) || !known.has(name)) {
      res.writeHead(404, { "Content-Type": "text/plain" }).end("not found\n");
      return true;
    }
    return this.file(res, req, name, "application/octet-stream"), true;
  }

  private file(res: ServerResponse, req: IncomingMessage, name: string, type: string): void {
    const path = join(this.dir, name);
    if (!existsSync(path)) {
      res.writeHead(404, { "Content-Type": "text/plain" }).end("not found\n");
      return;
    }
    const size = statSync(path).size;
    res.writeHead(200, {
      "Content-Type": type,
      "Content-Length": size,
      ...(type === "application/octet-stream" ? { "Content-Disposition": `attachment; filename="${name}"` } : { "Cache-Control": "no-store" }),
    });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    createReadStream(path).pipe(res);
  }

  private page(latest: Release | null, codebaseName: string): string {
    const title = `Huddle for ${escapeHtml(codebaseName)}`;
    const body = latest
      ? `<p>Huddle connects you to the team's host for <b>${escapeHtml(codebaseName)}</b>: you answer the questions it asks, run the commands it needs, and recommend changes.</p>
<p><a class="button" href="/app/${encodeURIComponent(latest.installer)}">Download Huddle ${escapeHtml(latest.version)} for Windows</a></p>
<ol>
<li>Run the installer. Windows may say <i>"Windows protected your PC"</i>: the installer isn't signed. Click <b>More info</b>, then <b>Run anyway</b>.</li>
<li>Start Huddle and paste the invite message you were sent (it holds the host and your code).</li>
<li>Pick where your copy of the project goes, and let it check what's needed.</li>
</ol>`
      : `<p>No Huddle app has been published on this host yet. The owner publishes one with <code>huddle-host publish-app</code>.</p>`;
    return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>
:root { color-scheme: light dark; font-family: system-ui, sans-serif; }
body { max-width: 40rem; margin: 3rem auto; padding: 0 1rem; line-height: 1.5; }
.button { display: inline-block; padding: .6rem 1.1rem; border-radius: .4rem; background: #2563eb; color: #fff; text-decoration: none; font-weight: 600; }
li { margin: .4rem 0; }
</style></head>
<body><h1>${title}</h1>
${body}
</body></html>
`;
  }
}
