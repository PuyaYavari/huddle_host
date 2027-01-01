// Running a Claude session turn (host 0003). The coordinator only sees `AgentRunner`;
// `SdkAgentRunner` runs it with the Claude Agent SDK in the host's clone, and the tests
// use a scripted fake that calls the same tool handlers.
import { createSdkMcpServer, query, tool, type HookCallback, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { z } from "zod";

export type Role = "lead" | "builder";

/** One of Huddle's tools: what the session sees, and the code that runs it. */
export interface ToolDef {
  name: string;
  description: string;
  schema: z.ZodRawShape;
  handler: (args: Record<string, unknown>) => Promise<string>;
}

export interface Turn {
  role: Role;
  prompt: string;
  /** The SDK session to resume; none starts a fresh session. */
  resume?: string;
  tools: ToolDef[];
  /** Huddle's instructions on top of Claude Code's and the codebase's CLAUDE.md. */
  instructions: string;
  /** Decides whether a built-in tool call may run (ownership, decision 3). */
  guard: (toolName: string, input: Record<string, unknown>) => string | null;
  /** Each tool call as the session makes it (host 0009: the activity log). */
  onStep?: (toolName: string, input: Record<string, unknown>, subagent: boolean) => void;
}

export interface TurnResult {
  sessionId: string | null;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  /** How full the session's context is, to start a fresh lead in time (decision 11). */
  contextTokens: number;
  /** The usage limit was hit (product decision 25). */
  limit?: { reason: string; resetsAt?: number };
  error?: string;
  text: string;
}

export interface AgentRunner {
  run(turn: Turn): Promise<TurnResult>;
}

export interface SdkRunnerOptions {
  cwd: string;
  /** "subscription": the claude.ai login on this machine; "apiKey": ANTHROPIC_API_KEY (product decision 26). */
  billing: "subscription" | "apiKey";
  model?: string;
  /** Per project behind the hub (product 0004 decision 19). */
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
  log?: (line: string) => void;
}

export class SdkAgentRunner implements AgentRunner {
  constructor(private readonly opts: SdkRunnerOptions) {}

  async run(turn: Turn): Promise<TurnResult> {
    const server = createSdkMcpServer({
      name: "huddle",
      version: "0.1.0",
      tools: turn.tools.map((t) =>
        tool(t.name, t.description, t.schema, async (args: Record<string, unknown>) => {
          try {
            return { content: [{ type: "text" as const, text: await t.handler(args) }] };
          } catch (e) {
            return { content: [{ type: "text" as const, text: `error: ${(e as Error).message}` }], isError: true };
          }
        }),
      ),
    });
    const guardHook: HookCallback = async (input) => {
      if (input.hook_event_name !== "PreToolUse") return {};
      const reason = turn.guard(input.tool_name, (input.tool_input ?? {}) as Record<string, unknown>);
      return reason ? { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } } : {};
    };
    const env = { ...process.env };
    // A subscription login must not be overridden by a key that happens to be set, and vice versa.
    if (this.opts.billing === "subscription") delete env.ANTHROPIC_API_KEY;
    else if (!env.ANTHROPIC_API_KEY) throw new Error("billing is apiKey but ANTHROPIC_API_KEY isn't set");

    const result: TurnResult = { sessionId: turn.resume ?? null, costUsd: 0, inputTokens: 0, outputTokens: 0, contextTokens: 0, text: "" };
    const q = query({
      prompt: turn.prompt,
      options: {
        cwd: this.opts.cwd,
        ...(turn.resume ? { resume: turn.resume } : {}),
        ...(this.opts.model ? { model: this.opts.model } : {}),
        ...(this.opts.effort ? { effort: this.opts.effort } : {}),
        env,
        // Claude Code's prompt plus Huddle's role; the codebase's CLAUDE.md comes from the project settings.
        systemPrompt: { type: "preset", preset: "claude_code", append: turn.instructions },
        settingSources: ["project"],
        mcpServers: { huddle: server },
        // Edits and builds freely in the host's clone (decision 4); the guard hook keeps each to its part.
        permissionMode: "bypassPermissions",
        allowDangerouslySkipPermissions: true,
        // Nobody sits at the host's terminal: questions go through Huddle's tools.
        disallowedTools: ["AskUserQuestion", "ExitPlanMode", "EnterPlanMode"],
        hooks: { PreToolUse: [{ hooks: [guardHook] }] },
        stderr: (d) => this.opts.log?.(`[${turn.role} stderr] ${d.trim()}`),
      },
    });
    try {
      for await (const m of q as AsyncIterable<SDKMessage>) this.observe(m, result, turn);
    } catch (e) {
      result.error = (e as Error).message;
      if (/usage limit|rate limit|429/i.test(result.error)) result.limit = { reason: result.error };
    }
    return result;
  }

  private observe(m: SDKMessage, r: TurnResult, turn: Turn): void {
    const role = turn.role;
    switch (m.type) {
      case "system":
        if (m.subtype === "init") {
          r.sessionId = m.session_id;
          this.opts.log?.(`${role} session ${m.session_id} (${m.model}, credential: ${m.apiKeySource === "none" ? "claude.ai login" : m.apiKeySource})`);
        }
        return;
      case "assistant": {
        const u = m.message.usage;
        if (u && !m.parent_tool_use_id) r.contextTokens = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
        // What each session does, for the owner reading the log (found missing when first used on a real project).
        for (const block of m.message.content ?? []) {
          if (block.type !== "tool_use") continue;
          this.opts.log?.(`${role} ${m.parent_tool_use_id ? "(subagent) " : ""}uses ${block.name.replace(/^mcp__huddle__/, "")}: ${summarize(block.input)}`);
          turn.onStep?.(block.name, (block.input ?? {}) as Record<string, unknown>, Boolean(m.parent_tool_use_id));
        }
        return;
      }
      case "rate_limit_event":
        if (m.rate_limit_info.status === "rejected") {
          r.limit = { reason: `usage limit reached (${m.rate_limit_info.rateLimitType ?? "limit"})`, resetsAt: m.rate_limit_info.resetsAt };
        }
        return;
      case "result": {
        r.sessionId = m.session_id;
        r.costUsd = m.total_cost_usd;
        const usage = Object.values(m.modelUsage ?? {});
        r.inputTokens = usage.reduce((s, x) => s + x.inputTokens + x.cacheReadInputTokens + x.cacheCreationInputTokens, 0);
        r.outputTokens = usage.reduce((s, x) => s + x.outputTokens, 0);
        if (m.subtype === "success") r.text = m.result;
        else r.error = m.subtype;
        if (m.is_error && (m as { api_error_status?: number | null }).api_error_status === 429 && !r.limit) r.limit = { reason: "usage limit reached" };
        return;
      }
    }
  }
}

/** A tool call's input in one short line: the telling field if there is one, else compact JSON. */
export function summarize(input: unknown): string {
  const i = (input ?? {}) as Record<string, unknown>;
  const key = ["command", "file_path", "pattern", "question", "text", "message", "feature", "summary", "url", "description"].find((k) => typeof i[k] === "string");
  const s = key ? String(i[key]) : JSON.stringify(i);
  const line = s.replace(/\s+/g, " ").trim();
  return line.length > 160 ? `${line.slice(0, 157)}...` : line;
}
