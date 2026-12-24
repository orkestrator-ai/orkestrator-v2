import {
  BACKEND_HELLO_PATH,
  isClientApiCompatible,
  parseBackendHello,
  type BackendHello,
} from "../../backend-profile.js";
import type { ConnectionTransportState } from "../../connections.js";

/**
 * The authenticated handshake with one route.
 *
 * Forward establishment or a TCP connect is not application health: a route
 * is usable only after the gateway accepted the token and answered a hello
 * (or, for an older backend without one, the authenticated status check).
 * Outcomes are typed so the route manager can tell a retryable network
 * failure from one that needs the user (credentials, trust, compatibility).
 */

export type ConnectionCheckCode =
  | "unreachable"
  | "timeout"
  | "authentication-required"
  | "incompatible"
  | "trust-blocked"
  | "protocol";

export type ConnectionCheckError = Error & {
  code: ConnectionCheckCode;
  retryable: boolean;
};

export function connectionCheckError(
  code: ConnectionCheckCode,
  message: string,
  cause?: unknown,
): ConnectionCheckError {
  const error = new Error(
    message,
    cause === undefined ? undefined : { cause },
  ) as ConnectionCheckError;
  error.code = code;
  error.retryable = code === "unreachable" || code === "timeout";
  return error;
}

const CONNECTION_CHECK_CODES = new Set<string>([
  "unreachable",
  "timeout",
  "authentication-required",
  "incompatible",
  "trust-blocked",
  "protocol",
]);

export function isConnectionCheckError(error: unknown): error is ConnectionCheckError {
  return (
    error instanceof Error &&
    CONNECTION_CHECK_CODES.has((error as Partial<ConnectionCheckError>).code as string) &&
    typeof (error as Partial<ConnectionCheckError>).retryable === "boolean"
  );
}

export function transportStateForError(error: unknown): ConnectionTransportState {
  if (!isConnectionCheckError(error)) return "unreachable";
  switch (error.code) {
    case "authentication-required":
      return "authentication-required";
    case "trust-blocked":
      return "trust-blocked";
    case "incompatible":
    case "protocol":
      return "incompatible";
    default:
      return "unreachable";
  }
}

/**
 * The backend proved its installation identity and capabilities. A backend that
 * does not answer the hello handshake fails the check like any other.
 */
export type HelloOutcome = { kind: "hello"; hello: BackendHello; latencyMs?: number };

const MAX_HELLO_BYTES = 64 * 1024;

export type HelloOptions = {
  timeoutMs: number;
  /** Cancel the check with the caller's reason, independently of its timeout. */
  signal?: AbortSignal;
  /** Message used when the route is a network path the user can check. */
  unreachableMessage?: string;
  fetchImpl?: typeof fetch;
  /**
   * Extra request headers, never the authorization: a command node's
   * heartbeat names itself (`x-orkestrator-controller`) so the hello also
   * says whether it is still attached.
   */
  headers?: Record<string, string>;
};

/**
 * Authenticate and identify one route. Redirects are refused: application
 * authorization never follows a redirect to another origin.
 */
export async function checkBackendRoute(
  baseUrl: string,
  token: string,
  options: HelloOptions,
): Promise<HelloOutcome> {
  const fetchImpl = options.fetchImpl ?? fetch;
  options.signal?.throwIfAborted();
  const controller = new AbortController();
  const signal = options.signal
    ? AbortSignal.any([options.signal, controller.signal])
    : controller.signal;
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs);
  const started = performance.now();
  try {
    const hello = await requestJson(
      fetchImpl,
      new URL(BACKEND_HELLO_PATH, baseUrl),
      token,
      signal,
      options.headers,
    );
    options.signal?.throwIfAborted();
    if (hello.status === 401)
      throw connectionCheckError("authentication-required", "The gateway token was rejected.");
    if (hello.status !== 200) {
      const payload = (hello.json ?? {}) as { error?: unknown };
      throw connectionCheckError(
        "protocol",
        typeof payload.error === "string"
          ? payload.error.slice(0, 200)
          : `Backend check failed with HTTP ${hello.status}.`,
      );
    }
    let parsed: BackendHello;
    try {
      parsed = parseBackendHello(hello.json);
    } catch (error) {
      throw connectionCheckError(
        "protocol",
        "The backend did not answer the hello handshake. Update it.",
        error,
      );
    }
    if (!isClientApiCompatible(parsed)) {
      throw connectionCheckError(
        "incompatible",
        `This backend (${parsed.appVersion}) does not support this client's API version. Update one of them.`,
      );
    }
    // Shown to people as it is, so whole milliseconds.
    const latencyMs = Math.max(1, Math.round(performance.now() - started));
    return { kind: "hello", hello: parsed, latencyMs };
  } catch (error) {
    options.signal?.throwIfAborted();
    if (controller.signal.aborted) {
      const seconds = options.timeoutMs / 1_000;
      throw connectionCheckError(
        "timeout",
        `The backend did not respond within ${seconds} second${seconds === 1 ? "" : "s"}.`,
        error,
      );
    }
    if (isConnectionCheckError(error)) throw error;
    if (error instanceof TypeError) {
      throw connectionCheckError(
        "unreachable",
        options.unreachableMessage ??
          "Could not reach the backend. Check its HTTPS address and Tailscale connection.",
        error,
      );
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

async function requestJson(
  fetchImpl: typeof fetch,
  url: URL,
  token: string,
  signal: AbortSignal,
  extraHeaders?: Record<string, string>,
): Promise<{ status: number; json: unknown }> {
  const response = await fetchImpl(url, {
    headers: { ...extraHeaders, authorization: `Bearer ${token}`, accept: "application/json" },
    redirect: "manual",
    signal,
  });
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => undefined);
    throw connectionCheckError(
      "protocol",
      "The backend answered with a redirect. Use its final HTTPS origin.",
    );
  }
  const text = await response.text().catch(() => "");
  if (text.length > MAX_HELLO_BYTES) return { status: response.status, json: undefined };
  try {
    return { status: response.status, json: JSON.parse(text) as unknown };
  } catch {
    return { status: response.status, json: undefined };
  }
}
