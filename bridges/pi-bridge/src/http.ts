import { parseCapabilityPluginBindings } from "@orkestrator/protocol/node/capability-session-plugin";
import { BRIDGE_LOG_POLICY_ROUTE } from "@orkestrator/protocol/log-policy";
import { applyBridgeLogPolicy } from "@orkestrator/protocol/node/bridge-log-policy";
import { humanPromptObservation } from "@orkestrator/protocol/human-prompts";
/**
 * The bridge's HTTP surface.
 *
 * Every route here is one the backend's shared bridge provider already speaks
 * to Claude, Codex and the ACP agents. Answering them identically is what lets
 * a Pi session be driven by the same backend, store and renderer code as every
 * other platform, with no branch anywhere downstream.
 */
import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { pathToFileURL } from "node:url";
import { gzip } from "node:zlib";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import {
  admitNodeBridgeRequest,
  takeAdmittedBody,
} from "@orkestrator/protocol/node/bridge-authority";
import {
  authenticate,
  bridgeAuthority,
  CATALOG_TIMEOUT_MS,
  COMPOSER_HYDRATION_WAIT_MS,
  MAX_BODY_BYTES,
  MAX_REQUEST_ID_BYTES,
  PROVIDER,
  workingDirectory,
} from "./config.js";
import { assertModelSignedIn, authStatus, CredentialError } from "./credentials.js";
import {
  holdApproval,
  publicApprovals,
  publicInteractions,
  resolveApproval,
} from "./interactions.js";
import { holdDialog, resolveDialog } from "./extension-dialogs.js";
import { withPiNoticeFields } from "./pi-diagnostics.js";
import { observeSessionRequest, publicLiveness } from "./liveness.js";
import { listModels, markSessionDefault, refreshModels } from "./models.js";
import { parseAgentMcpConnection } from "./mcp-config.js";
import { parseWorkflowResultTurn } from "@orkestrator/protocol/workflow-results";
import { mcpConnectionNeedsRefresh, publicPiMcpConfig, publicPiMcpServers } from "./mcp.js";
import { PersistenceClosedError, persistBarrier, schedulePersist } from "./persistence.js";
import {
  dispatchPrompt,
  errorText,
  journal,
  PromptRefusedError,
  PromptStartupTimeoutError,
  requestTurnCancellation,
  setPromptJournal,
  withdrawPromptJournal,
  settleCancelledBeforeSend,
} from "./prompt.js";
import {
  parsePromptAttachments,
  PromptAttachmentError,
  promptFileReferences,
  readPromptImages,
  resolvePromptFiles,
  type PiPromptFile,
  type PiPromptImage,
} from "./prompt-attachments.js";
import {
  messageWindow,
  parseFromIndex,
  parseTailLimit,
  publicDispatch,
  publicSteerDispatch,
  publicQueue,
  publicRuntime,
  publicSession,
  publicSessionReference,
} from "./public.js";
import { MCP_CONFIG_REPORTING_VERSION } from "@orkestrator/protocol/mcp-management";
import { emptyRuntimeHealth } from "@orkestrator/protocol/runtime-health";
import {
  bridgeTranscriptRouteBody,
  bridgeTranscriptSubReadBody,
  isBridgeTranscriptSubRead,
} from "@orkestrator/protocol/node/bridge-transcript-routes";
import { piTranscriptSource } from "./transcript-source.js";
import {
  CHANGE_EVIDENCE_ACK_ROUTE,
  CHANGE_EVIDENCE_BODY_ROUTE,
  CHANGE_EVIDENCE_ROUTE,
  changeEvidenceAckRouteBody,
  changeEvidenceBodyRouteBody,
  changeEvidenceReadBody,
} from "@orkestrator/protocol/node/change-tracking/evidence-routes";
import { changeEvidence } from "./change-evidence.js";
import {
  DISPATCH_OUTCOME_LOST_KIND,
  isNativeAgentExecutionPolicy,
  parseCompactInstructionsBody,
  type NativeAgentResumeEntry,
} from "@orkestrator/protocol/native-agent";
import { idleSteerPromptReply } from "@orkestrator/protocol/agent-slash-commands";
import {
  commandUnavailableResponse,
  readBridgePromptCommandFields,
} from "@orkestrator/protocol/agent-command-catalogue";
import {
  commandCatalogueResponse,
  effectiveCommandKind,
  legacyCompactReply,
  missingCommandCatalogueResponse,
  resolveCommandSelection,
  type CommandSelection,
} from "./commands.js";
import { awaitCommandPreview, startCommandPreview } from "./command-preview.js";
import {
  COMPACTION_CANCELLED_MESSAGE,
  publicComposer,
  requestCompactionCancellation,
  type ManualCompaction,
} from "./compaction-controls.js";
import { refreshRuntimeCatalog } from "./runtime.js";
import { TimeoutError, withTimeout } from "./timeout.js";
import { closeSessionRetaining } from "./session-close.js";
import { readSessionBranches } from "./session-branches.js";
import { HistoryTargetError } from "./history-target.js";
import { acceptsGzip } from "./http-encoding.js";
import {
  BranchSummaryError,
  BranchSwitchCancelledError,
  parseBranchSwitchBody,
  requestBranchSummaryCancellation,
} from "./branch-switch.js";
import { boundTranscript, boundTranscriptForRead, chargeTranscript } from "./transcript.js";
import {
  capabilityEvidenceBody,
  capabilitySessionResourcePaths,
  capabilitySkillsNeedRebuild,
  type CapabilityResourcePaths,
  parseCapabilityPlugins,
} from "./capability-skills.js";
import {
  applyComposerPatch,
  applyComposerToSession,
  createSession,
  ensureSession,
  forkSession,
  hydrateSessionComposer,
  isSessionClosed,
  SessionBusyError,
  SessionClosingError,
  liveExecutionPolicy,
  resolvePiExecutionPolicy,
  defaultModelIds,
  listResumableSessions,
  navigateSessionHistory,
  parseComposerPatch,
  piReadiness,
  reconcileAgentMcp,
  reconcileCapabilitySkills,
  refreshSessionCommands,
  resumeSession,
  runDeferredCommandReload,
  setSessionReadOnly,
  setSessionTitle,
} from "./agent-session.js";
import {
  cancelRequestedFor,
  claimPromptTurn,
  isObject,
  nonBlank,
  piRunId,
  releasePromptClaim,
  reservePromptAdmission,
  setSteerJournal,
  sessions,
  type BridgeFilePart,
  type JsonObject,
  type SessionState,
} from "./state.js";
import {
  answerCompactionNotes,
  COMPACTION_NOTES_ACTION,
} from "@orkestrator/protocol/compaction-notes";
import { compactionNotes } from "./compaction-notes.js";
import { sessionActivityObservation } from "./session-activity.js";
import { observationHub, revisionChanged, stateChanged } from "./observation.js";
import { piStatusAnswer } from "./state-read.js";
import {
  answerSessionActivityBatch,
  SESSION_ACTIVITY_BATCH_PATH,
} from "@orkestrator/protocol/session-activity-batch";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import {
  assertExecutionPolicyNotWidened,
  PolicyWideningRefusedError,
} from "@orkestrator/protocol/execution-policy-narrowing";

const log = createLogger("bridge.pi");

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

/** A selected command that no longer matches this session's registry. */
class CommandUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CommandUnavailableError";
  }
}

/** A prompt whose cancellation won before Pi was invoked. Never leaves the route. */
class CancelledBeforeSendError extends Error {
  constructor() {
    super("The prompt was cancelled before it was sent to Pi");
    this.name = "CancelledBeforeSendError";
  }
}

/**
 * Refuse new work on a session whose close has begun.
 *
 * A closing session stays registered until its removal is published, so a
 * retried close can reach it. Admitting a prompt meanwhile would either run a
 * turn nobody owns or be settled as a cancel the caller never asked for, so it
 * is refused plainly: 409, which the backend reads as a retryable race.
 */
function assertSessionOpen(state: SessionState): void {
  if (isSessionClosed(state)) throw new HttpError(409, "Session is closed");
}

/**
 * The prompt route's claim reserved at its entry, and whether the turn took it.
 * An untaken reservation is released when the route returns, whatever path.
 */
interface PromptAdmission {
  claim: number | undefined;
  transferred: boolean;
}

/** Sessions a global refresh reloads at once. */
const GLOBAL_REFRESH_CONCURRENCY = 4;

const DEFAULT_CLOSE_CANCEL_TIMEOUT_MS = 5_000;
/** How long `/cancel` waits for an abort to land before answering "pending". */
const DEFAULT_CANCEL_ACK_TIMEOUT_MS = 5_000;
const TRANSCRIPT_GENERATION = randomBytes(16).toString("hex");
let closeCancelTimeoutMs = DEFAULT_CLOSE_CANCEL_TIMEOUT_MS;
let cancelAckTimeoutMs = DEFAULT_CANCEL_ACK_TIMEOUT_MS;

/** Shorten the close cancellation budget in deterministic tests. */
export function setCloseCancelTimeoutForTests(timeoutMs?: number): void {
  closeCancelTimeoutMs = timeoutMs ?? DEFAULT_CLOSE_CANCEL_TIMEOUT_MS;
}

/** Shorten how long `/cancel` waits for a hanging abort in deterministic tests. */
export function setCancelAckTimeoutForTests(timeoutMs?: number): void {
  cancelAckTimeoutMs = timeoutMs ?? DEFAULT_CANCEL_ACK_TIMEOUT_MS;
}

/**
 * Whether the client that asked for this response can decode gzip.
 *
 * Recorded per response rather than threaded through every handler. Compressing
 * a reply the caller never said it could read is a broken response, and the
 * transcript replies are exactly the ones large enough to be compressed — so a
 * client debugging this bridge by hand would get binary for the one route it
 * most needs to read.
 */
const gzipCapableResponses = new WeakSet<ServerResponse>();

/** A publication failed after Pi may already have acted on this request. */
class DeliveryUncertainError extends Error {
  constructor(
    readonly requestId: string | undefined,
    readonly followUp = false,
  ) {
    super("Pi delivery outcome is unknown");
  }
}

async function persistAfterDelivery(
  requestId: string | undefined,
  followUp = false,
): Promise<void> {
  try {
    await persistBarrier();
  } catch {
    // Never reuse the pre-dispatch refusal code once the SDK boundary was
    // crossed: the backend must keep the request parked under the same id.
    throw new DeliveryUncertainError(requestId, followUp);
  }
}

export async function route(
  request: IncomingMessage,
  response: ServerResponse,
  clientSignal: AbortSignal,
): Promise<void> {
  const url = new URL(request.url || "/", `http://${request.headers.host || "localhost"}`);
  if (acceptsGzip(request)) gzipCapableResponses.add(response);

  // Health is unauthenticated on purpose: the launcher polls it to decide the
  // bridge is up, before it has a reason to trust it with a token.
  if (url.pathname === "/global/health" && request.method === "GET") {
    return json(response, 200, { ok: true, provider: PROVIDER, version: "1.0.0" });
  }
  if (
    !authenticate({
      authorization: request.headers.authorization,
      token: request.headers["x-orkestrator-pi-token"],
    })
  ) {
    return json(response, 401, { error: "Unauthorized" });
  }
  // What changes an agent's authority also needs the backend's signature,
  // which a token caught in flight does not carry (bridge-authority.ts).
  const refused = await admitNodeBridgeRequest(bridgeAuthority, request, MAX_BODY_BYTES);
  if (refused) return json(response, refused.status, refused.body);

  // The backend observer's content-free change stream (D7). Like `/activity`
  // it never touches liveness, hydrates or re-attaches anything.
  if (url.pathname === "/event/subscribe" && request.method === "GET") {
    observationHub.serve(request, response, url);
    return;
  }

  try {
    // The batched form of `/session/:id/activity`, from the same no-touch
    // read. Outside `/session/...`, so the id router can never claim it.
    if (url.pathname === SESSION_ACTIVITY_BATCH_PATH && request.method === "POST") {
      const answer = await answerSessionActivityBatch(request, sessionActivityObservation, {
        contentLength: request.headers["content-length"],
      });
      return json(response, answer.status, answer.body);
    }
    // The live logging settings. Metadata only; see `applyBridgeLogPolicy`.
    if (url.pathname === BRIDGE_LOG_POLICY_ROUTE && request.method === "POST") {
      const answer = applyBridgeLogPolicy(await readJson(request));
      return json(response, answer.status, answer.body);
    }
    const handled = await routeGlobal(request, response, url);
    if (handled) return;
    return await routeSession(request, response, url, clientSignal);
  } catch (error) {
    if (error instanceof DeliveryUncertainError) {
      return json(response, 503, {
        ...(error.followUp ? { accepted: false } : {}),
        outcome: "unknown",
        ...(error.requestId ? { requestId: error.requestId } : {}),
      });
    }
    if (error instanceof HttpError) return json(response, error.status, { error: error.message });
    if (error instanceof PolicyWideningRefusedError) {
      log.warn("session.policy-widening-refused", { widened: error.widened.join(",") });
      return json(response, 403, error.refusal());
    }
    if (error instanceof SessionBusyError) return json(response, 409, { error: error.message });
    if (error instanceof HistoryTargetError) {
      return json(response, 409, { error: error.message });
    }
    if (error instanceof BranchSwitchCancelledError || error instanceof BranchSummaryError) {
      return json(response, error.status, error.body());
    }
    // `kind` separates a missing provider login from a bad bridge token, which
    // is also a 401; the backend shows the former's message as written.
    if (error instanceof CredentialError) {
      return json(response, 401, { error: error.message, kind: "authentication-required" });
    }
    if (error instanceof PromptRefusedError) {
      return json(response, 422, { error: error.message, kind: "prompt-refused" });
    }
    if (error instanceof SessionClosingError) {
      return json(response, 409, { error: error.message, kind: "session-closing" });
    }
    if (error instanceof PromptAttachmentError) {
      return json(response, 400, { error: error.message });
    }
    // Pre-dispatch barriers alone use this definite refusal. Barriers after
    // delivery use DeliveryUncertainError so the caller cannot resend work.
    if (error instanceof PersistenceClosedError) {
      return json(response, 503, {
        error: error.message,
        kind: "persistence-unavailable",
        code: "persistence-closed",
      });
    }
    log.error("http.route-failed");
    return json(response, 500, { error: "Internal bridge error" });
  }
}

async function routeGlobal(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
): Promise<boolean> {
  if (url.pathname === "/global/auth-check" && request.method === "GET") {
    json(response, 200, { ok: true });
    return true;
  }
  // The change-evidence spool, pulled by the backend's activity sweep. Behind
  // the same bridge token as the transcript routes; reads never touch a
  // session, and only the ack releases anything.
  if (url.pathname === CHANGE_EVIDENCE_ROUTE && request.method === "GET") {
    json(
      response,
      200,
      changeEvidenceReadBody(changeEvidence().spool, (name) => url.searchParams.get(name)),
    );
    return true;
  }
  if (url.pathname === CHANGE_EVIDENCE_BODY_ROUTE && request.method === "GET") {
    json(
      response,
      200,
      changeEvidenceBodyRouteBody(changeEvidence().spool, (name) => url.searchParams.get(name)),
    );
    return true;
  }
  if (url.pathname === CHANGE_EVIDENCE_ACK_ROUTE && request.method === "POST") {
    const answer = changeEvidenceAckRouteBody(changeEvidence().spool, await readJson(request));
    if (answer.ok) json(response, 200, { released: answer.released });
    else json(response, 400, { error: answer.error });
    return true;
  }
  if (url.pathname === "/global/models" && request.method === "GET") {
    // No session asks this, so the mark is where a session that does not trust
    // the project starts: Pi's global saved default, then the backend's
    // fallback. Every host session runs that way; the catalogue is cached
    // host-wide, so a project's own `.pi/settings.json` is not consulted.
    json(response, 200, { models: markSessionDefault(await listModels(), defaultModelIds({})) });
    return true;
  }
  if (url.pathname === "/global/refresh-catalog" && request.method === "POST") {
    await refreshRuntimeCatalog();
    // Invalidate after the SDK refresh settles. A catalogue probe that began
    // before the refresh may still complete while it is running; the model
    // layer's generation guard stops that probe publishing, and this ordering
    // ensures even a result that landed just before settlement is discarded.
    refreshModels();
    // Bounded, and only for sessions that are attached: a detached one reads
    // a fresh list on its next attach, and attaching every idle session here
    // would cold-start them all at once. A busy session is never reloaded
    // underneath its turn; its reload is deferred until it is idle.
    await forEachBounded(
      Array.from(sessions.values()).filter((state) => state.session),
      GLOBAL_REFRESH_CONCURRENCY,
      async (state) => {
        if (state.session) await refreshSessionCommands(state);
      },
    );
    // Restored sessions intentionally hold no persisted model rows. A manual
    // refresh must repair those session snapshots too, otherwise the global
    // catalogue changes while the open tab keeps saying no models are
    // available until its ordinary retry deadline passes.
    await forEachBounded(Array.from(sessions.values()), GLOBAL_REFRESH_CONCURRENCY, (state) =>
      hydrateSessionComposer(state, { force: true }),
    );
    schedulePersist();
    json(response, 200, { ok: true });
    return true;
  }
  if (url.pathname === "/global/auth" && request.method === "GET") {
    json(response, 200, await authStatus());
    return true;
  }
  if (
    (url.pathname === "/global/auth/login" || url.pathname === "/global/auth/logout") &&
    request.method === "POST"
  ) {
    json(response, 405, { error: "Pi authentication is available in a terminal with /login" });
    return true;
  }
  if (url.pathname === "/session/list" && request.method === "GET") {
    let listed: NativeAgentResumeEntry[];
    try {
      listed = await listResumableSessions();
    } catch (error) {
      if (!(error instanceof TimeoutError)) throw error;
      json(response, 504, { error: error.message });
      return true;
    }
    // The provider reads `id`, not `sessionId`: this is the resumable-session
    // wire shape, which predates the typed entry the provider maps it into.
    json(response, 200, {
      sessions: listed.map((entry) => ({
        id: entry.sessionId,
        ...(entry.title ? { title: entry.title } : {}),
        ...(entry.createdAt ? { createdAt: entry.createdAt } : {}),
        ...(entry.updatedAt ? { updatedAt: entry.updatedAt } : {}),
        ...(entry.status ? { status: entry.status } : {}),
        ...(entry.detail ? { detail: entry.detail } : {}),
      })),
    });
    return true;
  }
  if (url.pathname === "/session/create" && request.method === "POST") {
    const body = await readJson(request);
    const clientSessionKey = readBoundedString(body.clientSessionKey, 512, "clientSessionKey");
    if (body.readOnly !== undefined && typeof body.readOnly !== "boolean")
      throw new HttpError(400, "readOnly must be a boolean");
    const state = await createSession(
      clientSessionKey,
      parseComposerPatch(body),
      isNativeAgentExecutionPolicy(body.policy) ? body.policy : undefined,
    );
    const previousAgentMcp = state.agentMcp;
    storeAgentMcp(state, body.agentMcp);
    // An idempotent create can return an already-attached session; a rotated
    // credential has to move the live MCP connection, not just memory.
    if (
      mcpConnectionNeedsRefresh(state) &&
      (state.status === "running" || state.dispatching || state.compacting)
    ) {
      state.agentMcp = previousAgentMcp;
      throw new HttpError(409, "Session is already running");
    }
    await reconcileAgentMcp(state);
    assertSessionOpen(state);
    if (typeof body.readOnly === "boolean") {
      if (
        (state.readOnly === true) !== body.readOnly &&
        (state.status === "running" || state.dispatching || state.compacting)
      ) {
        throw new HttpError(409, "Session is already running");
      }
      await setSessionReadOnly(state, body.readOnly);
    }
    await seedCapabilityResources(state, body);
    assertSessionOpen(state);
    // A new tab lists its templates and skills before the first turn. The
    // read never attaches or runs extension code; the first catalogue read
    // waits for it (bounded), so starting it here only warms that read.
    startCommandPreview(state);
    // The backend stores this session id as soon as create returns. A bridge
    // restart before the first prompt used to lose it, so every later status
    // read 404'd and the tab stuck on "session is recovering".
    await persistBarrier();
    json(response, 201, publicSession(state));
    return true;
  }
  if (url.pathname === "/session/resume" && request.method === "POST") {
    const body = await readJson(request);
    // `threadId` is accepted alongside `sessionId` because the shared provider
    // sends whichever key its per-agent branch was written for. Taking both
    // means a resume cannot fail on a naming mismatch.
    const sessionFile =
      readBoundedString(body.sessionId, 4096, "sessionId") ??
      readBoundedString(body.threadId, 4096, "sessionId");
    if (!sessionFile) throw new HttpError(400, "sessionId is required");
    // A handle outside the session directory, or one naming a file that does
    // not exist, is a caller error rather than a bridge failure.
    const state = await resumeSession(
      sessionFile,
      parseComposerPatch(body),
      isNativeAgentExecutionPolicy(body.policy) ? body.policy : undefined,
    ).catch((error) => {
      if (
        error instanceof SessionClosingError ||
        error instanceof SessionBusyError ||
        error instanceof PolicyWideningRefusedError
      ) {
        throw error;
      }
      throw new HttpError(400, errorText(error));
    });
    storeAgentMcp(state, body.agentMcp);
    await persistBarrier();
    json(response, 201, publicSessionReference(state));
    return true;
  }
  return false;
}

const SESSION_ROUTE =
  /^\/session\/([^/]+)(?:\/(close|messages|transcript|status|activity|human-prompts|prompt|attach|dispatch|cancel|abort|hard-abort|structured-output|interactions|config|approvals|compact|project-notes|fork|steer|queue|runtime-health|capability-evidence|commands|mcp|rewind-messages|branches|title))?(?:\/([^/]+))?(?:\/(hold))?$/;

async function routeSession(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  clientSignal: AbortSignal,
): Promise<void> {
  const match = SESSION_ROUTE.exec(url.pathname);
  // `/hold` exists only under one approval; anywhere else it is a path this
  // bridge does not serve, exactly as before the suffix was routed.
  if (
    !match ||
    (match[4] !== undefined &&
      !((match[2] === "approvals" || match[2] === "interactions") && match[3]))
  ) {
    return json(response, 404, { error: "Not found" });
  }
  const state = sessions.get(match[1]!);
  if (match[2] === "human-prompts" && request.method === "GET") {
    return json(response, 200, humanPromptObservation(state?.messages));
  }
  if (match[2] === COMPACTION_NOTES_ACTION && !match[3]) {
    // Before the session is looked at: it is neither touched nor needed.
    if (request.method !== "GET" && request.method !== "POST") {
      return json(response, 405, { error: "Method not allowed" });
    }
    const answer = answerCompactionNotes(
      compactionNotes,
      match[1]!,
      request.method === "GET"
        ? { method: "GET" }
        : { method: "POST", body: await readJson(request) },
    );
    return json(response, answer.status, answer.body);
  }
  const action = match[2];
  const subject = match[3];
  const detail = match[4];
  if (!state) {
    // An enhanced catalogue read answers an unknown session in band too; the
    // backend must never fall back from a missing session to a global list.
    if (action === "commands" && !subject && request.method === "GET") {
      return json(response, 200, missingCommandCatalogueResponse());
    }
    if (action === "commands" && subject === "refresh" && request.method === "POST") {
      return json(response, 200, {
        outcome: "failed",
        message: "This Pi session is not held by the bridge.",
      });
    }
    // Answered in band so the backend can tell "this session is gone" from
    // "this bridge predates the route" — a 404 here would have it delete a
    // live session mapping against an older bridge.
    if (action === "activity") return json(response, 200, sessionActivityObservation(match[1]!));
    // Agent Capabilities runtime proof, likewise in band (`capability-skills.ts`).
    if (action === "capability-evidence" && !subject && request.method === "GET") {
      return json(response, 200, capabilityEvidenceBody(undefined));
    }
    // Same reasoning: a 404 here would read as "this bridge predates the
    // route" and fail the environment. Health is optional metadata, so an
    // unknown session answers empty rather than failing.
    if (action === "runtime-health") {
      return json(response, 200, {
        ...emptyRuntimeHealth(),
        mcpConfigReporting: MCP_CONFIG_REPORTING_VERSION,
      });
    }
    // Close is idempotent and answered in band for the same reason: 404/405
    // from this route must only ever mean "this bridge predates it".
    if (action === "close" && !subject && request.method === "POST") {
      return json(response, 200, { closed: true, missing: true });
    }
    // Transcript detail and page reads, likewise: `missing` / `expired` in
    // band. The summary route itself keeps its 404.
    if (action === "transcript" && isBridgeTranscriptSubRead(subject) && request.method === "GET") {
      return json(
        response,
        200,
        bridgeTranscriptSubReadBody(undefined, subject, (name) => url.searchParams.get(name)),
      );
    }
    return json(response, 404, { error: "Session not found" });
  }

  // Liveness: only a person's action (a write route) refreshes the idle
  // clock. Reads never do — the backend's two-second sweep, an open tab's
  // live updates and its 30 s discovery renewals would otherwise keep every
  // session attached for as long as a tab shows it (#2062). Every
  // request is counted by route for the runtime-health body.
  observeSessionRequest(state, { method: request.method, action, subject, detail });
  // Every write route may move what the state read returns (policy, MCP
  // inventory, attach state, …), so each announces a change once answered.
  // The mutation sites announce their own changes as they happen; this is
  // the backstop for the ones a route makes without one.
  if (request.method !== "GET") announceWhenAnswered(response, state);

  // `restoreComposer` drops the persisted model rows by design. Rehydrate on
  // the routes that publish or mutate composer state so a restarted bridge's
  // authoritative snapshot can stand on its own instead of depending on a
  // renderer-side event or an environment-wide cache happening to be fresh.
  //
  // Every route that publishes composer state has to stay below the backend's
  // request ceiling. Config POST is especially important: waiting the full
  // catalogue timeout before reading its body let the client time out first,
  // after which the abandoned server request could still apply the selection.
  // A bounded wait publishes a warm catalogue immediately and otherwise leaves
  // the shared hydration running for this or the next snapshot to collect.
  if (
    (request.method === "GET" && (!action || action === "status")) ||
    (action === "config" && (request.method === "GET" || request.method === "POST"))
  ) {
    // `.catch` before the race, not after: the loser of a `Promise.race` still
    // settles, and a hydration that rejects after the wait elapsed would
    // otherwise surface as an unhandled rejection.
    await withTimeout(
      hydrateSessionComposer(state).catch(() => undefined),
      COMPOSER_HYDRATION_WAIT_MS,
      "Pi composer hydration is still running",
    ).catch(() => undefined);
  }

  if (!action && request.method === "GET") {
    boundTranscriptForRead(state);
    return json(response, 200, publicSession(state));
  }
  if (action === "close" && !subject && request.method === "POST") {
    // Ordinary tab close. Pi's JSONL conversation is kept, and close refuses to
    // confirm an unproven stop. The bridge serves no DELETE.
    const outcome = await closeSessionRetaining(state, closeCancelTimeoutMs);
    return outcome === "closed"
      ? json(response, 200, { closed: true, retained: true })
      : json(response, 503, {
          closed: false,
          pending: true,
          error: "Session close did not complete",
        });
  }
  if (action === "messages" && request.method === "GET") {
    boundTranscriptForRead(state);
    return json(
      response,
      200,
      messageWindow(
        state,
        parseFromIndex(url.searchParams.get("fromIndex")),
        parseTailLimit(url.searchParams.get("limit")),
      ),
    );
  }
  if (action === "transcript" && request.method === "GET") {
    boundTranscriptForRead(state);
    // Summary, detail and page read one source (see `transcript-source.ts`).
    // Any other sub-path keeps answering the summary, as it always has.
    const source = piTranscriptSource(state, TRANSCRIPT_GENERATION);
    const query = (name: string) => url.searchParams.get(name);
    return json(
      response,
      200,
      isBridgeTranscriptSubRead(subject)
        ? bridgeTranscriptSubReadBody(source, subject, query)
        : bridgeTranscriptRouteBody(source, query),
    );
  }
  if (action === "status" && request.method === "GET") {
    // `knownStateRevision` / `knownComposerRevision` make it conditional;
    // without them it is the full body plus both revisions (`state-read.ts`).
    return json(
      response,
      200,
      piStatusAnswer(state, piReadiness(state), (name) => url.searchParams.get(name)),
    );
  }
  if (action === "activity" && request.method === "GET") {
    // Shared with `POST /sessions/activity`; see `sessionActivityObservation`.
    return json(response, 200, sessionActivityObservation(match[1]!));
  }
  if (action === "capability-evidence" && !subject && request.method === "GET") {
    // Agent Capabilities runtime proof: the skills the latest build's resource
    // loader resolved. A read like `/activity`: no touch, hydrate or attach.
    return json(response, 200, capabilityEvidenceBody(state));
  }
  if (action === "runtime-health" && request.method === "GET") {
    // A read, like `/activity`: it must not touch liveness, hydrate, or
    // re-attach, or the backend's two-second sweep would keep every session
    // permanently warm. `mcpConfig` names the saved MCP files the attached
    // generation was built from (digests only), so the backend can report a
    // configuration change as applied on evidence rather than assumption.
    const mcpConfig = publicPiMcpConfig(state);
    const health = state.health.snapshot();
    return json(response, 200, {
      summary: publicRuntime(state),
      ...health,
      // The coded notices the backend keeps (`pi-diagnostics.ts`).
      notices: health.notices.map(withPiNoticeFields),
      // On every body, so the backend can tell this bridge from one too old
      // to report which MCP configuration it loaded.
      mcpConfigReporting: MCP_CONFIG_REPORTING_VERSION,
      ...(mcpConfig ? { mcpConfig } : {}),
      // Which routes reached this session and which kept it attached
      // (#2062). Route labels and counts only.
      liveness: publicLiveness(state),
    });
  }
  if (action === "dispatch" && request.method === "GET") {
    return json(
      response,
      200,
      publicDispatch(state, url.searchParams.get("requestId") || "", isSessionClosed(state)),
    );
  }
  if (action === "steer" && subject === "dispatch" && request.method === "GET") {
    return json(response, 200, publicSteerDispatch(state, url.searchParams.get("requestId") || ""));
  }
  if (action === "queue" && request.method === "GET") {
    return json(response, 200, publicQueue(state));
  }
  if (action === "commands" && !subject && request.method === "GET") {
    // Metadata only: never attaches, hydrates or reloads. A session that has
    // not attached gets the resource-only read of its templates and skills.
    await awaitCommandPreview(state);
    return json(response, 200, commandCatalogueResponse(state));
  }
  if (action === "commands" && subject === "refresh" && request.method === "POST") {
    const result = await refreshSessionCommands(state);
    schedulePersist();
    return json(response, 200, result);
  }
  if (action === "mcp" && request.method === "GET") {
    return json(response, 200, { servers: publicPiMcpServers(state) });
  }
  if (action === "config" && request.method === "GET") {
    return json(response, 200, { ...publicComposer(state), commands: state.slashCommands });
  }
  if (action === "config" && request.method === "POST") {
    return await handleConfig(request, response, state);
  }
  if (action === "attach" && request.method === "POST") {
    // Never dispatches. Attach exists to move the SDK's cold start *outside*
    // the at-most-once window, where a failure is unambiguous: nothing
    // journaled, no prompt written.
    //
    // The tab-scoped connection is accepted here too. The backend's warm-up
    // attach runs before it resolves the prompt's credential, and a restarted
    // bridge has no persisted one, so without this the warm-up would connect
    // the process-env identity and the prompt would have to rebuild the session
    // to correct it.
    assertSessionOpen(state);
    const body = await readJson(request);
    assertSessionOpen(state);
    await seedCapabilityResources(state, body);
    assertSessionOpen(state);
    const previousAgentMcp = state.agentMcp;
    storeAgentMcp(state, body.agentMcp);
    if (
      mcpConnectionNeedsRefresh(state) &&
      (state.status === "running" || state.dispatching || state.compacting)
    ) {
      state.agentMcp = previousAgentMcp;
      throw new HttpError(409, "Session is already running");
    }
    await reconcileAgentMcp(state);
    // Truthiness, not `!== undefined`: an unattached session carries `null`,
    // which is exactly the check `ensureSession` itself makes.
    const wasAttached = Boolean(state.session);
    await ensureSession(state);
    assertSessionOpen(state);
    // `sessionFile` is what re-attaches to the same Pi conversation after a
    // restart. Create persists the bridge id; this persists the pointer — but
    // only on the call that actually minted one. The backend attaches before
    // every prompt and `ensureSession` returns the existing session untouched,
    // so barriering unconditionally rewrote the whole state file, up to
    // `MAX_STATE_FILE_BYTES` of transcript, once per turn for nothing.
    if (!wasAttached) await persistBarrier();
    return json(response, 200, { attached: true });
  }
  if ((action === "cancel" || action === "abort") && request.method === "POST") {
    return await handleCancel(response, state);
  }
  if (action === "hard-abort" && request.method === "POST") {
    return await handleCancel(response, state);
  }
  if (action === "compact" && request.method === "POST") {
    return await handleCompact(request, response, state);
  }
  if (action === "steer" && request.method === "POST") {
    return await handleSteer(request, response, state);
  }
  if (action === "fork" && request.method === "POST") {
    return await handleFork(request, response, state);
  }
  if (action === "rewind-messages" && request.method === "POST") {
    const body = await readJson(request);
    const messageId = readBoundedString(body.messageId, 512, "messageId");
    if (!messageId) throw new HttpError(400, "messageId is required");
    await navigateSessionHistory(state, messageId);
    await persistBarrier();
    return json(response, 200, { rewound: true });
  }
  if (action === "branches" && !subject && request.method === "GET") {
    // Leaves of the session's tree that are not the active branch, by Pi entry
    // id: the only ids `POST /branches/:entryId` can switch to once a rewind
    // has replaced the rendered rows.
    return json(response, 200, await readSessionBranches(state));
  }
  if (action === "branches" && subject && request.method === "POST") {
    // `{ summarize: true }` keeps Pi's summary of the branch left (a model
    // call); no body is an ordinary switch (`branch-switch.ts`).
    const body = parseBranchSwitchBody(await readJsonValue(request));
    if (!body.ok) throw new HttpError(400, body.error);
    const switched = await navigateSessionHistory(state, decodeURIComponent(subject), "at", {
      summarize: body.summarize,
    });
    await persistBarrier();
    return json(response, 200, { switched: true, summarized: switched.summarized });
  }
  if (action === "title" && request.method === "POST") {
    const body = await readJson(request);
    const title = readBoundedString(body.title, 512, "title");
    if (!title) throw new HttpError(400, "title is required");
    await setSessionTitle(state, title);
    await persistBarrier();
    return json(response, 200, { title });
  }
  if (action === "structured-output" && request.method === "GET") {
    const requestId = url.searchParams.get("requestId") || "";
    return json(response, 200, {
      structuredOutput: state.structured.get(requestId) ?? null,
    });
  }
  if (action === "approvals" && detail === "hold") {
    // Matched before the decision route, which denies anything that is not
    // an explicit approval: a pause must never answer the call.
    if (request.method !== "POST") return json(response, 404, { error: "Not found" });
    return await handleApprovalHold(request, response, state, subject!);
  }
  if (action === "approvals" && request.method === "GET") {
    return json(response, 200, publicApprovals(state));
  }
  if (action === "approvals" && request.method === "POST" && subject) {
    return await handleApprovalDecision(request, response, state, subject);
  }
  if (action === "interactions" && detail === "hold") {
    if (request.method !== "POST") return json(response, 404, { error: "Not found" });
    return await handleApprovalHold(request, response, state, subject!, holdDialog);
  }
  if (action === "interactions" && request.method === "GET" && !subject) {
    return json(response, 200, publicInteractions(state));
  }
  if (action === "interactions" && request.method === "POST" && subject) {
    // An extension dialog's answer (`extension-dialogs.ts`). Anything that is
    // not an accepted, offered answer is "no answer".
    const body = await readJson(request);
    if (!resolveDialog(state, decodeURIComponent(subject), body)) {
      return json(response, 404, { error: "Interaction is no longer pending" });
    }
    return json(response, 200, { resolved: true });
  }
  if (action === "prompt" && request.method === "POST") {
    return await handlePrompt(request, response, state, clientSignal);
  }
  return json(response, 404, { error: "Not found" });
}

function announceWhenAnswered(response: ServerResponse, state: SessionState): void {
  let announced = false;
  const announce = () => {
    if (announced) return;
    announced = true;
    stateChanged(state);
  };
  response.once("finish", announce);
  response.once("close", announce);
}

async function handleConfig(
  request: IncomingMessage,
  response: ServerResponse,
  state: SessionState,
): Promise<void> {
  const body = await readJson(request);
  assertSessionOpen(state);
  // Claimed before the first await, exactly as the prompt route does: applying
  // a patch reaches the live session, and a prompt admitted in that window
  // would plan against a composer that is about to change under it. A prompt
  // claim — even one still reading its body — owns the turn already.
  if (
    state.status === "running" ||
    state.dispatching ||
    state.commandReload ||
    state.promptClaim !== undefined
  ) {
    throw new HttpError(409, "Session is already running");
  }
  const patch = parseComposerPatch(body);
  if (!patch)
    return json(response, 200, { ...publicComposer(state), commands: state.slashCommands });
  state.dispatching = true;
  try {
    if (applyComposerPatch(state, patch)) {
      // Pushed to the live session when there is one. A detached session picks
      // the selection up on its next attach, so nothing is lost by not forcing
      // a cold start here.
      await applyComposerToSession(state);
      schedulePersist();
    }
  } finally {
    state.dispatching = false;
  }
  return json(response, 200, { ...publicComposer(state), commands: state.slashCommands });
}

/**
 * Cancel the admitted prompt, whatever phase it has reached.
 *
 * `/cancel`, `/abort` and `/hard-abort` all land here with identical ownership
 * and acknowledgement. The owner is captured synchronously: the prompt claim
 * names the turn this request means to stop, so a cancel is recorded against
 * that turn even while attachment reads, MCP reconciliation, a cold attach,
 * the durability barrier or Pi's own preflight mean no cancel handle exists
 * yet. That case answers 202 `{ cancelled: false, pending: true }`, the shape
 * the Cursor bridge established: recorded, not yet stopped. The prompt path
 * consumes it at its next boundary, or aborts the run the moment Pi accepts.
 *
 * Configuration and compaction also hold `dispatching`, but they have no
 * prompt claim, so nothing is parked against a future prompt here. A manual
 * compaction is stopped instead (Pi's `abortCompaction`): the answer is
 * `cancelled: true` once the compact route has settled having stopped it, and
 * 202 pending while it has not settled within the acknowledgement bound.
 */
async function handleCancel(response: ServerResponse, state: SessionState): Promise<void> {
  // Recorded synchronously, before anything else, so an approval hook reached
  // while the cancellation is being applied is refused rather than parked. In
  // Pi's preflight this also aborts an auto-compaction at once.
  const { claim, cancel } = requestTurnCancellation(
    state,
    "The turn was cancelled before this tool call was approved.",
  );
  if (cancel) {
    // Bounded: a provider abort that hangs must not hang this route, or the
    // caller's own escalation (a hard stop after a grace period) could never
    // be reached. Past the bound the cancellation is still in flight and is
    // reported as recorded rather than done. A rejected abort is not a
    // cancellation either: it is reported pending, the claim keeps status
    // running, and the next request (the hard-stop escalation) retries it.
    const landed = await withTimeout(
      cancel.then(
        () => true,
        () => false,
      ),
      cancelAckTimeoutMs,
      "Pi cancellation is still in flight",
    ).catch(() => false);
    // The run's own terminal path settles the transcript. Reporting idle here
    // would race it and let a caller start a second turn into a run that has
    // not actually stopped yet.
    return landed
      ? json(response, 200, { cancelled: true })
      : json(response, 202, { cancelled: false, pending: true });
  }
  if (claim !== undefined) {
    return json(response, 202, { cancelled: false, pending: true });
  }
  const compaction = requestCompactionCancellation(state);
  if (compaction) {
    // `false` both when the bound passed and when Pi finished the compaction
    // before the abort reached it; only the latter settles, so it is idle.
    const outcome = await withTimeout(
      compaction.then((stopped) => (stopped ? "stopped" : "finished")),
      cancelAckTimeoutMs,
      "Pi compaction cancellation is still in flight",
    ).catch(() => "pending" as const);
    if (outcome === "pending") return json(response, 202, { cancelled: false, pending: true });
    return json(response, 200, { cancelled: outcome === "stopped" });
  }
  // A summarized branch switch, answered exactly like a compaction.
  const summary = requestBranchSummaryCancellation(state);
  if (summary) {
    const stopped = await withTimeout(summary, cancelAckTimeoutMs, "Pi branch summary").catch(
      () => undefined,
    );
    if (stopped === undefined) return json(response, 202, { cancelled: false, pending: true });
    return json(response, 200, { cancelled: stopped });
  }
  return json(response, 200, { cancelled: false });
}

/**
 * Pi's own refusals when a session has nothing to compact (a short session,
 * or one whose last entry is already a compaction). Fixed SDK strings with no
 * session content in them, so they are passed on as a definite 409 refusal
 * rather than the opaque 500 an unexpected failure gets: nothing ran, and the
 * user should read why. Pinned SDK 1.5.0 (`AgentSession.compact`).
 */
const NOTHING_TO_COMPACT = /^(Nothing to compact \(session too small\)|Already compacted)$/;

function nothingToCompact(error: unknown): HttpError | undefined {
  return error instanceof Error && NOTHING_TO_COMPACT.test(error.message)
    ? new HttpError(409, error.message)
    : undefined;
}

/**
 * Compact the conversation on demand.
 *
 * Refused while a turn is running: Pi's manual compaction aborts the current
 * operation first, so allowing it mid-turn would silently cancel the turn the
 * user is watching in order to shrink its context.
 *
 * An optional `{ instructions }` body becomes Pi's `customInstructions` for
 * the summary. `instructions: "applied"` in the answer is how the backend
 * tells this bridge from one that predates the body and would have compacted
 * without them.
 *
 * A cancel stops it (see `handleCancel`); this route then answers 409 with
 * `cancelled: true`, a definite "not compacted" the user can retry.
 */
async function handleCompact(
  request: IncomingMessage,
  response: ServerResponse,
  state: SessionState,
): Promise<void> {
  assertSessionOpen(state);
  if (
    state.status === "running" ||
    state.dispatching ||
    state.compacting ||
    state.commandReload ||
    state.promptClaim !== undefined
  ) {
    throw new HttpError(409, "Session is already running");
  }
  // Claimed synchronously, before the first await, exactly as the prompt route
  // does. `ensureSession` is a full cold attach for the idle-detached sessions
  // compaction usually targets, and a prompt arriving inside that window used
  // to pass its own busy check and claim the turn — which `session.compact()`
  // then aborted, silently cancelling a turn the user had just sent.
  state.dispatching = true;
  state.compacting = true;
  revisionChanged(state);
  let settle: (stopped: boolean) => void = () => undefined;
  const compaction: ManualCompaction = {
    cancelRequested: false,
    settled: new Promise<boolean>((resolve) => {
      settle = resolve;
    }),
  };
  state.manualCompaction = compaction;
  let stopped = false;
  let instructions: string | undefined;
  try {
    // Read under the claim: the body arrives after the busy check, and a
    // prompt must not slip into the gap. Older backends send no body.
    const parsed = parseCompactInstructionsBody(await readJsonValue(request));
    if (!parsed.ok) throw new HttpError(400, parsed.error);
    instructions = parsed.instructions;
    const session = await ensureSession(state);
    // A cancel that landed during the body read or a cold attach: Pi has not
    // been asked for anything, so nothing needs aborting.
    if (compaction.cancelRequested) stopped = true;
    else {
      try {
        await session.compact(instructions);
      } catch (error) {
        // Pi rejects an aborted compaction ("Compaction cancelled"). Only an
        // abort this route was asked for is a cancellation; anything else,
        // including an extension refusing to compact, is still a failure.
        if (!compaction.cancelRequested) throw nothingToCompact(error) ?? error;
        stopped = true;
      }
    }
  } finally {
    if (state.manualCompaction === compaction) state.manualCompaction = undefined;
    settle(stopped);
    state.compacting = false;
    state.lastAccessed = Date.now();
    state.dispatching = false;
    revisionChanged(state);
    schedulePersist();
    void runDeferredCommandReload(state)
      .then(() => schedulePersist())
      .catch(() => undefined);
  }
  if (stopped) {
    return json(response, 409, { error: COMPACTION_CANCELLED_MESSAGE, cancelled: true });
  }
  return json(
    response,
    200,
    instructions ? { compacted: true, instructions: "applied" } : { compacted: true },
  );
}

/**
 * Queue a steering message into the running turn.
 *
 * Answers `idle` rather than failing when nothing is running: the caller's view
 * of the turn is a poll behind, and a steer that arrives after the turn ended
 * is a race rather than an error. Sending it as a fresh prompt instead would
 * start a turn the user did not ask for.
 */
async function handleSteer(
  request: IncomingMessage,
  response: ServerResponse,
  state: SessionState,
): Promise<void> {
  const body = await readJson(request);
  const text = readBoundedString(body.input, 64 * 1024, "input");
  const attachments = parsePromptAttachments(body.attachments);
  const images = await readPromptImages(
    attachments,
    workingDirectory,
    state.session?.model?.inputLimits?.images?.resize,
  );
  const requestId = readBoundedString(body.requestId, MAX_REQUEST_ID_BYTES, "requestId");
  const expectedRunId = readBoundedString(body.expectedRunId, 512, "expectedRunId");
  if (!text) throw new HttpError(400, "input is required");
  const session = state.session;
  // Preserve the race-friendly idle answer even for an older caller that does
  // not know the run-pinning fields. No provider boundary can be crossed here.
  if (!session || state.status !== "running" || state.dispatching) {
    return json(response, 200, { outcome: "idle" });
  }
  if (!requestId) throw new HttpError(400, "requestId is required");
  if (!expectedRunId) throw new HttpError(400, "expectedRunId is required");
  const inputDigest = createHash("sha256").update(text).digest("hex");
  const previous = state.steerJournal.get(requestId);
  if (previous) {
    if (previous.inputDigest !== inputDigest || previous.expectedRunId !== expectedRunId) {
      return json(response, 409, { outcome: "unknown", requestId });
    }
    return json(
      response,
      previous.state === "delivered" ? 202 : 503,
      previous.state === "delivered"
        ? { outcome: "applied", requestId, duplicate: true }
        : { outcome: "unknown", requestId },
    );
  }
  if (piRunId(state) !== expectedRunId) {
    return json(response, 409, { outcome: "mismatch" });
  }

  const prepared = {
    requestId,
    inputDigest,
    expectedRunId,
    state: "prepared" as const,
    createdAt: Date.now(),
  };
  setSteerJournal(state, prepared);
  await persistBarrier();

  // The persistence barrier yields. Re-check immediately before crossing the
  // SDK boundary so an ended or replaced run cannot inherit this instruction.
  if (
    state.session !== session ||
    state.status !== "running" ||
    isSessionClosed(state) ||
    state.dispatching ||
    piRunId(state) !== expectedRunId
  ) {
    state.steerJournal.delete(requestId);
    await persistBarrier();
    return json(response, 409, {
      outcome: state.status === "running" ? "mismatch" : "idle",
    });
  }

  // Register correlation before entering Pi: its delivery event may win the
  // microtask race with this continuation. `steer()` is not a synchronous
  // enqueue, though — since 0.87 it awaits the extensions' `input` handlers
  // first, so the run can settle (and `settleTurn` clear Pi's queue) before
  // the instruction is queued at all. That window is closed after the await.
  state.pendingSteerDeliveries.push({ requestId, text, expectedRunId });
  let disposition: Awaited<ReturnType<AgentSession["steer"]>>;
  try {
    disposition = await session.steer(
      text,
      images.map((image) => ({ type: "image", data: image.data, mimeType: image.mimeType })),
    );
  } catch {
    const pendingIndex = state.pendingSteerDeliveries.findIndex(
      (candidate) => candidate.requestId === requestId,
    );
    if (pendingIndex >= 0) state.pendingSteerDeliveries.splice(pendingIndex, 1);
    setSteerJournal(state, { ...prepared, state: "ambiguous" });
    await persistAfterDelivery(requestId);
    return json(response, 503, { outcome: "unknown", requestId });
  }
  if (disposition === "handled") {
    // Since 0.99 Pi says when an extension's `input` handler consumed the
    // instruction instead of queueing it. No delivery event will ever follow,
    // so leaving the entry in the FIFO would credit the next real delivery to
    // this request. It also never reached the model, so it is not `applied`;
    // `unknown` keeps the backend from resending it as a fresh prompt.
    const pendingIndex = state.pendingSteerDeliveries.findIndex(
      (candidate) => candidate.requestId === requestId,
    );
    if (pendingIndex >= 0) state.pendingSteerDeliveries.splice(pendingIndex, 1);
    setSteerJournal(state, { ...prepared, state: "ambiguous" });
    await persistAfterDelivery(requestId);
    return json(response, 503, { outcome: "unknown", requestId });
  }
  if (
    state.steerJournal.get(requestId)?.state !== "delivered" &&
    !steerStillPendingOnRun(state, session, requestId, expectedRunId)
  ) {
    // The run this steer was pinned to settled while Pi ran its input
    // handlers, so the instruction reached Pi's queue after `settleTurn`
    // cleared it. Left there, the next ordinary prompt would consume it.
    const outcome = withdrawLateSteer(state, session, requestId);
    setSteerJournal(state, { ...prepared, state: outcome });
    await persistAfterDelivery(requestId);
    return outcome === "dropped"
      ? json(response, 409, { outcome: "idle" })
      : json(response, 503, { outcome: "unknown", requestId });
  }
  if (state.steerJournal.get(requestId)?.state !== "delivered") {
    setSteerJournal(state, { ...prepared, state: "queued" });
  }
  // Pi owns the queue only in memory. If this write or the process dies, the
  // backend must retain an unknown card and never resend the instruction.
  await persistAfterDelivery(requestId);
  return json(
    response,
    202,
    state.steerJournal.get(requestId)?.state === "delivered"
      ? { outcome: "applied", requestId }
      : { outcome: "unknown", requestId },
  );
}

/** True while the steer is still waiting on the live run it was pinned to. */
function steerStillPendingOnRun(
  state: SessionState,
  session: AgentSession,
  requestId: string,
  expectedRunId: string,
): boolean {
  return (
    state.session === session &&
    state.status === "running" &&
    !isSessionClosed(state) &&
    !state.dispatching &&
    piRunId(state) === expectedRunId &&
    state.pendingSteerDeliveries.some((candidate) => candidate.requestId === requestId)
  );
}

/**
 * Take a steer that outlived its run back out of Pi's queue.
 *
 * Pi has no selective removal, so `clearQueue()` is only safe when nothing
 * else legitimate is queued: either no turn is live (anything left is stale,
 * exactly as at `settleTurn`), or this steer is the only queued message. A
 * replacement turn with its own queue is left alone and the steer reported
 * ambiguous — clearing would silently discard that turn's instructions.
 */
function withdrawLateSteer(
  state: SessionState,
  session: AgentSession,
  requestId: string,
): "dropped" | "ambiguous" {
  const pendingIndex = state.pendingSteerDeliveries.findIndex(
    (candidate) => candidate.requestId === requestId,
  );
  if (pendingIndex >= 0) state.pendingSteerDeliveries.splice(pendingIndex, 1);
  const liveTurn = state.session === session && (state.status === "running" || state.dispatching);
  if (liveTurn && session.pendingMessageCount > 1) return "ambiguous";
  try {
    session.clearQueue();
  } catch {
    return "ambiguous";
  }
  if (!liveTurn && state.session === session) state.queue.steering = [];
  return "dropped";
}

async function handleFork(
  request: IncomingMessage,
  response: ServerResponse,
  state: SessionState,
): Promise<void> {
  const body = await readJson(request);
  const messageId =
    readBoundedString(body.upToMessageId, 512, "upToMessageId") ??
    readBoundedString(body.lastMessageId, 512, "lastMessageId");
  const forked = await forkSession(state, messageId);
  await persistBarrier();
  return json(response, 200, {
    sessionId: forked.id,
    ...(forked.title ? { title: forked.title } : {}),
    ...(forked.forkDraft ? { draft: forked.forkDraft } : {}),
  });
}

async function handleApprovalDecision(
  request: IncomingMessage,
  response: ServerResponse,
  state: SessionState,
  approvalId: string,
): Promise<void> {
  const body = await readJson(request);
  // Anything that is not an explicit approval denies. A malformed decision is
  // not consent, and treating it as one would run a command the user never saw.
  const decision = body.decision === "approve" ? "allow" : "deny";
  const settled = resolveApproval(
    state,
    decodeURIComponent(approvalId),
    decision,
    decision === "deny" ? "The user denied this tool call." : undefined,
  );
  // 404 rather than an error: the request was already settled by a timeout, a
  // closing session or a competing answer, and the backend reconciles from the
  // snapshot rather than retrying.
  if (!settled) return json(response, 404, { error: "Approval is no longer pending" });
  schedulePersist();
  return json(response, 200, { resolved: true });
}

/**
 * `POST /session/:id/approvals/:approvalId/hold`, body `{ "held": boolean }`.
 *
 * Pauses or resumes the approval's countdown and nothing else: it never
 * approves or denies, whatever the body says. A request no longer parked is
 * 409 `stale`, never 404 — a 404 from this route is what a bridge that
 * predates it answers.
 */
async function handleApprovalHold(
  request: IncomingMessage,
  response: ServerResponse,
  state: SessionState,
  approvalId: string,
  // An extension dialog's card (`/interactions/:id/hold`) pauses the same way.
  hold: typeof holdApproval | typeof holdDialog = holdApproval,
): Promise<void> {
  const body = await readJson(request);
  if (typeof body.held !== "boolean") {
    return json(response, 400, { error: "'held' must be a boolean" });
  }
  const outcome = hold(state, decodeURIComponent(approvalId), body.held);
  if (outcome.result === "missing" || outcome.result === "settled") {
    const what = hold === holdApproval ? "Approval" : "Interaction";
    return json(response, 409, { error: `${what} is no longer pending`, status: "stale" });
  }
  if (outcome.result === "unavailable") {
    return json(response, 422, {
      error: "This request's deadline cannot be extended",
      status: "unavailable",
    });
  }
  return json(response, 200, {
    status: outcome.result,
    expiresAt: outcome.expiresAt,
    hold: outcome.hold,
  });
}

/**
 * `POST /session/:id/prompt`.
 *
 * Admission starts at route entry, not after the body is read. When nothing
 * else owns the session the claim is reserved here, synchronously, so a cancel
 * that arrives while the body is read, validated, or waits out a command
 * reload is recorded against this prompt (202 pending) instead of answering
 * `{ cancelled: false }` + idle and then letting the prompt run anyway. The
 * reservation is released on every path that does not become a turn — a
 * validation error, a duplicate, a local answer, a busy refusal — and it
 * clears only its own cancel record, so a stale cancel cannot reach a later
 * prompt. Configuration and compaction take no claim, so a cancel during them
 * reserves nothing; a busy session reserves nothing either, because a cancel
 * then belongs to the work that owns it.
 */
async function handlePrompt(
  request: IncomingMessage,
  response: ServerResponse,
  state: SessionState,
  clientSignal: AbortSignal,
): Promise<void> {
  assertSessionOpen(state);
  const admission: PromptAdmission = {
    claim: reservePromptAdmission(state, isSessionClosed(state)),
    transferred: false,
  };
  try {
    return await handleAdmittedPrompt(request, response, state, clientSignal, admission);
  } finally {
    if (!admission.transferred) releasePromptClaim(state, admission.claim);
  }
}

async function readCapabilityResources(
  body: Record<string, unknown>,
): Promise<CapabilityResourcePaths> {
  const bindings = parseCapabilityPluginBindings(body.capabilityPluginBindings);
  if (
    body.capabilityPluginBindings !== undefined &&
    (!Array.isArray(body.capabilityPluginBindings) ||
      bindings.length !== body.capabilityPluginBindings.length)
  ) {
    throw new HttpError(400, "Invalid session capability bindings");
  }
  return capabilitySessionResourcePaths(
    parseCapabilityPlugins(body.capabilityPlugins),
    process.env,
    bindings,
  ).catch(() => {
    throw new HttpError(409, "Pi session capabilities could not be verified");
  });
}

async function seedCapabilityResources(
  state: SessionState,
  body: Record<string, unknown>,
): Promise<void> {
  const canSeed = () =>
    !state.session &&
    !state.attaching &&
    !state.promptClaim &&
    !state.dispatching &&
    state.readOnly !== true &&
    state.policy?.id !== "coordinator-read-only";
  if (body.capabilityPluginBindings === undefined || !canSeed()) return;
  const resources = await readCapabilityResources(body);
  if (canSeed() && !isSessionClosed(state)) setCapabilityResources(state, resources);
}

function setCapabilityResources(state: SessionState, resources: CapabilityResourcePaths): void {
  state.capabilitySkillPaths = resources.skills;
  state.capabilityPromptPaths = resources.prompts;
  state.capabilityTemplates = resources.templates;
}

async function handleAdmittedPrompt(
  request: IncomingMessage,
  response: ServerResponse,
  state: SessionState,
  clientSignal: AbortSignal,
  admission: PromptAdmission,
): Promise<void> {
  const body = await readJson(request);
  // A prompt never changes a session's policy. One naming a wider policy is
  // refused rather than run under less than its caller asked for (H4).
  if (isNativeAgentExecutionPolicy(body.policy)) {
    assertExecutionPolicyNotWidened(
      liveExecutionPolicy(state),
      resolvePiExecutionPolicy(body.policy),
    );
  }
  const commandFields = readBridgePromptCommandFields(body);
  if (!commandFields.ok) throw new HttpError(400, commandFields.error);
  const { allowProviderCommands, command } = commandFields;
  const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
  const requestId = readBoundedString(body.requestId, MAX_REQUEST_ID_BYTES, "requestId");
  const schema = isObject(body.outputSchema) ? body.outputSchema : undefined;

  // Shape validation happens before the turn is claimed: a malformed
  // attachment list is a caller error, not a turn that half-started.
  const attachments = parsePromptAttachments(body.attachments);
  if (!prompt && attachments.length === 0 && !command) {
    throw new HttpError(400, "prompt or attachment is required");
  }
  // The structured-output instruction is appended to the prompt text, which
  // for a command would become part of its arguments.
  if (command && schema) {
    throw new HttpError(400, "A command selection cannot request structured output");
  }
  // A resource reload rebuilds the extension runtime underneath the session.
  // Wait it out, bounded, rather than dispatch into a half-built one.
  if (state.commandReload) {
    await withTimeout(
      state.commandReload,
      CATALOG_TIMEOUT_MS,
      "Pi is still reloading its commands",
    ).catch(() => undefined);
  }
  if (body.readOnly !== undefined && typeof body.readOnly !== "boolean")
    throw new HttpError(400, "readOnly must be a boolean");
  const readOnly = body.readOnly ?? state.readOnly === true;
  const resources =
    readOnly || state.policy?.id === "coordinator-read-only"
      ? { skills: [], prompts: [] }
      : await readCapabilityResources(body);
  // Closed while the body was read or the reload was waited out.
  assertSessionOpen(state);
  if (requestId && state.promptJournal.has(requestId)) {
    const journaled = state.promptJournal.get(requestId)!;
    if (journaled.local) {
      return json(response, 200, { accepted: true, local: true, duplicate: true });
    }
    if (journaled.state === "ambiguous") {
      // An earlier process accepted this id and died before recording its
      // outcome. Never re-dispatch at-most-once work: refuse plainly so the
      // caller resubmits under a fresh id rather than reading a 202 as a turn
      // this process will never run.
      return json(response, 410, {
        error: "Pi prompt outcome is unknown after a bridge restart; resubmit with a new requestId",
        kind: DISPATCH_OUTCOME_LOST_KIND,
      });
    }
    if (journaled.state === "prepared")
      throw new HttpError(409, "Prompt dispatch is still preparing");
    if (journaled.state === "dropped") {
      throw new HttpError(409, "The queued follow-up outlived its target turn and was dropped");
    }
    return json(response, 202, { accepted: true, duplicate: true });
  }
  // This turn runs under the policy held now, which makes it live.
  state.policyPending = false;

  // A selected command is checked against this session's own registry before
  // anything is journaled. A mismatch is refused (422), never sent on as text.
  let selection: Extract<CommandSelection, { ok: true }> | undefined;
  if (command) {
    const resolved = resolveCommandSelection(state, command);
    if (!resolved.ok) return json(response, 422, commandUnavailableResponse(resolved.message));
    if (resolved.kind === "extension" && attachments.length > 0) {
      throw new HttpError(400, "Pi extension commands take no attachments");
    }
    selection = resolved;
  }
  // What Pi receives: the canonical invocation for a selection, otherwise the
  // text as typed. The transcript shows what the user typed.
  const providerPrompt = selection ? selection.text : prompt;
  const displayPrompt = prompt || providerPrompt;

  // Local answers exist only for interpreted text. Literal intent means the
  // text is never matched against a command, local or provider.
  if (!command && allowProviderCommands) {
    const idleSteer = idleSteerPromptReply(prompt, "Pi");
    if (idleSteer) {
      if (state.status === "running" || state.dispatching || state.compacting) {
        throw new HttpError(409, "Use POST /session/:id/steer to steer the active turn");
      }
      if (schema) throw new HttpError(400, "/steer cannot be used with structured output");
      return answerLocally(response, state, prompt, idleSteer, requestId, "idle-steer");
    }
    const compactReply = legacyCompactReply(prompt, state.slashCommands);
    if (compactReply) {
      if (state.status === "running" || state.dispatching || state.compacting) {
        throw new HttpError(409, "Session is already running");
      }
      if (schema) throw new HttpError(400, "/compact cannot be used with structured output");
      return answerLocally(response, state, prompt, compactReply, requestId, "compact");
    }
  }
  // A second ordinary prompt is a provider-owned follow-up. Pi keeps this
  // queue with the live run, and its state events rehydrate `/queue` even when
  // the renderer that submitted it is no longer mounted.
  if (state.status === "running" && !state.dispatching && !state.compacting && state.session) {
    if (readOnly !== (state.readOnly === true) || capabilitySkillsNeedRebuild(state, resources)) {
      throw new HttpError(
        409,
        "Send this Pi follow-up when the session is idle to change its capabilities or read-only setting",
      );
    }
    const session = state.session;
    const expectedRunId = piRunId(state);
    if (selection?.kind === "extension") {
      // Pi refuses to queue an extension command, and running one mid-turn is
      // not qualified; its descriptor says `busy: idle`.
      throw new HttpError(409, "Pi extension commands run only while the session is idle");
    }
    if (selection) {
      const live = effectiveCommandKind(session, selection.text);
      if (live?.kind !== selection.kind || live.invocation !== selection.invocation) {
        return json(
          response,
          422,
          commandUnavailableResponse(
            `${command!.name} no longer resolves to the same Pi command. Choose it again.`,
          ),
        );
      }
    }
    if (!allowProviderCommands && effectiveCommandKind(session, providerPrompt)) {
      // `followUp` always expands skills and templates and refuses extension
      // commands, and Pi has no literal queue. Queuing this would run it as a
      // command; refusing keeps the literal promise.
      throw new HttpError(
        409,
        "Pi would read this literal prompt as a command, so it cannot be queued behind the running turn; send it when the session is idle",
      );
    }
    // Journaled in the same synchronous step as the duplicate check above, so
    // a second request under this id (or a `/dispatch` read) cannot slip into
    // the attachment reads and dispatch it again.
    if (requestId) {
      setPromptJournal(state, { requestId, state: "prepared", acceptedAt: Date.now() });
    }
    let images: PiPromptImage[];
    let files: PiPromptFile[];
    try {
      images = await readPromptImages(
        attachments,
        workingDirectory,
        session.model?.inputLimits?.images?.resize,
      );
      files = await resolvePromptFiles(attachments, workingDirectory);
      if (requestId) await persistBarrier();
    } catch (error) {
      // Nothing was handed to Pi.
      withdrawPromptJournal(state, requestId);
      schedulePersist();
      throw error;
    }
    const text = providerPrompt + promptFileReferences(files);
    if (
      state.session !== session ||
      state.status !== "running" ||
      isSessionClosed(state) ||
      state.dispatching ||
      state.compacting ||
      piRunId(state) !== expectedRunId
    ) {
      withdrawPromptJournal(state, requestId);
      await persistBarrier();
      return json(response, 409, { accepted: false, outcome: "idle" });
    }
    try {
      await session.followUp(
        text,
        images.map((image) => ({ type: "image", data: image.data, mimeType: image.mimeType })),
      );
    } catch (error) {
      // Pi throws before it enqueues: an extension command it will not queue,
      // or an input handler that failed. The queue push itself cannot throw.
      withdrawPromptJournal(state, requestId);
      schedulePersist();
      throw error;
    }
    if (
      state.session !== session ||
      state.status !== "running" ||
      isSessionClosed(state) ||
      state.dispatching ||
      state.compacting ||
      piRunId(state) !== expectedRunId
    ) {
      const outcome = withdrawLateFollowUp(state, session);
      if (requestId) journal(state, requestId, outcome);
      await persistAfterDelivery(requestId, true);
      return outcome === "dropped"
        ? json(response, 409, { accepted: false, outcome: "idle" })
        : json(response, 503, { accepted: false, outcome: "unknown", requestId });
    }
    journal(state, requestId, "accepted");
    schedulePersist();
    return json(response, 202, { accepted: true, queued: true });
  }
  // `compacting` counts as busy: Pi's compaction aborts whatever is running,
  // so a prompt admitted alongside one is a turn that gets cancelled out from
  // under the user. A reload still in flight after the bounded wait above is
  // busy too, and so is another prompt's claim — one still reading its body,
  // or one whose startup deadline passed while Pi may still accept it.
  if (
    state.status === "running" ||
    state.dispatching ||
    state.compacting ||
    (state.promptClaim !== undefined && state.promptClaim !== admission.claim)
  ) {
    throw new HttpError(409, "Session is already running");
  }
  if (state.commandReload) {
    throw new HttpError(409, "Pi is reloading its commands; retry shortly");
  }

  const workflowResult = parseWorkflowResultTurn(
    body.workflowResultTool,
    body.workflowResultKey,
    body.workflowResultSlots,
    body.workflowResultExtraTools,
  );
  if (!workflowResult.ok) throw new HttpError(400, workflowResult.error);
  storeAgentMcp(state, body.agentMcp);
  state.workflowResultTurn = workflowResult.turn;

  // Claim the turn synchronously. `ensureSession` yields even on its attached
  // fast path, so a second request would otherwise pass both the duplicate and
  // the busy check and dispatch the same prompt twice.
  state.dispatching = true;
  // The admitted-turn token: the one reserved at route entry when there was
  // one, otherwise reserved now in the same synchronous step as the claim.
  // From here to the turn's terminal state, a cancel belongs to this prompt
  // even before any cancel handle exists.
  const claim = admission.claim ?? claimPromptTurn(state);
  admission.transferred = true;
  if (requestId) {
    setPromptJournal(state, { requestId, state: "prepared", acceptedAt: Date.now() });
  }

  let images: PiPromptImage[] = [];
  let files: PiPromptFile[] = [];
  let session: Awaited<ReturnType<typeof ensureSession>>;
  // Checked after every preparation boundary. Pi has not been invoked yet, so
  // a cancel (or the session's deletion) that won is settled locally below.
  const stopIfCancelled = (): void => {
    if (cancelRequestedFor(state, claim) || isSessionClosed(state)) {
      throw new CancelledBeforeSendError();
    }
  };
  try {
    // A cancel recorded while the body was read or validated.
    stopIfCancelled();
    // Read attachments first: an unreadable image must fail before a session is
    // attached, and it is far cheaper than a cold start.
    images = await readPromptImages(attachments, workingDirectory);
    files = await resolvePromptFiles(attachments, workingDirectory);
    stopIfCancelled();
    if (typeof body.readOnly === "boolean") await setSessionReadOnly(state, body.readOnly);
    setCapabilityResources(state, resources);
    stopIfCancelled();
    applyComposerPatch(state, parseComposerPatch(body));
    // A rotated tab credential has to rebuild the SDK session before the turn
    // is dispatched, or the model reaches the mailbox under the previous
    // identity while `/mcp` already reports the new one. A saved MCP
    // configuration change is adopted at this same boundary.
    await reconcileAgentMcp(state, { atTurnStart: true });
    await reconcileCapabilitySkills(state);
    stopIfCancelled();
    session = await ensureSession(state);
    await applyComposerToSession(state);
    stopIfCancelled();
    if (command) {
      // A cold attach re-read the list from a fresh runtime. Hold the
      // selection to that list *and* to Pi's own dispatch order, so it runs
      // exactly the binding it was chosen as or nothing at all.
      const again = resolveCommandSelection(state, command);
      if (!again.ok) throw new CommandUnavailableError(again.message);
      const live = effectiveCommandKind(session, again.text);
      if (live?.kind !== again.kind || live.invocation !== again.invocation) {
        throw new CommandUnavailableError(
          `${command.name} no longer resolves to the same Pi command. Choose it again.`,
        );
      }
    }
    // The prepared record must be on disk before Pi can possibly accept the
    // prompt. After this point a crash is ambiguous, so restart must refuse to
    // dispatch the same request id rather than infer that it never ran.
    if (requestId) await persistBarrier();
    // The last boundary before Pi is invoked. Everything from here to
    // `session.prompt` is synchronous, so a cancel cannot slip in between.
    stopIfCancelled();
  } catch (error) {
    // A close that landed during preparation settles the prompt the
    // same way whichever boundary noticed it — including a cold attach that
    // refused to publish into the closed session — so both routes give the
    // prompt one answer: cancelled before send, never a 500.
    if (error instanceof CancelledBeforeSendError || isSessionClosed(state)) {
      // Cancellation won before Pi saw anything. The user's message is kept
      // as the honest record of what they sent, and the turn ends as a
      // cancelled one does, without an artificial prompt reaching Pi.
      appendUserMessage(state, displayPrompt, images, files);
      settleCancelledBeforeSend(state, claim, {
        ...(requestId ? { requestId } : {}),
        ...(schema ? { schema } : {}),
      });
      return json(response, 202, { accepted: true, cancelled: true });
    }
    // The turn provably did not run, so release the claim and let the caller
    // retry under the same request id.
    state.dispatching = false;
    releasePromptClaim(state, claim);
    withdrawPromptJournal(state, requestId);
    schedulePersist();
    if (error instanceof CommandUnavailableError) {
      return json(response, 422, commandUnavailableResponse(error.message));
    }
    throw error;
  }

  const text = providerPrompt + promptFileReferences(files);
  // Pi runs an extension command's handler inside `prompt()`; the dispatcher
  // needs to know so it can accept it at once and give it an outcome.
  const live = allowProviderCommands ? effectiveCommandKind(session, text) : undefined;
  const extensionCommand = live?.kind === "extension" ? live.invocation : undefined;
  const messageStart = state.messages.length;
  const uncheckedBeforePrompt = state.uncheckedTranscriptBytes;
  appendUserMessage(state, displayPrompt, images, files);
  state.pendingHistoryPromptId = state.messages.at(-1)!.id;
  state.status = "running";
  state.error = undefined;
  state.promptSequence += 1;
  state.turnStartedAt = Date.now();
  state.currentAssistantMessageId = undefined;
  state.turnOpenedAssistantRow = undefined;
  revisionChanged(state);

  let handle: Awaited<ReturnType<typeof dispatchPrompt>>;
  try {
    handle = await dispatchPrompt(state, session, {
      prompt: text,
      images: images.map((image) => ({ mimeType: image.mimeType, data: image.data })),
      ...(schema ? { schema } : {}),
      ...(requestId ? { requestId } : {}),
      expandCommands: allowProviderCommands,
      ...(extensionCommand ? { extensionCommand } : {}),
    });
  } catch (error) {
    if (error instanceof PromptStartupTimeoutError) {
      // Failed explicitly and boundedly. `dispatchPrompt` has already marked
      // the turn failed and kept the claim, the journal entry and the user's
      // message: Pi may still accept, and that late run is aborted and
      // observed before the claim is released (see `abandonStartup`). 424
      // rather than a 5xx so the backend surfaces this message instead of
      // reading a transient outage it would retry.
      return json(response, 424, {
        accepted: false,
        outcome: "startup-timeout",
        error: error.message,
        ...(requestId ? { requestId } : {}),
      });
    }
    if (error instanceof PromptRefusedError && !cancelRequestedFor(state, claim)) {
      log.warn("turn.refused", {
        sessionId: state.id,
        error: formatLogError(error, { message: false }),
      });
    }
    // Pi refused the prompt before the run started, so nothing ran. Roll the
    // turn back rather than leaving the session wedged as running or showing
    // a user message for work the agent never accepted.
    state.messages.splice(messageStart);
    state.pendingHistoryPromptId = undefined;
    state.uncheckedTranscriptBytes = uncheckedBeforePrompt;
    state.status = "error";
    state.error = errorText(error);
    state.dispatching = false;
    state.cancelTurn = undefined;
    // A cancel recorded during preflight goes with the claim it targeted.
    releasePromptClaim(state, claim);
    state.currentAssistantMessageId = undefined;
    state.turnOpenedAssistantRow = undefined;
    state.openTextParts.clear();
    state.toolInputs.clear();
    state.turnStartedAt = undefined;
    // Refused in preflight: Pi started no run, so the id is still undelivered.
    withdrawPromptJournal(state, requestId);
    revisionChanged(state);
    schedulePersist();
    void runDeferredCommandReload(state).catch(() => undefined);
    // Pi dispatches extension commands and input handlers before it needs a
    // model credential. Only diagnose missing credentials after Pi has
    // explicitly refused preflight; a locally handled prompt needs no login.
    if (error instanceof PromptRefusedError) await assertModelSignedIn(session.model);
    throw error;
  }

  // The run has started, so the journal can now answer an acknowledgement
  // probe positively and the busy check is authoritative again.
  journal(state, requestId, "accepted");
  state.dispatching = false;
  boundTranscript(state);
  schedulePersist();
  // The turn outlives this request. `clientSignal` deliberately does not
  // cancel it: a renderer that navigated away has not asked the agent to stop.
  void handle.completion;
  void clientSignal;
  return json(response, 202, { accepted: true });
}

/**
 * Answer a prompt without starting a turn, durably and idempotently.
 *
 * Used for the texts that name something Pi's prompt path cannot run — `/steer`
 * with no turn to steer, Pi's terminal-only `/compact` — so they never reach
 * the model as prose.
 */
function answerLocally(
  response: ServerResponse,
  state: SessionState,
  prompt: string,
  reply: string,
  requestId: string | undefined,
  kind: "idle-steer" | "compact",
): void {
  appendLocalExchange(state, prompt, reply, requestId, kind);
  if (requestId) {
    setPromptJournal(state, {
      requestId,
      state: "completed",
      acceptedAt: Date.now(),
      local: true,
    });
  }
  revisionChanged(state);
  schedulePersist();
  return json(response, 200, { accepted: true, local: true });
}

/** Remove a follow-up that Pi enqueued after the run it targeted had ended. */
function withdrawLateFollowUp(state: SessionState, session: AgentSession): "dropped" | "ambiguous" {
  const liveTurn = state.session === session && (state.status === "running" || state.dispatching);
  if (liveTurn && session.pendingMessageCount > 1) return "ambiguous";
  try {
    session.clearQueue();
  } catch {
    return "ambiguous";
  }
  if (state.session === session) state.queue.followUp = [];
  return "dropped";
}

function appendLocalExchange(
  state: SessionState,
  prompt: string,
  reply: string,
  requestId: string | undefined,
  kind: "idle-steer" | "compact",
): void {
  const userId = requestId ? `${kind}:${requestId}` : undefined;
  if (userId && state.messages.some((message) => message.id === userId)) return;
  appendUserMessage(state, prompt, [], [], userId);
  const messageId = requestId ? `${kind}-reply:${requestId}` : randomBytes(12).toString("hex");
  state.messages.push({
    id: messageId,
    role: "assistant",
    content: reply,
    parts: [
      {
        type: "text",
        content: reply,
        sourcePartId: `${messageId}:0`,
        sourceMessageId: messageId,
      },
    ],
    createdAt: new Date().toISOString(),
  });
  chargeTranscript(state, Buffer.byteLength(reply));
}

function appendUserMessage(
  state: SessionState,
  prompt: string,
  images: readonly PiPromptImage[],
  files: readonly PiPromptFile[],
  messageId = randomBytes(12).toString("hex"),
): void {
  const attachments = [...images, ...files];
  state.messages.push({
    id: messageId,
    role: "user",
    content: prompt,
    parts: [
      ...(prompt
        ? [
            {
              type: "text" as const,
              content: prompt,
              sourcePartId: `${messageId}:0`,
              sourceMessageId: messageId,
            },
          ]
        : []),
      ...attachments.map((attachment, index): BridgeFilePart => ({
        type: "file",
        content: attachment.filename || attachment.path,
        fileUrl: pathToFileURL(attachment.absolutePath).href,
        sourcePartId: `${messageId}:${index + 1}`,
        sourceMessageId: messageId,
      })),
    ],
    createdAt: new Date().toISOString(),
  });
  chargeTranscript(state, Buffer.byteLength(prompt) + 256 * (attachments.length + 1));
}

/**
 * Run `task` over `items` with at most `limit` in flight.
 *
 * Replaces an unbounded `Promise.all` fan-out: a global refresh used to reload
 * every attached session at once, each rebuilding its extension runtime.
 */
async function forEachBounded<T>(
  items: readonly T[],
  limit: number,
  task: (item: T) => Promise<unknown>,
): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next]!;
      next += 1;
      await task(item);
    }
  });
  await Promise.all(workers);
}

function storeAgentMcp(state: SessionState, value: unknown): void {
  const parsed = parseAgentMcpConnection(value);
  if (parsed) state.agentMcp = parsed;
}

function readBoundedString(value: unknown, limit: number, field: string): string | undefined {
  if (!nonBlank(value)) return undefined;
  const trimmed = value.trim();
  if (Buffer.byteLength(trimmed) > limit) throw new HttpError(400, `${field} is too long`);
  return trimmed;
}

async function readJson(request: IncomingMessage): Promise<JsonObject> {
  const parsed = await readJsonValue(request);
  return isObject(parsed) ? parsed : {};
}

/** Preserve body shape for routes that validate their complete JSON payload. */
async function readJsonValue(request: IncomingMessage): Promise<unknown> {
  const admitted = takeAdmittedBody(request);
  const chunks: Buffer[] = admitted ? [admitted] : [];
  let total = admitted?.length ?? 0;
  for await (const chunk of admitted ? [] : request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    // Checked as it arrives rather than after: buffering an unbounded body to
    // measure it is the problem the bound exists to prevent.
    if (total > MAX_BODY_BYTES) throw new HttpError(413, "Request body is too large");
    chunks.push(buffer);
  }
  if (total === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    throw new HttpError(400, "Request body must be JSON");
  }
}

export function json(response: ServerResponse, status: number, body: unknown): void {
  // A 413 is answered before the request body has been read. Reusing the
  // connection would leave those unread bytes in the keep-alive stream, and
  // Bun 1.4.3 keeps server.close() waiting on such a connection.
  if (status === 413 && !response.headersSent) response.setHeader("connection", "close");
  const payload = Buffer.from(JSON.stringify(body) ?? "null");
  // A whole transcript is the largest thing this bridge returns and it is
  // highly compressible. Below the threshold the round trip through zlib costs
  // more than the bytes it saves.
  if (payload.length < 4096 || !gzipCapableResponses.has(response)) {
    response.writeHead(status, {
      "content-type": "application/json",
      "content-length": String(payload.length),
    });
    response.end(payload);
    return;
  }
  gzip(payload, (error, compressed) => {
    if (error) {
      response.writeHead(status, {
        "content-type": "application/json",
        "content-length": String(payload.length),
      });
      response.end(payload);
      return;
    }
    response.writeHead(status, {
      "content-type": "application/json",
      "content-encoding": "gzip",
      "content-length": String(compressed.length),
    });
    response.end(compressed);
  });
}
