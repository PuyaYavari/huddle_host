# Feature overview and planning (host)

**Status:** Discussing (started 2026-12-30) · discussed together with client 0005 Progress and planning; the shared decisions are kept here · **Project:** host (`host/`)
**Related:** client 0005 Progress and planning
**Product feature:** [0003 Progress and planning](../../../features/0003-progress-and-planning/README.md)

## Goal
The host side of Progress and Planning: the feature overview the lead keeps, the question counts per feature, the planning threads with the owner, proposals and their application to the docs, the plan history, and the protocol messages the app needs.

## Carried over from product 0003
- **Overview from the docs, kept by the lead** (decision 1): per feature its name, status, a short description, what's done and what's left; the host adds live *unanswered / total* question counts per feature from its store.
- **Progress = milestones done / total** (decision 2): a short checklist per feature, kept by the lead.
- **Levels** (decision 3): product features with their project features inside; feature groups as a label.
- **Tabs** (decision 4): In progress (Discussing, Agreed, In progress), Not started yet (plan items without a folder, in plan order: agreed first, then unscheduled), Complete (Done; Postponed and Dropped marked).
- **Planning threads with the lead, plus proposals** (decisions 5, 6): threads by subject ("Feature order", "Future of the project", one per feature); the lead replies in full text; a proposal (before → after) with Apply / Reject; Apply makes the lead update the docs and commit. The lead itself answers; planning messages first in its queue.
- **Drag to reorder** (decision 7): the owner's new order goes to the lead, which writes it to the docs, commits, and comments in the order thread if it breaks a dependency.
- **Visibility** (decision 8): the owner discusses; developers see the order read-only.
- **In action** (decision 9): live updates with highlights; a plan history (when, why, commit) with a before/after diff of the documents.
- **Owner's open questions by feature** (decision 10): the host groups the queue by feature (plan order, "General" last), with unanswered / total and the answered questions (who, answer).
- **Refresh** (decision 11): after the lead's own doc commits, after a pull brings others' changes, and on the owner's request.

## Decisions
| # | Decision | Why |
|---|---|---|
| 1 | **The lead writes the overview with a tool per feature, plus one for the plan order:** `set_feature(key, level, parent, group, name, status, description, milestones [{text, done}], docs)` updates one feature (checked by the host); `set_plan_order(keys)` gives the order, including plan items not started yet. A refresh touches only the features that changed. Dropped: one whole overview per call (rewrites everything, uses more of the subscription) | Recommended and chosen (2026-12-30) |
| 2 | **Questions count by a feature's documents;** a product feature's header adds its project features' questions; questions on "general" go to a General box. Dropped: only the feature's own documents | Recommended and chosen (2026-12-30) |
| 3 | **Applying a proposal goes through the lead,** which reads the current docs first; if the change no longer fits (the docs changed meanwhile), it explains in the thread and proposes again. Dropped: the host refusing proposals made on an older commit | Recommended and chosen (2026-12-30) |
| 4 | **Each planning message reaches the lead with the thread's recent history** and its open proposals, so the lead needs no memory of earlier talks and a fresh lead (after compaction or a restart) picks up any thread. Dropped: keeping threads only in the lead's session | Recommended and chosen (2026-12-30) |
| 5 | **A proposal holds a title, why, and its changes with before → after** (e.g. "Plan order: … → …", "mod 0008 scope: food only → food and sleep", "New plan item: Languages"), a few lines each, written by the lead; once applied, the real document diff is attached. Dropped: prose only | Recommended and chosen (2026-12-30) |
| 6 | **Reject takes an optional reason,** which goes to the lead in the thread so it can answer or propose something else. Dropped: rejecting without a reason | Recommended and chosen (2026-12-30) |
| 7 | **A planning message is first in line for the lead's next turn;** turns aren't interrupted (a half-done doc edit would be risky); the thread shows "The lead is working on …; it answers next." Dropped: interrupting the lead's turn | Recommended and chosen (2026-12-30) |
| 8 | **The plan history has applied proposals and reorders, plus other commits that change the plan** (e.g. made while discussing a feature): when, why (the proposal or the commit message), the commit(s) and the documents' diff. Dropped: only what was applied in Planning | Recommended and chosen (2026-12-30) |

## Open questions
- Which commits count as "changing the plan" (the plan document's path from the overview).
- How a refresh is triggered after a pull (which features changed).
- Protocol messages and versioning.

## Database
To be decided (new tables for the overview, threads, messages, proposals, history).

## Commits
| Commit | Date | Release | What |
|---|---|---|---|
