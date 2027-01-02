# Project setup discussion

**Status:** Done (2027-01-02: the owner started a real project with it, local only; creating repositories on GitHub is tested against a fake `gh` only, not yet with real ones) · **Project:** host (`host/`)
**Related:** hub 0004 Starting projects, client 0009 Start a project
**Product feature:** [0008 Start a project](../../../features/0008-start-a-project/README.md)

## Goal
The conversation in which a new project's lead learns what it needs, the setup card that ends it, and filling in the docs once the hub has created the structure.

## Decisions (carried over from product 0008)
| # | Decision | Why |
|---|---|---|
| 1 | **The discussion is a planning topic of its own, "Set up <name>"**, the only one while the project is setting up; it stays as a record | Product decisions 1, 5 |
| 2 | **The lead shows a setup card when it has enough**: the goal, the sub-projects (folder, role, stack), the decisions already made, and one or several repositories | Product decisions 1, 16 |
| 3 | **The names on the card are the owner's to edit; the rest changes through messages**, and the lead shows a new card | Product decision 14 |
| 4 | **The host passes the confirmed card to the hub and never runs the git or GitHub creation steps itself** | Product decisions 7, 13 |
| 5 | **After the creation the lead fills in the docs, commits, and pushes when GitHub was chosen**, covered by the confirmation; later pushes need approval as usual | Product decisions 7, 15 |
| 6 | **Without a remote the lead commits locally and never pulls or pushes** | Product decision 9 |
| 7 | **Then the lead asks for the first product feature and starts its discussion** | Product decision 12 |
| 8 | **Only the hub owner takes part** | Product decision 11 |

## Decisions (this feature)
| # | Decision | Why |
|---|---|---|
| 9 | **Before the confirmation the lead can only send messages, show the setup card and search the web**: no files, commands, questions to others or builder. Dropped: talk only; its normal tools | Recommended and chosen (2027-01-02): nothing can happen before the confirmation, but stacks can be compared |
| 10 | **Messages are text, a few related points at a time, with quick replies** where a choice helps (buttons, the recommended one first); typing is always possible. Dropped: plain text only | Recommended and chosen (2027-01-02) |
| 11 | **A fresh lead session continues after the creation**, with the new CLAUDE.md, the confirmed card and the full discussion. Dropped: the same session | Recommended and chosen (2027-01-02): the old session has the minimal CLAUDE.md and other limits |
| 12 | **The lead talks in the owner's language; the docs are in English**, unless the owner asks for another language in the discussion. Dropped: the lead's parts in the discussion's language; English only | Recommended and chosen (2027-01-02) |
| 13 | **Huddle writes the first message, a fixed text** ("Tell me about <name>: what is it, who is it for, and what parts do you have in mind?"); the lead joins from the owner's first reply. Dropped: the lead opening | Recommended and chosen (2027-01-02): nothing waits on Claude at the start |
| 14 | **The project is "Setting up" until the docs are filled in**; "Writing the docs" is the last step, with "Open anyway" when the lead is stuck. Dropped: opening as soon as the structure exists | Recommended and chosen (2027-01-02): nobody opens a half-described project |
| 15 | **A "Show the setup" button is always available**: the lead makes the card from what it knows; what's missing is marked "To be decided" in the docs. Dropped: only asking in the chat | Recommended and chosen (2027-01-02) |
| 16 | **Protocol 2.3, a minor version**: older apps keep working with other projects; they can't open a project that is setting up and are told to update. Dropped: a major version | Recommended and chosen (2027-01-02) |

## Flow
```mermaid
sequenceDiagram
  participant O as Owner's app
  participant H as Host (lead)
  participant B as Hub
  B->>H: start in setup mode (name)
  H->>O: fixed first message
  loop until there is enough
    O->>H: message or quick reply
    H->>O: reply with quick replies
  end
  H->>O: setup card (also on "Show the setup")
  O->>H: confirm (names, GitHub choice)
  H->>B: the confirmed card
  B->>O: each step done or failed (retry goes to the hub)
  B->>H: created: restart with a fresh lead
  H->>H: fill in the docs, commit, push if GitHub
  H->>B: docs written
  B->>O: ready
```

## Design
- **Setup card:** goal, users, one or several repositories, sub-projects (name, folder, role, stack), decisions already made, what is still to be decided. Checked by the host: at least one sub-project, safe and unique folder names. A newer card replaces the older one; only the newest can be confirmed, and only once.
- **Lead tools during the setup:** reply with optional quick replies, show the card, web search and fetch. Everything else is refused by the host itself, not only by the instructions.
- **Protocol 2.3, app and host:** get the setup (messages, card, state), ask for the card, confirm with the edited names and the GitHub choice; a push when the card or the state changes. The messages themselves are planning messages with optional quick replies.
- **Protocol 2.3, hub and host (IPC):** setup mode at start; the confirmed card to the hub; the creation's result back; "docs written". The steps reach the app from the hub, since the host restarts in between.
- **Filling in the docs:** the fresh lead gets the card and the full discussion, writes the goal, the decisions and each sub-project's description, and commits the sub-projects first, then the root. The host allows the pushes of this step only, when GitHub was chosen.
- **Without a remote:** commits stay local; push requests are answered "this project is local only" instead of failing.

**As built:**
- `server/src/setup.ts` (`ProjectSetup`) holds the setup; the tools are `reply_owner`, `show_setup` and, while the docs are written, `setup_done`. The rules for names and the card are in `protocol/src/setup.ts`, also exported alone as `@huddle/protocol/setup` for the app's window (the rest of the protocol needs Node).
- "The creation's result back" is the host's next start: `init.setup` says `discuss` or `write`, with what was created on GitHub.
- Found on the way and fixed: `git status` paths lost their first letter when the first change was an unstaged edit (`LAUDE.md`), so a commit could fail. This was an older bug.

## Failure cases
- **The host restarts:** messages, card and state are stored; the discussion continues.
- **The usage limit is reached:** the screen says when the lead resumes; while the docs are being written, "Open anyway" is offered.
- **A push of the docs fails:** the commits stay, the project becomes ready, and the owner is told.

## Testing
- Host tests with a scripted lead: the fixed opening, quick replies, card checks, replaced cards, confirming twice, refused tools, the owner-only rule, a restart in every state, a fresh lead getting the card and the discussion, pushes allowed only in the setup, a project without a remote. No Claude calls and no GitHub.
- The real project on the owner's hub (product decision 18).

## Open questions
None.

## Database
One new migration in the host's store, additive:
- **project_setup** (one row): the name, `topic_id` (the planning topic), `state` (discussing, confirmed, writing, done), `github` (JSON, null: local only), `confirmed_at`.
- **setup_cards:** id, `content` (JSON), `state` (shown, replaced, confirmed), `after_message` (its place in the conversation), `created_at`.
- **planning_messages:** a new nullable column `quick_replies` (JSON); existing rows stay empty.

Additive: an older host ignores the new tables and column.

## Commits
| Commit | Date | Release | What |
|---|---|---|---|
| [07ad8ed](https://github.com/PuyaYavari/huddle_host/commit/07ad8ed02b7bdc8a76a432dbd89c357166b4229e) | 2027-01-02 | | The setup discussion, the card, filling in the docs; protocol 2.3; the git status fix |
| [35f5c90](https://github.com/PuyaYavari/huddle_host/commit/35f5c9081385073d854156fc5eea4a9599e96141) | 2027-01-02 | | The setup rules exported for the app's window; docs |
