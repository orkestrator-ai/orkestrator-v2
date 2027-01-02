import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/server";
import type { BuildPipeline, PipelineSession } from "@orkestrator/protocol/build-pipeline";
import { pipelineWorkerTabId } from "@orkestrator/protocol/pipeline-worker-mail";
import { KEY_INFORMATION_TOOL_NAMES } from "@orkestrator/protocol/build-pipeline-key-information";
import { BuildPipelineContext } from "./context.js";
import { AgentToolsServer } from "../agent-tools.js";
import {
  applyAgentKeyInformationUpdate,
  createBuildPipelineKeyInformationHost,
  keyInformationAuthor,
  pipelineRecordForEnvironment,
  pruneKeyInformationAfterRewind,
  recordReviewIssuesInKeyInformation,
  recordVerdictInKeyInformation,
  type BuildPipelineKeyInformationHost,
  type KeyInformationOffer,
  type KeyInformationView,
} from "./key-information.js";
import { registerKeyInformationTools } from "./key-information-tools.js";
import { keyInformationInstruction } from "./prompts.js";
import { callToolInProcess, listToolsInProcess } from "../mcp-in-process.js";
import type { PersistedBuildPipeline } from "../models.js";
import type { ToolInput } from "../tool-schema.js";
import { StorageService } from "../storage/service.js";

const SCOPE = { environmentId: "env-1", projectId: "project-1" };

function pipeline(overrides: Partial<BuildPipeline> = {}): BuildPipeline {
  return {
    id: "pipeline-1",
    taskId: "task-1",
    projectId: "project-1",
    environmentId: "env-1",
    environmentType: "local",
    agentType: "claude",
    phase: "building",
    sessions: [],
    currentSessionIndex: -1,
    iteration: 0,
    maxIterations: 3,
    createdAt: "2026-11-01T10:00:00.000Z",
    taskTitle: "Key information",
    taskSnapshot: {
      title: "Key information",
      description: "",
      acceptanceCriteria: "",
      comments: [],
      images: [],
    },
    backendRevision: 1,
    controller: "backend",
    ...overrides,
  };
}

function record(snapshot: BuildPipeline): PersistedBuildPipeline {
  return {
    version: 1,
    id: snapshot.id,
    projectId: snapshot.projectId,
    environmentId: snapshot.environmentId,
    snapshot: snapshot as unknown as Record<string, unknown>,
    updatedAt: snapshot.createdAt,
    revision: snapshot.backendRevision,
  } as PersistedBuildPipeline;
}

/** A host over in-memory records whose mutation applies to a copy and stores it. */
function memoryHost(
  pipelines: BuildPipeline[],
  options: { mutateDelayMs?: number; timeoutMs?: number } = {},
) {
  const store = new Map(pipelines.map((entry) => [entry.id, structuredClone(entry)]));
  const host = createBuildPipelineKeyInformationHost({
    listPipelines: async () => [...store.values()].map(record),
    mutate: async (pipelineId, mutation) => {
      if (options.mutateDelayMs) await Bun.sleep(options.mutateDelayMs);
      const candidate = structuredClone(store.get(pipelineId)!);
      await mutation(candidate);
      candidate.backendRevision += 1;
      store.set(pipelineId, candidate);
      return candidate;
    },
    ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
  });
  return { host, store };
}

describe("pipelineRecordForEnvironment", () => {
  test("prefers an active pipeline, then the newest, and never another project's", () => {
    const old = pipeline({ id: "old", phase: "complete", createdAt: "2026-10-01T00:00:00.000Z" });
    const newer = pipeline({ id: "newer", phase: "failed", createdAt: "2026-10-05T00:00:00.000Z" });
    const active = pipeline({
      id: "active",
      phase: "verifying",
      createdAt: "2026-10-02T00:00:00.000Z",
    });
    const foreign = pipeline({ id: "foreign", projectId: "project-2" });
    const elsewhere = pipeline({ id: "elsewhere", environmentId: "env-2" });

    expect(pipelineRecordForEnvironment([old, newer, active, foreign].map(record), SCOPE)?.id).toBe(
      "active",
    );
    expect(pipelineRecordForEnvironment([old, newer].map(record), SCOPE)?.id).toBe("newer");
    expect(pipelineRecordForEnvironment([foreign, elsewhere].map(record), SCOPE)).toBeNull();
  });
});

describe("keyInformationAuthor", () => {
  test("follows the running phase, the paused phase, then the current session", () => {
    expect(keyInformationAuthor(pipeline({ phase: "addressing-findings" }))).toBe(
      "address-findings",
    );
    expect(keyInformationAuthor(pipeline({ phase: "paused", pausedFromPhase: "verifying" }))).toBe(
      "verify",
    );
    expect(keyInformationAuthor(pipeline({ phase: "complete" }))).toBe("build");
  });
});

/** A stage session, current and unsuperseded unless the test changes that. */
function stageSession(phase: PipelineSession["phase"], key: string): PipelineSession {
  return {
    phase,
    iteration: 0,
    sessionKey: key,
    sdkSessionId: `sdk-${key}`,
    status: "running",
    startedAt: "2026-11-01T10:00:00.000Z",
    label: key,
  };
}

const PHASE_STAGE = {
  building: "build",
  reworking: "rework",
  "preparing-package": "build",
  reviewing: "review",
  "addressing-findings": "address-findings",
  verifying: "verify",
  "creating-pr": "pr",
  "resolving-conflicts": "resolve-conflicts",
} as const;

/** Moves the stored pipeline to `phase` with a new current session for it. */
function enterStage(
  store: Map<string, BuildPipeline>,
  phase: keyof typeof PHASE_STAGE,
  key: string,
): typeof SCOPE & { tabId: string } {
  const stored = store.get("pipeline-1")!;
  stored.phase = phase;
  stored.sessions.push(stageSession(PHASE_STAGE[phase], key));
  stored.currentSessionIndex = stored.sessions.length - 1;
  return { ...SCOPE, tabId: pipelineWorkerTabId(key) };
}

function buildingPipeline(): BuildPipeline {
  return pipeline({ sessions: [stageSession("build", "build-0")], currentSessionIndex: 0 });
}

const BUILD_WORKER = { ...SCOPE, tabId: pipelineWorkerTabId("build-0") };

describe("applyAgentKeyInformationUpdate", () => {
  test("keeps the summary only for an author that writes it, paused or finished too", () => {
    const cases: Array<[Partial<BuildPipeline>, string, boolean]> = [
      [{ phase: "paused", pausedFromPhase: "building" }, "build", true],
      [{ phase: "paused", pausedFromPhase: "addressing-findings" }, "address-findings", true],
      [{ phase: "paused", pausedFromPhase: "verifying" }, "verify", false],
      [
        { phase: "complete", sessions: [stageSession("pr", "pr-0")], currentSessionIndex: 0 },
        "pr",
        false,
      ],
      [
        { phase: "failed", sessions: [stageSession("rework", "rework-0")], currentSessionIndex: 0 },
        "rework",
        true,
      ],
      [{ phase: "complete" }, "build", true],
    ];
    for (const [overrides, author, kept] of cases) {
      const subject = pipeline(overrides);
      applyAgentKeyInformationUpdate(subject, { summary: "Outcome", workDone: ["Work"] });
      expect(subject.keyInformation?.summary).toBe(kept ? "Outcome" : undefined);
      expect(subject.keyInformation?.workDone).toEqual(["Work"]);
      // The update history never names `summary` (see KEY_INFORMATION_SECTIONS).
      expect(subject.keyInformation?.updates.at(-1)).toMatchObject({
        author,
        sections: ["workDone"],
      });
      if (!kept) {
        expect(() => applyAgentKeyInformationUpdate(subject, { summary: "Outcome" })).toThrow(
          "top-level `summary`",
        );
      }
    }
  });
});

describe("the key information host", () => {
  test("keeps the whole change through review and records Verify's summary separately", async () => {
    const { host, store } = memoryHost([buildingPipeline()]);
    const summary = "Soldier numbers in the battle view are now green.";
    await host.update(BUILD_WORKER, { summary });
    for (const phase of [
      "preparing-package",
      "reviewing",
      "creating-pr",
      "resolving-conflicts",
    ] as const) {
      const worker = enterStage(store, phase, `${phase}-0`);
      await expect(host.update(worker, { summary: "Reviewed the ticket." })).rejects.toThrow(
        "top-level `summary`",
      );
      expect((await host.read(SCOPE))?.keyInformation?.summary).toBe(summary);
    }
    const verifier = enterStage(store, "verifying", "verify-0");
    const verification = { summary: "All checks passed.", checks: [], passed: true };
    const after = await host.update(verifier, { summary: "Reran tests.", verification });
    expect(after.keyInformation?.summary).toBe(summary);
    expect(after.keyInformation?.verifications).toEqual([{ ...verification, round: 0 }]);
    expect(after.keyInformation?.updates.at(-1)?.sections).toEqual(["verification"]);
  });

  test("fixes can revise the outcome, and a check-only Build can report its finding", async () => {
    const { host, store } = memoryHost([buildingPipeline()]);
    const finding = "The battle view already shows soldier numbers in green.";
    expect((await host.update(BUILD_WORKER, { summary: finding })).keyInformation?.summary).toBe(
      finding,
    );
    for (const phase of ["addressing-findings", "reworking"] as const) {
      const worker = enterStage(store, phase, `${phase}-0`);
      const summary =
        phase === "reworking"
          ? "Numbers stay green after reload."
          : "Numbers are green in both views.";
      expect((await host.update(worker, { summary })).keyInformation?.summary).toBe(summary);
    }
  });

  test("only the running writer stage's own worker or dispatch writes the summary", async () => {
    const { host, store } = memoryHost([buildingPipeline()]);
    const summary = "Exports now include the time zone.";
    await host.update(BUILD_WORKER, { summary });
    for (const caller of [
      SCOPE,
      { ...SCOPE, tabId: "ordinary-tab" },
      { ...SCOPE, tabId: pipelineWorkerTabId("other-worker") },
      { ...SCOPE, workflowResultKey: "stale-request" },
    ]) {
      await expect(host.update(caller, { summary: "Replaced." })).rejects.toThrow(
        "own worker can write the top-level `summary`",
      );
      // A mixed update from the same caller keeps its other sections.
      const mixed = await host.update(caller, { summary: "Replaced.", context: "Context." });
      expect(mixed.keyInformation?.summary).toBe(summary);
      expect(mixed.keyInformation?.context).toBe("Context.");
      expect(mixed.keyInformation?.updates.at(-1)?.sections).toEqual(["context"]);
    }
    // The active dispatch, by its prompt request or its structured result key.
    const stored = store.get("pipeline-1")!;
    stored.activePromptContext = {
      kind: "prompt-dispatch",
      phase: "building",
      sessionId: "sdk-build-0",
      requestId: "current-request",
      prompt: "Build",
      useTaskImages: false,
    };
    const byDispatch = await host.update(
      { ...SCOPE, workflowResultKey: "current-request" },
      { summary: "Dispatch summary." },
    );
    expect(byDispatch.keyInformation?.summary).toBe("Dispatch summary.");
    const worker = enterStage(store, "addressing-findings", "address-0");
    store.get("pipeline-1")!.sessions.at(-1)!.structuredRequestId = "address-result";
    expect(
      (await host.update({ ...SCOPE, workflowResultKey: "address-result" }, { summary: "A." }))
        .keyInformation?.summary,
    ).toBe("A.");
    expect((await host.update(worker, { summary: "B." })).keyInformation?.summary).toBe("B.");
    // A superseded session's worker no longer counts.
    store.get("pipeline-1")!.sessions.at(-1)!.supersededBy = "rewind-1";
    await expect(host.update(worker, { summary: "C." })).rejects.toThrow("own worker");
  });

  test("an update queued behind a stage change cannot replace the summary", async () => {
    const { host, store } = memoryHost([buildingPipeline()], { mutateDelayMs: 40 });
    const summary = "Exports now include the time zone.";
    await host.update(BUILD_WORKER, { summary });
    const verifier = enterStage(store, "verifying", "verify-0");
    // Verify's update is admitted only after the pipeline has moved on to Rework.
    const stale = host.update(verifier, { summary: "Verified exports." });
    const mixed = host.update(verifier, {
      summary: "Verified exports.",
      verification: { summary: "Checks passed.", checks: [], passed: true },
    });
    await Bun.sleep(5);
    const reworker = enterStage(store, "reworking", "rework-1");
    await expect(stale).rejects.toThrow("own worker");
    const applied = await mixed;
    expect(applied.keyInformation?.summary).toBe(summary);
    expect(applied.keyInformation?.updates.at(-1)).toMatchObject({
      author: "rework",
      sections: ["verification"],
    });
    // The active Rework worker can still revise it.
    expect(
      (await host.update(reworker, { summary: "Exports include the zone and offset." }))
        .keyInformation?.summary,
    ).toBe("Exports include the zone and offset.");
  });

  test("a paused, failed or finished pipeline has no summary writer", async () => {
    for (const state of [
      { phase: "paused", pausedFromPhase: "building" },
      { phase: "paused", pausedFromPhase: "reworking" },
      { phase: "failed" },
      { phase: "complete" },
    ] as const) {
      const { host, store } = memoryHost([buildingPipeline()]);
      await host.update(BUILD_WORKER, { summary: "Build summary" });
      Object.assign(store.get("pipeline-1")!, state);
      await expect(host.update(BUILD_WORKER, { summary: "Late." })).rejects.toThrow("own worker");
      const mixed = await host.update(BUILD_WORKER, { summary: "Late.", notDone: ["Later"] });
      expect(mixed.keyInformation?.summary).toBe("Build summary");
      expect(mixed.keyInformation?.notDone).toEqual(["Later"]);
    }
  });

  test("offers each caller only what an update from it could write", async () => {
    const ordinary = { ...SCOPE, tabId: "ordinary-tab" };
    const stranger = { ...SCOPE, workflowResultKey: "another-workflow" };
    const { host, store } = memoryHost([buildingPipeline()]);
    expect(await host.offer(BUILD_WORKER)).toBe("build");
    expect(await host.offer(ordinary)).toBe("report");
    expect(await host.offer(stranger)).toBe(false);
    expect(await host.offer(SCOPE)).toBe("build");
    expect(await host.offer({ ...SCOPE, environmentId: "elsewhere" })).toBe(false);

    for (const [phase, offered] of [
      ["reworking", "summary"],
      ["addressing-findings", "summary"],
      ["verifying", "report"],
      ["reviewing", false],
    ] as const) {
      const worker = enterStage(store, phase, `${phase}-0`);
      store.get("pipeline-1")!.sessions.at(-1)!.structuredRequestId = `${phase}-result`;
      expect(await host.offer(worker)).toBe(offered);
      expect(await host.offer({ ...SCOPE, workflowResultKey: `${phase}-result` })).toBe(offered);
      expect(await host.offer(ordinary)).toBe("report");
      // The Build before it is no longer the running one.
      expect(await host.offer(BUILD_WORKER)).toBe("report");
      // A shared connection lists its tools once and then serves every stage.
      expect(await host.offer(SCOPE)).toBe("build");
    }
  });

  test("a paused worker, and one whose session is not recorded yet, keep their stage's fields", async () => {
    const { host, store } = memoryHost([buildingPipeline()]);
    Object.assign(store.get("pipeline-1")!, { phase: "paused", pausedFromPhase: "building" });
    expect(await host.offer(BUILD_WORKER)).toBe("build");

    const starting = { ...SCOPE, tabId: pipelineWorkerTabId("pipeline-1:rework:1:new") };
    const pending = memoryHost([pipeline({ phase: "reworking" })]).host;
    expect(await pending.offer(starting)).toBe("summary");
    const reviewing = memoryHost([pipeline({ phase: "reviewing" })]).host;
    expect(await reviewing.offer(starting)).toBe(false);
    // A Multi Review's worker in the same environment is no stage of this pipeline.
    const foreign = { ...SCOPE, tabId: pipelineWorkerTabId("review-1:reviewer:0") };
    expect(await memoryHost([pipeline()]).host.offer(foreign)).toBe("report");
  });

  test("reads the owning pipeline's view and records an update as its stage and round", async () => {
    const { host, store } = memoryHost([pipeline({ phase: "reworking", iteration: 1 })]);

    const before = await host.read(SCOPE);
    expect(before).toMatchObject({
      pipelineId: "pipeline-1",
      round: 2,
      maxRounds: 3,
      author: "rework",
      keyInformation: null,
    });

    const after = await host.update(SCOPE, {
      statement: "The panel is missing.",
      issues: [{ issue: "A", resolution: "Done", status: "resolved" }],
    });
    expect(after.keyInformation?.statement).toBe("The panel is missing.");
    expect(after.keyInformation?.issues).toEqual([
      { round: 1, issue: "A", resolution: "Done", status: "resolved" },
    ]);
    expect(after.keyInformation?.updates.at(-1)).toMatchObject({ author: "rework", round: 1 });
    expect(store.get("pipeline-1")!.keyInformation).toEqual(after.keyInformation!);
  });

  test("has nothing for an environment no pipeline owns", async () => {
    const { host } = memoryHost([]);
    expect(await host.read(SCOPE)).toBeNull();
    await expect(host.update(SCOPE, { context: "x" })).rejects.toThrow("No build pipeline");
  });

  test("an update that waits too long is refused and never applied later", async () => {
    const { host, store } = memoryHost([pipeline()], { mutateDelayMs: 60, timeoutMs: 10 });
    await expect(host.update(SCOPE, { context: "late" })).rejects.toThrow("busy");
    await Bun.sleep(80);
    expect(store.get("pipeline-1")!.keyInformation).toBeUndefined();
  });
  test("the real mutation lock refuses expired waiters but awaits an admitted save", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "key-information-lock-"));
    const storage = new StorageService(dataDir);
    await storage.init();
    const subject = pipeline({ environmentId: "" });
    await storage.saveBuildPipeline(subject.id, subject.projectId, "", 1, subject);
    const context = new BuildPipelineContext(storage, async () => undefined as never, {
      autoAdvance: false,
    });
    const host = createBuildPipelineKeyInformationHost({
      listPipelines: () => storage.listBuildPipelinesForEnvironment(subject.projectId, ""),
      mutate: (id, mutation) => context.mutate(id, mutation),
      timeoutMs: 5,
    });
    const scope = { ...SCOPE, environmentId: "" };
    let release!: () => void;
    let entered!: () => void;
    const acquired = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holding = context.mutate(subject.id, async () => {
      entered();
      await gate;
    });
    try {
      await acquired;
      await expect(host.update(scope, { context: "expired" })).rejects.toThrow("busy");
      release();
      await holding;
      // A subsequent mutation also waits for the abandoned waiter to settle.
      await context.mutate(subject.id, () => undefined);
      expect((await host.read(scope))?.keyInformation).toBeNull();
      const save = storage.saveBuildPipeline.bind(storage);
      const delayed = spyOn(storage, "saveBuildPipeline").mockImplementation(async (...args) => {
        await Bun.sleep(30);
        return save(...args);
      });
      try {
        expect((await host.update(scope, { context: "committed" })).keyInformation?.context).toBe(
          "committed",
        );
      } finally {
        delayed.mockRestore();
      }
    } finally {
      release();
      await holding;
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  test("once admitted, awaits persistence instead of reporting a false timeout", async () => {
    const subject = pipeline();
    const host = createBuildPipelineKeyInformationHost({
      listPipelines: async () => [record(subject)],
      mutate: async (_id, mutation) => {
        await mutation(subject);
        await Bun.sleep(40);
        return subject;
      },
      timeoutMs: 5,
    });
    expect((await host.update(SCOPE, { context: "saved" })).keyInformation?.context).toBe("saved");
  });

  test("observes a mutation rejection after the lock timeout", async () => {
    const subject = pipeline();
    const host = createBuildPipelineKeyInformationHost({
      listPipelines: async () => [record(subject)],
      mutate: async () => {
        await Bun.sleep(40);
        throw new Error("late lock failure");
      },
      timeoutMs: 5,
    });
    await expect(host.update(SCOPE, { context: "late" })).rejects.toThrow("busy");
    await Bun.sleep(60);
    expect(subject.keyInformation).toBeUndefined();
  });
});

describe("what the supervisor records", () => {
  test("a review's issues, the verdict, and pruning after a rewind", () => {
    const subject = pipeline({ iteration: 1 });
    recordReviewIssuesInKeyInformation(
      subject,
      { iteration: 0 },
      { issues: [{ title: "Round one issue", severity: "P1" }] as never },
    );
    recordReviewIssuesInKeyInformation(
      subject,
      { iteration: 1 },
      { issues: [{ title: "Round two issue", severity: "P2" }] as never },
    );
    recordVerdictInKeyInformation(
      subject,
      { iteration: 1 },
      {
        passed: false,
        rationale: "Criterion failed",
        criteria: [{ id: "ac-1", text: "Header shows the timer" }],
        results: [{ id: "ac-1", status: "failed", evidence: "Not in the diff" }],
      },
    );
    expect(subject.keyInformation?.issues.map((issue) => [issue.round, issue.issue])).toEqual([
      [0, "Round one issue"],
      [1, "Round two issue"],
    ]);
    expect(subject.keyInformation?.verifications).toEqual([
      {
        round: 1,
        passed: false,
        summary: "Criterion failed",
        checks: [
          {
            check: "Header shows the timer",
            passed: false,
            status: "failed",
            details: "Not in the diff",
          },
        ],
      },
    ]);

    // A restart back into round one drops what round two recorded and the
    // verification of the round it reruns.
    pruneKeyInformationAfterRewind(subject, 0, { kind: "session", phase: "verify" });
    expect(subject.keyInformation?.issues.map((issue) => issue.round)).toEqual([0]);
    expect(subject.keyInformation?.verifications).toEqual([]);
  });
  function briefedPipeline(): BuildPipeline {
    const subject = pipeline({ iteration: 0, phase: "building" });
    applyAgentKeyInformationUpdate(subject, {
      framing: "objective",
      summary: "Build summary",
      statement: "Build objective",
      context: "Build context",
      solution: "Build solution",
      workDone: ["Build work"],
      notDone: ["Build omission"],
      decisions: [{ decision: "Build choice", options: [], chosen: "A" }],
      tests: [{ name: "Build test", result: "passed" }],
    });
    recordReviewIssuesInKeyInformation(
      subject,
      { iteration: 0 },
      { issues: [{ title: "Round one issue", severity: "P2" } as never] },
    );
    subject.phase = "addressing-findings";
    applyAgentKeyInformationUpdate(subject, {
      issues: [{ issue: "Round one issue", resolution: "Fixed it", status: "resolved" }],
    });
    recordVerdictInKeyInformation(
      subject,
      { iteration: 0 },
      {
        passed: true,
        rationale: "All criteria met",
        criteria: [{ id: "ac-1", text: "Header shows the timer" }],
        results: [{ id: "ac-1", status: "passed", evidence: "In the diff" }],
      },
    );
    subject.phase = "complete";
    return subject;
  }

  function expectBuildNarrativeKept(subject: BuildPipeline) {
    expect(subject.keyInformation).toMatchObject({
      framing: "objective",
      summary: "Build summary",
      statement: "Build objective",
      context: "Build context",
      solution: "Build solution",
      workDone: ["Build work"],
      notDone: ["Build omission"],
      decisions: [{ decision: "Build choice", options: [], chosen: "A" }],
      tests: [{ name: "Build test", result: "passed" }],
    });
  }

  test("a restart of a PR stage keeps every earlier section and the update history", () => {
    const subject = briefedPipeline();
    const updates = subject.keyInformation!.updates.length;
    pruneKeyInformationAfterRewind(subject, 0, { kind: "session", phase: "resolve-conflicts" });
    expectBuildNarrativeKept(subject);
    expect(subject.keyInformation?.issues).toEqual([
      {
        round: 0,
        issue: "Round one issue",
        resolution: "Fixed it",
        status: "resolved",
      },
    ]);
    expect(subject.keyInformation?.verifications.map((entry) => entry.passed)).toEqual([true]);
    expect(subject.keyInformation?.updates).toHaveLength(updates);
  });

  test("a restart of Verify drops only the round's verification", () => {
    const subject = briefedPipeline();
    pruneKeyInformationAfterRewind(subject, 0, { kind: "session", phase: "verify" });
    expectBuildNarrativeKept(subject);
    expect(subject.keyInformation?.issues.map((issue) => issue.status)).toEqual(["resolved"]);
    expect(subject.keyInformation?.verifications).toEqual([]);
  });

  test("a restart of Address keeps the round's issues and resolutions for it to revise", () => {
    const subject = briefedPipeline();
    pruneKeyInformationAfterRewind(subject, 0, { kind: "session", phase: "address-findings" });
    expectBuildNarrativeKept(subject);
    expect(subject.keyInformation?.issues.map((issue) => issue.resolution)).toEqual(["Fixed it"]);
    expect(subject.keyInformation?.verifications).toEqual([]);
  });

  test("a restart at or before Review drops the round's issues but keeps the narrative", () => {
    for (const restart of [
      { kind: "session", phase: "review" },
      { kind: "review-package", implementationPhase: "build" },
      { kind: "validation", implementationPhase: "build" },
      { kind: "session", phase: "rework" },
    ] as const) {
      const subject = briefedPipeline();
      pruneKeyInformationAfterRewind(subject, 0, restart);
      expectBuildNarrativeKept(subject);
      expect(subject.keyInformation?.issues).toEqual([]);
      expect(subject.keyInformation?.verifications).toEqual([]);
      expect(subject.keyInformation?.updates.length).toBeGreaterThan(0);
    }
  });

  test("a restart that runs Build again clears the brief Build writes", () => {
    const subject = briefedPipeline();
    pruneKeyInformationAfterRewind(subject, 0, { kind: "session", phase: "build" });
    expect(subject.keyInformation).toMatchObject({
      framing: "problem",
      workDone: [],
      notDone: [],
      decisions: [],
      tests: [],
      issues: [],
      verifications: [],
      updates: [],
    });
    expect(subject.keyInformation?.summary).toBeUndefined();
    expect(subject.keyInformation?.statement).toBeUndefined();
    expect(subject.keyInformation?.context).toBeUndefined();
    expect(subject.keyInformation?.solution).toBeUndefined();
  });

  test.each(["review", "address-findings", "verify", "pr", "resolve-conflicts"] as const)(
    "a code rewind to %s clears sections without commit provenance",
    (phase) => {
      const subject = briefedPipeline();
      pruneKeyInformationAfterRewind(subject, 0, { kind: "session", phase }, true);
      expect(subject.keyInformation).toMatchObject({
        framing: "problem",
        workDone: [],
        notDone: [],
        decisions: [],
        tests: [],
        issues: [],
        verifications: [],
        updates: [],
      });
      expect(subject.keyInformation?.summary).toBeUndefined();
      expect(subject.keyInformation?.statement).toBeUndefined();
      expect(subject.keyInformation?.context).toBeUndefined();
      expect(subject.keyInformation?.solution).toBeUndefined();
    },
  );

  test("a restart that removes nothing leaves the updated time alone", () => {
    const subject = briefedPipeline();
    const updatedAt = subject.keyInformation!.updatedAt;
    pruneKeyInformationAfterRewind(subject, 0, { kind: "session", phase: "pr" });
    expect(subject.keyInformation?.updatedAt).toBe(updatedAt);
  });
});

describe("the key information tools", () => {
  function fixedHost(
    view: KeyInformationView | null,
    offer: KeyInformationOffer = "build",
  ): BuildPipelineKeyInformationHost & {
    patches: unknown[];
  } {
    const patches: unknown[] = [];
    return {
      patches,
      offer: async () => (view ? offer : false),
      read: async () => view,
      update: async (_scope, patch) => {
        patches.push(patch);
        return view!;
      },
    };
  }

  const view: KeyInformationView = {
    pipelineId: "pipeline-1",
    taskTitle: "Key information",
    phase: "building",
    round: 1,
    maxRounds: 3,
    author: "build",
    keyInformation: null,
  };

  test("are registered only for an environment a pipeline owns", async () => {
    const listed = async (host: BuildPipelineKeyInformationHost) =>
      (
        await listToolsInProcess(async () => {
          const server = new McpServer({ name: "test", version: "1.0.0" });
          await registerKeyInformationTools(server, host, SCOPE);
          return server;
        })
      ).map((tool) => [tool.name, tool.readOnly]);

    expect(await listed(fixedHost(view))).toEqual([
      ["get_key_information", true],
      ["update_key_information", false],
    ]);
    const unowned = new McpServer({ name: "test", version: "1.0.0" });
    expect(await registerKeyInformationTools(unowned, fixedHost(null), SCOPE)).toBe(false);
  });

  test("pass an update through and refuse an empty one", async () => {
    const host = fixedHost(view);
    const factory = async () => {
      const server = new McpServer({ name: "test", version: "1.0.0" });
      await registerKeyInformationTools(server, host, SCOPE);
      return server;
    };

    const read = await callToolInProcess(factory, "get_key_information", {});
    expect(read.isError).toBe(false);
    expect(read.structuredContent).toMatchObject({ pipelineId: "pipeline-1", round: 1 });

    const update = {
      summary: "Readers can now see how a ticket is going.",
      framing: "objective",
      decisions: [
        {
          decision: "Where",
          options: [{ option: "Header", pros: ["Visible"], cons: [] }],
          chosen: "Header",
        },
      ],
      verification: { summary: "ok", checks: [{ check: "a", passed: true }] },
    };
    const updated = await callToolInProcess(factory, "update_key_information", update);
    expect(updated.isError).toBe(false);
    // The older `passed` form is recorded with its status.
    expect(host.patches).toEqual([
      {
        ...update,
        verification: {
          summary: "ok",
          checks: [{ check: "a", passed: true, status: "passed" }],
        },
      },
    ]);

    const empty = await callToolInProcess(factory, "update_key_information", {});
    expect(empty.isError).toBe(true);
    const invalid = await callToolInProcess(factory, "update_key_information", {
      tests: [{ name: "a", result: "flaky" }],
    });
    expect(invalid.isError).toBe(true);
    expect(invalid.text).toContain("Expected arguments");
    expect(host.patches).toHaveLength(1);
  });

  test("send a summary with the caller's authenticated identity", async () => {
    const scopes: unknown[] = [];
    const host: BuildPipelineKeyInformationHost = {
      offer: async () => "build",
      read: async () => view,
      update: async (scope) => {
        scopes.push(scope);
        return view;
      },
    };
    const worker = { ...SCOPE, tabId: pipelineWorkerTabId("rework-1") };
    const resolve = async (capability: string | undefined) => {
      if (capability === "signed") return worker;
      throw new Error("Build outcome capability denied");
    };
    const factory = async () => {
      const server = new McpServer({ name: "test", version: "1.0.0" });
      await registerKeyInformationTools(server, host, SCOPE, resolve);
      return server;
    };
    const call = (input: Record<string, unknown>) =>
      callToolInProcess(factory, "update_key_information", input);

    expect((await call({ summary: "A.", capability: "signed" })).isError).toBe(false);
    // Unidentified: still sent, with the connection's own scope, for the host to refuse.
    expect((await call({ summary: "B." })).isError).toBe(false);
    // Sections other than the summary never need an identity.
    expect((await call({ context: "C.", capability: "forged" })).isError).toBe(false);
    expect(scopes).toEqual([worker, SCOPE, SCOPE]);
  });

  function toolFactory(host: ReturnType<typeof fixedHost>) {
    return async () => {
      const server = new McpServer({ name: "test", version: "1.0.0" });
      await registerKeyInformationTools(server, host, SCOPE);
      return server;
    };
  }

  test("record a check that was not run as not-checked, never as a failure", async () => {
    const host = fixedHost(view);
    const updated = await callToolInProcess(toolFactory(host), "update_key_information", {
      verification: {
        passed: true,
        summary: "One criterion needs a live provider",
        checks: [
          { check: "Unit tests", status: "passed" },
          { check: "Live sign-in", status: "not-checked", details: "Needs a provider account" },
          { check: "Lint", status: "failed", details: "Two findings" },
        ],
      },
    });
    expect(updated.isError).toBe(false);
    expect(host.patches).toEqual([
      {
        verification: {
          passed: true,
          summary: "One criterion needs a live provider",
          checks: [
            { check: "Unit tests", passed: true, status: "passed" },
            {
              check: "Live sign-in",
              passed: false,
              status: "not-checked",
              details: "Needs a provider account",
            },
            { check: "Lint", passed: false, status: "failed", details: "Two findings" },
          ],
        },
      },
    ]);
  });

  test("refuse an ill-formed check with the reason and the expected structure", async () => {
    const host = fixedHost(view);
    const call = (checks: unknown[]) =>
      callToolInProcess(toolFactory(host), "update_key_information", {
        verification: { summary: "s", checks },
      });

    const noReason = await call([{ check: "Live sign-in", status: "not-checked" }]);
    expect(noReason.isError).toBe(true);
    expect(noReason.text).toContain("needs `details` saying why it was not checked");
    expect(noReason.text).toContain('"not-checked"');
    expect(noReason.text).toContain("Expected arguments");

    const contradiction = await call([{ check: "a", status: "failed", passed: true }]);
    expect(contradiction.isError).toBe(true);
    expect(contradiction.text).toContain("contradicts");

    const neither = await call([{ check: "a" }]);
    expect(neither.isError).toBe(true);
    expect(neither.text).toContain("Give the check a `status`");
    expect(host.patches).toHaveLength(0);
  });

  const updateTool = async (offer: KeyInformationOffer) => {
    const server = new McpServer({ name: "test", version: "1.0.0" });
    const register = spyOn(server, "registerTool");
    await registerKeyInformationTools(server, fixedHost(view, offer), SCOPE);
    const config = register.mock.calls.find(
      ([name]) => name === "update_key_information",
    )![1] as unknown as {
      description: string;
      inputSchema: ToolInput<unknown, unknown>;
    };
    const schema = config.inputSchema["~standard"].jsonSchema.input({ target: "draft-2020-12" });
    return {
      fields: Object.keys(schema.properties as object),
      text: `${config.description} ${JSON.stringify(schema)}`,
    };
  };
  const OUTCOME_FIELDS = ["continueReview", "stopKind", "stopReason"];

  test("publish only the fields of the caller's offer", async () => {
    const build = await updateTool("build");
    expect(build.fields).toEqual(expect.arrayContaining([...OUTCOME_FIELDS, "summary"]));
    expect(build.text).toContain("`continueReview`");
    for (const offer of ["summary", "report"] as const) {
      const stage = await updateTool(offer);
      for (const field of OUTCOME_FIELDS) expect(stage.text).not.toContain(field);
      expect(stage.fields).toEqual(expect.arrayContaining(["tests", "issues", "verification"]));
      expect(stage.fields.includes("summary")).toBe(offer === "summary");
    }
  });

  test("a stage that sends a field it was not offered gets the host's reason", async () => {
    const calls: unknown[] = [];
    const host: BuildPipelineKeyInformationHost = {
      offer: async () => "report",
      read: async () => view,
      update: async (_scope, patch, outcome) => {
        calls.push([patch, outcome]);
        throw new Error("Only the running Build stage can report that.");
      },
    };
    const refused = await callToolInProcess(
      async () => {
        const server = new McpServer({ name: "test", version: "1.0.0" });
        await registerKeyInformationTools(server, host, SCOPE);
        return server;
      },
      "update_key_information",
      { continueReview: true },
    );
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("Only the running Build stage can report that.");
    expect(calls).toEqual([[{}, { continueReview: true }]]);
  });

  test("tests and checks each take `name` or `check`", async () => {
    const host = fixedHost(view);
    const update = {
      tests: [
        { check: "bun test a", result: "passed" },
        { name: "bun test b", result: "failed", details: "1 failed" },
        { name: "kept", check: "ignored", result: "passed" },
      ],
      verification: {
        summary: "s",
        checks: [
          { name: "Lint", status: "passed" },
          { check: "Types", status: "passed" },
        ],
      },
    };
    const expected = {
      tests: [
        { name: "bun test a", result: "passed" },
        { name: "bun test b", result: "failed", details: "1 failed" },
        { name: "kept", result: "passed" },
      ],
      verification: {
        summary: "s",
        checks: [
          { check: "Lint", status: "passed", passed: true },
          { check: "Types", status: "passed", passed: true },
        ],
      },
    };
    for (const input of [
      update,
      { tests: JSON.stringify(update.tests), verification: JSON.stringify(update.verification) },
    ])
      expect(
        (await callToolInProcess(toolFactory(host), "update_key_information", input)).isError,
      ).toBe(false);
    expect(host.patches).toEqual([expected, expected]);
    // A client that checks arguments against the published schema lets both through.
    const { text } = await updateTool("report");
    expect(text).toContain("Accepted in place of `name`.");
    expect(text).toContain("Accepted in place of `check`.");
  });

  test("a refused field is answered with a valid update of that field", async () => {
    const host = fixedHost(view);
    const broken: Record<string, unknown> = {
      framing: "bug",
      summary: 1,
      statement: ["x"],
      context: 1,
      solution: null,
      continueReview: "yes",
      stopKind: "later",
      stopReason: 1,
      workDone: "Did the work",
      notDone: "Nothing",
      decisions: [{ decision: "x" }],
      tests: [{ result: "passed" }],
      issues: [{ issue: "x", resolution: "y", status: "done" }],
      verification: { summary: "s", checks: [{ status: "passed" }] },
    };
    for (const [section, value] of Object.entries(broken)) {
      const refused = await callToolInProcess(toolFactory(host), "update_key_information", {
        [section]: value,
      });
      expect(refused.isError).toBe(true);
      expect(refused.text).toContain(section);
      const example = refused.text.split(`Example ${section} update\n`)[1]!.split("\n")[0]!;
      expect(Object.keys(JSON.parse(example) as object)).toContain(section);
      // Only the field at fault: another section's example would replace it.
      expect(refused.text.match(/^Example .* update$/gm)).toEqual([`Example ${section} update`]);
      expect(
        (
          await callToolInProcess(
            toolFactory(host),
            "update_key_information",
            JSON.parse(example) as Record<string, unknown>,
          )
        ).isError,
      ).toBe(false);
    }
    expect(host.patches).toHaveLength(Object.keys(broken).length);
  });

  test("a refusal suggests no field the caller was not offered", async () => {
    const host = fixedHost(view, "report");
    for (const input of [{ continueReview: "yes" }, { summary: 1 }]) {
      const refused = await callToolInProcess(toolFactory(host), "update_key_information", input);
      expect(refused.isError).toBe(true);
      expect(refused.text).toContain("Expected arguments");
      expect(refused.text).not.toMatch(/^Example .* update$/m);
    }
    // A call that names no field still gets a whole example.
    const empty = await callToolInProcess(toolFactory(host), "update_key_information", {});
    expect(empty.text).toContain("Example verification update");
  });

  test("accept sections sent as JSON text, and point at where broken JSON text fails", async () => {
    const host = fixedHost(view);
    const verification = {
      summary: "ok",
      checks: [{ check: "a", status: "not-checked", details: "No host" }],
    };
    const asText = await callToolInProcess(toolFactory(host), "update_key_information", {
      verification: JSON.stringify(verification),
      workDone: JSON.stringify(["Did the work"]),
    });
    expect(asText.isError).toBe(false);
    expect(host.patches).toEqual([
      {
        workDone: ["Did the work"],
        verification: {
          summary: "ok",
          checks: [{ check: "a", passed: false, status: "not-checked", details: "No host" }],
        },
      },
    ]);

    const broken = await callToolInProcess(toolFactory(host), "update_key_information", {
      verification: '{"summary": "ok", "checks": [{"check": "a", "status": "passed"}}',
    });
    expect(broken.isError).toBe(true);
    expect(broken.text).toContain("verification: was sent as a string of JSON text");
    expect(broken.text).toMatch(/line 1, column \d+/);
    expect(broken.text).toContain("Expected arguments");

    // A plain sentence is not JSON text: it is refused as the wrong type.
    const prose = await callToolInProcess(toolFactory(host), "update_key_information", {
      workDone: "Did the work",
    });
    expect(prose.isError).toBe(true);
    expect(prose.text).not.toContain("JSON text");
    expect(host.patches).toHaveLength(1);
  });

  test("a verification refusal includes an example that can be submitted as JSON", async () => {
    const host = fixedHost(view);
    const factory = toolFactory(host);
    const refused = await callToolInProcess(factory, "update_key_information", {
      verification: { summary: "s", checks: [{ check: "Live sign-in", status: "not-checked" }] },
    });
    expect(refused.isError).toBe(true);
    expect(host.patches).toHaveLength(0);

    const example = refused.text.split("Example verification update\n")[1] ?? "";
    const repaired = await callToolInProcess(
      factory,
      "update_key_information",
      JSON.parse(example),
    );
    expect(repaired.isError).toBe(false);
    expect(host.patches).toEqual([
      {
        verification: {
          summary: "Live sign-in could not run",
          checks: [
            {
              check: "Live sign-in",
              passed: false,
              status: "not-checked",
              details: "No test account was available",
            },
          ],
        },
      },
    ]);
  });

  const checksText = JSON.stringify([{ check: "Lint", status: "passed" }]);
  const verification = { summary: "Checks ran", checks: checksText };
  test.each([
    ["inside an object", verification],
    ["inside a JSON-text section", JSON.stringify(verification)],
    ["inside a double-encoded JSON-text section", JSON.stringify(JSON.stringify(verification))],
  ])("accepts verification.checks sent as JSON text %s", async (_case, verificationInput) => {
    const host = fixedHost(view);
    const result = await callToolInProcess(toolFactory(host), "update_key_information", {
      verification: verificationInput,
    });
    expect(result.isError).toBe(false);
    expect(host.patches).toEqual([
      {
        verification: {
          summary: "Checks ran",
          checks: [{ check: "Lint", status: "passed", passed: true }],
        },
      },
    ]);
  });

  test.each([
    ["source text", (value: string) => value, "it is not valid JSON:"],
    ["double-encoded text", JSON.stringify, "after decoding the outer JSON string:"],
  ] as const)(
    "points to the exact character in malformed verification %s",
    async (_case, encode, locationPrefix) => {
      const host = fixedHost(view);
      const result = await callToolInProcess(toolFactory(host), "update_key_information", {
        verification: encode('\n\n  {"summary": }'),
      });
      expect(result.isError).toBe(true);
      expect(result.text).toContain(`${locationPrefix} at character 16 (line 3, column 15)`);
      expect(result.text).toContain("⟪HERE⟫}");
      expect(host.patches).toHaveLength(0);
    },
  );

  test.each([
    ["workDone", { workDone: '["ran tests"] extra' }],
    ["verification.checks", { verification: { summary: "s", checks: '["ran tests"] extra' } }],
  ])("gives array repair guidance for trailing text in %s", async (path, args) => {
    const host = fixedHost(view);
    const result = await callToolInProcess(toolFactory(host), "update_key_information", args);
    expect(result.isError).toBe(true);
    expect(result.text).toContain(`${path}: was sent as a string of JSON text`);
    expect(result.text).toContain(
      "at character 14 (line 1, column 15) more text follows a complete JSON value",
    );
    expect(result.text).toContain("Pass exactly one JSON array.");
    expect(result.text).toContain("⟪HERE⟫extra");
    expect(result.text).not.toContain("Pass exactly one JSON object.");
    expect(host.patches).toHaveLength(0);
  });
});

describe("AgentToolsServer with a key information host", () => {
  let dataDir: string;
  let server: AgentToolsServer;

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), "orkestrator-key-information-tools-"));
    server = new AgentToolsServer(new StorageService(dataDir), "127.0.0.1");
    await server.start();
  });

  afterEach(async () => {
    await server.stop();
    await rm(dataDir, { recursive: true, force: true });
  });

  async function listTools(): Promise<
    Array<{ name: string; description?: string; inputSchema?: unknown }>
  > {
    const { url, token } = server.connection("env-1", "project-1", "host");
    const response = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    const text = await response.text();
    const line = text.startsWith("{")
      ? text
      : text
          .split("\n")
          .find((entry) => entry.startsWith("data: "))
          ?.slice("data: ".length);
    return (JSON.parse(line ?? "{}") as { result?: { tools?: [] } }).result?.tools ?? [];
  }

  test("lists the tools, with portable schemas, only to an environment a pipeline owns", async () => {
    const names = async () => (await listTools()).map((tool) => tool.name);
    expect(await names()).not.toContain("update_key_information");

    let owned = false;
    server.setKeyInformationToolHost({
      offer: async (scope) => (owned && scope.environmentId === "env-1" ? "build" : false),
      read: async (scope) =>
        owned && scope.environmentId === "env-1"
          ? {
              pipelineId: "pipeline-1",
              taskTitle: "t",
              phase: "building",
              round: 1,
              maxRounds: 3,
              author: "build",
              keyInformation: null,
            }
          : null,
      update: async () => {
        throw new Error("unused");
      },
    });
    expect(await names()).not.toContain("update_key_information");

    owned = true;
    const tools = await listTools();
    for (const name of KEY_INFORMATION_TOOL_NAMES) {
      expect(tools.map((tool) => tool.name)).toContain(name);
    }
    const schema = JSON.stringify(
      tools.find((tool) => tool.name === "update_key_information")?.inputSchema,
    );
    expect(schema).not.toContain("$ref");
    expect(schema).not.toContain("$defs");
    expect(schema).toContain("what the software now does");
    expect(schema).toContain("report the finding");
    expect(schema).toContain("verification.summary");
    expect(schema).toContain("relevant alternatives with engineering pros and cons");
    expect(schema).toContain("Do not perform reasoning extraction");
    expect(schema).toContain("never private internal reasoning or chain of thought");
    expect(schema).not.toContain("every option considered");
    expect(tools.find((tool) => tool.name === "update_key_information")?.description).toContain(
      "Do not perform reasoning extraction",
    );
  });
});

describe("keyInformationInstruction", () => {
  test("separates the ticket outcome from stage activity and verification", () => {
    for (const phase of ["build", "rework", "address-findings"] as const) {
      const instruction = keyInformationInstruction(phase);
      expect(instruction).toContain("what the software now does");
      expect(instruction).toContain("report the finding");
      expect(instruction).toContain("practical impact for the people who use it");
      expect(instruction).toContain("why the change was made when useful");
      expect(instruction).toContain("You can follow progress immediately");
      expect(instruction).toContain("Keep task instructions, build steps");
      expect(instruction).toContain("test results");
    }
    for (const phase of ["rework", "address-findings"] as const) {
      expect(keyInformationInstruction(phase)).toContain("Omit `summary` unless");
    }
    expect(keyInformationInstruction("verify")).toContain("`verification.summary`");
    expect(keyInformationInstruction("verify")).toContain("Omit the top-level `summary`");
  });

  test("requests evidence-based decision summaries and excludes private reasoning in every brief stage", () => {
    for (const phase of ["build", "rework", "address-findings", "verify"] as const) {
      const instruction = keyInformationInstruction(phase);
      expect(instruction).toContain("material technical decisions");
      expect(instruction).toContain("Do not perform reasoning extraction");
      expect(instruction).toContain(
        "do not disclose, reconstruct or request private internal reasoning",
      );
      expect(instruction).toContain("hidden deliberations or chain of thought");
      expect(instruction).toContain("Do not invent alternatives");
      expect(instruction).toContain("omit unsupported details");
      expect(instruction).not.toContain("every option you considered");
    }
    expect(keyInformationInstruction("build")).toContain(
      "relevant alternatives with their engineering pros and cons",
    );
    expect(keyInformationInstruction("build")).toContain(
      "brief justification tied to requirements",
    );
  });

  test("asks Build, Fix, Address and Verify to keep the brief, and no other stage", () => {
    expect(keyInformationInstruction("build")).toContain("`framing`");
    expect(keyInformationInstruction("build")).toContain("`summary` (the change as a whole");
    expect(keyInformationInstruction("build")).toContain(
      "short paragraphs separated by a blank line",
    );
    expect(keyInformationInstruction("build")).toContain("never one long block");
    expect(keyInformationInstruction("build")).toContain("plain language");
    expect(keyInformationInstruction("rework")).toContain("`summary`");
    expect(keyInformationInstruction("address-findings")).toContain("`summary`");
    expect(keyInformationInstruction("build")).toContain("pros and cons");
    expect(keyInformationInstruction("rework")).toContain("update_key_information");
    expect(keyInformationInstruction("address-findings")).toContain("`issues`");
    expect(keyInformationInstruction("verify")).toContain("`verification`");
    for (const phase of ["review", "pr", "resolve-conflicts"] as const) {
      expect(keyInformationInstruction(phase)).toBe("");
    }
  });
});
