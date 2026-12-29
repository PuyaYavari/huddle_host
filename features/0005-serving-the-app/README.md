# Serving the app (host)

**Status:** In progress (agreed 2026-12-29; started 2026-12-29) · discussed together with client 0004 Desktop app; the shared decisions are kept there · **Project:** host (`host/`)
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
The shared decisions are kept in [client 0004](../../../client/features/0004-desktop-app/README.md#decisions): the version offer in the welcome (9), the Messages history from the host (10), `huddle-host publish-app` (11), `requires` with known tools (12).

## API
| Where | What |
|---|---|
| `GET /download` | A plain page: what Huddle is, the download button for the newest installer, the SmartScreen note (More info → Run anyway). No login (product 0002 decision 19). 404 until a build is published |
| `GET /app/latest.yml`, `GET /app/<installer>` | electron-builder's update files; need the token (Bearer), except the installer linked from `/download` |
| `welcome` | gains `codebase` (its name, for the default folder) and `app` (`version`, the newest published, absent if none) |
| `app.available` (host → clients) | after `publish-app`: the new version |
| `messages.history` / `messages` | the developer asks for their own conversation (messages to the lead, replies, clarifications with answers); the host answers from its store |
| `huddle-host publish-app [--from <client release folder>]` | copies the newest installer and `latest.yml` into `<data>/app`, keeps the last 3, notifies connected apps |
| `huddle.json` `requires` | read with the shared settings; passed on to clients with each command (the client also reads its copy) |

Protocol 1.5 (minor: added fields and messages, old clients keep working).

## Open questions
None.

## Database
No new tables: the messages history reads the existing message, reply and clarification tables. Files: `<data>/app/` (the last 3 builds and `latest.yml`).

## Commits
| Commit | Date | Release | What |
|---|---|---|---|
