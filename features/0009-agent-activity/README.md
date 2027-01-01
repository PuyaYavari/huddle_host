# Agent activity

**Status:** In progress (agreed 2027-01-01, broken down from product 0007 on 2027-01-01) · **Project:** host (`host/`)
**Related:** hub 0003 Activity on cards, client 0008 Activity view
**Product feature:** [0007 Agent activity](../../../features/0007-agent-activity/README.md)

## Goal
The host knows what its lead and builder are doing and tells the apps: a status per agent, a plain-words log of steps, the builder's progress notes, and the token use of each run.

## Decisions (carried over from product 0007)
| # | Decision | Why |
|---|---|---|
| 1 | **A status per agent** (lead, builder): idle, working (with the feature and when the run started), waiting (for the lead, for someone to try the build, for an approval), paused (the usage limit, with when it resumes); plus the last step and its time, so the apps can show "thinking (3 min since the last step)" | Product decisions 2, 8 |
| 2 | **Steps in plain words, made from each tool call by the host** (`activity.ts` `describeStep`): "read Mind.java", "edited Needs.java (+40 −3)", "searched the code", "ran a command: gradlew test", "committed: <message>", "asked the lead", "queued a build". Commands are cut to 80 characters and anything that looks like a secret (long tokens, `key=`/`token=`/`password=` values) is replaced by "…"; file contents and command output never appear | Product decision 5 |
| 3 | **Progress notes**: the builder's `report_progress` text is also kept on the feature, for good (`progress_notes`) | Product decisions 2, 6 |
| 4 | **Runs and usage**: each lead turn and builder run is an `agent_runs` row with its share of tokens and cost (owners only) | Product decision 2 |
| 5 | **Retention: steps and runs older than 7 days are deleted** at start and daily; notes stay | Product decision 6 |
| 6 | **Protocol 2.2**: `status.activity` (the agents, pushed at most about once a second); `activity.get` → `activity` (notes for the feature, and for owners the recent steps and runs); the app asks again while its panel is open, when the status changes | Product decision 10 |
| 7 | **Notify events**: `built` when the builder reports done (to everyone on the project; the lead then asks one person to try it), `stopped` to owners when the agents pause at the usage limit or the builder ends its run without reporting done. Failing builds alone don't notify (changed 2027-01-01: the first real build failed five times in a row while the builder iterated normally, so "three in a row" would have notified for nothing; failed jobs and their reasons show in the Build tab) | Product decision 4 |
| 8 | **The hub's `state` carries `activity`** (`building`, `lead` or none) for the project cards | Product decision 9 |

## Database
A new migration: `agent_runs` (id, agent, feature, started_at, ended_at, input_tokens, output_tokens, cost_usd), `agent_steps` (id, run_id, at, agent, text), `progress_notes` (id, feature, at, text). Existing data is untouched; an older host ignores the tables.

## What was built
- **Protocol 2.2** (`protocol/src/index.ts`, `hub.ts`): `AgentStatus` and `Status.agents`; `agents.get` → `agents` (status, notes; steps and runs for owners); the hub's state gets `activity` ("building" / "lead"), notify kinds `built` and `stopped`, project cards `activity`, and the `hub.notice` push.
- **`server/src/activity.ts`** (`AgentActivity`, a host extension for `agents.get`): `runStarted` / `runEnded` (usage per run), `step` (tool call → plain words through `describeStep`, e.g. "read Mind.java", "edited Needs.java (+40 −3)", "ran gradlew test"; Huddle's own bookkeeping tools are left out), `waiting`, `paused`, `note`. `scrub` shortens text to 80 characters and hides anything that looks like a token, key, password or bearer value. Runs left unfinished by a restart are closed at start; steps and ended runs older than 7 days are pruned daily; notes stay.
- **Store migration**: tables `agent_runs`, `agent_steps` (deleted with their run), `progress_notes`.
- **`agent.ts`**: `Turn.onStep` is called for each tool call the SDK reports (the builder's subagents too).
- **`coordinator.ts`**: each lead and builder run is recorded with its share of the usage; `ask_lead`, `request_approval` and `report_done` set "waiting for …"; `report_progress` keeps a note; `report_done` notifies "built" (to everyone on the project: the lead then asks one person to try it); a builder ending its run without being done, or a usage-limit pause, notifies "stopped" to owners (failing builds alone don't, decision 7).
- **`host.ts`** sends `agents` in the status (at most once a second while they change); **`cli.ts`** wires it up and passes `activity` to the hub with the state.
- `jobs.list` also sends the last 60 lines of each finished job's output (`tail`, `lastLines` in `jobs.ts`) for the owner's Build tab (client 0008 decision 7).
- Tests: `test/activity.test.ts` (plain words and scrubbing, status, details for developers and owners, 7-day retention, a scripted builder through the coordinator).

## Open questions
None left.

## Commits
| Commit | Date | Release | What |
|---|---|---|---|
| [48653cf](https://github.com/PuyaYavari/huddle_host/commit/48653cf2f37ffd6bde20796765b062037edf6259) | 2027-01-01 | | Agent activity: status, plain-words step log, progress notes, usage per run, 7-day retention, built/stopped; protocol 2.2 |
| [2ff79c6](https://github.com/PuyaYavari/huddle_host/commit/2ff79c6a7bb9be6b60ee2f71075759d0bf1d60e5) | 2027-01-01 | | Job list carries the end of each finished job's output |
| [3f124c8](https://github.com/PuyaYavari/huddle_host/commit/3f124c8b6a9cbf3c4968ec85176b041686edf0f5) | 2027-01-01 | | No 'stopped' notification for failing builds alone |
