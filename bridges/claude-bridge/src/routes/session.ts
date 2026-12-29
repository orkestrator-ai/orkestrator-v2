import {
  BUG_REPORT_WORKSPACE_ENV,
  bugReportPolicyBeforeApprovalUpgrade,
} from "@orkestrator/protocol/bug-report";
import { sessionOperationError } from "../services/session-manager-core.js";
import { humanPromptObservation } from "@orkestrator/protocol/human-prompts";
// Session management routes
import { isValidMcpFormContent } from "@orkestrator/protocol/mcp-elicitation-form";
import { parseBase64ImageData } from "../services/image-attachment-data.js";
import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { sessionRuntimeHealthBody } from "./runtime-health-body.js";
import { BRIDGE_KNOWN_STATE_REVISION_PARAM } from "@orkestrator/protocol/bridge-state-revision";
import { sessionStateRevisions } from "../services/state-revision.js";
import { backgroundTasksForSnapshot } from "../services/background-task-snapshot.js";
import { claudeReportedPolicy, claudeTurnPolicy } from "../services/claude-query-config.js";
import { claudeSandboxRefusal } from "../services/claude-execution-sandbox.js";
import {
  holdPendingRequest,
  type ClaudeHoldFamily,
} from "../services/session-manager-interaction-holds.js";
import {
  DISPATCH_OUTCOME_LOST_KIND,
  NATIVE_AGENT_STEER_REJECTION_HTTP_STATUS,
  type BridgePromptDispatchStatus,
} from "@orkestrator/protocol/native-agent";
import { idleSteerPromptReply } from "@orkestrator/protocol/agent-slash-commands";
import {
  commandUnavailableResponse,
  readBridgePromptCommandFields,
} from "@orkestrator/protocol/agent-command-catalogue";
import { capabilityEvidenceBody } from "../services/capability-evidence.js";
import {
  createOrRecoverSession,
  getSession,
  peekSession,
  listSessions,
  getSessionMessages,
  sendPrompt,
  abortSession,
  answerQuestion,
  dismissQuestion,
  getPendingQuestions,
  getSessionInitData,
  claimPromptDispatch,
  getPromptDispatchState,
  restoredDispatchClaimLost,
  dispatchJournalProvesAbsent,
  persistedDispatchStatus,
  respondToPlanApproval,
  getPendingPlanApprovals,
  respondToInteraction,
  getPendingInteractions,
  reconcilePersistedSessions,
  ensurePersistedSession,
  hydratePersistedSessionMessages,
  renameSessionDurably,
  forkPersistedSession,
  rewindSessionFiles,
  stopBackgroundTask,
  setSessionPreferences,
  clearPromptSuggestion,
  readClaudeCommandCatalogue,
  refreshClaudeCommandCatalogue,
  resolveClaudeCommandInvocation,
  typedCommandUnavailableMessage,
  readSessionMcpServers,
  performSessionMcpAction,
  steerClaudeSession,
  answerIdleSteerPrompt,
  readClaudeSteerDispatch,
  readClaudeSteerReading,
  claudeSteerInterrupted,
  interruptForWaitingClaudeSteer,
  configureClaudeSession,
  gracefulInterruptClaudeSession,
  refreshClaudeContextUsage,
  assertClaudeRuntimeAccepts,
} from "../services/session-manager.js";
import {
  AGENT_INTERACTION_LIMITS,
  serializeClaudeQuestionAnswer,
} from "@orkestrator/protocol/agent-interactions";
import type {
  ClaudeElicitationContent,
  ClaudeInteractionResponse,
  CreateSessionResponse,
  SessionListResponse,
  MessagesResponse,
  PermissionMode,
} from "../types/index.js";
import { isJsonSchema } from "@orkestrator/protocol/structured-output";
import { parseWorkflowResultTurn } from "@orkestrator/protocol/workflow-results";
import {
  boundTranscriptResponse,
  parseTranscriptTailLimit,
  type TranscriptWindowMetadata,
} from "@orkestrator/protocol/node/transcript-window";
import {
  COMPACT_INSTRUCTIONS_MAX_LENGTH,
  isNativeAgentExecutionPolicy,
  parseCompactInstructionsBody,
  type NativeAgentReadiness,
} from "@orkestrator/protocol/native-agent";
import { claudeReadiness } from "../services/claude-sign-in.js";
import { turnOutcomeRecorded } from "../services/session-manager-turn-interruption.js";
import {
  executionPolicyWidenings,
  policyWideningRefusal,
  PolicyWideningRefusedError,
} from "@orkestrator/protocol/execution-policy-narrowing";
import { effectiveExecutionPolicy } from "../services/read-only-policy.js";
import {
  COORDINATOR_INSTRUCTIONS_APPLIED,
  readCoordinatorInstructions,
} from "./coordinator-instructions.js";
import { resolveUltracodeEffort } from "../services/ultracode.js";
import { registerSessionCloseRoute } from "./session-close.js";
import { registerCompactionNotesRoute } from "./session-project-notes.js";
import { readSessionActivityObservation } from "./session-activity.js";
import { registerSessionTranscriptRoutes } from "./session-transcript.js";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import { parseCapabilityPlugins } from "../services/capability-session-plugins.js";

const log = createLogger("bridge.claude");

const session = new Hono();
const TRANSCRIPT_GENERATION = randomUUID();
// Leave room for the small `{ "answers": ... }` JSON envelope while keeping
// the body consumed by Hono bounded before `c.req.json()` allocates a parsed
// object. The semantic answer payload is still capped separately below.
const MAX_QUESTION_ANSWER_REQUEST_BYTES =
  AGENT_INTERACTION_LIMITS.maxSerializedPayloadBytes + 1_024;
export const MAX_CLAUDE_TRANSCRIPT_RESPONSE_BYTES = 16 * 1024 * 1024;

export function boundClaudeTranscriptResponse(
  messages: MessagesResponse["messages"],
  tailMessages?: number,
): MessagesResponse & { messageWindow: TranscriptWindowMetadata } {
  const { messages: bounded, messageWindow } = boundTranscriptResponse(
    messages,
    MAX_CLAUDE_TRANSCRIPT_RESPONSE_BYTES,
    tailMessages === undefined ? {} : { tailMessages },
  );
  return { messages: bounded, messageWindow };
}

const questionAnswerBodyLimit = bodyLimit({
  maxSize: MAX_QUESTION_ANSWER_REQUEST_BYTES,
  onError: (c) => c.json({ error: "Question answer request is too large" }, 413),
});
const planApprovalBodyLimit = bodyLimit({
  maxSize: MAX_QUESTION_ANSWER_REQUEST_BYTES,
  onError: (c) => c.json({ error: "Plan approval response is too large" }, 413),
});
const interactionBodyLimit = bodyLimit({
  maxSize: MAX_QUESTION_ANSWER_REQUEST_BYTES,
  onError: (c) => c.json({ error: "Interaction response is too large" }, 413),
});
// Instructions are bounded in characters; a character is at most four UTF-8
// bytes, plus the JSON envelope and escapes.
const compactBodyLimit = bodyLimit({
  maxSize: COMPACT_INSTRUCTIONS_MAX_LENGTH * 6 + 1_024,
  onError: (c) => c.json({ error: "Compact request is too large" }, 413),
});
const holdBodyLimit = bodyLimit({
  maxSize: 1_024,
  onError: (c) => c.json({ error: "Hold request is too large" }, 413),
});

/** An MCP form answer: a flat object of the value types MCP allows. */
function isElicitationContent(value: unknown): value is ClaudeElicitationContent {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.values(value).every(
    (entry) =>
      typeof entry === "string" ||
      typeof entry === "boolean" ||
      (typeof entry === "number" && Number.isFinite(entry)) ||
      (Array.isArray(entry) && entry.every((item) => typeof item === "string")),
  );
}

/**
 * Map a session-manager refusal onto a status code.
 *
 * Reads a plain `code` property rather than testing `instanceof`: this module
 * reaches the session manager through an import boundary that tests replace
 * wholesale, so class identity is not stable across it but a string is. An
 * error with no code is a genuine fault and stays a 500. `unavailable` is a
 * refusal that provably did nothing (the prompt claim's preference lock stayed
 * busy), which the backend retries as "not processed".
 */
function sessionErrorStatus(error: unknown): 400 | 404 | 409 | 500 | 503 {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === "not_found") return 404;
  if (code === "conflict") return 409;
  if (code === "invalid") return 400;
  if (code === "unavailable") return 503;
  return 500;
}

/**
 * Whether the turn classified this rejection as a usage-limit refusal,
 * including from a rejected `rate_limit_event` with generic result wording.
 */
function isUsageLimitedRejection(error: unknown): boolean {
  try {
    return (error as { usageLimited?: unknown } | null)?.usageLimited === true;
  } catch {
    return false;
  }
}

/**
 * Whether the turn marked its rejection as the provider refusing it on the
 * account's or the service's state (`markProviderRefusalError`). Only the
 * mark counts: the error text cannot tell a refused login from a bridge fault.
 */
function isProviderRefusedRejection(error: unknown): boolean {
  try {
    return (error as { providerRefused?: unknown } | null)?.providerRefused === true;
  } catch {
    return false;
  }
}

/**
 * Whether the turn already logged this rejection itself, as `prompt.failed`,
 * `prompt.usage-limited` or `prompt.provider-refused`. The turn marks it with a plain
 * `turnFailureReported` property (`markTurnFailureReported` in the turn
 * lifecycle), read the same way as `usageLimited`.
 */
function isReportedTurnFailure(error: unknown): boolean {
  try {
    return (error as { turnFailureReported?: unknown } | null)?.turnFailureReported === true;
  } catch {
    return false;
  }
}

/**
 * Log a rejection after the route committed to accepting the prompt. An
 * unreported rejection needs an error here because the caller received 202
 * and cannot see the refusal in its response.
 */
export function logPromptProcessingFailure(error: unknown): void {
  if (!isReportedTurnFailure(error)) {
    log.error("prompt.processing-failed", { error: formatLogError(error) });
    return;
  }
  if (isUsageLimitedRejection(error)) {
    log.debug("prompt.processing-usage-limited");
    return;
  }
  if (isProviderRefusedRejection(error)) {
    log.debug("prompt.processing-provider-refused");
    return;
  }
  log.debug("prompt.processing-reported", { error: formatLogError(error) });
}

/**
 * The prompt existed but its window has closed — answered, dismissed, expired,
 * or the turn that raised it ended.
 *
 * 409, not 404: 404 says "no such session", which the client must surface as a
 * failure the user can retry. A closed window is neither a failure nor
 * retryable; the UI should quietly drop the card. Matches the Codex bridge's
 * approval contract so both agents speak one vocabulary.
 */
const STALE_PROMPT_STATUS = 409;

function stalePrompt(message: string): { error: string; status: "stale" } {
  return { error: message, status: "stale" };
}

/** A workflow turn's artifact-only grant (`agentMcp.artifacts.token`), when well-formed. */
function agentMcpArtifactsToken(record: Record<string, unknown>): string | undefined {
  const artifacts = record.artifacts;
  if (!artifacts || typeof artifacts !== "object" || Array.isArray(artifacts)) return undefined;
  const token = (artifacts as Record<string, unknown>).token;
  return typeof token === "string" && token.length > 0 && token.length <= 1024 ? token : undefined;
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

function isValidImageDataUrl(value: string): boolean {
  return parseBase64ImageData(value)?.mediaType !== undefined;
}

function isBoundedClaudeQuestionAnswers(
  value: unknown,
  questionCount: number,
): value is string[][] {
  if (!Array.isArray(value) || value.length !== questionCount) return false;
  if (value.length > AGENT_INTERACTION_LIMITS.maxQuestionsPerRequest) return false;
  if (
    Buffer.byteLength(JSON.stringify(value), "utf8") >
    AGENT_INTERACTION_LIMITS.maxSerializedPayloadBytes
  ) {
    return false;
  }
  return value.every(
    (answers) =>
      Array.isArray(answers) &&
      answers.length > 0 &&
      answers.length <= AGENT_INTERACTION_LIMITS.maxAnswerCount &&
      answers.every(
        (answer) =>
          typeof answer === "string" &&
          Buffer.byteLength(answer, "utf8") <= AGENT_INTERACTION_LIMITS.maxFreeTextBytes,
      ),
  );
}

// Create a new session
session.post("/create", async (c) => {
  try {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const title = body.title as string | undefined;
    const clientSessionKey = body.clientSessionKey as string | undefined;
    // Process authority wins. A coordinator bridge is launched for exactly
    // one conversation, so a request body cannot widen what it runs under.
    const policy = effectiveExecutionPolicy(
      isNativeAgentExecutionPolicy(body.policy) ? body.policy : undefined,
    );

    const newSession = policy
      ? await createOrRecoverSession(title, clientSessionKey, policy)
      : await createOrRecoverSession(title, clientSessionKey);
    log.info("session.created", { sessionId: newSession.id });

    const response: CreateSessionResponse = {
      sessionId: newSession.id,
      title: newSession.title,
    };

    return c.json(response, 201);
  } catch (error) {
    if (error instanceof PolicyWideningRefusedError) {
      log.warn("session.policy-widening-refused", { widened: error.widened.join(",") });
      return c.json(error.refusal(), 403);
    }
    log.error("session.create-failed", { error: formatLogError(error) });
    return c.json(
      { error: error instanceof Error ? error.message : "Failed to create session" },
      500,
    );
  }
});

// List all sessions
session.get("/list", async (c) => {
  // Best effort. Adopting on-disk sessions is an enrichment; a failing SDK or
  // an unreadable Claude home must not turn a previously infallible listing
  // into a 500 that also hides the in-memory sessions the user is working in.
  try {
    await reconcilePersistedSessions();
  } catch (error) {
    log.warn("sessions.reconcile-failed", { error: formatLogError(error) });
  }
  const sessions = listSessions();
  await Promise.all(sessions.map((s) => turnOutcomeRecorded(s)));

  const response: SessionListResponse = {
    sessions: sessions.map((s) => ({
      id: s.id,
      title: s.title,
      status: s.status,
      createdAt: s.createdAt.toISOString(),
      lastActivity: s.lastActivity.toISOString(),
      // Lets the shared resume picker say how much conversation a session
      // holds without reading any of it. A session reconciled from disk may
      // not have hydrated its transcript yet, which is "unknown", not zero.
      ...(Array.isArray(s.messages) ? { messageCount: s.messages.length } : {}),
    })),
  };

  return c.json(response);
});

/**
 * Materialize a session, turning a session-manager refusal into the same
 * structured body every other route returns.
 *
 * Without this the route fell through to Hono's default 500 — an empty body the
 * client cannot distinguish from a crash, for what is usually a conflict or a
 * missing rollout.
 */
async function resolveSession(
  id: string,
  failureMessage: string,
): Promise<
  | { ok: true; session: Awaited<ReturnType<typeof ensurePersistedSession>> }
  | { ok: false; body: { error: string }; status: 400 | 404 | 409 | 500 | 503 }
> {
  try {
    return { ok: true, session: getSession(id) ?? (await ensurePersistedSession(id)) };
  } catch (error) {
    log.error("session.resolve-failed", { action: failureMessage, error: formatLogError(error) });
    return {
      ok: false,
      body: { error: errorMessage(error, failureMessage) },
      status: sessionErrorStatus(error),
    };
  }
}

// Foreground ensure/adopt only. Materialize and touch as for a state read,
// but never load messages or claim anything about tasks or interactions.
// Reserve 404/405 for older bridges that lack this route.
session.get("/:id/liveness", async (c) => {
  const resolved = await resolveSession(c.req.param("id"), "Failed to load session");
  if (!resolved.ok) return c.json(resolved.body, resolved.status === 404 ? 500 : resolved.status);
  await turnOutcomeRecorded(resolved.session);
  return c.json({ status: resolved.session ? resolved.session.status : "missing" });
});

// Get session details
session.get("/:id", async (c) => {
  const id = c.req.param("id");
  const resolved = await resolveSession(id, "Failed to load session");
  if (!resolved.ok) return c.json(resolved.body, resolved.status);
  const sessionData = resolved.session;

  if (!sessionData) {
    return c.json({ error: "Session not found" }, 404);
  }

  // Background-task bookends live in the persisted transcript. A metadata-only
  // session materialized after bridge restart has not reduced them yet, so
  // serving it immediately would make this authoritative endpoint claim the
  // task set is empty. Hydrate before serializing the first snapshot.
  if (sessionData.persistedMessagesLoaded === false) {
    try {
      await hydratePersistedSessionMessages(id);
    } catch (error) {
      log.error("session.task-state-hydrate-failed", { error: formatLogError(error) });
      return c.json(
        { error: errorMessage(error, "Failed to hydrate session task state") },
        sessionErrorStatus(error),
      );
    }
  }

  // Last, right before the body is built: a caller told that the turn ended may
  // replace this process at once, and the next one reads only the disk.
  await turnOutcomeRecorded(sessionData);
  const body = {
    id: sessionData.id,
    title: sessionData.title,
    status: sessionData.status,
    turnStartedAt: sessionData.turnStartedAt,
    createdAt: sessionData.createdAt.toISOString(),
    lastActivity: sessionData.lastActivity.toISOString(),
    error: sessionData.error,
    ...(sessionData.status === "error" && sessionData.failedTurn
      ? { failedTurn: sessionData.failedTurn }
      : {}),
    // The provider's own refusal for a used-up plan, beside the failure only.
    ...(sessionData.status === "error" && sessionData.errorCode
      ? { errorCode: sessionData.errorCode }
      : {}),
    // The provider-neutral reason, beside the failure only, when the SDK's
    // API error code settled it; otherwise the backend reads `error`'s text.
    ...(sessionData.status === "error" && sessionData.failureReason
      ? { failureReason: sessionData.failureReason }
      : {}),
    // Structured, so a workflow continues the turn without matching text.
    // Only beside the failure it explains; the next turn clears it.
    ...(sessionData.status === "error" && sessionData.interruption
      ? {
          interruption: sessionData.interruption,
          // The request it cut short, so a workflow does not read the notice
          // as the outcome of a newer request that has not started yet.
          ...(sessionData.interruptedRequestId
            ? { interruptedRequestId: sessionData.interruptedRequestId }
            : {}),
        }
      : {}),
    structuredOutputRequestId: sessionData.structuredOutputRequestId,
    structuredOutput: sessionData.structuredOutput,
    contextUsage: sessionData.inProgressUsage ?? sessionData.usage,
    policy: claudeReportedPolicy(sessionData),
    // Kept past the turn's end, so a workflow that first looks once the turn
    // has finished still learns that its commands ran without the sandbox.
    ...(sessionData.readOnlyCommandSandboxOff !== undefined
      ? { readOnlyCommandSandbox: { state: "off", reason: sessionData.readOnlyCommandSandboxOff } }
      : {}),
    // Authoritative even before the first turn completes: rate-limit events
    // arrive mid-turn, long before there is a usage snapshot to carry them.
    rateLimits: sessionData.rateLimits,
    promptSuggestion: sessionData.promptSuggestion,
    // Turn-scoped progress hints: the backend projects them onto the running
    // indicator. Both are cleared when the turn ends.
    activity: sessionData.activity,
    thinkingTokens: sessionData.thinkingTokens,
    planMode: sessionData.planMode,
    turnId:
      sessionData.status === "running" && sessionData.latestTurnGeneration !== undefined
        ? String(sessionData.latestTurnGeneration)
        : undefined,
    // Bounded: the backend polls this resource every two seconds per tab.
    backgroundTasks: backgroundTasksForSnapshot(sessionData.backgroundTasks),
    retainedContinuationRequestIds: Array.from(sessionData.retainedContinuationRequestIds ?? []),
    completionBlockedByBackgroundTasks: sessionData.completionBlockedByBackgroundTasks === true,
    rewindInProgress: sessionData.rewindInProgress === true,
    // The bridge-owned command inventory revision, the same number the
    // enhanced catalogue reports. In-memory only; a change tells the backend
    // to revalidate its cached catalogue, so a `commands_changed` push reaches
    // an inactive tab without polling the catalogue route.
    ...(sessionData.commandInventoryState
      ? { commandRevision: sessionData.commandInventoryState.revision }
      : {}),
    // Bridge-wide: the login belongs to the process, not the session. Present
    // only once Claude's own account read found no credential.
    ...readinessField(),
    // Session-scoped: a login that stopped working during this session's
    // turns. The backend shows it as the tab's `auth` notice.
    ...(sessionData.authNotice ? { authNotice: sessionData.authNotice } : {}),
  };
  // One revision for this body and the side routes the backend reads beside
  // it (push-events.md, design D7): a still-current `knownStateRevision` gets one
  // small `unchanged` answer and the backend skips the side routes.
  const answer = sessionStateRevisions.answer(
    id,
    sessionStateRevisionContent(id, body),
    c.req.query(BRIDGE_KNOWN_STATE_REVISION_PARAM),
  );
  if (answer.unchanged) return c.json(answer.body);
  return c.json({ ...body, stateRevision: answer.revision });
});

/**
 * Everything the backend's state read gets for a session, for the state
 * revision's digest: the `GET /session/:id` body without `lastActivity` (the
 * read itself moves it, and the backend never reads it) and the three side
 * routes. Exported for the revision harness test.
 */
export function sessionStateRevisionContent(
  id: string,
  body: Record<string, unknown>,
): Record<string, unknown> {
  const { lastActivity: _lastActivity, ...state } = body;
  return {
    state,
    questions: getPendingQuestions(id),
    planApprovals: getPendingPlanApprovals(id),
    interactions: getPendingInteractions(id),
  };
}

function readinessField(): { readiness?: NativeAgentReadiness } {
  const readiness = claudeReadiness();
  return readiness ? { readiness } : {};
}

/** Full context counting is reserved for an explicit usage-panel read. */
session.get("/:id/usage", async (c) => {
  const id = c.req.param("id");
  const resolved = await resolveSession(id, "Failed to load session usage");
  if (!resolved.ok) return c.json(resolved.body, resolved.status);
  if (!resolved.session) return c.json({ error: "Session not found" }, 404);
  try {
    const contextUsage = await refreshClaudeContextUsage(resolved.session);
    return c.json({ contextUsage });
  } catch (error) {
    log.warn("context-usage.read-failed", { error: formatLogError(error, { stack: false }) });
    return c.json({ error: "Context usage is temporarily unavailable" }, 503);
  }
});

/** The composer's approval modes; `plan` and `dontAsk` are set by other controls. */
function claudeApprovalMode(
  value: unknown,
): "default" | "acceptEdits" | "auto" | "bypassPermissions" | undefined {
  return value === "default" ||
    value === "acceptEdits" ||
    value === "auto" ||
    value === "bypassPermissions"
    ? value
    : undefined;
}

session.post("/:id/config", async (c) => {
  const sessionData = getSession(c.req.param("id"));
  if (!sessionData) return c.json({ error: "Session not found" }, 404);
  if (sessionData.status === "running") return c.json({ error: "Session is running" }, 409);
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  if (Object.hasOwn(body, "policy") && !isNativeAgentExecutionPolicy(body.policy)) {
    return c.json({ error: "Invalid execution policy" }, 400);
  }
  const nextPolicy = effectiveExecutionPolicy(
    isNativeAgentExecutionPolicy(body.policy) ? body.policy : undefined,
  );
  // Narrow-only (H4). The agent this bridge runs can read the bridge token, so
  // a token holder is not proof of the user's intent: a policy may only stay
  // the same or get stricter here. Check before applying settings, and again
  // after asynchronous SDK work before committing the policy.
  const refusePolicyWidening = () => {
    const widened = nextPolicy
      ? executionPolicyWidenings(
          bugReportPolicyBeforeApprovalUpgrade(
            sessionData.executionPolicy,
            nextPolicy,
            process.env[BUG_REPORT_WORKSPACE_ENV],
          ),
          nextPolicy,
        )
      : [];
    if (widened.length > 0) {
      log.warn("session.policy-widening-refused", {
        sessionId: sessionData.id,
        widened: widened.join(","),
      });
      return c.json(policyWideningRefusal(widened), 403);
    }
  };
  const refusal = refusePolicyWidening();
  if (refusal) return refusal;
  const { effort, parameterValues } = resolveUltracodeEffort(
    typeof body.reasoningId === "string" ? body.reasoningId : undefined,
    body.parameterValues &&
      typeof body.parameterValues === "object" &&
      !Array.isArray(body.parameterValues)
      ? (body.parameterValues as Record<string, string | boolean>)
      : undefined,
  );
  const approvalMode = claudeApprovalMode(body.approvalMode);
  const permissionMode =
    body.mode === "plan"
      ? "plan"
      : body.mode === "build"
        ? (approvalMode ??
          (process.env[BUG_REPORT_WORKSPACE_ENV] ? "default" : "bypassPermissions"))
        : // Approval changes do not leave plan mode.
          approvalMode !== undefined && sessionData.planMode !== true
          ? approvalMode
          : undefined;
  // The mode the running CLI says is in effect, which can differ from the one
  // asked for (Agent SDK 0.3.335); undefined when no CLI is running.
  let effectiveMode: PermissionMode | undefined;
  try {
    effectiveMode = await configureClaudeSession(sessionData, {
      ...(typeof body.model === "string" ? { model: body.model } : {}),
      ...(effort !== undefined ? { effort } : {}),
      ...(typeof body.fastMode === "boolean" ? { fastMode: body.fastMode } : {}),
      ...(permissionMode ? { permissionMode } : {}),
      ...(parameterValues ? { parameterValues } : {}),
    });
  } catch (error) {
    return c.json(
      { error: error instanceof Error ? error.message : "Failed to configure session" },
      sessionErrorStatus(error),
    );
  }
  // SDK control calls above yield. Another request may have narrowed the
  // policy meanwhile; revalidate and commit together without another await.
  const stalePolicyRefusal = refusePolicyWidening();
  if (stalePolicyRefusal) return stalePolicyRefusal;
  if (nextPolicy) {
    sessionData.executionPolicy = structuredClone(nextPolicy);
  }
  const appliedMode = effectiveMode ?? permissionMode;
  if (body.mode === "plan" || body.mode === "build") {
    await setSessionPreferences(sessionData.id, { planMode: appliedMode === "plan" });
  } else if (appliedMode === "plan" || appliedMode === "bypassPermissions") {
    await setSessionPreferences(sessionData.id, { planMode: appliedMode === "plan" });
  }
  return c.json({ ok: true, policy: claudeReportedPolicy(sessionData) });
});

/**
 * The enhanced command catalogue (version 1).
 *
 * Deliberately not `resolveSession`: a catalogue read is metadata and must not
 * touch the session's idle clock, hydrate its transcript or re-attach it. An
 * unknown session is answered in band as `missing`, never with a 404 (which
 * means "this bridge predates the contract"). A failed read with nothing
 * retained is an error, never an empty `ready` list.
 */
session.get("/:id/commands", async (c) => {
  try {
    return c.json(await readClaudeCommandCatalogue(c.req.param("id")));
  } catch (error) {
    log.warn("commands.read-failed", { error: formatLogError(error, { stack: false }) });
    return c.json({ error: errorMessage(error, "Claude command discovery failed") }, 503);
  }
});

/** Reload or re-read commands, reporting what actually happened. */
session.post("/:id/commands/refresh", async (c) => {
  return c.json(await refreshClaudeCommandCatalogue(c.req.param("id")));
});

session.get("/:id/mcp", async (c) => {
  return c.json({ servers: await readSessionMcpServers(c.req.param("id")) });
});

session.post("/:id/mcp/:serverId/:action", async (c) => {
  const action = c.req.param("action");
  if (!(["reconnect", "enable", "disable", "sign-in"] as string[]).includes(action)) {
    return c.json({ error: "Unsupported MCP action" }, 400);
  }
  try {
    return c.json(
      await performSessionMcpAction(
        c.req.param("id"),
        c.req.param("serverId"),
        action as "reconnect" | "enable" | "disable" | "sign-in",
      ),
    );
  } catch (error) {
    return c.json({ error: errorMessage(error, "MCP action failed") }, 409);
  }
});

// `reading` says whether the model has read a dispatched steer, and
// `interrupt: true` that `POST /:id/steer` takes `interrupt`, and
// `interruptWaiting: true` that `POST /:id/steer/interrupt` exists. A backend
// reads the absence of each as a bridge that predates it.
session.get("/:id/steer/dispatch", async (c) => {
  const id = c.req.param("id");
  const requestId = c.req.query("requestId")?.trim();
  const runId = c.req.query("expectedRunId")?.trim() || undefined;
  return c.json({
    dispatch: requestId ? readClaudeSteerDispatch(id, requestId, runId) : "unknown",
    reading: requestId ? await readClaudeSteerReading(id, requestId, runId) : "unknown",
    interrupt: true,
    interruptWaiting: true,
  });
});

// "Interrupt and send" for a steer that is already waiting to be read. It
// names the message and the run it was sent to, and never carries its text:
// what is sent is what the CLI gave back.
session.post("/:id/steer/interrupt", async (c) => {
  // `null` is valid JSON, and has no fields to read.
  const body = ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  const requestId = typeof body.requestId === "string" ? body.requestId.trim() : "";
  const expectedRunId = typeof body.expectedRunId === "string" ? body.expectedRunId.trim() : "";
  if (!requestId || !expectedRunId) {
    return c.json({ error: "requestId and expectedRunId are required" }, 400);
  }
  return c.json(await interruptForWaitingClaudeSteer(c.req.param("id"), requestId, expectedRunId));
});

session.post("/:id/steer", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  const text = typeof body.input === "string" ? body.input.trim() : "";
  const requestId = typeof body.requestId === "string" ? body.requestId.trim() : "";
  const expectedRunId = typeof body.expectedRunId === "string" ? body.expectedRunId.trim() : "";
  if (!text || !requestId || !expectedRunId) {
    return c.json({ error: "input, requestId, and expectedRunId are required" }, 400);
  }
  // `relayed: true` marks text the user did not write (agent mail); see
  // `steerClaudeSession`. Only a literal `true` counts.
  const outcome = await steerClaudeSession(c.req.param("id"), text, requestId, expectedRunId, {
    relayed: body.relayed === true,
    interrupt: body.interrupt === true,
  });
  if (typeof outcome === "object") return c.json(outcome, NATIVE_AGENT_STEER_REJECTION_HTTP_STATUS);
  if (outcome !== "applied") return c.json({ outcome }, outcome === "unknown" ? 503 : 200);
  // `interrupted` is present only when an interrupt was asked for.
  return c.json({
    outcome,
    reading: await readClaudeSteerReading(c.req.param("id"), requestId),
    ...(body.interrupt === true
      ? { interrupted: claudeSteerInterrupted(c.req.param("id"), requestId) }
      : {}),
  });
});

session.delete("/:id/prompt-suggestion", (c) => {
  const id = c.req.param("id");
  if (!clearPromptSuggestion(id)) {
    return c.json({ error: "Session not found" }, 404);
  }
  return c.body(null, 204);
});

// Get the authoritative result of the latest (or requested) structured turn.
session.get("/:id/structured-output", (c) => {
  const id = c.req.param("id");
  const sessionData = getSession(id);
  if (!sessionData) {
    return c.json({ error: "Session not found" }, 404);
  }
  const requestId = c.req.query("requestId")?.trim();
  if (
    requestId &&
    sessionData.structuredOutputRequestId &&
    requestId !== sessionData.structuredOutputRequestId
  ) {
    return c.json({ structuredOutput: null, requestId });
  }
  return c.json({
    structuredOutput: sessionData.structuredOutput ?? null,
    requestId: sessionData.structuredOutputRequestId,
  });
});

// Get session messages
session.get("/:id/messages", async (c) => {
  const id = c.req.param("id");
  const resolved = await resolveSession(id, "Failed to load session messages");
  if (!resolved.ok) return c.json(resolved.body, resolved.status);
  const sessionData = resolved.session;

  if (!sessionData) {
    return c.json({ error: "Session not found" }, 404);
  }

  const messages =
    sessionData.persistedMessagesLoaded === false
      ? await hydratePersistedSessionMessages(id)
      : getSessionMessages(id);
  // `?limit=` asks for the newest messages only, so a bounded tail read does
  // not measure and encode the whole history. Unusable values send the whole
  // window, as before the parameter existed.
  const limit = parseTranscriptTailLimit(c.req.query("limit") ?? null);
  return c.json(boundClaudeTranscriptResponse(messages, limit ?? undefined));
});

// `GET /:id/transcript` and its detail and page reads (`session-transcript.ts`).
registerSessionTranscriptRoutes(session, TRANSCRIPT_GENERATION, (id) =>
  resolveSession(id, "Failed to load session transcript"),
);

// Send a prompt to a session
session.post("/:id/prompt", async (c) => {
  const id = c.req.param("id");
  const resolved = await resolveSession(id, "Failed to send prompt");
  if (!resolved.ok) return c.json(resolved.body, resolved.status);
  const sessionData = resolved.session;

  if (!sessionData) {
    return c.json({ error: "Session not found" }, 404);
  }

  try {
    const body = (await c.req.json()) as Record<string, unknown>;
    const prompt = body.prompt;
    // `allowProviderCommands: false` is literal intent. The Claude Agent SDK
    // has no command-suppression option — the CLI interprets a leading `/`
    // itself — so there is nothing to switch off here. The backend refuses a
    // literal prompt whose leading token names a known command before it gets
    // this far (`literalCommandSuppression`); this bridge passes text through.
    const commandFields = readBridgePromptCommandFields(
      body && typeof body === "object" && !Array.isArray(body) ? body : {},
    );
    if (!commandFields.ok) {
      return c.json({ error: commandFields.error }, 400);
    }
    const model = body.model as string | undefined;
    const rawEffort = body.effort as string | undefined;
    const requestedEffort =
      rawEffort && ["low", "medium", "high", "xhigh", "max", "ultracode"].includes(rawEffort)
        ? rawEffort
        : undefined;
    const rawPermissionMode = body.permissionMode as string | undefined;
    const readOnly = body.readOnly;
    if (readOnly !== undefined && typeof readOnly !== "boolean") {
      return c.json({ error: "readOnly must be a boolean" }, 400);
    }
    if (body.preventPlanMode !== undefined && typeof body.preventPlanMode !== "boolean") {
      return c.json({ error: "preventPlanMode must be a boolean" }, 400);
    }
    // The workflow-result attempt this turn runs for: its own result tools run
    // under any policy, each only with the key it answers for.
    const workflowResult = parseWorkflowResultTurn(
      body.workflowResultTool,
      body.workflowResultKey,
      body.workflowResultSlots,
      body.workflowResultExtraTools,
    );
    if (!workflowResult.ok) {
      return c.json({ error: workflowResult.error }, 400);
    }
    const workflowResultTurn = workflowResult.turn;
    const permissionMode =
      rawPermissionMode &&
      ["default", "acceptEdits", "bypassPermissions", "plan", "dontAsk", "auto"].includes(
        rawPermissionMode,
      )
        ? (rawPermissionMode as
            "default" | "acceptEdits" | "bypassPermissions" | "plan" | "dontAsk" | "auto")
        : undefined;
    const approvalMode = claudeApprovalMode(body.approvalMode);
    const attachments = body.attachments as
      | Array<{
          type: "file" | "image";
          path: string;
          dataUrl?: string;
          filename?: string;
        }>
      | undefined;
    const fastMode = typeof body.fastMode === "boolean" ? body.fastMode : undefined;
    const agent =
      typeof body.agent === "string" && body.agent.trim() ? body.agent.trim() : undefined;
    const includeLocalSettings =
      typeof body.includeLocalSettings === "boolean" ? body.includeLocalSettings : undefined;
    const promptSuggestions =
      typeof body.promptSuggestions === "boolean" ? body.promptSuggestions : undefined;
    const { effort: resolvedEffort, parameterValues } = resolveUltracodeEffort(
      requestedEffort,
      body.parameterValues &&
        typeof body.parameterValues === "object" &&
        !Array.isArray(body.parameterValues)
        ? (body.parameterValues as Record<string, string | boolean>)
        : undefined,
    );
    const effort = resolvedEffort as "low" | "medium" | "high" | "xhigh" | "max" | undefined;
    const outputSchema = body.outputSchema;
    const agentMcpRecord =
      body.agentMcp && typeof body.agentMcp === "object" && !Array.isArray(body.agentMcp)
        ? (body.agentMcp as Record<string, unknown>)
        : undefined;
    const artifactsToken = agentMcpRecord ? agentMcpArtifactsToken(agentMcpRecord) : undefined;
    const agentMcp =
      typeof agentMcpRecord?.url === "string" && typeof agentMcpRecord.token === "string"
        ? {
            url: agentMcpRecord.url,
            token: agentMcpRecord.token,
            ...(agentMcpRecord.design === true ? { design: true } : {}),
            ...(artifactsToken ? { artifacts: { token: artifactsToken } } : {}),
          }
        : undefined;
    const capabilityPlugins = parseCapabilityPlugins(body.capabilityPlugins);
    const coordinatorRules = readCoordinatorInstructions(body.coordinatorInstructions, sessionData);
    if (!coordinatorRules.ok) {
      return c.json({ error: coordinatorRules.error }, 400);
    }
    const coordinatorInstructions = coordinatorRules.instructions;
    // Echoed on acceptance, so the backend knows the rules are in the system
    // prompt and may leave them out of later turns' messages.
    const coordinatorEcho = coordinatorInstructions
      ? { coordinatorInstructions: COORDINATOR_INSTRUCTIONS_APPLIED }
      : {};
    // Every prompt is deduplicated on this id, not just structured ones: a plain
    // prompt retried after a lost HTTP response would otherwise run its shell
    // commands and file edits twice. Clients always send one; the fallback keeps
    // structured turns addressable for callers that predate that.
    const requestId =
      typeof body.requestId === "string" && body.requestId.trim().length > 0
        ? body.requestId.trim()
        : outputSchema === undefined
          ? undefined
          : crypto.randomUUID();

    if (outputSchema !== undefined && !isJsonSchema(outputSchema)) {
      return c.json({ error: "outputSchema must be a JSON Schema object" }, 400);
    }
    if (requestId && requestId.length > 200) {
      return c.json({ error: "requestId must be at most 200 characters" }, 400);
    }

    const attachmentsAreValid =
      attachments === undefined ||
      (Array.isArray(attachments) &&
        attachments.every(
          (attachment) =>
            attachment &&
            (attachment.type === "file" || attachment.type === "image") &&
            typeof attachment.path === "string" &&
            (attachment.dataUrl === undefined || typeof attachment.dataUrl === "string") &&
            (attachment.filename === undefined || typeof attachment.filename === "string") &&
            (attachment.type === "image" || attachment.dataUrl === undefined) &&
            (attachment.dataUrl === undefined || isValidImageDataUrl(attachment.dataUrl)) &&
            (attachment.path.trim().length > 0 ||
              (attachment.type === "image" && attachment.dataUrl !== undefined)),
        ));
    if (!attachmentsAreValid) {
      return c.json(
        {
          error:
            "Attachments are invalid; inline images must be valid base64 and no larger than 8MB",
        },
        400,
      );
    }

    if (
      typeof prompt !== "string" ||
      (prompt.trim().length === 0 && (!attachments || attachments.length === 0))
    ) {
      return c.json({ error: "Prompt is required" }, 400);
    }

    // Answered before the `running` conflict below on purpose: a retry of the
    // request that *is* the running turn must be told its own outcome, not
    // refused as if it collided with somebody else's prompt.
    if (requestId) {
      const dispatchState = getPromptDispatchState(id, requestId);
      const alreadyDurable = sessionData.dispatchedRequestIds?.has(requestId);
      if (dispatchState === "processing") {
        return c.json(
          {
            status: "processing",
            requestId,
            duplicate: true,
            turnStartedAt: sessionData.turnStartedAt,
          },
          202,
        );
      }
      const local = Boolean(idleSteerPromptReply(prompt, "Claude"));
      // Restoring after a restart or tab close can recover a claim without
      // its outcome. Nothing here can tell whether its turn ran.
      // Refuse it for good, as the other bridges do, rather than
      // answer "already processed" for a command that may never have run.
      if (
        dispatchState === "new" &&
        !local &&
        sessionData.restoredDispatchedRequestIds?.has(requestId)
      ) {
        return c.json(
          {
            error: "Claude prompt outcome is no longer available; resubmit with a new requestId",
            kind: DISPATCH_OUTCOME_LOST_KIND,
          },
          410,
        );
      }
      if (dispatchState === "already-processed" || alreadyDurable) {
        return c.json({
          status: "already-processed",
          requestId,
          duplicate: true,
          ...(local ? { local: true } : {}),
        });
      }
    }

    // A selected command is revalidated against this session's own inventory
    // before anything is journaled or sent. Anything that no longer matches is
    // refused outright; it is never downgraded to ordinary prompt text.
    let providerPrompt: string | undefined;
    if (commandFields.command) {
      const resolution = await resolveClaudeCommandInvocation(sessionData, commandFields.command);
      if (!resolution.ok) {
        return c.json(commandUnavailableResponse(resolution.message), 422);
      }
      providerPrompt = resolution.providerPrompt;
    } else if (commandFields.allowProviderCommands && typeof prompt === "string") {
      // Typed text the CLI would itself run as a command this bridge cannot
      // follow (e.g. `/clear`). Refused even when the backend had no catalogue.
      const unavailable = typedCommandUnavailableMessage(sessionData, prompt);
      if (unavailable) {
        return c.json(commandUnavailableResponse(unavailable), 422);
      }
    }

    if (
      !providerPrompt &&
      sessionData.status !== "running" &&
      idleSteerPromptReply(prompt, "Claude")
    ) {
      if (outputSchema !== undefined) {
        return c.json({ error: "/steer cannot be used with structured output" }, 400);
      }
      await answerIdleSteerPrompt(sessionData, prompt, requestId);
      return c.json({ status: "accepted", requestId, local: true });
    }
    // A turn that requires a sandbox this host cannot run commands in would
    // start and then fail every Bash call; refuse it with the reason instead.
    const sandboxRefusal = claudeSandboxRefusal(
      claudeTurnPolicy(
        sessionData.executionPolicy,
        typeof readOnly === "boolean" ? readOnly : undefined,
      ),
    );
    if (sandboxRefusal) {
      return c.json({ error: sandboxRefusal, kind: "sandbox-unavailable" }, 422);
    }
    const launchOptions = {
      ...(typeof readOnly === "boolean" ? { readOnly } : {}),
      agent,
      includeLocalSettings,
      ...(outputSchema !== undefined ? { outputSchema } : {}),
      model,
      permissionMode,
      ...(approvalMode ? { approvalMode } : {}),
      promptSuggestions,
      parameterValues,
      ...(agentMcp ? { agentMcp } : {}),
      ...(capabilityPlugins ? { capabilityPlugins } : {}),
      ...(workflowResultTurn ? { workflowResultTurn } : {}),
      ...(coordinatorInstructions ? { coordinatorInstructions } : {}),
    };
    // Refused before anything is journaled: a prompt the session's running CLI
    // cannot take must not be accepted and then dropped by a background send.
    await assertClaudeRuntimeAccepts(sessionData, launchOptions);
    const promptOptions = {
      ...launchOptions,
      ...(body.preventPlanMode === true ? { preventPlanMode: true } : {}),
      attachments,
      effort,
      fastMode,
      ...(providerPrompt !== undefined ? { providerPrompt } : {}),
    };
    // Structured turns take the same durable claim: Build Pipeline re-sends a
    // stage prompt under its id, and without the journal a restarted bridge
    // would run it again.
    if (requestId) {
      const dispatchState = await claimPromptDispatch(id, requestId, () => {
        let resolveStarted: (() => void) | undefined;
        let queryStarted = false;
        let rejectStarted: ((error: unknown) => void) | undefined;
        const started = new Promise<void>((resolve, reject) => {
          resolveStarted = resolve;
          rejectStarted = reject;
        });
        const completion = sendPrompt(
          id,
          prompt,
          {
            ...promptOptions,
            requestId,
          },
          {
            onQueryStarted: () => {
              queryStarted = true;
              resolveStarted?.();
            },
          },
        );
        void completion.then(
          () => {
            // Preparation can be stopped without throwing. Completion before
            // the SDK handoff is an unsent turn, so release its durable claim.
            rejectStarted?.(sessionOperationError("conflict", "Prompt stopped before launch"));
          },
          (error) => {
            rejectStarted?.(error);
            // A rejection before the SDK handoff fails the claim, and the
            // route answers and logs it below; logging it here as well made
            // one refused prompt two errors.
            if (queryStarted) logPromptProcessingFailure(error);
          },
        );
        return { started, completion };
      });
      if (dispatchState === "not-found") {
        return c.json({ error: "Session not found" }, 404);
      }
      if (dispatchState === "duplicate") {
        return c.json({
          status: "already-processed",
          requestId,
          duplicate: true,
        });
      }
      log.debug("prompt.accepted", { sessionId: id });
      return c.json(
        {
          status: "processing",
          requestId,
          turnStartedAt: sessionData.turnStartedAt,
          ...coordinatorEcho,
        },
        202,
      );
    }
    if (sessionData.status === "running") {
      return c.json({ error: "Session is already processing a prompt" }, 409);
    }
    if (sessionData.rewindInProgress === true) {
      return c.json({ error: "Session is restoring files from a checkpoint" }, 409);
    }

    log.info("prompt.received", {
      sessionId: id,
      promptLength: prompt.length,
      model,
      effort,
      permissionMode,
      ...(typeof readOnly === "boolean" ? { readOnly } : {}),
      fastMode,
      agent,
      includeLocalSettings,
      attachmentsCount: attachments?.length ?? 0,
    });

    // Start processing in background (don't await). Only a plain prompt with
    // no request id gets here; every other one took the claim above.
    sendPrompt(id, prompt, promptOptions).catch((error) => {
      logPromptProcessingFailure(error);
    });

    log.debug("prompt.accepted", { sessionId: id });
    return c.json(
      {
        status: "processing",
        requestId,
        turnStartedAt: sessionData.turnStartedAt,
        ...coordinatorEcho,
      },
      202,
    );
  } catch (error) {
    const status = sessionErrorStatus(error);
    // A conflict is the session answering as designed (a CLI still running
    // background work, a claim another request holds), and its caller
    // retries it: an ERROR per attempt filled a day's log with 11,843 of them.
    // A 503 is the same kind of refusal: it provably did nothing and the
    // backend retries it. A rejection the turn already recorded (a usage
    // limit, a provider refusal, a reported failure) is not reported again.
    if (status === 409 || status === 503) {
      log.warn("prompt.refused", { status, error: formatLogError(error, { stack: false }) });
    } else if (isReportedTurnFailure(error)) {
      log.debug("prompt.send-reported", { status, error: formatLogError(error) });
    } else {
      log.error("prompt.send-failed", { status, error: formatLogError(error) });
    }
    return c.json({ error: errorMessage(error, "Failed to send prompt") }, status);
  }
});

// Dismiss a pending question
session.delete("/:id/questions/:questionId", (c) => {
  const sessionId = c.req.param("id");
  const questionId = c.req.param("questionId");

  if (!getSession(sessionId)) {
    return c.json({ error: "Session not found" }, 404);
  }

  const pendingQuestion = getPendingQuestions(sessionId).find(
    (question) => question.id === questionId,
  );
  if (!pendingQuestion || !dismissQuestion(questionId)) {
    return c.json(stalePrompt("Question is no longer pending"), STALE_PROMPT_STATUS);
  }

  return c.json({ status: "dismissed" });
});

// Abort a running session
session.post("/:id/abort", async (c) => {
  const id = c.req.param("id");
  const sessionData = getSession(id);

  if (!sessionData) {
    return c.json({ error: "Session not found" }, 404);
  }

  const interrupted = await gracefulInterruptClaudeSession(id);

  if (interrupted.interrupted) {
    return c.json({ status: "interrupt-requested", stillQueued: interrupted.stillQueued });
  } else {
    return c.json({ status: "not_running" });
  }
});

session.post("/:id/hard-abort", (c) => {
  const id = c.req.param("id");
  if (!getSession(id)) return c.json({ error: "Session not found" }, 404);
  return c.json({ status: abortSession(id) ? "aborted" : "not_running" });
});

// Ordinary tab close: stop owned work and release the mapping, keep history.
// The bridge serves no DELETE: nothing may remove a Claude rollout over HTTP.
registerSessionCloseRoute(session);
registerCompactionNotesRoute(session);

// Neutral provider surface for a session title.
session.post("/:id/title", async (c) => {
  const title = String(
    ((await c.req.json().catch(() => ({}))) as { title?: unknown }).title ?? "",
  ).trim();
  if (!title) return c.json({ error: "Title is required" }, 400);
  try {
    return (await renameSessionDurably(c.req.param("id"), title))
      ? c.json({ status: "renamed", title })
      : c.json({ error: "Session not found" }, 404);
  } catch (error) {
    return c.json(
      { error: errorMessage(error, "Failed to rename session") },
      sessionErrorStatus(error),
    );
  }
});

session.post("/:id/fork", async (c) => {
  const id = c.req.param("id");
  const sessionData = getSession(id) ?? (await ensurePersistedSession(id));
  if (!sessionData) return c.json({ error: "Session not found" }, 404);

  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  const upToMessageId =
    typeof body.upToMessageId === "string" && body.upToMessageId.trim()
      ? body.upToMessageId.trim()
      : undefined;
  const title = typeof body.title === "string" && body.title.trim() ? body.title.trim() : undefined;
  try {
    const forked = await forkPersistedSession(id, { upToMessageId, title });
    return c.json(
      {
        sessionId: forked.id,
        title: forked.title,
      },
      201,
    );
  } catch (error) {
    log.error("session.fork-failed", { error: formatLogError(error) });
    return c.json(
      { error: errorMessage(error, "Failed to fork session") },
      sessionErrorStatus(error),
    );
  }
});

/**
 * Compact through the CLI's own `/compact`, which takes optional instructions
 * for the summary as its argument. `instructions: "applied"` in the answer is
 * how the backend tells this bridge from one that predates the body and would
 * have compacted without them.
 */
session.post("/:id/compact", compactBodyLimit, async (c) => {
  const id = c.req.param("id");
  // Older backends send no body at all: that is a plain compaction.
  const text = await c.req.text().catch(() => "");
  let body: unknown;
  if (text.trim()) {
    try {
      body = JSON.parse(text);
    } catch {
      return c.json({ error: "Compact request body is not JSON" }, 400);
    }
  }
  const parsed = parseCompactInstructionsBody(body);
  if (!parsed.ok) return c.json({ error: parsed.error }, 400);
  const resolved = await resolveSession(id, "Failed to compact session");
  if (!resolved.ok) return c.json(resolved.body, resolved.status);
  const sessionData = resolved.session;
  if (!sessionData) return c.json({ error: "Session not found" }, 404);
  if (sessionData.status === "running") {
    return c.json({ error: "Session is already processing a prompt" }, 409);
  }
  if (sessionData.rewindInProgress === true) {
    return c.json({ error: "Session is restoring files from a checkpoint" }, 409);
  }
  const { instructions } = parsed;
  void sendPrompt(id, instructions ? `/compact ${instructions}` : "/compact").catch((error) => {
    log.error("session.compact-failed", { error: formatLogError(error) });
  });
  return c.json(
    instructions ? { status: "processing", instructions: "applied" } : { status: "processing" },
    202,
  );
});

session.post("/:id/rewind", async (c) => {
  const id = c.req.param("id");
  const sessionData = getSession(id) ?? (await ensurePersistedSession(id));
  if (!sessionData) return c.json({ error: "Session not found" }, 404);

  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  const messageId = typeof body.messageId === "string" ? body.messageId.trim() : "";
  if (!messageId) return c.json({ error: "messageId is required" }, 400);
  const dryRun = body.dryRun === true;
  try {
    const result = await rewindSessionFiles(id, messageId, dryRun);
    return c.json({ status: dryRun ? "previewed" : "rewound", result });
  } catch (error) {
    log.error("session.rewind-failed", { error: formatLogError(error) });
    return c.json(
      { error: errorMessage(error, "Failed to rewind session files") },
      sessionErrorStatus(error),
    );
  }
});

session.post("/:id/tasks/:taskId/stop", async (c) => {
  try {
    const stopped = await stopBackgroundTask(c.req.param("id"), c.req.param("taskId"));
    if (stopped.ok) return c.json({ status: "stopped" });
    // "No control channel" is a conflict, not a 404: the task exists and the
    // user can see it — nothing live can currently reach it.
    return c.json({ error: stopped.message }, stopped.reason === "no_control_channel" ? 409 : 404);
  } catch (error) {
    log.error("task.stop-route-failed", { error: formatLogError(error) });
    return c.json(
      { error: errorMessage(error, "Failed to stop background task") },
      sessionErrorStatus(error),
    );
  }
});

/**
 * Coarse activity state for the backend's per-session sweep.
 *
 * Deliberately not `GET /:id`: that route resolves the session (touching its
 * idle clock) and hydrates the persisted transcript, so a two-second poll
 * across every session pulled every transcript into memory and then pinned it
 * there — idle transcript eviction could never fire again. `getSessionActivity`
 * reads only what is already resident and materializes nothing, so this route
 * must not route through `resolveSession` / `ensurePersistedSession` either.
 *
 * Always 200, never 404 — including for an id this bridge has never heard of.
 * The backend reads a 404 from this path as "the bridge predates this route"
 * and fails the whole environment, whereas `{ activity: "missing" }` is the
 * in-band signal that one specific session is gone, on which it deletes that
 * session's persisted mapping. Answering 404 for an unknown session makes the
 * two indistinguishable and risks unmapping a session that is still live.
 *
 * Registered as a two-segment path, so the `/:id` route above cannot shadow it.
 */
session.get("/:id/human-prompts", (c) => {
  const state = peekSession(c.req.param("id"));
  return c.json(humanPromptObservation(state?.messages, state?.backgroundTasks));
});

session.get("/:id/activity", async (c) => {
  // Shared with `POST /sessions/activity`; see `readSessionActivityObservation`.
  return c.json(await readSessionActivityObservation(c.req.param("id")));
});

/**
 * Bounded inventory, drift and provider diagnostics for one session.
 *
 * Read-only in exactly the sense `/activity` is: it must not resolve the
 * session, touch its idle clock, or hydrate its transcript, because the backend
 * sweeps every persisted session every couple of seconds and doing any of those
 * here would pin every transcript in memory forever.
 *
 * Always 200, never 404, for the same reason as `/activity`: a 404 on a shared
 * route reads as "this bridge predates the route" and fails the environment.
 * A session this bridge has never heard of has no drift to report, which is
 * exactly what an empty answer says.
 *
 * Registered as a two-segment path so the `/:id` route above cannot shadow it.
 */
session.get("/:id/runtime-health", (c) => {
  return c.json(sessionRuntimeHealthBody(peekSession(c.req.param("id"))));
});

/**
 * Agent Capabilities runtime proof for one session (`capability-evidence.ts`):
 * the plugins and skills its latest query loaded and the skills it invoked.
 * No-touch like `/activity` and `/runtime-health`, and answered in band
 * (`missing`) for a session this bridge does not hold, never 404.
 */
session.get("/:id/capability-evidence", (c) => {
  return c.json(capabilityEvidenceBody(peekSession(c.req.param("id"))));
});

/**
 * Did this bridge ever take this request id?
 *
 * The backend asks after a prompt request whose acknowledgement was lost, so it
 * can settle the dispatch from this process's own dispatch state instead of
 * parking it for the user to resolve by hand.
 *
 * `dispatched` is only ever an explicit positive: a turn this process is
 * running, or one it has finished. It wins over everything else. `lost` is
 * exactly the prompt route's 410 `DISPATCH_OUTCOME_LOST_KIND`: an id an
 * earlier process claimed (restored from disk without an outcome, or still in
 * the durable journal of a session this process has not registered yet) that
 * this one will refuse for good. Neither says "never sent". `absent` does, and
 * only while the session's journal is complete (`dispatchJournalProvesAbsent`,
 * `persistedDispatchStatus`): every id it ever claimed is still journaled, and
 * each claim reached disk before its turn could start. Everything else is
 * `unknown`, because it cannot distinguish "never sent" from "sent to a bridge
 * process that has since restarted" — and reporting the second as never-sent
 * would have the caller dispatch the same turn twice.
 *
 * Read-only like `/activity`: no touch, no hydration, no re-attach. Registered
 * before `/:id/...` catch-alls for the same reason.
 */
session.get("/:id/dispatch", async (c) => {
  const answer = (dispatch: BridgePromptDispatchStatus, pending?: boolean) =>
    c.json({ dispatch, ...(pending !== undefined ? { pending } : {}) });
  const requestId = c.req.query("requestId")?.trim();
  if (!requestId) return answer("unknown");
  const id = c.req.param("id");
  const state = getPromptDispatchState(id, requestId);
  if (state === "processing" || state === "already-processed")
    return answer("dispatched", state === "processing");
  if (state === "new") {
    const resident = peekSession(id);
    if (restoredDispatchClaimLost(resident, requestId)) return answer("lost");
    return answer(dispatchJournalProvesAbsent(resident, requestId) ? "absent" : "unknown");
  }
  // An error is not evidence of anything, so it answers `unknown`.
  return answer(await persistedDispatchStatus(id, requestId).catch(() => "unknown" as const));
});

// Get pending questions for a session
session.get("/:id/questions", (c) => {
  const id = c.req.param("id");
  const sessionData = getSession(id);

  if (!sessionData) {
    return c.json({ error: "Session not found" }, 404);
  }

  const questions = getPendingQuestions(id);
  return c.json({ questions });
});

// Get session initialization data (MCP servers, plugins, slash commands)
session.get("/:id/init", (c) => {
  const id = c.req.param("id");
  const sessionData = getSession(id);

  if (!sessionData) {
    return c.json({ error: "Session not found" }, 404);
  }

  const initData = getSessionInitData(id);
  return c.json({
    initData: initData || {
      mcpServers: [],
      plugins: [],
      slashCommands: [],
    },
  });
});

// Answer a question
session.post("/:id/questions/:questionId/answer", questionAnswerBodyLimit, async (c) => {
  const sessionId = c.req.param("id");
  const questionId = c.req.param("questionId");

  const sessionData = getSession(sessionId);
  if (!sessionData) {
    return c.json({ error: "Session not found" }, 404);
  }

  try {
    const body = (await c.req.json()) as Record<string, unknown>;
    const answersArray: unknown = body.answers;

    if (!answersArray || !Array.isArray(answersArray)) {
      return c.json({ error: "Answers array is required" }, 400);
    }

    // Get the pending question to access the question text for mapping
    const pendingQuestions = getPendingQuestions(sessionId);
    const pendingQuestion = pendingQuestions.find((q) => q.id === questionId);

    if (!pendingQuestion) {
      log.info("question.stale", { questionId });
      return c.json(stalePrompt("Question is no longer pending"), STALE_PROMPT_STATUS);
    }

    if (!isBoundedClaudeQuestionAnswers(answersArray, pendingQuestion.questions.length)) {
      return c.json({ error: "Answers must be a bounded string array for every question" }, 400);
    }

    // Convert string[][] to Record<string, string>
    // Map each question's text to its answer(s) joined as a string
    const answersRecord: Record<string, string> = {};
    pendingQuestion.questions.forEach((q, index) => {
      const questionAnswers = answersArray[index] || [];
      answersRecord[q.question] = serializeClaudeQuestionAnswer(
        questionAnswers,
        q.multiSelect === true,
      );
    });

    log.debug("question.answers-prepared", {
      questionId,
      questionCount: pendingQuestion.questions.length,
      answerCount: answersArray.reduce((count, answers) => count + answers.length, 0),
    });

    const answered = answerQuestion(questionId, answersRecord);

    if (answered) {
      return c.json({ status: "answered" });
    } else {
      // Raced between the lookup above and the answer: it was resolved by
      // something else in between, which is stale rather than missing.
      return c.json(stalePrompt("Question is no longer pending"), STALE_PROMPT_STATUS);
    }
  } catch (error) {
    log.error("question.answer-failed", { error: formatLogError(error) });
    return c.json(
      { error: error instanceof Error ? error.message : "Failed to answer question" },
      500,
    );
  }
});

// Get pending plan approvals for a session
session.get("/:id/plan-approvals", (c) => {
  const id = c.req.param("id");
  const sessionData = getSession(id);

  if (!sessionData) {
    return c.json({ error: "Session not found" }, 404);
  }

  const approvals = getPendingPlanApprovals(id);
  return c.json({ approvals });
});

// Respond to a plan approval request (approve or reject)
session.post("/:id/plan-approvals/:approvalId/respond", planApprovalBodyLimit, async (c) => {
  const sessionId = c.req.param("id");
  const approvalId = c.req.param("approvalId");

  const sessionData = getSession(sessionId);
  if (!sessionData) {
    return c.json({ error: "Session not found" }, 404);
  }

  try {
    const body = (await c.req.json()) as Record<string, unknown>;
    const approved = body.approved as boolean;
    const feedback = body.feedback;

    if (typeof approved !== "boolean") {
      return c.json({ error: "'approved' boolean is required" }, 400);
    }
    if (feedback !== undefined && typeof feedback !== "string") {
      return c.json({ error: "'feedback' must be a string" }, 400);
    }
    if (
      typeof feedback === "string" &&
      Buffer.byteLength(feedback, "utf8") > AGENT_INTERACTION_LIMITS.maxFreeTextBytes
    ) {
      return c.json({ error: "Plan approval feedback is too large" }, 413);
    }

    const pendingApproval = getPendingPlanApprovals(sessionId).find(
      (approval) => approval.id === approvalId,
    );
    if (!pendingApproval) {
      return c.json(stalePrompt("Plan approval is no longer pending"), STALE_PROMPT_STATUS);
    }
    if (
      approved &&
      (typeof pendingApproval.plan !== "string" ||
        pendingApproval.plan.trim().length === 0 ||
        pendingApproval.planTruncated === true)
    ) {
      return c.json(
        { error: "A complete plan is required before approval", status: "rejected" },
        409,
      );
    }

    log.info("plan-approval.response-received", {
      sessionId,
      approvalId,
      approved,
      hasFeedback: typeof feedback === "string" && feedback.length > 0,
    });

    const responded = respondToPlanApproval(approvalId, approved, feedback);

    if (responded) {
      return c.json({ status: approved ? "approved" : "rejected" });
    } else {
      return c.json(stalePrompt("Plan approval is no longer pending"), STALE_PROMPT_STATUS);
    }
  } catch (error) {
    log.error("plan-approval.response-failed", { error: formatLogError(error) });
    return c.json(
      { error: error instanceof Error ? error.message : "Failed to respond to plan approval" },
      500,
    );
  }
});

// Get parked MCP elicitations and tool approvals for a session
session.get("/:id/interactions", (c) => {
  const id = c.req.param("id");
  if (!getSession(id)) {
    return c.json({ error: "Session not found" }, 404);
  }
  return c.json({ interactions: getPendingInteractions(id) });
});

// Answer a parked MCP elicitation or tool approval
session.post("/:id/interactions/:interactionId", interactionBodyLimit, async (c) => {
  const sessionId = c.req.param("id");
  const interactionId = c.req.param("interactionId");
  if (!getSession(sessionId)) {
    return c.json({ error: "Session not found" }, 404);
  }
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  const action = body?.action;
  if (action !== "accept" && action !== "decline" && action !== "cancel") {
    return c.json({ error: "'action' must be accept, decline or cancel" }, 400);
  }
  const pending = getPendingInteractions(sessionId).find(
    (interaction) => interaction.id === interactionId,
  );
  if (!pending) {
    return c.json(stalePrompt("Interaction is no longer pending"), STALE_PROMPT_STATUS);
  }
  const content = body?.content;
  if (content !== undefined) {
    // Only an accepted MCP request carries content; MCP defines none for the rest.
    if (action !== "accept" || (pending.kind !== "mcp-form" && pending.kind !== "mcp-url")) {
      return c.json({ error: "'content' is only accepted with an MCP answer" }, 400);
    }
    if (!isElicitationContent(content)) {
      return c.json({ error: "'content' must be an object of MCP form values" }, 400);
    }
  } else if (action === "accept" && pending.kind === "mcp-form") {
    return c.json({ error: "An MCP form answer requires 'content'" }, 400);
  }
  if (
    action === "accept" &&
    pending.kind === "mcp-form" &&
    !isValidMcpFormContent(pending.schema, content)
  ) {
    return c.json({ error: "The answer does not match the MCP form schema" }, 400);
  }
  const response: ClaudeInteractionResponse =
    action === "accept" ? (content ? { action, content } : { action }) : { action };
  if (!respondToInteraction(interactionId, response, sessionId)) {
    return c.json(stalePrompt("Interaction is no longer pending"), STALE_PROMPT_STATUS);
  }
  return c.json({ status: "resolved" });
});

/**
 * Pause (`{ held: true }`) or resume (`{ held: false }`) a parked request's
 * countdown. A hold never answers anything: it only moves the deadline, and
 * the expiry it still ends in denies or cancels. A request that is no longer
 * pending is stale, as on the answer routes; one whose deadline cannot move
 * is 422 `unavailable`.
 */
function registerHoldRoute(family: ClaudeHoldFamily, param: string): void {
  session.post(`/:id/${family}/:${param}/hold`, holdBodyLimit, async (c) => {
    const sessionId = c.req.param("id");
    const requestId = c.req.param(param);
    if (!getSession(sessionId)) {
      return c.json({ error: "Session not found" }, 404);
    }
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (typeof body?.held !== "boolean") {
      return c.json({ error: "'held' must be a boolean" }, 400);
    }
    const result = holdPendingRequest(family, sessionId, requestId, body.held);
    if (result.status === "stale") {
      return c.json(stalePrompt("Request is no longer pending"), STALE_PROMPT_STATUS);
    }
    if (result.status === "unavailable") {
      return c.json(
        { error: "This request's deadline cannot be extended", status: "unavailable" },
        422,
      );
    }
    return c.json(result);
  });
}

registerHoldRoute("questions", "questionId");
registerHoldRoute("plan-approvals", "approvalId");
registerHoldRoute("interactions", "interactionId");

export default session;
