import { createHash } from "node:crypto";
import { runCommand } from "../shell.js";
import type { AgentToolConnection } from "../agent-tools.js";
import type { LocalServerKind } from "../local-server-runtime.js";

export const LOCAL_SERVER_HEALTH_ATTEMPTS = 75;
export const LOCAL_SERVER_HEALTH_INTERVAL_MS = 200;
/** How often a stop waits to see a local server's port go quiet. */
export const LOCAL_SERVER_EXIT_POLL_INTERVAL_MS = 100;
/**
 * Tests only: caps every local-server poll interval below at this many
 * milliseconds. Unset, which is production, leaves each interval as declared.
 */
export const LOCAL_SERVER_POLL_OVERRIDE_ENV = "ORKESTRATOR_TEST_LOCAL_SERVER_POLL_MS";

/** `defaultMs`, or the test override when that is a shorter positive whole number. */
export function localServerPollMs(defaultMs: number, env: NodeJS.ProcessEnv = process.env): number {
  const override = Number(env[LOCAL_SERVER_POLL_OVERRIDE_ENV]);
  return Number.isInteger(override) && override >= 1 ? Math.min(defaultMs, override) : defaultMs;
}

/**
 * How many polls cover a wait of `attempts` polls at `defaultMs`. A shorter
 * interval polls more often over the same wait rather than giving up sooner;
 * at the default interval this is exactly `attempts`.
 */
export function pollsForBudget(attempts: number, defaultMs: number, intervalMs: number): number {
  return Math.ceil((attempts * defaultMs) / intervalMs);
}
/**
 * Reusing a running bridge re-checks its health first. The first probe keeps
 * the historical 2s budget so a healthy bridge costs nothing extra; only a miss
 * pays for the slower retries. Worst case before replacement is about 13s.
 */
export const LOCAL_SERVER_REUSE_HEALTH_ATTEMPTS = 3;
export const LOCAL_SERVER_REUSE_FIRST_PROBE_TIMEOUT_MS = 2_000;
export const LOCAL_SERVER_REUSE_RETRY_PROBE_TIMEOUT_MS = 5_000;
export const LOCAL_SERVER_REUSE_HEALTH_INTERVAL_MS = 500;
/**
 * Grok, Cursor, and Pi may need longer to initialize their agent runtime before
 * binding than the lightweight HTTP bridges.
 */
export const ACP_LOCAL_SERVER_HEALTH_ATTEMPTS = 120;
/**
 * OpenCode 2's first start creates its database or migrates one an older 2.x
 * wrote before it answers `/api/info`, which can take far longer than binding
 * a port on a busy host. About 60 s at the poll interval, the budget the
 * separate 2.x host server had (`OPENCODE2_HOST_READY_TIMEOUT_MS`) before the
 * supervisor took it over.
 */
export const OPENCODE_LOCAL_SERVER_HEALTH_ATTEMPTS = 300;

/**
 * Liveness probing for locally bound agent servers and bridges.
 *
 * A leaf: `containers.ts` imported nothing from `servers.ts`
 * except these, which made the container module a back-edge into the server
 * module. The only command module it depends on is the runtime-state leaf.
 */

export async function dockerExecDetached(
  containerId: string,
  command: string,
  redactValues?: ReadonlyArray<string | null | undefined>,
): Promise<void> {
  await runCommand("docker", ["exec", "-d", containerId, "bash", "-lc", command], {
    timeoutMs: 30_000,
    redactValues,
  });
}

/**
 * A health answer counts only as a 2xx that is not an HTML page.
 *
 * OpenCode 2.x serves only `/api/*` and answers every legacy path, including
 * `/global/health`, with its web app's `200 text/html` fallback. Accepting
 * that would report a wrongly pinned or port-squatting 2.x server healthy and
 * then fail every session call. No bridge or 1.x server answers health with
 * HTML; some answer plain text or no body, so only HTML is refused.
 */
export function isHealthyHttpResponse(
  statusCode: number | undefined,
  contentType: string | undefined,
): boolean {
  const status = statusCode ?? 0;
  if (status < 200 || status >= 300) return false;
  return !(contentType ?? "").trim().toLowerCase().startsWith("text/html");
}

/**
 * What one probe learned. `refused` is a 4xx: the server is up and said no,
 * so asking again changes nothing. `unhealthy` is everything else, a missed
 * probe included.
 */
export type HttpHealthAnswer = "healthy" | "refused" | "unhealthy";

export async function probeHttpHealth(
  port: number,
  pathName = "/global/health",
  headers?: Record<string, string>,
  timeoutMs = 2_000,
  signal?: AbortSignal,
): Promise<HttpHealthAnswer> {
  const http = await import("node:http");
  return new Promise((resolve) => {
    let settled = false;
    const complete = (answer: HttpHealthAnswer) => {
      if (settled) return;
      settled = true;
      resolve(answer);
    };
    const request = http.get(
      {
        host: "127.0.0.1",
        port,
        path: pathName,
        timeout: timeoutMs,
        headers,
        signal,
      },
      (response) => {
        response.resume();
        const status = response.statusCode ?? 0;
        if (isHealthyHttpResponse(status, response.headers["content-type"])) complete("healthy");
        else complete(status >= 400 && status < 500 ? "refused" : "unhealthy");
      },
    );
    request.once("timeout", () => {
      request.destroy();
      complete("unhealthy");
    });
    request.once("error", () => complete("unhealthy"));
  });
}

export async function checkHttpHealth(
  ...probe: Parameters<typeof probeHttpHealth>
): Promise<boolean> {
  return (await probeHttpHealth(...probe)) === "healthy";
}

/**
 * Distinguish "nothing is listening" from an authenticated server returning
 * 401/403. Health checks intentionally treat those statuses as unhealthy, but
 * replacement logic still has to stop that process before binding a new one.
 */
export async function isHttpServerReachable(
  port: number,
  pathName = "/global/health",
): Promise<boolean> {
  const http = await import("node:http");
  return new Promise((resolve) => {
    let settled = false;
    const complete = (reachable: boolean) => {
      if (settled) return;
      settled = true;
      resolve(reachable);
    };
    const request = http.get(
      {
        host: "127.0.0.1",
        port,
        path: pathName,
        timeout: 2_000,
      },
      (response) => {
        response.resume();
        complete(true);
      },
    );
    request.once("timeout", () => {
      request.destroy();
      complete(false);
    });
    request.once("error", () => complete(false));
  });
}

/**
 * The route a server answers once it is ready: the bridges' `/global/health`,
 * or OpenCode's `/api/info` (`/global/health` is not an OpenCode 2 route, and
 * its web app answers it with HTML, which `checkHttpHealth` refuses).
 */
export function localServerHealthPath(kind: LocalServerKind): string {
  return kind === "opencode" ? "/api/info" : "/global/health";
}

/**
 * The bridges whose health route wants the bearer bridge token: the SDK and
 * ACP bridges (Cursor, Grok, Pi, Antigravity). Claude and Codex use their own
 * header forms; OpenCode its password.
 */
export function usesBearerBridgeHealth(kind: LocalServerKind): boolean {
  return kind === "cursor" || kind === "grok" || kind === "pi" || kind === "antigravity";
}

export function localServerHealthAttempts(kind: LocalServerKind): number {
  // Cursor, Grok, Pi and Antigravity use the longer budget because their cold
  // start builds a model runtime and may refresh a provider catalogue over the
  // network before it can answer, which is slower than a bridge that only has
  // to bind a port.
  if (kind === "opencode") return OPENCODE_LOCAL_SERVER_HEALTH_ATTEMPTS;
  return usesBearerBridgeHealth(kind)
    ? ACP_LOCAL_SERVER_HEALTH_ATTEMPTS
    : LOCAL_SERVER_HEALTH_ATTEMPTS;
}

export async function waitForHealth(
  port: number,
  pathName = "/global/health",
  attempts = LOCAL_SERVER_HEALTH_ATTEMPTS,
  headers?: Record<string, string>,
  dependencies: {
    checkHealth?: typeof checkHttpHealth;
    delay?: (milliseconds: number) => Promise<void>;
    signal?: AbortSignal;
  } = {},
): Promise<void> {
  const checkHealth = dependencies.checkHealth ?? checkHttpHealth;
  const delay =
    dependencies.delay ??
    ((milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds)));
  // A caller that injects its own delay controls the schedule completely.
  const intervalMs = dependencies.delay
    ? LOCAL_SERVER_HEALTH_INTERVAL_MS
    : localServerPollMs(LOCAL_SERVER_HEALTH_INTERVAL_MS);
  const polls = pollsForBudget(attempts, LOCAL_SERVER_HEALTH_INTERVAL_MS, intervalMs);
  for (let attempt = 0; attempt < polls; attempt += 1) {
    dependencies.signal?.throwIfAborted();
    const healthy = await checkHealth(port, pathName, headers);
    dependencies.signal?.throwIfAborted();
    if (healthy) return;
    await delay(intervalMs);
  }
  throw new Error(`Server on port ${port} did not become healthy`);
}

/**
 * Whether an already-running server still answers health, judged over several
 * probes rather than one.
 *
 * A single missed probe is not evidence of a dead bridge: a host saturated by a
 * test suite or container build can stall a healthy bridge's event loop for
 * seconds. Replacing it kills its agent process tree mid-turn, so the server is
 * unhealthy only after consecutive misses. `isAlive` ends the wait early once
 * the process has exited, when there is nothing left to wait for; it is asked
 * after every miss and again after the pause that follows.
 */
export async function confirmRunningServerHealth(
  port: number,
  headers: Record<string, string> | undefined,
  isAlive: () => boolean,
  dependencies: {
    checkHealth?: typeof checkHttpHealth;
    delay?: (milliseconds: number) => Promise<void>;
    /** The readiness route ({@link localServerHealthPath}); `/global/health` by default. */
    path?: string;
  } = {},
): Promise<{ healthy: boolean; failedProbes: number }> {
  const checkHealth = dependencies.checkHealth ?? checkHttpHealth;
  const delay =
    dependencies.delay ??
    ((milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds)));
  let failedProbes = 0;
  while (failedProbes < LOCAL_SERVER_REUSE_HEALTH_ATTEMPTS) {
    const timeoutMs =
      failedProbes === 0
        ? LOCAL_SERVER_REUSE_FIRST_PROBE_TIMEOUT_MS
        : LOCAL_SERVER_REUSE_RETRY_PROBE_TIMEOUT_MS;
    if (await checkHealth(port, dependencies.path ?? "/global/health", headers, timeoutMs)) {
      return { healthy: true, failedProbes };
    }
    failedProbes += 1;
    if (!isAlive() || failedProbes >= LOCAL_SERVER_REUSE_HEALTH_ATTEMPTS) break;
    await delay(
      dependencies.delay
        ? LOCAL_SERVER_REUSE_HEALTH_INTERVAL_MS
        : localServerPollMs(LOCAL_SERVER_REUSE_HEALTH_INTERVAL_MS),
    );
    if (!isAlive()) break;
  }
  return { healthy: false, failedProbes };
}

export async function waitForLocalServerHealth(
  port: number,
  kind: LocalServerKind,
  headers?: Record<string, string>,
  dependencies?: Parameters<typeof waitForHealth>[4],
): Promise<void> {
  await waitForHealth(
    port,
    localServerHealthPath(kind),
    localServerHealthAttempts(kind),
    headers,
    dependencies,
  );
}

export async function waitForHttpServerExit(port: number, attempts = 50): Promise<void> {
  const intervalMs = localServerPollMs(LOCAL_SERVER_EXIT_POLL_INTERVAL_MS);
  const polls = pollsForBudget(attempts, LOCAL_SERVER_EXIT_POLL_INTERVAL_MS, intervalMs);
  for (let attempt = 0; attempt < polls; attempt += 1) {
    if (!(await isHttpServerReachable(port))) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Server on port ${port} did not stop`);
}

export async function waitForUnhealthy(port: number, attempts = 50): Promise<void> {
  const intervalMs = localServerPollMs(LOCAL_SERVER_EXIT_POLL_INTERVAL_MS);
  const polls = pollsForBudget(attempts, LOCAL_SERVER_EXIT_POLL_INTERVAL_MS, intervalMs);
  for (let attempt = 0; attempt < polls; attempt += 1) {
    if (!(await checkHttpHealth(port))) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Server on port ${port} did not stop`);
}

/** How long a fresh OpenCode server may take to load a directory's instance. */
export const OPENCODE_INSTANCE_WARM_TIMEOUT_MS = 120_000;

/**
 * Let a just-started OpenCode server load `directory` before callers read it.
 *
 * `/global/health` answers before any directory is loaded. The first request
 * that names one loads its configuration and installs the plugin
 * dependencies, which in a container live in the container layer and so are
 * installed again after every rebuild. On a loaded host that outlasted the
 * backend's 30 s status read, and the first prompt after a rebuild was refused
 * as "OpenCode status is unavailable". Best-effort: false leaves the caller's
 * own reads to report a server that never finishes loading.
 */
export function warmOpenCodeInstance(
  port: number,
  directory: string,
  headers: Record<string, string>,
  dependencies: { checkHealth?: typeof checkHttpHealth; timeoutMs?: number } = {},
): Promise<boolean> {
  const checkHealth = dependencies.checkHealth ?? checkHttpHealth;
  return checkHealth(
    port,
    `/session/status?directory=${encodeURIComponent(directory)}`,
    headers,
    dependencies.timeoutMs ?? OPENCODE_INSTANCE_WARM_TIMEOUT_MS,
  );
}

export function openCodeHealthHeaders(password: string): Record<string, string> {
  return {
    Authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`,
  };
}

export function bearerBridgeHeaders(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}` };
}

export function claudeBridgeAuthHeaders(token: string): Record<string, string> {
  return { "X-Orkestrator-Claude-Token": token };
}

export function agentToolConnectionFingerprint(connection: AgentToolConnection): string {
  return createHash("sha256")
    .update(connection.url)
    .update("\0")
    .update(connection.token)
    .digest("hex");
}
