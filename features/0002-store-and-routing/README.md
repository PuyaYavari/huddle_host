# Store and routing (host)

**Status:** Done (2026-12-29; agreed 2026-12-30) · discussed together with client 0002 Question UI; the shared decisions are kept here · **Project:** host (`host/`)
**Related:** host 0003 Lead and workers
**Product feature:** [0001 Core design](../../../features/0001-core-design/README.md)

## Goal
The working-state store: questions, answers, dependencies, batches, hand-on and collisions; and the routing that picks who gets which question.

## Requirements and design
Carried over from product feature 0001 (decision numbers refer to it):
- Store every question (topic/feature, options, recommendation, dependencies), answer (who, when, choice or text), batch and its delivery time (decision 8).
- Routing: dependent questions to whoever gave the earlier answer; then whoever works on that feature, claimer first; unrelated ones to whoever is online with nothing waiting (decision 13).
- Batches: up to about 4 related questions from one topic, delivered only on request (decisions 21, 23).
- Hand-on: an unanswered delivered batch past the codebase's timer (default 1 hour) goes back to routing with its context: related questions and answers, who gave them, relevant doc parts (decisions 16, 21).
- Collisions: show both people each other's answer, ask them to agree, else the owner decides; recorded (decision 9).
- Activity log for the owner: questions, answers, hand-ons, collisions (decision 27).

## API
Protocol 1.2 (minor versions over host 0001's 1.0; nothing removed). Client → host: `batch.request`, `batch.answers` (answers: `answer` with option indexes and/or Other text, `skip` with a reason, `pass` with an optional reason; `next` for *Submit and get next batch*; since 1.6 `stop` for *Stop here*, decision 17), `question.clarify`, `lead.message`, `collision.choice` (`mine` / `theirs` / `owner`); owner only: `collision.decide` (one of the answers or own text), `queue.list`, `question.handOn` (to someone, or back to routing), `activity.list`. Host → client: `batch`, `batch.none`, `batch.withdrawn`, `batch.updated` (rewritten question or a clarification reply), `waiting` (count and topics), `lead.reply`, `clarification.reply`, `collision` (role `side` or `owner`), `collision.settled`, `queue`, `activity`. Schemas: `host/protocol/src/index.ts`.

**Lead API** (the `Desk` class, for host 0003's tools): `ask`, `release` (optionally rewritten), `drop`, `replyClarification` (optionally rewriting), `replyMessage`, `markCollision`, `answers`, `questionInfo`, and events `review`, `answered`, `skipped`, `passed`, `handedOn`, `clarification`, `message`, `collisionSettled`.

## Decisions
| # | Decision | Why |
|---|---|---|
| 1 | **SQLite file on the host** for the store; transactions keep assignments safe when two clients ask at once; schema changes through numbered migrations. Dropped: JSON files (no transactions); PostgreSQL (more than needed) | Recommended and chosen by the user (2026-12-30) |
| 2 | **The store lives outside the codebase,** in a Huddle data folder (a folder per codebase under the user's app data, configurable); never committed. Dropped: a git-ignored folder in the codebase (tied to one clone) | Recommended and chosen by the user (2026-12-30) |
| 3 | **The lead adds questions through an `ask` tool:** topic, text, options with the recommended one first, multi-select, and links to the earlier questions or answers it depends on; the lead groups related questions so routing can batch them; the host checks the links exist. Dropped: host code guessing links from the topic | Recommended and chosen by the user (2026-12-30) |
| 4 | **A topic is a feature document in the codebase** (its path); routing reads its claimer from the doc's status. A `general` topic covers questions outside any feature. Dropped: free-form topic names (no link to claims) | Recommended and chosen by the user (2026-12-30) |
| 5 | **Working on a topic = the claimer (from the feature doc's status) plus anyone who has answered in it** (kept in the store); no change to the codebase's claim format. Dropped: everyone listed in the doc's status; joining a topic by hand | Recommended and chosen by the user (2026-12-30) |
| 6 | **Unrelated questions go to whoever asks for a batch first;** for that person, questions from topics they work on come first, then the oldest waiting question. Dropped: spreading them evenly by count | Recommended and chosen by the user (2026-12-30) |
| 7 | **The lead spots collisions:** when answers arrive, it compares them with the answers they're linked to and with decisions in the docs; on a contradiction it marks a collision through a tool, naming both answers; the host then runs the agree-or-owner flow (product decision 9). Dropped: host rules only (miss meaning-level conflicts) | Recommended and chosen by the user (2026-12-30) |
| 8 | **A question waiting on a linked answer is held:** not delivered to anyone; once the answer arrives, the lead may rewrite or drop it, then it's routed to whoever gave that answer. Dropped: delivering it anyway with a note | Recommended and chosen by the user (2026-12-30) |
| 9 | **Partial batches:** each question is answered, **skipped** with a short reason (comes back to the same person later) or **passed** ("ask someone else": back to routing with context). Submit needs every question handled one of these ways. Dropped: all must be answered | Recommended and chosen by the user (2026-12-30) |
| 10 | **A "question about this" field:** a clarifying question goes to the lead, which replies in the batch or rewrites the question; the batch stays with that developer and the hand-on timer pauses while waiting for the lead. Dropped: using Other for doubts | Recommended and chosen by the user (2026-12-30) |
| 11 | **Answers are final once submitted;** changing one goes through a new discussion with the lead. Dropped: re-opening a past answer from a history list | The user's choice (2026-12-30) |
| 12 | **The owner sees** open questions (topic, assigned to, waiting since, held on what), can hand on or reassign any of them by hand, and sees the activity log (product decision 27). Dropped: the owner answering questions assigned to others | The user's choice (2026-12-30) |
| 13 | **"Other" answers are multi-line text** with a generous limit (e.g. 4000 characters), no attachments; files and screenshots go through commands (client 0003). Dropped: attachments on answers | Recommended and chosen by the user (2026-12-30) |
| 14 | **A free-text message to the lead,** any time (on the idle screen and in a batch), for a separate question or something else worth mentioning. The lead replies in the client, and may turn it into questions, a new topic or a doc change. Stored with who sent it and when, and shown in the activity log | The user's request (2026-12-30) |
| 15 | **An age limit on the topic preference:** a question that has waited longer than a set time (`ageLimitMinutes` in `huddle.json`, default 15) goes ahead of the questions from the developer's own topics, oldest first; questions kept for them still come first and their own skipped ones last. Refines decision 6. Dropped: leaving it as it was; a fixed rotation (every 3rd batch from other topics) | In the host 0003 test on a copy of the first project, a question about mod 0006 waited behind a stream of mod 0008 questions; recommended and chosen by the user (2026-12-29) |
| 16 | **A question for one developer** (added 2026-12-30, after the first real try): the lead's `ask` takes `for: <name>`; the question goes only to that person and waits for them, also when they're away or don't answer within the timer (then it stays theirs instead of being handed on); only the owner hands it on. A held question with `for` is released to that person. "Ask someone else" makes it an ordinary question. Stored as `questions.for_id` | In the first real try the lead wrote "For the developer (the owner, please leave this one for them)" into a question's text, since `ask` had no way to address someone, and routing gave it to the owner. Waiting for the person, with the owner handing on by hand, was the recommended option and chosen (2026-12-30); handing on after the usual timer was dropped |
| 17 | **"Stop here"** (added 2026-12-30): `batch.answers` with `stop: true` may leave questions out (even all of them); those go back to the available questions, still kept for whoever they were kept for, for later or for someone else, and the activity log notes it. Protocol 1.6 | The owner asked for it in the first real try (2026-12-30): a way to send what you've answered and stop, without skipping or passing the rest |
| 18 | **A question addressed only in its text is refused** (2027-01-01): `ask` without `for` whose text starts with "For <name>", "To <name>" or "@<name>" (a current developer, case ignored, the whole name) fails with "set `for` to <name>", so the asker addresses it properly | A question asked on 2026-12-29, before `for` existed, said "For <developer>:" in its text; routing kept offering it to the owner until the owner answered "I'm not <developer>" and the lead re-asked it with `for` (2027-01-01). The tool description already told the lead not to do this; refusing makes it impossible. Chosen by the owner (2027-01-01) |
| 19 | **Running out of time rules nobody out** (2027-01-02): a batch not answered within the hand-on time goes back to routing for everyone, including whoever had it, until someone takes it. Only "ask someone else" and the owner's hand-on rule a person out. Changes product decision 16, where the timer excluded the holder for good. Dropped: keeping the questions for the holder only while nobody else is online; leaving it as it was (the owner hands them back by hand) | An owner closed the app with a batch open; an hour later its questions were offered only to the other member, who was away for days, so the app said "No questions waiting" and the lead waited for nobody. Recommended and chosen by the user |

## Database
New SQLite store (decision 1), in the Huddle data folder (decision 2); first migration creates:
- **developers, invites** (from host 0001).
- **topics:** path of the feature doc (or `general`), last known claimer.
- **topic_members:** developer, topic, first answered (decision 5).
- **questions:** topic, text, options (JSON, recommended first), multi-select, group (for batching), state (held / open / assigned / answered / skipped / passed / dropped), created by (lead or worker session), created at.
- **question_links:** question → the questions or answers it depends on (decision 3).
- Later migration (decision 16): `questions.for_id`, the developer a question is addressed to (null for most). Existing questions get null; nothing else changes, and an older host ignores the column.
- Later migration (decision 19): no schema change; deletes the `question_excludes` rows the timer made (found through the activity log), keeping those from "ask someone else" and the owner's hand-on, so questions already stuck come back. An older host can still use the store.
- **batches:** developer, delivered at, submitted at, timer paused (decision 10), withdrawn.
- **answers:** question, developer, option(s) or Other text, skip/pass reason, at; final (decision 11).
- **clarifications:** question, developer, text, the lead's reply, times.
- **messages_to_lead:** developer, text, the lead's reply, at (decision 14).
- **collisions:** the two answers, state (asking / agreed / owner decided), outcome, at.
- **activity:** the log entries (product decision 27).
No existing data; nothing to migrate.

## Open questions
None.

## Testing
- Store tests: migrations from empty; held → open when the linked answer arrives; batching groups related questions; topic preference then oldest; skip comes back to the same person, pass goes back to routing; hand-on after the timer with context; the timer pauses during a clarification; two clients asking at the same moment never get the same question (transactions).
- Collision flow: agree, and owner decides.
- Integration with a scripted client over the protocol (host 0001).
- Decisions 16 and 17 (`server/test/desk.test.ts`): a question for one developer goes only to them, waits while they're away and past the timer, and the owner can hand it on; a held one is released to them; passing it makes it ordinary; stopping sends the answered questions and returns the rest, also a whole batch; the protocol refuses empty answers without `stop`.

## Implementation notes
Built 2026-12-29. Decision 15 (age limit) added the same day with host 0003: `Desk.candidates` ranks an overdue question just after the ones kept for the developer.
- **Code:** `server/src/desk.ts` (the `Desk`: questions, links, routing, batches, hand-on sweep, clarifications, messages, collisions, owner view, activity); store migrations 2-3 in `store.ts`; `host.ts` forwards the new messages to the desk and, on sign-in, sends what's owed (open batch, collisions waiting on the person, the lead's replies, the waiting count); `leadconsole.ts` and `huddle-host start --lead-console`.
- **Routing as built:** a batch is one lead-made group of up to 4 questions from one topic; a question without a group goes alone (grouping is the lead's job, decision 3). For a request the order is: questions kept for that person (follow-ups to their answers, decision 8), then topics they work on (decision 5), then the oldest; their own skipped questions last (decision 9). Asking again while a batch is open returns the same batch.
- **Decided while building** (within the agreed decisions):
  - **`general` gives no topic preference:** answering a general question doesn't make someone "work on" general. Otherwise one answer there put every general question ahead of feature questions (seen in the tests).
  - **A question kept for someone who stays offline longer than the hand-on timer goes back to routing,** with a note; otherwise a follow-up for an absent person would stall.
  - **The hand-on timer** comes from `handOnMinutes` in the codebase's `huddle.json` (the file host 0004 defines), default 60.
  - **A collision's sides** answer "keep mine", "take theirs" or "leave it to the owner"; both picking the same answer settles it as agreed, anything else goes to the owner (one of the two answers or their own text). A collision between one person's own answers is refused (ask them instead).
  - **A clarification reply after its batch is gone** (submitted, handed on) or while the person is offline is sent as a `clarification.reply` notice, now or on connect. Found in the live try: the developer submitted before the lead replied and the reply was never shown. Migration 3 adds `reply_delivered`.
- **Stand-in lead:** until host 0003, `--lead-console` lets the person at the host type the lead's actions (`ask`, `load <file>`, `release`, `drop`, `clar`, `reply`, `collide`, `answers`, `queue`) and see what the lead will be told.
- **Tests:** `server/test/desk.test.ts` (21: checks on asking; batching; same batch again; topic preference and oldest; two requests at once; waiting counts; held → review → release to the answerer; links already answered; drop; submit rules; skip comes back; pass goes elsewhere with context; hand-on after the timer; paused timer during a clarification; kept question released when its person is away; clarification replies after the batch; messages and replies on connect; collisions agreed, owner decides, refused for one person); `server/test/host.test.ts` (5 more over the wire: batch with *next*, `batch.none`, a reconnect re-sending the open batch (moved here from host 0001), clarification and lead replies plus a collision to the owner, owner queue/hand-on/activity); protocol round-trips for every new message (protocol 53 tests). Host total 96.
- **Live try 2026-12-29** (the owner at the keyboard, Claude as the lead): the developer (through Tailscale) got the claimed feature's group first; multi-select; clarification and message to the lead; the owner passed the general question, which went to the developer with the note; Q4 held until Q1 was answered, then released to the developer; owner queue and activity; after a restart of host and clients, the open batch came back and the earlier lost clarification reply arrived. The owner confirmed it works.

## Commits
| Commit | Date | Release | Change |
|---|---|---|---|
| [050c247](https://github.com/PuyaYavari/huddle_host/commit/050c247df34efe5651d59e173b65aa312a38d4dc) | 2026-12-29 | – | Built: desk, routing, hand-on, collisions, owner view, protocol 1.2, lead console, tests |
| [a90442f](https://github.com/PuyaYavari/huddle_host/commit/a90442f21e968b39d33984307a01b29233da248a) | 2026-12-30 | – | Decisions 16-17: questions for one developer (`for`), Stop here (protocol 1.6) |
| [141342b](https://github.com/PuyaYavari/huddle_host/commit/141342b48bd9e38f57aaa0df397e8f257be5e7b5) | 2027-01-01 | – | Decision 18: a question addressed only in its text is refused |
| [7fb6d74](https://github.com/PuyaYavari/huddle_host/commit/7fb6d748e0c8fcf48f16521b2c1928b036901ce7) | 2027-01-02 | – | Decision 19: a timed-out question is offered to everyone again, including whoever had it |
