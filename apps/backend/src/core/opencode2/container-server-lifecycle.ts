/**
 * The OpenCode server inside a container environment, and the one entry
 * point the native-agent service uses for either kind of environment
 * ({@link openCode2EnvironmentServer}). The container commands
 * (`start_opencode_server`, `stop_opencode_server`, `get_opencode_server_status`)
 * reach it through {@link startOpenCodeContainerServer},
 * {@link stopOpenCodeContainerServer} and {@link openCodeContainerServerStatus}.
 *
 * Started only when an OpenCode session needs it, on
 * {@link OPENCODE2_SERVER_PORT}:
 *
 * - only in a container whose image lists `opencode2` and that publishes the
 *   port ({@link containerRunsOpenCode2}); a container from an older image
 *   must be rebuilt;
 * - on an `opencode2-launch=1` image, started by the root-owned launcher from
 *   root's binary and configuration, with its listening socket recorded
 *   (`container-launch.ts`), as 1.x was; on an older image, by
 *   `buildOpenCode2ContainerStartScript` from node's login shell. Either way
 *   the password goes on stdin to a root-only file (`opencode2-token`) and to
 *   the server alone, the credential plugin keeps it from the agent's tools,
 *   and an image that keeps no root credential is refused rather than weakened;
 * - ready once `/api/info` answers as 2.x, then warmed once in `/workspace`
 *   (`/api/agent`) so its plugins load before any tool can run;
 * - every request re-checks the listener after a refused connection or an
 *   answer the password does not open (`listener-recheck.ts`);
 * - reused while it answers with the persisted password and was started with
 *   the current plugins, and adopted after a backend restart (it outlives
 *   the backend, as every container server does).
 *
 * Observers (`start: false`) never start one. A container stop ends it.
 * Starts share the container's OpenCode bridge-operation queue, so they never
 * race a login sync. A server this backend started and checked within
 * `OBSERVED_VALIDITY_MS` is reused without another round of `docker exec`s:
 * every provider call that needs the server asks for it.
 */
import { createHash } from "node:crypto";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import { mintBridgeToken } from "@orkestrator/protocol/node/bridge-credential";
import { ProviderUnavailableError } from "../agent-provider-contract.js";
import { syncContainerLoginUnlocked, type ContainerRunners } from "../agent-accounts/index.js";
import {
  type CommandContext,
  dockerExec,
  getHostPort,
  isContainerRunning,
  isHttpServerReachable,
  waitForHttpServerExit,
} from "../commands/index.js";
import { OPENCODE2_SERVER_PORT } from "../constants.js";
import {
  assertContainerNotDraining,
  boundDiagnosticTail,
  boundedTailCommand,
  containerBridgeOperationId,
  enqueueContainerBridgeOperation,
  ensureCurrentBootReady,
  networkOwnerContainer,
  readImageManifest,
} from "../containers/index.js";
import {
  launchContainerScript,
  readContainerBridgeToken,
  readContainerOpenCodeCredential,
  recheckContainerOpenCodeListener,
  removeContainerBridgeCredential,
} from "../containers/bridge-credential.js";
import {
  containerOpenCode2Mode,
  type OpenCode2ContainerMode,
} from "../containers/credential-mode.js";
import { currentRuntimeIdentity } from "../containers/lifecycle-service.js";
import { openCodeListenerRecheckFetch, type OpenCodeListenerRecheck } from "./listener-recheck.js";
import { retryableBridgeStartupError } from "../local-server-runtime.js";
import type { Environment } from "../models.js";
import { OpenCode2Client } from "./client.js";
import {
  OPENCODE2_CONTAINER_DIRECTORY,
  OPENCODE2_CONTAINER_LOG,
  OPENCODE2_CONTAINER_PLUGINS_FINGERPRINT,
  OPENCODE2_CONTAINER_PLUGINS_FINGERPRINT_FILE,
  STOP_OPENCODE2_CONTAINER_SERVER_SCRIPT,
  buildOpenCode2ContainerStartScript,
  manifestRunsOpenCode2,
  publishesOpenCode2Port,
} from "./container-server.js";
import type { OpenCode2ServerConnection } from "./environment-provider.js";
import { OPENCODE2_CREDENTIAL_PLUGIN_ID, waitForOpenCode2Ready } from "./server.js";
import {
  OPENCODE2_LAUNCH_FINGERPRINT,
  recordOpenCode2Listener,
  startOpenCode2WithLauncher,
  stopOpenCode2Listeners,
} from "./container-launch.js";
import { renewOpenCodeContainerHandoff } from "./host-launch.js";
import { ensureOpenCode2HostServer, peekOpenCode2HostServer } from "./host-server.js";
import { runCommand } from "../shell.js";

const log = createLogger("native-agent.opencode2");

/** The first start imports the container's credentials and migrates an empty database. */
export const OPENCODE2_CONTAINER_READY_TIMEOUT_MS = 75_000;
/** How long an observer trusts a known server before asking it again. */
const OBSERVED_VALIDITY_MS = 10_000;
/** How often an observer may look for a server this backend did not start. */
const ADOPT_RETRY_MS = 15_000;
const PROBE_TIMEOUT_MS = 3_000;

interface ContainerServerRecord {
  containerId: string;
  connection: OpenCode2ServerConnection;
  checkedAt: number;
}

interface ContainerServers {
  records: Map<string, ContainerServerRecord>;
  adoptAttempts: Map<string, number>;
}

/** Per backend runtime, so two backends in one process (tests) never share records. */
const runtimeServers = new WeakMap<object, ContainerServers>();

function serversOf(context: Pick<CommandContext, "runtime">): ContainerServers {
  let servers = runtimeServers.get(context.runtime);
  if (!servers) {
    servers = { records: new Map(), adoptAttempts: new Map() };
    runtimeServers.set(context.runtime, servers);
  }
  return servers;
}

/**
 * A new password is a new server, so the router rebuilds its 2.x provider.
 * Every request goes through the listener re-check
 * (`listener-recheck.ts`): after a refused connection or an answer
 * the password does not open, root is asked which socket listens on the port,
 * and once it is not the recorded one nothing more is sent on this connection.
 */
export function openCode2ContainerConnection(
  containerId: string,
  hostPort: number,
  password: string,
  recheck: OpenCodeListenerRecheck = () =>
    recheckContainerOpenCodeListener(containerId, "opencode2"),
): OpenCode2ServerConnection {
  const passwordTag = createHash("sha256").update(password).digest("hex").slice(0, 12);
  return {
    baseUrl: `http://127.0.0.1:${hostPort}`,
    password,
    directory: OPENCODE2_CONTAINER_DIRECTORY,
    generation: `container:${containerId}:${hostPort}:${passwordTag}`,
    fetch: openCodeListenerRecheckFetch(fetch, recheck, "opencode2").fetch,
  };
}

async function answersAs2x(connection: OpenCode2ServerConnection): Promise<boolean> {
  try {
    const info = await new OpenCode2Client(connection).info(AbortSignal.timeout(PROBE_TIMEOUT_MS));
    return info.version.startsWith("2.");
  } catch {
    return false;
  }
}

/**
 * Whether new OpenCode sessions in this container may run on 2.x: its image's
 * manifest lists a 2.x `opencode2`, and the container publishes the 2.x port
 * (one created before the port existed does not). Never assumed: an
 * unreadable image or container answers false.
 */
export async function containerRunsOpenCode2(
  context: Pick<CommandContext, "storage">,
  environment: Pick<Environment, "environmentType" | "containerId" | "containerLifecycle">,
  deps: {
    readManifest?: typeof readImageManifest;
    run?: typeof runCommand;
    networkOwner?: typeof networkOwnerContainer;
  } = {},
): Promise<boolean> {
  const containerId = environment.containerId?.trim();
  if (environment.environmentType !== "containerized" || !containerId) return false;
  const run = deps.run ?? runCommand;
  try {
    const imageId =
      currentRuntimeIdentity(environment as Environment, context)?.imageId ??
      (await run("docker", ["inspect", "--format", "{{.Image}}", containerId], {
        timeoutMs: 10_000,
      }).then(({ stdout }) => stdout.trim()));
    if (!imageId) return false;
    const read = await (deps.readManifest ?? readImageManifest)(imageId, context);
    if (read.kind !== "manifest" || !manifestRunsOpenCode2(read.manifest.agents)) return false;
    const owner = await (deps.networkOwner ?? networkOwnerContainer)(containerId);
    const { stdout } = await run(
      "docker",
      ["inspect", "--format", "{{json .HostConfig.PortBindings}}", owner],
      { timeoutMs: 10_000 },
    );
    return publishesOpenCode2Port(stdout);
  } catch {
    return false;
  }
}

/**
 * Load the workspace's instance, and with it the server's plugins: the
 * credential plugin's hardening (non-dumpable, password out of the
 * environment) is then in place before an agent's first tool call, and before
 * a launched server's socket is recorded. `/api/agent` starts the load;
 * `/api/session/active` does not (probed 2026-11-10). Since 2.2.7 it answers
 * before the plugins finish loading, so the warm also waits for the
 * credential plugin to be listed `active` (`awaitPlugins`; on 2.3.0 the
 * server turned non-dumpable about 250 ms after `/api/agent` answered).
 * A required warm fails unless it is.
 */
async function warmContainerOpenCode2(
  client: OpenCode2Client,
  required = false,
  timeoutMs = 30_000,
): Promise<void> {
  const loaded = await client
    .awaitPlugins({ timeoutMs, pluginId: OPENCODE2_CREDENTIAL_PLUGIN_ID })
    .catch((error: unknown) => {
      if (required) throw error;
      log.warn("container-server.warm-incomplete", {
        error: formatLogError(error, { message: false }),
      });
      return undefined;
    });
  if (loaded === undefined || loaded === "loaded") return;
  if (required) {
    throw new ProviderUnavailableError(
      `OpenCode 2's credential plugin did not load in this container (${loaded}); restart the environment`,
    );
  }
  log.warn("container-server.warm-incomplete", { plugin: loaded });
}

/** Wait for a fresh server, with its log tail in the error when it never answers. */
async function waitForContainerOpenCode2(
  containerId: string,
  client: OpenCode2Client,
  password: string,
): Promise<void> {
  try {
    await waitForOpenCode2Ready(client, { timeoutMs: OPENCODE2_CONTAINER_READY_TIMEOUT_MS });
  } catch (error) {
    const tail = await dockerExec(
      containerId,
      boundedTailCommand(OPENCODE2_CONTAINER_LOG),
      undefined,
      [password],
    ).then(boundDiagnosticTail, () => "");
    const message = error instanceof Error ? error.message : String(error);
    throw new ProviderUnavailableError(`${message}${tail.trim() ? `\n${tail.trim()}` : ""}`, {
      cause: error,
    });
  }
}

/**
 * Start the container's 2.x server, or return the running one. Callers hold
 * the container's OpenCode bridge operation ({@link ensureOpenCode2ContainerServer}).
 *
 * On an `opencode2-launch=1` image (`opencode2-launcher`) the root-owned
 * launcher starts it from root's binary and configuration
 * (`container-launch.ts`), its socket is recorded, and a server is
 * reused only while that socket is still the only listener.
 */
export async function startContainerOpenCode2Server(
  context: CommandContext,
  containerId: string,
  credentialMode: () => Promise<OpenCode2ContainerMode> = () =>
    containerOpenCode2Mode(context, containerId),
  warmTimeoutMs = 30_000,
): Promise<{ connection: OpenCode2ServerConnection; wasRunning: boolean }> {
  assertContainerNotDraining(containerId);
  if (!(await isContainerRunning(containerId))) {
    throw retryableBridgeStartupError("Container is not running");
  }
  const hostPort = await getHostPort(containerId, OPENCODE2_SERVER_PORT);
  if (!hostPort) {
    throw new ProviderUnavailableError(
      "This container was created without the OpenCode 2 port; rebuild it to use OpenCode 2",
    );
  }
  let resolvedMode: OpenCode2ContainerMode | undefined;
  const mode = async (): Promise<OpenCode2ContainerMode> =>
    (resolvedMode ??= await credentialMode());

  const persisted = await readContainerOpenCodeCredential(containerId, {}, "opencode2");
  // The password would go to whatever answers the port now: only the
  // recorded socket, on an image that records one, may receive it.
  const usable =
    persisted.token &&
    persisted.listener !== "replaced" &&
    !(persisted.requiresRecordedListener && persisted.listener !== "ours")
      ? persisted.token
      : null;
  if (usable) {
    const running = openCode2ContainerConnection(containerId, hostPort, usable);
    const launched = persisted.listener === "ours";
    if (
      (await answersAs2x(running)) &&
      (await startedWith(
        containerId,
        launched ? OPENCODE2_LAUNCH_FINGERPRINT : OPENCODE2_CONTAINER_PLUGINS_FINGERPRINT,
      )) &&
      // A login-shell server is not reused once the image can launch one.
      (launched ||
        (await mode().then(
          (current) => current !== "opencode2-launcher",
          () => true,
        )))
    ) {
      return { connection: running, wasRunning: true };
    }
  }
  // A persisted password that no longer answers belongs to a stale process,
  // a server without one was not started by this backend, and a listener that
  // is not the recorded one is an imposter: replace any of them. Such a
  // listener may run under any name, so it is found by the socket it holds.
  const stopListeners = persisted.listener !== "unrecorded";
  if (persisted.token || stopListeners || (await isHttpServerReachable(hostPort, "/api/info"))) {
    if (stopListeners || (await mode()) === "opencode2-launcher") {
      await stopOpenCode2Listeners(containerId);
    }
    await dockerExec(containerId, STOP_OPENCODE2_CONTAINER_SERVER_SCRIPT);
    await removeContainerBridgeCredential(containerId, "opencode2").catch(() => undefined);
    await waitForHttpServerExit(hostPort).catch((error: unknown) => {
      if (!stopListeners) throw error;
      throw new ProviderUnavailableError(
        "Something other than OpenCode 2's server holds its port in this container and could not be stopped; restart the environment",
        { cause: error },
      );
    });
  }

  await ensureCurrentBootReady(containerId);
  const current = await mode();
  // Every image with `opencode2` keeps credentials in root's files; an image
  // that would leave the password where `node` reads it is refused.
  if (current === "token-file") {
    throw new ProviderUnavailableError(
      "This container's image cannot keep the OpenCode 2 password from its agent; rebuild it from a current image",
    );
  }
  if (current === "opencode2-launcher") {
    const password = await startOpenCode2WithLauncher(containerId);
    log.info("container-server.launched", {
      containerPort: OPENCODE2_SERVER_PORT,
      launcher: true,
    });
    const connection = openCode2ContainerConnection(containerId, hostPort, password);
    // No recorded socket exists yet. Startup probes must not trigger identity scans.
    const client = new OpenCode2Client({ ...connection, fetch });
    try {
      await waitForContainerOpenCode2(containerId, client, password);
      // Warmed first: loading the plugins makes the server non-dumpable, so
      // the socket recorded next cannot be taken out of it.
      await warmContainerOpenCode2(client, true, warmTimeoutMs);
      await recordOpenCode2Listener(containerId);
    } catch (error) {
      // Both cleanup steps must be attempted without masking the startup error.
      // Do not log raw cleanup errors: they can contain command output.
      await stopOpenCode2Listeners(containerId).catch(() => {
        log.warn("container-server.cleanup-failed", { step: "stop-listener" });
      });
      await removeContainerBridgeCredential(containerId, "opencode2").catch(() => {
        log.warn("container-server.cleanup-failed", { step: "remove-credential" });
      });
      throw error;
    }
    return { connection, wasRunning: false };
  }
  const password = mintBridgeToken();
  await launchContainerScript(containerId, buildOpenCode2ContainerStartScript(), {
    secrets: { OPENCODE_PASSWORD: password },
    rootCredential: { kind: "opencode2", token: password },
  });
  log.info("container-server.launched", { containerPort: OPENCODE2_SERVER_PORT });
  const connection = openCode2ContainerConnection(containerId, hostPort, password);
  const client = new OpenCode2Client(connection);
  await waitForContainerOpenCode2(containerId, client, password);
  await warmContainerOpenCode2(client);
  return { connection, wasRunning: false };
}

async function startedWith(containerId: string, expected: string): Promise<boolean> {
  const fingerprint = (
    await dockerExec(
      containerId,
      `cat ${OPENCODE2_CONTAINER_PLUGINS_FINGERPRINT_FILE} 2>/dev/null || true`,
    ).catch(() => "")
  ).trim();
  return fingerprint === expected;
}

async function containerEnvironment(
  context: Pick<CommandContext, "storage">,
  environmentId: string,
): Promise<Environment & { containerId: string }> {
  const environment = await context.storage.getEnvironment(environmentId);
  if (!environment) throw new ProviderUnavailableError("The environment no longer exists");
  const containerId = environment.containerId?.trim();
  if (environment.environmentType !== "containerized" || !containerId) {
    throw new ProviderUnavailableError("The environment's container is not available");
  }
  return { ...environment, containerId };
}

/** Deliver the current handoff before a container server can import it. */
export function syncOpenCodeContainerLoginBeforeStart(
  context: CommandContext,
  containerId: string,
  runners?: ContainerRunners,
) {
  return syncContainerLoginUnlocked(context, "opencode", containerId, runners, async () => {
    try {
      await renewOpenCodeContainerHandoff(context);
    } catch (error) {
      createLogger("docker").warn("login-watcher.opencode-renewal-failed", {
        error: formatLogError(error, { message: false }),
      });
    }
  });
}

/** The container environment's 2.x server, started when none is running. */
export async function ensureOpenCode2ContainerServer(
  context: CommandContext,
  environmentId: string,
): Promise<OpenCode2ServerConnection> {
  const environment = await containerEnvironment(context, environmentId);
  const { containerId } = environment;
  const servers = serversOf(context);
  if (environment.revokedInputProviders?.includes("opencode")) {
    throw new ProviderUnavailableError("OpenCode credentials are revoked for this environment");
  }
  if (context.runtime.localServers.isShuttingDown()) {
    throw new ProviderUnavailableError("Backend is shutting down; OpenCode 2 cannot start");
  }
  context.runtime.environments.fence.assertNotMoving(environmentId);
  const known = await reusableRecord(servers, environmentId, containerId);
  if (known) return known;
  if (!(await containerRunsOpenCode2(context, environment))) {
    throw new ProviderUnavailableError(
      "This container's image has no OpenCode 2; rebuild it from a current image to use OpenCode 2",
    );
  }
  const operationId = await containerBridgeOperationId(context, containerId);
  return enqueueContainerBridgeOperation(context, "opencode", operationId, async () => {
    // 2.x imports the login once, on its first start, so it is synced first.
    const current = await containerEnvironment(context, environmentId);
    if (current.revokedInputProviders?.includes("opencode"))
      throw new ProviderUnavailableError("OpenCode credentials are revoked for this environment");
    if ((await syncOpenCodeContainerLoginBeforeStart(context, containerId)) === "failed")
      throw new ProviderUnavailableError("OpenCode credential synchronization failed");
    const started = await startContainerOpenCode2Server(context, containerId);
    if ((await syncContainerLoginUnlocked(context, "opencode", containerId)) === "failed")
      throw new ProviderUnavailableError("OpenCode credential synchronization failed");
    servers.records.set(environmentId, {
      containerId,
      connection: started.connection,
      checkedAt: Date.now(),
    });
    if (!started.wasRunning) log.info("container-server.ready", { environmentId });
    return started.connection;
  });
}

/**
 * A server this backend started in this container, checked recently or
 * answering now; undefined sends the caller through the full start.
 */
async function reusableRecord(
  servers: ContainerServers,
  environmentId: string,
  containerId: string,
  now: () => number = Date.now,
): Promise<OpenCode2ServerConnection | undefined> {
  const known = servers.records.get(environmentId);
  if (known?.containerId !== containerId) return undefined;
  if (now() - known.checkedAt < OBSERVED_VALIDITY_MS) return known.connection;
  if (!(await answersAs2x(known.connection))) return undefined;
  known.checkedAt = now();
  return known.connection;
}

function hostPortOf(connection: OpenCode2ServerConnection): number {
  return Number(new URL(connection.baseUrl).port);
}

/**
 * `start_opencode_server`: the container's server, started when none is
 * running, as a bridge connection (the password is its token).
 */
export async function startOpenCodeContainerServer(
  context: CommandContext,
  containerId: string,
): Promise<{ hostPort: number; wasRunning: boolean; authToken: string }> {
  const operationId = await containerBridgeOperationId(context, containerId);
  return enqueueContainerBridgeOperation(context, "opencode", operationId, async () => {
    // 2.x imports the login once, on its first start, so it is synced first.
    if ((await syncOpenCodeContainerLoginBeforeStart(context, containerId)) === "failed")
      throw new ProviderUnavailableError("OpenCode credential synchronization failed");
    const started = await startContainerOpenCode2Server(context, containerId);
    if ((await syncContainerLoginUnlocked(context, "opencode", containerId)) === "failed")
      throw new ProviderUnavailableError("OpenCode credential synchronization failed");
    return {
      hostPort: hostPortOf(started.connection),
      wasRunning: started.wasRunning,
      authToken: started.connection.password,
    };
  });
}

/** `stop_opencode_server`: stop the container's server and forget its password. */
export async function stopOpenCodeContainerServer(
  context: CommandContext,
  containerId: string,
): Promise<void> {
  const operationId = await containerBridgeOperationId(context, containerId);
  await enqueueContainerBridgeOperation(context, "opencode", operationId, async () => {
    for (const [environmentId, record] of serversOf(context).records) {
      if (record.containerId === containerId) serversOf(context).records.delete(environmentId);
    }
    await stopOpenCode2Listeners(containerId).catch(() => undefined);
    await dockerExec(containerId, STOP_OPENCODE2_CONTAINER_SERVER_SCRIPT);
    await removeContainerBridgeCredential(containerId, "opencode2").catch(() => undefined);
  });
}

/** `get_opencode_server_status`: whether the container's server answers. */
export async function openCodeContainerServerStatus(
  containerId: string,
): Promise<{ running: boolean; hostPort: number | null; authToken?: string }> {
  const hostPort = await getHostPort(containerId, OPENCODE2_SERVER_PORT);
  const password = hostPort ? await readContainerBridgeToken(containerId, "opencode2") : null;
  const running =
    !!hostPort &&
    !!password &&
    (await answersAs2x(openCode2ContainerConnection(containerId, hostPort, password)));
  return { running, hostPort, ...(running && password ? { authToken: password } : {}) };
}

/**
 * The running 2.x server's connection, never starting one. A server this
 * backend did not start (one from before a backend restart) is adopted
 * through its persisted password, at most every {@link ADOPT_RETRY_MS}.
 */
export async function peekOpenCode2ContainerServer(
  context: CommandContext,
  environmentId: string,
  now: () => number = Date.now,
): Promise<OpenCode2ServerConnection | undefined> {
  const environment = await context.storage.getEnvironment(environmentId).catch(() => null);
  const containerId = environment?.containerId?.trim();
  if (
    environment?.environmentType !== "containerized" ||
    !containerId ||
    environment.revokedInputProviders?.includes("opencode")
  )
    return undefined;
  const servers = serversOf(context);
  const known = servers.records.get(environmentId);
  if (known?.containerId === containerId) {
    if (now() - known.checkedAt < OBSERVED_VALIDITY_MS) return known.connection;
    if (await answersAs2x(known.connection)) {
      known.checkedAt = now();
      return known.connection;
    }
    // Gone with the container's last boot: no server, no turn in flight.
    servers.records.delete(environmentId);
    return undefined;
  }
  const lastAttempt = servers.adoptAttempts.get(environmentId);
  if (lastAttempt !== undefined && now() - lastAttempt < ADOPT_RETRY_MS) return undefined;
  servers.adoptAttempts.set(environmentId, now());
  try {
    const hostPort = await getHostPort(containerId, OPENCODE2_SERVER_PORT);
    if (!hostPort) return undefined;
    const password = await readContainerBridgeToken(containerId, "opencode2", {
      timeoutMs: 10_000,
    });
    if (!password) return undefined;
    const connection = openCode2ContainerConnection(containerId, hostPort, password);
    if (!(await answersAs2x(connection))) return undefined;
    servers.records.set(environmentId, { containerId, connection, checkedAt: now() });
    servers.adoptAttempts.delete(environmentId);
    return connection;
  } catch {
    return undefined;
  }
}

/**
 * The 2.x server of any environment: the host one for a local environment,
 * the in-container one for a container environment.
 */
export async function openCode2EnvironmentServer(
  context: CommandContext,
  environmentId: string,
  options: { start: boolean },
): Promise<OpenCode2ServerConnection | undefined> {
  const environment = await context.storage.getEnvironment(environmentId).catch(() => null);
  if (environment?.environmentType === "containerized") {
    return options.start
      ? ensureOpenCode2ContainerServer(context, environmentId)
      : peekOpenCode2ContainerServer(context, environmentId);
  }
  return options.start
    ? ensureOpenCode2HostServer(context, environmentId)
    : peekOpenCode2HostServer(context, environmentId);
}
