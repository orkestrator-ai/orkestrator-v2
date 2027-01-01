import { eventSink } from "../src/core/backend-emit.js";
import { describe, expect, test } from "bun:test";
import {
  PR_MONITOR_CHANGED_EVENT,
  PR_MONITOR_MODE_TIMEOUTS_MS,
} from "@orkestrator/protocol/pr-monitor";
import {
  PR_CLOSED_COMMENT,
  PR_CHECK_SUMMARY_REFRESH_INTERVAL_MS,
  PR_MERGED_COMMENT,
  PrMonitorService,
  type PrDetection,
  type PrMonitorDetectionOptions,
  type PrMonitorWarning,
  type PrMonitorTarget,
} from "../src/core/git/pr-monitor";

interface HarnessTask {
  taskId: string;
  status: string | null;
  prUrl: string | null;
  prState: "open" | "merged" | "closed" | null;
  prMergeCommented: boolean;
  prMergeDoneUrl?: string | null;
  comments: string[];
}

function createHarness() {
  const emitted: Array<{ event: string; payload: any }> = [];
  const warnings: Array<PrMonitorWarning & { error: unknown }> = [];
  const clock = { value: 1_000_000 };
  let nextTimerId = 1;
  const timers = new Map<number, { callback: () => void; delayMs: number }>();

  let detect: (
    target: PrMonitorTarget,
    options: PrMonitorDetectionOptions,
  ) => Promise<PrDetection | null> = async () => null;
  let persistError: Error | null = null;
  let clearError: Error | null = null;
  let taskLookupError: Error | null = null;
  let task: HarnessTask | null = null;
  let commentBlocker: Promise<void> | null = null;

  const calls = {
    detect: [] as PrMonitorTarget[],
    detectOptions: [] as PrMonitorDetectionOptions[],
    persist: [] as Array<{ environmentId: string; detection: PrDetection }>,
    unseenSince: [] as Array<string | null>,
    clear: [] as string[],
    done: [] as string[],
    comments: [] as Array<{ taskId: string; text: string }>,
    metadata: [] as Array<{ taskId: string; updates: Record<string, unknown> }>,
  };

  const service = new PrMonitorService({
    emit: eventSink((event, payload) => emitted.push({ event, payload })),
    onWarning: (warning, error) => warnings.push({ ...warning, error }),
    now: () => new Date(clock.value).toISOString(),
    monotonicNow: () => clock.value,
    // No jitter: these lifecycle tests assert exact cadences. Jitter and
    // startup staggering are covered in pr-monitor-policy.test.ts.
    random: () => 0,
    schedule: (callback, delayMs) => {
      const id = nextTimerId++;
      timers.set(id, { callback, delayMs });
      return id;
    },
    cancel: (timer) => {
      timers.delete(timer as number);
    },
    effects: {
      detect: (target, options) => {
        calls.detect.push(target);
        calls.detectOptions.push(options);
        return detect(target, options);
      },
      persistPr: async (environmentId, detection, unseenSince) => {
        calls.unseenSince.push(unseenSince);
        if (persistError) {
          const error = persistError;
          persistError = null;
          throw error;
        }
        calls.persist.push({ environmentId, detection });
      },
      clearPr: async (environmentId) => {
        if (clearError) {
          const error = clearError;
          clearError = null;
          throw error;
        }
        calls.clear.push(environmentId);
      },
      findTaskForEnvironment: async () => {
        if (taskLookupError) {
          const error = taskLookupError;
          taskLookupError = null;
          throw error;
        }
        if (!task) return null;
        const snapshot = task;
        return {
          taskId: snapshot.taskId,
          status: snapshot.status,
          prUrl: snapshot.prUrl,
          prState: snapshot.prState,
          prMergeCommented: snapshot.prMergeCommented,
          prMergeDoneUrl: snapshot.prMergeDoneUrl ?? null,
          hasCommentText: (text: string) => snapshot.comments.includes(text),
        };
      },
      closeTaskForMerge: async (taskId, prUrl) => {
        calls.done.push(taskId);
        if (task) {
          task.status = "done";
          task.prMergeDoneUrl = prUrl;
        }
      },
      addTaskComment: async (taskId, text) => {
        calls.comments.push({ taskId, text });
        if (commentBlocker) {
          const blocker = commentBlocker;
          commentBlocker = null;
          await blocker;
        }
        task?.comments.push(text);
      },
      updateTaskPrMetadata: async (taskId, updates) => {
        calls.metadata.push({ taskId, updates: updates as Record<string, unknown> });
        if (task) {
          if (typeof updates.prUrl === "string") task.prUrl = updates.prUrl;
          if (
            updates.prState === "open" ||
            updates.prState === "merged" ||
            updates.prState === "closed"
          ) {
            task.prState = updates.prState;
          }
          if (typeof updates.prMergeCommented === "boolean") {
            task.prMergeCommented = updates.prMergeCommented;
          }
        }
      },
    },
  });

  const flush = async () => {
    for (let i = 0; i < 12; i++) await Promise.resolve();
  };

  return {
    service,
    emitted,
    warnings,
    calls,
    clock,
    setDetect: (fn: typeof detect) => {
      detect = fn;
    },
    failPersistOnce: (error: Error) => {
      persistError = error;
    },
    failClearOnce: (error: Error) => {
      clearError = error;
    },
    failTaskLookupOnce: (error: Error) => {
      taskLookupError = error;
    },
    blockNextComment: () => {
      let release!: () => void;
      commentBlocker = new Promise<void>((resolve) => {
        release = resolve;
      });
      return release;
    },
    setTask: (value: HarnessTask | null) => {
      task = value;
    },
    getTask: () => task,
    pendingDelays: () => [...timers.values()].map((timer) => timer.delayMs),
    /** Fires the oldest pending timer and lets the async check settle. */
    fireNext: async () => {
      const next = [...timers.entries()][0];
      if (!next) throw new Error("no pending timer to fire");
      timers.delete(next[0]);
      next[1].callback();
      await flush();
    },
    flush,
    stateEvents: () =>
      emitted
        .filter((e) => e.event === PR_MONITOR_CHANGED_EVENT && !e.payload.removed)
        .map((e) => e.payload),
    // Revision metadata is covered by pr-monitor-revisions.test.ts; these
    // lifecycle tests assert the removal itself.
    removalEvents: () =>
      emitted
        .filter((e) => e.event === PR_MONITOR_CHANGED_EVENT && e.payload.removed === true)
        .map(
          ({ payload: { generation: _generation, revision: _revision, ...removal } }) => removal,
        ),
    transitions: () =>
      emitted
        .filter((e) => e.event === PR_MONITOR_CHANGED_EVENT && e.payload.transition)
        .map((e) => e.payload.transition),
  };
}

function target(overrides: Partial<PrMonitorTarget> = {}): PrMonitorTarget {
  return {
    environmentId: "env-1",
    branch: "feature/pr-monitor",
    kind: "local",
    worktreePath: "/tmp/worktree",
    ready: true,
    prUrl: null,
    prState: null,
    hasMergeConflicts: null,
    ...overrides,
  };
}

function openPr(overrides: Partial<PrMonitorTarget> = {}): PrMonitorTarget {
  return target({
    prUrl: "https://github.com/org/repo/pull/1",
    prState: "open",
    hasMergeConflicts: false,
    ...overrides,
  });
}

function detection(overrides: Partial<PrDetection> = {}): PrDetection {
  const checkSummary = overrides.checkSummary ?? null;
  return {
    url: "https://github.com/org/repo/pull/1",
    state: "open",
    hasMergeConflicts: false,
    checkSummary,
    checkSummaryStatus:
      overrides.checkSummaryStatus ?? (checkSummary === null ? "skipped" : "succeeded"),
    ...overrides,
  };
}

function terminalComment(
  prefix: typeof PR_MERGED_COMMENT | typeof PR_CLOSED_COMMENT,
  url = "https://github.com/org/repo/pull/1",
): string {
  return `${prefix}: ${url}`;
}

function inProgressTask(overrides: Partial<HarnessTask> = {}): HarnessTask {
  return {
    taskId: "task-1",
    status: "in-progress",
    prUrl: null,
    prState: null,
    prMergeCommented: false,
    comments: [],
    ...overrides,
  };
}

describe("PrMonitorService", () => {
  test("sync tracks environments with a PR at the normal interval and skips those without", async () => {
    const harness = createHarness();
    harness.setDetect(async () => detection());

    harness.service.sync([openPr(), target({ environmentId: "env-2" })]);

    expect(harness.service.trackedIds()).toEqual(["env-1"]);
    // Reconciliation is not a user action: the first check is interval-delayed.
    expect(harness.pendingDelays()).toEqual([20_000]);

    await harness.fireNext();
    expect(harness.calls.detect).toHaveLength(1);
    // The stored reading matched the detection, so nothing was persisted...
    expect(harness.calls.persist).toHaveLength(0);
    // ...and the next check was rescheduled at the same cadence.
    expect(harness.pendingDelays()).toEqual([20_000]);
  });

  test("persists a retargeted PR even when its state and mergeability are unchanged", async () => {
    const harness = createHarness();
    harness.service.sync([openPr({ prBaseBranch: "main" })]);
    harness.setDetect(async () => detection({ baseBranch: "release/2.0" }));
    await harness.fireNext();
    expect(harness.calls.persist).toEqual([
      { environmentId: "env-1", detection: detection({ baseBranch: "release/2.0" }) },
    ]);
    await harness.fireNext();
    expect(harness.calls.persist).toHaveLength(1);
    expect(harness.calls.detect.at(-1)?.prBaseBranch).toBe("release/2.0");
    harness.service.shutdown();
  });

  test("persists a merge-state change on its own, and only once", async () => {
    const harness = createHarness();
    harness.service.sync([openPr({ prMergeability: "blocked" })]);
    harness.setDetect(async () => detection({ mergeability: "clean" }));
    await harness.fireNext();
    expect(harness.calls.persist).toEqual([
      { environmentId: "env-1", detection: detection({ mergeability: "clean" }) },
    ]);
    await harness.fireNext();
    expect(harness.calls.persist).toHaveLength(1);
    expect(harness.calls.detect.at(-1)?.prMergeability).toBe("clean");
    harness.service.shutdown();
  });

  test("announces the title with the PR it was read for", async () => {
    const harness = createHarness();
    harness.service.sync([openPr()]);
    expect(harness.service.snapshot()[0]).not.toHaveProperty("prTitle");
    harness.setDetect(async () => detection({ title: "fix: a title" }));
    await harness.fireNext();
    expect(harness.stateEvents().at(-1)?.state.prTitle).toBe("fix: a title");
    // A rename alone is announced, and needs no write to the environment.
    harness.setDetect(async () => detection({ title: "fix: a better title" }));
    await harness.fireNext();
    expect(harness.stateEvents().at(-1)?.state.prTitle).toBe("fix: a better title");
    expect(harness.calls.persist).toHaveLength(0);
    // A reading without a title keeps the last one for the same PR.
    harness.setDetect(async () => detection());
    await harness.fireNext();
    expect(harness.service.snapshot()[0]?.prTitle).toBe("fix: a better title");
    // A replacement PR whose write fails still shows the old URL, so the old title stays.
    const url = "https://github.com/org/repo/pull/2";
    harness.setDetect(async () => detection({ url, title: "feat: another" }));
    harness.failPersistOnce(new Error("disk full"));
    await harness.fireNext();
    expect(harness.service.snapshot()[0]).toMatchObject({
      prUrl: "https://github.com/org/repo/pull/1",
      prTitle: "fix: a better title",
    });
    await harness.fireNext();
    expect(harness.service.snapshot()[0]).toMatchObject({ prUrl: url, prTitle: "feat: another" });
    // A replacement read without a title never inherits the previous one.
    harness.setDetect(async () => detection());
    await harness.fireNext();
    expect(harness.service.snapshot()[0]).not.toHaveProperty("prTitle");
    harness.service.shutdown();
  });

  test("a replacement detection without merge state clears the in-memory target", async () => {
    const harness = createHarness();
    harness.service.sync([openPr({ prMergeability: "clean" })]);
    const replacement = detection({ url: "https://github.com/org/repo/pull/2" });
    harness.setDetect(async () => replacement);
    await harness.fireNext();
    expect(harness.calls.persist[0]?.detection).toEqual(replacement);
    await harness.fireNext();
    expect(harness.calls.detect.at(-1)).toMatchObject({
      prUrl: replacement.url,
      prMergeability: null,
    });
    expect(harness.calls.persist).toHaveLength(1);
    harness.service.shutdown();
  });

  test("a reading without a merge state leaves the stored one alone", async () => {
    // Callers that do not ask GitHub for `mergeStateStatus` (repair, merge
    // confirmation) must not erase what the poll recorded.
    const harness = createHarness();
    harness.service.sync([openPr({ prMergeability: "clean" })]);
    harness.setDetect(async () => detection());
    await harness.fireNext();
    expect(harness.calls.persist).toHaveLength(0);
    expect(harness.calls.detect.at(-1)?.prMergeability).toBe("clean");
    harness.service.shutdown();
  });

  test("sync holds the last reading for an unready environment without polling it", () => {
    const harness = createHarness();
    harness.service.sync([openPr({ ready: false })]);

    expect(harness.service.trackedIds()).toEqual(["env-1"]);
    expect(harness.pendingDelays()).toEqual([]);
    expect(harness.service.snapshot()[0]).toMatchObject({
      environmentId: "env-1",
      prState: "open",
    });
  });

  test("publishes changed CI summaries, suppresses identical ones, and collapses empty ones", async () => {
    const harness = createHarness();
    harness.setDetect(async () => detection({ checkSummary: { passed: 2, total: 4, pending: 2 } }));
    harness.service.sync([openPr()]);

    await harness.fireNext();

    expect(harness.service.snapshot()[0]?.checkSummary).toEqual({
      passed: 2,
      total: 4,
      pending: 2,
    });
    expect(harness.stateEvents().at(-1)?.state.checkSummary).toEqual({
      passed: 2,
      total: 4,
      pending: 2,
    });

    const eventsAfterRunning = harness.stateEvents().length;
    await harness.fireNext();
    expect(harness.stateEvents()).toHaveLength(eventsAfterRunning);

    harness.clock.value += PR_CHECK_SUMMARY_REFRESH_INTERVAL_MS;
    harness.setDetect(async () => detection({ checkSummary: { passed: 4, total: 4, pending: 0 } }));
    await harness.fireNext();

    expect(harness.service.snapshot()[0]?.checkSummary).toEqual({
      passed: 4,
      total: 4,
      pending: 0,
    });
    expect(harness.stateEvents().at(-1)?.state.checkSummary).toEqual({
      passed: 4,
      total: 4,
      pending: 0,
    });

    harness.clock.value += PR_CHECK_SUMMARY_REFRESH_INTERVAL_MS;
    harness.setDetect(async () => detection({ checkSummary: { passed: 0, total: 0, pending: 0 } }));
    await harness.fireNext();

    expect(harness.service.snapshot()[0]?.checkSummary).toBeNull();
    expect(harness.stateEvents().at(-1)?.state.checkSummary).toBeNull();
  });

  test("clears the last CI summary when a later rollup fetch fails", async () => {
    const harness = createHarness();
    harness.setDetect(async () => detection({ checkSummary: { passed: 2, total: 4, pending: 2 } }));
    harness.service.sync([openPr()]);
    await harness.fireNext();

    harness.clock.value += PR_CHECK_SUMMARY_REFRESH_INTERVAL_MS;
    harness.setDetect(async () => detection({ checkSummary: null, checkSummaryStatus: "failed" }));
    await harness.fireNext();

    expect(harness.service.snapshot()[0]?.checkSummary).toBeNull();
    expect(harness.stateEvents().at(-1)?.state.checkSummary).toBeNull();

    harness.clock.value += PR_CHECK_SUMMARY_REFRESH_INTERVAL_MS;
    harness.setDetect(async () => detection({ checkSummary: { passed: 0, total: 0, pending: 0 } }));
    await harness.fireNext();

    expect(harness.service.snapshot()[0]?.checkSummary).toBeNull();
    expect(harness.stateEvents().at(-1)?.state.checkSummary).toBeNull();
  });

  test("retains the last CI summary when a later cycle intentionally skips the rollup", async () => {
    const harness = createHarness();
    harness.setDetect(async () => detection({ checkSummary: { passed: 2, total: 4, pending: 2 } }));
    harness.service.sync([openPr()]);
    await harness.fireNext();

    const eventsAfterSummary = harness.stateEvents().length;
    harness.setDetect(async () => detection());
    await harness.fireNext();

    expect(harness.service.snapshot()[0]?.checkSummary).toEqual({
      passed: 2,
      total: 4,
      pending: 2,
    });
    expect(harness.stateEvents()).toHaveLength(eventsAfterSummary);
  });

  test("announces a merge-permission change once and keeps it through observations that did not look", async () => {
    const harness = createHarness();
    harness.setDetect(async () => detection({ viewerCanMerge: false }));
    harness.service.sync([openPr()]);
    await harness.fireNext();

    expect(harness.service.snapshot()[0]?.viewerCanMerge).toBe(false);
    expect(harness.stateEvents().at(-1)?.state.viewerCanMerge).toBe(false);

    // The same answer again is not news; an observation without one keeps it.
    const events = harness.stateEvents().length;
    await harness.fireNext();
    harness.setDetect(async () => detection());
    await harness.fireNext();
    expect(harness.stateEvents()).toHaveLength(events);
    expect(harness.service.snapshot()[0]?.viewerCanMerge).toBe(false);

    harness.setDetect(async () => detection({ viewerCanMerge: true }));
    await harness.fireNext();
    expect(harness.stateEvents().at(-1)?.state.viewerCanMerge).toBe(true);
  });

  test("clears the merge permission when the PR becomes terminal or is replaced", async () => {
    const harness = createHarness();
    harness.setDetect(async () => detection({ viewerCanMerge: true }));
    harness.service.sync([openPr()]);
    await harness.fireNext();

    harness.setDetect(async () =>
      detection({ url: "https://github.com/org/repo/pull/2", viewerCanMerge: undefined }),
    );
    await harness.fireNext();
    expect(harness.service.snapshot()[0]?.viewerCanMerge).toBeNull();

    harness.setDetect(async () =>
      detection({ url: "https://github.com/org/repo/pull/2", viewerCanMerge: false }),
    );
    await harness.fireNext();
    harness.setDetect(async () =>
      detection({ url: "https://github.com/org/repo/pull/2", state: "merged" }),
    );
    await harness.fireNext();
    expect(harness.service.snapshot()[0]?.viewerCanMerge).toBeNull();
    expect(harness.stateEvents().at(-1)?.state.viewerCanMerge).toBeNull();
  });

  test("clears a CI summary when an open PR becomes terminal", async () => {
    const harness = createHarness();
    harness.setDetect(async () => detection({ checkSummary: { passed: 4, total: 4, pending: 0 } }));
    harness.service.sync([openPr()]);
    await harness.fireNext();

    harness.setDetect(async () => detection({ state: "merged" }));
    await harness.fireNext();

    expect(harness.service.snapshot()[0]).toMatchObject({
      prState: "merged",
      checkSummary: null,
    });
    expect(harness.stateEvents().at(-1)?.state.checkSummary).toBeNull();
  });

  test("clears a CI summary before removing a PR that disappears", async () => {
    const harness = createHarness();
    harness.setDetect(async () => detection({ checkSummary: { passed: 1, total: 2, pending: 1 } }));
    harness.service.sync([openPr()]);
    await harness.fireNext();

    harness.setDetect(async () => null);
    await harness.fireNext();

    expect(harness.service.snapshot()).toEqual([]);
    expect(harness.stateEvents().at(-1)?.state.checkSummary).toBeNull();
    expect(harness.removalEvents()).toEqual([{ environmentId: "env-1", removed: true }]);
  });

  test.each(["interactive", "completion"] as const)(
    "merge-pending skips rollups even on a %s wake",
    async (wake) => {
      const harness = createHarness();
      harness.setDetect(async () => detection());
      try {
        harness.service.requestMode(openPr(), "merge-pending");
        await harness.fireNext();
        harness.clock.value += 1_000;
        harness.service.requestCheck("env-1", wake);
        await harness.fireNext();
        expect(harness.calls.detectOptions).toEqual([
          { includeCheckSummary: false, fresh: true },
          { includeCheckSummary: false, fresh: true },
        ]);
        expect(harness.service.snapshot()[0]?.mode).toBe("merge-pending");
      } finally {
        harness.service.shutdown();
      }
    },
  );

  test("throttles CI rollups, fetches on first discovery, and skips merge-pending", async () => {
    const harness = createHarness();
    harness.setDetect(async (_target, options) =>
      detection({
        checkSummary: options.includeCheckSummary ? { passed: 1, total: 2, pending: 1 } : null,
      }),
    );
    harness.service.sync([openPr()]);

    await harness.fireNext();
    harness.clock.value += 20_000;
    await harness.fireNext();
    harness.clock.value += 20_000;
    await harness.fireNext();
    harness.clock.value += 20_000;
    await harness.fireNext();

    expect(harness.calls.detectOptions.map((options) => options.includeCheckSummary)).toEqual([
      true,
      false,
      false,
      true,
    ]);

    harness.service.requestMode(openPr(), "merge-pending");
    await harness.fireNext();
    expect(harness.calls.detectOptions.at(-1)?.includeCheckSummary).toBe(false);

    const createHarnessInstance = createHarness();
    createHarnessInstance.setDetect(async () => null);
    createHarnessInstance.service.requestMode(target(), "create-pending");
    await createHarnessInstance.fireNext();
    expect(createHarnessInstance.calls.detectOptions).toEqual([
      { includeCheckSummary: true, fresh: true },
    ]);
  });

  test("does not consume the CI throttle when primary PR detection throws", async () => {
    const harness = createHarness();
    let attempt = 0;
    harness.setDetect(async (_target, options) => {
      attempt += 1;
      if (attempt === 1) throw new Error("temporary GitHub failure");
      return detection({
        checkSummary: options.includeCheckSummary ? { passed: 1, total: 1, pending: 0 } : null,
      });
    });
    harness.service.sync([openPr()]);

    await harness.fireNext();
    await harness.fireNext();

    expect(harness.calls.detectOptions).toEqual([
      { includeCheckSummary: true },
      { includeCheckSummary: true },
    ]);
    expect(harness.service.snapshot()[0]?.checkSummary).toEqual({
      passed: 1,
      total: 1,
      pending: 0,
    });
  });

  test("clears a CI summary for a replacement PR before its first detection", async () => {
    const harness = createHarness();
    harness.setDetect(async () => detection({ checkSummary: { passed: 4, total: 4, pending: 0 } }));
    harness.service.sync([openPr()]);
    await harness.fireNext();

    harness.service.sync([
      openPr({
        prUrl: "https://github.com/org/repo/pull/2",
        hasMergeConflicts: null,
      }),
    ]);

    expect(harness.service.snapshot()[0]).toMatchObject({
      prUrl: "https://github.com/org/repo/pull/2",
      checkSummary: null,
    });
    expect(harness.stateEvents().at(-1)?.state).toMatchObject({
      prUrl: "https://github.com/org/repo/pull/2",
      checkSummary: null,
    });
  });

  test("retains a CI summary while the same PR is paused", async () => {
    const harness = createHarness();
    harness.setDetect(async () => detection({ checkSummary: { passed: 2, total: 3, pending: 1 } }));
    harness.service.sync([openPr()]);
    await harness.fireNext();

    harness.service.sync([openPr({ ready: false })]);

    expect(harness.pendingDelays()).toEqual([]);
    expect(harness.service.snapshot()[0]?.checkSummary).toEqual({
      passed: 2,
      total: 3,
      pending: 1,
    });
  });

  test("sync untracks environments that no longer exist and announces the removal", () => {
    const harness = createHarness();
    harness.service.sync([openPr()]);
    harness.service.sync([]);

    expect(harness.service.trackedIds()).toEqual([]);
    expect(harness.removalEvents()).toEqual([{ environmentId: "env-1", removed: true }]);
  });

  test("says since when a new PR can have been opened, also when saving it is retried", async () => {
    const harness = createHarness();
    harness.service.requestMode(target(), "create-pending");
    harness.clock.value += 5_000;
    await harness.fireNext();
    const lastWithout = new Date(harness.clock.value).toISOString();
    harness.setDetect(async () => detection());
    harness.failPersistOnce(new Error("disk full"));
    for (let round = 0; round < 2; round += 1) {
      harness.clock.value += 5_000;
      await harness.fireNext();
    }
    expect(harness.calls.unseenSince).toEqual([lastWithout, lastWithout]);
    harness.service.shutdown();
  });

  test("create-pending polls fast, transitions to normal on detection, and stores the PR on the task", async () => {
    const harness = createHarness();
    harness.setTask(inProgressTask());
    harness.service.requestMode(target(), "create-pending");

    // A mode request is a user action: the first check is immediate.
    expect(harness.pendingDelays()).toEqual([0]);
    await harness.fireNext();
    // No PR yet: still create-pending at its fast cadence.
    expect(harness.pendingDelays()).toEqual([5_000]);

    harness.setDetect(async () => detection({ url: "https://github.com/org/repo/pull/3" }));
    await harness.fireNext();

    expect(harness.calls.persist).toEqual([
      {
        environmentId: "env-1",
        detection: detection({ url: "https://github.com/org/repo/pull/3" }),
      },
    ]);
    expect(harness.getTask()?.prUrl).toBe("https://github.com/org/repo/pull/3");
    expect(harness.service.snapshot()[0]).toMatchObject({ mode: "normal", prState: "open" });
    expect(harness.pendingDelays()).toEqual([20_000]);
    expect(harness.transitions()).toEqual([
      {
        url: "https://github.com/org/repo/pull/3",
        state: "open",
        previousState: null,
      },
    ]);
  });

  test("publishes CI checks on the same cycle that first discovers a PR", async () => {
    const harness = createHarness();
    harness.setDetect(async (_target, options) =>
      detection({
        url: "https://github.com/org/repo/pull/3",
        checkSummary: options.includeCheckSummary ? { passed: 2, total: 3, pending: 1 } : null,
      }),
    );
    harness.service.requestMode(target(), "create-pending");

    await harness.fireNext();

    expect(harness.service.snapshot()[0]).toMatchObject({
      mode: "normal",
      prUrl: "https://github.com/org/repo/pull/3",
      checkSummary: { passed: 2, total: 3, pending: 1 },
    });
    expect(harness.calls.detectOptions).toEqual([{ includeCheckSummary: true, fresh: true }]);
    expect(harness.pendingDelays()).toEqual([20_000]);
  });

  test("merge-pending reverts to normal after its timeout", async () => {
    const harness = createHarness();
    harness.setDetect(async () => detection());
    harness.service.requestMode(openPr(), "merge-pending");
    await harness.fireNext();
    expect(harness.pendingDelays()).toEqual([1_000]);

    harness.clock.value += (PR_MONITOR_MODE_TIMEOUTS_MS["merge-pending"] ?? 0) + 1;
    await harness.fireNext();

    expect(harness.service.snapshot()[0]?.mode).toBe("normal");
    expect(harness.pendingDelays()).toEqual([20_000]);
  });

  test("create-pending that never finds a PR is retired after its timeout", async () => {
    const harness = createHarness();
    harness.service.requestMode(target(), "create-pending");
    await harness.fireNext();

    harness.clock.value += (PR_MONITOR_MODE_TIMEOUTS_MS["create-pending"] ?? 0) + 1;
    await harness.fireNext();

    expect(harness.service.trackedIds()).toEqual([]);
    expect(harness.removalEvents()).toEqual([{ environmentId: "env-1", removed: true }]);
    // The expiry consumed the wake without running a detection.
    expect(harness.calls.detect).toHaveLength(1);
  });

  test("consecutive errors back the interval off exponentially and cap at five minutes", async () => {
    const harness = createHarness();
    harness.setDetect(async () => {
      throw new Error("gh unavailable");
    });
    harness.service.sync([openPr()]);

    const observed: number[] = [];
    for (let i = 0; i < 6; i++) {
      await harness.fireNext();
      observed.push(harness.pendingDelays()[0]!);
    }
    expect(observed).toEqual([40_000, 80_000, 160_000, 300_000, 300_000, 300_000]);
    expect(harness.service.snapshot()[0]?.consecutiveErrors).toBe(6);

    // A successful detection resets the backoff.
    harness.setDetect(async () => detection());
    await harness.fireNext();
    expect(harness.service.snapshot()[0]?.consecutiveErrors).toBe(0);
    expect(harness.pendingDelays()).toEqual([20_000]);
  });

  test("a merged detection persists, reconciles the kanban task once, and announces once", async () => {
    const harness = createHarness();
    harness.setTask(inProgressTask());
    harness.setDetect(async () => detection({ state: "merged" }));
    harness.service.sync([openPr()]);

    await harness.fireNext();

    expect(harness.calls.persist).toEqual([
      {
        environmentId: "env-1",
        detection: detection({ state: "merged" }),
      },
    ]);
    expect(harness.calls.done).toEqual(["task-1"]);
    expect(harness.calls.comments).toEqual([
      {
        taskId: "task-1",
        text: terminalComment(PR_MERGED_COMMENT),
      },
    ]);
    expect(harness.calls.metadata).toEqual([
      {
        taskId: "task-1",
        updates: {
          prUrl: "https://github.com/org/repo/pull/1",
          prState: "merged",
          prMergeCommented: false,
        },
      },
      {
        taskId: "task-1",
        updates: {
          prUrl: "https://github.com/org/repo/pull/1",
          prState: "merged",
          prMergeCommented: true,
        },
      },
    ]);
    expect(harness.transitions()).toEqual([
      {
        url: "https://github.com/org/repo/pull/1",
        state: "merged",
        previousState: "open",
      },
    ]);

    // The next check confirms the same merged state: no repeated side effects,
    // no second transition.
    await harness.fireNext();
    expect(harness.calls.done).toHaveLength(1);
    expect(harness.calls.comments).toHaveLength(1);
    expect(harness.calls.metadata).toHaveLength(2);
    expect(harness.transitions()).toHaveLength(1);
  });

  for (const status of ["backlog", "review", null] as const) {
    test(`a merged detection moves a ${status ?? "pipeline-located"} task to done`, async () => {
      const harness = createHarness();
      harness.setTask(inProgressTask({ status }));
      harness.setDetect(async () => detection({ state: "merged" }));
      harness.service.sync([openPr()]);

      await harness.fireNext();

      expect(harness.calls.done).toEqual(["task-1"]);
      expect(harness.calls.comments).toEqual([
        { taskId: "task-1", text: terminalComment(PR_MERGED_COMMENT) },
      ]);
    });
  }

  test("a merge marks done tasks and leaves previously closed reopened tasks alone", async () => {
    for (const task of [
      inProgressTask({ status: "done" }),
      inProgressTask({
        status: "backlog",
        prUrl: "https://github.com/org/repo/pull/1",
        prState: "merged",
        prMergeCommented: true,
        prMergeDoneUrl: "https://github.com/org/repo/pull/1",
        comments: [terminalComment(PR_MERGED_COMMENT)],
      }),
    ]) {
      const harness = createHarness();
      harness.setTask(task);
      harness.setDetect(async () => detection({ state: "merged" }));
      harness.service.sync([openPr()]);

      await harness.fireNext();

      expect(harness.calls.done).toEqual(task.status === "done" ? ["task-1"] : []);
    }
  });

  test("a merged replacement PR closes a task an earlier merge closed and the user reopened", async () => {
    const harness = createHarness();
    harness.setTask(
      inProgressTask({
        status: "backlog",
        prUrl: "https://github.com/org/repo/pull/1",
        prState: "merged",
        prMergeCommented: true,
        prMergeDoneUrl: "https://github.com/org/repo/pull/1",
      }),
    );
    harness.setDetect(async () =>
      detection({ url: "https://github.com/org/repo/pull/2", state: "merged" }),
    );
    harness.service.sync([openPr()]);

    await harness.fireNext();

    expect(harness.calls.done).toEqual(["task-1"]);
  });

  test("announces a confirmed merge once while failed persistence is retried", async () => {
    const harness = createHarness();
    harness.setDetect(async () => detection({ state: "merged" }));
    harness.failPersistOnce(new Error("persistence unavailable"));
    harness.service.sync([openPr()]);

    await harness.fireNext();
    expect(harness.transitions()).toHaveLength(1);
    expect(harness.calls.persist).toHaveLength(0);
    expect(harness.service.snapshot()[0]?.consecutiveErrors).toBe(1);

    await harness.fireNext();
    expect(harness.calls.persist).toHaveLength(1);
    expect(harness.transitions()).toHaveLength(1);
    expect(harness.service.snapshot()[0]).toMatchObject({
      prState: "merged",
      consecutiveErrors: 0,
    });
  });

  test("clears pending persistence when detection converges to the stored state", async () => {
    const harness = createHarness();
    let hasMergeConflicts = true;
    harness.setDetect(async () => detection({ hasMergeConflicts }));
    harness.failPersistOnce(new Error("persistence unavailable"));
    harness.service.sync([openPr()]);

    await harness.fireNext();
    hasMergeConflicts = false;
    await harness.fireNext();

    harness.service.sync([target()]);
    expect(harness.service.trackedIds()).toEqual([]);
  });

  test("clears pending persistence after a missing PR is durably removed", async () => {
    const harness = createHarness();
    let exists = true;
    harness.setDetect(async () => (exists ? detection({ hasMergeConflicts: true }) : null));
    harness.failPersistOnce(new Error("persistence unavailable"));
    harness.service.sync([openPr()]);

    await harness.fireNext();
    exists = false;
    await harness.fireNext();

    expect(harness.calls.clear).toEqual(["env-1"]);
    expect(harness.service.trackedIds()).toEqual([]);
  });

  test("a restart does not repost the comment when prMergeCommented is already set", async () => {
    // A fresh service instance simulates a backend restart: the in-memory
    // progress is gone and only the persisted metadata remains.
    const harness = createHarness();
    harness.setTask(
      inProgressTask({
        status: "review",
        prUrl: "https://github.com/org/repo/pull/1",
        prState: "merged",
        prMergeCommented: true,
        comments: [terminalComment(PR_MERGED_COMMENT)],
      }),
    );
    harness.setDetect(async () => detection({ state: "merged" }));
    harness.service.sync([openPr({ prState: "merged" })]);

    await harness.fireNext();

    // An older build recorded the merge without closing the task; the repair closes it.
    expect(harness.calls.done).toEqual(["task-1"]);
    expect(harness.calls.comments).toHaveLength(0);
    expect(harness.calls.metadata).toHaveLength(0);
  });

  test("an existing comment without the flag skips the comment but completes the metadata", async () => {
    const harness = createHarness();
    harness.setTask(
      inProgressTask({
        prUrl: "https://github.com/org/repo/pull/1",
        prState: "closed",
        comments: [terminalComment(PR_CLOSED_COMMENT)],
      }),
    );
    harness.setDetect(async () => detection({ state: "closed" }));
    harness.service.sync([openPr()]);

    await harness.fireNext();

    // Closed PRs never move the task.
    expect(harness.calls.done).toHaveLength(0);
    expect(harness.calls.comments).toHaveLength(0);
    expect(harness.calls.metadata).toEqual([
      {
        taskId: "task-1",
        updates: {
          prUrl: "https://github.com/org/repo/pull/1",
          prState: "closed",
          prMergeCommented: true,
        },
      },
    ]);
  });

  test("a failed reconciliation step retries on the next detection without repeating earlier steps", async () => {
    const harness = createHarness();
    const task = inProgressTask();
    harness.setTask(task);
    harness.setDetect(async () => detection({ state: "merged" }));
    harness.service.sync([openPr()]);

    // First pass: the final metadata write fails after the move, durable PR
    // link, and comment landed.
    const original = harness.calls.metadata;
    let failMetadata = true;
    const service = harness.service as unknown as {
      options: {
        effects: { updateTaskPrMetadata: (taskId: string, updates: object) => Promise<void> };
      };
    };
    const realUpdate = service.options.effects.updateTaskPrMetadata;
    service.options.effects.updateTaskPrMetadata = async (taskId, updates) => {
      if (failMetadata && "prMergeCommented" in updates && updates.prMergeCommented === true) {
        failMetadata = false;
        throw new Error("metadata write failed");
      }
      return realUpdate(taskId, updates);
    };

    await harness.fireNext();
    expect(harness.calls.done).toHaveLength(1);
    expect(harness.calls.comments).toHaveLength(1);
    expect(original).toEqual([
      {
        taskId: "task-1",
        updates: {
          prUrl: "https://github.com/org/repo/pull/1",
          prState: "merged",
          prMergeCommented: false,
        },
      },
    ]);
    expect(harness.warnings).toContainEqual(
      expect.objectContaining({
        event: "monitor.task-reconcile-failed",
        environmentId: "env-1",
        state: "merged",
      }),
    );

    await harness.fireNext();
    expect(harness.calls.done).toHaveLength(1);
    expect(harness.calls.comments).toHaveLength(1);
    expect(original).toEqual([
      {
        taskId: "task-1",
        updates: {
          prUrl: "https://github.com/org/repo/pull/1",
          prState: "merged",
          prMergeCommented: false,
        },
      },
      {
        taskId: "task-1",
        updates: {
          prUrl: "https://github.com/org/repo/pull/1",
          prState: "merged",
          prMergeCommented: true,
        },
      },
    ]);
  });

  test("a replacement PR is reconciled even when the task has a terminal flag for the old PR", async () => {
    const harness = createHarness();
    harness.setTask(
      inProgressTask({
        status: "review",
        prUrl: "https://github.com/org/repo/pull/1",
        prState: "merged",
        prMergeCommented: true,
        comments: [terminalComment(PR_MERGED_COMMENT)],
      }),
    );
    harness.setDetect(async () =>
      detection({
        url: "https://github.com/org/repo/pull/2",
        state: "merged",
      }),
    );
    harness.service.sync([openPr()]);

    await harness.fireNext();

    expect(harness.calls.comments).toEqual([
      {
        taskId: "task-1",
        text: terminalComment(PR_MERGED_COMMENT, "https://github.com/org/repo/pull/2"),
      },
    ]);
    expect(harness.calls.metadata).toEqual([
      {
        taskId: "task-1",
        updates: {
          prUrl: "https://github.com/org/repo/pull/2",
          prState: "merged",
          prMergeCommented: false,
        },
      },
      {
        taskId: "task-1",
        updates: {
          prUrl: "https://github.com/org/repo/pull/2",
          prState: "merged",
          prMergeCommented: true,
        },
      },
    ]);
  });

  test("reconciles an externally confirmed merge before an environment is untracked", async () => {
    const harness = createHarness();
    harness.setTask(inProgressTask());

    await harness.service.reconcileTerminal(openPr(), detection({ state: "merged" }));
    harness.service.untrack("env-1");

    expect(harness.calls.detect).toEqual([]);
    expect(harness.calls.persist).toEqual([]);
    expect(harness.calls.done).toEqual(["task-1"]);
    expect(harness.calls.comments).toEqual([
      {
        taskId: "task-1",
        text: terminalComment(PR_MERGED_COMMENT),
      },
    ]);
    expect(harness.calls.metadata).toEqual([
      {
        taskId: "task-1",
        updates: {
          prUrl: "https://github.com/org/repo/pull/1",
          prState: "merged",
          prMergeCommented: false,
        },
      },
      {
        taskId: "task-1",
        updates: {
          prUrl: "https://github.com/org/repo/pull/1",
          prState: "merged",
          prMergeCommented: true,
        },
      },
    ]);
  });

  test("an externally confirmed merge clears an existing CI summary", async () => {
    const harness = createHarness();
    harness.setDetect(async () => detection({ checkSummary: { passed: 4, total: 4, pending: 0 } }));
    harness.service.sync([openPr()]);
    await harness.fireNext();

    await harness.service.reconcileTerminal(openPr(), detection({ state: "merged" }));

    expect(harness.service.snapshot()[0]).toMatchObject({
      prState: "merged",
      checkSummary: null,
    });
    expect(harness.stateEvents().at(-1)?.state.checkSummary).toBeNull();
  });

  test("serializes external confirmation with an in-flight monitor reconciliation", async () => {
    const harness = createHarness();
    harness.setTask(inProgressTask());
    harness.setDetect(async () => detection({ state: "merged" }));
    const releaseComment = harness.blockNextComment();
    harness.service.sync([openPr()]);

    await harness.fireNext();
    expect(harness.calls.comments).toHaveLength(1);

    const external = harness.service.reconcileTerminal(openPr(), detection({ state: "merged" }));
    await harness.flush();
    expect(harness.calls.comments).toHaveLength(1);

    releaseComment();
    await external;
    expect(harness.calls.comments).toHaveLength(1);
    expect(harness.getTask()?.prMergeCommented).toBe(true);
  });

  test("a crash after pre-linking a replacement does not mistake the old PR comment for the new one", async () => {
    const replacementUrl = "https://github.com/org/repo/pull/2";
    const persistedTask = inProgressTask({
      status: "review",
      prUrl: "https://github.com/org/repo/pull/1",
      prState: "merged",
      prMergeCommented: true,
      comments: [terminalComment(PR_MERGED_COMMENT)],
    });
    const first = createHarness();
    first.setTask(persistedTask);
    first.setDetect(async () =>
      detection({
        url: replacementUrl,
        state: "merged",
      }),
    );
    const firstInternals = first.service as unknown as {
      options: {
        effects: {
          addTaskComment: (taskId: string, text: string) => Promise<void>;
        };
      };
    };
    firstInternals.options.effects.addTaskComment = async () => {
      throw new Error("process stopped before comment append");
    };
    first.service.sync([openPr()]);

    await first.fireNext();

    expect(persistedTask).toMatchObject({
      prUrl: replacementUrl,
      prState: "merged",
      prMergeCommented: false,
      comments: [terminalComment(PR_MERGED_COMMENT)],
    });
    first.service.shutdown();

    // A new service has only the durable task state. The predecessor's
    // URL-specific comment must not satisfy the replacement's marker.
    const restarted = createHarness();
    restarted.setTask(persistedTask);
    restarted.setDetect(async () =>
      detection({
        url: replacementUrl,
        state: "merged",
      }),
    );
    restarted.service.sync([
      openPr({
        prUrl: replacementUrl,
        prState: "merged",
      }),
    ]);

    await restarted.fireNext();

    expect(restarted.calls.comments).toEqual([
      {
        taskId: "task-1",
        text: terminalComment(PR_MERGED_COMMENT, replacementUrl),
      },
    ]);
    expect(persistedTask).toMatchObject({
      prUrl: replacementUrl,
      prState: "merged",
      prMergeCommented: true,
      comments: [
        terminalComment(PR_MERGED_COMMENT),
        terminalComment(PR_MERGED_COMMENT, replacementUrl),
      ],
    });
  });

  test("a discovered PR remains tracked and retries when its first persistence attempt fails", async () => {
    const harness = createHarness();
    harness.setDetect(async () => detection());
    harness.failPersistOnce(new Error("storage unavailable"));
    harness.service.probe(target());

    await harness.fireNext();

    expect(harness.service.trackedIds()).toEqual(["env-1"]);
    expect(harness.service.snapshot()[0]).toMatchObject({
      mode: "normal",
      prUrl: null,
      consecutiveErrors: 1,
    });
    expect(harness.pendingDelays()).toEqual([40_000]);

    await harness.fireNext();

    expect(harness.calls.persist).toHaveLength(1);
    expect(harness.service.snapshot()[0]).toMatchObject({
      mode: "normal",
      prUrl: "https://github.com/org/repo/pull/1",
      consecutiveErrors: 0,
    });
  });

  test("a failed provisional persistence is retired if the PR disappears before retry", async () => {
    const harness = createHarness();
    let exists = true;
    harness.setDetect(async () => (exists ? detection() : null));
    harness.failPersistOnce(new Error("storage unavailable"));
    harness.service.probe(target());

    await harness.fireNext();
    expect(harness.service.trackedIds()).toEqual(["env-1"]);

    exists = false;
    await harness.fireNext();

    expect(harness.service.trackedIds()).toEqual([]);
    expect(harness.calls.persist).toHaveLength(0);
  });

  test("create-pending stays pending until a discovered PR is durably stored", async () => {
    const harness = createHarness();
    harness.setDetect(async () => detection());
    harness.failPersistOnce(new Error("storage unavailable"));
    harness.service.requestMode(target(), "create-pending");

    await harness.fireNext();

    expect(harness.service.snapshot()[0]).toMatchObject({
      mode: "create-pending",
      prUrl: null,
      consecutiveErrors: 1,
    });
    expect(harness.pendingDelays()).toEqual([10_000]);

    await harness.fireNext();

    expect(harness.service.snapshot()[0]).toMatchObject({
      mode: "normal",
      prUrl: "https://github.com/org/repo/pull/1",
      consecutiveErrors: 0,
    });
  });

  test("create-pending retries linking the discovered PR to its task", async () => {
    const harness = createHarness();
    harness.setTask(inProgressTask());
    harness.setDetect(async () => detection());
    harness.failTaskLookupOnce(new Error("task storage unavailable"));
    harness.service.requestMode(target(), "create-pending");

    await harness.fireNext();
    expect(harness.service.snapshot()[0]?.mode).toBe("create-pending");
    expect(harness.calls.metadata).toHaveLength(0);

    await harness.fireNext();
    expect(harness.service.snapshot()[0]?.mode).toBe("normal");
    expect(harness.calls.metadata).toEqual([
      {
        taskId: "task-1",
        updates: {
          prUrl: "https://github.com/org/repo/pull/1",
          prState: "open",
          prMergeCommented: false,
        },
      },
    ]);
  });

  test("merge-pending remains durable until a terminal PR state is persisted", async () => {
    const harness = createHarness();
    harness.setDetect(async () => detection({ state: "merged" }));
    harness.failPersistOnce(new Error("storage unavailable"));
    harness.service.requestMode(openPr(), "merge-pending");

    await harness.fireNext();
    expect(harness.service.snapshot()[0]).toMatchObject({
      mode: "merge-pending",
      prState: "open",
    });

    await harness.fireNext();
    expect(harness.service.snapshot()[0]).toMatchObject({
      mode: "normal",
      prState: "merged",
    });
  });

  test("not-found clears an open PR and retires the entry, but preserves a terminal reading", async () => {
    const harness = createHarness();
    harness.setDetect(async () => null);
    harness.service.sync([openPr()]);

    await harness.fireNext();
    expect(harness.calls.clear).toEqual(["env-1"]);
    expect(harness.service.trackedIds()).toEqual([]);
    expect(harness.removalEvents()).toHaveLength(1);

    // Terminal states survive the branch deletion that follows a merge.
    harness.service.sync([openPr({ environmentId: "env-2", prState: "merged" })]);
    await harness.fireNext();
    expect(harness.calls.clear).toEqual(["env-1"]);
    expect(harness.service.trackedIds()).toEqual(["env-2"]);
    expect(harness.service.snapshot()[0]?.prState).toBe("merged");
  });

  test("a failed clear stays tracked and retries until removal is durable", async () => {
    const harness = createHarness();
    harness.setDetect(async () => null);
    harness.failClearOnce(new Error("storage unavailable"));
    harness.service.sync([openPr()]);

    await harness.fireNext();
    expect(harness.calls.clear).toEqual([]);
    expect(harness.service.trackedIds()).toEqual(["env-1"]);
    expect(harness.service.snapshot()[0]?.consecutiveErrors).toBe(1);

    await harness.fireNext();
    expect(harness.calls.clear).toEqual(["env-1"]);
    expect(harness.service.trackedIds()).toEqual([]);
  });

  test("a replacement open PR replaces terminal task metadata and resets comment idempotency", async () => {
    const harness = createHarness();
    harness.setTask(
      inProgressTask({
        status: "review",
        prUrl: "https://github.com/org/repo/pull/1",
        prState: "merged",
        prMergeCommented: true,
        comments: [terminalComment(PR_MERGED_COMMENT)],
      }),
    );
    harness.setDetect(async () =>
      detection({
        url: "https://github.com/org/repo/pull/2",
        state: "open",
      }),
    );
    harness.service.requestMode(target(), "create-pending");

    await harness.fireNext();

    expect(harness.getTask()).toMatchObject({
      prUrl: "https://github.com/org/repo/pull/2",
      prState: "open",
      prMergeCommented: false,
    });
    expect(harness.calls.metadata).toEqual([
      {
        taskId: "task-1",
        updates: {
          prUrl: "https://github.com/org/repo/pull/2",
          prState: "open",
          prMergeCommented: false,
        },
      },
    ]);
  });

  test("normal monitoring repairs stale task metadata for an already-persisted replacement PR", async () => {
    const harness = createHarness();
    harness.setTask(
      inProgressTask({
        status: "review",
        prUrl: "https://github.com/org/repo/pull/1",
        prState: "merged",
        prMergeCommented: true,
        comments: [terminalComment(PR_MERGED_COMMENT)],
      }),
    );
    harness.setDetect(async () =>
      detection({
        url: "https://github.com/org/repo/pull/2",
        state: "open",
      }),
    );
    harness.service.sync([
      openPr({
        prUrl: "https://github.com/org/repo/pull/2",
      }),
    ]);

    await harness.fireNext();

    expect(harness.getTask()).toMatchObject({
      prUrl: "https://github.com/org/repo/pull/2",
      prState: "open",
      prMergeCommented: false,
    });
  });

  test("probe discovers an agent-created PR and promotes it into the monitored set", async () => {
    const harness = createHarness();
    harness.setDetect(async () => detection());
    harness.service.probe(target());

    expect(harness.pendingDelays()).toEqual([0]);
    await harness.fireNext();

    expect(harness.calls.persist).toHaveLength(1);
    expect(harness.service.trackedIds()).toEqual(["env-1"]);
    expect(harness.pendingDelays()).toEqual([20_000]);
    expect(harness.transitions()).toEqual([
      {
        url: "https://github.com/org/repo/pull/1",
        state: "open",
        previousState: null,
      },
    ]);
  });

  test("a probe that finds nothing vanishes without a trace", async () => {
    const harness = createHarness();
    harness.setDetect(async () => null);
    harness.service.probe(target());

    await harness.fireNext();

    expect(harness.service.trackedIds()).toEqual([]);
    expect(harness.emitted).toEqual([]);
  });

  test("an environment that awaits its pull request is watched, and clients hear of it once found", async () => {
    const harness = createHarness();
    harness.setDetect(async () => null);
    const awaiting = target({ awaitingPr: true });
    harness.service.sync([awaiting]);
    expect(harness.service.observationPolicy("env-1")).toBe("awaiting-pr");
    expect(harness.pendingDelays()).toEqual([60_000]);
    await harness.fireNext();
    // An agent's turn end and another reconciliation leave the search in place.
    harness.service.probe(target());
    await harness.fireNext();
    harness.service.sync([awaiting]);
    expect(harness.emitted).toEqual([]);
    expect(harness.pendingDelays()).toEqual([60_000]);

    harness.setDetect(async () => detection());
    await harness.fireNext();
    expect(harness.calls.persist).toHaveLength(1);
    expect(harness.transitions()).toHaveLength(1);
    expect(harness.service.observationPolicy("env-1")).toBe("open");
  });

  test("the search ends with its reason, and outlives a pending intent", async () => {
    const harness = createHarness();
    harness.setDetect(async () => null);
    harness.service.sync([target({ awaitingPr: true })]);
    // A client or a workflow asks for one check: announced, and then withdrawn again.
    harness.service.requestMode(target(), "normal");
    await harness.fireNext();
    expect(harness.service.revisionedSnapshot().entries).toEqual([]);
    expect(harness.service.observationPolicy("env-1")).toBe("awaiting-pr");

    harness.service.requestMode(target(), "create-pending");
    expect(harness.service.observationPolicy("env-1")).toBe("create-pending");
    harness.service.requestMode(target(), "normal");
    await harness.fireNext();
    expect(harness.service.observationPolicy("env-1")).toBe("awaiting-pr");
    expect(harness.service.revisionedSnapshot().entries).toEqual([]);

    // The pipeline runs again and records its own pull request.
    harness.service.sync([target()]);
    expect(harness.service.trackedIds()).toEqual([]);
    expect(harness.pendingDelays()).toEqual([]);
  });

  test("a target change does not announce a provisional probe that finds nothing", async () => {
    const harness = createHarness();
    let resolveFirst!: (value: PrDetection | null) => void;
    let detections = 0;
    harness.setDetect(async () => {
      detections += 1;
      if (detections === 1) {
        return await new Promise<PrDetection | null>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return null;
    });
    harness.service.probe(target());
    await harness.fireNext();

    harness.service.sync([target({ branch: "feature/renamed" })]);
    expect(harness.emitted).toEqual([]);

    resolveFirst(null);
    await harness.flush();
    expect(harness.pendingDelays()).toEqual([0]);
    await harness.fireNext();

    expect(harness.service.trackedIds()).toEqual([]);
    expect(harness.emitted).toEqual([]);
  });

  test("probe of a monitored environment runs an immediate check instead of duplicating the entry", async () => {
    const harness = createHarness();
    harness.setDetect(async () => detection());
    harness.service.sync([openPr()]);
    expect(harness.pendingDelays()).toEqual([20_000]);

    harness.service.probe(openPr());
    expect(harness.pendingDelays()).toEqual([0]);
    await harness.fireNext();
    expect(harness.service.trackedIds()).toEqual(["env-1"]);
  });

  test("a check requested while detection is in flight runs immediately after it settles", async () => {
    const harness = createHarness();
    let resolveFirst!: (value: PrDetection | null) => void;
    let detections = 0;
    harness.setDetect(async () => {
      detections += 1;
      if (detections === 1) {
        return await new Promise<PrDetection | null>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return detection();
    });
    harness.service.sync([openPr()]);

    await harness.fireNext();
    expect(detections).toBe(1);

    harness.service.requestCheck("env-1");
    await harness.fireNext();
    expect(detections).toBe(1);

    resolveFirst(detection());
    await harness.flush();
    expect(harness.pendingDelays()).toEqual([0]);

    await harness.fireNext();
    expect(detections).toBe(2);
  });

  test("a stale in-flight result cannot mutate an entry that was untracked and recreated", async () => {
    const harness = createHarness();
    let resolveDetection!: (value: PrDetection | null) => void;
    harness.setDetect(
      async () =>
        await new Promise<PrDetection | null>((resolve) => {
          resolveDetection = resolve;
        }),
    );
    harness.service.sync([openPr()]);

    await harness.fireNext();
    harness.service.untrack("env-1");
    harness.service.sync([
      openPr({
        prUrl: "https://github.com/org/repo/pull/2",
        prState: "open",
      }),
    ]);

    resolveDetection(detection({ state: "merged" }));
    await harness.flush();

    expect(harness.calls.persist).toHaveLength(0);
    expect(harness.service.snapshot()).toEqual([
      expect.objectContaining({
        prUrl: "https://github.com/org/repo/pull/2",
        prState: "open",
      }),
    ]);
  });

  test("a result for an old target is discarded when sync changes the branch in flight", async () => {
    const harness = createHarness();
    let resolveDetection!: (value: PrDetection | null) => void;
    harness.setDetect(
      async () =>
        await new Promise<PrDetection | null>((resolve) => {
          resolveDetection = resolve;
        }),
    );
    harness.service.sync([openPr()]);

    await harness.fireNext();
    harness.service.sync([
      openPr({
        branch: "feature/replacement",
        prUrl: "https://github.com/org/repo/pull/2",
      }),
    ]);
    resolveDetection(detection({ state: "merged" }));
    await harness.flush();

    expect(harness.calls.persist).toHaveLength(0);
    expect(harness.service.snapshot()[0]).toMatchObject({
      prUrl: "https://github.com/org/repo/pull/2",
      prState: "open",
    });
    expect(harness.pendingDelays()).toEqual([0]);
  });

  test("repeated real state transitions are each announced once", async () => {
    const harness = createHarness();
    harness.setTask(inProgressTask());
    let state: PrDetection["state"] = "closed";
    harness.setDetect(async () => detection({ state }));
    harness.service.sync([openPr()]);

    await harness.fireNext();
    state = "open";
    await harness.fireNext();
    state = "closed";
    await harness.fireNext();

    expect(harness.transitions().map((transition) => transition.state)).toEqual([
      "closed",
      "open",
      "closed",
    ]);
    expect(harness.calls.comments).toEqual([
      { taskId: "task-1", text: terminalComment(PR_CLOSED_COMMENT) },
      { taskId: "task-1", text: terminalComment(PR_CLOSED_COMMENT) },
    ]);
  });

  test("pausing during persistence prevents stale completion side effects and rescheduling", async () => {
    const harness = createHarness();
    harness.setTask(inProgressTask());
    harness.setDetect(async () => detection({ state: "merged" }));
    let releasePersist!: () => void;
    const internals = harness.service as unknown as {
      options: {
        effects: {
          persistPr: (environmentId: string, detection: PrDetection) => Promise<void>;
        };
      };
    };
    internals.options.effects.persistPr = async () => {
      await new Promise<void>((resolve) => {
        releasePersist = resolve;
      });
    };
    harness.service.sync([openPr()]);

    await harness.fireNext();
    harness.service.pause("env-1");
    releasePersist();
    await harness.flush();

    expect(harness.calls.done).toEqual([]);
    expect(harness.calls.comments).toEqual([]);
    expect(harness.transitions()).toEqual([]);
    expect(harness.pendingDelays()).toEqual([]);
    expect(harness.service.snapshot()[0]).toMatchObject({ prState: "open" });

    // Storage may already contain the successful write even though the paused
    // generation could not publish it. Resuming from that authoritative
    // snapshot must still announce the transition exactly once.
    harness.service.sync([openPr({ prState: "merged" })]);
    await harness.fireNext();
    await harness.fireNext();

    expect(harness.transitions()).toEqual([
      {
        url: "https://github.com/org/repo/pull/1",
        state: "merged",
        previousState: "open",
      },
    ]);
  });

  test("pausing after a task comment lands does not append it again on resume", async () => {
    const harness = createHarness();
    harness.setTask(inProgressTask());
    harness.setDetect(async () => detection({ state: "merged" }));
    let releaseComment!: () => void;
    const internals = harness.service as unknown as {
      options: {
        effects: {
          addTaskComment: (taskId: string, text: string) => Promise<void>;
        };
      };
    };
    const realAddTaskComment = internals.options.effects.addTaskComment;
    internals.options.effects.addTaskComment = async (taskId, text) => {
      await realAddTaskComment(taskId, text);
      await new Promise<void>((resolve) => {
        releaseComment = resolve;
      });
    };
    harness.service.sync([openPr()]);

    await harness.fireNext();
    expect(harness.calls.comments).toEqual([
      { taskId: "task-1", text: terminalComment(PR_MERGED_COMMENT) },
    ]);

    harness.service.pause("env-1");
    releaseComment();
    await harness.flush();
    expect(harness.calls.metadata).toEqual([
      {
        taskId: "task-1",
        updates: {
          prUrl: "https://github.com/org/repo/pull/1",
          prState: "merged",
          prMergeCommented: false,
        },
      },
    ]);

    harness.service.sync([openPr({ prState: "merged" })]);
    await harness.fireNext();

    expect(harness.calls.comments).toEqual([
      { taskId: "task-1", text: terminalComment(PR_MERGED_COMMENT) },
    ]);
    expect(harness.calls.metadata).toEqual([
      {
        taskId: "task-1",
        updates: {
          prUrl: "https://github.com/org/repo/pull/1",
          prState: "merged",
          prMergeCommented: false,
        },
      },
      {
        taskId: "task-1",
        updates: {
          prUrl: "https://github.com/org/repo/pull/1",
          prState: "merged",
          prMergeCommented: true,
        },
      },
    ]);
    expect(harness.transitions()).toEqual([
      {
        url: "https://github.com/org/repo/pull/1",
        state: "merged",
        previousState: "open",
      },
    ]);
  });

  test("shutdown during persistence cannot resurrect state or run reconciliation", async () => {
    const harness = createHarness();
    harness.setTask(inProgressTask());
    harness.setDetect(async () => detection({ state: "merged" }));
    let releasePersist!: () => void;
    const internals = harness.service as unknown as {
      options: {
        effects: {
          persistPr: (environmentId: string, detection: PrDetection) => Promise<void>;
        };
      };
    };
    internals.options.effects.persistPr = async () => {
      await new Promise<void>((resolve) => {
        releasePersist = resolve;
      });
    };
    harness.service.sync([openPr()]);

    await harness.fireNext();
    harness.service.shutdown();
    releasePersist();
    await harness.flush();

    expect(harness.service.trackedIds()).toEqual([]);
    expect(harness.calls.done).toEqual([]);
    expect(harness.calls.comments).toEqual([]);
    expect(harness.pendingDelays()).toEqual([]);
  });

  test("throwing event and warning sinks do not stop scheduling", async () => {
    const harness = createHarness();
    const internals = harness.service as unknown as {
      options: {
        emit: () => never;
        onWarning: () => never;
      };
    };
    internals.options.emit = () => {
      throw new Error("event sink failed");
    };
    internals.options.onWarning = () => {
      throw new Error("logger failed");
    };
    harness.setDetect(async () => {
      throw new Error("gh unavailable");
    });

    expect(() => harness.service.sync([openPr()])).not.toThrow();
    await harness.fireNext();

    expect(harness.service.trackedIds()).toEqual(["env-1"]);
    expect(harness.pendingDelays()).toEqual([40_000]);
  });

  test("pause stops the timers but keeps the snapshot; untrack announces removal", () => {
    const harness = createHarness();
    harness.service.sync([openPr()]);

    harness.service.pause("env-1");
    expect(harness.pendingDelays()).toEqual([]);
    expect(harness.service.snapshot()).toHaveLength(1);

    harness.service.untrack("env-1");
    expect(harness.service.snapshot()).toHaveLength(0);
    expect(harness.removalEvents()).toHaveLength(1);
  });

  test.each(["open", "merged"] as const)(
    "pause publishes lost confirmation and resume waits for a check that reports %s",
    async (state) => {
      const harness = createHarness();
      harness.service.sync([openPr({ kind: "container", containerId: "container-1" })]);
      harness.setDetect(async () => detection({ mergeability: "clean" }));
      await harness.fireNext();
      expect(harness.service.snapshot()[0]?.lastSuccessfulCheckAt).toBeTruthy();

      harness.service.pause("env-1");
      expect(harness.service.snapshot()[0]?.lastSuccessfulCheckAt).toBeNull();
      expect(harness.stateEvents().at(-1)?.state.lastSuccessfulCheckAt).toBeNull();
      const revision = harness.service.revisionedSnapshot().revision;
      harness.service.pause("env-1");
      expect(harness.service.revisionedSnapshot().revision).toBe(revision);

      harness.service.sync([openPr({ kind: "container", containerId: "container-1" })]);
      expect(harness.service.snapshot()[0]?.lastSuccessfulCheckAt).toBeNull();
      harness.setDetect(async () => {
        throw new Error("credential expired while stopped");
      });
      await harness.fireNext();
      expect(harness.service.snapshot()[0]).toMatchObject({
        lastSuccessfulCheckAt: null,
        consecutiveErrors: 1,
      });
      harness.setDetect(async () => detection({ state, mergeability: "blocked" }));
      await harness.fireNext();
      expect(harness.service.snapshot()[0]).toMatchObject({
        prState: state,
        lastSuccessfulCheckAt: expect.any(String),
      });
      expect(harness.calls.persist.at(-1)?.detection.mergeability).toBe("blocked");
      harness.service.shutdown();
    },
  );

  test("a paused entry resumes polling when sync sees the environment ready again", () => {
    const harness = createHarness();
    harness.service.sync([openPr()]);
    harness.service.pause("env-1");

    harness.service.sync([openPr()]);
    expect(harness.pendingDelays()).toEqual([20_000]);
  });

  test("an unready mode request starts polling when sync later sees it ready", () => {
    const harness = createHarness();
    harness.service.requestMode(target({ ready: false }), "create-pending");
    expect(harness.pendingDelays()).toEqual([]);

    harness.service.sync([target({ ready: true })]);
    expect(harness.service.snapshot()[0]?.mode).toBe("create-pending");
    expect(harness.pendingDelays()).toEqual([5_000]);
  });

  test("requestCheck is a no-op for unmonitored or paused environments", () => {
    const harness = createHarness();
    harness.service.requestCheck("env-unknown");
    expect(harness.pendingDelays()).toEqual([]);

    harness.service.sync([openPr()]);
    harness.service.pause("env-1");
    harness.service.requestCheck("env-1");
    expect(harness.pendingDelays()).toEqual([]);
  });

  test("shutdown cancels every timer and clears the set", () => {
    const harness = createHarness();
    harness.service.sync([openPr(), openPr({ environmentId: "env-2" })]);
    harness.service.shutdown();
    expect(harness.pendingDelays()).toEqual([]);
    expect(harness.service.trackedIds()).toEqual([]);
  });

  test("uneventful checks do not emit; snapshot still reflects the latest check time", async () => {
    const harness = createHarness();
    harness.setDetect(async () => detection());
    harness.service.sync([openPr()]);
    const eventsAfterTracking = harness.stateEvents().length;

    // The first answered check is announced once, so clients can tell a
    // reading confirmed by this backend from a restored one.
    await harness.fireNext();
    expect(harness.stateEvents()).toHaveLength(eventsAfterTracking + 1);
    expect(harness.stateEvents().at(-1)?.state.lastSuccessfulCheckAt).toBe(
      new Date(harness.clock.value).toISOString(),
    );

    await harness.fireNext();
    await harness.fireNext();

    expect(harness.stateEvents()).toHaveLength(eventsAfterTracking + 1);
    expect(harness.service.snapshot()[0]?.lastCheckAt).toBe(
      new Date(harness.clock.value).toISOString(),
    );
  });
});
