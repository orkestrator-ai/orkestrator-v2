import {
  BACKEND_LOG_FILE_PREFIX,
  DESKTOP_SUPERVISED_ENV,
  installProductionApplicationLogging,
  type InstalledApplicationLogging,
} from "@orkestrator/protocol/node/application-logging";
import { installEssentialLog } from "@orkestrator/protocol/node/essential-log";
import type { BackendOptions } from "./options.js";

/**
 * Persists a standalone backend's console output under `<dataDir>/logs`.
 *
 * Under Electron the desktop process captures this backend's stdout and stderr
 * into its own log, but a backend started directly (`bun dist/main.js`, as a
 * headless or Tailscale-served host) writes only to its terminal. That is where
 * bridge restarts and every local bridge's output go, so without a file
 * an agent that vanished mid-turn left no trace once the scrollback was gone.
 *
 * Follows the same Debug logging setting and retention as the desktop log, and
 * writes beside it under its own file prefix. It also owns the essential log,
 * which follows neither.
 */
export function installStandaloneBackendLogging(
  options: Pick<BackendOptions, "dataDir" | "runtimeFlavor">,
  env: NodeJS.ProcessEnv = process.env,
): InstalledApplicationLogging | null {
  if (env[DESKTOP_SUPERVISED_ENV] === "1") {
    // Only this directly supervised process should inherit the flag. Agent
    // CLIs, terminals and bridges can launch independent backends later.
    delete env[DESKTOP_SUPERVISED_ENV];
    return null;
  }
  // Isolated test profiles keep their diagnostics under the profile's logDir.
  if (options.runtimeFlavor === "agent-test") return null;
  const essential = installEssentialLog({ dataDir: options.dataDir, owner: "backend" });
  const logging = installProductionApplicationLogging({
    dataDir: options.dataDir,
    filePrefix: BACKEND_LOG_FILE_PREFIX,
  });
  return {
    ...logging,
    flush: () => Promise.all([logging.flush(), essential.flush()]).then(() => undefined),
    stop: () => Promise.all([logging.stop(), essential.stop()]).then(() => undefined),
  };
}

/** Flushes buffered entries before exit, bounded so a stalled disk cannot hang shutdown. */
export async function stopStandaloneBackendLogging(
  logging: InstalledApplicationLogging | null,
  timeoutMs = 2_000,
  nodeLogStop?: Promise<unknown>,
): Promise<void> {
  if (!logging && !nodeLogStop) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
    timer.unref?.();
  });
  try {
    await Promise.race([Promise.allSettled([logging?.stop(), nodeLogStop]), deadline]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
