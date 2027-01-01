# Connection and protocol (host)

**Status:** Done (2026-12-29; agreed and built 2026-12-29) · decided together with client 0001 Connection and identity; decisions are kept here · **Project:** host (`host/`)
**Related:** client 0001 Connection and identity
**Product feature:** [0001 Core design](../../../features/0001-core-design/README.md)

## Goal
The server clients connect to over Tailscale, invite tokens and roles, and the message protocol shared with the client.

## Requirements and design
Carried over from product feature 0001 (decision numbers refer to it):
- The host listens on a port reachable over Tailscale only; never on the public internet (product decision 7).
- Identity: invite tokens created by the owner, stored by the client, revocable (decision 11). Roles owner and developer (decision 17); one owner per host.
- The protocol carries: batches (request, delivery, answers with *Submit* / *Submit and get next batch*), commands (send, approve/decline, progress, result), status (host offline, host paused: usage limit), state queries the host sends to clients (decision 22), owner actions (invites, settling ties, handing on).
- The host stores no client state; it asks (decision 22).

## API
*Message list drafted 2026-12-29 from the decisions, for review.* Every message is JSON `{ "type": ..., "id": ..., ... }`; replies carry the id of the message they answer. Names are working names.

**Connecting**
| Message | From | Meaning |
|---|---|---|
| `hello` | client | protocol version, token (or `join` instead) |
| `join` | client | one-time invite code → `welcome` with the new token |
| `welcome` | host | who you are (name, role), host state, anything to restore (decision 8) |
| `refused` | host | why (bad or revoked token, version mismatch with what to update, replaced by a newer device) and closes |
| `status` | host | host running / paused: usage limit (with the reason for the owner) / shutting down |

**Questions**
| Message | From | Meaning |
|---|---|---|
| `batch.request` | client | "Get next question batch" |
| `batch` | host | up to about 4 questions: topic, text, options (recommended first), multi-select, context for handed-on ones |
| `batch.none` | host | nothing waiting for you now |
| `batch.answers` | client | answers (option or Other text), plus whether the next batch is wanted |
| `batch.withdrawn` | host | a delivered batch was handed on (e.g. after a long disconnect) |

**Commands**
| Message | From | Meaning |
|---|---|---|
| `state.query` | host | e.g. "which commit is checked out?" (product decision 22) |
| `state.reply` | client | the answer |
| `command` | host | what to run, where (working folder, commit to fetch first), why |
| `command.decision` | client | approved (once or always for this kind) / declined with an optional reason |
| `command.output` | client | streamed output lines |
| `command.result` | client | exit code, trimmed output, attached files (logs, screenshots) |
| `command.cancel` | host | stop it |

**Owner**
| Message | From | Meaning |
|---|---|---|
| `invite.create` → `invite.code` | owner client / host | name, role (or an existing developer for a new device) → the one-time code |
| `developer.revoke` | owner client | cut a developer off |
| `collision` / `collision.decision` | host / owner client | a tie to settle, and the owner's decision |
| `question.handOn` | owner client | hand a question on by hand |
| `activity` | host | entries of the activity log, for the owner |

## Decisions
| # | Decision | Why |
|---|---|---|
| 1 | **One WebSocket per client** to the host's Tailscale address, kept open; both sides send messages at any time; the client reconnects by itself when it drops. Dropped: HTTP with polling (slow, wasteful); gRPC streams (heavy tooling) | Recommended and chosen by the user (2026-12-29); the host pushes commands and status to clients |
| 2 | **Tailscale's encryption only:** plain `ws://` on the Tailscale address; the host refuses connections that don't come through the Tailscale network interface. Dropped: also TLS with a Tailscale certificate (one more setup step) | Recommended and chosen by the user (2026-12-29) |
| 3 | **JSON messages with typed, versioned schemas:** each message has a type and fields, checked against a schema on both sides (e.g. zod); the schemas live in one shared package both projects use; the protocol has a version that host and client check when connecting. Dropped: plain JSON without schemas | Recommended and chosen by the user (2026-12-29) |
| 4 | **Joining: host address + one-time code, swapped for a token.** The owner creates an invite in their client (name, role) and gets a short one-time code that expires (e.g. in 24 h); the developer enters the host's Tailscale address and the code; the host returns a long-lived token the client stores; revoking the token cuts them off. Dropped: the owner sending the token itself (the real token travels through chat) | Recommended and chosen by the user (2026-12-29) |
| 5 | **The schemas are a package inside the host repo** (e.g. `host/protocol/`), next to the server; the client depends on it by git URL or local path. Can move to its own repo if a third client appears. Dropped: its own repo now (one more repo to keep in step); copies in both (drift) | Recommended and chosen by the user (2026-12-29); as decided at setup |
| 6 | **One device per developer:** a new connection with the same developer's token disconnects the old one. Dropped: one token per device with several devices at once | The user's choice (2026-12-29) |
| 7 | **Version mismatch: refuse with a clear message** ("update the client to X" or "the host needs updating") and close. The major version must match; minor versions stay compatible. Dropped: connecting anyway | Recommended and chosen by the user (2026-12-29) |
| 8 | **After a reconnect** the host re-sends the batch the developer was answering (answers typed but not submitted are kept locally by the client) and asks about any command that was running (it asks, product decision 22). The hand-on timer doesn't reset. Dropped: starting fresh | Recommended and chosen by the user (2026-12-29) |
| 9 | **A new device gets a new invite for the same developer:** using it gives the new device a fresh token and revokes the old one; history and assignments stay with the developer. Dropped: copying the token by hand; a takeover code from the old device (fails if it's lost) | Recommended and chosen by the user (2026-12-29) |
| 10 | **The owner's client on the host machine connects over localhost** (127.0.0.1), same protocol and token rules; works even if Tailscale is down on the host. Dropped: over the Tailscale address like everyone | Recommended and chosen by the user (2026-12-29) |
| 11 | **Heartbeat:** WebSocket pings every 15 s both ways; after 45 s of silence (3 missed pings) the developer counts as offline for routing (no new unrelated questions) and the client starts reconnecting. The 1-hour hand-on timer is separate and keeps running. Dropped: noticing only when sending fails | Recommended and chosen by the user (2026-12-29) |
| 12 | **The drafted message list is the starting point;** names can change while building, and host 0002-0004 and client 0002-0003 add fields to their own messages in their discussions | Chosen by the user (2026-12-29) |
| 13 | **Tokens: the host keeps only a hash** (with developer name, role, created, last seen); invite codes are single-use and hashed too. **The client keeps its token in a file in the user's config folder readable only by them.** Dropped: the OS keychain on the client (more platform code) | Recommended and chosen by the user (2026-12-29) |
| 14 | **Testing:** schema round-trip tests for every message type (bad messages refused); host + scripted client integration tests on localhost (join with a code, hello with a token, revoked token, version mismatch, a second device replacing the first, reconnect restoring a batch, heartbeat timeout); a manual try over Tailscale with the developer joining from their machine before it's marked done | Recommended and chosen by the user (2026-12-29) |

## Database
The host's store (its technology is decided in host 0002 Store and routing) gets:
- **developers:** id, name, role (owner/developer), token hash, created, last seen, revoked.
- **invites:** code hash, for a new developer (name, role) or an existing one (new device), created, expires, used.
No data exists yet, so there is nothing to migrate.

## Open questions
None.

## Testing
See decision 14.

## Implementation notes
Built 2026-12-29 (TypeScript on Node 24+, `ws`, `zod` 4, `node:sqlite`, Vitest).
- **Code:** `protocol/src/index.ts` (schemas, `PROTOCOL_VERSION` 1.0, `checkVersion`, parsers); `server/src/host.ts` (the `Host` class: listeners, upgrade check, hello/join, one device per developer, heartbeat, owner actions, status, state queries); `store.ts` (SQLite, numbered migrations, developers and invites); `net.ts` (Tailscale/localhost check, `tailscale ip -4`); `paths.ts` (data folder); `log.ts`; `cli.ts` (`huddle-host start | invite | developers`).
- **Address:** `ws://<Tailscale IP>:7420/ws` and `ws://127.0.0.1:7420/ws` (default port 7420, `--port`). Plain HTTP answers 404 for now; git serving comes with host 0004 on the same port. Upgrades from anything other than loopback or Tailscale addresses (100.64.0.0/10, fd7a:115c:a1e0::/48) get 403. Without Tailscale the host listens on localhost only and says so.
- **Data folder:** `%LOCALAPPDATA%\Huddle\host\<codebase folder>-<hash of its path>` (macOS `~/Library/Application Support/Huddle/host/…`, Linux `$XDG_DATA_HOME/huddle/host/…`), with `huddle.db` and `huddle.log`; `--data` or `HUDDLE_HOME` override.
- **The first owner** is invited from the host machine: `huddle-host invite --name <you> --role owner`; later invites come from the owner's client.
- **Codes and tokens:** invite codes `XXXX-XXXX` from 31 unambiguous characters (case, spaces and dashes ignored), 24 h, single use; tokens 32 random bytes; both stored as SHA-256 hashes. Wrong codes are limited to 10 per address in 10 minutes.
- **Messages built now:** `hello`, `join`, `welcome`, `refused`, `status`, `invite.create`/`invite.code`, `developer.revoke`, `state.query`/`state.reply`. **Added while building** (decision 12 lets names and fields change): `developers.list`/`developers` (the owner's list), `ok` and `error` (replies), `online` in `status` (client 0002's idle screen shows who's online), and the refusal reason **`duplicate`**: the end-to-end try showed a second connection with the same token must not be called `replaced`, since the client then threw away a token that still works. `replaced` now means only "joined from a new device".
- **Left to their features:** the batch, command, collision, hand-on and activity messages are added by host 0002-0004 when they're built; `welcome.restore` is the hook they fill (decision 8), so the reconnect-restores-a-batch test moves to host 0002.
- **Tests:** `protocol/test/protocol.test.ts` (28: every message type round-trips, bad ones refused, versions) and `server/test/host.test.ts` (17, real sockets on localhost: join, used/unknown/expired codes, code rate limit, bad token, version mismatch both ways, newer minor accepted, hello timeout, duplicate connection, new device, owner invite/list/revoke and re-admit, owner-only checks, errors keep the connection, status and pause, restore hook, state queries, heartbeat timeout, address filter). Plus an end-to-end try of the real CLIs on 2026-12-29 (owner, developer, duplicate window, host restart, revoke) and the host listening on this machine's Tailscale address.
- **Fixed while building:** `stop()` returned before sockets finished closing, so close handlers wrote to an already closed store; it now waits for every connection.
- **Live try (2026-12-29), watched by the owner:** host, owner and developer in separate windows on the owner's PC; the owner joined over localhost, the developer through the Tailscale address 100.x.y.z (the host logged it as a Tailscale connection); invite, owner-only refusal, host restart with both reconnecting by themselves, revoke. All passed.
- **Not yet tried: a second computer.** Both clients ran on the host PC. The owner marked the feature Done anyway (2026-12-29) and put the try from a second computer in the plan, to do when someone installs the client on another machine.

## Commits
| Commit | Date | Release | Change |
|---|---|---|---|
| [c30d21e](https://github.com/PuyaYavari/huddle_host/commit/c30d21e6bc3b44f6fe26980678b266bf3f2eb323) | 2026-12-29 | – | Built: protocol package, host server, store, CLI, tests |
