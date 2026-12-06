/** Recover a stored local run through the bridge and the pinned SDK offline. */
import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Agent,
  JsonlLocalAgentStore,
  LOCAL_RUN_STREAM_EVENT_TYPE,
  LOCAL_RUN_STREAM_SCHEMA_VERSION,
  createAgentPlatform,
  createInMemoryRunEventNotifier,
  type SDKMessage,
} from "@cursor/sdk";
import { boundedWaitOrThrow } from "@orkestrator/protocol/node/bounded-wait";
import { withAppendOnlyRunEvents } from "./run-event-log.js";
import type { SessionState } from "./state.js";

describe("persisted Cursor run recovery", () => {
  test("the bridge re-adopts and drains the SDK's persisted run through terminal status", async () => {
    const root = await mkdtemp(join(tmpdir(), "cursor-run-recovery-"));
    const agentId = "agent-recovery";
    const runId = "run-recovery";
    const runnerDirectory = process.cwd();
    const previousDirectory = process.env.CWD;
    process.env.CWD = root;
    const previousKey = process.env.CURSOR_API_KEY;
    const previousState = process.env.CURSOR_BRIDGE_STATE_DIR;
    process.env.CURSOR_API_KEY = "test-key";
    process.env.CURSOR_BRIDGE_STATE_DIR = root;
    const { detachAgent, resumeSession, setCursorMcpConfigHomeForTests, useCursorAgentForTests } =
      await import("./agent-session.js");
    const { drainPersistence } = await import("./persistence.js");
    const { useCursorModelsForTests } = await import("./models.js");
    const { resetPlanAccountWindowsForTests } = await import("./plan-usage.js");
    const { useCursorLocalAgentStoreForTests, useCursorSdkRuntimeForTests } =
      await import("./sdk-runtime.js");
    const { sessions } = await import("./state.js");
    setCursorMcpConfigHomeForTests(root);
    resetPlanAccountWindowsForTests();
    const restoreModels = useCursorModelsForTests({ list: async () => [] } as never);
    const restoreRuntime = useCursorSdkRuntimeForTests({
      configureStore: () => undefined,
      createPlatform: async (options) => {
        const platform = await createAgentPlatform({
          ...options,
          eventNotifier: createInMemoryRunEventNotifier(),
        });
        platform.prewarmLocalWorkspace = async () => async () => undefined;
        return platform;
      },
    });

    let state: SessionState | undefined;
    let restoreStore: (() => void) | undefined;
    let restoreAgent: (() => void) | undefined;
    let finishRun: (() => Promise<void>) | undefined;
    try {
      const writer = withAppendOnlyRunEvents(new JsonlLocalAgentStore(root), root);
      const beforeRestart = await createAgentPlatform({
        localStore: writer,
        workspaceRef: root,
        eventNotifier: createInMemoryRunEventNotifier(),
      });
      const time = Date.now();
      await writer.agents.create({
        agent: {
          agentId,
          cwd: root,
          status: "running",
          activeRunId: runId,
          sdkMetadata: { localRunOwner: { runId, pid: process.pid } },
          createdAt: time,
          updatedAt: time,
        },
      });
      await writer.runs.create({
        run: {
          agentId,
          runId,
          status: "running",
          turnNumber: 1,
          startedAt: time,
          createdAt: time,
          updatedAt: time,
        },
      });
      const message = (text: string): SDKMessage => ({
        type: "thinking",
        agent_id: agentId,
        run_id: runId,
        text,
      });
      await beforeRestart.appendRunMessage(message("before restart"));

      const restarted = withAppendOnlyRunEvents(new JsonlLocalAgentStore(root), root);
      const notifier = createInMemoryRunEventNotifier();
      const platform = await createAgentPlatform({
        localStore: restarted,
        workspaceRef: root,
        eventNotifier: notifier,
      });
      platform.resolveLocalModelSelection = async (selection) => selection;
      const previousStore = useCursorLocalAgentStoreForTests(restarted);
      restoreStore = () => {
        useCursorLocalAgentStoreForTests(previousStore);
      };

      const messages: SDKMessage[] = [];
      const replayed = Promise.withResolvers<void>();
      const tailed = Promise.withResolvers<void>();
      restoreAgent = useCursorAgentForTests({
        ...Agent,
        resume: (id, options) => platform.resumeAgent(id, options ?? {}),
        listRuns: async (id) => {
          const page = await platform.listRuns(id);
          for (const run of page.items) {
            const stream = run.stream.bind(run);
            run.stream = async function* () {
              for await (const update of stream()) {
                messages.push(update);
                if (messages.length === 1) replayed.resolve();
                if (messages.length === 2) tailed.resolve();
                yield update;
              }
            };
          }
          return page;
        },
      });

      finishRun = async () => {
        await platform.markRunTerminal(agentId, runId, { status: "FINISHED", result: "finished" });
        const terminal = await restarted.runEvents.append({
          runId,
          eventType: LOCAL_RUN_STREAM_EVENT_TYPE,
          payload: { schemaVersion: LOCAL_RUN_STREAM_SCHEMA_VERSION, type: "done", agentId, runId },
          idempotencyKey: "done",
        });
        await notifier.publishRunEventAppended({ runId, offset: terminal.offset });
      };

      state = await resumeSession(agentId, undefined, {
        id: "pipeline",
        sandbox: "container",
        approvals: "auto-approve",
        projectResources: false,
      });
      expect(state.activeRun?.id).toBe(runId);
      expect(state.status).toBe("running");
      const recovery = state.recoveringRun;
      if (!recovery) throw new Error("The bridge did not start recovering the SDK run");
      await boundedWaitOrThrow(
        replayed.promise,
        1_500,
        () => new Error("Cursor SDK did not replay the stored event"),
      );
      await platform.appendRunMessage(message("after restart"));
      await boundedWaitOrThrow(
        tailed.promise,
        1_500,
        () => new Error("Cursor SDK did not tail the new event"),
      );
      await finishRun();
      finishRun = undefined;
      await boundedWaitOrThrow(
        recovery,
        1_500,
        () => new Error("Cursor SDK did not settle recovery"),
      );
      expect(messages).toEqual([message("before restart"), message("after restart")]);
      expect(state.status).toBe("idle");
      expect(state.activeRun).toBeUndefined();
      const page = await restarted.runEvents.list({ runId });
      expect(page.items.map((event) => event.seq)).toEqual([1, 2, 3]);
    } finally {
      await finishRun?.();
      await state?.recoveringRun;
      if (state) {
        await detachAgent(state);
        sessions.delete(state.id);
      }
      await drainPersistence();
      restoreAgent?.();
      restoreRuntime();
      restoreStore?.();
      restoreModels();
      setCursorMcpConfigHomeForTests();
      if (previousKey === undefined) delete process.env.CURSOR_API_KEY;
      else process.env.CURSOR_API_KEY = previousKey;
      if (previousState === undefined) delete process.env.CURSOR_BRIDGE_STATE_DIR;
      else process.env.CURSOR_BRIDGE_STATE_DIR = previousState;
      process.chdir(runnerDirectory);
      if (previousDirectory === undefined) delete process.env.CWD;
      else process.env.CWD = previousDirectory;
      await rm(root, { recursive: true, force: true });
    }
  });
});
