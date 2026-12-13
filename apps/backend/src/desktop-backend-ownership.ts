import path from "node:path";
import { createProcessOwnerLock } from "@orkestrator/protocol/node/process-owner-lock";
import { desktopUsesService } from "@orkestrator/protocol/node/standalone-service";
import { liveInstanceIn } from "./instance-descriptor.js";

// Keep the original lock path for overlap with a draining desktop from an
// earlier release. All entry points hold it through drain and process exit.
export async function acquireBackendOwnership(
  dataDir: string,
  owner: "desktop" | "service" | "foreground",
  waitMs = 20_000,
): Promise<void> {
  const tryLock = createProcessOwnerLock(path.join(dataDir, "desktop-backend"), "owner");
  const deadline = performance.now() + waitMs;
  for (;;) {
    const release = tryLock();
    if (release) {
      try {
        // A pre-lock standalone release may already be serving this directory.
        if (await liveInstanceIn(dataDir))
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
