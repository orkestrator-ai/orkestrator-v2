/**
 * network-bytes 2001: what one idle client reads per minute while one stage
 * of a build pipeline, or the reviewers of a Multi Review, run.
 *
 *   mise exec -- bun apps/backend/scripts/control-read-bytes.ts [--json]
 *
 * A real `StorageService` in a temporary directory and the real
 * `get_build_pipeline` / `get_multi_review_workflow` handlers. Each save is
 * followed by the read a client issues on the change event: "before" with the
 * arguments this tree's renderer sent before 2001 (revision and detail
 * fingerprint), "after" naming the control fingerprint it holds as well.
 *
 * The running stage saves every 5 s (`DEFAULT_TRANSCRIPT_PERSIST_INTERVAL_MS`)
 * and each save is a checkpoint: the session's transcript cursor
 * (`messageRevision`, `messagesFingerprint`, `messagesPersistedAt`,
 * `transcript`), its usage (`tokenCount`) and its activity line move. The
 * reviewers report progress on the same cadence: each reviewer's progress
 * clock and digest and its usage move. The fixtures are content-free filler
 * sized to measured proportions: a pipeline record of about 150 KB with about
 * 80 % detail (as `lighter-lists-bytes.ts`), a review of four reviewers with
 * finished reports. Bytes are JSON body bytes before compression. Nothing here
 * touches a real data directory, network or provider.
 */
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createCommandRegistry } from "../src/core/commands/registry.js";
import type { CommandContext } from "../src/core/commands/context.js";
import { StorageService } from "../src/core/storage/service.js";
import { BackendRuntime } from "../src/core/backend-runtime.js";

const SAVES_PER_MINUTE = 12;
const filler = (bytes: number) => "x".repeat(bytes);

function pipeline(step: number) {
  return {
    id: "p1",
    projectId: "proj-1",
    environmentId: "",
    phase: "building",
    currentSessionIndex: 2,
    taskSnapshot: { title: "Task", description: filler(60_000) },
    structuredReview: { summary: filler(40_000) },
    keyInformation: { summary: filler(10_000) },
    stepTimings: Array.from({ length: 40 }, (_, index) => ({ step: `s${index}`, ms: index })),
    sessions: Array.from({ length: 3 }, (_, index) => ({
      phase: ["build", "review", "build"][index],
      iteration: index,
      sessionKey: `s${index}`,
      sdkSessionId: `sdk-${index}`,
      status: index === 2 ? "running" : "idle",
      startedAt: "2026-12-12T00:00:00.000Z",
      label: `Stage ${index}`,
      addressFindingsResult: { summary: filler(3_000) },
      interactionPolicy: { mode: "unattended" },
      // Control content that is not detail: prompts, timings, results.
      promptSummary: filler(8_000),
      messageRevision: index === 2 ? step + 1 : 4,
      messagesFingerprint: `tf3:${index === 2 ? step : 0}`,
      messagesPersistedAt: `2026-12-12T00:00:${String(index === 2 ? step * 5 : 0).padStart(2, "0")}.000Z`,
      tokenCount: index === 2 ? 1_000 + step * 250 : 9_000,
      activity: { kind: "tool", label: `step ${index === 2 ? step : 0}` },
    })),
  };
}

function workflow(step: number) {
  const at = `2026-12-12T00:00:${String(step * 5).padStart(2, "0")}.000Z`;
  return {
    version: 1,
    controller: "backend",
    id: "multi-1",
    environmentId: "env-1",
    projectId: "project-1",
    targetBranch: "main",
    phase: "reviewing",
    createdAt: "2026-12-12T00:00:00.000Z",
    updatedAt: at,
    backendRevision: 0,
    addressFindingsModel: { agent: "codex", model: "gpt-5.6" },
    reviewPackage: { summary: filler(12_000) },
    reviewers: Array.from({ length: 4 }, (_, index) => ({
      id: `r${index}`,
      agent: "claude",
      model: "opus",
      status: index < 2 ? "completed" : "running",
      instructions: filler(2_000),
      ...(index < 2 ? { report: { body: filler(6_000) } } : {}),
      progressAt: index < 2 ? "2026-12-12T00:00:00.000Z" : at,
      progressDigest: index < 2 ? "done" : `d${step}`,
      tokenCount: index < 2 ? 20_000 : 1_000 + step * 100,
    })),
  };
}

const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

async function main() {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "orkestrator-2001-"));
  const storage = new StorageService(dataDir);
  await storage.init();
  const runtime = new BackendRuntime({ emit: () => undefined });
  const commands = createCommandRegistry({});
  const context = { emit: () => undefined, storage, runtime } as unknown as CommandContext;
  const invoke = async (command: string, args: Record<string, unknown>) =>
    (await commands.get(command)!(args, context)) as Record<string, unknown>;
  try {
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

    // Build pipeline.
    await storage.saveBuildPipeline("p1", "proj-1", "", 1, pipeline(0));
    const seed = await invoke("get_build_pipeline", {
      pipelineId: "p1",
      knownDetailFingerprint: "",
      knownControlFingerprint: "",
    });
    const record = seed.record as { revision: number };
    let before = { revision: record.revision, detail: seed.detailFingerprint as string };
    let after = { ...before, control: seed.controlFingerprint as string };
    const pipelineCounts = { saves: 0, controlChanges: 0, beforeBytes: 0, afterBytes: 0 };
    let lastControl = after.control;
    for (let step = 1; step <= SAVES_PER_MINUTE; step += 1) {
      await storage.saveBuildPipeline("p1", "proj-1", "", 1, pipeline(step));
      pipelineCounts.saves += 1;
      const oldRead = await invoke("get_build_pipeline", {
        pipelineId: "p1",
        knownRevision: before.revision,
        knownDetailFingerprint: before.detail,
      });
      pipelineCounts.beforeBytes += size(oldRead);
      before = {
        revision: (oldRead.record as { revision: number }).revision,
        detail: oldRead.detailFingerprint as string,
      };
      const newRead = await invoke("get_build_pipeline", {
        pipelineId: "p1",
        knownRevision: after.revision,
        knownDetailFingerprint: after.detail,
        knownControlFingerprint: after.control,
      });
      pipelineCounts.afterBytes += size(newRead);
      const control = newRead.controlFingerprint as string;
      if (control !== lastControl) pipelineCounts.controlChanges += 1;
      lastControl = control;
      after = {
        revision: (newRead.revision ?? (newRead.record as { revision: number }).revision) as number,
        detail: newRead.detailFingerprint as string,
        control,
      };
    }
    const wholeRecord = size(await invoke("get_build_pipeline", { pipelineId: "p1" }));

    // Multi Review.
    await storage.saveMultiReviewWorkflow("multi-1", "env-1", 1, workflow(0));
    const first = await invoke("get_multi_review_workflow", {
      workflowId: "multi-1",
      knownControlFingerprint: "",
    });
    let beforeRevision = first.revision as number;
    let afterHeld = { revision: first.revision as number, control: first.controlFingerprint };
    const reviewCounts = { saves: 0, controlChanges: 0, beforeBytes: 0, afterBytes: 0 };
    let lastReviewControl = afterHeld.control;
    for (let step = 1; step <= SAVES_PER_MINUTE; step += 1) {
      await storage.saveMultiReviewWorkflow("multi-1", "env-1", 1, workflow(step));
      reviewCounts.saves += 1;
      const oldRead = await invoke("get_multi_review_workflow", {
        workflowId: "multi-1",
        knownRevision: beforeRevision,
      });
      reviewCounts.beforeBytes += size(oldRead);
      beforeRevision = oldRead.revision as number;
      const newRead = await invoke("get_multi_review_workflow", {
        workflowId: "multi-1",
        knownRevision: afterHeld.revision,
        knownControlFingerprint: afterHeld.control,
      });
      reviewCounts.afterBytes += size(newRead);
      if (newRead.controlFingerprint !== lastReviewControl) reviewCounts.controlChanges += 1;
      lastReviewControl = newRead.controlFingerprint;
      afterHeld = { revision: newRead.revision as number, control: newRead.controlFingerprint };
    }

    const result = {
      pipeline: { ...pipelineCounts, wholeRecordBytes: wholeRecord },
      multiReview: reviewCounts,
    };
    if (process.argv.includes("--json")) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    for (const [name, counts] of Object.entries(result)) {
      const fall = 1 - counts.afterBytes / counts.beforeBytes;
      console.log(
        `${name}: ${counts.saves} saves/min, ${counts.controlChanges} changed control; ` +
          `read bytes/min before ${counts.beforeBytes}, after ${counts.afterBytes} ` +
          `(${(fall * 100).toFixed(1)} % less)`,
      );
    }
    console.log(`pipeline whole record (no fingerprints): ${wholeRecord} B`);
  } finally {
    runtime.shutdown();
    await runtime.terminals.history.settled();
    storage.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}

await main();
