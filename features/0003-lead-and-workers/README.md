# Lead and workers (host)

**Status:** In progress (agreed 2026-12-30; started 2026-12-29) · **Project:** host (`host/`)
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
*Tools drafted 2026-12-30, for review.* Besides these, both sessions get the Agent SDK's file and shell tools, limited to their own part (decision 3).

**Lead tools**
| Tool | What it does |
|---|---|
| `ask` | add questions to the store: topic, text, options (recommended first), multi-select, group, links (host 0002 decision 3) |
| `rewrite_question` / `drop_question` | change or drop a held or open question (host 0002 decision 8) |
| `reply_clarification` / `reply_message` | answer a "question about this" or a message to the lead (host 0002 decisions 10, 14) |
| `mark_collision` | name two contradicting answers (host 0002 decision 7) |
| `read_answers` / `read_topic_state` | answers, open questions, who works on a topic |
| `start_builder` | start the builder for an agreed project feature (queued if one runs) |
| `answer_builder` | reply to the builder's question |
| `review_recommendation` | give the lead's view on a recommended change (decisions it touches) |
| `request_approval` | ask the owner for an outward step not handed over (decision 4) |
| `commit_docs` | commit (and push, per the codebase's rules) doc changes |

**Builder tools**
| Tool | What it does |
|---|---|
| `ask_lead` | send a question to the lead and wait (decision 5) |
| `queue_build` | put a build or test run in the host's queue and wait for the result (host 0004) |
| `client_command` | ask the lead to have a client try something (host 0004, client 0003) |
| `decide_recommendation` | accept or reject a recommended change, with the reason (decision 6) |
| `report_progress` / `report_done` | tell the lead what was built, for the docs (decision 3) |
| `commit_code` | commit (and push, per the codebase's rules) code changes |

## Decisions
| # | Decision | Why |
|---|---|---|
| 1 | **One lead session, resumed and woken by events** (answers, messages to the lead, command results, finished builds; events arriving together share a turn). When its context gets large the host starts a fresh lead that reads the store and the docs to pick up; nothing important lives only in its memory. Dropped: a fresh session per event (slower, costlier); one session forever, compacted | Recommended and chosen by the user (2026-12-30) |
| 2 | **Two Claude sessions, both on the host: the lead and one builder at a time.** The lead runs every discussion (asks, gathers answers, checks collisions, writes docs). When a project feature is agreed, the lead starts a **builder** for it, which writes its code; the next feature waits. Clients never run Claude. Dropped: discussion workers; a builder per feature in parallel; only the lead doing everything | The user's choice (2026-12-30) |
| 3 | **Ownership, to avoid conflicts: the lead owns the docs, the builder owns the code** (and everything else in the project that isn't docs). Neither edits the other's part. The builder reports what it built and the lead writes it into the docs. (Replaces "at most 2 workers per feature".) | The user's choice (2026-12-30) |
| 5 | **The builder asks through the lead and waits.** The lead answers from the docs if it can; if the question is unclear it first clarifies with the builder; otherwise it routes it to a client (choosing who, as in host 0002) and passes the answer back. If no client is online it writes the question into the docs as open, and the builder waits. The two can discuss before anyone is asked | The user's design (2026-12-30) |
| 6 | **Recommended code changes:** a client sends the diff of its local changes against the commit it has, with a note (text files only, with a size limit; binary files by a note, case by case). The **builder**, as owner of the code, reviews it together with the lead (decisions it touches); questions to the sender go through the lead. If accepted, the builder applies it on the host in its own words, recording who suggested it; the sender is told the outcome, then fetches. Dropped: the owner approving and applying the diff as it is | The user's choice (2026-12-30) |
| 7 | **The lead writes all docs;** they're committed and pushed following the codebase's rules (product decision 12, host 0003 decision 4). Dropped: each topic's worker writing its own doc | The user's choice (2026-12-30) |
| 8 | **The drafted tools are the starting point** (API); names and fields can change while building | Chosen by the user (2026-12-30) |
| 9 | **The builder ends when its feature is built, tested and confirmed:** it builds, tests through the queue, has the lead ask a developer to try it (a client command), fixes what comes back, and ends when the developer confirms; then the next queued builder starts. Dropped: ending when its own tests pass | Recommended and chosen by the user (2026-12-30) |
| 10 | **A builder question that would change an agreed doc:** the builder waits; the lead routes it to whoever gave the affected answers (or the claimer), updates the doc with the new decision, then answers the builder. Dropped: the builder deciding and the lead recording it afterwards | Recommended and chosen by the user (2026-12-30) |
| 11 | **A fresh lead at a context size threshold** (configurable), only between turns, never mid-task; the new lead gets a short hand-over from the old one plus the store and docs. Dropped: daily at a quiet time | Recommended and chosen by the user (2026-12-30) |
| 12 | **Testing:** tool and message-flow tests with a scripted fake agent (no Claude usage); a dry run of a real lead and builder on a small sample repo (a toy feature with two clients, build, a recommended change); a real try on PuyaCraft by Puya and Adrian | Recommended and chosen by the user (2026-12-30) |
| 4 | **Permissions:** the host's Claude edits and builds freely in the host's clone; pushes, releases and other outward steps follow what the codebase's CLAUDE.md hands over (e.g. PuyaCraft hands over claims and feature branches); anything else becomes an approval request in the owner's client. Dropped: asking the owner before every push | Recommended and chosen by the user (2026-12-30) |

## Database
Adds to the host's store (host 0002):
- **sessions:** role (lead / builder), feature (builder), Agent SDK session id, started, ended, reason ended, tokens and cost (product decision 27).
- **builder_queue:** agreed project features waiting for a builder, in order.
- **builder_questions:** question from the builder, the lead's handling (answered from docs / clarified / routed to a client as question id / written into docs as open), the answer, times.
- **recommendations:** sender, base commit, diff, note, state (received / reviewing / accepted / rejected), reason, the resulting commit.

## Open questions
None.

## Testing
See decision 12.

## Implementation notes
Not built yet.

## Commits
| Commit | Date | Release | Change |
|---|---|---|---|
