import { describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { applyBuildPipelineLive } from "@orkestrator/protocol/build-pipeline-live";
import { applyMultiReviewLive } from "@orkestrator/protocol/multi-review-live";
import { createCommandRegistry } from "../commands/registry.js";
import type { CommandContext } from "../commands/context.js";
import { StorageService } from "../storage/service.js";
import { BackendRuntime } from "../backend-runtime.js";

/*
 * network-bytes 2001: a save that moves only live fields (a transcript
 * checkpoint, a progress observation) is answered with those fields alone to
 * a caller holding the control fingerprint; anything else still arrives whole.
 */

type Invoke = (command: string, args: Record<string, unknown>) => Promise<unknown>;

async function withCommands<T>(
  run: (invoke: Invoke, storage: StorageService) => Promise<T>,
): Promise<T> {
  const dataDir = await fs.mkdtemp(path.join(tmpdir(), "orkestrator-live-read-"));
  const storage = new StorageService(dataDir);
  await storage.init();
  const commands = createCommandRegistry({});
  const context = {
    appRoot: "",
    resourceRoot: "",
    toolchainBinDir: "",
    emit: () => undefined,
    storage,
    runtime: new BackendRuntime({ emit: () => undefined }),
  } as unknown as CommandContext;
  const invoke: Invoke = async (command, args) => {
    const handler = commands.get(command);
    if (!handler) throw new Error(`Command not registered: ${command}`);
    return await handler(args, context);
  };
  try {
    return await run(invoke, storage);
  } finally {
    context.runtime.shutdown();
    await context.runtime.terminals.history.settled();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
}

const size = (value: unknown) => JSON.stringify(value).length;

function pipeline(overrides: Record<string, unknown> = {}, build: object = {}) {
  return {
    id: "p1",
    projectId: "proj-1",
    environmentId: "",
    phase: "building",
    currentSessionIndex: 0,
    taskSnapshot: { title: "Task", description: "d".repeat(2_000) },
    keyInformation: { summary: "k".repeat(1_000) },
    stepTimings: Array.from({ length: 20 }, (_, index) => ({ step: `s${index}`, ms: index })),
    sessions: [
      {
        phase: "build",
        iteration: 0,
        sessionKey: "build",
        sdkSessionId: "sdk-build",
        status: "running",
        startedAt: "2026-11-14T00:00:00.000Z",
        label: "Build",
        messageRevision: 1,
        tokenCount: 100,
        activity: "Reading files",
        interactionPolicy: { mode: "unattended" },
        ...build,
      },
    ],
    ...overrides,
  };
}

type PipelineAnswer = Record<string, unknown> & {
  record?: { revision: number; snapshot: Record<string, unknown> };
  controlFingerprint?: string;
  detailFingerprint?: string;
};

describe("get_build_pipeline live answers", () => {
  async function first(invoke: Invoke, storage: StorageService) {
    await storage.saveBuildPipeline("p1", "proj-1", "", 1, pipeline());
    const answer = (await invoke("get_build_pipeline", {
      pipelineId: "p1",
      knownDetailFingerprint: "",
      knownControlFingerprint: "",
    })) as PipelineAnswer;
    expect(answer.controlFingerprint).toMatch(/^cf1:[0-9a-f]{32}$/);
    return answer;
  }

  test("a checkpoint-only save is answered with the live fields", async () => {
    await withCommands(async (invoke, storage) => {
      const held = await first(invoke, storage);
      // A transcript checkpoint: cursor, usage and activity move.
      await storage.saveBuildPipeline(
        "p1",
        "proj-1",
        "",
        1,
        pipeline({}, { messageRevision: 2, tokenCount: 250, activity: "Editing" }),
      );
      const live = (await invoke("get_build_pipeline", {
        pipelineId: "p1",
        knownRevision: held.record!.revision,
        knownDetailFingerprint: held.detailFingerprint,
        knownControlFingerprint: held.controlFingerprint,
      })) as PipelineAnswer & { live: never; revision: number };
      expect(live.controlOmitted).toBe(true);
      expect(live).not.toHaveProperty("record");
      expect(live.controlFingerprint).toBe(held.controlFingerprint);
      expect(live.revision).toBe(held.record!.revision + 1);

      // Laid over the held record, it is the record a full read returns.
      const full = (await invoke("get_build_pipeline", {
        pipelineId: "p1",
        knownDetailFingerprint: "",
      })) as PipelineAnswer;
      const laid = applyBuildPipelineLive(held.record!.snapshot, live.live);
      expect(laid).toEqual(full.record!.snapshot);
      // Measured: the live answer is a small fraction of the record.
      expect(size(live) * 5).toBeLessThan(size(full));
    });
  });

  test("a phase change still arrives as the whole record", async () => {
    await withCommands(async (invoke, storage) => {
      const held = await first(invoke, storage);
      await storage.saveBuildPipeline("p1", "proj-1", "", 1, pipeline({ phase: "reviewing" }));
      const answer = (await invoke("get_build_pipeline", {
        pipelineId: "p1",
        knownRevision: held.record!.revision,
        knownDetailFingerprint: held.detailFingerprint,
        knownControlFingerprint: held.controlFingerprint,
      })) as PipelineAnswer;
      expect(answer).not.toHaveProperty("controlOmitted");
      expect(answer.record!.snapshot.phase).toBe("reviewing");
      expect(answer.controlFingerprint).not.toBe(held.controlFingerprint);
    });
  });

  test("a stale fingerprint, or a changed detail, gets the record; no fingerprint gets no field", async () => {
    await withCommands(async (invoke, storage) => {
      const held = await first(invoke, storage);
      const stale = (await invoke("get_build_pipeline", {
        pipelineId: "p1",
        knownDetailFingerprint: held.detailFingerprint,
        knownControlFingerprint: "cf1:stale",
      })) as PipelineAnswer;
      expect(stale.record).toBeDefined();
      // The detail moved while the control did not: the detail must arrive.
      await storage.saveBuildPipeline(
        "p1",
        "proj-1",
        "",
        1,
        pipeline({ keyInformation: { summary: "changed" } }),
      );
      const detail = (await invoke("get_build_pipeline", {
        pipelineId: "p1",
        knownDetailFingerprint: held.detailFingerprint,
        knownControlFingerprint: held.controlFingerprint,
      })) as PipelineAnswer;
      expect(detail.record).toBeDefined();
      const plain = (await invoke("get_build_pipeline", {
        pipelineId: "p1",
        knownDetailFingerprint: "",
      })) as PipelineAnswer;
      expect(plain).not.toHaveProperty("controlFingerprint");
    });
  });
});

function workflow(overrides: Record<string, unknown> = {}, reviewer: object = {}) {
  const timestamp = "2026-01-01T00:00:00.000Z";
  return {
    version: 1,
    controller: "backend",
    id: "multi-1",
    environmentId: "env-1",
    projectId: "project-1",
    targetBranch: "main",
    reviewers: [
      {
        id: "r1",
        agent: "claude",
        model: "opus",
        status: "running",
        progressAt: timestamp,
        progressDigest: "a",
        tokenCount: 10,
        instructions: "i".repeat(3_000),
        ...reviewer,
      },
    ],
    addressFindingsModel: { agent: "codex", model: "gpt-5.6" },
    phase: "reviewing",
    createdAt: timestamp,
    updatedAt: timestamp,
    backendRevision: 0,
    ...overrides,
  };
}

type WorkflowAnswer = Record<string, unknown> & {
  revision: number;
  snapshot?: Record<string, unknown>;
  controlFingerprint?: string;
};

describe("get_multi_review_workflow live answers", () => {
  async function first(invoke: Invoke, storage: StorageService) {
    await storage.addEnvironment({
      id: "env-1",
      projectId: "project-1",
      name: "review",
      branch: "change",
      containerId: null,
      status: "running",
      prUrl: null,
      prState: null,
      hasMergeConflicts: null,
      createdAt: new Date(0).toISOString(),
      networkAccessMode: "full",
      order: 0,
      environmentType: "local",
      worktreePath: "/tmp/review",
      setupScriptsComplete: true,
    });
    await storage.saveMultiReviewWorkflow("multi-1", "env-1", 1, workflow());
    const answer = (await invoke("get_multi_review_workflow", {
      workflowId: "multi-1",
      knownControlFingerprint: "",
    })) as WorkflowAnswer;
    expect(answer.controlFingerprint).toMatch(/^cf1:[0-9a-f]{32}$/);
    return answer;
  }

  test("a progress-only save is answered with the live fields", async () => {
    await withCommands(async (invoke, storage) => {
      const held = await first(invoke, storage);
      await storage.saveMultiReviewWorkflow(
        "multi-1",
        "env-1",
        1,
        workflow(
          { updatedAt: "2026-01-01T00:01:00.000Z" },
          { progressAt: "2026-01-01T00:01:00.000Z", progressDigest: "b", tokenCount: 99 },
        ),
      );
      const live = (await invoke("get_multi_review_workflow", {
        workflowId: "multi-1",
        knownRevision: held.revision,
        knownControlFingerprint: held.controlFingerprint,
      })) as WorkflowAnswer & { live: never };
      expect(live.controlOmitted).toBe(true);
      expect(live).not.toHaveProperty("snapshot");
      expect(live.revision).toBe(held.revision + 1);
      const full = (await invoke("get_multi_review_workflow", {
        workflowId: "multi-1",
      })) as WorkflowAnswer;
      expect(applyMultiReviewLive(held.snapshot, live.live)).toEqual(full.snapshot);
      expect(size(live) * 5).toBeLessThan(size(full));
    });
  });

  test("a phase or reviewer status change still arrives whole", async () => {
    await withCommands(async (invoke, storage) => {
      const held = await first(invoke, storage);
      for (const changed of [
        workflow({ phase: "consolidating" }),
        workflow({}, { status: "completed" }),
      ]) {
        await storage.saveMultiReviewWorkflow("multi-1", "env-1", 1, changed);
        const answer = (await invoke("get_multi_review_workflow", {
          workflowId: "multi-1",
          knownControlFingerprint: held.controlFingerprint,
        })) as WorkflowAnswer;
        expect(answer).not.toHaveProperty("controlOmitted");
        expect(answer.snapshot).toBeDefined();
        expect(answer.controlFingerprint).not.toBe(held.controlFingerprint);
      }
    });
  });

  test("callers that name no fingerprint keep the record shape", async () => {
    await withCommands(async (invoke, storage) => {
      await first(invoke, storage);
      const plain = (await invoke("get_multi_review_workflow", {
        workflowId: "multi-1",
      })) as WorkflowAnswer;
      expect(plain).not.toHaveProperty("controlFingerprint");
      expect(plain.snapshot).toBeDefined();
    });
  });
});
