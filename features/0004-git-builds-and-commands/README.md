# Git, builds and commands (host)

**Status:** Discussing (started 2026-12-29) · discussed together with client 0003 Command runner; the shared decisions are kept here · **Project:** host (`host/`)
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
To be discussed.

## Decisions
| # | Decision | Why |
|---|---|---|

## Database
To be discussed.

## Open questions
1. To be raised in this feature's discussion.

## Testing
To be discussed.

## Implementation notes
Not built yet.

## Commits
| Commit | Date | Release | Change |
|---|---|---|---|
