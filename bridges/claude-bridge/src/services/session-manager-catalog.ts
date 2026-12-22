import { createHash, randomUUID } from "node:crypto";
import { controlOnlyQuery } from "./control-only-query.js";
import type { McpServerStatus, Query, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type {
  NativeAgentMcpServer,
  NativeAgentMcpServerAction,
  NativeAgentSteerRejectedOutcome,
} from "@orkestrator/protocol/native-agent";
import { idleSteerPromptReply } from "@orkestrator/protocol/agent-slash-commands";
import { createLogger } from "@orkestrator/protocol/logger";
import { boundedWait } from "@orkestrator/protocol/node/bounded-wait";
import { redactSecrets } from "@orkestrator/protocol/secret-redaction";
import { mcpScope, type McpServerLayers } from "./mcp-runtime-status.js";
import {
  claudeExecutableOptions,
  generateMessageId,
  persistSessionMetadata,
  sessionOperationError,
  sessions,
  setClaudePermissionMode,
} from "./session-manager-core.js";
import { resetClaudeModelCatalogForTesting } from "./claude-model-catalog.js";
import { resetClaudeSignInForTesting } from "./claude-sign-in.js";
import { claudePermissionMode, claudeTurnPolicy } from "./claude-query-config.js";
import { eventEmitter } from "./event-emitter.js";
import { markTranscriptChanged } from "./transcript-revision.js";
import {
  awaitSteerReading,
  currentRolloutOffset,
  durableClaudeSessionId,
  persistSteerJournal,
  rememberSteer,
  readClaudeSteerReading,
  steerInputUuid,
  trackWaitingSteer,
  untrackWaitingSteer,
} from "./claude-steer-delivery.js";
import { idleSteerUserMessageId, recordPromptDispatch } from "./session-manager-lifecycle.js";
import { diagnosticErrorClass } from "./session-manager-prompt-turn-lifecycle.js";
import { ultracodeFlagSetting } from "./ultracode.js";
import type {
  ClaudeQueryControl,
  ClaudeSteerJournalEntry,
  PermissionMode,
  SessionState,
} from "../types/index.js";

const log = createLogger("bridge.claude");

export { readClaudeSteerReading } from "./claude-steer-delivery.js";
export { readClaudeAuthStatus } from "./claude-sign-in.js";

export function resetClaudeCatalogCachesForTesting(): void {
  resetClaudeSignInForTesting();
  resetClaudeModelCatalogForTesting();
}

/**
 * The foreground or warm query, unless it is shutting down.
 *
 * A control whose stdin is closed still answers `supportedCommands` and friends
 * on paper, but the CLI is on its way out and the SDK rejects the pending
 * request the moment stdout ends. Read-only callers are better served by a
 * cached answer than by a request that cannot land.
 */
export function readableControl(session: SessionState | undefined): SessionState["queryControl"] {
  if (!session) return undefined;
  const runtime = session.claudeRuntime;
  const control =
    session.queryControl ??
    (runtime?.state === "open" && !runtime.abortController.signal.aborted
      ? runtime.control
      : undefined);
  return control === session.queryControlDraining ? undefined : control;
}

/**
 * A control request that lost a race with its own CLI exiting.
 *
 * The SDK rejects every in-flight control request with this message when the
 * transport closes. It is not a fault: the answer is simply unavailable from
 * that query, and the caller should fall back rather than surface an error.
 */
export function isClosedTransportError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return (
    message.includes("Query closed before response received") ||
    message.includes("Query is closed") ||
    message.includes("Query has been closed")
  );
}

function rethrowUnlessClosedTransport(error: unknown): void {
  if (!isClosedTransportError(error)) throw error;
}

export type ClaudeSteerTestHooks = {
  beforePersistPrepared?: () => Promise<void>;
  afterPersistPrepared?: () => Promise<void>;
  beforePushInput?: () => Promise<void>;
  afterPushInput?: () => Promise<void>;
  beforePersistDispatched?: () => Promise<void>;
  failPersistPrepared?: boolean;
  failPersistDispatched?: boolean;
};

let steerTestHooks: ClaudeSteerTestHooks | undefined;

export function setClaudeSteerTestHooks(hooks?: ClaudeSteerTestHooks): void {
  steerTestHooks = hooks;
}

/**
 * `expectedRunId` asks about the attempt made for that run: a steer put back
 * in the queue is offered again under the same request id, and what became of
 * the earlier attempt says nothing about the later one.
 */
export function readClaudeSteerDispatch(
  sessionId: string,
  requestId: string,
  expectedRunId?: string,
): "dispatched" | "absent" | "unknown" {
  if (requestId === "orkestrator-steer-qualification") return "unknown";
  const entry = sessions.get(sessionId)?.steerJournal?.get(requestId);
  if (expectedRunId !== undefined && entry?.expectedRunId !== expectedRunId) return "unknown";
  if (entry?.state === "dispatched") return "dispatched";
  if (entry?.state === "absent" || entry?.state === "capacity-exceeded") return "absent";
  return "unknown";
}

function idleSteerMessageIds(requestId?: string): { userId: string; assistantId: string } {
  if (!requestId) {
    return { userId: generateMessageId(), assistantId: generateMessageId() };
  }
  return {
    userId: idleSteerUserMessageId(requestId),
    assistantId: `idle-steer-reply:${requestId}`,
  };
}

export async function answerIdleSteerPrompt(
  session: SessionState,
  prompt: string,
  requestId?: string,
): Promise<string | null> {
  const reply = idleSteerPromptReply(prompt, "Claude");
  if (!reply) return null;
  const { userId, assistantId } = idleSteerMessageIds(requestId);
  if (!session.messages.some((message) => message.id === userId)) {
    const userMessage = {
      id: userId,
      role: "user" as const,
      content: prompt,
      parts: [{ type: "text" as const, content: prompt }],
      createdAt: new Date().toISOString(),
    };
    const assistantMessage = {
      id: assistantId,
      role: "assistant" as const,
      content: reply,
      parts: [{ type: "text" as const, content: reply }],
      createdAt: new Date().toISOString(),
    };
    session.messages.push(userMessage, assistantMessage);
    markTranscriptChanged(session);
    session.localTranscript = [...(session.localTranscript ?? []), userMessage, assistantMessage];
    session.lastActivity = new Date();
    eventEmitter.emit({
      type: "message.updated",
      sessionId: session.id,
      data: { message: userMessage },
    });
    eventEmitter.emit({
      type: "message.updated",
      sessionId: session.id,
      data: { message: assistantMessage },
    });
  }
  if (requestId) {
    session.dispatchedRequestIds ??= new Set();
    session.dispatchedRequestIds.add(requestId);
    recordPromptDispatch(session.id, requestId, "already-processed");
  }
  try {
    await persistSessionMetadata(session);
  } catch {
    // The in-memory pair is still visible; the next durable write retries.
  }
  return reply;
}

function createProbe(): Query {
  return controlOnlyQuery({
    cwd: process.env.CWD || process.cwd(),
    env: { ...process.env },
    ...claudeExecutableOptions(),
  });
}

function mcpTransport(status: McpServerStatus): NativeAgentMcpServer["transport"] | undefined {
  const type = (status.config as { type?: unknown } | undefined)?.type;
  if (type === "stdio" || type === "sse" || type === "http") return type;
  if ((status.config as { command?: unknown } | undefined)?.command) return "stdio";
  if ((status.config as { url?: unknown } | undefined)?.url) return "http";
  return undefined;
}

/**
 * A server's error as served to the live panel: credential-shaped text (a
 * token in a URL or header an MCP server echoed) redacted, then bounded.
 * Redacted first so a cut never leaves part of a token behind.
 */
function mcpError(error: string): string {
  return redactSecrets(error).slice(0, 2_000);
}

function normalizeMcp(status: McpServerStatus, layers?: McpServerLayers): NativeAgentMcpServer {
  const mappedStatus = status.status === "pending" ? "connecting" : status.status;
  const tools = (status.tools ?? [])
    .map((tool) => tool.name)
    .filter(Boolean)
    .slice(0, 256);
  const actions: NativeAgentMcpServerAction[] =
    status.status === "disabled"
      ? ["enable"]
      : status.status === "needs-auth"
        ? ["sign-in", "reconnect", "disable"]
        : ["reconnect", "disable"];
  const transport = mcpTransport(status);
  return {
    id: status.name,
    name: status.serverInfo?.name || status.name,
    status: mappedStatus,
    scope: mcpScope(status.scope, status.name, status.source, layers),
    ...(transport ? { transport } : {}),
    toolCount: tools.length,
    ...(tools.length ? { tools } : {}),
    ...(status.error ? { error: mcpError(status.error) } : {}),
    actions,
  };
}

function liveMcpInventory(
  session: SessionState,
  statuses: McpServerStatus[],
): NativeAgentMcpServer[] {
  return statuses.slice(0, 128).map((status) => normalizeMcp(status, session.mcpServerLayers));
}

/** The last inventory, seeded from the init rows when no CLI answered a read. */
function retainedMcpInventory(session: SessionState): NativeAgentMcpServer[] | undefined {
  if (!session.mcpInventory && session.initData?.mcpServers) {
    session.mcpInventory = session.initData.mcpServers.slice(0, 128).map((server) => ({
      id: server.name,
      name: server.name,
      status: server.status,
      actions:
        server.status === "disabled"
          ? ["enable"]
          : server.status === "needs-auth"
            ? ["sign-in", "reconnect", "disable"]
            : ["reconnect", "disable"],
      ...(server.scope ? { scope: server.scope } : {}),
      ...(server.transport ? { transport: server.transport } : {}),
      ...(server.tools
        ? { tools: server.tools.slice(0, 256), toolCount: server.tools.length }
        : {}),
      ...(server.error ? { error: mcpError(server.error) } : {}),
    }));
  }
  return session.mcpInventory;
}

/**
 * Rows served when no CLI can answer for them.
 *
 * A row keeps its last reported state while no CLI runs, but `connecting`
 * claims work in progress, and with no CLI nothing is connecting: the init
 * frame's `pending` rows would otherwise read `connecting` until the next
 * turn. The stored row is left as it was, so a running CLI's next answer is
 * what replaces it.
 */
function inventoryWithoutCli(rows: NativeAgentMcpServer[] | undefined): NativeAgentMcpServer[] {
  return (rows ?? []).map((row) =>
    row.status === "connecting" ? { ...row, status: "unknown" } : row,
  );
}

/**
 * Put a probe's answer for the one server it acted on into the session's list.
 *
 * A probe is a bare CLI: it has none of the servers the bridge passes inline
 * (Orkestrator's own) and reads the files by its own rules, so its list is not
 * this session's. The row keeps the layer the session loaded it from, and a
 * name the session never listed stays out. The next read from a running CLI
 * replaces the whole list.
 */
function applyProbeMcpStatus(
  session: SessionState,
  serverId: string,
  statuses: McpServerStatus[],
): void {
  const status = statuses.find((candidate) => candidate.name === serverId);
  if (!status) return;
  const inventory = retainedMcpInventory(session);
  session.mcpInventory = inventory?.map((row) => {
    if (row.id !== serverId) return row;
    const updated = normalizeMcp(status, session.mcpServerLayers);
    return { ...updated, scope: row.scope ?? updated.scope };
  });
}

export async function readSessionMcpServers(sessionId: string): Promise<NativeAgentMcpServer[]> {
  const session = sessions.get(sessionId);
  if (!session) return [];
  const control = readableControl(session);
  if (control?.mcpServerStatus) {
    try {
      session.mcpInventory = liveMcpInventory(session, await control.mcpServerStatus());
    } catch (error) {
      // Keep the last inventory rather than failing the read; the turn query
      // exited before it could answer.
      rethrowUnlessClosedTransport(error);
      return inventoryWithoutCli(retainedMcpInventory(session));
    }
    return session.mcpInventory ?? [];
  }
  // Also the probe path: a probe is closed by the time its action returns, so
  // a row it left `connecting`, and every row it did not touch, has no CLI.
  return inventoryWithoutCli(retainedMcpInventory(session));
}

export async function performSessionMcpAction(
  sessionId: string,
  serverId: string,
  action: NativeAgentMcpServerAction,
): Promise<{ url?: string }> {
  const session = sessions.get(sessionId);
  if (!session) throw new Error("Session not found");
  const live = readableControl(session);
  // The sign-in link arrives through `onElicitation` as a parked `mcp-url`
  // card, which only a live CLI has. A probe has no `onElicitation` and is
  // closed straight after, so reconnecting there would send the link nowhere.
  if (!live && action !== "reconnect" && action !== "enable" && action !== "disable") {
    throw new Error(
      "Claude can sign in to an MCP server only while this session's Claude is running. Send a message, then sign in again; the sign-in link appears as a card in the conversation.",
    );
  }
  let probe: Query | undefined;
  const control = live ?? (probe = createProbe());
  try {
    if (action === "reconnect") await control.reconnectMcpServer?.(serverId);
    else if (action === "enable") await control.toggleMcpServer?.(serverId, true);
    else if (action === "disable") await control.toggleMcpServer?.(serverId, false);
    else {
      // Claude's OAuth URL is delivered by onElicitation; reconnecting a
      // needs-auth server is what asks the server to emit that request.
      await control.reconnectMcpServer?.(serverId);
    }
    if (control.mcpServerStatus) {
      const statuses = await control.mcpServerStatus();
      if (probe) applyProbeMcpStatus(session, serverId, statuses);
      else session.mcpInventory = liveMcpInventory(session, statuses);
    }
    return {};
  } finally {
    await Promise.resolve(probe?.close()).catch(() => undefined);
  }
}

/** How long an "Interrupt and send" waits for each of the CLI's answers. */
const STEER_INTERRUPT_WAIT_MS = 2_000;

/**
 * Stop the current step for a steer that is about to be pushed. Best effort:
 * where it fails, the steer waits for the step like any other. Whether the CLI
 * confirmed it is what the user is told, so a timeout is not a success.
 *
 * Not `priority: "now"`: a running command ignores that and runs to its end,
 * while an interrupt stops it at once (`test-fixtures/claude-steer-priority.json`).
 * The turn is not marked as stopped by the user: the steer continues it, and
 * the interrupted result is skipped as superseded.
 */
async function interruptForSteer(control: ClaudeQueryControl): Promise<boolean> {
  if (!control.interrupt) return false;
  try {
    return (await boundedWait(control.interrupt(), STEER_INTERRUPT_WAIT_MS)).settled;
  } catch (error) {
    log.warn("steer.interrupt-failed", { errorClass: diagnosticErrorClass(error) });
    return false;
  }
}

/**
 * Take back the steers the CLI has not read, so the urgent one is what Claude
 * reads next. The CLI reports each as `cancelled`, which makes it `unread`, and
 * the backend returns it to the queue. One it is already reading stays.
 *
 * One at a time by id rather than `interrupt({ cancelQueued: true })`: that
 * also drops the report of a background command that has just finished, which
 * a stop can afford and a turn that continues cannot.
 */
async function withdrawEarlierSteers(
  session: SessionState,
  control: ClaudeQueryControl,
): Promise<void> {
  const waiting = Array.from(session.waitingSteers?.keys() ?? []);
  if (!waiting.length || !control.cancelAsyncMessage) return;
  try {
    await boundedWait(
      Promise.all(waiting.map((uuid) => control.cancelAsyncMessage!(uuid))),
      STEER_INTERRUPT_WAIT_MS,
    );
  } catch (error) {
    log.warn("steer.withdraw-failed", { errorClass: diagnosticErrorClass(error) });
  }
}

/**
 * Write `text` into the running turn as a mid-turn message.
 *
 * It waits for the current step (`claude-steer-delivery.ts`), so `applied`
 * means the CLI holds it, not that the model has read it. With `interrupt` the
 * current step is stopped first and the text is what Claude reads next: steers
 * still waiting are withdrawn for it.
 *
 * `relayed` marks text the user did not write: agent mail a backend relays
 * into the turn. Since Claude Code 2.1.332 a mid-turn message counts as the
 * user's own where feature flags are not fetched, and the CLI asks hosts to
 * mark relayed text `isSynthetic: true`. At 2.1.335 such a message still
 * reaches the model, but the CLI writes it with `isMeta: true` and the SDK's
 * `getSessionMessages` leaves it out, so a reload loses the bubble
 * (`claude-synthetic-steer.live-probe.ts`). The backend's mail steer therefore
 * does not ask for it; the option stays for when a reload keeps such text.
 */
export async function steerClaudeSession(
  sessionId: string,
  text: string,
  requestId: string,
  expectedRunId: string,
  options: { relayed?: boolean; interrupt?: boolean } = {},
): Promise<"applied" | "idle" | "mismatch" | "unknown" | NativeAgentSteerRejectedOutcome> {
  const capacityRefusal: NativeAgentSteerRejectedOutcome = {
    outcome: "rejected",
    reason: "steer-capacity-exceeded",
    requestId,
  };
  const session = sessions.get(sessionId);
  const inputDigest = createHash("sha256").update(text).digest("hex");
  const previous = session?.steerJournal?.get(requestId);
  // Put back in the queue unread and now steered into a later turn: that is a
  // new attempt, because this one is proven never to have been delivered.
  const offeredAgain =
    previous !== undefined &&
    (previous.reading === "unread" || previous.state === "absent") &&
    previous.inputDigest === inputDigest &&
    previous.expectedRunId !== expectedRunId;
  if (previous && !offeredAgain) {
    if (previous.inputDigest !== inputDigest || previous.expectedRunId !== expectedRunId) {
      return "unknown";
    }
    // Withdrawn unread: this attempt will never be delivered.
    if (previous.reading === "unread") return "idle";
    if (previous.state === "dispatched") {
      return outcomeOfReading(await readClaudeSteerReading(sessionId, requestId));
    }
    if (previous.state === "absent") return "idle";
    if (previous.state === "capacity-exceeded") return capacityRefusal;
    return "unknown";
  }
  if (!session || session.status !== "running" || !session.queryControl?.pushInput) {
    if (session) {
      rememberSteer(session, {
        requestId,
        inputDigest,
        expectedRunId,
        state: "absent",
        createdAt: Date.now(),
      });
      await persistSteerJournal(session);
    }
    return "idle";
  }
  if (String(session.latestTurnGeneration ?? "") !== expectedRunId) return "mismatch";
  if (!durableClaudeSessionId(session)) return "unknown";

  // Journaled before anything is awaited, so a concurrent retry of this id
  // finds it and never writes a second copy.
  const entry: ClaudeSteerJournalEntry = {
    requestId,
    inputDigest,
    expectedRunId,
    state: "prepared",
    createdAt: Date.now(),
    ...(offeredAgain ? { inputUuid: randomUUID() } : {}),
  };
  const uuid = steerInputUuid(entry);
  rememberSteer(session, entry);
  const rolloutOffset = await currentRolloutOffset(session);
  if (rolloutOffset !== undefined) entry.rolloutOffset = rolloutOffset;
  await steerTestHooks?.beforePersistPrepared?.();
  const preparedOk = steerTestHooks?.failPersistPrepared
    ? false
    : await persistSteerJournal(session);
  await steerTestHooks?.afterPersistPrepared?.();
  if (!preparedOk) return "unknown";

  const message: SDKUserMessage = {
    type: "user",
    message: { role: "user", content: [{ type: "text", text }] },
    parent_tool_use_id: null,
    priority: "next",
    uuid: uuid as SDKUserMessage["uuid"],
    session_id: session.sdkSessionId,
    ...(options.relayed === true ? { isSynthetic: true } : {}),
  };
  await steerTestHooks?.beforePushInput?.();
  // Every await above and below can outlast the turn. The turn that follows is
  // another run: it must neither be interrupted nor be handed this steer.
  const controlOfThisRun = (): ClaudeQueryControl | undefined =>
    session.status === "running" && String(session.latestTurnGeneration ?? "") === expectedRunId
      ? session.queryControl
      : undefined;
  const neverSent = async (): Promise<"idle"> => {
    entry.state = "absent";
    await persistSteerJournal(session);
    return "idle";
  };
  const control = controlOfThisRun();
  if (!control?.pushInput) return neverSent();
  let pushed: boolean | "capacity-exceeded" | undefined;
  if (options.interrupt) {
    pushed = control.reserveInput?.(uuid);
    if (pushed === false) return neverSent();
    if (pushed !== "capacity-exceeded") {
      await withdrawEarlierSteers(session, control);
      if (controlOfThisRun() !== control) return neverSent();
      if (await interruptForSteer(control)) entry.interrupted = true;
      if (controlOfThisRun() !== control) return neverSent();
    }
  }
  if (pushed !== "capacity-exceeded") {
    trackWaitingSteer(session, entry, text, options.relayed === true);
    pushed = control.pushInput(message);
    if (pushed !== true) untrackWaitingSteer(session, uuid);
  }
  await steerTestHooks?.afterPushInput?.();
  if (pushed !== true) {
    entry.state = pushed === "capacity-exceeded" ? "capacity-exceeded" : "unknown";
    await persistSteerJournal(session);
    return pushed === "capacity-exceeded" ? capacityRefusal : "unknown";
  }

  entry.state = "dispatched";
  // The model may have read it while this function was suspended.
  entry.reading ??= "waiting";
  awaitSteerReading(session, uuid);
  await steerTestHooks?.beforePersistDispatched?.();
  const dispatchedOk = steerTestHooks?.failPersistDispatched
    ? false
    : await persistSteerJournal(session);
  if (!dispatchedOk) {
    entry.state = "prepared";
    return "unknown";
  }
  return outcomeOfReading(entry.reading);
}

/** A steer already settled when its sender is answered must not read as delivered. */
function outcomeOfReading(
  reading: ClaudeSteerJournalEntry["reading"],
): "applied" | "idle" | "unknown" {
  return reading === "unread" ? "idle" : reading === "unknown" ? "unknown" : "applied";
}

/** Whether the CLI confirmed the interrupt an "Interrupt and send" asked for. */
export function claudeSteerInterrupted(sessionId: string, requestId: string): boolean {
  return sessions.get(sessionId)?.steerJournal?.get(requestId)?.interrupted === true;
}

/**
 * Apply a settings change to the session's running CLI, if it has one.
 * Resolves with the permission mode the CLI says is now in effect when a mode
 * was asked for and reached it (see `setClaudePermissionMode`), else
 * `undefined`.
 */
export async function configureClaudeSession(
  session: SessionState,
  input: {
    model?: string;
    effort?: string;
    fastMode?: boolean;
    permissionMode?: PermissionMode;
    parameterValues?: Record<string, string | boolean>;
  },
): Promise<PermissionMode | undefined> {
  const control = session.queryControl ?? readableControl(session);
  if (!control) return undefined;
  let effectiveMode: PermissionMode | undefined;
  try {
    if (input.model !== undefined) await control.setModel?.(input.model);
    // Capped like a turn's mode: leaving plan mode must not lift an `ask` or
    // `deny` session into `bypassPermissions`.
    if (input.permissionMode !== undefined) {
      effectiveMode = await setClaudePermissionMode(
        control,
        claudePermissionMode(
          claudeTurnPolicy(session.executionPolicy, undefined),
          input.permissionMode,
        ),
      );
    }
    const settings: Record<string, unknown> = {
      ...ultracodeFlagSetting({
        parameterValues: input.parameterValues,
        effortChanged: input.effort !== undefined,
        fastModeChanged: input.fastMode !== undefined,
        modelChanged: input.model !== undefined,
        live: session.ultracodeApplied,
      }),
    };
    if (input.effort !== undefined) settings.effortLevel = input.effort;
    if (input.fastMode !== undefined) settings.fastMode = input.fastMode;
    if (Object.keys(settings).length > 0 && control.applyFlagSettings) {
      await control.applyFlagSettings(settings);
      if (typeof settings.ultracode === "boolean") {
        session.ultracode = settings.ultracode;
        session.ultracodeApplied = settings.ultracode;
      }
    }
    const thinking = input.parameterValues?.thinking;
    if (thinking === "disabled") await control.setMaxThinkingTokens?.(0, "omitted");
    else if (thinking === "adaptive") await control.setMaxThinkingTokens?.(null, "summarized");
    else if (typeof thinking === "string" && thinking.startsWith("budget-")) {
      const tokens = Number(thinking.slice("budget-".length));
      if (Number.isSafeInteger(tokens) && tokens > 0) {
        await control.setMaxThinkingTokens?.(tokens, "summarized");
      }
    }
  } catch (error) {
    // Unlike the read paths, a settings change that did not reach the CLI must
    // not look like it succeeded. A conflict is the honest answer: the turn
    // this control belonged to is over, and the next one will start from the
    // session's stored preferences.
    rethrowUnlessClosedTransport(error);
    throw sessionOperationError(
      "conflict",
      "The Claude turn ended before the settings change was applied",
    );
  }
  return effectiveMode;
}

/** `interrupt` can also withdraw the messages the CLI has not read. */
const CANCEL_QUEUED_CAPABILITY = "interrupt_cancel_queued_v1";

export async function gracefulInterruptClaudeSession(
  sessionId: string,
): Promise<{ interrupted: boolean; stillQueued: string[] }> {
  const session = sessions.get(sessionId);
  const control = session?.queryControl;
  if (!session || !control?.interrupt) return { interrupted: false, stillQueued: [] };
  // Before the request: the CLI can answer it with the turn's result first.
  session.interruptRequestedGeneration = session.latestTurnGeneration;
  // A stop ends the turn, so a steer still waiting must not start another one:
  // the CLI withdraws it, and the backend puts it back in the queue.
  const cancelQueued =
    Boolean(session.waitingSteers?.size) &&
    session.sdkCapabilities?.includes(CANCEL_QUEUED_CAPABILITY) === true;
  try {
    const receipt = await control.interrupt(cancelQueued ? { cancelQueued } : undefined);
    return { interrupted: true, stillQueued: receipt?.still_queued ?? [] };
  } catch (error) {
    // The turn ended on its own before the interrupt landed. That is the
    // outcome the caller wanted, so report it as done with nothing queued
    // rather than as a bridge fault.
    rethrowUnlessClosedTransport(error);
    return { interrupted: true, stillQueued: [] };
  }
}
