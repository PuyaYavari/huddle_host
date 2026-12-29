# Connection and protocol (host)

**Status:** Discussing (started 2026-12-29) · **Project:** host (`host/`)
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
