/**
 * A keep-alive connection pool for Electron main's requests to remote
 * gateways (remote connections and leaf workspaces).
 *
 * Node's `fetch` closes an idle connection after undici's 4 s default, so a
 * command sent after a short pause paid a new TCP and TLS handshake (about
 * 300 ms to a gateway behind Tailscale Serve, against about 7 ms on a reused
 * connection). This pool keeps idle connections for 60 s: below the gateway's
 * own 120 s (`GATEWAY_KEEP_ALIVE_TIMEOUT_MS`) and the at-least-70 s Tailscale
 * Serve kept idle connections for, so the client still closes first. A
 * server that announces a shorter `Keep-Alive: timeout` is honoured.
 *
 * Only remote clients pass it. The global dispatcher, and with it every other
 * request main makes (update checks, previews, the loopback backend), is left
 * alone.
 *
 * The pool is an instance of the `Agent` class of the undici that Node's own
 * `fetch` runs on, taken from its global dispatcher, so the two can never be
 * different versions and no second copy of undici is bundled. Recent undici
 * (7.30 in Electron 45's Node 24, 8.x in Node 26) keeps it under the version
 * 2 key, and undici 8 puts only a compatibility wrapper, not an `Agent`,
 * under the version 1 key. So the version 2 key is read first and the
 * version 1 key only when it is absent (an older undici). When neither holds an `Agent` (Bun, which runs
 * the tests, or a global dispatcher someone replaced with another kind),
 * requests use the default dispatcher as before.
 */

/** Idle time before the client closes a pooled connection to a remote gateway. */
export const REMOTE_GATEWAY_KEEP_ALIVE_MS = 60_000;

/** Where undici keeps its global dispatcher, newest key first. */
const GLOBAL_DISPATCHER_KEYS = [
  Symbol.for("undici.globalDispatcher.2"),
  Symbol.for("undici.globalDispatcher.1"),
] as const;

export interface FetchDispatcher {
  dispatch(...args: unknown[]): unknown;
  close(): Promise<void>;
}

type AgentConstructor = new (options: {
  keepAliveTimeout: number;
  keepAliveMaxTimeout: number;
}) => FetchDispatcher;

export interface RemoteGatewayDispatcherEnvironment {
  /** Where undici keeps its global dispatcher; `globalThis` in production. */
  global: Record<symbol, unknown>;
  /** Loads Node's built-in undici when nothing has used `fetch` yet. */
  loadFetch(): void;
  /** False under Bun, whose `fetch` takes no undici dispatcher. */
  nodeFetch: boolean;
}

const defaultEnvironment = (): RemoteGatewayDispatcherEnvironment => ({
  global: globalThis as unknown as Record<symbol, unknown>,
  // Node loads undici, and installs its global dispatcher, on the first call
  // to `fetch`; a `data:` URL needs no network to do that.
  loadFetch: () => void globalThis.fetch("data:,").catch(() => undefined),
  nodeFetch: typeof process !== "undefined" && !process.versions.bun,
});

let shared: FetchDispatcher | null = null;

function builtinAgent(environment: RemoteGatewayDispatcherEnvironment): AgentConstructor | null {
  const key = GLOBAL_DISPATCHER_KEYS.find((candidate) => environment.global[candidate] != null);
  const current = (key ? environment.global[key] : undefined) as
    { dispatch?: unknown; constructor?: unknown } | undefined;
  if (!current || typeof current.dispatch !== "function") return null;
  const Agent = current.constructor as { name?: string } | undefined;
  return typeof Agent === "function" && Agent.name === "Agent"
    ? (Agent as unknown as AgentConstructor)
    : null;
}

/**
 * The shared keep-alive pool, created on first use, or `undefined` when this
 * runtime's `fetch` cannot take one.
 */
export function remoteGatewayDispatcher(
  environment: RemoteGatewayDispatcherEnvironment = defaultEnvironment(),
): FetchDispatcher | undefined {
  if (shared) return shared;
  if (!environment.nodeFetch) return undefined;
  let Agent = builtinAgent(environment);
  if (!Agent) {
    try {
      environment.loadFetch();
    } catch {
      return undefined;
    }
    Agent = builtinAgent(environment);
  }
  if (!Agent) return undefined;
  shared = new Agent({
    keepAliveTimeout: REMOTE_GATEWAY_KEEP_ALIVE_MS,
    keepAliveMaxTimeout: REMOTE_GATEWAY_KEEP_ALIVE_MS,
  });
  return shared;
}

/** Closes the pool's idle connections at shutdown (and between tests). */
export async function closeRemoteGatewayDispatcher(): Promise<void> {
  const dispatcher = shared;
  shared = null;
  await dispatcher?.close().catch(() => undefined);
}
