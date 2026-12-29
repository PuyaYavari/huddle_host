# Huddle host

The central agent service: runs next to the codebase on the host machine, is the only part that talks to Claude (Claude Agent SDK), hands out questions, tracks answers and their dependencies, keeps the record, and sends commands to clients. Product goal, architecture, settled decisions and how we work (including the development process): see the workspace root `../CLAUDE.md`. Feature logs (decisions, reasons, scenarios, commits): `features/`. Related projects (siblings of this folder): `../client`: what developers run to connect.

## Status
Feature 0001 Connection and protocol is Done (tried live on 2026-12-29; a try from a second computer is in the root plan). 0002-0004 are agreed, not built.

## Stack
TypeScript (ESM, strict) on **Node 24 or newer** (for the built-in `node:sqlite`), `ws`, `zod` 4, Vitest. The Claude Agent SDK comes with feature 0003.

## Code structure
npm workspaces:
- `protocol/` (`@huddle/protocol`): the message schemas shared with the client (`src/index.ts`): `PROTOCOL_VERSION`, `checkVersion`, `parseClientMessage` / `parseHostMessage`. The client depends on it by local path (`../host/protocol`), so it must be built before the client.
- `server/` (`@huddle/host`): `host.ts` (the `Host` class: WebSocket listeners on the Tailscale IP and 127.0.0.1, sign-in, heartbeat, owner actions, status, state queries; `restore` and the `online`/`offline` events are where later features plug in), `store.ts` (SQLite store with numbered migrations), `net.ts`, `paths.ts`, `log.ts`, `cli.ts`.
- Tests: `protocol/test/`, `server/test/` (integration tests with a scripted client, `server/test/client.ts`).

## Conventions
- Every message is defined in `protocol/` first; a new field or type is a minor version change, anything that breaks older clients a major one.
- Store changes go in a new numbered migration in `store.ts`; never edit one that has shipped.
- No tokens or invite codes in logs.

## Commands
- `npm install`, then `npm run build` (tsc for both packages) and `npm test` (build + Vitest).
- `node server/dist/cli.js start --codebase <dir>`: start a host (`--port`, `--data`, `--local-only`, `--tailscale-ip`).
- `node server/dist/cli.js invite --codebase <dir> --name <you> --role owner`: the first owner's invite code (later invites come from the owner's client).
- `node server/dist/cli.js developers --codebase <dir>`.
