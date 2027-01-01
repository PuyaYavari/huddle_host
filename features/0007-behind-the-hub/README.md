# Behind the hub

**Status:** Done (2027-01-01, confirmed by the owner; agreed 2027-01-01; broken down from product 0004 on 2027-01-01) · **Project:** host (`host/`)
**Related:** hub 0001 Hub, client 0006 Projects
**Product feature:** [0004 Multi-project hub](../../../features/0004-multi-project-hub/README.md)

## Goal
The host running as one project's process under the hub: started and stopped by it, on a local port, trusting the hub's pass for who a connection is, and reporting its state to the hub. It still runs on its own without a hub.

## Carried over from product 0004
- **A child process per project** (decision 2): the hub starts `huddle-host` with the project's root, data folder and local port; it listens only on 127.0.0.1 (decision 4).
- **The pass instead of its own tokens** (decision 13): each forwarded connection carries a short-lived pass (person, role on this project, expiry) signed with the hub's key; the host checks it and welcomes that person with that role. Its own invites, developers and tokens are unused behind a hub and kept for running alone (decision 21).
- **Reports to the hub:** running state, who is connected, what waits for whom (kept questions, commands: for badges, decision 14), the lead's usage and the usage limit (decision 17), whether the lead has anything queued (for idle stopping, decision 5).
- **Takes from the hub:** per-project settings (lead model and effort, builder on/off; decision 19), "pause the lead" when another lead hit the limit (decision 17), "stop" (decision 5), access changes (disconnect someone, decision 11).
- **No app files** (decision 16): the hub serves the installer and updates; the host stops serving them behind a hub.
- **Protocol 2.0** (decision 22).
- **Adopted data** (decision 7): the first project's existing data folder keeps working under the hub; its developers are mapped to hub people.

## Decisions
| # | Decision | Why |
|---|---|---|
| – | Shared with hub 0001 (kept there): decision 1 the IPC control channel, 2 the pass as a signed header, 4 developer rows keyed by the hub's person id | 2027-01-01 |
| 1 | **Stopping never loses work.** When the hub says stop (idle or by hand), the host tells its connected clients ("the first project is stopping once the current work is done"), takes no new work (new lead events and build jobs wait in the store for the next start), lets the lead finish its turn and the builder its job, then exits. No time limit; the hub shows "stopping: waiting for the lead/builder". Idle stops only begin when nothing runs anyway. Dropped: stopping at once; cutting work after 2 minutes | The owner (2027-01-01): "waits for the lead and builder to finish their job and then stops. This makes sure no work is lost" |

## Open questions
None.

## Database
Behind a hub, developer rows are keyed by the hub's person id (hub 0001 decision 4): a new migration adds a `hub_id` to developers (unique, null when running alone); a pass for an unknown id adds a row. Tokens and invites stay for running alone. Adopting sets the owner's and the developer's `hub_id`.

## Built (2027-01-01)
- **Protocol 2.0** (`protocol/src/hub.ts`, re-exported from the package): the pass (`signPass`, `verifyPass`, `PASS_HEADER` `x-huddle-pass`, 60 s; fields hubId, name, role, exp, and `local` when the connection comes from the hub's own computer), the IPC messages (`HubToHost`: init, pause, resume, disconnect, stop, event (a note for the lead, e.g. "commit the huddle.json the owner saved"); `HostToHub`: ready, state, usage, limit, stopping), and the app ↔ hub messages for hub 0001 (`HubClientMessage`, `HubMessage`, `parseHubClientMessage`, `parseHubMessage`). `HostState` gains `stopping`.
- **`huddle-host start --hub`**: waits up to 30 s for the hub's `init` (pass key, settings), listens on 127.0.0.1 only (`--port 0` for a free port), serves no app files, reports `ready` with its port, then `state` every 2 s when it changed (connected hub ids, questions waiting per linked person, busy), `usage` after each turn, `limit` when its lead hits the usage limit. Handles `pause` / `resume` / `disconnect` / `stop` / `event`; the IPC channel closing (the hub gone), Ctrl+C or SIGTERM also stop it the careful way.
- **Careful stop** (decision 1): status `stopping` to every client, `stopping {waitingFor}` to the hub every 2 s, the coordinator finishes the lead's turn and the builder's run, the build queue finishes its running job (`BuildQueue.finish()`), then it exits. Lead events still waiting are saved to `<data>/pending-events.json` and picked up at the next start. Build jobs still waiting are cancelled at the next start with "host restarted", as before: the turn that queued them has ended.
- **`Host` with `hubKey`**: a WebSocket or git request without a valid pass gets 401; `hello` signs in whoever the pass names (the token is the hub's business); `join`, `invite.create` and `developer.revoke` are refused ("at the hub"); `disconnectHub(hubId, reason)`; `hubState()`; the pass's `local` decides the host-computer behaviour (host 0004 decisions 10, 11).
- **Store**: a migration adds `developers.hub_id` (unique); `hubDeveloper(pass)` finds by hub id, else links an unlinked developer of the same name (an adopted host keeps its people, hub 0001 decision 6), else adds one; name and role follow the pass. `exportPeople()` and `huddle-host export-people` give the hub the developers with their token hashes for adopting.
- **Coordinator**: `builder` on/off, `onUsage` (each turn's share of the session totals), `onLimit`, `pauseFor` (a pause from the hub doesn't report a limit back), `working()`, `busy`. **Runner**: `effort`.
- **Tests**: `server/test/host0007.test.ts` (the pass; refusing without a pass; sign-in by pass and renaming; linking an adopted developer; joins/invites/revokes left to the hub; disconnect and state; the local flag; git with a pass; the build queue finishing; the real `--hub` process: init, ready, state, a careful stop), 4 new coordinator tests (usage shares and the limit, the hub's pause, the builder off, events kept across a stop), hub message samples in the protocol tests. 211 host and 122 protocol tests pass.

**Fix after the first new project (2027-01-01, a second project):** the hub asks the lead to commit the huddle.json the owner saved (product 0004 decision 19), but `commit_docs` took Markdown only and git writes are refused, so the lead couldn't. The root `huddle.json` now counts as the lead's file (`isLeadPath` in `ownership.ts`, used by the edit guard and `commitOwn`); one in a subfolder stays code. The lead's instructions now say what huddle.json's fields mean (it had to guess).

## Commits
| Commit | Date | Release | What |
|---|---|---|---|
| [deb590d](https://github.com/PuyaYavari/huddle_host/commit/deb590d49305bd75d0571294e6c4a6f43a6f156e) | 2027-01-01 | | Protocol 2.0 with the hub messages, passes, `--hub` process, careful stop, usage and limit reports |
| [9278ab8](https://github.com/PuyaYavari/huddle_host/commit/9278ab877e59ef63c95bc185d8e311bc1068da38) | 2027-01-01 | | The hub's `event` message for the lead |
| [c3cc844](https://github.com/PuyaYavari/huddle_host/commit/c3cc844889a60becc808dbdca8023c15db75e6a6) | 2027-01-01 | | The lead owns and commits the root huddle.json |
