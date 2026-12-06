import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { WorkloadContext } from "./harness.js";

type PauseCheckpoints = (directory: string) => {
  waitForWorkers(): Promise<void>;
  resume(): void;
};

export async function loadCheckpointPause(context: WorkloadContext) {
  const module = await context.loadOptional<{ pauseBackgroundCheckpoints?: PauseCheckpoints }>(
    "apps/backend/src/core/storage/checkpointer.ts",
  );
  return module?.pauseBackgroundCheckpoints;
}

/** Owns the directory and everything opened in it, including on failed setup. */
export async function withTempDir<T>(
  prefix: string,
  run: (directory: string, opened: <R extends { close?(): void }>(resource: R) => R) => Promise<T>,
  pauseCheckpoints?: PauseCheckpoints,
): Promise<T> {
  const directory = await mkdtemp(path.join(tmpdir(), prefix));
  await using resources = new AsyncDisposableStack();
  try {
    return await run(directory, (resource) => {
      resources.defer(() => resource.close?.());
      return resource;
    });
  } finally {
    const checkpoints = pauseCheckpoints?.(directory);
    try {
      try {
        await checkpoints?.waitForWorkers();
      } finally {
        await resources.disposeAsync();
      }
      // Keep the directory if either draining or closing failed.
      await rm(directory, { recursive: true, force: true });
    } finally {
      checkpoints?.resume();
    }
  }
}
