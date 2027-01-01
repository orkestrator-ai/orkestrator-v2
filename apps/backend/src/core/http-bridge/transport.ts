import type { ClaudeDefaultModelResolver } from "../claude-default-model.js";
import {
  activeRead,
  phaseStart,
  phaseEnd,
  OPEN_HEADER,
} from "@orkestrator/protocol/node/open-timing";
import { turnFailureKind } from "@orkestrator/protocol/agent-usage-limits";
import {
  boundedRetryAfterMs,
  providerFailureReason,
  type ProviderFailureReason,
} from "@orkestrator/protocol/provider-failures";
import { AGENT_INTERACTION_LIMITS } from "@orkestrator/protocol/agent-interactions";
import { POLICY_WIDENING_REFUSED_CODE } from "@orkestrator/protocol/execution-policy-narrowing";
import {
  isContentRevision,
  parseChangeEvidencePosition,
} from "@orkestrator/protocol/session-activity-batch";
import { parseContextGeneration } from "@orkestrator/protocol/context-generation";
import {
  NATIVE_AGENT_SIGN_IN_KINDS,
  type NativeAgentNotice,
  type NativeAgentReadiness,
  type NativeAgentSignInRoute,
} from "@orkestrator/protocol/native-agent";
import type { PlanUsageState } from "../plan-usage/index.js";
import type { PromptAttachment } from "../prompt-attachments.js";
import {
  type BridgeConnection,
  PromptRejectedError,
  type ProviderActivityObservation,
  type ProviderAgent,
  type ProviderSendOptions,
  type ProviderSessionStateSnapshot,
  ProviderSessionFailedError,
  type ProviderTurnInterruption,
  type ProviderSessionActivity,
  type ProviderStatus,
  BridgePolicyWideningRefusedError,
  ProviderUnavailableError,
  ProviderUnreachableError,
} from "../agent-provider-contract.js";
import {
  asRecord,
  isProviderActivityState,
  isTransientHttpStatus,
  nonEmptyString,
} from "../agent-provider-runtime.js";
import { bridgeAuthorityHeaders } from "../bridge-authority-keys.js";
import { recurringWorkMetrics } from "../recurring/index.js";
import { servesSharedBridgeSurface } from "./bridge-agents.js";

export const DEFAULT_BRIDGE_REQUEST_TIMEOUT_MS = 30_000;
const ACP_SESSION_START_TIMEOUT_MS = 75_000;
// Pi's explicit catalogue refresh has two independently bounded phases: the
// SDK runtime refresh and the session-composer rebuild. Keep the caller alive
// long enough for both so a server-side refresh cannot outlive a client that
// already moved on to re-listing stale rows.
const BRIDGE_CATALOG_REFRESH_TIMEOUT_MS = 65_000;
/**
 * A resumable-session list outlasts the bridge's own 30 s ceiling on the read.
 *
 * The bridge answers a list that ran out of time with a 504 saying why, and its
 * clock starts after this one. At the 30 s default this side always gave up
 * first, so the user was told the bridge was unavailable, never the reason.
 */
export const BRIDGE_SESSION_LIST_TIMEOUT_MS = 35_000;
/**
 * Prompt dispatch and session attach share one budget, because they do the same
 * work.
 *
 * A bridge whose agent process is not attached performs the full cold start on
 * whichever request arrives first: spawn, `initialize`, `session/load`, and any
 * composer RPCs, each with its own 30s ceiling on the bridge side. Session
 * creation was already given 75s for exactly this reason; capping the prompt
 * request at the 30s default meant a cold dispatch could be aborted mid-flight
 * and reported to the user as an unresolvable ambiguous dispatch, even though
 * the bridge went on to run the turn. Attach is budgeted the same because it is
 * that cold start, just outside the at-most-once window.
 */
const BRIDGE_ATTACH_TIMEOUT_MS = 90_000;

/**
 * A Pi branch switch that summarizes the branch it leaves: a model call that
 * can take as long as a turn. Longer than the bridge's own four-minute bound
 * on the summary (`branch-switch.ts`), so the bridge answers first, with a
 * definite "stopped", rather than this side giving up while the switch lands.
 */
const BRIDGE_BRANCH_SUMMARY_TIMEOUT_MS = 5 * 60_000;

/**
 * Which ceiling a request gets. `prompt` and `attach` are separate names for
 * the same budget so call sites read as what they do.
 */
export type BridgeRequestTimeoutKind =
  | "default"
  | "session-start"
  | "attach"
  | "prompt"
  | "catalog-refresh"
  | "session-list"
  | "branch-summary";

/**
 * Transport failures that are proven to precede the first written byte.
 *
 * Bun reports a refused connection *and* a failed DNS lookup as
 * `code: "ConnectionRefused"`; Node/undici wraps the underlying `cause` with a
 * POSIX code. Both are listed because the backend runs on Bun while tests and
 * embedders may supply a Node `fetch`. Nothing that can occur after the request
 * headers are on the wire belongs here — `ECONNRESET`, a truncated response and
 * a timeout all stay ambiguous.
 */
const CONNECT_PHASE_ERROR_CODES = new Set([
  "ConnectionRefused",
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EADDRNOTAVAIL",
  "ERR_SOCKET_BAD_PORT",
]);

function errorCode(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const code = (value as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

/**
 * True when the request provably never reached the bridge.
 *
 * Deliberately conservative: an unrecognised failure is treated as though the
 * bridge may have seen it. Guessing the other way would let a prompt that did
 * run be reported as never sent, and the caller would dispatch it twice.
 */
export function isConnectPhaseFailure(error: unknown): boolean {
  const direct = errorCode(error);
  if (direct && CONNECT_PHASE_ERROR_CODES.has(direct)) return true;
  const cause =
    typeof error === "object" && error !== null ? (error as { cause?: unknown }).cause : undefined;
  const nested = errorCode(cause);
  return nested !== undefined && CONNECT_PHASE_ERROR_CODES.has(nested);
}

export interface HttpBridgeProviderDependencies {
  fetch?: typeof fetch;
  /** This backend's plan usage (`runtime.accounts.planUsage`); sessions report into it. */
  planUsage?: PlanUsageState;
  /** The model Claude's "Default" stands for in an environment (`readClaudeDefaultModel`). */
  claudeDefaultModel?: ClaudeDefaultModelResolver;
  stageImages?: (images: NonNullable<ProviderSendOptions["images"]>) => Promise<PromptAttachment[]>;
}

/**
 * Read activity from the bridge's dedicated observation route.
 *
 * This deliberately does not reuse `status()` plus the pending-input routes.
 * Those are the routes a *tab* reads, so each one is a liveness touch: the
 * codex bridge refreshes `lastAccessed` (blocking idle thread detaching) and
 * the claude bridge additionally hydrates the persisted transcript. This is
 * polled every couple of seconds for every session in every environment, so it
 * must have no side effect at all — `/activity` exists only to answer it.
 *
 * The route reports an unknown session in-band as `missing` and never 404s.
 * A 404 here therefore means the route itself is absent — an older bridge —
 * and must surface as a failure rather than as "this session is gone", which
 * the caller would act on by deleting the user's session mapping.
 */
export async function readProviderActivityObservation(
  connection: BridgeConnection,
  sessionId: string,
  fetchImpl: typeof fetch,
): Promise<ProviderActivityObservation> {
  const response = await bridgeFetch(
    connection,
    `/session/${encodeURIComponent(sessionId)}/activity`,
    {},
    fetchImpl,
  );
  assertOk(response, `${connection.agent} activity read`);
  const body = (await response.json()) as {
    activity?: unknown;
    asyncQuestionItemIds?: unknown;
    asyncQuestionEpoch?: unknown;
    readyForInput?: unknown;
    completionPending?: unknown;
    contentRevision?: unknown;
    turnFailed?: unknown;
    changeEvidence?: unknown;
    contextGeneration?: unknown;
  };
  // A malformed position is dropped rather than failing the read: without it
  // the backend reads `/change-evidence` exactly as for an older bridge.
  const changeEvidence = parseChangeEvidencePosition(body.changeEvidence);
  // Likewise a malformed context generation: the goal loop then keeps its
  // full carrier, exactly as for a bridge that reports none.
  const contextGeneration = parseContextGeneration(body.contextGeneration);
  // Pi bridges before recurring-processes step 07 answer a parked approval
  // as `blocked`, which is not an activity state. Rejecting it failed the
  // whole provider group — backoff, eviction, and an environment that stopped
  // updating — at exactly the moment a person was needed. It means `waiting`.
  if (connection.agent === "pi" && body.activity === "blocked") body.activity = "waiting";
  if (!isProviderActivityState(body.activity)) {
    throw new ProviderUnavailableError(
      `${connection.agent} returned a malformed activity snapshot`,
    );
  }
  if (body.readyForInput !== undefined && typeof body.readyForInput !== "boolean") {
    throw new ProviderUnavailableError(`${connection.agent} returned malformed readiness metadata`);
  }
  if (body.completionPending !== undefined && typeof body.completionPending !== "boolean") {
    throw new ProviderUnavailableError(
      `${connection.agent} returned malformed completion metadata`,
    );
  }
  if (body.contentRevision !== undefined && !isContentRevision(body.contentRevision)) {
    throw new ProviderUnavailableError(`${connection.agent} returned a malformed content revision`);
  }
  if (body.turnFailed !== undefined && typeof body.turnFailed !== "boolean") {
    throw new ProviderUnavailableError(`${connection.agent} returned a malformed turn outcome`);
  }
  let asyncQuestionItemIds: string[] = [];
  if (body.asyncQuestionItemIds !== undefined) {
    if (
      !Array.isArray(body.asyncQuestionItemIds) ||
      body.asyncQuestionItemIds.length > 64 ||
      !body.asyncQuestionItemIds.every(
        (itemId) => typeof itemId === "string" && itemId.length > 0 && itemId.length <= 2_048,
      )
    ) {
      throw new ProviderUnavailableError(
        `${connection.agent} returned malformed attention metadata`,
      );
    }
    asyncQuestionItemIds = Array.from(new Set(body.asyncQuestionItemIds));
  }
  return {
    state: body.activity,
    ...(asyncQuestionItemIds.length ? { asyncQuestionItemIds } : {}),
    // Malformed is dropped, which reads as a bridge that reports none.
    ...(isContentRevision(body.asyncQuestionEpoch)
      ? { asyncQuestionEpoch: body.asyncQuestionEpoch }
      : {}),
    ...(typeof body.readyForInput === "boolean" ? { readyForInput: body.readyForInput } : {}),
    ...(typeof body.completionPending === "boolean"
      ? { completionPending: body.completionPending }
      : {}),
    ...(typeof body.contentRevision === "string" ? { contentRevision: body.contentRevision } : {}),
    ...(body.turnFailed === true ? { turnFailed: true as const } : {}),
    ...(changeEvidence ? { changeEvidence } : {}),
    ...(contextGeneration ? { contextGeneration } : {}),
  };
}

/**
 * The Claude bridge's metadata-only `/liveness` read, used to establish a tab
 * without waiting for transcript hydration. `undefined` means the route is
 * absent (an older bridge answers 404 or 405) and the caller falls back to the
 * authoritative state read. The bridge answers an unknown session in band as
 * `missing`, so every other failure or a malformed body throws: a failed
 * lookup is never evidence that the conversation is gone. The answer is
 * partial and must stay out of the authoritative state caches. Other agents
 * have no such route and answer `undefined`.
 */
export async function readClaudeSessionLiveness(
  connection: BridgeConnection,
  sessionId: string,
  fetchImpl: typeof fetch,
): Promise<ProviderStatus | undefined> {
  if (connection.agent !== "claude") return undefined;
  const response = await bridgeFetch(
    connection,
    `/session/${encodeURIComponent(sessionId)}/liveness`,
    {},
    fetchImpl,
  );
  if (response.status === 404 || response.status === 405) return undefined;
  assertOk(response, "Claude session liveness");
  const status = asRecord(await boundedJson(response, "Claude session liveness"))?.status;
  if (status === "idle" || status === "running" || status === "error" || status === "missing") {
    return status;
  }
  throw new ProviderUnavailableError("Claude returned malformed session liveness");
}

/**
 * The detailed `/usage` read. `undefined` means the route is absent: usage is
 * an additive capability, so older bridges and providers without a detailed
 * account endpoint keep their last ordinary status snapshot.
 */
export async function readBridgeSessionUsage(
  connection: BridgeConnection,
  sessionId: string,
  fetchImpl: typeof fetch,
): Promise<{ contextUsage: unknown } | undefined> {
  const response = await bridgeFetch(
    connection,
    `/session/${encodeURIComponent(sessionId)}/usage`,
    {},
    fetchImpl,
  );
  if (response.status === 404 || response.status === 405) return undefined;
  assertOk(response, `${connection.agent} usage read`);
  const body = asRecord(await boundedJson(response, `${connection.agent} usage read`));
  return { contextUsage: body?.contextUsage };
}

/** Validate a bridge's sign-in route; an unknown kind drops the route, not its readiness. */
export function normalizeSignInRoute(value: unknown): NativeAgentSignInRoute | undefined {
  const route = asRecord(value);
  const kind = NATIVE_AGENT_SIGN_IN_KINDS.find((candidate) => candidate === route?.kind);
  if (!kind) return undefined;
  const hint = nonEmptyString(route?.hint)?.trim();
  return { kind, ...(hint ? { hint: hint.slice(0, 500) } : {}) };
}

/**
 * A bridge's turn-time sign-in notice (`authNotice` on the Claude and Codex
 * session reads) as the tab's `auth` notice. Read field by field, like every
 * auth answer, so nothing beyond the state, a bounded message and an
 * occurrence id crosses. Only the two states a turn can discover are accepted:
 * a missing login is readiness, not a notice.
 */
export function normalizeProviderAuthNotice(
  value: unknown,
): Extract<NativeAgentNotice, { kind: "auth" }> | undefined {
  const notice = asRecord(value);
  if (notice?.state !== "expired" && notice?.state !== "needs-auth") return undefined;
  const message = nonEmptyString(notice.message)?.trim();
  if (!message) return undefined;
  const occurrenceId = nonEmptyString(notice.occurrenceId)?.trim();
  return {
    kind: "auth",
    state: notice.state,
    message: message.slice(0, 500),
    ...(occurrenceId ? { occurrenceId: occurrenceId.slice(0, 128) } : {}),
  };
}

/** Validate the provider-neutral prompt-admission state at the bridge boundary. */
export function normalizeProviderReadiness(value: unknown): NativeAgentReadiness | undefined {
  const readiness = asRecord(value);
  if (readiness?.state === "ready") return { state: "ready" };
  if (readiness?.state !== "authentication-required") return undefined;
  const message = nonEmptyString(readiness.message)?.trim();
  if (!message) return undefined;
  const signIn = normalizeSignInRoute(readiness.signIn);
  return {
    state: "authentication-required",
    message: message.slice(0, 500),
    ...(signIn ? { signIn } : {}),
  };
}

/**
 * The route that serves an agent's session snapshot — the `status`/`turnId`
 * pair every steer and status read needs.
 *
 * Claude has no `/status` child route; it serves the snapshot from the session
 * resource itself. Asking Claude for `/status` 404s, and callers read a 404
 * here as "the session vanished", so the wrong path turns a live turn into a
 * lost-session rejection rather than a missing-route error.
 */
export function sessionSnapshotPath(agent: ProviderAgent, sessionId: string): string {
  const base = `/session/${encodeURIComponent(sessionId)}`;
  return agent === "claude" ? base : `${base}/status`;
}

/** Read the session snapshot from whichever route this bridge serves it on. */
export function fetchSessionSnapshot(
  connection: BridgeConnection,
  sessionId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  return bridgeFetch(connection, sessionSnapshotPath(connection.agent, sessionId), {}, fetchImpl);
}

/**
 * The running turn's id from a `sessionSnapshotPath` payload: the bridge's
 * `turnId` while `status` is `running`, bounded to 512 bytes. The steer path
 * (`activeSteerRun`) and the session projection (to-do 8107 (retired)) both read it, so
 * the run a view shows is the run a steer is checked against.
 */
export function bridgeSnapshotTurnRunId(
  payload: Record<string, unknown> | null | undefined,
): string | undefined {
  if (payload?.status !== "running") return undefined;
  const candidate = nonEmptyString(payload.turnId);
  return candidate && Buffer.byteLength(candidate, "utf8") <= 512 ? candidate : undefined;
}

/**
 * {@link bridgeSnapshotTurnRunId} as a snapshot field, only when the snapshot
 * as a whole says it is running: a transcript-sourced status that has already
 * left `running` must not publish the status route's older turn id.
 */
export function bridgeSnapshotTurnRunIdField(
  status: unknown,
  payload: Record<string, unknown> | null | undefined,
): { turnRunId?: string } {
  if (status !== "running") return {};
  const turnRunId = bridgeSnapshotTurnRunId(payload);
  return turnRunId ? { turnRunId } : {};
}

/** The most a Claude bridge's whole session resource may decode to. */
export const CLAUDE_SESSION_SNAPSHOT_MAX_BYTES = 16 * 1024 * 1024;

/**
 * Byte budget for a `sessionSnapshotPath` read.
 *
 * Claude's snapshot is the whole session resource, so alongside the status pair
 * it carries `structuredOutput` (arbitrary agent-authored JSON) and
 * `backgroundTasks`, neither of which the dedicated `/status` responses return.
 * Those have no useful small bound, so Claude gets the same allowance the
 * transcript read uses; every other bridge keeps `otherAgents`, the default
 * unless the caller has always allowed its `/status` read more.
 *
 * Every reader of Claude's session resource must take its budget from here. A
 * reader that set its own smaller cap failed the tab outright ("claude session
 * state read is oversized") once a long session's background-task history
 * outgrew it, while the steer and observe reads of the same resource worked.
 */
export function sessionSnapshotBudget(
  agent: ProviderAgent,
  otherAgents: number = AGENT_INTERACTION_LIMITS.maxSerializedPayloadBytes,
): { remaining: number } {
  return { remaining: agent === "claude" ? CLAUDE_SESSION_SNAPSHOT_MAX_BYTES : otherAgents };
}

/**
 * Reads a failed turn from a bridge session snapshot body. A failure the bridge
 * explained is thrown as a {@link ProviderSessionFailedError}; otherwise the
 * turn's interruption, if the body reports a failed one, is returned.
 *
 * `interruptedRequestId` names the request the interruption cut short, so a
 * workflow can tell it from a newer request whose turn has not started yet.
 * Older bridges omit it.
 */
/**
 * A session snapshot's failed-turn `error` and, beside it only, the
 * provider-neutral `failureReason` the bridge translated from the provider's
 * own code. Bridges without one send none and the text classifies instead.
 */
export function bridgeSessionErrorFields(payload: Record<string, unknown>): {
  error?: string;
  failureReason?: ProviderFailureReason;
  failedTurn?: ProviderSessionStateSnapshot["failedTurn"];
} {
  if (typeof payload.error !== "string") return {};
  const failureReason = providerFailureReason(payload.failureReason);
  const raw = asRecord(payload.failedTurn);
  const id = raw?.id;
  const occurredAt = normalizedFailureTime(raw?.occurredAt);
  const resetsAt = normalizedFailureTime(raw?.resetsAt);
  // The provider's own Retry-After, bounded to a day; absent when unreported.
  const retryAfterMs = boundedRetryAfterMs(raw?.retryAfterMs);
  return {
    error: payload.error,
    ...(failureReason ? { failureReason } : {}),
    ...(typeof id === "string" && id.length > 0 && id.length <= 512 && occurredAt
      ? {
          failedTurn: {
            id,
            occurredAt,
            ...(resetsAt ? { resetsAt } : {}),
            ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
          },
        }
      : {}),
  };
}

function normalizedFailureTime(value: unknown): string | undefined {
  const ms = typeof value === "string" && value.length <= 64 ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

export function throwExplainedTurnFailure(
  agent: ProviderAgent,
  body: Record<string, unknown>,
  activity?: ProviderSessionActivity,
): { interruption: ProviderTurnInterruption; interruptedRequestId?: string } | undefined {
  const interruption = body.interruption === "restart" ? ("restart" as const) : undefined;
  if (body.status !== "error") return undefined;
  const interruptedRequestId =
    interruption &&
    typeof body.interruptedRequestId === "string" &&
    body.interruptedRequestId.length > 0 &&
    body.interruptedRequestId.length <= 512
      ? body.interruptedRequestId
      : undefined;
  const detail = typeof body.error === "string" ? body.error.trim().slice(0, 4_000) : "";
  if (detail) {
    // Bridges that predate `errorCode` send none; the text still classifies.
    const failureKind = turnFailureKind(body.errorCode);
    const failureReason = providerFailureReason(body.failureReason);
    const failedTurn = body.failedTurn as { retryAfterMs?: unknown } | null | undefined;
    const retryAfterMs = boundedRetryAfterMs(failedTurn?.retryAfterMs);
    throw new ProviderSessionFailedError(agent, detail, {
      interruption,
      interruptedRequestId,
      ...(activity ? { activity } : {}),
      ...(failureKind ? { failureKind } : {}),
      ...(failureReason ? { failureReason } : {}),
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    });
  }
  return interruption
    ? { interruption, ...(interruptedRequestId ? { interruptedRequestId } : {}) }
    : undefined;
}

export async function boundedJson(
  response: Response,
  operation: string,
  budget = { remaining: AGENT_INTERACTION_LIMITS.maxSerializedPayloadBytes },
): Promise<unknown> {
  const bodyStart = phaseStart();
  // Body consumption and parsing are one timed phase: a stream error or an
  // oversize refusal still reports how long the body held the read.
  try {
    const reader = response.body?.getReader();
    const decoder = new TextDecoder();
    let text = "";
    if (reader) {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        budget.remaining -= value.byteLength;
        if (budget.remaining < 0) {
          // Cancellation may wait on the source or another branch of a tee.
          void reader.cancel().catch(() => undefined);
          throw new ProviderUnavailableError(`${operation} is oversized`);
        }
        text += decoder.decode(value, { stream: true });
      }
      text += decoder.decode();
    }
    try {
      return JSON.parse(text);
    } catch {
      throw new ProviderUnavailableError(`${operation} is malformed`);
    }
  } finally {
    phaseEnd("bridgeBodyMs", bodyStart);
  }
}

/**
 * The `Accept-Encoding` a bridge request sends. This is a server-to-server
 * fetch, so unlike a browser client it must advertise compression explicitly;
 * fetch transparently decodes the body and the byte guards measure the decoded
 * JSON contract either way.
 *
 * A host bridge is asked for `identity`: its answer never leaves loopback, and
 * gzip there only costs time and CPU. Measured on 2026-12-12 (plan 1013), an
 * 8 MiB transcript read took 173-359 ms with gzip and 9-21 ms without, almost
 * all of it the bridge compressing. A container bridge (or one whose
 * placement is unknown) keeps gzip until the Docker Desktop hop, which crosses
 * a user-space proxy, has been measured.
 */
export function bridgeAcceptEncoding(connection: Pick<BridgeConnection, "placement">): string {
  return connection.placement === "host" ? "identity" : "gzip";
}

function authHeaders(connection: BridgeConnection): Headers {
  const headers = new Headers({
    "Content-Type": "application/json",
    "Accept-Encoding": bridgeAcceptEncoding(connection),
  });
  if (connection.agent === "claude") {
    headers.set("X-Orkestrator-Claude-Token", connection.authToken);
  } else if (connection.agent === "codex") {
    headers.set("X-Orkestrator-Codex-Token", connection.authToken);
  } else if (servesSharedBridgeSurface(connection.agent)) {
    headers.set("Authorization", `Bearer ${connection.authToken}`);
  }
  return headers;
}

function bridgeRequestTimeoutMs(
  connection: BridgeConnection,
  kind: BridgeRequestTimeoutKind = "default",
): number {
  if (connection.requestTimeoutMs !== undefined) {
    return Math.max(1, connection.requestTimeoutMs);
  }
  if (kind === "session-start" && servesSharedBridgeSurface(connection.agent)) {
    return ACP_SESSION_START_TIMEOUT_MS;
  }
  // Unlike session start this is not narrowed to these slower-starting bridges: every bridge
  // can reattach a detached session on its prompt route, and none of them
  // benefits from the caller giving up while that work is still running.
  if (kind === "attach" || kind === "prompt") return BRIDGE_ATTACH_TIMEOUT_MS;
  if (kind === "catalog-refresh") return BRIDGE_CATALOG_REFRESH_TIMEOUT_MS;
  if (kind === "session-list") return BRIDGE_SESSION_LIST_TIMEOUT_MS;
  if (kind === "branch-summary") return BRIDGE_BRANCH_SUMMARY_TIMEOUT_MS;
  return DEFAULT_BRIDGE_REQUEST_TIMEOUT_MS;
}

/**
 * `fetch` for OpenCode SDK clients, which reach the OpenCode server directly
 * rather than through {@link bridgeFetch}: one `provider-request` per HTTP
 * request (event-stream connects and reconnects included), charged the same
 * way. Bun's idle timeout is off, as in the SDK's own default fetch; the
 * caller's signal and deadline still abort.
 */
export const openCodeSdkFetch: typeof fetch = Object.assign(
  (input: RequestInfo | URL, init?: RequestInit) => {
    recurringWorkMetrics.work("provider-request");
    return fetch(input, { ...init, timeout: false });
  },
  { preconnect: fetch.preconnect },
);

export async function bridgeFetch(
  connection: BridgeConnection,
  path: string,
  init: RequestInit = {},
  fetchImpl: typeof fetch = fetch,
  timeoutKind: BridgeRequestTimeoutKind = "default",
): Promise<Response> {
  const headers = authHeaders(connection);
  new Headers(init.headers).forEach((value, key) => headers.set(key, value));
  // A request that changes an agent's authority carries a signature a token
  // caught in flight cannot make (`bridge-authority-keys.ts`).
  for (const [name, value] of Object.entries(
    bridgeAuthorityHeaders(
      connection.authToken,
      init.method,
      `${connection.baseUrl}${path}`,
      init.body,
    ),
  )) {
    headers.set(name, value);
  }
  const timeoutMs = bridgeRequestTimeoutMs(connection, timeoutKind);
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = init.signal ? AbortSignal.any([init.signal, timeoutSignal]) : timeoutSignal;
  // Every bridge request crosses here once; charged to the recurring job that
  // issued it, or to the unattributed bucket for user-initiated calls.
  recurringWorkMetrics.work("provider-request");
  const openId = activeRead.getStore()?.openId;
  if (openId) headers.set(OPEN_HEADER, openId);
  const started = phaseStart();
  try {
    return await fetchImpl(`${connection.baseUrl}${path}`, {
      ...init,
      headers,
      signal,
    });
  } catch (error) {
    // A bridge that was never reached is a different fact from one that stopped
    // answering mid-request, and prompt dispatch resolves the two differently.
    if (isConnectPhaseFailure(error)) {
      throw new ProviderUnreachableError(`${connection.agent} bridge is not reachable`, {
        cause: error,
      });
    }
    throw new ProviderUnavailableError(`${connection.agent} bridge is unavailable`, {
      cause: error,
    });
  } finally {
    phaseEnd("bridgeMs", started);
  }
}

/**
 * Open a bridge's long-lived event stream. Unlike {@link bridgeFetch} there is
 * no whole-request deadline, only one until the response headers arrive: the
 * body stays open for the life of the subscription. Bun's idle timeout is off
 * for the same reason; the caller's signal still aborts it.
 */
export async function bridgeEventStreamFetch(
  connection: BridgeConnection,
  path: string,
  signal: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  const headers = authHeaders(connection);
  headers.delete("Content-Type");
  headers.delete("Accept-Encoding");
  headers.set("Accept", "text/event-stream");
  const connect = new AbortController();
  const timer = setTimeout(
    () => connect.abort(new Error("bridge event stream connect timed out")),
    bridgeRequestTimeoutMs(connection),
  );
  (timer as { unref?: () => void }).unref?.();
  const onAbort = () => connect.abort(signal.reason);
  if (signal.aborted) onAbort();
  else signal.addEventListener("abort", onAbort, { once: true });
  recurringWorkMetrics.work("provider-request");
  try {
    return await fetchImpl(`${connection.baseUrl}${path}`, {
      headers,
      signal: connect.signal,
      // Bun extension: no idle timeout on a stream that is quiet by design.
      timeout: false,
    } as RequestInit);
  } finally {
    clearTimeout(timer);
  }
}

export function assertOk(response: Response, operation: string): void {
  if (!response.ok) {
    if (isTransientHttpStatus(response.status)) {
      throw new ProviderUnavailableError(
        `${operation} is temporarily unavailable (HTTP ${response.status})`,
      );
    }
    throw new Error(`${operation} failed (HTTP ${response.status})`);
  }
}

/** A bridge's `error` text on a failed response, flattened and bounded; "" when absent. */
export async function bridgeErrorDetail(response: Response, operation: string): Promise<string> {
  const payload = await boundedJson(response, operation).catch(() => null);
  const rawDetail = nonEmptyString(asRecord(payload)?.error)?.trim();
  return rawDetail ? rawDetail.replace(/[\r\n\t]+/g, " ").slice(0, 500) : "";
}

/**
 * The exact prompt-route refusals each bridge answers (HTTP 409) when another
 * turn already holds the session, so nothing was journaled or sent. Claude
 * says "processing a prompt"; Codex, Cursor and the ACP bridge (Grok) say
 * "already running"; Pi names itself. `transport-busy-refusals.test.ts` pins
 * every bridge's wording to this set, so a rewording cannot silently turn
 * queue-on-busy off for one platform.
 */
export const SESSION_BUSY_PROMPT_REFUSALS: ReadonlySet<string> = new Set([
  "Session is already processing a prompt",
  "Session is already running",
  "The Pi session is already running",
]);

/**
 * Preserve a retryable dispatch refusal's reason without trusting its response
 * body. The bridge's own words are shown as they are: the person sees this
 * message, and "prompt dispatch is temporarily unavailable (HTTP 409)" in
 * front of it told them nothing and called a refusal that can last hours
 * temporary. Without a detail the message still names the agent and status.
 */
export async function promptDispatchUnavailableError(
  agent: ProviderAgent,
  response: Response,
): Promise<ProviderUnavailableError> {
  const detail = await bridgeErrorDetail(response, "prompt dispatch");
  return new ProviderUnavailableError(
    detail || `${agent} prompt dispatch is temporarily unavailable (HTTP ${response.status})`,
    // Only these prompt-route conflicts mean a turn won the race. Other
    // 409s (closing, configuration, etc.) still need the caller to act.
    response.status === 409 && SESSION_BUSY_PROMPT_REFUSALS.has(detail)
      ? { sessionBusy: true }
      : isTransientHttpStatus(response.status)
        ? { transientPromptRefusal: true }
        : undefined,
  );
}

export async function assertOkWithErrorDetail(
  response: Response,
  operation: string,
  // For a message shown to the user as is: the bridge's own words say what
  // happened, and the operation and status mean nothing to them. Without a
  // detail the message still names both.
  options: { detailAlone?: boolean } = {},
): Promise<void> {
  if (response.ok) return;
  const payload = asRecord(await boundedJson(response, operation).catch(() => null));
  throwBridgeResponseError(response.status, operation, payload, options.detailAlone);
}

export function throwBridgeResponseError(
  status: number,
  operation: string,
  payload: Record<string, unknown> | null | undefined,
  detailAlone = false,
): never {
  const rawDetail = nonEmptyString(payload?.error)?.trim();
  const detail = rawDetail ? rawDetail.replace(/[\r\n\t]+/g, " ").slice(0, 500) : "";
  const message =
    detailAlone && detail
      ? detail
      : `${operation} ${
          isTransientHttpStatus(status) ? "is temporarily unavailable" : "failed"
        } (HTTP ${status})${detail ? `: ${detail}` : ""}`;
  if (isTransientHttpStatus(status)) {
    throw new ProviderUnavailableError(message);
  }
  if (status === 403 && payload?.code === POLICY_WIDENING_REFUSED_CODE) {
    throw new BridgePolicyWideningRefusedError(message);
  }
  throw new Error(message);
}

/**
 * Produce the attachment list a bridge will accept.
 *
 * Base64-only images have no `path`, which every bridge validator requires, so
 * they must be staged first. Refusing them outright when no stager is wired is
 * deliberate: the alternative is a prompt that references an image the agent was
 * never given.
 */
export async function resolvePromptAttachments(
  options: ProviderSendOptions,
  stageImages: HttpBridgeProviderDependencies["stageImages"],
): Promise<PromptAttachment[] | undefined> {
  const attachments = options.attachments ? [...options.attachments] : [];
  const images = options.images ?? [];
  if (images.length > 0) {
    if (!stageImages) {
      throw new PromptRejectedError(
        "Prompt images require workspace staging before they can be attached",
      );
    }
    attachments.push(...(await stageImages(images)));
  }
  return attachments.length > 0 ? attachments : undefined;
}

/**
 * Drop the staged `dataUrl` before an attachment reaches a bridge that reads
 * the workspace itself.
 *
 * Workspace-reading bridges ignore `dataUrl` but cap request bodies at 2MiB.
 * Forwarding it could make a valid screenshot fail with HTTP 413. Claude and Codex consume it.
 */
export function bridgePromptAttachments(
  agent: ProviderAgent,
  attachments: PromptAttachment[] | undefined,
): PromptAttachment[] | undefined {
  if (!attachments || !servesSharedBridgeSurface(agent)) {
    return attachments;
  }
  return attachments.map((attachment) => ({
    type: attachment.type,
    path: attachment.path,
    ...(attachment.filename ? { filename: attachment.filename } : {}),
  }));
}
