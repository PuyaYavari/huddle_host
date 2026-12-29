# Serving the app (host)

**Status:** Discussing (started 2026-12-29) · discussed together with client 0004 Desktop app; the shared decisions are kept there · **Project:** host (`host/`)
**Related:** client 0004 Desktop app
**Product feature:** [0002 Graphical UI](../../../features/0002-graphical-ui/README.md)

## Goal
The host serves the desktop app: its installer for first installs and its update files for running apps (product 0002 decisions 5, 6, 15, 17, 19), and checks what a codebase's commands need (decision 14).

## Carried over from product 0002
- **Download page** on the host's own port (e.g. `http://<host>:7420/download`), open to anyone on the Tailscale network without login; the owner sends the link with the invite (decisions 5, 19).
- **Update files:** electron-builder's `latest.yml` and the installer, served from a folder in the host's data directory; a running app's update check uses its token (decisions 6, 19).
- **Builds** happen on the host machine from the client repo (`npm run dist` in `client/`) into that folder; the host offers the newest (decision 15).
- **Version offer:** at sign-in the host tells the app the newest version; an app whose protocol major version differs gets only the update (decision 17, building on host 0001 decision 7).
- **`requires` in `huddle.json`** (e.g. `"java": ">=17"`), read with the shared settings (decision 14).

## Decisions
| # | Decision | Why |
|---|---|---|

## Open questions
1. Endpoints and the folder layout; how a new build gets there.
2. The version offer in the protocol.
3. The `requires` format.

## Database
None (files in the data directory).

## Commits
| Commit | Date | Release | What |
|---|---|---|---|
