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

## Open questions
- The overview's data shape (features, levels, milestones, plan order) and how the lead writes it (tools).
- How a feature is matched to its questions (topics are document paths).
- Threads, messages and proposals in the store; the proposal's before/after; what Apply does when the docs changed meanwhile.
- How the plan history and diffs are made (commits and `git diff`).
- How the lead is woken for planning messages and refreshes, and how its context is kept in check.
- Protocol messages and versioning.

## Database
To be decided (new tables for the overview, threads, messages, proposals, history).

## Commits
| Commit | Date | Release | What |
|---|---|---|---|
