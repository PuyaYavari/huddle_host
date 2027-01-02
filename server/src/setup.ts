// Setting up a new project (host 0010): the discussion with the hub owner in a planning topic of
// its own, the setup card that ends it, and filling in the docs once the hub has created the
// structure. The host never creates folders or repositories itself: the confirmed card goes to the hub.
import { EventEmitter } from "node:events";
import { githubProblem, SetupCard, type ClientMessage, type GithubChoice, type HostMessage, type HostSetup, type HostToHub, type SetupView, type WithoutId } from "@huddle/protocol";
import { z } from "zod";
import type { ToolDef } from "./agent.js";
import type { HostExtension } from "./host.js";
import type { Planning, Priority } from "./planning.js";
import type { Developer, Store } from "./store.js";

type Row = Record<string, unknown>;
type State = SetupView["state"];

export interface SetupOptions {
  store: Store;
  planning: Planning;
  /** From the hub's init; absent when the hub already counts the project as ready ("Open anyway") but the docs aren't done. */
  setup?: HostSetup;
  sendToOwner: (message: WithoutId<HostMessage>) => void;
  toHub: (message: Extract<HostToHub, { type: "setup.confirmed" | "setup.done" }>) => void;
  now?: () => Date;
}

/** Built-in tools the lead may use before the confirmation (decision 9); ToolSearch only loads other tools' schemas. */
const DISCUSSION_TOOLS = new Set(["WebSearch", "WebFetch", "ToolSearch"]);
const DISCUSSION_LIMIT = 60_000;

export class ProjectSetup extends EventEmitter<{ lead: [text: string, priority: Priority] }> implements HostExtension {
  readonly types = ["setup.get", "setup.show", "setup.confirm"];
  /** Behind the hub only its owner can open a project that is setting up, and they are an owner here (decision 8). */
  readonly ownerOnly = this.types;

  constructor(private readonly opts: SetupOptions) {
    super();
    if (!this.row) {
      if (!opts.setup) throw new Error("no setup under way");
      const topic = opts.planning.open({ subject: `Set up ${opts.setup.name}` }, "owner");
      // Decision 13: a fixed first message, so nothing waits on Claude.
      opts.planning.seedMessage(topic, "lead", `Tell me about ${opts.setup.name}: what is it, who is it for, and what parts do you have in mind (for example a backend and an app)?`);
      this.db.prepare("INSERT INTO project_setup (id, name, topic_id, state) VALUES (1, ?, ?, 'discussing')").run(opts.setup.name, topic);
    }
    opts.planning.setupTopic = this.discussing ? this.topicId : null;
  }

  /** Whether this store holds a setup whose docs aren't written yet. */
  static unfinished(store: Store): boolean {
    const r = store.db.prepare("SELECT state FROM project_setup WHERE id = 1").get() as Row | undefined;
    return !!r && r.state !== "done";
  }

  private get db() {
    return this.opts.store.db;
  }

  private get row(): Row | undefined {
    return this.db.prepare("SELECT * FROM project_setup WHERE id = 1").get() as Row | undefined;
  }

  private iso(): string {
    return (this.opts.now ?? (() => new Date()))().toISOString();
  }

  get state(): State {
    return this.row!.state as State;
  }

  /** Before the creation: the lead only talks. */
  get discussing(): boolean {
    return this.state === "discussing" || this.state === "confirmed";
  }

  get topicId(): number {
    return Number(this.row!.topic_id);
  }

  private get github(): GithubChoice | null {
    const g = this.row!.github;
    return g ? (JSON.parse(String(g)) as GithubChoice) : null;
  }

  /** The setup's own pushes are covered by the confirmation (decision 5). */
  get mayPush(): boolean {
    return this.state === "writing" && this.github !== null;
  }

  view(): SetupView {
    const r = this.row!;
    return {
      name: String(r.name),
      topicId: this.topicId,
      state: this.state,
      cards: (this.db.prepare("SELECT * FROM setup_cards ORDER BY id").all() as Row[]).map((c) => ({
        id: Number(c.id),
        card: JSON.parse(String(c.content)) as SetupCard,
        state: c.state as SetupView["cards"][number]["state"],
        at: String(c.created_at),
        afterMessage: Number(c.after_message),
      })),
    };
  }

  private changed(): void {
    this.opts.sendToOwner({ type: "setup.changed", setup: this.view() });
  }

  handle(_developer: Developer, m: ClientMessage) {
    switch (m.type) {
      case "setup.get":
        return { type: "setup" as const, setup: this.view() };
      case "setup.show":
        if (this.state !== "discussing") throw new Error("the setup is already confirmed");
        this.emit("lead", "The owner pressed \"Show the setup\": call show_setup now with what you know. Put what is still missing in `undecided`; don't ask more first.", "high");
        return { type: "ok" as const };
      case "setup.confirm":
        this.confirm(m.cardId, m.folders ?? {}, m.github);
        return { type: "ok" as const };
      default:
        return undefined;
    }
  }

  /** Shows a card; it replaces the one before. */
  show(input: unknown): number {
    if (this.state !== "discussing") throw new Error("the setup is already confirmed");
    const parsed = SetupCard.safeParse(input);
    if (!parsed.success) throw new Error(`the card isn't right: ${z.prettifyError(parsed.error)}`);
    const after = this.db.prepare("SELECT COALESCE(MAX(id), 0) AS n FROM planning_messages WHERE topic_id = ?").get(this.topicId) as Row;
    this.db.prepare("UPDATE setup_cards SET state = 'replaced' WHERE state = 'shown'").run();
    const r = this.db.prepare("INSERT INTO setup_cards (content, state, after_message, created_at) VALUES (?, 'shown', ?, ?)").run(JSON.stringify(parsed.data), Number(after.n), this.iso());
    this.changed();
    return Number(r.lastInsertRowid);
  }

  /** The owner's confirmation, once, and only of the newest card (decisions 3, 4). */
  confirm(cardId: number, folders: Record<string, string>, github: GithubChoice | null): void {
    if (this.state !== "discussing") throw new Error("the setup is already confirmed");
    const shown = this.db.prepare("SELECT * FROM setup_cards WHERE state = 'shown'").get() as Row | undefined;
    if (!shown || Number(shown.id) !== cardId) throw new Error("the lead has shown a newer setup: check that one");
    const before = JSON.parse(String(shown.content)) as SetupCard;
    const parsed = SetupCard.safeParse({ ...before, projects: before.projects.map((p) => ({ ...p, folder: folders[p.folder] ?? p.folder })) });
    if (!parsed.success) throw new Error(z.prettifyError(parsed.error));
    const card = parsed.data;
    if (github) {
      const problem = githubProblem(github, card.layout === "multi" ? card.projects.map((p) => p.folder) : []);
      if (problem) throw new Error(problem);
    }
    this.db.prepare("UPDATE setup_cards SET content = ?, state = 'confirmed' WHERE id = ?").run(JSON.stringify(card), cardId);
    this.db.prepare("UPDATE project_setup SET state = 'confirmed', github = ?, confirmed_at = ? WHERE id = 1").run(github ? JSON.stringify(github) : null, this.iso());
    this.opts.planning.seedMessage(this.topicId, "owner", `Confirmed the setup:\n\n${describeCard(card, github)}`);
    this.changed();
    this.opts.toHub({ type: "setup.confirmed", card, github });
  }

  /**
   * At the host's start. Returns whether the creation has just finished: the coordinator then drops
   * the discussion's lead session, so a fresh one reads the new CLAUDE.md (decision 11).
   */
  begin(): boolean {
    const phase = this.opts.setup?.phase;
    if (this.state === "confirmed" && phase === "discuss") {
      // The hub stopped before it took the confirmation: send it again (it ignores a second one).
      const c = this.db.prepare("SELECT content FROM setup_cards WHERE state = 'confirmed'").get() as Row;
      this.opts.toHub({ type: "setup.confirmed", card: JSON.parse(String(c.content)) as SetupCard, github: this.github });
      return false;
    }
    if (phase !== "write" || !this.discussing) return false;
    // The names may have changed on a retry, or the owner continued local only.
    const github = this.opts.setup!.github ?? null;
    this.db.prepare("UPDATE project_setup SET state = 'writing', github = ? WHERE id = 1").run(github ? JSON.stringify(github) : null);
    this.opts.planning.setupTopic = null;
    return true;
  }

  /** What the fresh lead is told (and again after a restart, until it's done). */
  writingEvent(): string {
    const c = this.db.prepare("SELECT content FROM setup_cards WHERE state = 'confirmed'").get() as Row;
    const card = JSON.parse(String(c.content)) as SetupCard;
    const github = this.github;
    let talk = this.opts.planning.transcript(this.topicId);
    if (talk.length > DISCUSSION_LIMIT) talk = `… (start cut)\n${talk.slice(-DISCUSSION_LIMIT)}`;
    return [
      `This is a new project, "${String(this.row!.name)}". Its structure was just created from templates (docs and git only, no code). Fill in the docs now.`,
      `The confirmed setup:\n${describeCard(card, github)}`,
      `The discussion it came from:\n${talk}`,
      "Do this:",
      "1. Read the root CLAUDE.md, README.md and features/README.md, and each sub-project's CLAUDE.md. The templates already hold the card's facts; write them out properly from the discussion: the goal, the users, the settled decisions with their reasons (write \"reason not recorded\" when none was given), how the projects work together, each project's role and stack. Mark what is undecided as \"To be decided\". Keep the development process as it is. The docs are in English unless the owner asked otherwise. Write no code and no feature documents yet.",
      github
        ? `2. Check that the repository addresses in the docs match: https://github.com/${github.account}/${github.root}${Object.values(github.repos).map((r) => `, https://github.com/${github.account}/${r}`).join("")}.`
        : "2. The project is local only for now: it has no remote, so the docs shouldn't link to GitHub.",
      `3. Commit with commit_docs: the sub-projects first, then the root${github ? ", with push: true (the owner's confirmation covers these pushes; later ones need approval as usual)" : " (nothing is pushed)"}.`,
      "4. Call setup_done.",
      `5. Then ask the owner in topic ${this.topicId} (reply_topic, in the language they used) what the first product feature should be. When they say, start its discussion as the CLAUDE.md describes.`,
    ].join("\n");
  }

  done(): void {
    if (this.state !== "writing") throw new Error("there is no setup to finish");
    this.db.prepare("UPDATE project_setup SET state = 'done' WHERE id = 1").run();
    this.changed();
    this.opts.toHub({ type: "setup.done" });
  }

  /** Decision 9: refused here, not only by the instructions. */
  guard(toolName: string): string | null {
    if (DISCUSSION_TOOLS.has(toolName) || toolName.startsWith("mcp__huddle__")) return null;
    return "the project is still being discussed: you can only write to the owner (reply_owner), show the setup (show_setup) and search the web.";
  }

  /** The lead's tools during the discussion. */
  discussionTools(): ToolDef[] {
    return [
      {
        name: "reply_owner",
        description:
          "Write to the owner in the setup discussion (markdown is fine). quickReplies: up to 6 short answers to the message's main question, shown as buttons, the one you recommend first (it is marked as recommended; don't write that yourself). Leave them out when the question is open. The owner can always type instead.",
        schema: { text: z.string(), quickReplies: z.array(z.string().max(200)).max(6).optional() },
        handler: async (a) => {
          if (this.state !== "discussing") throw new Error("the setup is already confirmed");
          this.opts.planning.leadReply(this.topicId, String(a.text), a.quickReplies as string[] | undefined);
          return "sent to the owner";
        },
      },
      {
        name: "show_setup",
        description:
          "Show the setup card when you know enough to create the project; the owner confirms it or keeps talking (then show a new one, which replaces it). goal: what the product is, for whom and why, in a short paragraph. users: who it's for. layout: \"multi\" (a root repository with one submodule per project, recommended) or \"single\" (one repository, only for a single project and only if the owner chose it). projects: each with a name, a short lower-case folder (e.g. backend, app), its role in a sentence, and its stack (empty if undecided). decisions: what the owner has settled, each with its reason if given. undecided: what is still open. In English unless the owner asked for the docs in another language. Repository names and GitHub are the owner's to set on the card: don't ask about them.",
        schema: {
          goal: z.string(),
          users: z.string(),
          layout: z.enum(["multi", "single"]),
          projects: z.array(z.object({ name: z.string(), folder: z.string(), role: z.string(), stack: z.string() })),
          decisions: z.array(z.string()),
          undecided: z.array(z.string()),
        },
        handler: async (a) => `setup card ${this.show(a)} shown to the owner`,
      },
    ];
  }

  /** The extra tool while the docs are being written. */
  writingTools(): ToolDef[] {
    if (this.state !== "writing") return [];
    return [
      {
        name: "setup_done",
        description: "The new project's docs are filled in and committed: the project opens for the owner.",
        schema: {},
        handler: async () => {
          this.done();
          return "the project is ready";
        },
      },
    ];
  }
}

/** The card in markdown, for the record and the lead. */
export function describeCard(c: SetupCard, github: GithubChoice | null): string {
  return [
    `**Goal:** ${c.goal}`,
    c.users ? `**Users:** ${c.users}` : "",
    `**Structure:** ${c.layout === "multi" ? "a root repository with a submodule per project" : "one repository"}`,
    ...c.projects.map((p) => `- ${p.name} (${c.layout === "multi" ? `${p.folder}/` : "the repository"}): ${p.role}${p.stack ? `; ${p.stack}` : "; stack to be decided"}`),
    c.decisions.length ? `**Decided:**\n${c.decisions.map((d) => `- ${d}`).join("\n")}` : "",
    c.undecided.length ? `**To be decided:**\n${c.undecided.map((d) => `- ${d}`).join("\n")}` : "",
    github ? `**GitHub:** ${github.account}, ${github.visibility}: ${[github.root, ...Object.values(github.repos)].join(", ")}` : "**GitHub:** no, local only",
  ]
    .filter(Boolean)
    .join("\n");
}

export const SETUP_INSTRUCTIONS = `
# You are the lead of a new project in Huddle that is being set up
The hub owner has just started this project with nothing but a name. You talk with them in the Huddle app to learn what you need to create its structure: a root repository with the product's docs and one submodule per project (backend, apps…), documentation and git only, no code. Nobody reads your text replies: the owner only sees what you send with \`reply_owner\` and \`show_setup\`.

- Learn: the goal and who it's for; the projects inside and what each one is; each one's intended stack; anything already decided. With only one project, recommend a root plus one submodule (room to grow) and offer a single repository instead.
- Talk, don't interrogate: a few related points per message, react to what they said, suggest what they may not have thought of, and recommend where a choice matters. Use quickReplies when a choice helps. The owner may be on a phone: keep messages short.
- Write in the language the owner writes in.
- This is not the place to design features: each feature gets its own discussion after the setup. Stop when the structure is clear; what's open goes under \`undecided\`.
- You can search the web, e.g. to compare stacks. You have no files and no commands yet, and there is no code to look at.
- When you have enough, call \`show_setup\`. If the owner then wants changes, answer and show a new card. Only the owner can confirm it, on the card. Nothing is created before that.
- End your turn after each message and wait for the owner.
`;
