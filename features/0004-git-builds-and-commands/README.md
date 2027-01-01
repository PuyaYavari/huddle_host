# Git, builds and commands (host)

**Status:** Done (2026-12-29; agreed 2026-12-30; started 2026-12-29) · discussed together with client 0003 Command runner; the shared decisions are kept here · **Project:** host (`host/`)
**Related:** client 0003 Command runner
**Product feature:** [0001 Core design](../../../features/0001-core-design/README.md)

## Goal
The host’s clone served read-only to clients, the build queue, and sending commands to clients.

## Requirements and design
Carried over from product feature 0001 (decision numbers refer to it):
- All code and docs are written and built in the host's clone; only the host pushes (decision 18).
- Serve the clone read-only over Tailscale so clients can fetch the exact commit to test (decisions 19, 20).
- Build queue: builds and tests run one at a time (decision 18). One builder session at a time (host 0003 decision 2).
- Receiving recommended code changes from clients and handing them to the builder (host 0003 decision 6).
- Commands to clients: ask which commit they have, have them fetch the right one, send the run command (e.g. `gradlew runClient`), receive exit code, trimmed output, logs, screenshots (decisions 5, 19). Log every command (decision 27).

## API
Uses the command messages of host 0001 (`state.query`/`state.reply`, `command`, `command.decision`, `command.output`, `command.result`, `command.cancel`), plus:
- `command.report` (client): text the developer types in the Report box while a command runs (decision 5).
- `recommendation` (client) → `recommendation.outcome` (host): diff against the base commit + note → accepted (with the commit) or rejected (with the reason) (host 0003 decision 6).
- Git smart HTTP, fetch only, on the same port: `/git/<codebase>` (decision 1).

`huddle.json` (draft):
```json
{
  "commands": {
    "run-game": { "run": "gradlew runClient", "files": ["run/logs/latest.log", "run/crash-reports/", "run/screenshots/"] },
    "test":     { "run": "gradlew build" }
  },
  "handOnMinutes": 60,
  "buildersPerFeature": 1
}
```

## Decisions
*Also built here (host 0003 decision 13):* the builder tools `queue_build` and `client_command`, and the recommended-change tools `review_recommendation` (lead) and `decide_recommendation` (builder), which use the `recommendations` table host 0003 made.

| # | Decision | Why |
|---|---|---|
| 1 | **Read-only git over HTTP on the host's own server:** the same server and port as the WebSocket serves git's smart HTTP protocol, fetch only, checking the client's token. Dropped: `git daemon` (separate port, no login of its own) | Recommended and chosen by the user (2026-12-30) |
| 2 | **The client manages its own clone per codebase,** cloned from the host into a configurable folder; commands run there; the developer may edit it to try things; the developer's other clones are never touched. Dropped: using the developer's existing clone | Recommended and chosen by the user (2026-12-30) |
| 3 | **Kinds of command are named commands defined by the codebase** in a Huddle config (e.g. `run-game: gradlew runClient`); the developer can always-allow a name. Anything else is a one-off command that always asks. Dropped: patterns of command text | Recommended and chosen by the user (2026-12-30) |
| 4 | **Fetching over local changes puts them aside automatically** (git stash, restorable) and tells the developer. Dropped: asking each time (recommend / keep aside / discard) | The user's choice (2026-12-30) |
| 5 | **A long-running command is done when it exits;** output streams to the host meanwhile, and the client shows a **Report** box so the developer can tell the lead what they see while testing; the lead can cancel it. Dropped: a time limit | Recommended and chosen by the user (2026-12-30) |
| 6 | **Results:** exit code, the last 200 lines of output (the full output stays on the client unless asked for), and the files the named command declares (e.g. `latest.log`, crash reports, a screenshots folder), each up to a size limit (e.g. 10 MB); the developer sees what's sent. Dropped: sending everything | Recommended and chosen by the user (2026-12-30) |
| 7 | **The build queue:** the builder and the lead queue jobs (build, test, a named command run on the host); one at a time, first in first out; the owner sees the queue in the client and can cancel a job. Dropped: developers queueing jobs | Recommended and chosen by the user (2026-12-30) |
| 8 | **Config in two places:** `huddle.json` in the codebase holds shared settings (named commands with the files they declare, hand-on timer, builder limits), versioned with the code; changes go through the builder with the owner's approval. A host config outside the codebase holds host-only settings (data folder, billing, port). **A client asks again when an always-allowed command's text has changed** since it was allowed. Dropped: everything on the host | Recommended and chosen by the user (2026-12-30); commands change with the code, history and reuse |
| 9 | **The developer picks the folder of their copy** when joining (`huddle join <host> <code> --dir <folder>`), or changes it later (`huddle dir <folder>`); without one it stays in the client's config folder. The folder must be missing, empty, or already a clone from this host (a folder moved by hand); a folder with other files, or another clone (e.g. from GitHub), is refused, and the client never deletes a folder with files in it. This copy is the developer's working copy of the project (reading docs, running, trying changes); their own GitHub clone isn't used for work. Dropped: keeping the hidden folder only; putting the Huddle client inside the codebase (it's a tool for any codebase); using the developer's existing clone (stashing and checkouts would land in their own work) | Added 2026-12-29 after the developer's try, at the owner's question: the developer needs the project's files and docs to run and check things, and the copy was hidden in `%APPDATA%\Huddle\client\clones\<host>`. The safety check because the client used to delete a non-git folder before cloning, which was only safe for its own folder |
| 10 | **The app on the host's own computer uses the codebase itself:** when a developer connects from the host's machine (a loopback address, or one the host listens on), the welcome carries `local: { codebase }`; the app then skips the folder step, never fetches, stashes or checks out there, and commands run in the codebase as it is (client 0004 decision 18). `localDevelopers: false` turns it off (tests that act as other computers on one machine). Dropped: asking the owner on that machine | The owner (2026-12-30): on the host's PC the app asked for an empty folder and would have made a second copy beside the real codebase |
| 11 | **A command for the host's own computer waits for the build queue:** the host holds the build queue for it (`BuildQueue.hold`), so a Gradle run of the builder and one of the developer never share the folder; builds wait for the command in turn. The command is sent once the queue is free; the lead's tool returns at once and the outcome comes as usual; cancelling it while it waits ends it as cancelled. Dropped: running at once with a warning (Gradle's lock would fail it) | Recommended and chosen by the owner (2026-12-30). One difference from what was discussed: the app doesn't show "waiting for the builder's build"; the command simply arrives when the queue is free |

## Database
Adds to the host's store:
- **commands:** client/developer, name or one-off text, base commit, sent, decision (approved once / always / declined + reason), started, ended, exit code, trimmed output, files received, reports (decision 5).
- **build_jobs:** queued by (lead / builder), what, queued, started, ended, result, cancelled by.
Received files go to the data folder, not the store. The client keeps its allow-list (name + the command text allowed) in its config folder.

Protocol 1.7 (decision 10): `welcome.local` (optional), so 1.6 apps still connect and just don't see it.

## Open questions
None.

## Testing
- Git: a client clones and fetches over HTTP with a token; a bad or revoked token is refused; push is refused.
- Commands with a scripted client: approve once / always / decline; an always-allowed name whose text changed asks again; output streaming, the Report box, cancel, exit; result limits (last 200 lines, file size).
- Fetching over local changes stashes them and tells the developer.
- Build queue: one at a time, in order, owner cancel.
- Recommended change: diff round trip, accepted and rejected outcomes.
- Manual: the developer runs `run-game` on the first project from their machine through Huddle.

## Implementation notes
Built 2026-12-29, with client 0003. Protocol 1.4.
- **Git (`gitserve.ts`):** git's smart HTTP on the host's port, fetch only (`git upload-pack --stateless-rpc`; receive-pack gets 403). Login is the client's token, as `Authorization: Bearer` or as the Basic password; a revoked or replaced token gets 401. The URL `/git/root` serves the codebase and `/git/root/<path>` a repository inside it, such as a submodule. `uploadpack.allowAnySHA1InWant` is on, so an exact commit can be fetched even when it isn't a branch tip.
- **Commands (`commands.ts`, `CommandCenter`):** `send` resolves a named command from `huddle.json` (`commands.<name>.run`, `cwd`, `files`), or takes the text as a one-off. It adds the host's HEAD commit (or a given one) and sends `command` to a connected developer. The host keeps the decision, output (appended to `<data>/commands/<id>/output.log`), reports, files (`<data>/commands/<id>/files/`) and the result. Commands that were under way when the host stopped are marked lost, but a late result is still taken.
- **Build queue (`jobs.ts`, `BuildQueue`):** jobs run one at a time in the host's clone with the shell; the log goes to `<data>/jobs/<id>.log` and the last 200 lines are kept. Cancelling kills the process tree (`taskkill /T` on Windows). Jobs that were waiting or running when the host stopped are cancelled. The owner gets `jobs.list` / `job.cancel`.
- **Recommended changes (`recommendations.ts`):** `recommendation` is stored and its diff saved to `<data>/recommendations/<id>.diff`; binary parts are refused. The outcome is sent to the sender now, or when they next connect.
- **Tools (host 0003 decision 13):**
  - Lead: `client_command` (returns at once; the result and the developer's reports come as events), `cancel_command`, `queue_build` (result as an event), `review_recommendation` (queues a builder run that reviews the change).
  - Builder: `client_command` (asks the lead, who picks the developer; waits for the result), `queue_build` (waits), `decide_recommendation`.
  - The builder's instructions now say to build and test through `queue_build`.
- **Host extensions:** `Host.use()` plugs in message handlers (the three classes above), `sendTo` / `isOnline`, and git serving when `codebase` is given. `command.output` gets no reply; everything else gets `ok` (a recommendation's `ok` carries its id as `ref`).
- **Lead console:** `cmd <developer> <command>`, `stop <id>`, `job <command>`, `rec <id> accept|reject <reason>`, for trying things without Claude.
- **`huddle.json` as built:** `commands` (name → `{run, cwd?, files?}` or just the text), `handOnMinutes`, `ageLimitMinutes`. `buildersPerFeature` isn't read; there's one builder at a time (host 0003 decision 2).
- Store migration 5: commands, command_reports, build_jobs, `recommendations.outcome_delivered`.
- **Tests:** `host0004.test.ts` (10):
  - git clone with a token, exact-commit fetch, submodule, push refused, refused tokens and paths;
  - commands with a scripted client: decision, output, report, file, result, decline, wrong developer, cancel;
  - build queue: order, owner list/cancel, cancelling a running job, named commands;
  - recommendations: received, outcome now and on reconnect, binary refused.

  Also 3 coordinator tests for the new tools and protocol round-trips.
- **End-to-end (2026-12-29):** the real host CLI with the client's real `Session` and `GitWorkspace` on a sample codebase with a submodule. A named command fetched the code (and the submodule from the host), ran in `mod/` and sent its file back. A recommended change covering a submodule file and a new root file arrived as one diff, and the rejection reached the client. The next command stashed the local changes in the codebase and in `mod`, the allow-list kept the named command, and a build job ran. It found one bug: the first command on a fresh clone reported a stash (fixed).
- **Not done yet:** the manual try in the Testing list (the developer runs `run-game` on the first project from their machine). The first project has no `huddle.json` yet.

## Live try (2026-12-29)
The developer's first real try, from their own Windows PC over Tailscale (their machine on their own Tailscale account, the owner's PC shared with them). The host ran on the first project with `--lead-console`; `cmd the developer run-game` was sent twice.
- Command 1: approved once, their client cloned the first project and the `mod` submodule from the host, ran `gradlew runClient`; it failed in seconds ("Gradle requires JVM 17 or later ... configured to use JVM 8"): their machine only had Java 8. The failure and output came back as they should. He installed JDK 21 and restarted the client (it passes its environment to commands).
- Command 2: approved once; built and started Minecraft with the first project (version 26.3-0.1.0) loaded, created a world; they closed it; exit 0 after 1 min 6 s, output and `run/logs/latest.log` (14 KB) back on the host.
- Also the first join from a second computer (the plan item from host 0001 / client 0001).
- Setup snags on their side, none in Huddle: npm not on PATH after installing Node (added `C:\Program Files\nodejs` to their user PATH), Tailscale on a separate account (fixed by sharing the owner's machine), Java 8.

The owner confirmed it and marked the feature Done (2026-12-29).

## Commits
| Commit | Date | Release | Change |
|---|---|---|---|
| [aafe981](https://github.com/PuyaYavari/huddle_host/commit/aafe9819b4e4b6554fada2fe72ec74dfd1d4f9ed) | 2026-12-29 | – | Built: git over HTTP, commands, build queue, recommended changes, protocol 1.4, tools from host 0003, tests |
| client [7739e91](https://github.com/PuyaYavari/huddle_client/commit/7739e91fb813921aec5aba055c66849e004b4ff2) | 2026-12-29 | – | Client side (client 0003) |
| [5cbfc16](https://github.com/PuyaYavari/huddle_host/commit/5cbfc16b56c22af5b2547f2d40ce070270f547d3) | 2026-12-29 | – | Done: the developer's live try from their own PC |
| [7209ebc](https://github.com/PuyaYavari/huddle_host/commit/7209ebccbcffe0a6225467fba34c51901fb9c960) | 2026-12-29 | – | Decision 9: the developer picks the folder of their copy |
| client [035c42e](https://github.com/PuyaYavari/huddle_client/commit/035c42e0dd3fcc61c028467c72921ee0ee87725c) | 2026-12-29 | – | Client side of decision 9 |
| [a3535ed](https://github.com/PuyaYavari/huddle_host/commit/a3535ed139efe43cb02265f58196bc38a47500a4) | 2026-12-30 | – | Decisions 10-11: the host's own computer uses the codebase (protocol 1.7), its commands wait for the build queue |
| client [6dcde92](https://github.com/PuyaYavari/huddle_client/commit/6dcde926a44fe00053ea1ce49fc66eb1f27d096c) | 2026-12-30 | – | Client side of decisions 10-11 (0.2.3) |
