# Lead and workers (host)

**Status:** Done (2026-12-29; agreed 2026-12-30, started 2026-12-29) · **Project:** host (`host/`)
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
| `ask` | add questions to the store: topic, text, options (recommended first), multi-select, group, links (host 0002 decision 3), and `for` a developer's name when only they can answer (host 0002 decision 16, added 2026-12-30) |
| `rewrite_question` / `release_question` / `drop_question` | change, release (a held one whose links are answered) or drop a question (host 0002 decision 8) |
| `reply_clarification` / `reply_message` | answer a "question about this" or a message to the lead (host 0002 decisions 10, 14) |
| `mark_collision` | name two contradicting answers (host 0002 decision 7) |
| `read_answers` / `read_topic_state` / `read_queue` | answers, a topic's claimers, members and questions, the open questions |
| `start_builder` | start the builder for an agreed project feature (queued if one runs) |
| `answer_builder` | reply to the builder's question, saying how it was handled |
| `build_feedback` | after a developer tried the builder's feature: confirmed, or what to fix |
| `review_recommendation` | give the lead's view on a recommended change (decisions it touches); **built with host 0004** (decision 13) |
| `request_approval` | ask the owner for an outward step not handed over (decision 4) |
| `commit_docs` | commit (and push, per the codebase's rules) doc changes |

**Builder tools**
| Tool | What it does |
|---|---|
| `ask_lead` | send a question to the lead and wait (decision 5) |
| `queue_build` | put a build or test run in the host's queue and wait for the result; **built with host 0004** (decision 13) |
| `client_command` | ask the lead to have a client try something; **built with host 0004** (decision 13) |
| `decide_recommendation` | accept or reject a recommended change, with the reason (decision 6); **built with host 0004** (decision 13) |
| `report_progress` / `report_done` | tell the lead what was built, for the docs (decision 3); `report_done` waits for a developer's feedback |
| `request_approval` | as the lead's |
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
| 12 | **Testing:** tool and message-flow tests with a scripted fake agent (no Claude usage); a dry run of a real lead and builder on a small sample repo (a toy feature with two clients, build, a recommended change); a real try on the first project by the owner and the developer | Recommended and chosen by the user (2026-12-30) |
| 13 | **The tools that depend on host 0004 are built with it:** `queue_build`, `client_command`, `review_recommendation` and `decide_recommendation` need 0004's build queue, client commands and change transfer. Until then the builder runs builds and tests itself (Bash in the host's clone) and the lead asks a developer, with an `ask` question, to try a feature | The implementation reached them before 0004 existed; the user chose to move them (2026-12-29) |
| 14 | **The lead doesn't wait for approvals:** its `request_approval` returns at once with the approval id, and the owner's decision comes later as an event (an approval lost in a restart is an event too). The builder still waits, since it can't go on without the decision. Dropped: the lead waiting too (it would handle nothing else meanwhile) | Found in the first project's copy test; recommended and chosen by the user (2026-12-29) |
| 15 | **Done without the real try with the owner and the developer:** the test on a copy of the first project stands in for it; the real try happens naturally when Huddle is used. Changes decision 12 | The user's choice (2026-12-29) |
| 4 | **Permissions:** the host's Claude edits and builds freely in the host's clone; pushes, releases and other outward steps follow what the codebase's CLAUDE.md hands over (e.g. The first project hands over claims and feature branches); anything else becomes an approval request in the owner's client. Dropped: asking the owner before every push | Recommended and chosen by the user (2026-12-30) |

## Database
Adds to the host's store (host 0002):
- **sessions:** role (lead / builder), feature (builder), Agent SDK session id, started, ended, reason ended, tokens and cost (product decision 27).
- **builder_queue:** agreed project features waiting for a builder, in order.
- **builder_questions:** question from the builder, the lead's handling (answered from docs / clarified / routed to a client as question id / written into docs as open), the answer, times.
- **approvals:** who asked (lead / builder), what, why, state (waiting / approved / declined), the owner's note, times (decision 4).
- **recommendations** (table made now, used from host 0004): sender, base commit, diff, note, state (received / reviewing / accepted / rejected), reason, the resulting commit.

## Open questions
None.

## Testing
See decision 12.

## Implementation notes
Built 2026-12-29 (TypeScript, `@anthropic-ai/claude-agent-sdk`):
- **`agent.ts`:** `AgentRunner` (one turn: prompt, resume id, tools, instructions, guard) and `SdkAgentRunner`. The Huddle tools are an in-process MCP server named `huddle` (`mcp__huddle__*`). The Claude Code system prompt is used, plus the role's instructions, and the codebase's CLAUDE.md is loaded (`settingSources: ['project']`). Permissions are bypassed, with a PreToolUse hook that enforces ownership. AskUserQuestion and plan mode are disabled: questions go through `ask`. With `billing: subscription` it removes `ANTHROPIC_API_KEY` from the session's environment so the claude.ai login is used. It reads the SDK's `rate_limit_event` / result for usage limits, tokens and cost.
- **`coordinator.ts`:** the lead loop (desk events and builder events debounced into one turn; `git pull --ff-only` first when the clone tracks a remote; resumed session; a fresh lead with a hand-over past `leadContextLimit`, default 200k tokens). The builder queue runs one builder at a time; `ask_lead`, `report_done` and `request_approval` are tool calls that wait on promises. At a usage limit it pauses the host (`host.setState('paused')`), keeps the events and resumes at the reset time (or after 15 min). After a restart: waiting approvals are declined ("the host restarted"), lost builder questions are marked, and a builder that was building is resumed and told so.
- **`ownership.ts`:** the lead edits Markdown only, the builder everything else, both inside the codebase. Bash git writes (commit, push, reset --hard, rebase, merge…) are refused with a pointer to the commit tools.
- **`git.ts`:** `commit_docs` / `commit_code` commit only the role's own files (submodule pointers count for both) in the repo they name. A push needs the CLAUDE.md rule that hands it over quoted in `handedOverBy`, or an approved `approvalId`.
- **Approvals:** protocol 1.3 `approval` / `approval.decision`. The host sends waiting ones to the owner on connect. The client shows an approval screen (approve, decline, approve with a note).
- **CLI:** `huddle-host start --lead` runs the coordinator. The host-only config is `<data>/host.json`: `billing` (`subscription` default, or `apiKey`), `model`, `leadContextLimit`. `--lead-console` stays for trying things by hand.
- Store migration 4: sessions, builder_queue, builder_questions, recommendations, approvals.
- Tests: `coordinator.test.ts` (14, scripted fake agent: event batching, resume and usage, desk events, usage-limit pause, fresh lead, builder ask/done/confirm, one builder at a time, stopped builder, approvals, push refusal, restart, ownership, commits in a temp repo); approval round-trips in the protocol tests; the approval screen in the client UI tests.
- **The lead is woken when the host starts** ("The host started…" event from the CLI), so it picks up what's due on a fresh codebase and after a restart (found in the dry run).
- **Dry run (2026-12-29),** on a sample codebase (a Node "greet" tool, one feature under discussion), subscription billing, model claude-opus-5-6. The owner watched with a client as owner; a scripted "the developer" answered with the recommended options. The lead:
  - read CLAUDE.md and the feature, and asked 3 questions in one batch;
  - wrote the answers into the doc, set it Agreed and committed (docs only);
  - started the builder, which built `greet.js` and its tests and committed (code only), then called `report_done`;
  - asked the developer to try it, and also asked about a case nobody had decided (several words); the new decision went back to the builder through `build_feedback`;
  - after the second try was confirmed, the builder ended and the lead set the feature Done.

  That was 7 commits in about 2.5 minutes, roughly $1 at API prices (lead $0.70, builder $0.30). The SDK reports a resumed session's usage cumulatively, so the log shows session totals.
- **Test on a throwaway copy of the first project (2026-12-29),** run by Claude alone while the owner was away. It used a clone with no remotes and `gh` off the host's PATH, so nothing could reach GitHub. An owner bot answered every question with the recommended option and declined any approval. The fake answers were thrown away with the copy. About 14 minutes; lead about $2.1 at API prices, builder stopped early.
  - **Discussion:** the lead picked mod 0008 Offline villager life, the next feature in the plan. It asked 17 questions in batches of 4, linking follow-ups to earlier answers (e.g. crop growth after "eat from known crops"). It wrote each batch into the doc, committing in `mod` first and then the root's submodule pointer. Then it summarised its own proposed details and asked for agreement before moving on.
  - **Implausible answers:** on mod 0006 the bot answered "it all works" a minute after "not tried yet", and the lead asked whether it had really been tried.
  - **Claim and branch:** on agreement, the status became `In progress (Alice)` on master and the builder worked on `feature/0008-offline-villager-life`. It built stage 1 (16 files, 832 lines: villager records, daily world tick, setting, command, unit and game tests), ran Gradle itself and committed code only. It reported progress, and the lead wrote the stage log. The test was stopped there.
  - **Found and fixed:** the log didn't show what a session was doing (the builder worked for about 9 minutes with no log lines). Each tool call is now logged in one line.
  - **Found, then decided:** routing prefers topics a developer works on (host 0002 decision 6), so a question from another topic (mod 0006's state) waited about 3 minutes behind a stream of mod 0008 questions. A busier discussion could hold it much longer. Not seen, but possible: the lead's `request_approval` holds the lead's turn until the owner decides, so other events wait meanwhile. The user chose an age limit for routing (host 0002 decision 15) and a lead that doesn't wait for approvals (decision 14); both built the same day.

## Commits
| Commit | Date | Release | Change |
|---|---|---|---|
| [8573b49](https://github.com/PuyaYavari/huddle_host/commit/8573b4999f24dc09d8625d65c0a45e5e46b7f408) | 2026-12-29 | – | Built: coordinator, Agent SDK runner, ownership guard, commit tools, approvals, protocol 1.3, `--lead`, tests |
| [a282f60](https://github.com/PuyaYavari/huddle_host/commit/a282f609f59e91f9282410d7243605732525ece1) | 2026-12-29 | – | Host-start event, usage log wording, dry run recorded |
| client [3f19623](https://github.com/PuyaYavari/huddle_client/commit/3f196236a1af52e1872b5813d7005074b84eac27) | 2026-12-29 | – | Approval screen for the owner |
| client [65be0f7](https://github.com/PuyaYavari/huddle_client/commit/65be0f7053b5e85079386fb276a4172f2932bd5f) | 2026-12-29 | – | CLAUDE.md: approval screen |
| [c412789](https://github.com/PuyaYavari/huddle_host/commit/c4127894afbae41e5bfa830bb359b393c81ca4dd) | 2026-12-29 | – | Tool calls logged; the first project copy test recorded |
| [2b6b71d](https://github.com/PuyaYavari/huddle_host/commit/2b6b71dfa93b25cceb88e51f168ae31511c3b0c2) | 2026-12-29 | – | Done: routing age limit (host 0002 decision 15), lead approvals as events (decision 14) |
