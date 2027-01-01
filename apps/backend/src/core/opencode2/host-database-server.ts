/**
 * A 2.x server on the host OpenCode 2.x database, for work that has no
 * session: provider sign-in (`provider-login.ts`) and the host model
 * catalogue (`host-model-catalog/refresh.ts`).
 *
 * Every host 2.x server shares one database under `<data>/opencode2/`
 * (`openCode2HostPaths`), so:
 *
 * - **A running environment's host 2.x server** is used unless the caller
 *   asks for a private one; a write through it reaches every one (2.x reads
 *   credentials from the database per use). Its client is scoped to
 *   Orkestrator's probe directory, never the environment's worktree: 2.x
 *   resolves configuration per location (`x-opencode-directory`), and host
 *   work such as the model catalogue must not see one project's
 *   `opencode.json` providers or restrictions. A coordinator's server is
 *   never used: it runs under the coordinator's own configuration directory
 *   and authority, not the host's.
 * - **Otherwise a private server is started** from the managed binary with
 *   the same database and configuration, in the probe directory, used and
 *   stopped. It is owned like every short-lived probe, so backend shutdown
 *   stops it, and only this child is ever signalled. A database that does
 *   not exist yet is created by it, importing the user's `auth.json` once
 *   (2.x behaviour).
 * - **Either way `use` gets a server that has finished loading.** Since 2.2.7
 *   every route answers with whatever has loaded so far (`awaitPlugins` in
 *   `client.ts`): on 2.6.6 the first seconds have no or only some providers
 *   and models, a key cannot be saved and a sign-in cannot start. A running
 *   server is waited for too, because its probe location may be new. Work on
 *   the stored credentials alone is right from the first answer and skips
 *   the wait (`credentialsOnly`).
 * - **Either way the one-time reconcile of a preview-era database** with
 *   `auth.json` (`opencode2/credential-upgrade.ts`) runs before `use`, so the
 *   first sign-in listing or catalogue refresh after the upgrade sees the
 *   reconciled logins even when no local environment has started. It is
 *   marker-gated and shared between concurrent callers, so it costs a file
 *   check once done.
 *
 * Nothing here logs or returns a credential.
 */
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import { mintBridgeToken } from "@orkestrator/protocol/node/bridge-credential";
import { pushedLoginHostFile } from "../agent-accounts/index.js";
import { resolveOpenCode2Binary } from "../commands/agent-support.js";
import type { CommandContext } from "../commands/index.js";
import { allocateLocalPort } from "../commands/servers.js";
import { OpenCode2Client } from "./client.js";
import { reconcileLegacyOpenCodeLoginsBestEffort } from "./credential-upgrade.js";
import { openCode2RefreshLineageFile } from "./credentials.js";
import { openCode2ServerKey } from "./host-server-state.js";
import { openCode2HostLaunch, waitForOpenCode2Ready, writeOpenCode2HostConfig } from "./server.js";
import { OPENCODE2_HOST_READY_TIMEOUT_MS } from "./host-server.js";

const log = createLogger("native-agent.opencode2");

/**
 * Starting a server and loading it, for work no one is waiting on. It counts
 * from this start's turn, so waiting behind another start costs it nothing.
 */
const DEFAULT_START_TIMEOUT_MS = OPENCODE2_HOST_READY_TIMEOUT_MS + 30_000;

/**
 * The same for a request someone waits for, its time in the start queue
 * included. It ends before a command sent to a connected machine does
 * (`NODE_INVOKE_TIMEOUT_MS`, 60 s), so the caller is told why instead of that
 * the connection was lost.
 */
export const OPENCODE2_HOST_REQUEST_START_TIMEOUT_MS = 50_000;

export const OPENCODE_LOAD_TIMEOUT_MESSAGE =
  "OpenCode did not finish loading its providers in time. Try again.";

/** The working directory of every short-lived host probe and private server. */
export async function probeWorkingDirectory(context: CommandContext): Promise<string> {
  const directory = path.join(context.storage.getDataDir(), "model-catalog-probe");
  await fs.mkdir(directory, { recursive: true });
  return directory;
}

export interface OpenCode2HostDatabaseServerOptions {
  /**
   * Always start a private server, even when a host one runs. For work that
   * outlives a request, such as an OAuth sign-in whose attempt (and callback
   * listener) lives in the server that started it: an environment's server
   * can be stopped or replaced at any time.
   */
  private?: boolean;
  /**
   * `use` touches only the stored credentials, which every server knows from
   * its first answer, so it need not wait for the providers to load.
   */
  credentialsOnly?: boolean;
  /**
   * Bound on queueing behind other starts, starting the server and loading its
   * providers together. Left out, the default bound starts after the queue.
   */
  startTimeoutMs?: number;
  /** Ends the wait for the server, in the queue too; `use` watches its own signal. */
  signal?: AbortSignal;
}

export type WithOpenCode2HostDatabaseServer = <T>(
  context: CommandContext,
  use: (client: OpenCode2Client) => Promise<T>,
  options?: OpenCode2HostDatabaseServerOptions,
) => Promise<T>;

/**
 * A running environment's (not a coordinator's) host 2.x server, as a client
 * scoped to `directory`, so nothing location-dependent reads that
 * environment's project configuration.
 */
function runningHostServerClient(
  localServers: CommandContext["runtime"]["localServers"],
  directory: string,
): OpenCode2Client | undefined {
  for (const [environmentId, entry] of localServers.openCode2.live()) {
    if (entry.coordinator) continue;
    if (localServers.process(openCode2ServerKey(environmentId)) !== entry.child) continue;
    return new OpenCode2Client({
      baseUrl: `http://127.0.0.1:${entry.port}`,
      password: entry.password,
      directory,
    });
  }
  return undefined;
}

/** The once-per-data-directory reconcile with `auth.json`, before the first use. */
async function reconcileBeforeUse(context: CommandContext, client: OpenCode2Client): Promise<void> {
  const authFile = pushedLoginHostFile(context, "opencode");
  if (!authFile) return;
  const dataDir = context.storage.getDataDir();
  await reconcileLegacyOpenCodeLoginsBestEffort(client, {
    authFile,
    dataDir,
    lineageFile: openCode2RefreshLineageFile(dataDir),
  });
}

/** How long a caller waits for a server: until a time limit or its own signal, whichever is first. */
interface StartBound {
  signal: AbortSignal;
  remainingMs: () => number;
  /** What to tell the caller about a wait that failed, which the bound may have ended. */
  explain: (error: unknown) => unknown;
}

function startBound(timeoutMs: number, caller: AbortSignal | undefined): StartBound {
  const deadline = Date.now() + timeoutMs;
  const timeout = AbortSignal.timeout(timeoutMs);
  return {
    signal: caller ? AbortSignal.any([caller, timeout]) : timeout,
    remainingMs: () => Math.max(1, deadline - Date.now()),
    explain: (error) => {
      if (caller?.aborted) return caller.reason;
      // The bound also ends a request in flight, which then fails as unanswered.
      if (timeout.aborted || Date.now() >= deadline) {
        return new Error(OPENCODE_LOAD_TIMEOUT_MESSAGE, { cause: error });
      }
      return error;
    },
  };
}

/** Wait until `client`'s location has loaded everything; throws when `bound` ends first. */
async function awaitLoaded(client: OpenCode2Client, bound: StartBound): Promise<void> {
  const outcome = await client
    .awaitPlugins({ timeoutMs: bound.remainingMs(), signal: bound.signal, intervalMs: 50 })
    .catch((error: unknown) => {
      throw bound.explain(error);
    });
  if (outcome === "timeout") throw new Error(OPENCODE_LOAD_TIMEOUT_MESSAGE);
}

/** A running host 2.x server, else a private one on the same database, for `use`. */
export async function withOpenCode2HostDatabaseServer<T>(
  context: CommandContext,
  use: (client: OpenCode2Client) => Promise<T>,
  options: OpenCode2HostDatabaseServerOptions = {},
): Promise<T> {
  const localServers = context.runtime.localServers;
  const requestBound =
    options.startTimeoutMs === undefined
      ? undefined
      : startBound(options.startTimeoutMs, options.signal);
  const defaultBound = () => startBound(DEFAULT_START_TIMEOUT_MS, options.signal);
  if (!options.private) {
    const running = runningHostServerClient(localServers, await probeWorkingDirectory(context));
    if (running) {
      if (!options.credentialsOnly) await awaitLoaded(running, requestBound ?? defaultBound());
      await reconcileBeforeUse(context, running);
      return use(running);
    }
  }
  if (localServers.isShuttingDown()) {
    throw new Error("Backend is shutting down; OpenCode cannot be started");
  }
  const cliPath = resolveOpenCode2Binary(context);
  const dataDir = context.storage.getDataDir();
  const baseEnv = { ...process.env, ORKESTRATOR_PARENT_PID: String(process.pid) };
  const configDir = await writeOpenCode2HostConfig(dataDir, baseEnv);
  const directory = await probeWorkingDirectory(context);
  const port = await allocateLocalPort();
  const password = mintBridgeToken();
  const launch = openCode2HostLaunch({ cliPath, dataDir, configDir, port, password, baseEnv });
  const key = `opencode2-host-database:${randomUUID()}`;
  const release = await localServers.openCode2.startGate
    .acquire(requestBound?.signal ?? options.signal)
    .catch((error: unknown) => {
      throw requestBound ? requestBound.explain(error) : error;
    });
  const bound = requestBound ?? defaultBound();
  let child: ReturnType<typeof localServers.spawn>;
  try {
    // Shutdown may have begun while this start waited behind another.
    if (localServers.isShuttingDown()) {
      throw new Error("Backend is shutting down; OpenCode cannot be started");
    }
    // The turn can come in the same moment the caller's wait ends.
    bound.signal.throwIfAborted();
    child = localServers.spawn(launch.command, launch.args, {
      cwd: directory,
      env: launch.env,
      detached: process.platform !== "win32",
    });
  } catch (error) {
    release();
    throw bound.explain(error);
  }
  localServers.adoptProcess(key, child);
  child.stdout.resume();
  child.stderr.resume();
  try {
    const client = new OpenCode2Client({
      baseUrl: `http://127.0.0.1:${port}`,
      password,
      directory,
    });
    try {
      await waitForOpenCode2Ready(client, {
        timeoutMs: Math.min(OPENCODE2_HOST_READY_TIMEOUT_MS, bound.remainingMs()),
        isAlive: () => child.exitCode === null && child.signalCode === null,
        signal: bound.signal,
      });
    } catch (error) {
      throw bound.explain(error);
    } finally {
      release();
    }
    if (!options.credentialsOnly) await awaitLoaded(client, bound);
    await reconcileBeforeUse(context, client);
    return await use(client);
  } finally {
    await localServers.terminate(key, child).catch((error: unknown) => {
      log.warn("host-database-server.exit-unclean", {
        error: formatLogError(error, { message: false }),
      });
    });
  }
}
