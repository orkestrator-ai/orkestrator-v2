/**
 * Pipe branches in the sidebar: the environment's `build-pipeline` activity
 * source follows its pipelines, on a real store.
 */
import { afterEach, describe, expect, mock, setSystemTime, spyOn, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { BuildPhase, BuildPipeline } from "@orkestrator/protocol/build-pipeline";
import { BuildPipelineActivity } from "./activity.js";
import { StorageService } from "../storage/service.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function store(environmentCount = 2) {
  const root = await fs.mkdtemp(path.join(tmpdir(), "orkestrator-pipeline-activity-"));
  const storage = new StorageService(root);
  await storage.init();
  for (let index = 1; index <= environmentCount; index++) {
    const id = `e${index}`;
    await storage.addEnvironment({
      id,
      projectId: "proj-1",
      name: id,
      branch: "main",
      containerId: null,
      status: "running",
      prUrl: null,
      prState: null,
      hasMergeConflicts: null,
      createdAt: new Date(0).toISOString(),
      networkAccessMode: "restricted",
      order: 0,
      environmentType: "local",
    });
  }
  cleanups.push(async () => {
    storage.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  return storage;
}

function pipeline(
  id: string,
  environmentId: string,
  phase: BuildPhase,
  overrides: Partial<BuildPipeline> = {},
): BuildPipeline {
  return {
    id,
    taskId: `task-${id}`,
    projectId: "proj-1",
    environmentId,
    environmentType: "local",
    agentType: "claude",
    phase,
    sessions: [],
    currentSessionIndex: -1,
    iteration: 0,
    maxIterations: 3,
    createdAt: "2026-10-31T00:00:00.000Z",
    taskTitle: "Task",
    taskSnapshot: {
      title: "Task",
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

async function save(storage: StorageService, snapshot: BuildPipeline) {
  await storage.saveBuildPipeline(
    snapshot.id,
    snapshot.projectId,
    snapshot.environmentId,
    2,
    snapshot,
  );
}

/** Timers that never fire: the tests observe explicitly. */
const NO_TIMERS = { setTimeout: () => 0, clearTimeout: () => undefined };

class ManualTimers {
  now = 0;
  private nextId = 0;
  readonly pending = new Map<number, { callback: () => void; due: number }>();

  setTimeout = (callback: () => void, ms: number): number => {
    const id = ++this.nextId;
    this.pending.set(id, { callback, due: this.now + ms });
    return id;
  };

  clearTimeout = (handle: unknown): void => {
    this.pending.delete(handle as number);
  };

  async advance(ms: number, observer: BuildPipelineActivity): Promise<void> {
    this.now += ms;
    for (const [id, timer] of Array.from(this.pending)) {
      if (timer.due > this.now) continue;
      this.pending.delete(id);
      timer.callback();
    }
    await observer.settled();
  }
}

function watched(storage: StorageService, clock?: () => Date) {
  const timers = new ManualTimers();
  const observer = new BuildPipelineActivity(storage, { timers, clock });
  cleanups.unshift(async () => {
    observer.stop();
    await observer.settled();
  });
  return { observer, timers };
}

async function activity(storage: StorageService, environmentId: string) {
  const environment = (await storage.getEnvironment(environmentId))!;
  return {
    source: environment.agentActivitySources?.["build-pipeline"]?.state,
    aggregate: environment.agentActivityState ?? "idle",
  };
}

describe("build pipeline activity", () => {
  test("one change in 100 pipelines scopes the reads to the affected environment", async () => {
    const storage = await store(100);
    for (let index = 1; index <= 100; index++) {
      await save(storage, pipeline(`p${index}`, `e${index}`, "complete"));
    }
    const { observer, timers } = watched(storage);
    await observer.start();

    const getPipeline = spyOn(storage, "getBuildPipeline");
    const getEnvironment = spyOn(storage, "getEnvironment");
    const loadEnvironments = spyOn(storage, "loadEnvironments");
    const listPipelines = spyOn(storage, "listAllBuildPipelines");
    const listSiblings = spyOn(storage, "listBuildPipelinesForEnvironment");
    try {
      await save(storage, pipeline("p42", "e42", "building"));
      await timers.advance(500, observer);
      expect(getPipeline.mock.calls).toEqual([["p42"]]);
      expect(listPipelines).not.toHaveBeenCalled();
      expect(listSiblings).not.toHaveBeenCalled();
      expect(getEnvironment.mock.calls).toEqual([["e42"]]);
      expect(loadEnvironments).not.toHaveBeenCalled();
      expect((await activity(storage, "e42")).aggregate).toBe("working");

      getPipeline.mockClear();
      getEnvironment.mockClear();
      await save(storage, pipeline("p42", "e42", "complete"));
      await timers.advance(500, observer);
      expect(getPipeline.mock.calls).toEqual([["p42"]]);
      expect(listPipelines).not.toHaveBeenCalled();
      expect(listSiblings.mock.calls).toEqual([["proj-1", "e42"]]);
      expect(await listSiblings.mock.results[0]!.value).toHaveLength(1);
      expect(getEnvironment.mock.calls).toEqual([["e42"]]);
      expect(loadEnvironments).not.toHaveBeenCalled();
      expect((await activity(storage, "e42")).aggregate).toBe("idle");

      getEnvironment.mockClear();
      await timers.advance(29_000, observer);
      expect(listPipelines).toHaveBeenCalledTimes(1);
      expect(await listPipelines.mock.results[0]!.value).toHaveLength(100);
      expect(getEnvironment).toHaveBeenCalledTimes(100);
      expect(loadEnvironments).toHaveBeenCalledTimes(1);
    } finally {
      getPipeline.mockRestore();
      getEnvironment.mockRestore();
      loadEnvironments.mockRestore();
      listPipelines.mockRestore();
      listSiblings.mockRestore();
    }
  });

  test("a pipeline with agents in flight paints its environment working until it finishes", async () => {
    const storage = await store();
    const observer = new BuildPipelineActivity(storage, { timers: NO_TIMERS });
    await observer.start();

    await save(storage, pipeline("p1", "e1", "reworking"));
    await observer.observe("p1");
    expect(await activity(storage, "e1")).toEqual({ source: "working", aggregate: "working" });
    expect(await activity(storage, "e2")).toEqual({ source: undefined, aggregate: "idle" });

    await save(storage, pipeline("p1", "e1", "complete"));
    await observer.observe("p1");
    expect(await activity(storage, "e1")).toEqual({ source: "idle", aggregate: "idle" });
    observer.stop();
  });

  test("setup phases and stall warnings alone are not working", async () => {
    const storage = await store();
    const observer = new BuildPipelineActivity(storage, { timers: NO_TIMERS });
    await observer.start();

    await save(storage, pipeline("p1", "e1", "waiting-for-setup"));
    await observer.observe("p1");
    expect((await activity(storage, "e1")).aggregate).toBe("idle");

    await save(
      storage,
      pipeline("p1", "e1", "building", {
        stallWarning: { sessionId: "s1", detectedAt: "2026-10-31T00:00:00.000Z" },
      }),
    );
    await observer.observe("p1");
    expect((await activity(storage, "e1")).aggregate).toBe("idle");
    observer.stop();
  });

  test("a deleted pipeline releases the environment it ran in", async () => {
    const storage = await store();
    const observer = new BuildPipelineActivity(storage, { timers: NO_TIMERS });
    await observer.start();

    await save(storage, pipeline("p1", "e1", "reviewing"));
    await observer.observe("p1");
    expect((await activity(storage, "e1")).source).toBe("working");

    await storage.deleteBuildPipeline("p1");
    await observer.observe("p1");
    expect((await activity(storage, "e1")).source).toBe("idle");
    observer.stop();
  });

  test("start restores working pipelines and clears a source a crash left working", async () => {
    const storage = await store();
    await save(storage, pipeline("p1", "e1", "building"));
    await storage.setEnvironmentAgentActivity(
      "e2",
      "working",
      new Date().toISOString(),
      "build-pipeline",
    );

    const observer = new BuildPipelineActivity(storage, { timers: NO_TIMERS });
    await observer.start();
    expect((await activity(storage, "e1")).aggregate).toBe("working");
    expect((await activity(storage, "e2")).aggregate).toBe("idle");
    observer.stop();
  });

  test("pipeline saves are observed through resource changes", async () => {
    const storage = await store();
    const { observer, timers } = watched(storage);
    await observer.start();

    await save(storage, pipeline("p1", "e1", "verifying"));
    await timers.advance(500, observer);
    expect((await activity(storage, "e1")).aggregate).toBe("working");
    observer.stop();
  });

  for (const transition of ["delete", "complete"] as const) {
    for (const failure of [
      "getBuildPipeline",
      "getEnvironment",
      "listBuildPipelinesForEnvironment",
      "setEnvironmentAgentActivity",
    ] as const) {
      test(`${transition} retries a failed ${failure} automatically`, async () => {
        const storage = await store();
        await save(storage, pipeline("p1", "e1", "building"));
        const { observer, timers } = watched(storage);
        await observer.start();
        const warning = spyOn(console, "warn").mockImplementation(() => undefined);
        const failing = spyOn(storage, failure).mockRejectedValueOnce(
          new Error("disk unavailable"),
        );
        try {
          const attention = captureAttention(storage);
          if (transition === "delete") await storage.deleteBuildPipeline("p1");
          else await save(storage, pipeline("p1", "e1", "complete"));
          await timers.advance(500, observer);
          expect((await activity(storage, "e1")).source).toBe("working");
          expect(attention).not.toHaveBeenCalled();
          expect(warning).toHaveBeenCalledWith(
            expect.stringMatching(/sidebar\.update-failed pipelineId=p1 .*disk unavailable/),
          );
          failing.mockRestore();

          // A successful event for an unrelated environment cannot retry e1
          // early or cancel recovery (even if the failed read dirtied nothing).
          await save(storage, pipeline("p2", "e2", "reviewing"));
          await timers.advance(500, observer);
          expect((await activity(storage, "e2")).source).toBe("working");
          await timers.advance(499, observer);
          expect((await activity(storage, "e1")).source).toBe("working");
          await timers.advance(1, observer);
          expect((await activity(storage, "e1")).source).toBe("idle");
          await observer.reconcile();
          expect(await bell(storage, "e1")).toBe(
            transition === "complete" ? "agent_finished" : null,
          );
          expect(attention).toHaveBeenCalledTimes(transition === "complete" ? 1 : 0);
        } finally {
          failing.mockRestore();
          warning.mockRestore();
        }
      });
    }
  }

  test("retries back off to a bounded delay and stop cancels recovery", async () => {
    const storage = await store();
    const { observer, timers } = watched(storage);
    await observer.start();
    const failing = spyOn(storage, "listAllBuildPipelines").mockRejectedValue(new Error("offline"));
    const warning = spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await expect(observer.reconcile()).rejects.toThrow("offline");
      for (const delay of [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]) {
        expect([...timers.pending.values()].some((timer) => timer.due === timers.now + delay)).toBe(
          true,
        );
        await timers.advance(delay, observer);
      }
      observer.stop();
      expect(timers.pending.size).toBe(0);
      const calls = failing.mock.calls.length;
      await timers.advance(60_000, observer);
      expect(failing).toHaveBeenCalledTimes(calls);
    } finally {
      failing.mockRestore();
      warning.mockRestore();
    }
  });

  test("failed startup reconciliation recovers without restarting the observer", async () => {
    const storage = await store();
    await save(storage, pipeline("p1", "e1", "building"));
    const { observer, timers } = watched(storage);
    const failing = spyOn(storage, "loadEnvironments").mockRejectedValueOnce(new Error("offline"));
    try {
      await expect(observer.start()).rejects.toThrow("offline");
      await timers.advance(1_000, observer);
      expect((await activity(storage, "e1")).source).toBe("working");
    } finally {
      failing.mockRestore();
    }
  });

  test("a completion cannot go idle ahead of a queued sibling activation", async () => {
    const storage = await store();
    await save(storage, pipeline("p1", "e1", "building"));
    const { observer, timers } = watched(storage);
    await observer.start();
    const attention = captureAttention(storage);

    await save(storage, pipeline("p1", "e1", "reviewing"));
    await save(storage, pipeline("p2", "e1", "building"));
    await save(storage, pipeline("p1", "e1", "complete"));
    await timers.advance(500, observer);
    expect((await activity(storage, "e1")).source).toBe("working");
    expect(await bell(storage, "e1")).toBeNull();
    expect(attention).not.toHaveBeenCalled();

    await save(storage, pipeline("p2", "e1", "complete"));
    await timers.advance(500, observer);
    expect((await activity(storage, "e1")).source).toBe("idle");
    expect(await bell(storage, "e1")).toBe("agent_finished");
    expect(attention).toHaveBeenCalledTimes(1);
  });

  test("an event before startup retry accounts for siblings already in storage", async () => {
    const storage = await store();
    await save(storage, pipeline("p1", "e1", "building"));
    await save(storage, pipeline("p2", "e1", "building"));
    await storage.setEnvironmentAgentActivity(
      "e1",
      "working",
      new Date().toISOString(),
      "build-pipeline",
    );
    const { observer, timers } = watched(storage);
    const attention = captureAttention(storage);
    const failing = spyOn(storage, "listAllBuildPipelines").mockRejectedValueOnce(
      new Error("offline"),
    );
    try {
      await expect(observer.start()).rejects.toThrow("offline");
      await save(storage, pipeline("p1", "e1", "complete"));
      await timers.advance(500, observer);
      expect(failing).toHaveBeenCalledTimes(2);
      expect((await activity(storage, "e1")).source).toBe("working");
      expect(await bell(storage, "e1")).toBeNull();
      expect(attention).not.toHaveBeenCalled();

      await save(storage, pipeline("p2", "e1", "complete"));
      await timers.advance(500, observer);
      expect((await activity(storage, "e1")).source).toBe("idle");
      expect(await bell(storage, "e1")).toBe("agent_finished");
      expect(attention).toHaveBeenCalledTimes(1);
    } finally {
      failing.mockRestore();
    }
  });

  test("a completion accounts for a sibling restarted by another storage instance", async () => {
    const storage = await store();
    const writer = new StorageService(storage.getDataDir());
    await writer.init();
    cleanups.unshift(async () => writer.close());
    await save(storage, pipeline("p1", "e1", "building"));
    await save(storage, pipeline("p2", "e1", "failed"));
    const { observer, timers } = watched(storage);
    await observer.start();
    const attention = captureAttention(storage);

    await save(writer, pipeline("p2", "e1", "building"));
    await save(storage, pipeline("p1", "e1", "complete"));
    await timers.advance(500, observer);
    expect((await activity(storage, "e1")).source).toBe("working");
    expect(await bell(storage, "e1")).toBeNull();
    expect(attention).not.toHaveBeenCalled();

    await save(storage, pipeline("p2", "e1", "complete"));
    await timers.advance(500, observer);
    expect((await activity(storage, "e1")).source).toBe("idle");
    expect(await bell(storage, "e1")).toBe("agent_finished");
    expect(attention).toHaveBeenCalledTimes(1);
  });

  test("shared-directory observers see sibling completions on an event and repair stale activity on the sweep", async () => {
    const first = await store();
    const second = new StorageService(first.getDataDir());
    await second.init();
    cleanups.unshift(async () => second.close());
    await save(first, pipeline("p1", "e1", "building"));
    await save(second, pipeline("p2", "e1", "reviewing"));
    const one = watched(first);
    const two = watched(second);
    await one.observer.start();
    await two.observer.start();
    await save(first, pipeline("p1", "e1", "complete"));
    await one.timers.advance(500, one.observer);
    expect((await activity(second, "e1")).source).toBe("working");
    await save(second, pipeline("p2", "e1", "complete"));
    await two.timers.advance(500, two.observer);
    expect((await activity(first, "e1")).source).toBe("idle");

    // A stale activity write (for example an in-flight write from a third
    // backend) is repaired even without another pipeline event.
    await first.setEnvironmentAgentActivity(
      "e1",
      "working",
      new Date().toISOString(),
      "build-pipeline",
    );
    await one.timers.advance(30_000, one.observer);
    expect((await activity(second, "e1")).source).toBe("idle");
    await two.timers.advance(30_000, two.observer);
    expect((await activity(first, "e1")).source).toBe("idle");
  });

  test("periodic reconciliation notices pipeline changes made only by another storage instance", async () => {
    const storage = await store();
    const writer = new StorageService(storage.getDataDir());
    await writer.init();
    cleanups.unshift(async () => writer.close());
    const { observer, timers } = watched(storage);
    await observer.start();
    await save(writer, pipeline("p1", "e1", "building"));
    await timers.advance(30_000, observer);
    expect((await activity(storage, "e1")).source).toBe("working");
    await writer.deleteBuildPipeline("p1");
    await timers.advance(30_000, observer);
    expect((await activity(storage, "e1")).source).toBe("idle");
  });

  for (const transition of ["complete", "delete"] as const) {
    test(`${transition} keeps the environment working while another pipeline runs`, async () => {
      const storage = await store();
      await save(storage, pipeline("p1", "e1", "building"));
      await save(storage, pipeline("p2", "e1", "reworking"));
      const { observer, timers } = watched(storage);
      await observer.start();
      if (transition === "delete") await storage.deleteBuildPipeline("p1");
      else await save(storage, pipeline("p1", "e1", "complete"));
      await timers.advance(500, observer);
      expect((await activity(storage, "e1")).source).toBe("working");
      await storage.deleteBuildPipeline("p2");
      await timers.advance(500, observer);
      expect((await activity(storage, "e1")).source).toBe("idle");
    });
  }

  test("moving a working pipeline releases its old environment", async () => {
    const storage = await store(3);
    await save(storage, pipeline("p1", "e1", "building"));
    await save(storage, pipeline("p3", "e3", "building"));
    const { observer, timers } = watched(storage);
    await observer.start();
    const getEnvironment = spyOn(storage, "getEnvironment");
    try {
      await save(storage, pipeline("p1", "e2", "building"));
      await timers.advance(500, observer);
      expect(getEnvironment.mock.calls).toEqual([["e1"], ["e2"]]);
      expect(await activity(storage, "e1")).toEqual({ source: "idle", aggregate: "idle" });
      expect(await activity(storage, "e2")).toEqual({ source: "working", aggregate: "working" });
    } finally {
      getEnvironment.mockRestore();
    }
  });

  test("a failed release during a move retries the old environment and still marks the new one", async () => {
    const storage = await store();
    await save(storage, pipeline("p1", "e1", "building"));
    const { observer, timers } = watched(storage);
    await observer.start();
    const failing = spyOn(storage, "setEnvironmentAgentActivity").mockRejectedValueOnce(
      new Error("offline"),
    );
    const warning = spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await save(storage, pipeline("p1", "e2", "building"));
      await timers.advance(500, observer);
      expect((await activity(storage, "e1")).source).toBe("working");
      expect((await activity(storage, "e2")).source).toBe("working");
      await timers.advance(1_000, observer);
      expect((await activity(storage, "e1")).source).toBe("idle");
      expect((await activity(storage, "e2")).source).toBe("working");
    } finally {
      failing.mockRestore();
      warning.mockRestore();
    }
  });

  test("a burst coalesces to the latest snapshot and stop cancels pending observations", async () => {
    const storage = await store();
    const { observer, timers } = watched(storage);
    await observer.start();
    const observed = spyOn(observer, "observe");
    try {
      await save(storage, pipeline("p1", "e1", "building"));
      await save(storage, pipeline("p1", "e1", "reworking"));
      await save(storage, pipeline("p1", "e1", "complete"));
      await timers.advance(499, observer);
      expect(observed).not.toHaveBeenCalled();
      await timers.advance(1, observer);
      expect(observed).toHaveBeenCalledTimes(1);
      expect((await activity(storage, "e1")).aggregate).toBe("idle");
      await save(storage, pipeline("p1", "e1", "building"));
      observer.stop();
      expect(timers.pending.size).toBe(0);
      await timers.advance(30_000, observer);
      await save(storage, pipeline("p1", "e1", "reworking"));
      expect(timers.pending.size).toBe(0);
      expect(observed).toHaveBeenCalledTimes(1);
    } finally {
      observed.mockRestore();
    }
  });
});

function captureAttention(storage: StorageService) {
  const listener = mock();
  const unsubscribe = storage.addEnvironmentAttentionListener(listener);
  cleanups.unshift(async () => unsubscribe());
  return listener;
}

/** What the environment's bell says, or `null` when nothing rang. */
async function bell(storage: StorageService, environmentId: string) {
  const environment = (await storage.getEnvironment(environmentId))!;
  return environment.hasUnreadWork === true ? (environment.unreadReason ?? null) : null;
}

const iso = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();

const STALL = { stallWarning: { sessionId: "s1", detectedAt: "2026-10-31T00:00:00.000Z" } };

/** A stalled pipeline whose warned session is still waiting on background work, or not. */
function backgroundWait(awaitingBackgroundWork: boolean): BuildPipeline {
  return pipeline("p1", "e1", "addressing-findings", {
    ...STALL,
    currentSessionIndex: 0,
    sessions: [
      {
        phase: "address-findings",
        iteration: 0,
        sessionKey: "address-1",
        sdkSessionId: "s1",
        status: "running",
        label: "Address Findings",
        startedAt: STALL.stallWarning.detectedAt,
        awaitingBackgroundWork,
      },
    ],
  });
}

describe("what a pipeline's end rings", () => {
  test("a quiet background wait restores as working and rings only at completion", async () => {
    const storage = await store();
    const { observer } = watched(storage);
    const attention = captureAttention(storage);
    await save(storage, backgroundWait(true));
    await observer.start();
    expect(await activity(storage, "e1")).toEqual({ source: "working", aggregate: "working" });
    expect(await bell(storage, "e1")).toBeNull();
    await save(storage, pipeline("p1", "e1", "complete"));
    await observer.observe("p1");
    await observer.reconcile();
    expect((await activity(storage, "e1")).aggregate).toBe("idle");
    expect(await bell(storage, "e1")).toBe("agent_finished");
    expect(attention).toHaveBeenCalledTimes(1);
  });

  test("a background wait that ends under a standing warning rings nothing until the real end", async () => {
    const storage = await store();
    const { observer } = watched(storage);
    const attention = captureAttention(storage);
    await save(storage, backgroundWait(true));
    await observer.start();
    expect((await activity(storage, "e1")).source).toBe("working");

    // The wait clears but the warning stays: working -> stalled is not an end.
    await save(storage, backgroundWait(false));
    await observer.observe("p1");
    expect(await activity(storage, "e1")).toEqual({ source: "idle", aggregate: "idle" });
    expect(await bell(storage, "e1")).toBeNull();
    expect(attention).not.toHaveBeenCalled();

    // The real end rings once, through the stalled-end fallback.
    await save(storage, pipeline("p1", "e1", "complete"));
    await observer.observe("p1");
    await observer.observe("p1");
    await observer.reconcile();
    expect(await bell(storage, "e1")).toBe("agent_finished");
    expect(attention).toHaveBeenCalledTimes(1);
    expect((await storage.getEnvironment("e1"))!.agentAttentionKeys).toHaveLength(1);
  });

  for (const [label, entering] of [
    ["a warned background wait", backgroundWait(true)],
    ["a plain working pipeline", pipeline("p1", "e1", "building")],
  ] as const) {
    for (const [end, expected] of [
      [pipeline("p1", "e1", "complete"), "agent_finished"],
      [pipeline("p1", "e1", "failed", { error: "Fix stage failed" }), "agent_failed"],
      [pipeline("p1", "e1", "failed", { error: "Build cancelled" }), null],
    ] as const) {
      test(`${label} whose working write failed still rings its end (${end.phase}: ${expected})`, async () => {
        const storage = await store();
        const observer = new BuildPipelineActivity(storage, { timers: NO_TIMERS });
        const attention = captureAttention(storage);
        // Starts stalled, with the stored source idle.
        await save(storage, backgroundWait(false));
        await observer.start();
        expect((await activity(storage, "e1")).source).toBeUndefined();

        const failing = spyOn(storage, "setEnvironmentAgentActivity").mockRejectedValueOnce(
          new Error("offline"),
        );
        try {
          await save(storage, entering);
          await expect(observer.observe("p1")).rejects.toThrow("offline");
        } finally {
          failing.mockRestore();
        }
        expect((await activity(storage, "e1")).source).toBeUndefined();

        // The pipeline ends before any retry lands the working state.
        await save(storage, end);
        await observer.reconcile();
        await observer.reconcile();
        expect((await activity(storage, "e1")).aggregate).toBe("idle");
        expect(await bell(storage, "e1")).toBe(expected);
        expect(attention).toHaveBeenCalledTimes(expected === null ? 0 : 1);
        observer.stop();
      });
    }
  }

  test("a working write that lands on retry leaves the end to the edge, ringing once", async () => {
    const storage = await store();
    const observer = new BuildPipelineActivity(storage, { timers: NO_TIMERS });
    const attention = captureAttention(storage);
    await save(storage, backgroundWait(false));
    await observer.start();
    const failing = spyOn(storage, "setEnvironmentAgentActivity").mockRejectedValueOnce(
      new Error("offline"),
    );
    try {
      await save(storage, backgroundWait(true));
      await expect(observer.observe("p1")).rejects.toThrow("offline");
    } finally {
      failing.mockRestore();
    }
    await observer.reconcile();
    expect((await activity(storage, "e1")).source).toBe("working");

    await save(storage, pipeline("p1", "e1", "complete"));
    await observer.observe("p1");
    await observer.reconcile();
    expect(await activity(storage, "e1")).toEqual({ source: "idle", aggregate: "idle" });
    expect(await bell(storage, "e1")).toBe("agent_finished");
    expect(attention).toHaveBeenCalledTimes(1);
    // The edge rang it, so the keyed fallback recorded no key.
    expect((await storage.getEnvironment("e1"))!.agentAttentionKeys ?? []).toEqual([]);
    observer.stop();
  });

  async function ended(end: BuildPipeline) {
    const storage = await store();
    const observer = new BuildPipelineActivity(storage, { timers: NO_TIMERS });
    await observer.start();
    await save(storage, pipeline("p1", "e1", "building"));
    await observer.observe("p1");
    expect(await activity(storage, "e1")).toEqual({ source: "working", aggregate: "working" });
    await save(storage, end);
    await observer.observe("p1");
    expect((await activity(storage, "e1")).source).toBe("idle");
    observer.stop();
    return bell(storage, "e1");
  }

  test("a completed pipeline still rings that the work finished", async () => {
    expect(await ended(pipeline("p1", "e1", "complete"))).toBe("agent_finished");
  });

  test("a failed pipeline rings a failure", async () => {
    expect(
      await ended(pipeline("p1", "e1", "failed", { error: "Build stage exited with an error" })),
    ).toBe("agent_failed");
  });

  test("a failure keeps the newest build's cause or step, on either path", async () => {
    const failedAt = (id: string, phase: "building" | "verifying", error: string) =>
      pipeline(id, "e1", "failed", {
        error,
        failureContext: { phase, kind: "stage-transition" },
      });
    for (const stalled of [false, true]) {
      const storage = await store();
      const { observer } = watched(storage);
      await observer.start();
      await save(storage, pipeline("p1", "e1", "building"));
      await observer.observe("p1");
      if (stalled) {
        await save(storage, pipeline("p1", "e1", "building", STALL));
        await observer.observe("p1");
      }
      await save(
        storage,
        failedAt("p1", "building", "The claude session failed: usage limit reached"),
      );
      await observer.observe("p1");
      expect((await storage.getEnvironment("e1"))!.unreadEnvironmentFailures).toMatchObject([
        { reason: "usage-limit" },
      ]);
    }
    const storage = await store();
    const { observer } = watched(storage);
    await observer.start();
    for (const id of ["p1", "p2"]) await save(storage, pipeline(id, "e1", "building"));
    await observer.reconcile();
    await save(
      storage,
      failedAt("p1", "building", "The claude session failed: usage limit reached"),
    );
    await observer.observe("p1");
    await Bun.sleep(2);
    await save(storage, failedAt("p2", "verifying", "Criteria were not met"));
    await observer.observe("p2");
    expect((await storage.getEnvironment("e1"))!.unreadEnvironmentFailures).toMatchObject([
      { source: "build-pipeline", reason: "step-verify" },
    ]);
  });

  for (const error of [
    "Build cancelled",
    "Build cancelled, but stopping every agent could not be confirmed: offline",
  ]) {
    test(`a cancel rings nothing (${error.slice(0, 24)}…)`, async () => {
      expect(await ended(pipeline("p1", "e1", "failed", { error }))).toBeNull();
    });
  }

  for (const pauseCause of ["requested", "supervisor"] as const) {
    test(`a ${pauseCause} pause rings nothing`, async () => {
      expect(
        await ended(
          pipeline("p1", "e1", "paused", { pausedFromPhase: "reworking", pauseCause, error: "x" }),
        ),
      ).toBeNull();
    });
  }

  test("deleting a working pipeline rings nothing", async () => {
    const storage = await store();
    const observer = new BuildPipelineActivity(storage, { timers: NO_TIMERS });
    await observer.start();
    await save(storage, pipeline("p1", "e1", "reviewing"));
    await observer.observe("p1");
    await storage.deleteBuildPipeline("p1");
    await observer.observe("p1");
    expect((await activity(storage, "e1")).source).toBe("idle");
    expect(await bell(storage, "e1")).toBeNull();
    observer.stop();
  });

  test("a stall never rings, and the stalled pipeline's real end rings once", async () => {
    for (const [end, expected] of [
      [pipeline("p1", "e1", "complete"), "agent_finished"],
      [pipeline("p1", "e1", "failed", { error: "Fix stage failed" }), "agent_failed"],
      [pipeline("p1", "e1", "failed", { error: "Build cancelled" }), null],
      [pipeline("p1", "e1", "paused", { pausedFromPhase: "building" }), null],
    ] as const) {
      const storage = await store();
      const observer = new BuildPipelineActivity(storage, { timers: NO_TIMERS });
      await observer.start();
      await save(storage, pipeline("p1", "e1", "building"));
      await observer.observe("p1");
      await save(storage, pipeline("p1", "e1", "building", STALL));
      await observer.observe("p1");
      expect((await activity(storage, "e1")).source).toBe("idle");
      expect(await bell(storage, "e1")).toBeNull();

      await save(storage, end);
      await observer.observe("p1");
      expect(await bell(storage, "e1")).toBe(expected);
      // Later observations of the same end, and a reconcile, do not ring again.
      await observer.observe("p1");
      await observer.reconcile();
      const environment = (await storage.getEnvironment("e1"))!;
      expect(environment.agentAttentionKeys?.length ?? 0).toBe(expected === null ? 0 : 1);
      observer.stop();
    }
  });

  test("a stalled success preserves another session's unread failure and deduplicates", async () => {
    const storage = await store();
    const observer = new BuildPipelineActivity(storage, { timers: NO_TIMERS });
    await save(storage, pipeline("p1", "e1", "building", STALL));
    await observer.start();
    await storage.recordEnvironmentSessionCompletion(
      "e1",
      new Date().toISOString(),
      "agent_failed",
      "other",
    );
    await save(storage, pipeline("p1", "e1", "complete"));
    await observer.observe("p1");
    expect(await bell(storage, "e1")).toBe("agent_failed");
    const completedAt = (await storage.getEnvironment("e1"))!.agentSessionCompletedAt;
    await observer.reconcile();
    expect((await storage.getEnvironment("e1"))!.agentSessionCompletedAt).toBe(completedAt);
    expect((await storage.getEnvironment("e1"))!.agentAttentionKeys).toHaveLength(2);
    observer.stop();
  });

  describe("a completion after a failure", () => {
    const failed = (id: string) => pipeline(id, "e1", "failed", { error: "Fix stage failed" });

    /** `p1` fails while watched, which rings the failure. */
    async function failedOnce() {
      const storage = await store();
      const { observer } = watched(storage);
      await observer.start();
      await save(storage, pipeline("p1", "e1", "building"));
      await observer.observe("p1");
      await save(storage, failed("p1"));
      await observer.observe("p1");
      expect(await bell(storage, "e1")).toBe("agent_failed");
      // An end in the millisecond the source next goes working counts as that work's.
      const ended = Date.now();
      while (Date.now() <= ended) await Bun.sleep(1);
      return { storage, observer };
    }

    for (const stalled of [false, true]) {
      test(`the retried pipeline replaces its own failure (stalled=${stalled})`, async () => {
        const { storage, observer } = await failedOnce();
        // The failed step's own tab: its retry ran in another one.
        await storage.recordEnvironmentSessionCompletion(
          "e1",
          new Date().toISOString(),
          "agent_failed",
          undefined,
          "env-e1:build-pipeline-session:p1:p1:build:0:first",
        );
        await save(storage, pipeline("p1", "e1", "building"));
        await observer.observe("p1");
        if (stalled) {
          await save(storage, pipeline("p1", "e1", "building", STALL));
          await observer.observe("p1");
        }
        expect(await bell(storage, "e1")).toBe("agent_failed");
        const attention = captureAttention(storage);
        await save(storage, pipeline("p1", "e1", "complete"));
        await observer.observe("p1");
        const environment = (await storage.getEnvironment("e1"))!;
        expect(environment).toMatchObject({
          hasUnreadWork: true,
          unreadReason: "agent_finished",
          unreadEnvironmentReason: "agent_finished",
        });
        expect(environment.unreadSessionEntries).toBeUndefined();
        expect(environment.unreadEnvironmentFailureAt).toBeUndefined();
        // The badge was lit already, so the finish says nothing more.
        expect(attention).not.toHaveBeenCalled();
      });

      test(`another pipeline that is still failed keeps the failure (stalled=${stalled})`, async () => {
        const { storage, observer } = await failedOnce();
        const failedAt = (await storage.getEnvironment("e1"))!.unreadEnvironmentFailureAt;
        await save(storage, pipeline("p2", "e1", "building"));
        await observer.observe("p2");
        if (stalled) {
          await save(storage, pipeline("p2", "e1", "building", STALL));
          await observer.observe("p2");
        }
        await save(storage, pipeline("p2", "e1", "complete"));
        await observer.observe("p2");
        expect(await storage.getEnvironment("e1")).toMatchObject({
          unreadReason: "agent_failed",
          unreadEnvironmentFailureAt: failedAt,
        });
      });
    }

    for (const stalled of [false, true]) {
      test(`two failed pipelines retried in turn leave no worker behind (stalled=${stalled})`, async () => {
        const { storage, observer } = await failedOnce();
        const worker = (id: string) => `env-e1:build-pipeline-session:${id}:${id}:build:0:first`;
        await save(storage, pipeline("p2", "e1", "building"));
        await observer.observe("p2");
        await save(storage, failed("p2"));
        await observer.observe("p2");
        for (const id of ["p1", "p2"]) {
          await storage.recordEnvironmentSessionCompletion(
            "e1",
            new Date().toISOString(),
            "agent_failed",
            undefined,
            worker(id),
          );
        }
        const failedAt = (await storage.getEnvironment("e1"))!.unreadEnvironmentFailureAt;
        // As in failedOnce: p2's end must not count as the retry's.
        const ended = Date.now();
        while (Date.now() <= ended) await Bun.sleep(1);
        const retry = async (id: string) => {
          await save(storage, pipeline(id, "e1", "building"));
          await observer.observe(id);
          if (stalled) {
            await save(storage, pipeline(id, "e1", "building", STALL));
            await observer.observe(id);
          }
          await save(storage, pipeline(id, "e1", "complete"));
          await observer.observe(id);
          return (await storage.getEnvironment("e1"))!;
        };
        expect(await retry("p1")).toMatchObject({
          unreadReason: "agent_failed",
          unreadSessionKeys: [worker("p2")],
          unreadEnvironmentFailureAt: failedAt,
        });
        const done = await retry("p2");
        expect(done.unreadReason).toBe("agent_finished");
        expect(done.unreadSessionEntries).toBeUndefined();
        expect(done.unreadEnvironmentFailureAt).toBeUndefined();
      });
    }

    test("a cancelled retry keeps it, and a later failure rings again", async () => {
      const { storage, observer } = await failedOnce();
      const first = (await storage.getEnvironment("e1"))!.unreadEnvironmentFailureAt;
      await save(storage, pipeline("p1", "e1", "building"));
      await observer.observe("p1");
      await save(storage, pipeline("p1", "e1", "failed", { error: "Build cancelled" }));
      await observer.observe("p1");
      expect(await storage.getEnvironment("e1")).toMatchObject({
        unreadReason: "agent_failed",
        unreadEnvironmentFailureAt: first,
      });

      const attention = captureAttention(storage);
      await save(storage, pipeline("p1", "e1", "building"));
      await observer.observe("p1");
      await save(storage, pipeline("p1", "e1", "complete"));
      await observer.observe("p1");
      expect(await bell(storage, "e1")).toBe("agent_finished");
      expect(attention).not.toHaveBeenCalled();
      await save(storage, pipeline("p1", "e1", "building"));
      await observer.observe("p1");
      await save(storage, failed("p1"));
      await observer.observe("p1");
      expect(await bell(storage, "e1")).toBe("agent_failed");
      expect(attention).toHaveBeenCalledTimes(1);
      expect((await storage.getEnvironment("e1"))!.unreadEnvironmentFailureAt).not.toBe(first);
    });

    test("a graph run's or an unknown source's failure is not the pipeline's to replace", async () => {
      const { storage, observer } = await failedOnce();
      await storage.setEnvironmentAgentActivity("e1", "working", iso(1_000), "graph-run");
      await storage.setEnvironmentAgentActivity(
        "e1",
        "idle",
        iso(2_000),
        "graph-run",
        undefined,
        false,
        {
          completionOutcome: "failed",
        },
      );
      await save(storage, pipeline("p1", "e1", "building"));
      await observer.observe("p1");
      await save(storage, pipeline("p1", "e1", "complete"));
      await observer.observe("p1");
      expect(await storage.getEnvironment("e1")).toMatchObject({
        unreadReason: "agent_failed",
        unreadEnvironmentFailures: [{ source: "graph-run", at: expect.any(String) }],
      });
    });
  });

  for (const phases of [
    ["failed", "complete"],
    ["complete", "failed"],
  ] as const) {
    test(`mixed stalled endings preserve failure (${phases.join(", ")})`, async () => {
      const storage = await store();
      const observer = new BuildPipelineActivity(storage, { timers: NO_TIMERS });
      for (const id of ["p1", "p2"]) await save(storage, pipeline(id, "e1", "building", STALL));
      await observer.start();
      for (const [index, phase] of phases.entries()) {
        await save(
          storage,
          pipeline(`p${index + 1}`, "e1", phase, {
            error: phase === "failed" ? "Failure" : undefined,
          }),
        );
      }
      await observer.reconcile();
      expect(await bell(storage, "e1")).toBe("agent_failed");
      expect((await storage.getEnvironment("e1"))!.agentAttentionKeys).toHaveLength(2);
      observer.stop();
    });
  }

  for (const phase of ["complete", "failed"] as const) {
    for (const restart of [false, true]) {
      test(`old ${phase} metadata cannot ring a later cancellation (restart=${restart})`, async () => {
        const storage = await store();
        let observer = new BuildPipelineActivity(storage, { timers: NO_TIMERS });
        try {
          setSystemTime(new Date("2026-11-02T00:00:00Z"));
          const old = pipeline("p0", "e1", phase, {
            error: phase === "failed" ? "Old failure" : undefined,
          });
          await save(storage, old);
          const endedAt = (await storage.getBuildPipeline("p0"))!.activityEndedAt;
          await observer.start();
          setSystemTime(new Date("2026-11-02T00:01:00Z"));
          await save(storage, pipeline("p1", "e1", "building"));
          await observer.observe("p1");
          setSystemTime(new Date("2026-11-02T00:02:00Z"));
          await save(storage, { ...old, completionCommentStatus: "posted" });
          expect((await storage.getBuildPipeline("p0"))!.activityEndedAt).toBe(endedAt);
          await save(storage, pipeline("p1", "e1", "failed", { error: "Build cancelled" }));
          if (restart) {
            observer.stop();
            observer = new BuildPipelineActivity(storage, { timers: NO_TIMERS });
            await observer.start();
          } else await observer.observe("p1");
          expect(await bell(storage, "e1")).toBeNull();
        } finally {
          observer.stop();
          setSystemTime();
        }
      });
    }
  }

  test("a stall that clears rings only for the pipeline's end", async () => {
    const storage = await store();
    const observer = new BuildPipelineActivity(storage, { timers: NO_TIMERS });
    await observer.start();
    await save(storage, pipeline("p1", "e1", "building"));
    await observer.observe("p1");
    await save(storage, pipeline("p1", "e1", "building", STALL));
    await observer.observe("p1");
    await save(storage, pipeline("p1", "e1", "reviewing"));
    await observer.observe("p1");
    expect((await activity(storage, "e1")).source).toBe("working");
    expect(await bell(storage, "e1")).toBeNull();
    await save(storage, pipeline("p1", "e1", "failed", { error: "Review stage failed" }));
    await observer.observe("p1");
    expect(await bell(storage, "e1")).toBe("agent_failed");
    expect((await storage.getEnvironment("e1"))!.agentAttentionKeys ?? []).toEqual([]);
    observer.stop();
  });

  test("a failure while a sibling pipeline works rings when the source ends", async () => {
    const storage = await store();
    const observer = new BuildPipelineActivity(storage, { timers: NO_TIMERS });
    await save(storage, pipeline("p1", "e1", "building"));
    await save(storage, pipeline("p2", "e1", "reworking"));
    await observer.start();
    await save(storage, pipeline("p1", "e1", "failed", { error: "Build stage failed" }));
    await observer.observe("p1");
    expect((await activity(storage, "e1")).source).toBe("working");
    expect(await bell(storage, "e1")).toBeNull();
    await save(storage, pipeline("p2", "e1", "complete"));
    await observer.observe("p2");
    expect(await bell(storage, "e1")).toBe("agent_failed");
    observer.stop();
  });

  test("a completion saved during the working write goes idle and rings once", async () => {
    const storage = await store();
    // Make the saved ending older than the working observation, so the bell
    // must use the observed transition even if the two writes land close together.
    const { observer, timers } = watched(storage, () => new Date(Date.now() + 60_000));
    await observer.start();
    const attention = captureAttention(storage);
    const write = storage.setEnvironmentAgentActivity.bind(storage);
    const inFlight = spyOn(storage, "setEnvironmentAgentActivity").mockImplementationOnce(
      async (...args) => {
        await save(storage, pipeline("p1", "e1", "complete"));
        return write(...args);
      },
    );
    try {
      await save(storage, pipeline("p1", "e1", "building"));
      await timers.advance(500, observer);
      expect((await activity(storage, "e1")).source).toBe("working");
      expect(attention).not.toHaveBeenCalled();
      await timers.advance(500, observer);
      expect(await activity(storage, "e1")).toEqual({ source: "idle", aggregate: "idle" });
      expect(await bell(storage, "e1")).toBe("agent_finished");
      await observer.reconcile();
      expect(attention).toHaveBeenCalledTimes(1);

      const reader = new StorageService(storage.getDataDir());
      cleanups.unshift(async () => reader.close());
      await reader.init();
      expect(await activity(reader, "e1")).toEqual({ source: "idle", aggregate: "idle" });
      expect(await bell(reader, "e1")).toBe("agent_finished");
    } finally {
      inFlight.mockRestore();
    }
  });

  test("an old pipeline's end does not colour a later one", async () => {
    const storage = await store();
    await save(storage, pipeline("p0", "e1", "failed", { error: "Old failure" }));
    const observer = new BuildPipelineActivity(storage, {
      timers: NO_TIMERS,
      clock: () => new Date(Date.now() + 60_000),
    });
    await observer.start();
    await save(storage, pipeline("p1", "e1", "building"));
    await observer.observe("p1");
    await save(storage, pipeline("p1", "e1", "failed", { error: "Build cancelled" }));
    await observer.observe("p1");
    expect((await activity(storage, "e1")).source).toBe("idle");
    expect(await bell(storage, "e1")).toBeNull();
    observer.stop();
  });

  for (const [end, expected] of [
    [pipeline("p1", "e1", "failed", { error: "Build stage failed" }), "agent_failed"],
    [pipeline("p1", "e1", "complete"), "agent_finished"],
    [pipeline("p1", "e1", "failed", { error: "Build cancelled" }), null],
  ] as const) {
    test(`after a restart the stored record decides (${end.phase}: ${expected})`, async () => {
      const storage = await store();
      await storage.setEnvironmentAgentActivity(
        "e1",
        "working",
        new Date(Date.now() - 1_000).toISOString(),
        "build-pipeline",
      );
      await save(storage, end);
      const observer = new BuildPipelineActivity(storage, { timers: NO_TIMERS });
      await observer.start();
      expect((await activity(storage, "e1")).source).toBe("idle");
      expect(await bell(storage, "e1")).toBe(expected);
      observer.stop();
    });
  }
});
