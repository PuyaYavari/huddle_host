# Huddle host

The central agent service: runs next to the codebase on the host machine, is the only part that talks to Claude (Claude Agent SDK), hands out questions, tracks answers and their dependencies, keeps the record, and sends commands to clients. Product goal, architecture, settled decisions and how we work (including the development process): see the workspace root `../CLAUDE.md`. Feature logs (decisions, reasons, scenarios, commits): `features/`. Related projects (siblings of this folder): `../client`: what developers run to connect.

## Status
0001 Connection and protocol and 0002 Store and routing are Done (2026-12-29). 0003 Lead and workers is Done too (2026-12-29); 0004 Git, builds and commands is Done too (2026-12-29; Adrian ran `run-game` on PuyaCraft from his own PC). 0005 Serving the app (the desktop app's installer and updates) is Done (2026-12-30). 0006 Feature overview and planning is Done (2027-01-01). 0007 Behind the hub (running as one project's process under the new hub) is built (2027-01-01), to be tried with the hub. `--lead-console` remains for trying things by hand without Claude (`cmd`, `job`, `rec` too).

## Stack
TypeScript (ESM, strict) on **Node 24 or newer** (for the built-in `node:sqlite`), `ws`, `zod` 4, Vitest. The Claude Agent SDK (`@anthropic-ai/claude-agent-sdk`) runs the lead and builder (feature 0003).

## Code structure
npm workspaces:
- `protocol/` (`@huddle/protocol`): the message schemas shared with the client and the hub (`src/index.ts`): `PROTOCOL_VERSION` (2.0 since the hub), `checkVersion`, `parseClientMessage` / `parseHostMessage`; `src/hub.ts` (host 0007, hub 0001): the pass (`signPass`, `verifyPass`), the hub ↔ host IPC messages, the app ↔ hub messages. The client and the hub depend on it by local path (`../host/protocol`), so it must be built before them.
- **Behind the hub** (host 0007): `huddle-host start --hub` is started by the hub as a child process; the pass key and settings come over IPC; it listens on 127.0.0.1 only and trusts the hub's pass (`Host` with `hubKey`).
- `server/` (`@huddle/host`): `host.ts` (the `Host` class: WebSocket listeners on the Tailscale IP and 127.0.0.1, sign-in, heartbeat, owner actions, status, state queries; tells an app on its own computer to use the codebase itself (`welcome.local`, `localDevelopers: false` turns it off); forwards question messages to the desk), `desk.ts` (the `Desk`: questions, routing, batches, hand-on, clarifications, messages to the lead, collisions, owner view; its lead API is what host 0003's tools call), `coordinator.ts` (host 0003: the lead loop, the builder queue, the Huddle tools, approvals, usage-limit pause, fresh lead), `agent.ts` (`AgentRunner`; `SdkAgentRunner` runs a turn with the Claude Agent SDK, the tools as the in-process MCP server `huddle`), `ownership.ts` (lead edits docs, builder edits the rest; git writes only through the commit tools), `git.ts` (commit a role's own files, push, pull), `gitserve.ts` (the clone served read-only over git smart HTTP at `/git/root`, token login, host 0004), `commands.ts` (`CommandCenter`: commands to clients and their results; a command for the host's own computer waits for the build queue), `jobs.ts` (`BuildQueue`: builds and tests one at a time; `hold()` lends the queue to such a command), `recommendations.ts` (recommended code changes and their outcomes), `planning.ts` (host 0006: the `Planning` extension: the feature overview the lead keeps, the plan order, planning topics, proposals, owner reorders, the plan history, questions by feature; the lead's `set_feature`, `set_plan_order`, `reply_topic`, `open_topic`, `propose`… tools in `coordinator.ts` call it), `shared.ts` (reads `huddle.json`, including `requires`), `apps.ts` (host 0005: the desktop app's published builds, `/download` and `/app/` update files; not used behind the hub), `leadconsole.ts` (stand-in lead), `store.ts` (SQLite store with numbered migrations), `net.ts`, `paths.ts`, `log.ts`, `cli.ts`.
- Tests: `protocol/test/`, `server/test/` (integration tests with a scripted client, `server/test/client.ts`).

## Conventions
- Every message is defined in `protocol/` first; a new field or type is a minor version change, anything that breaks older clients a major one.
- Store changes go in a new numbered migration in `store.ts`; never edit one that has shipped.
- No tokens or invite codes in logs.

## Commands
- `npm install`, then `npm run build` (tsc for both packages) and `npm test` (build + Vitest).
- `node server/dist/cli.js start --codebase <dir>`: start a host (`--port`, `--data`, `--local-only`, `--tailscale-ip`, `--lead` for the Claude lead and builder, or `--lead-console`). Host-only settings for `--lead` go in `<data>/host.json`: `billing` (`subscription`, the default, uses the machine's claude.ai login; `apiKey` uses `ANTHROPIC_API_KEY`), `model`, `leadContextLimit`. The hand-on timer and the routing age limit come from `handOnMinutes` (default 60) and `ageLimitMinutes` (default 15) in the codebase's `huddle.json`.
- `node server/dist/cli.js publish-app --codebase <dir> [--from <folder>]`: publish the desktop app built with `npm run dist` in `../client` (default `--from`: `../client/release`); running hosts announce it to connected apps; the download page is `http://<host>:7420/download`.
- `node server/dist/cli.js invite --codebase <dir> --name <you> --role owner`: the first owner's invite code (later invites come from the owner's client).
- `node server/dist/cli.js developers --codebase <dir>`.
