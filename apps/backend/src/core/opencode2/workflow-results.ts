/**
 * Workflow results, structured output and Orkestrator's MCP connections on
 * OpenCode 2.x sessions (to-do 0008, retired (`git show 17d28238c:docs/todo/agent-engines/0008-opencode-v2.md`), phase 5;
 * task 4: structured output moves to the workflow-result MCP tool).
 *
 * A result turn submits over a connection of its own:
 *
 * - its `agentMcp` carries the attempt's own credential, as every other
 *   agent's does, registered as the session's `orkestrator_wr_<id>` server
 *   (`mcp.ts`) and signed for this session. The connection names the attempt,
 *   so the prompt carries no key;
 * - the turn's own tools are granted for the turn only and restored after
 *   (`turn-grants.ts`), and every other session's rules deny them;
 * - a sub-agent inherits the grant, so Orkestrator refuses a call that
 *   OpenCode does not attribute to this session (`workflows/result-session.ts`).
 *
 * A `schema` turn without a result tool (`structured-output-v1`) keeps 1.x's
 * shape: the prompt asks for one final JSON value and `structured` parses the
 * run's last answer once the run has settled.
 *
 * Any other `agentMcp` is a tab's (or a pipeline worker's) own Orkestrator
 * connection, registered as that session's `orkestrator_tab_<id>` server,
 * with its design server beside it when the connection says `design`. A
 * turn's `agentMcp.artifacts` grant becomes the session's artifact-only
 * server (`turn-connections.ts` decides which turns carry one).
 */
import type { NativeAgentMcpServerAction } from "@orkestrator/protocol/native-agent";
import {
  tryParseStructuredOutputText,
  type JsonSchema,
  type StructuredOutputResult,
} from "@orkestrator/protocol/structured-output";
import {
  PromptRejectedError,
  ProviderDispatchPreparationError,
  type ProviderPrepareDispatchOptions,
  type ProviderSendOptions,
} from "../agent-provider-contract.js";
import { asRecord } from "../agent-provider-runtime.js";
import { openCodeWorkflowResultTurnProblem } from "./policy-rules.js";
import { isLinearFileWriteResultTool } from "../linear/index.js";
import type { OpenCode2McpServers } from "./mcp.js";
import {
  OPENCODE2_ARTIFACTS_MCP_PREFIX,
  OPENCODE2_DESIGN_MCP_PREFIX,
  OPENCODE2_LINEAR_FILES_MCP_PREFIX,
  OPENCODE2_RESULT_MCP_PREFIX,
  OPENCODE2_TAB_MCP_PREFIX,
} from "./permissions.js";
import type { OpenCode2TurnGrants } from "./turn-grants.js";
import { openCode2BackgroundReport, openCode2ShellReportMetadata } from "./transcript.js";
import {
  isOpenCode2IdleMessage,
  type OpenCode2AssistantMessage,
  type OpenCode2IdleMessage,
  type OpenCode2Message,
} from "./types.js";

type TurnOptions = ProviderPrepareDispatchOptions &
  Pick<ProviderSendOptions, "workflowResultKey" | "schema">;

/**
 * The schema constrains the *final* message, not the whole turn.
 *
 * `parseOpenCodeStructuredText` joins the answer's text parts and recovers the
 * last well-formed document, so prose before that document is safe.
 * Forbidding commentary outright left a long structured turn looking silent
 * to anyone watching the tab.
 */
export function openCodeStructuredPrompt(prompt: string, schema: JsonSchema): string {
  return `${prompt}\n\n## Required OpenCode output\n\nEnd your turn with exactly one JSON value matching this JSON Schema. That final message must be the JSON value alone, not wrapped in Markdown and with no commentary around it.\n\nBefore that final message you may send ordinary prose progress updates. Keep them plain sentences: never send a JSON object or array as a progress update, and never draft or preview the final value.\n\n${JSON.stringify(schema)}`;
}

/**
 * Join an answer's text parts and recover the structured JSON value.
 * Reasoning parts are ignored so a thinking trace cannot be parsed as the
 * contract payload.
 */
export function parseOpenCodeStructuredText(parts: unknown): unknown {
  if (!Array.isArray(parts)) throw new Error("OpenCode returned no structured text");
  const text = parts
    .flatMap((part) => {
      const candidate = asRecord(part);
      return candidate?.type === "text" && typeof candidate.text === "string"
        ? [candidate.text]
        : [];
    })
    .join("")
    .trim();
  if (!text) throw new Error("OpenCode returned no structured text");

  const value = tryParseStructuredOutputText(text);
  if (value === undefined) throw new Error("OpenCode returned malformed structured text");
  return value;
}

/** Why this turn's workflow-result fields cannot run on 2.x, or null. */
export function openCode2WorkflowTurnProblem(options: TurnOptions): string | null {
  if (Boolean(options.workflowResultTool) !== (options.agentMcp?.sessionBound === true)) {
    return "OpenCode workflow-result tool configuration is incomplete";
  }
  if (options.workflowResultTool && options.schema) {
    return "A turn submits its result through the tool or as structured output, not both";
  }
  return openCodeWorkflowResultTurnProblem(options);
}

export class OpenCode2WorkflowTurns {
  constructor(
    private readonly mcp: OpenCode2McpServers,
    private readonly grants: OpenCode2TurnGrants,
    private readonly beforeDispatch: (sessionId: string) => Promise<void>,
  ) {}

  /**
   * Register the connections this turn will use, and drop a previous turn's
   * design or artifact server this one does not have. Nothing is dispatched.
   */
  async prepare(sessionId: string, options: TurnOptions & { readOnly?: boolean }): Promise<void> {
    const problem = openCode2WorkflowTurnProblem(options);
    if (problem) throw new ProviderDispatchPreparationError(problem);
    const connection = options.agentMcp;
    if (!connection) {
      // A grant is one turn's: a turn without one never keeps the previous turn's.
      await Promise.all([
        this.mcp.removeSessionServer(OPENCODE2_ARTIFACTS_MCP_PREFIX, sessionId),
        this.mcp.removeSessionServer(OPENCODE2_LINEAR_FILES_MCP_PREFIX, sessionId),
        this.mcp.removeSessionServer(OPENCODE2_RESULT_MCP_PREFIX, sessionId),
      ]);
      return;
    }
    const result = connection.sessionBound === true;
    // This dispatch decides which session owns the attempt. The result tools
    // refuse the unbound credential, so a connection that cannot sign one fails closed.
    const attemptToken = connection.sessionToken?.(sessionId) ?? connection.token;
    const linearFiles =
      result && !options.readOnly && isLinearFileWriteResultTool(options.workflowResultTool);
    // Design tools refuse workflow credentials, so only a tab-scoped connection carries them.
    const design = !result && connection.design === true;
    const artifacts = connection.artifacts?.token;
    const tabConnection = options.readOnly
      ? connection.readOnlyToken && { ...connection, token: connection.readOnlyToken }
      : connection;
    await Promise.all([
      linearFiles
        ? this.mcp.ensureLinearFiles(sessionId, connection.url, attemptToken)
        : this.mcp.removeSessionServer(OPENCODE2_LINEAR_FILES_MCP_PREFIX, sessionId),
      result
        ? this.mcp.ensureResult(sessionId, { url: connection.url, token: attemptToken })
        : this.mcp.removeSessionServer(OPENCODE2_RESULT_MCP_PREFIX, sessionId),
      result
        ? undefined
        : tabConnection
          ? this.mcp.ensureTab(sessionId, tabConnection)
          : this.mcp.removeSessionServer(OPENCODE2_TAB_MCP_PREFIX, sessionId),
      design && tabConnection
        ? this.mcp.ensureDesign(sessionId, tabConnection)
        : this.mcp.removeSessionServer(OPENCODE2_DESIGN_MCP_PREFIX, sessionId),
      artifacts
        ? this.mcp.ensureArtifacts(sessionId, connection.url, artifacts)
        : this.mcp.removeSessionServer(OPENCODE2_ARTIFACTS_MCP_PREFIX, sessionId),
    ]);
  }

  /** The prompt as sent: a structured-output turn asks for one final JSON value. */
  shapePrompt(prompt: string, options: Pick<ProviderSendOptions, "schema">): string {
    return options.schema ? openCodeStructuredPrompt(prompt, options.schema) : prompt;
  }

  /**
   * Grant the turn and send its prompt, exclusively for the session. A grant
   * that fails sends nothing (`notSent`); a definitive refusal restores the
   * grant at once; an ambiguous one keeps it, because the turn may be running.
   */
  dispatch(
    sessionId: string,
    options: ProviderSendOptions,
    send: () => Promise<void>,
    notSent: () => void,
  ) {
    return this.grants.runExclusive(sessionId, async () => {
      try {
        await this.beforeDispatch(sessionId);
        await this.prepare(sessionId, options);
        await this.begin(sessionId, options);
      } catch (error) {
        notSent();
        throw error;
      }
      try {
        await send();
      } catch (error) {
        if (error instanceof PromptRejectedError) {
          await this.grants.settle(sessionId, options.requestId).catch(() => undefined);
        }
        throw error;
      }
    });
  }

  private begin(sessionId: string, options: ProviderSendOptions): Promise<void> {
    return this.grants.begin(sessionId, {
      requestId: options.requestId,
      ...(options.readOnly ? { readOnly: true } : {}),
      ...(options.reviewShellPolicy ? { reviewShellPolicy: options.reviewShellPolicy } : {}),
      ...(options.workflowResultTool
        ? {
            workflowResultTool: options.workflowResultTool,
            ...(options.workflowResultSlots
              ? { workflowResultSlots: options.workflowResultSlots }
              : {}),
            ...(options.workflowResultExtraTools
              ? { workflowResultExtraTools: options.workflowResultExtraTools }
              : {}),
          }
        : {}),
    });
  }

  /**
   * Whether `requestId` is finished: false while its run is still in
   * progress (an idle read made before this lock may be obsolete), true once
   * it has settled, its grant restored if it holds one. A request not in the
   * scanned history holding no grant answers true, as on 1.x.
   */
  settleTurn(
    sessionId: string,
    requestId: string,
    history: () => Promise<readonly OpenCode2Message[]>,
    /** True when the session's open run was cut short by a server stop (`restart-cut.ts`). */
    cutByStop: () => Promise<boolean>,
    /**
     * True while a background sub-agent or shell will report and wake a run that
     * belongs to this request (`background-subagents.ts`): the grant stays.
     */
    backgroundLive: (run: OpenCode2RequestRun) => Promise<boolean>,
  ): Promise<boolean> {
    return this.grants.runExclusive(sessionId, async () => {
      const owner = await this.grants.owner(sessionId);
      const holdsGrant = owner?.requestId === requestId && !owner.settled;
      const run = openCode2RequestRun(await history(), requestId);
      if (!run) return !holdsGrant;
      if (!run.idle && !(run.superseded && !holdsGrant) && !(await cutByStop())) return false;
      if (run.idle) {
        if (await backgroundLive(run)) return false;
        const reconciled = openCode2RequestRun(await history(), requestId);
        // A different run boundary may itself have launched more work.
        if (reconciled?.idle?.id !== run.idle.id) return false;
      }
      if (holdsGrant) await this.grants.settle(sessionId, requestId);
      return true;
    });
  }

  /** Drop a closed session's own connections (tab, design, artifacts, results). */
  closeSession(sessionId: string): Promise<void> {
    return this.mcp.removeSession(sessionId);
  }

  mcpServers(signal?: AbortSignal) {
    return this.mcp.userServers(signal);
  }

  mcpServerAction(serverId: string, action: NativeAgentMcpServerAction) {
    return this.mcp.userServerAction(serverId, action);
  }
}

export interface OpenCode2RequestRun {
  assistants: OpenCode2AssistantMessage[];
  idle?: OpenCode2IdleMessage;
  shellIds: ReadonlySet<string>;
  /** A different input or shell owns the latest run. */
  superseded: boolean;
}

/**
 * One request's run in persisted history (oldest first). A shell report
 * wakes the request that launched its shell, even across intervening input.
 * Sub-agent reports retain their existing adjacent-run behavior.
 */
export function openCode2RequestRun(
  rows: readonly OpenCode2Message[],
  requestId: string,
): OpenCode2RequestRun | undefined {
  const start = rows.findIndex((row) => carriesRequest(row, requestId));
  if (start < 0) return undefined;
  const assistants: OpenCode2AssistantMessage[] = [];
  const shellIds = new Set<string>();
  let idle: OpenCode2IdleMessage | undefined;
  let ownsRun = true;
  let adjacent = false;
  let atBoundary = false;
  let superseded = false;
  for (const row of rows.slice(start + 1)) {
    if (row.type === "user" && asRecord(row.metadata?.orkestrator)?.steer !== true) {
      superseded = true;
      ownsRun = false;
      adjacent = false;
      atBoundary = false;
    } else if (isOpenCode2IdleMessage(row)) {
      if (ownsRun) idle = row;
      adjacent = ownsRun;
      atBoundary = true;
      ownsRun = false;
    } else if (atBoundary) {
      const shell = openCode2ShellReportMetadata(row);
      ownsRun = shell
        ? typeof shell.shellID === "string" && shellIds.has(shell.shellID)
        : adjacent && openCode2BackgroundReport(row);
      if (shell && !ownsRun) superseded = true;
      if (ownsRun) {
        idle = undefined;
        superseded = false;
      }
      atBoundary = false;
      adjacent = false;
    } else if (ownsRun && row.type === "assistant") {
      const assistant = row as OpenCode2AssistantMessage;
      assistants.push(assistant);
      for (const part of assistant.content ?? []) {
        if (part.type !== "tool" || part.name !== "shell") continue;
        const shellId = part.state?.metadata?.shellID;
        if (typeof shellId === "string") shellIds.add(shellId);
      }
    }
  }
  return { assistants, idle, shellIds, superseded };
}

/**
 * The structured result of a `schema` turn: null until its run has settled
 * (or when the request is not in the scanned history), then the parsed final
 * answer, or a typed failure.
 */
export function openCode2StructuredResult<T>(
  run: OpenCode2RequestRun,
  requestId: string,
): StructuredOutputResult<T> | null {
  if (!run?.idle) return null;
  const failure = (code: "provider_error" | "malformed_output", message: string) => ({
    ok: false as const,
    provider: "opencode" as const,
    requestId,
    error: { code, message, provider: "opencode" as const, retryable: true },
  });
  if (run.idle.outcome !== "succeeded") {
    return failure("provider_error", "OpenCode did not produce a structured result");
  }
  const final = run.assistants.findLast((row) =>
    row.content?.some((part) => part.type === "text" && part.text.trim()),
  );
  try {
    const value = parseOpenCodeStructuredText(final?.content);
    return { ok: true, provider: "opencode", requestId, value: value as T };
  } catch {
    return failure("malformed_output", "OpenCode did not produce a valid JSON result");
  }
}

function carriesRequest(row: OpenCode2Message, requestId: string): boolean {
  const orkestrator = (row.metadata as { orkestrator?: { requestId?: unknown } } | undefined)
    ?.orkestrator;
  return row.type === "user" && orkestrator?.requestId === requestId;
}
