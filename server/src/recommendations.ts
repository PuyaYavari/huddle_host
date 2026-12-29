// Recommended code changes (product decision 28, host 0003 decision 6): a client sends the
// diff of its local changes against the commit it has, with a note. The builder, as owner of
// the code, reviews it with the lead's view and accepts or rejects it; the sender is told.
import { EventEmitter } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ClientMessage } from "@huddle/protocol";
import type { HostExtension } from "./host.js";
import { silentLogger, type Logger } from "./log.js";
import type { Developer, Store } from "./store.js";

export interface RecommendationInfo {
  id: number;
  developer: string;
  base: string;
  note: string;
  files: string[];
  diffFile: string;
}

type Row = Record<string, unknown>;

/** The files a unified diff touches. */
export function diffFiles(diff: string): string[] {
  const out = new Set<string>();
  for (const m of diff.matchAll(/^diff --git a\/(.+?) b\/(.+)$/gm)) out.add(m[2]!);
  return [...out];
}

export class Recommendations extends EventEmitter<{ received: [info: RecommendationInfo] }> implements HostExtension {
  readonly types = ["recommendation"];

  constructor(
    private readonly opts: {
      store: Store;
      dataDir: string;
      send: (developerId: number, message: Record<string, unknown> & { type: string }) => boolean;
      log?: Logger;
      now?: () => Date;
    },
  ) {
    super();
  }

  private get db() {
    return this.opts.store.db;
  }

  private iso(): string {
    return (this.opts.now ?? (() => new Date()))().toISOString();
  }

  diffFile(id: number): string {
    const dir = join(this.opts.dataDir, "recommendations");
    mkdirSync(dir, { recursive: true });
    return join(dir, `${id}.diff`);
  }

  handle(developer: Developer, m: ClientMessage) {
    if (m.type !== "recommendation") return undefined;
    if (/^Binary files .* differ$|^GIT binary patch$/m.test(m.diff)) throw new Error("only text files can be recommended; describe binary files in the note");
    const files = diffFiles(m.diff);
    if (files.length === 0) throw new Error("the diff changes no files");
    const res = this.db
      .prepare("INSERT INTO recommendations (developer_id, base_commit, diff, note, state, received_at) VALUES (?, ?, ?, ?, 'received', ?)")
      .run(developer.id, m.base, m.diff, m.note, this.iso());
    const id = Number(res.lastInsertRowid);
    const diffFile = this.diffFile(id);
    writeFileSync(diffFile, m.diff);
    (this.opts.log ?? silentLogger)("info", `recommendation ${id} from ${developer.name}: ${files.length} file(s) against ${m.base.slice(0, 7)}`);
    this.emit("received", { id, developer: developer.name, base: m.base, note: m.note, files, diffFile });
    return { type: "ok" as const, ref: id };
  }

  info(id: number): RecommendationInfo & { state: string } {
    const r = this.db.prepare("SELECT r.*, d.name FROM recommendations r JOIN developers d ON d.id = r.developer_id WHERE r.id = ?").get(id) as Row | undefined;
    if (!r) throw new Error(`no recommendation ${id}`);
    return { id, developer: String(r.name), base: String(r.base_commit), note: String(r.note ?? ""), files: diffFiles(String(r.diff)), diffFile: this.diffFile(id), state: String(r.state) };
  }

  reviewing(id: number): void {
    this.db.prepare("UPDATE recommendations SET state = 'reviewing' WHERE id = ? AND state = 'received'").run(id);
  }

  /** The builder's decision; the sender is told now or when they next connect. */
  decide(id: number, accepted: boolean, reason: string, commit?: string): void {
    const r = this.db.prepare("SELECT state FROM recommendations WHERE id = ?").get(id) as Row | undefined;
    if (!r) throw new Error(`no recommendation ${id}`);
    if (r.state === "accepted" || r.state === "rejected") throw new Error(`recommendation ${id} was already ${String(r.state)}`);
    this.db
      .prepare("UPDATE recommendations SET state = ?, reason = ?, result_commit = ?, decided_at = ? WHERE id = ?")
      .run(accepted ? "accepted" : "rejected", reason, commit ?? null, this.iso(), id);
    (this.opts.log ?? silentLogger)("info", `recommendation ${id} ${accepted ? "accepted" : "rejected"}: ${reason.slice(0, 120)}`);
    this.deliver(id);
  }

  private deliver(id: number): void {
    const r = this.db.prepare("SELECT * FROM recommendations WHERE id = ?").get(id) as Row;
    const sent = this.opts.send(Number(r.developer_id), {
      type: "recommendation.outcome",
      recommendationId: id,
      accepted: r.state === "accepted",
      reason: String(r.reason ?? ""),
      ...(r.result_commit ? { commit: String(r.result_commit) } : {}),
    });
    if (sent) this.db.prepare("UPDATE recommendations SET outcome_delivered = 1 WHERE id = ?").run(id);
  }

  connected(developer: Developer): void {
    const rows = this.db
      .prepare("SELECT id FROM recommendations WHERE developer_id = ? AND state IN ('accepted', 'rejected') AND outcome_delivered = 0")
      .all(developer.id) as Row[];
    for (const r of rows) this.deliver(Number(r.id));
  }
}
