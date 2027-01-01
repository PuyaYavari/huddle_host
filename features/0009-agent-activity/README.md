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
| 7 | **Notify events**: `built` when the builder reports done (to everyone on the project; the lead then asks one person to try it), `stopped` to owners when the agents pause at the usage limit, the builder's builds fail three times in a row, or the builder stops before its feature is confirmed | Product decision 4 |
| 8 | **The hub's `state` carries `activity`** (`building`, `lead` or none) for the project cards | Product decision 9 |

## Database
A new migration: `agent_runs` (id, agent, feature, started_at, ended_at, input_tokens, output_tokens, cost_usd), `agent_steps` (id, run_id, at, agent, text), `progress_notes` (id, feature, at, text). Existing data is untouched; an older host ignores the tables.

## Open questions
None left.

## Commits
| Commit | Date | Release | What |
|---|---|---|---|
