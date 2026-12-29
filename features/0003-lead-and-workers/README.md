# Lead and workers (host)

**Status:** Discussing (started 2026-12-29) · **Project:** host (`host/`)
**Related:** host 0002 Store and routing; host 0004 Git, builds and commands
**Product feature:** [0001 Core design](../../../features/0001-core-design/README.md)

## Goal
The Claude side: a lead session that coordinates and starts worker sessions, using the store through tools and following the codebase’s CLAUDE.md.

## Requirements and design
Carried over from product feature 0001 (decision numbers refer to it):
- Claude Agent SDK; the lead coordinates (what to ask whom, what next) and starts workers, e.g. to build a feature (decision 4).
- The lead and workers read and write the store through tools (decision 8); the process comes from the codebase's CLAUDE.md (decision 14).
- The lead writes decisions into the codebase's docs, with who answered, in the host's clone, and pushes (decision 12); pulls before every batch so it never works from stale docs.
- Billing: a claude.ai subscription login for now, to be confirmed with Anthropic; billing is a setting so an API key can replace it (decision 26).
- Usage limit: pause, tell clients, tell the owner the reason, push nothing half-done (decision 25). Log usage per session (decision 27).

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
