import { describe, expect, mock, spyOn, test } from "bun:test";
import { BackendRuntime } from "../backend-runtime.js";
import type { CommandContext } from "../commands/context.js";
import { deferred, flushMicrotasks, ManualTime } from "../recurring/test-support.js";
import type { StorageService } from "../storage/service.js";
import type { Environment } from "../models.js";
import { TmuxBackend } from "./backend.js";
import { TmuxSession } from "./session-manager.js";

describe("tmux runtime shutdown", () => {
  test("pending reconciliation cannot admit polls after shutdown", async () => {
    const time = new ManualTime();
    const readState = mock(async () => "idle");
    const runtime = new BackendRuntime({
      emit: () => undefined,
      tmux: {
        claudeStatePolls: {
          readState,
          schedule: (callback, ms) => time.setInterval(callback, ms),
          cancel: (timer) => time.clear(timer),
        },
      },
    });
    const environments = deferred<Environment[]>();
    const loadEnvironments = mock(() => environments.promise);
    const context = {
      runtime,
      storage: { readEnvironmentsSnapshot: loadEnvironments } as unknown as StorageService,
    } as CommandContext;
    try {
      runtime.tmux.claudeStatePolls.start("existing", context);
      expect(time.pendingTimers).toBe(1);
      const pending = runtime.tmux.claudeStatePolls.reconcile(context);
      expect(loadEnvironments).toHaveBeenCalledTimes(1);
      runtime.shutdown();
      environments.resolve([{ id: "env", containerId: "late", status: "running" } as Environment]);
      await pending;
      runtime.tmux.claudeStatePolls.start("direct", context);
      await runtime.tmux.claudeStatePolls.reconcile(context);
      await time.advance(60_000);
      expect(runtime.tmux.claudeStatePolls.status().containers).toBe(0);
      expect(time.pendingTimers).toBe(0);
      // Only the existing poll's initial read ran, before shutdown.
      expect(readState).toHaveBeenCalledTimes(1);
      expect(loadEnvironments).toHaveBeenCalledTimes(1);
    } finally {
      runtime.shutdown();
    }
  });

  for (const phase of ["scheduled", "capturing", "starting"] as const) {
    test(`shutdown detaches interactive panes while ${phase} without reviving snapshot timers`, async () => {
      const time = new ManualTime();
      const emit = mock(() => undefined);
      const runtime = new BackendRuntime({
        emit,
        tmux: {
          interactiveTerminals: {
            schedule: (callback, ms) => time.setTimeout(callback, ms),
            cancel: (timer) => time.clear(timer),
          },
        },
      });
      const session = new TmuxSession("env", "tab", TmuxBackend.local("/tmp"), "/tmp");
      spyOn(session, "resize").mockResolvedValue(undefined);
      const capture = spyOn(session, "capturePane").mockResolvedValue("pane\n");
      const late = deferred<string>();
      if (phase === "starting") capture.mockImplementation(() => late.promise);
      const context = { runtime, emit } as unknown as CommandContext;
      const id = runtime.tmux.interactiveTerminals.create(session, 80, 24);
      try {
        const starting = runtime.tmux.interactiveTerminals.start(id, context);
        await flushMicrotasks();
        if (phase !== "starting") {
          await starting;
          expect(time.pendingTimers).toBe(1);
        }
        if (phase === "capturing") {
          capture.mockImplementation(() => late.promise);
          await time.advance(250);
        }
        const reads = capture.mock.calls.length;
        const frames = emit.mock.calls.length;
        runtime.shutdown();
        late.resolve("late pane\n");
        await starting;
        await flushMicrotasks();
        await time.advance(10_000);
        expect(time.pendingTimers).toBe(0);
        expect(capture).toHaveBeenCalledTimes(reads);
        expect(emit).toHaveBeenCalledTimes(frames);
        await expect(runtime.tmux.interactiveTerminals.resize(id, 90, 30)).rejects.toThrow(
          "not found",
        );
      } finally {
        runtime.shutdown();
      }
    });
  }
});

describe("tmux completion attention across tabs and restart", () => {
  async function fixture() {
    const { promises: fs } = await import("node:fs");
    const os = await import("node:os");
    const { StorageService } = await import("../storage/service.js");
    const { graphEnvironmentFixture } = await import("../graph/run-test-support.js");
    const root = await fs.mkdtemp(`${os.tmpdir()}/tmux-attention-`);
    const storage = new StorageService(root);
    await storage.init();
    await storage.addEnvironment(graphEnvironmentFixture());
    const runtime = new BackendRuntime({ emit: () => undefined });
    const context = { storage, runtime } as unknown as CommandContext;
    return { storage, runtime, context, root, fs, StorageService };
  }

  test("one tab succeeds while another works, then the sibling stops quietly", async () => {
    const { storage, runtime, context, root, fs } = await fixture();
    const activity = spyOn(runtime.tmux.sessions, "activityState").mockReturnValue("working");
    try {
      await runtime.tmux.persistEnvironmentActivity(context, "e1");
      await runtime.tmux.noteTurnFinished(context, "e1", "tab-a");
      expect(await storage.getEnvironment("e1")).toMatchObject({
        agentActivityState: "working",
        hasUnreadWork: true,
        unreadReason: "agent_finished",
        unreadSessionKeys: ["env-e1:tab-a"],
      });
      activity.mockReturnValue("idle");
      await runtime.tmux.persistEnvironmentActivity(context, "e1");
      expect(await storage.getEnvironment("e1")).toMatchObject({
        agentActivityState: "idle",
        hasUnreadWork: true,
        unreadReason: "agent_finished",
      });
    } finally {
      activity.mockRestore();
      runtime.shutdown();
      storage.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  test("each finished turn names its own tab, and one that could not be stored rings later", async () => {
    const { storage, runtime, context, root, fs } = await fixture();
    const activity = spyOn(runtime.tmux.sessions, "activityState").mockReturnValue("working");
    const events: { tabId?: string; reason: string }[] = [];
    const notify = spyOn(
      (
        storage as unknown as {
          context: { changes: { notifyEnvironmentAttention: (event: never) => void } };
        }
      ).context.changes,
      "notifyEnvironmentAttention",
    ).mockImplementation((event: never) => void events.push(event));
    try {
      await runtime.tmux.persistEnvironmentActivity(context, "e1");
      await runtime.tmux.noteTurnFinished(context, "e1", "tab-a");
      activity.mockReturnValue("idle");
      const write = spyOn(storage, "recordEnvironmentSessionCompletion").mockRejectedValueOnce(
        new Error("disk full"),
      );
      await runtime.tmux.noteTurnFinished(context, "e1", "tab-b");
      expect((await storage.getEnvironment("e1"))!.unreadSessionKeys).toEqual(["env-e1:tab-a"]);
      await runtime.tmux.persistEnvironmentActivity(context, "e1");
      write.mockRestore();
      const finished = (await storage.getEnvironment("e1"))!;
      expect(finished.unreadSessionKeys).toEqual(["env-e1:tab-a", "env-e1:tab-b"]);
      // No tab-less entry beside them, which would open the wrong place.
      expect(finished).not.toHaveProperty("unreadEnvironmentReason");
      expect(events).toMatchObject([{ reason: "agent_finished", tabId: "tab-a" }]);
    } finally {
      notify.mockRestore();
      activity.mockRestore();
      runtime.shutdown();
      storage.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  test("failure drained after reattach stays deduplicated after another storage restart", async () => {
    const { storage, runtime, context, root, fs, StorageService } = await fixture();
    const activity = spyOn(runtime.tmux.sessions, "activityState").mockReturnValue("idle");
    let restarted: InstanceType<typeof StorageService> | undefined;
    try {
      await storage.setEnvironmentAgentActivity(
        "e1",
        "working",
        new Date().toISOString(),
        "claude-tmux",
      );
      await runtime.tmux.persistEnvironmentActivity(context, "e1");
      await runtime.tmux.noteTurnFailed(context, "e1", "claude-tmux:session:failure");
      expect(await storage.getEnvironment("e1")).toMatchObject({
        agentActivityState: "idle",
        hasUnreadWork: true,
        unreadReason: "agent_failed",
      });
      await storage.setEnvironmentUnread("e1", false);
      restarted = new StorageService(root);
      await restarted.init();
      await runtime.tmux.noteTurnFailed(
        { ...context, storage: restarted },
        "e1",
        "claude-tmux:session:failure",
      );
      expect((await restarted.getEnvironment("e1"))!.hasUnreadWork).toBe(false);
    } finally {
      activity.mockRestore();
      runtime.shutdown();
      restarted?.close();
      storage.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  test("a failed turn names its tab, and a tab-less failure keeps its own time", async () => {
    const { storage, runtime, context, root, fs } = await fixture();
    const activity = spyOn(runtime.tmux.sessions, "activityState").mockReturnValue("idle");
    try {
      await runtime.tmux.noteTurnFailed(context, "e1", "claude-tmux:s:1", "tab-a");
      const failed = await storage.getEnvironment("e1");
      expect(failed).toMatchObject({
        hasUnreadWork: true,
        unreadReason: "agent_failed",
        unreadSessionKeys: ["env-e1:tab-a"],
      });
      expect(failed).not.toHaveProperty("unreadEnvironmentReason");
      // Viewing that tab acknowledges it, as a session result.
      await storage.setEnvironmentUnread("e1", false, failed!.lastActivityAt!, ["env-e1:tab-a"]);
      expect((await storage.getEnvironment("e1"))!.hasUnreadWork).toBe(false);

      await runtime.tmux.noteTurnFailed(context, "e1", "claude-tmux:s:2");
      const first = (await storage.getEnvironment("e1"))!;
      expect(first.unreadEnvironmentReason).toBe("agent_failed");
      expect(first.unreadEnvironmentFailureAt).toBe(first.lastActivityAt);
      // A later success keeps the failure and its time; a later failure moves it.
      await storage.recordEnvironmentSessionCompletion("e1", new Date().toISOString());
      expect((await storage.getEnvironment("e1"))!.unreadEnvironmentFailureAt).toBe(
        first.unreadEnvironmentFailureAt,
      );
      await runtime.tmux.noteTurnFailed(context, "e1", "claude-tmux:s:3");
      const second = (await storage.getEnvironment("e1"))!;
      expect(second.unreadEnvironmentFailureAt).not.toBe(first.unreadEnvironmentFailureAt);
      await storage.setEnvironmentUnread("e1", false);
      expect(await storage.getEnvironment("e1")).not.toHaveProperty("unreadEnvironmentFailureAt");
    } finally {
      activity.mockRestore();
      runtime.shutdown();
      storage.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  test("waiting tabs are recorded beside a working sibling and on every prompt change", async () => {
    const { storage, runtime, context, root, fs } = await fixture();
    const activity = spyOn(runtime.tmux.sessions, "activityState").mockReturnValue("working");
    const waiting = spyOn(runtime.tmux.sessions, "waitingTabs").mockReturnValue([
      { tabId: "a", since: "2026-12-18T10:00:00.000Z" },
    ]);
    const changes: unknown[] = [];
    const announce = spyOn(
      (storage as unknown as { context: { changes: { announce: (...args: unknown[]) => void } } })
        .context.changes,
      "announce",
    ).mockImplementation((...args: unknown[]) => void changes.push(args));
    try {
      await runtime.tmux.persistEnvironmentActivity(context, "e1");
      expect(await storage.getEnvironment("e1")).toMatchObject({
        agentActivityState: "working",
        waitingTmuxTabs: [{ tabId: "a", since: "2026-12-18T10:00:00.000Z" }],
      });
      // A second prompt beside the first leaves the aggregate unchanged.
      activity.mockReturnValue("waiting");
      await runtime.tmux.persistEnvironmentActivity(context, "e1");
      changes.length = 0;
      waiting.mockReturnValue([
        { tabId: "a", since: "2026-12-18T10:00:00.000Z" },
        { tabId: "b", since: "2026-12-18T10:01:00.000Z" },
      ]);
      await runtime.tmux.persistEnvironmentActivity(context, "e1");
      expect((await storage.getEnvironment("e1"))!.waitingTmuxTabs).toHaveLength(2);
      expect(changes).toContainEqual(["environment", "e1", expect.anything()]);
      // Unchanged tabs write and announce nothing.
      changes.length = 0;
      await runtime.tmux.persistEnvironmentActivity(context, "e1");
      expect(changes).toEqual([]);
      waiting.mockReturnValue([]);
      activity.mockReturnValue("idle");
      await runtime.tmux.persistEnvironmentActivity(context, "e1");
      expect(await storage.getEnvironment("e1")).not.toHaveProperty("waitingTmuxTabs");
    } finally {
      announce.mockRestore();
      waiting.mockRestore();
      activity.mockRestore();
      runtime.shutdown();
      storage.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe("tmux waiting prompts", () => {
  test("a tab waits from when its prompt appeared, and a replaced prompt waits anew", () => {
    const session = new TmuxSession("env", "tab", TmuxBackend.local("/tmp"), "/tmp");
    const internals = session as unknown as {
      observation: { prompt: unknown; observedAt: string };
      promptSince: string | undefined;
      busy: boolean;
    };
    expect(session.waitingPrompt()).toBeUndefined();
    internals.observation = { ...internals.observation, prompt: { kind: "x" } };
    internals.promptSince = "2026-12-18T10:00:00.000Z";
    expect(session.waitingPrompt()).toEqual({ tabId: "tab", since: "2026-12-18T10:00:00.000Z" });
    internals.busy = true;
    expect(session.waitingPrompt()).toBeUndefined();
  });
});
