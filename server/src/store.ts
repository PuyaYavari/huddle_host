// The host's store: SQLite in the Huddle data folder, outside the codebase (host 0002
// decisions 1-2). Feature 0001 adds developers and invites (host 0001 "Database").
import { createHash, randomBytes, randomInt } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Role } from "@huddle/protocol";

/** Numbered migrations; each runs once, in order. Never edit one that has shipped. */
const MIGRATIONS: string[] = [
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
