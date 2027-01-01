# Serving the app (host)

**Status:** Done (2026-12-30, confirmed by the owner; agreed 2026-12-29) · discussed together with client 0004 Desktop app; the shared decisions are kept there · **Project:** host (`host/`)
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
| `messages.history` / `messages` | The developer asks for their own conversation (messages to the lead, replies, clarifications with answers); the host answers from its store |
| `huddle-host publish-app [--from <client release folder>]` | copies the newest installer and `latest.yml` into `<data>/app`, keeps the last 3, notifies connected apps |
| `huddle.json` `requires` | read with the shared settings; passed on to clients with each command (the client also reads its copy) |

Protocol 1.5 (minor: added fields and messages, old clients keep working).

## Open questions
None.

## Database
No new tables: the messages history reads the existing message, reply and clarification tables. Files: `<data>/app/` (the last 3 builds and `latest.yml`).

## Testing
- `protocol/test/protocol.test.ts`: round-trips for `messages.history`, `messages`, `app.available` and the welcome's new fields (72 tests).
- `server/test/host0005.test.ts` (9): reading `latest.yml`; publishing keeps the last 3 builds and drops older files, refuses a folder without a build or with the installer missing; `/download` is 404 with a note until a build exists, then links the installer; the installer needs no login, `latest.yml` needs a valid token, other files and paths are 404, POST is 405; the welcome names the codebase and, once published, the newest app; `app.available` reaches connected apps after a publish; `messages.history` returns only your own messages and clarifications with replies, oldest first; `requires` (strings only) is sent with each command and in the welcome.
- Host tests: 154 in all (protocol 72, server 82).

## Implementation notes
- `server/src/apps.ts`: `AppReleases` (`<data>/app`: the installers, their `.blockmap`, `releases.json`, `latest.yml` written last via a temp file and rename; `KEEP_BUILDS` 3), `parseLatestYml`, `serve()` for `/download` (a plain page, light/dark, with the SmartScreen note) and `/app/...`, `watch()` (polls `latest.yml`, since `publish-app` runs as its own process).
- `server/src/host.ts`: the `app` option; HTTP routes the app first, then git, both only for Tailscale or localhost addresses; the welcome gains `codebase` (the codebase folder's name) and `app`; `app.available` to everyone connected on a new build; `messages.history` answered from `Store.messageHistory`.
- `server/src/shared.ts`: `requires` (tool → minimum version, strings only); `commands.ts` sends it with each command.
- `server/src/cli.ts`: `huddle-host publish-app [--from <folder>]`, default the client's `release/` folder next to the host (`<Huddle>/client/release`); `start` serves `<data>/app`.
- The welcome also carries the codebase's `requires` (from `huddle.json`), so the app's setup can check the machine before the first command (client 0004 decision 12).
- `huddle-host invite` now tells the developer to install the app from `http://<address>:7420/download` instead of `huddle join`.
- Protocol 1.5 (later 1.6 for host 0002 decision 17).

## Commits
| Commit | Date | Release | What |
|---|---|---|---|
| [f38a149](https://github.com/PuyaYavari/huddle_host/commit/f38a149f05432f66f33480880f14abec27250589) | 2026-12-29 | – | Built: publish-app, download page and update files, welcome fields, app.available, messages history, requires, protocol 1.5, tests |
| [66a5fc8](https://github.com/PuyaYavari/huddle_host/commit/66a5fc82a58c4113d40501bead606ce2c4bc88e8) | 2026-12-29 | – | `requires` in the welcome; `invite` points to the download page |
