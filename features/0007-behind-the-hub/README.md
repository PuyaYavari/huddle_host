# Behind the hub

**Status:** In progress (Puya; agreed 2027-01-01; broken down from product 0004 on 2027-01-01) · **Project:** host (`host/`)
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
- **Adopted data** (decision 7): PuyaCraft's existing data folder keeps working under the hub; its developers are mapped to hub people.

## Decisions
| # | Decision | Why |
|---|---|---|
| – | Shared with hub 0001 (kept there): decision 1 the IPC control channel, 2 the pass as a signed header, 4 developer rows keyed by the hub's person id | 2027-01-01 |
| 1 | **Stopping never loses work.** When the hub says stop (idle or by hand), the host tells its connected clients ("PuyaCraft is stopping once the current work is done"), takes no new work (new lead events and build jobs wait in the store for the next start), lets the lead finish its turn and the builder its job, then exits. No time limit; the hub shows "stopping: waiting for the lead/builder". Idle stops only begin when nothing runs anyway. Dropped: stopping at once; cutting work after 2 minutes | Puya (2027-01-01): "waits for the lead and builder to finish their job and then stops. This makes sure no work is lost" |

## Open questions
None.

## Database
Behind a hub, developer rows are keyed by the hub's person id (hub 0001 decision 4): a new migration adds a `hub_id` to developers (unique, null when running alone); a pass for an unknown id adds a row. Tokens and invites stay for running alone. Adopting sets Puya's and Adrian's `hub_id`.

## Commits
| Commit | Date | Release | What |
|---|---|---|---|
