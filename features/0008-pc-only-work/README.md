# PC-only work

**Status:** Discussing (broken down from product 0005 on 2027-01-01) · **Project:** host (`host/`)
**Related:** hub 0002 Phones, client 0007 Mobile
**Product feature:** [0005 Mobile app](../../../features/0005-mobile-app/README.md)

## Goal
The host side of phones: it knows whether each person is on a phone or a PC, holds work that needs a PC, tells the lead, and hands questions on as usual.

## Carried over from product 0005
- **The lead knows who is on a phone** (Puya's requirement; decision 8): the device kind of each connection comes with the hub's pass, and the lead's events say when someone is on the phone or back on the PC.
- **PC-only work by kind** (decision 8): commands, trying a build and recommended changes always need a PC, and the host holds them for a PC by itself; a question gets `needsPc` with a short reason from the lead when answering needs the codebase or the game.
- **Waiting for the PC** (decision 9): PC-only work meant for someone on the phone is kept as "waiting for your PC"; a question is handed on to a developer on a PC when the hand-on time runs out, as today; a command meant for a specific person stays theirs.
- **Telling the person** (decision 10): a "Waiting for your PC" list for the phone (what and why), the PC app opening on what waited; the host gives the hub what it needs for the "needs your PC" notification.
- **Switching mid-batch** (decision 19): the open batch follows the person to the other device, without `needsPc` questions.
- **Protocol 2.1** (decision 22), a minor version so 0.4 apps keep working.
- **Testing** (decision 21): needsPc held and handed on, commands held for a PC, batches following the person.

## Open questions
- The `ask` tool change (`needsPc`, reason) and how the lead is taught when to use it.
- The lead's events for phone/PC switches, and whether the lead may override (e.g. send a command anyway).
- The store: how held work is kept and released.
- The messages for the "Waiting for your PC" list and the banner.
- What the hub needs from the host for notifications (new batch ready, needs your PC).

## Decisions
| # | Decision | Why |
|---|---|---|

## Commits
| Commit | Date | Release | What |
|---|---|---|---|
