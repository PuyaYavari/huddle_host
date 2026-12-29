# Store and routing (host)

**Status:** Discussing (started 2026-12-29) · **Project:** host (`host/`)
**Related:** host 0003 Lead and workers
**Product feature:** [0001 Core design](../../../features/0001-core-design/README.md)

## Goal
The working-state store: questions, answers, dependencies, batches, hand-on and collisions; and the routing that picks who gets which question.

## Requirements and design
Carried over from product feature 0001 (decision numbers refer to it):
- Store every question (topic/feature, options, recommendation, dependencies), answer (who, when, choice or text), batch and its delivery time (decision 8).
- Routing: dependent questions to whoever gave the earlier answer; then whoever works on that feature, claimer first; unrelated ones to whoever is online with nothing waiting (decision 13).
- Batches: up to about 4 related questions from one topic, delivered only on request (decisions 21, 23).
- Hand-on: an unanswered delivered batch past the codebase's timer (default 1 hour) goes back to routing with its context: related questions and answers, who gave them, relevant doc parts (decisions 16, 21).
- Collisions: show both people each other's answer, ask them to agree, else the owner decides; recorded (decision 9).
- Activity log for the owner: questions, answers, hand-ons, collisions (decision 27).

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
