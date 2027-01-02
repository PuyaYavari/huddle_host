# Huddle host features

One folder per feature, numbered in the order the features were started, like a git history: `NNNN-<feature>/`. A feature takes the next number when its folder is created, i.e. when its discussion starts (see "Development process" in the root `CLAUDE.md`); numbers never change. Each `README.md` records what the feature does, the requirements, every decision with its reason, dropped alternatives, scenarios, flows, risks, future plans, a `## Database` section, and the commits that changed it. Other documents about a feature go in its folder.

| # | Feature | Status | Started | Summary |
|---|---|---|---|---|
| 0001 | [Connection and protocol](0001-connection-and-protocol/README.md) | Done | 2026-12-29 | The server clients connect to over Tailscale, invite tokens and roles, and the message protocol shared with the client. |
| 0002 | [Store and routing](0002-store-and-routing/README.md) | Done | 2026-12-29 | The working-state store: questions, answers, dependencies, batches, hand-on and collisions; and the routing that picks who gets which question. |
| 0003 | [Lead and workers](0003-lead-and-workers/README.md) | Done | 2026-12-29 | The Claude side: a lead session that coordinates and starts worker sessions, using the store through tools and following the codebase’s CLAUDE.md. |
| 0004 | [Git, builds and commands](0004-git-builds-and-commands/README.md) | Done | 2026-12-29 | The host’s clone served read-only to clients, the build queue, and sending commands to clients. |
| 0005 | [Serving the app](0005-serving-the-app/README.md) | Done | 2026-12-29 | The desktop app’s installer and updates, served by the host. |
| 0006 | [Feature overview and planning](0006-feature-overview-and-planning/README.md) | Done | 2026-12-30 | The lead’s feature overview, question counts per feature, planning threads and proposals. |
| 0007 | [Behind the hub](0007-behind-the-hub/README.md) | Done | 2027-01-01 | Runs as one project's process under the hub, trusts its pass, reports state and usage. |
| 0008 | [PC-only work](0008-pc-only-work/README.md) | Done | 2027-01-01 | Knows who is on a phone, holds work that needs a PC, tells the lead. |
| 0009 | [Agent activity](0009-agent-activity/README.md) | In progress | 2027-01-01 | What the lead and builder are doing: status, a plain-words log, progress notes, usage per run. |
| 0010 | [Project setup discussion](0010-project-setup-discussion/README.md) | In progress | 2027-01-02 | The setup conversation with the lead, the setup card, filling in the docs; projects without a remote. |

Product-wide decisions: `../../CLAUDE.md`. Product features: `../../features/`.
