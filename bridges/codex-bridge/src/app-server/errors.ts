/**
 * Error taxonomy for the app-server transport.
 *
 * The distinction that matters most is **"definitely not executed"** versus
 * **"unknown"**. A prompt may only be auto-retried when the server explicitly
 * says it rejected the request; a transport failure is ambiguous and must be
 * reconciled against persisted history first, or the same turn can run twice and
 * duplicate command executions and file edits.
 */
import type { ProviderFailureReason } from "@orkestrator/protocol/provider-failures";
import {
  EngineProcessExitError,
  type EngineError,
  type EngineGeneration,
} from "../engine/types.js";

/** app-server's documented "ingress queue full, safe to retry" code. */
export const APP_SERVER_OVERLOAD_CODE = -32001;

/** Standard JSON-RPC codes we special-case. */
export const JSON_RPC_INVALID_REQUEST = -32600;
export const JSON_RPC_METHOD_NOT_FOUND = -32601;
export const JSON_RPC_INVALID_PARAMS = -32602;
export const JSON_RPC_INTERNAL_ERROR = -32603;

export interface JsonRpcErrorBody {
  code: number;
  message: string;
  data?: unknown;
}

/** A well-formed JSON-RPC error response; only overload proves non-execution. */
export class AppServerRpcError extends Error {
  readonly code: number;
  readonly data?: unknown;
  readonly method: string;

  constructor(method: string, body: JsonRpcErrorBody) {
    super(`${method} failed (${body.code}): ${body.message}`);
    this.name = "AppServerRpcError";
    this.code = body.code;
    this.data = body.data;
    this.method = method;
  }

  /**
   * Only an explicit overload response is safe to retry blindly: the server has
   * told us it did not accept the request.
   */
  isOverload(): boolean {
    return this.code === APP_SERVER_OVERLOAD_CODE;
  }
}

/**
 * No response arrived within the method's budget. The request may or may not
 * have executed, so this is ambiguous.
 */
export class AppServerTimeoutError extends Error {
  readonly method: string;
  readonly timeoutMs: number;

  constructor(method: string, timeoutMs: number) {
    super(`${method} timed out after ${timeoutMs}ms`);
    this.name = "AppServerTimeoutError";
    this.method = method;
    this.timeoutMs = timeoutMs;
  }
}

/**
 * The child exited (or was restarted) with this request in flight. Ambiguous:
 * the write may have landed before the process died.
 */
export class AppServerProcessExitError extends Error {
  readonly generation: EngineGeneration;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly method?: string;

  constructor(
    message: string,
    options: {
      generation: EngineGeneration;
      exitCode?: number | null;
      signal?: string | null;
      method?: string;
    },
  ) {
    super(message);
    this.name = "AppServerProcessExitError";
    this.generation = options.generation;
    this.exitCode = options.exitCode ?? null;
    this.signal = options.signal ?? null;
    this.method = options.method;
  }
}

/** The peer sent something that is not a valid JSON-RPC envelope. */
export class AppServerProtocolError extends Error {
  readonly detail: string;

  constructor(
    detail: string,
    readonly oversizedInbound = false,
  ) {
    super(`app-server protocol violation: ${detail}`);
    this.name = "AppServerProtocolError";
    this.detail = detail;
  }
}

/** The engine is not in a state that can accept requests (failed, draining...). */
export class AppServerUnavailableError extends Error {
  readonly state: string;

  constructor(state: string, detail?: string) {
    super(detail ? `app-server is ${state}: ${detail}` : `app-server is ${state}`);
    this.name = "AppServerUnavailableError";
    this.state = state;
  }
}

/**
 * Repeated startup failures inside the rolling window. Reported through health
 * as a terminal failure rather than restarting forever.
 */
export class AppServerCircuitOpenError extends Error {
  readonly failures: number;

  constructor(failures: number, lastError?: string) {
    super(
      `app-server failed to start ${failures} times; not retrying until the cooldown ends${lastError ? ` (last error: ${lastError})` : ""}`,
    );
    this.name = "AppServerCircuitOpenError";
    this.failures = failures;
  }
}

/**
 * How a failed dispatch may be handled.
 *
 * - `rejected`  — the server said no; the turn definitely did not start.
 * - `ambiguous` — we do not know; reconcile via persisted history before retrying.
 */
export type DispatchFailureClass = "rejected" | "ambiguous";

export function classifyDispatchFailure(error: unknown): DispatchFailureClass {
  // Only the explicit overload response promises that the request was not
  // enqueued. Other structured RPC errors can still be returned after the
  // server accepted enough of the request to start work, so they require the
  // same history reconciliation as transport failures.
  if (error instanceof AppServerRpcError && error.isOverload()) return "rejected";
  // Timeouts, process exits, write failures and protocol violations all leave
  // open the possibility that the server acted on the request.
  return "ambiguous";
}

/** True when the *same* request id may be re-sent without reconciliation. */
export function isSafeToRetryImmediately(error: unknown): boolean {
  return error instanceof AppServerRpcError && error.isOverload();
}

/**
 * JSON-RPC codes that say the bridge itself asked for something malformed or
 * unknown. A route that fails on one of these has a contract bug on our side.
 */
const REQUEST_CONTRACT_CODES: ReadonlySet<number> = new Set([
  JSON_RPC_INVALID_REQUEST,
  JSON_RPC_METHOD_NOT_FOUND,
  JSON_RPC_INVALID_PARAMS,
]);

/**
 * Whether a route failure came from the Codex app-server rather than from the
 * bridge: the child timed out, exited or restarted with the request in flight,
 * was not accepting requests (starting, draining, circuit open, ownership
 * unavailable), or answered with its own error (a server error, an overload, a
 * refused account refresh). The supervisor already records and recovers those,
 * and the caller polls again, so the route reports them as a warning.
 *
 * A protocol violation, a request the bridge built wrongly
 * (`REQUEST_CONTRACT_CODES`) and any other thrown value stay bridge faults.
 */
export function isCodexEngineFailure(error: unknown): boolean {
  if (error instanceof AppServerRpcError) return !REQUEST_CONTRACT_CODES.has(error.code);
  return (
    error instanceof AppServerTimeoutError ||
    error instanceof AppServerProcessExitError ||
    error instanceof AppServerUnavailableError ||
    error instanceof AppServerCircuitOpenError ||
    error instanceof EngineProcessExitError
  );
}

/** True for the paginated-history response that needs a metadata cross-check. */
export function isPaginatedHistoryUnsupportedError(error: unknown): error is AppServerRpcError {
  return (
    error instanceof AppServerRpcError &&
    error.method === "thread/read" &&
    error.code === JSON_RPC_METHOD_NOT_FOUND &&
    /list_turns is not supported yet/i.test(error.message)
  );
}

/**
 * `thread/read(includeTurns=true)` on a thread whose first turn never
 * materialized fails instead of returning an empty turn list. App-server has
 * used two errors for that state:
 *
 *   -32600 "thread <id> is not materialized yet; includeTurns is unavailable
 *            before first user message"
 *
 *   -32601 "list_turns is not supported yet"
 *
 * The newer wording is also returned for a genuinely paginated thread whose
 * history cannot be read. Codex 0.153.3 defaults durable threads to paginated
 * history and creates the rollout header eagerly, but does not index the thread
 * for paginated reads until its first user message. The -32601 response carries
 * the materialization signal; the metadata-only read is a defence-in-depth
 * cross-check that this is still the untouched, idle start shape rather than a
 * different paginated-history failure. Verified against Codex 0.166.0 in
 * `live-contract.test.ts`. Codex 0.177.1 no longer refuses: it answers an
 * unmaterialized thread's turn read with no turns, so this fallback is kept
 * only for a binary that still does.
 */
export function isUnmaterializedThreadError(
  error: unknown,
  thread?: Record<string, unknown>,
): boolean {
  if (!(error instanceof AppServerRpcError)) return false;
  if (error.method !== "thread/read") return false;
  if (error.code === JSON_RPC_INVALID_REQUEST && /not materialized/i.test(error.message)) {
    return true;
  }
  const status = thread?.status;
  const statusType =
    status && typeof status === "object" && !Array.isArray(status)
      ? (status as Record<string, unknown>).type
      : undefined;
  return (
    isPaginatedHistoryUnsupportedError(error) &&
    thread?.historyMode === "paginated" &&
    thread.preview === "" &&
    typeof thread.createdAt === "number" &&
    thread.updatedAt === thread.createdAt &&
    statusType === "idle"
  );
}

/**
 * A resume attempt against a rollout that no longer exists on disk. The bridge
 * falls back to reconstructing context in a fresh thread — but only for this,
 * never for a transient process error.
 */
export function isMissingRolloutError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const normalized = message.toLowerCase();
  return (
    normalized.includes("thread/resume") && normalized.includes("no rollout found for thread id")
  );
}

export function toEngineError(error: unknown): EngineError {
  if (error instanceof AppServerRpcError) {
    return {
      message: error.message,
      code: String(error.code),
      retryable: error.isOverload(),
      details: typeof error.data === "string" ? error.data : undefined,
    };
  }
  if (error instanceof AppServerTimeoutError) {
    return { message: error.message, code: "timeout", retryable: false };
  }
  if (error instanceof AppServerProcessExitError) {
    return { message: error.message, code: "process-exit", retryable: false };
  }
  if (error instanceof AppServerProtocolError) {
    return { message: error.message, code: "protocol", retryable: false };
  }
  if (error instanceof AppServerUnavailableError) {
    return { message: error.message, code: "unavailable", retryable: false };
  }
  return {
    message: error instanceof Error ? error.message : String(error),
    retryable: false,
  };
}

/**
 * Maps app-server's `CodexErrorInfo` discriminant onto a stable code string.
 * Preserved internally so the UI can keep showing usage-limit and
 * context-window messages distinctly, even though the transport is new.
 */
export function codexErrorInfoToCode(info: unknown): string | undefined {
  if (typeof info === "string") return info;
  if (info && typeof info === "object") {
    const keys = Object.keys(info as Record<string, unknown>);
    return keys.length === 1 ? keys[0] : undefined;
  }
  return undefined;
}

/**
 * The `codexErrorInfo` codes saying the account can spend no more: the plan's
 * usage limit, or (0.173.0) the spend limit set on the API key, its project or
 * its organization ("Your API … has reached its spend limit."). Each is the
 * `usage-limit` failure kind, so the backend's account switch acts on it.
 */
const CODEX_USAGE_LIMIT_CODES: ReadonlySet<string> = new Set([
  "usageLimitExceeded",
  "apiKeySpendLimitExceeded",
  "projectSpendLimitExceeded",
  "organizationSpendLimitExceeded",
  "gatewaySpendLimitExceeded",
]);

/** Whether an app-server `codexErrorInfo` code is a usage or spend limit. */
export function isCodexUsageLimitCode(code: string | undefined): boolean {
  return code !== undefined && CODEX_USAGE_LIMIT_CODES.has(code);
}

/**
 * The provider-neutral failure reason for an app-server `codexErrorInfo`
 * code, or undefined when the code does not settle it (`badRequest`,
 * `other`, a policy refusal) and the error text should decide. See
 * `@orkestrator/protocol/provider-failures`.
 */
export function codexFailureReason(code: string | undefined): ProviderFailureReason | undefined {
  if (isCodexUsageLimitCode(code)) return "usage-limit";
  switch (code) {
    case "unauthorized":
      return "authentication";
    case "rateLimitExceeded":
      return "rate-limit";
    case "modelNotFound":
      return "model-unavailable";
    case "contextWindowExceeded":
      return "context-exhausted";
    case "serverOverloaded":
    case "internalServerError":
    case "flexUnavailable":
    case "policyCapacityUnavailable":
      return "provider-unavailable";
    // The connection variants carry an upstream HTTP status the stored code
    // drops, and a 401 there is a refused login, not an outage: the text
    // decides those.
    default:
      return undefined;
  }
}

/**
 * The upstream HTTP status on a `CodexErrorInfo` variant that carries one
 * (`{ httpConnectionFailed: { httpStatusCode: 401 } }`). The code alone loses
 * it, and a refused login is told from a network failure only by it.
 */
export function codexErrorInfoHttpStatus(info: unknown): number | undefined {
  if (!info || typeof info !== "object") return undefined;
  const values = Object.values(info as Record<string, unknown>);
  if (values.length !== 1) return undefined;
  const payload = values[0];
  if (!payload || typeof payload !== "object") return undefined;
  const status = (payload as { httpStatusCode?: unknown }).httpStatusCode;
  return typeof status === "number" && Number.isSafeInteger(status) ? status : undefined;
}
