# PC-only work

**Status:** Done (2027-01-01; confirmed by the owner on the phone); agreed 2027-01-01; broken down from product 0005 on 2027-01-01) · **Project:** host (`host/`)
**Related:** hub 0002 Phones, client 0007 Mobile
**Product feature:** [0005 Mobile app](../../../features/0005-mobile-app/README.md)

## Goal
The host side of phones: it knows whether each person is on a phone or a PC, holds work that needs a PC, tells the lead, and hands questions on as usual.

## Carried over from product 0005
- **The lead knows who is on a phone** (the owner's requirement; decision 8): the device kind of each connection comes with the hub's pass, and the lead's events say when someone is on the phone or back on the PC.
- **PC-only work by kind** (decision 8): commands, trying a build and recommended changes always need a PC, and the host holds them for a PC by itself; a question gets `needsPc` with a short reason from the lead when answering needs the codebase or the game.
- **Waiting for the PC** (decision 9): PC-only work meant for someone on the phone is kept as "waiting for your PC"; a question is handed on to a developer on a PC when the hand-on time runs out, as today; a command meant for a specific person stays theirs.
- **Telling the person** (decision 10): a "Waiting for your PC" list for the phone (what and why), the PC app opening on what waited; the host gives the hub what it needs for the "needs your PC" notification.
- **Switching mid-batch** (decision 19): the open batch follows the person to the other device, without `needsPc` questions.
- **Protocol 2.1** (decision 22), a minor version so 0.4 apps keep working.
- **Testing** (decision 21): needsPc held and handed on, commands held for a PC, batches following the person.

## Decisions
| # | Decision | Why |
|---|---|---|
| 1 | **`needsPc: "<reason>"` on `ask`**: an optional short reason shown to the person (e.g. "run the game and check the pottery wheel"). The lead's instructions say to use it only when answering needs the codebase, the game or a build on the person's machine; reading docs or deciding doesn't. Dropped: a yes/no flag | Recommended and chosen (2027-01-01); the "Waiting for your PC" list can say why |
| 2 | **PC work always waits; no override.** `client_command` (and a build to try) for someone on the phone returns "held until <name> is on a PC" at once; the lead carries on and gets an event when it runs. Dropped: the lead picking another person on a PC | Recommended and chosen (2027-01-01); simple and predictable |
| 3 | **The lead hears each switch as a low-priority event** ("the developer is on the phone (PC work for them waits)", "the developer is back on their PC: 2 things waited"), and the online list shows each person's device. Low priority, so a switch doesn't start a turn by itself. Dropped: only the online list | Recommended and chosen (2027-01-01) |
| 4 | **Held work stays in its own rows with a held state**: commands get `waiting_for_pc`; questions keep `needs_pc` and are left out of batches for a phone. When the person's PC connects, held commands are sent and their batch includes the `needsPc` questions. A restart keeps them. Dropped: a separate held-work table | Recommended and chosen (2027-01-01) |
| 5 | **For notifications the host reports events to the hub over IPC** (a batch ready for someone, PC work waiting for someone, an approval waiting, a Planning reply or proposal); the hub decides who gets a push | Follows hub 0002 decision 7 |
| 6 | **A `waitingForPc` list in the status the host already sends**: each item has its kind (command, build, question), title, reason and since. The phone shows it as "Waiting for your PC"; the PC app shows the banner from it when it takes over. Protocol 2.1 adds it as an optional field, so 0.4 apps ignore it. Dropped: separate messages per item | Recommended and chosen (2027-01-01) |

## Open questions
None.

## Built (2027-01-01)
- **Protocol 2.1:** the pass carries `device` (`pc`/`phone`, absent = PC); `OnlineDeveloper.device`; `status.waitingForPc` (kind, title, reason, since, yours), sent per person; `HostToHub` `notify` (hubIds, kind `pc`/`approval`/`planning`, text, topicId).
- **Desk:** `ask` takes `needsPc`; a phone's candidates leave out `needs_pc` questions; a question kept for someone on the phone that needs a PC is handed on after the hand-on time as if they were away; when someone connects on the phone, the `needs_pc` questions leave their open batch and stay kept for them (`keepPcQuestions`); `waitingForPc(developerId)`.
- **Commands:** `deviceOf` option; a command for someone on the phone is held (`held` event) and `isHeld`/`heldFor`; `releaseFor` sends held commands when the person's PC connects (`released`); cancelling a held one ends it without sending; held commands survive a restart.
- **Host:** `deviceOf(developerId)` from the pass; `setWaitingForPc` and `refreshStatus`; a `toOwner` event for approvals and planning messages.
- **Lead:** `needsPc` on `ask` with when to use it; `client_command` answers "held until X is on a PC"; low-priority events for phone/PC switches and held commands.
- **CLI:** wires it all; behind the hub it sends `notify` for held commands (to that person), approvals and the lead's Planning replies and open proposals (to the owners).
- **Tests:** `server/test/host0008.test.ts` (device in the online list, phone batches without PC questions, the batch following to the phone and the hand-on, commands held and released, held commands across a restart and cancelling one). 244 host tests pass.

- **Later, for client 0007 (2027-01-01):** statuses are refreshed (debounced) whenever the desk tells people their waiting count changed, so a new `needsPc` question reaches the phone's list at once; the host's `state` to the hub carries each person's count of PC-waiting work (`waiting[].pc`). Test: "refreshes the status when the lead asks a question that needs a PC"; 245 host tests pass.

### Differences from the documents
- **A held command is a flag, not a new state** (decision 4 said state `waiting_for_pc`): `commands.state` has a CHECK constraint SQLite can't alter, so held commands keep state `sent` with `waiting_for_pc = 1`. Same behaviour: in its own row, survives a restart.
- **No push for a `needsPc` question** kept for someone on the phone; pushes for PC work come from held commands. Their "Waiting for your PC" list shows the questions.

## Database
Migration: questions get `needs_pc` (the reason, or null); commands get the flag `waiting_for_pc` (see the differences above). Nothing else changes; held work survives a restart (decision 4).

## Commits
| Commit | Date | Release | What |
|---|---|---|---|
| [61b7cf9](https://github.com/PuyaYavari/huddle_host/commit/61b7cf9d8b8c93a153a16d45a6ab16f456376159) | 2027-01-01 | | PC-only work: device, needsPc, held commands, waitingForPc, lead events, notify; protocol 2.1 |
| [afe0c1d](https://github.com/PuyaYavari/huddle_host/commit/afe0c1d8803bc50758960c4e439bdcf5528161ee) | 2027-01-01 | | Status refresh on question changes; PC-waiting counts to the hub (for client 0007) |
