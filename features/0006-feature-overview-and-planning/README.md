# Feature overview and planning (host)

**Status:** Done (2027-01-01, confirmed by the owner; agreed 2026-12-30) · discussed together with client 0005 Progress and planning; the shared decisions are kept here · **Project:** host (`host/`)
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
| 9 | **Plan commits are those touching the plan files the lead names:** `set_plan_order` also gives the plan's documents (for the first project `features/README.md` and the project indexes); the host lists every commit touching them, by anyone, with its message and the diff of those files. Dropped: only commits made through Planning (misses changes made while discussing a feature); any feature doc (the history fills with every edit) | Recommended and chosen (2026-12-30) |
| 10 | **After a pull the host finds what changed and the lead refreshes only that:** the host diffs the old and new HEAD (root and submodules), maps changed files to features by their docs, and gives the lead one low-priority event ("refresh mod 0006, product 0002"); plan files changed → the plan order too; doc folders the overview doesn't know → "new feature docs: …". Dropped: refreshing everything after any pull (more of the subscription) | Recommended and chosen (2026-12-30) |
| 11 | **Protocol 1.8, a minor version:** request/reply pairs `overview.get`, `planning.threads`, `planning.thread`, `planning.send`, `proposal.apply`, `proposal.reject`, `plan.reorder`, `plan.history`, `overview.refresh`; pushes `overview.changed` (the changed keys), `planning.message`, `proposal.changed`. Apps before 1.8 keep working without the new sections; the app adding them (client 0005) is published with the host. Owner-only: planning threads, proposals, reorder, refresh. Dropped: a major version (would force updates though nothing existing changes) | Recommended and chosen (2026-12-30) |
| 12 | **Stored in the host's SQLite store** (one new migration), so the overview survives restarts and a fresh lead doesn't rebuild it. Dropped: a JSON file the lead writes (no checks; threads and proposals need the store anyway) | Recommended and chosen (2026-12-30) |
| 13 | **An empty overview is built at start:** when the host starts (or the overview is empty), it gives the lead a low-priority event to read the docs and call `set_feature` for each feature and `set_plan_order`; the app shows "being built" meanwhile (client 0005 decision 6). Dropped: building only on the owner's Refresh | Recommended and chosen (2026-12-30) |
| 14 | **Topics can be started by the owner or added by the lead:** the owner starts one with a subject or on a feature; the lead has a tool `open_topic(subject, feature?, why, first message)` to add one when a planning matter comes up, in a planning talk or from what developers raise while working (answers, messages, recommendations, e.g. "the developer's answer suggests 0008 needs 0006 first"). The owner is told by the badge (client 0005 decision 5). "Thread" in this document means a topic | The owner (2026-12-30): "it can be by the owner directly, or can be added by the lead based on discussions with the lead or even based on discussions by the developers during development" |

## Open questions
None.

## Database
One new migration (decision 12):
- **features:** key (e.g. `product/0003`, `host/0006`, `plan/languages` for plan items without a folder), level (product / project / plan item), parent key, group, name, status, description, milestones (JSON `[{text, done}]`), docs (JSON paths), updated_at.
- **plan:** the order (JSON keys) and the plan files (JSON paths), one row.
- **planning_threads:** id, subject, feature key (for a feature's thread), created, last message.
- **planning_messages:** id, thread, from (owner / lead), text, at.
- **proposals:** id, thread, title, why, changes (JSON `[{what, before, after}]`), state (open / applying / applied / rejected / superseded), reject reason, commit(s), diff, created, decided.
- **plan_history:** id, commit, at, why (proposal title or commit message), files, diff, proposal id (if any).
Question counts aren't stored: the host computes them from the questions' topics and the features' docs.

## Built (2026-12-30)
- **Protocol 1.8** (minor; 0.2.x apps keep working without the new sections). Requests: `overview.get` (everyone), and owner only `overview.refresh`, `planning.topics`, `planning.topic`, `planning.open` (subject or feature), `planning.send`, `proposal.apply`, `proposal.reject` (optional reason), `plan.reorder`, `plan.history`, `questions.byFeature`. Pushes: `overview.changed` (the changed keys, whether the order changed; debounced), `planning.message`, `proposal.changed`, `planning.lead` (working or not).
- **`server/src/planning.ts`**, a host extension (`host.use`): the overview (`setFeature`, `removeFeature`, `setPlanOrder`), question counts from each feature's docs (a product feature adds its project features'), topics (the two default ones, "Feature order" and "Future of the project", one per feature on demand, and those the lead opens with a reason), proposals (`propose` → Apply / Reject → `applied` with the commits and their diff, or `superseded`), owner reorders (checked, stored, written in the order topic and sent to the lead), the plan history, questions by feature for the Owner's boxes.
- **Lead events have priorities:** the owner's planning messages, applies, rejects with a reason and reorders are `high` (first in line for the lead's next turn); refreshes after pulls and the first build of an empty overview are `low` (only when nothing else waits). Each planning event carries the topic's recent messages and open proposals, so a fresh lead can pick any topic up.
- **Lead tools** (coordinator): `set_feature`, `remove_feature`, `set_plan_order`, `read_overview`, `reply_topic`, `open_topic`, `propose`, `proposal_applied`, `proposal_superseded`; the lead's instructions explain the overview and planning.
- **Pulls:** the coordinator compares heads before and after each pull (also a check of the upstream every 10 minutes), hands the changed files to `afterPull` (the features whose docs changed, the plan files, new feature folders → one low event), and records commits touching the plan files in the plan history (with the diff of those files, capped at 200 KB; first sight is the baseline, nothing older is listed).
- **Store:** a new migration (see Database).
- **Tests:** `server/test/planning.test.ts` (13: overview and counts, plan order, topics, proposals apply/reject/supersede, reorders, history, pulls, the empty-overview event, owner-only checks), new message samples in `protocol/test/protocol.test.ts`. 176 host and 94 protocol tests pass.

## Commits
| Commit | Date | Release | What |
|---|---|---|---|
| [8a3641e](https://github.com/PuyaYavari/huddle_host/commit/8a3641ea86aef8cf8636ebfe5a6ac315007536c9) | 2026-12-30 | | Overview, planning topics, proposals, plan history, lead event priorities (protocol 1.8) |
