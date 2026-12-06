import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import type { WorkloadContext } from "../../../scripts/efficiency/harness";
import { projectionChangedReadWorkload } from "../../../scripts/efficiency/workloads-projection";
import { displayTailWorkload } from "../../../scripts/efficiency/workloads-storage";
import { pipelineCheckpointWorkload } from "../../../scripts/efficiency/workloads-supervision";

test.each([
  ["projection", "init", projectionChangedReadWorkload],
  ["projection", "shutdown", projectionChangedReadWorkload],
  ["storage", "init", displayTailWorkload],
  ["supervision", "init", pipelineCheckpointWorkload],
] as const)("%s cleans up when %s rejects", async (_name, failingStep, createWorkload) => {
  const failure = new Error(failingStep);
  const draining = Promise.withResolvers<string>();
  const workerExited = Promise.withResolvers<void>();
  const cleanup: string[] = [];
  class StorageService {
    constructor(private readonly directory: string) {}

    async init() {
      if (failingStep === "init") throw failure;
    }
    async addEnvironment() {}
    close() {
      expect(existsSync(this.directory)).toBe(true);
      cleanup.push("storage closed");
    }
  }
  class NativeAgentService {
    async ensureSession() {}
    async getTranscriptUpdate() {
      return { token: "fixture" };
    }
    async shutdown() {
      cleanup.push("shutdown");
      throw failure;
    }
  }
  const modules: Record<string, unknown> = {
    "apps/backend/src/core/storage/service.ts": { StorageService },
    "apps/backend/src/core/storage/checkpointer.ts": {
      pauseBackgroundCheckpoints: (directory: string) => ({
        waitForWorkers: () => {
          draining.resolve(directory);
          return workerExited.promise;
        },
        resume: () => {
          expect(existsSync(directory)).toBe(false);
          cleanup.push("checkpoints resumed");
        },
      }),
    },
    "apps/backend/src/core/native-agent/service.ts": { NativeAgentService },
    "apps/backend/src/core/native-agent/transcript-progress.ts": {
      hasProgressSnapshot: () => true,
    },
    "apps/backend/src/core/build-pipeline/transcript-checkpoints.ts": {},
    "apps/backend/src/core/native-agent/display-tails.ts": {},
    "apps/backend/src/core/native-agent/service-shared.ts": {},
    "packages/protocol/src/node/progressive-transcript.ts": {},
  };
  const context: WorkloadContext = {
    root: "",
    load: async <T>(file: string) => {
      if (!(file in modules)) throw new Error(`Unexpected module ${file}`);
      return modules[file] as T;
    },
    loadOptional: async <T>(file: string) => modules[file] as T | undefined,
  };
  const { cases } = await createWorkload(context);
  const run = cases.find((entry) => entry.run)!.run!().then(
    () => undefined,
    (error: unknown) => error,
  );
  try {
    const directory = await Promise.race([draining.promise, run]);
    expect(typeof directory).toBe("string");
    expect(existsSync(directory as string)).toBe(true);
    expect(cleanup).toEqual(failingStep === "init" ? [] : ["shutdown"]);
  } finally {
    workerExited.resolve();
    expect(await run).toBe(failure);
  }
  expect(cleanup.slice(-2)).toEqual(["storage closed", "checkpoints resumed"]);
});
