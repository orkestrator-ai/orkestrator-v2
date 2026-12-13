import { promises as fs } from "node:fs";
import { createLogger } from "@orkestrator/protocol/logger";
import { parseBackendInstanceDescriptor } from "@orkestrator/protocol/backend-instance";
import { createBackendOwnershipLock } from "@orkestrator/protocol/node/process-owner-lock";
import {
  descriptorProcessRefusal,
  desktopUsesService,
} from "@orkestrator/protocol/node/standalone-service";
import { instanceDescriptorPath } from "./instance-descriptor.js";

const log = createLogger("backend");

type ProcessCheck = typeof descriptorProcessRefusal;

/**
 * Whether the descriptor in `dataDir` names a backend that is verifiably still
 * running. A PID alone is not enough: the descriptor outlives a crash, SIGKILL
 * or reboot, and its PID can be reused by an unrelated process. Only a
 * descriptor whose process identity (Linux) or start time (elsewhere) still
 * matches counts as live. One that cannot be confirmed is logged and ignored:
 * the caller already holds the ownership lock every current launcher takes,
 * and every release the service installer accepts publishes that identity.
 */
export async function verifiedLiveInstance(
  dataDir: string,
  check: ProcessCheck = descriptorProcessRefusal,
): Promise<{ pid: number; owner?: string } | null> {
  let descriptor;
  try {
    descriptor = parseBackendInstanceDescriptor(
      JSON.parse(await fs.readFile(instanceDescriptorPath(dataDir), "utf8")),
    );
  } catch {
    return null;
  }
  if (descriptor.pid === process.pid) return null;
  const refusal = await check(descriptor);
  if (refusal === null) return { pid: descriptor.pid, owner: descriptor.owner };
  if (refusal.startsWith("cannot be confirmed"))
    log.warn("ownership.stale-descriptor-unconfirmed", { pid: descriptor.pid });
  return null;
}

// Keep the original lock path for overlap with a draining desktop from an
// earlier release. All entry points hold it through drain and process exit.
export async function acquireBackendOwnership(
  dataDir: string,
  owner: "desktop" | "service" | "foreground",
  waitMs = 20_000,
  check: ProcessCheck = descriptorProcessRefusal,
): Promise<void> {
  const tryLock = createBackendOwnershipLock(dataDir);
  const deadline = performance.now() + waitMs;
  for (;;) {
    const release = tryLock();
    if (release) {
      try {
        // A pre-lock standalone release may already be serving this directory.
        if (await verifiedLiveInstance(dataDir, check))
          throw new Error(
            "Another backend owns this data directory. Stop it before switching modes.",
          );
        if (owner !== "service" && desktopUsesService(dataDir))
          throw new Error(
            "This directory is service-managed. Check orkestrator service status or run orkestrator service uninstall before switching modes.",
          );
        process.once("exit", release);
        return;
      } catch (error) {
        release();
        throw error;
      }
    }
    if (performance.now() >= deadline) break;
    await Bun.sleep(100);
  }
  throw new Error(
    "Another backend still owns this data directory. Check orkestrator service status or wait for shutdown.",
  );
}
