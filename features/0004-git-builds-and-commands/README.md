# Git, builds and commands (host)

**Status:** In progress (agreed 2026-12-30; started 2026-12-29) · discussed together with client 0003 Command runner; the shared decisions are kept here · **Project:** host (`host/`)
**Related:** client 0003 Command runner
**Product feature:** [0001 Core design](../../../features/0001-core-design/README.md)

## Goal
The host’s clone served read-only to clients, the build queue, and sending commands to clients.

## Requirements and design
Carried over from product feature 0001 (decision numbers refer to it):
- All code and docs are written and built in the host's clone; only the host pushes (decision 18).
- Serve the clone read-only over Tailscale so clients can fetch the exact commit to test (decisions 19, 20).
- Build queue: builds and tests run one at a time (decision 18). One builder session at a time (host 0003 decision 2).
- Receiving recommended code changes from clients and handing them to the builder (host 0003 decision 6).
- Commands to clients: ask which commit they have, have them fetch the right one, send the run command (e.g. `gradlew runClient`), receive exit code, trimmed output, logs, screenshots (decisions 5, 19). Log every command (decision 27).

## API
Uses the command messages of host 0001 (`state.query`/`state.reply`, `command`, `command.decision`, `command.output`, `command.result`, `command.cancel`), plus:
- `command.report` (client): text the developer types in the Report box while a command runs (decision 5).
- `recommendation` (client) → `recommendation.outcome` (host): diff against the base commit + note → accepted (with the commit) or rejected (with the reason) (host 0003 decision 6).
- Git smart HTTP, fetch only, on the same port: `/git/<codebase>` (decision 1).

`huddle.json` (draft):
```json
{
  "commands": {
    "run-game": { "run": "gradlew runClient", "files": ["run/logs/latest.log", "run/crash-reports/", "run/screenshots/"] },
    "test":     { "run": "gradlew build" }
  },
  "handOnMinutes": 60,
  "buildersPerFeature": 1
}
```

## Decisions
*Also built here (host 0003 decision 13):* the builder tools `queue_build` and `client_command`, and the recommended-change tools `review_recommendation` (lead) and `decide_recommendation` (builder), which use the `recommendations` table host 0003 made.

| # | Decision | Why |
|---|---|---|
| 1 | **Read-only git over HTTP on the host's own server:** the same server and port as the WebSocket serves git's smart HTTP protocol, fetch only, checking the client's token. Dropped: `git daemon` (separate port, no login of its own) | Recommended and chosen by the user (2026-12-30) |
| 2 | **The client manages its own clone per codebase,** cloned from the host into a configurable folder; commands run there; the developer may edit it to try things; the developer's other clones are never touched. Dropped: using the developer's existing clone | Recommended and chosen by the user (2026-12-30) |
| 3 | **Kinds of command are named commands defined by the codebase** in a Huddle config (e.g. `run-game: gradlew runClient`); the developer can always-allow a name. Anything else is a one-off command that always asks. Dropped: patterns of command text | Recommended and chosen by the user (2026-12-30) |
| 4 | **Fetching over local changes puts them aside automatically** (git stash, restorable) and tells the developer. Dropped: asking each time (recommend / keep aside / discard) | The user's choice (2026-12-30) |
| 5 | **A long-running command is done when it exits;** output streams to the host meanwhile, and the client shows a **Report** box so the developer can tell the lead what they see while testing; the lead can cancel it. Dropped: a time limit | Recommended and chosen by the user (2026-12-30) |
| 6 | **Results:** exit code, the last 200 lines of output (the full output stays on the client unless asked for), and the files the named command declares (e.g. `latest.log`, crash reports, a screenshots folder), each up to a size limit (e.g. 10 MB); the developer sees what's sent. Dropped: sending everything | Recommended and chosen by the user (2026-12-30) |
| 7 | **The build queue:** the builder and the lead queue jobs (build, test, a named command run on the host); one at a time, first in first out; the owner sees the queue in the client and can cancel a job. Dropped: developers queueing jobs | Recommended and chosen by the user (2026-12-30) |
| 8 | **Config in two places:** `huddle.json` in the codebase holds shared settings (named commands with the files they declare, hand-on timer, builder limits), versioned with the code; changes go through the builder with the owner's approval. A host config outside the codebase holds host-only settings (data folder, billing, port). **A client asks again when an always-allowed command's text has changed** since it was allowed. Dropped: everything on the host | Recommended and chosen by the user (2026-12-30); commands change with the code, history and reuse |

## Database
Adds to the host's store:
- **commands:** client/developer, name or one-off text, base commit, sent, decision (approved once / always / declined + reason), started, ended, exit code, trimmed output, files received, reports (decision 5).
- **build_jobs:** queued by (lead / builder), what, queued, started, ended, result, cancelled by.
Received files go to the data folder, not the store. The client keeps its allow-list (name + the command text allowed) in its config folder.

## Open questions
None.

## Testing
- Git: a client clones and fetches over HTTP with a token; a bad or revoked token is refused; push is refused.
- Commands with a scripted client: approve once / always / decline; an always-allowed name whose text changed asks again; output streaming, the Report box, cancel, exit; result limits (last 200 lines, file size).
- Fetching over local changes stashes them and tells the developer.
- Build queue: one at a time, in order, owner cancel.
- Recommended change: diff round trip, accepted and rejected outcomes.
- Manual: Adrian runs `run-game` on PuyaCraft from his machine through Huddle.

## Implementation notes
Not built yet.

## Commits
| Commit | Date | Release | Change |
|---|---|---|---|
