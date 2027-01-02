// The host's store: SQLite in the Huddle data folder, outside the codebase (host 0002
// decisions 1-2). Feature 0001 adds developers and invites (host 0001 "Database").
import { createHash, randomBytes, randomInt } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Role } from "@huddle/protocol";

/** Numbered migrations; each runs once, in order. Never edit one that has shipped. */
export const MIGRATIONS: string[] = [
  `CREATE TABLE developers (
     id INTEGER PRIMARY KEY,
     name TEXT NOT NULL UNIQUE COLLATE NOCASE,
     role TEXT NOT NULL CHECK (role IN ('owner', 'developer')),
     token_hash TEXT UNIQUE,
     replaced_token_hash TEXT,
     created_at TEXT NOT NULL,
     last_seen_at TEXT,
     revoked_at TEXT
   );
   CREATE TABLE invites (
     id INTEGER PRIMARY KEY,
     code_hash TEXT NOT NULL UNIQUE,
     name TEXT NOT NULL,
     role TEXT NOT NULL CHECK (role IN ('owner', 'developer')),
     developer_id INTEGER REFERENCES developers(id),
     created_at TEXT NOT NULL,
     expires_at TEXT NOT NULL,
     used_at TEXT
   );`,
  // host 0002: questions, routing, batches, answers, clarifications, messages, collisions, activity.
  `CREATE TABLE topics (
     id INTEGER PRIMARY KEY,
     path TEXT NOT NULL UNIQUE,
     last_claimers TEXT
   );
   CREATE TABLE topic_members (
     topic_id INTEGER NOT NULL REFERENCES topics(id),
     developer_id INTEGER NOT NULL REFERENCES developers(id),
     first_answered_at TEXT NOT NULL,
     PRIMARY KEY (topic_id, developer_id)
   );
   CREATE TABLE questions (
     id INTEGER PRIMARY KEY,
     topic_id INTEGER NOT NULL REFERENCES topics(id),
     text TEXT NOT NULL,
     options TEXT NOT NULL,
     multi_select INTEGER NOT NULL DEFAULT 0,
     group_key TEXT,
     state TEXT NOT NULL CHECK (state IN ('held', 'review', 'open', 'assigned', 'answered', 'dropped')),
     target_id INTEGER REFERENCES developers(id),
     target_since TEXT,
     skipped_by INTEGER REFERENCES developers(id),
     context_note TEXT,
     batch_id INTEGER,
     created_by TEXT NOT NULL,
     created_at TEXT NOT NULL,
     opened_at TEXT,
     answered_at TEXT
   );
   CREATE INDEX questions_state ON questions(state);
   CREATE TABLE question_links (
     question_id INTEGER NOT NULL REFERENCES questions(id),
     depends_on INTEGER NOT NULL REFERENCES questions(id),
     PRIMARY KEY (question_id, depends_on)
   );
   CREATE TABLE question_excludes (
     question_id INTEGER NOT NULL REFERENCES questions(id),
     developer_id INTEGER NOT NULL REFERENCES developers(id),
     PRIMARY KEY (question_id, developer_id)
   );
   CREATE TABLE batches (
     id INTEGER PRIMARY KEY,
     developer_id INTEGER NOT NULL REFERENCES developers(id),
     delivered_at TEXT NOT NULL,
     submitted_at TEXT,
     withdrawn_at TEXT,
     paused_ms INTEGER NOT NULL DEFAULT 0,
     paused_since TEXT
   );
   CREATE TABLE batch_questions (
     batch_id INTEGER NOT NULL REFERENCES batches(id),
     question_id INTEGER NOT NULL REFERENCES questions(id),
     position INTEGER NOT NULL,
     removed INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (batch_id, question_id)
   );
   CREATE TABLE answers (
     id INTEGER PRIMARY KEY,
     question_id INTEGER NOT NULL REFERENCES questions(id),
     batch_id INTEGER NOT NULL REFERENCES batches(id),
     developer_id INTEGER NOT NULL REFERENCES developers(id),
     kind TEXT NOT NULL CHECK (kind IN ('answer', 'skip', 'pass')),
     choices TEXT,
     other TEXT,
     reason TEXT,
     summary TEXT NOT NULL,
     at TEXT NOT NULL
   );
   CREATE TABLE clarifications (
     id INTEGER PRIMARY KEY,
     question_id INTEGER NOT NULL REFERENCES questions(id),
     batch_id INTEGER NOT NULL REFERENCES batches(id),
     developer_id INTEGER NOT NULL REFERENCES developers(id),
     text TEXT NOT NULL,
     reply TEXT,
     asked_at TEXT NOT NULL,
     replied_at TEXT
   );
   CREATE TABLE messages_to_lead (
     id INTEGER PRIMARY KEY,
     developer_id INTEGER NOT NULL REFERENCES developers(id),
     question_id INTEGER REFERENCES questions(id),
     text TEXT NOT NULL,
     reply TEXT,
     sent_at TEXT NOT NULL,
     replied_at TEXT,
     reply_delivered INTEGER NOT NULL DEFAULT 0
   );
   CREATE TABLE collisions (
     id INTEGER PRIMARY KEY,
     answer_a INTEGER NOT NULL REFERENCES answers(id),
     answer_b INTEGER NOT NULL REFERENCES answers(id),
     note TEXT NOT NULL,
     state TEXT NOT NULL CHECK (state IN ('asking', 'owner', 'settled')),
     choice_a TEXT,
     choice_b TEXT,
     outcome TEXT,
     how TEXT,
     created_at TEXT NOT NULL,
     settled_at TEXT
   );
   CREATE TABLE activity (
     id INTEGER PRIMARY KEY,
     at TEXT NOT NULL,
     kind TEXT NOT NULL,
     developer_id INTEGER REFERENCES developers(id),
     question_id INTEGER REFERENCES questions(id),
     text TEXT NOT NULL
   );`,
  // host 0002: a clarification reply is delivered even after its batch was submitted (found in the live try).
  `ALTER TABLE clarifications ADD COLUMN reply_delivered INTEGER NOT NULL DEFAULT 0;`,
  // host 0003: Claude sessions, the builder queue and its questions, recommended changes, approvals.
  `CREATE TABLE sessions (
     id INTEGER PRIMARY KEY,
     role TEXT NOT NULL CHECK (role IN ('lead', 'builder')),
     feature TEXT,
     sdk_session_id TEXT,
     started_at TEXT NOT NULL,
     ended_at TEXT,
     end_reason TEXT,
     input_tokens INTEGER NOT NULL DEFAULT 0,
     output_tokens INTEGER NOT NULL DEFAULT 0,
     context_tokens INTEGER NOT NULL DEFAULT 0,
     cost_usd REAL NOT NULL DEFAULT 0,
     handover TEXT
   );
   CREATE TABLE builder_queue (
     id INTEGER PRIMARY KEY,
     feature TEXT NOT NULL,
     note TEXT,
     state TEXT NOT NULL CHECK (state IN ('waiting', 'building', 'done', 'stopped')),
     queued_at TEXT NOT NULL,
     started_at TEXT,
     ended_at TEXT,
     session_id INTEGER REFERENCES sessions(id)
   );
   CREATE TABLE builder_questions (
     id INTEGER PRIMARY KEY,
     builder_id INTEGER NOT NULL REFERENCES builder_queue(id),
     text TEXT NOT NULL,
     handling TEXT,
     question_id INTEGER REFERENCES questions(id),
     answer TEXT,
     asked_at TEXT NOT NULL,
     answered_at TEXT
   );
   CREATE TABLE recommendations (
     id INTEGER PRIMARY KEY,
     developer_id INTEGER NOT NULL REFERENCES developers(id),
     base_commit TEXT NOT NULL,
     diff TEXT NOT NULL,
     note TEXT,
     state TEXT NOT NULL CHECK (state IN ('received', 'reviewing', 'accepted', 'rejected')),
     reason TEXT,
     result_commit TEXT,
     received_at TEXT NOT NULL,
     decided_at TEXT
   );
   CREATE TABLE approvals (
     id INTEGER PRIMARY KEY,
     requested_by TEXT NOT NULL,
     what TEXT NOT NULL,
     why TEXT NOT NULL,
     state TEXT NOT NULL CHECK (state IN ('waiting', 'approved', 'declined')),
     note TEXT,
     requested_at TEXT NOT NULL,
     decided_at TEXT
   );`,
  // 5: commands to clients, the build queue, recommendation outcomes still to deliver (host 0004).
  `CREATE TABLE commands (
     id INTEGER PRIMARY KEY,
     developer_id INTEGER NOT NULL REFERENCES developers(id),
     name TEXT,
     run TEXT NOT NULL,
     cwd TEXT,
     files TEXT NOT NULL,
     commit_hash TEXT NOT NULL,
     why TEXT NOT NULL,
     asked_by TEXT NOT NULL,
     builder_request INTEGER,
     state TEXT NOT NULL CHECK (state IN ('sent', 'running', 'done', 'declined', 'cancelled', 'lost')),
     decision TEXT,
     reason TEXT,
     sent_at TEXT NOT NULL,
     started_at TEXT,
     ended_at TEXT,
     exit_code INTEGER,
     tail TEXT,
     files_received TEXT,
     stashed TEXT,
     error TEXT
   );
   CREATE TABLE command_reports (
     id INTEGER PRIMARY KEY,
     command_id INTEGER NOT NULL REFERENCES commands(id),
     text TEXT NOT NULL,
     at TEXT NOT NULL
   );
   CREATE TABLE build_jobs (
     id INTEGER PRIMARY KEY,
     queued_by TEXT NOT NULL CHECK (queued_by IN ('lead', 'builder')),
     what TEXT NOT NULL,
     run TEXT NOT NULL,
     cwd TEXT,
     state TEXT NOT NULL CHECK (state IN ('waiting', 'running', 'done', 'cancelled')),
     queued_at TEXT NOT NULL,
     started_at TEXT,
     ended_at TEXT,
     exit_code INTEGER,
     tail TEXT,
     cancelled_by TEXT
   );
   ALTER TABLE recommendations ADD COLUMN outcome_delivered INTEGER NOT NULL DEFAULT 0;`,
  // A question the lead addressed to one developer: it waits for them (host 0002 decision 16).
  `ALTER TABLE questions ADD COLUMN for_id INTEGER REFERENCES developers(id);`,
  // Progress and planning (host 0006 decision 12): the lead's feature overview, the plan,
  // planning topics with their messages and proposals, and the plan history.
  `CREATE TABLE features (
     key TEXT PRIMARY KEY,
     level TEXT NOT NULL CHECK (level IN ('product', 'project', 'plan')),
     parent TEXT,
     group_name TEXT,
     name TEXT NOT NULL,
     status TEXT NOT NULL,
     description TEXT NOT NULL,
     milestones TEXT NOT NULL,
     docs TEXT NOT NULL,
     updated_at TEXT NOT NULL
   );
   CREATE TABLE plan (
     id INTEGER PRIMARY KEY CHECK (id = 1),
     ordering TEXT NOT NULL,
     files TEXT NOT NULL,
     history_since TEXT NOT NULL DEFAULT '{}'
   );
   CREATE TABLE planning_topics (
     id INTEGER PRIMARY KEY,
     subject TEXT NOT NULL,
     feature TEXT,
     started_by TEXT NOT NULL CHECK (started_by IN ('owner', 'lead')),
     why TEXT,
     created_at TEXT NOT NULL
   );
   CREATE TABLE planning_messages (
     id INTEGER PRIMARY KEY,
     topic_id INTEGER NOT NULL REFERENCES planning_topics(id),
     sender TEXT NOT NULL CHECK (sender IN ('owner', 'lead')),
     text TEXT NOT NULL,
     at TEXT NOT NULL
   );
   CREATE TABLE proposals (
     id INTEGER PRIMARY KEY,
     topic_id INTEGER NOT NULL REFERENCES planning_topics(id),
     title TEXT NOT NULL,
     why TEXT NOT NULL,
     changes TEXT NOT NULL,
     state TEXT NOT NULL CHECK (state IN ('open', 'applying', 'applied', 'rejected', 'superseded')),
     reason TEXT,
     commits TEXT NOT NULL DEFAULT '[]',
     diff TEXT,
     created_at TEXT NOT NULL,
     decided_at TEXT
   );
   CREATE TABLE plan_history (
     id INTEGER PRIMARY KEY,
     commit_ref TEXT NOT NULL UNIQUE,
     at TEXT NOT NULL,
     why TEXT NOT NULL,
     files TEXT NOT NULL,
     diff TEXT NOT NULL,
     proposal_id INTEGER REFERENCES proposals(id)
   );`,
  // Behind the hub (host 0007; hub 0001 decision 4): developers keyed by the hub's person id.
  `ALTER TABLE developers ADD COLUMN hub_id INTEGER;
   CREATE UNIQUE INDEX developers_hub_id ON developers(hub_id);`,
  // PC-only work (host 0008 decision 4): a question's needsPc reason; a command held until its
  // developer is on a PC (a flag next to state 'sent', since the state's CHECK can't be altered).
  `ALTER TABLE questions ADD COLUMN needs_pc TEXT;
   ALTER TABLE commands ADD COLUMN waiting_for_pc INTEGER NOT NULL DEFAULT 0;`,
  // Agent activity (host 0009): each lead turn or builder run with its usage, its steps in plain
  // words (both kept 7 days), and the builder's progress notes per feature (kept).
  `CREATE TABLE agent_runs (
     id INTEGER PRIMARY KEY,
     agent TEXT NOT NULL CHECK (agent IN ('lead', 'builder')),
     feature TEXT,
     started_at TEXT NOT NULL,
     ended_at TEXT,
     input_tokens INTEGER NOT NULL DEFAULT 0,
     output_tokens INTEGER NOT NULL DEFAULT 0,
     cost_usd REAL NOT NULL DEFAULT 0
   );
   CREATE TABLE agent_steps (
     id INTEGER PRIMARY KEY,
     run_id INTEGER NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
     agent TEXT NOT NULL,
     at TEXT NOT NULL,
     text TEXT NOT NULL
   );
   CREATE INDEX agent_steps_at ON agent_steps(at);
   CREATE TABLE progress_notes (
     id INTEGER PRIMARY KEY,
     feature TEXT NOT NULL,
     at TEXT NOT NULL,
     text TEXT NOT NULL
   );
   CREATE INDEX progress_notes_feature ON progress_notes(feature);`,
  // Setting up a new project (host 0010): its state, the setup cards, quick replies on messages.
  `CREATE TABLE project_setup (
     id INTEGER PRIMARY KEY CHECK (id = 1),
     name TEXT NOT NULL,
     topic_id INTEGER NOT NULL REFERENCES planning_topics(id),
     state TEXT NOT NULL CHECK (state IN ('discussing', 'confirmed', 'writing', 'done')),
     github TEXT,
     confirmed_at TEXT
   );
   CREATE TABLE setup_cards (
     id INTEGER PRIMARY KEY,
     content TEXT NOT NULL,
     state TEXT NOT NULL CHECK (state IN ('shown', 'replaced', 'confirmed')),
     after_message INTEGER NOT NULL,
     created_at TEXT NOT NULL
   );
   ALTER TABLE planning_messages ADD COLUMN quick_replies TEXT;`,
  // Running out of time no longer rules anyone out (host 0002 decision 19): lift the exclusions the
  // timer made, keeping those from "ask someone else" and from the owner's hand-on.
  `DELETE FROM question_excludes WHERE
     EXISTS (SELECT 1 FROM activity a WHERE a.question_id = question_excludes.question_id AND a.developer_id = question_excludes.developer_id
       AND a.kind = 'handed on' AND a.text LIKE 'no answer within%')
     AND NOT EXISTS (SELECT 1 FROM activity a WHERE a.question_id = question_excludes.question_id AND a.developer_id = question_excludes.developer_id
       AND (a.kind = 'passed' OR (a.kind = 'handed on' AND a.text LIKE 'Handed on by the owner%')));`,
];

export const INVITE_LIFETIME_MS = 24 * 60 * 60 * 1000;
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // no 0/O, 1/I/L

export interface Developer {
  id: number;
  name: string;
  role: Role;
  createdAt: string;
  lastSeenAt: string | null;
  revoked: boolean;
}

export interface Invite {
  id: number;
  name: string;
  role: Role;
  developerId: number | null;
  expiresAt: string;
  used: boolean;
}

export function hash(secret: string): string {
  return createHash("sha256").update(secret).digest("hex");
}

export function newToken(): string {
  return randomBytes(32).toString("base64url");
}

export function newInviteCode(): string {
  let s = "";
  for (let i = 0; i < 8; i++) s += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}

/** Codes are typed by people: ignore case, spaces and dashes. */
export function normalizeCode(code: string): string {
  const s = code.toUpperCase().replace(/[^A-Z0-9]/g, "");
  return s.length === 8 ? `${s.slice(0, 4)}-${s.slice(4)}` : s;
}

type Row = Record<string, unknown>;

function toDeveloper(r: Row): Developer {
  return {
    id: Number(r.id),
    name: String(r.name),
    role: r.role as Role,
    createdAt: String(r.created_at),
    lastSeenAt: (r.last_seen_at as string | null) ?? null,
    revoked: r.revoked_at != null,
  };
}

function toInvite(r: Row): Invite {
  return {
    id: Number(r.id),
    name: String(r.name),
    role: r.role as Role,
    developerId: r.developer_id == null ? null : Number(r.developer_id),
    expiresAt: String(r.expires_at),
    used: r.used_at != null,
  };
}

export class StoreError extends Error {
  constructor(
    readonly code: "conflict" | "not_found" | "not_allowed",
    message: string,
  ) {
    super(message);
  }
}

export class Store {
  readonly db: DatabaseSync;

  constructor(file: string) {
    if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
    this.migrate();
  }

  private migrate(): void {
    this.db.exec("CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)");
    const row = this.db.prepare("SELECT version FROM schema_version").get() as Row | undefined;
    let version = row ? Number(row.version) : 0;
    if (!row) this.db.prepare("INSERT INTO schema_version (version) VALUES (0)").run();
    while (version < MIGRATIONS.length) {
      this.transaction(() => {
        this.db.exec(MIGRATIONS[version]!);
        version++;
        this.db.prepare("UPDATE schema_version SET version = ?").run(version);
      });
    }
  }

  transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  close(): void {
    this.db.close();
  }

  // ---- developers -----------------------------------------------------------

  developerByName(name: string): Developer | null {
    const r = this.db.prepare("SELECT * FROM developers WHERE name = ?").get(name) as Row | undefined;
    return r ? toDeveloper(r) : null;
  }

  developerById(id: number): Developer | null {
    const r = this.db.prepare("SELECT * FROM developers WHERE id = ?").get(id) as Row | undefined;
    return r ? toDeveloper(r) : null;
  }

  /**
   * The developer behind a hub's pass (hub 0001 decision 4): found by the hub's id; else a
   * developer of the same name not yet linked (a host adopted by the hub keeps its people);
   * else a new row. Name and role follow the pass.
   */
  hubDeveloper(pass: { hubId: number; name: string; role: Role }, now: Date): Developer {
    return this.transaction(() => {
      let r = this.db.prepare("SELECT * FROM developers WHERE hub_id = ?").get(pass.hubId) as Row | undefined;
      if (!r) r = this.db.prepare("SELECT * FROM developers WHERE hub_id IS NULL AND name = ? COLLATE NOCASE").get(pass.name) as Row | undefined;
      if (r) {
        // Someone else may hold the name now (renamed at the hub): free it first.
        this.db.prepare("UPDATE developers SET name = name || ' (' || id || ')' WHERE name = ? COLLATE NOCASE AND id != ?").run(pass.name, Number(r.id));
        this.db.prepare("UPDATE developers SET hub_id = ?, name = ?, role = ?, revoked_at = NULL WHERE id = ?").run(pass.hubId, pass.name, pass.role, Number(r.id));
        return toDeveloper(this.db.prepare("SELECT * FROM developers WHERE id = ?").get(Number(r.id)) as Row);
      }
      this.db.prepare("UPDATE developers SET name = name || ' (' || id || ')' WHERE name = ? COLLATE NOCASE").run(pass.name);
      const res = this.db.prepare("INSERT INTO developers (name, role, created_at, hub_id) VALUES (?, ?, ?, ?)").run(pass.name, pass.role, now.toISOString(), pass.hubId);
      return toDeveloper(this.db.prepare("SELECT * FROM developers WHERE id = ?").get(Number(res.lastInsertRowid)) as Row);
    });
  }

  /** The hub's person id of a developer, if linked. */
  hubIdOf(developerId: number): number | null {
    const r = this.db.prepare("SELECT hub_id FROM developers WHERE id = ?").get(developerId) as Row | undefined;
    return r && r.hub_id != null ? Number(r.hub_id) : null;
  }

  /** Developers linked to the hub, for its badges. */
  hubDevelopers(): { id: number; hubId: number }[] {
    return (this.db.prepare("SELECT id, hub_id FROM developers WHERE hub_id IS NOT NULL").all() as Row[]).map((r) => ({ id: Number(r.id), hubId: Number(r.hub_id) }));
  }

  /** What the hub takes over when it adopts this host (hub 0001 decision 6): people and their token hashes. */
  exportPeople(): { name: string; role: Role; tokenHash: string | null; lastSeenAt: string | null; revoked: boolean }[] {
    return (this.db.prepare("SELECT * FROM developers ORDER BY id").all() as Row[]).map((r) => ({
      name: String(r.name),
      role: r.role as Role,
      tokenHash: (r.token_hash as string | null) ?? null,
      lastSeenAt: (r.last_seen_at as string | null) ?? null,
      revoked: r.revoked_at != null,
    }));
  }

  developers(): Developer[] {
    return (this.db.prepare("SELECT * FROM developers ORDER BY id").all() as Row[]).map(toDeveloper);
  }

  owner(): Developer | null {
    const r = this.db.prepare("SELECT * FROM developers WHERE role = 'owner'").get() as Row | undefined;
    return r ? toDeveloper(r) : null;
  }

  /** Finds who a token belongs to; tells a token replaced by a newer device apart from an unknown one. */
  developerByToken(token: string): { developer: Developer } | { replaced: true } | null {
    const h = hash(token);
    const r = this.db.prepare("SELECT * FROM developers WHERE token_hash = ?").get(h) as Row | undefined;
    if (r) return { developer: toDeveloper(r) };
    const old = this.db.prepare("SELECT 1 FROM developers WHERE replaced_token_hash = ?").get(h);
    return old ? { replaced: true } : null;
  }

  /** A developer's own conversation with the lead, oldest first (host 0005; client 0004 decision 10). */
  messageHistory(developerId: number): {
    kind: "message" | "clarification";
    ref: number;
    at: string;
    text: string;
    reply: string | null;
    repliedAt: string | null;
    questionId: number | null;
    question: string | null;
  }[] {
    const rows = this.db
      .prepare(
        `SELECT 'message' AS kind, m.id AS ref, m.sent_at AS at, m.text, m.reply, m.replied_at AS repliedAt, m.question_id AS questionId, q.text AS question
           FROM messages_to_lead m LEFT JOIN questions q ON q.id = m.question_id WHERE m.developer_id = ?
         UNION ALL
         SELECT 'clarification', c.id, c.asked_at, c.text, c.reply, c.replied_at, c.question_id, q.text
           FROM clarifications c JOIN questions q ON q.id = c.question_id WHERE c.developer_id = ?
         ORDER BY at, ref`,
      )
      .all(developerId, developerId) as Row[];
    return rows.map((r) => ({
      kind: r.kind as "message" | "clarification",
      ref: Number(r.ref),
      at: String(r.at),
      text: String(r.text),
      reply: r.reply === null ? null : String(r.reply),
      repliedAt: r.repliedAt === null ? null : String(r.repliedAt),
      questionId: r.questionId === null ? null : Number(r.questionId),
      question: r.question === null ? null : String(r.question),
    }));
  }

  touch(developerId: number, now: Date): void {
    this.db.prepare("UPDATE developers SET last_seen_at = ? WHERE id = ?").run(now.toISOString(), developerId);
  }

  revoke(name: string, now: Date): Developer {
    const d = this.developerByName(name);
    if (!d) throw new StoreError("not_found", `no developer named ${name}`);
    if (d.role === "owner") throw new StoreError("not_allowed", "the owner can't be revoked");
    this.db.prepare("UPDATE developers SET revoked_at = ? WHERE id = ?").run(now.toISOString(), d.id);
    return { ...d, revoked: true };
  }

  // ---- invites ----------------------------------------------------------------

  /** An invite for a new developer (name, role) or a new device of an existing one (decision 9). */
  createInvite(
    spec: { name: string; role: Role } | { forDeveloper: string },
    now: Date,
  ): { code: string; invite: Invite } {
    return this.transaction(() => {
      let name: string;
      let role: Role;
      let developerId: number | null = null;
      if ("forDeveloper" in spec) {
        const d = this.developerByName(spec.forDeveloper);
        if (!d) throw new StoreError("not_found", `no developer named ${spec.forDeveloper}`);
        ({ name, role } = d);
        developerId = d.id;
      } else {
        ({ name, role } = spec);
        if (this.developerByName(name)) {
          throw new StoreError("conflict", `${name} already exists; invite a new device for them instead`);
        }
        if (role === "owner" && this.owner()) throw new StoreError("conflict", "this host already has an owner");
      }
      const code = newInviteCode();
      const expiresAt = new Date(now.getTime() + INVITE_LIFETIME_MS).toISOString();
      const res = this.db
        .prepare(
          "INSERT INTO invites (code_hash, name, role, developer_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(hash(code), name, role, developerId, now.toISOString(), expiresAt);
      return {
        code,
        invite: { id: Number(res.lastInsertRowid), name, role, developerId, expiresAt, used: false },
      };
    });
  }

  /**
   * Swaps a one-time code for a token (decision 4). For a new device the developer's old
   * token stops working and a revoked developer is let back in (decision 9).
   */
  redeemInvite(
    code: string,
    now: Date,
  ): { ok: true; developer: Developer; token: string; newDevice: boolean } | { ok: false; reason: "bad_code" | "expired_code"; message: string } {
    return this.transaction(() => {
      const r = this.db.prepare("SELECT * FROM invites WHERE code_hash = ?").get(hash(normalizeCode(code))) as
        | Row
        | undefined;
      if (!r) return { ok: false as const, reason: "bad_code" as const, message: "unknown invite code" };
      const invite = toInvite(r);
      if (invite.used) return { ok: false as const, reason: "bad_code" as const, message: "this invite code was already used" };
      if (Date.parse(invite.expiresAt) <= now.getTime()) {
        return { ok: false as const, reason: "expired_code" as const, message: "this invite code has expired; ask the owner for a new one" };
      }
      const token = newToken();
      let developerId: number;
      if (invite.developerId !== null) {
        developerId = invite.developerId;
        this.db
          .prepare(
            "UPDATE developers SET replaced_token_hash = token_hash, token_hash = ?, revoked_at = NULL WHERE id = ?",
          )
          .run(hash(token), developerId);
      } else {
        if (this.developerByName(invite.name)) {
          return { ok: false as const, reason: "bad_code" as const, message: `${invite.name} already exists; ask the owner for a new-device invite` };
        }
        if (invite.role === "owner" && this.owner()) {
          return { ok: false as const, reason: "bad_code" as const, message: "this host already has an owner" };
        }
        const res = this.db
          .prepare("INSERT INTO developers (name, role, token_hash, created_at) VALUES (?, ?, ?, ?)")
          .run(invite.name, invite.role, hash(token), now.toISOString());
        developerId = Number(res.lastInsertRowid);
      }
      this.db.prepare("UPDATE invites SET used_at = ? WHERE id = ?").run(now.toISOString(), invite.id);
      const d = this.db.prepare("SELECT * FROM developers WHERE id = ?").get(developerId) as Row;
      return { ok: true as const, developer: toDeveloper(d), token, newDevice: invite.developerId !== null };
    });
  }
}
