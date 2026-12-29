import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import type { StorageService } from "../storage/index.js";

const log = createLogger("nodes");

/**
 * Applies the user's speed limit for file transfers, now and whenever the
 * settings change, until the returned function is called. `apply` gets bytes
 * per second, 0 for no limit.
 */
export function followFileTransferLimit(
  storage: Pick<StorageService, "loadConfig" | "addResourceChangeListener">,
  apply: (bytesPerSecond: number) => void,
): () => void {
  let stopped = false;
  const read = async () => {
    try {
      const { fileTransferLimitMbps } = (await storage.loadConfig()).global;
      if (!stopped) apply(((fileTransferLimitMbps ?? 0) * 1_000_000) / 8);
    } catch (error) {
      log.warn("file-transfers.limit-unread", {
        error: formatLogError(error, { message: false }),
      });
    }
  };
  const unfollow = storage.addResourceChangeListener((change) => {
    if (change.resource === "config") void read();
  });
  void read();
  return () => {
    stopped = true;
    unfollow();
  };
}
