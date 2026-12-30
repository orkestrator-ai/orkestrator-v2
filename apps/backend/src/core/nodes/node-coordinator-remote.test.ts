import { describe, expect, test } from "bun:test";
import { nodeWorkerTurnChangedEvent } from "@orkestrator/protocol/contract/domains/events";
import { pipelineWorkerTabId } from "@orkestrator/protocol/pipeline-worker-mail";
import { RESOURCE_CHANGED_EVENT } from "@orkestrator/protocol/resource-events";

import {
  pipelineSnapshot,
  stageSession,
} from "../build-pipeline/pipeline-worker-mail-test-support.js";
import { bridgeRemoteCoordinatorEvents, NodeCoordinatorRemote } from "./node-coordinator-remote.js";

function remote(answers: Record<string, unknown | Error>) {
  const calls: Array<{ command: string; args: Record<string, unknown> }> = [];
  const access = new NodeCoordinatorRemote({
    invokeOnNode: async ({ command, args }) => {
      calls.push({ command, args });
      const answer = answers[command];
      if (answer instanceof Error) throw answer;
      return answer === "unknown" ? { outcome: "unknown" } : { outcome: "ok", result: answer };
    },
    summaries: async () =>
      ({
        selfId: "bk_cmd",
        nodes: [{ nodeId: "bk_leaf", view: { displayName: "Build box" } }],
      }) as never,
  });
  return { access, calls };
}

describe("NodeCoordinatorRemote", () => {
  test("reads a worker's environment and tab state through the node", async () => {
    const { access, calls } = remote({
      get_environment: { id: "e1", projectId: "p-leaf", name: "feature", status: "running" },
      get_agent_registry: {
        entries: [
          { environmentId: "e1", tabId: "startup-agent", state: "idle" },
          { environmentId: "e1", tabId: "other", state: "working" },
        ],
      },
    });

    expect(await access.workerState("bk_leaf", "e1", "startup-agent")).toEqual({
      environment: "running",
      tab: "idle",
      name: "feature",
      requestPending: false,
      backgroundWorkPending: false,
      goalRunning: false,
    });
    expect(calls.find((call) => call.command === "get_agent_registry")?.args).toEqual({
      projectId: "p-leaf",
      environmentId: "e1",
    });
    expect(calls.find((call) => call.command === "get_worker_request_state")?.args).toEqual({
      environmentId: "e1",
      tabId: "startup-agent",
    });
    expect(await access.nodeName("bk_leaf")).toBe("Build box");
  });

  test("reads a worker's excerpt from its projection and its blocker from its state", async () => {
    const layout = {
      root: {
        kind: "leaf",
        id: "pane",
        tabs: [
          { id: "startup-agent", type: "agent-native", nativeAgentData: { platform: "codex" } },
        ],
      },
    };
    const { access, calls } = remote({
      get_pane_layout: layout,
      get_native_agent_projection: {
        messages: [{ role: "assistant", content: "Need to run the migration." }],
      },
      get_native_agent_session_state_update: {
        status: "snapshot",
        value: { interactions: [{ kind: "question", state: "pending" }] },
      },
    });
    expect(await access.lastAssistantExcerpt("bk_leaf", "e1", "startup-agent")).toBe(
      "Need to run the migration.",
    );
    expect(await access.waitingBlocker("bk_leaf", "e1", "startup-agent")).toEqual({
      blocker: "question",
    });
    const reads = calls.filter((call) => call.command !== "get_pane_layout");
    expect(reads).toEqual([
      {
        command: "get_native_agent_projection",
        args: {
          environmentId: "e1",
          agent: "codex",
          logicalSessionKey: "env-e1:startup-agent",
          messageLimit: 5,
        },
      },
      {
        // The blocker needs no transcript: a state read, not a projection.
        command: "get_native_agent_session_state_update",
        args: {
          environmentId: "e1",
          agent: "codex",
          logicalSessionKey: "env-e1:startup-agent",
          viewVersion: 1,
          forceSnapshot: true,
        },
      },
    ]);
    expect(await access.waitingBlocker("bk_leaf", "e1", "missing-tab")).toBeUndefined();
    const offline = remote({ get_pane_layout: "unknown" });
    expect(await offline.access.waitingBlocker("bk_leaf", "e1", "startup-agent")).toBeUndefined();
  });

  test("pauses the countdown of a waiting plan there, and only of a plan", async () => {
    const layout = {
      root: {
        kind: "leaf",
        id: "pane",
        tabs: [{ id: "t", type: "agent-native", nativeAgentData: { platform: "claude" } }],
      },
    };
    for (const [kind, held, hold] of [
      ["plan-approval", 1, { available: true }],
      ["plan-approval", 0, { available: true, heldAt: 1 }],
      ["command-approval", 0, { available: true }],
    ] as const) {
      const { access, calls } = remote({
        get_pane_layout: layout,
        get_native_agent_session_state_update: {
          status: "snapshot",
          value: { interactions: [{ id: "i-1", kind, state: "pending", hold }] },
        },
        hold_native_agent_interaction: { result: "applied" },
        read_worker_plan: { state: "waiting" },
      });
      await access.holdWaitingPlan("bk_leaf", "e1", "t");
      const holds = calls.filter((call) => call.command === "hold_native_agent_interaction");
      expect(holds).toHaveLength(held);
      if (held)
        expect(holds[0]!.args).toEqual({
          environmentId: "e1",
          agent: "claude",
          logicalSessionKey: "env-e1:t",
          interactionId: "i-1",
          held: true,
        });
      expect(await access.workerPlan("bk_leaf", "e1", "t")).toMatchObject({ state: "waiting" });
    }
  });

  test("a worker with a request it has not read is reported as such", async () => {
    const { access } = remote({
      get_environment: { projectId: "p-leaf", status: "stopped" },
      get_worker_request_state: { requestPending: true },
    });
    expect(await access.workerState("bk_leaf", "e1", "startup-agent")).toEqual({
      environment: "stopped",
      tab: "unknown",
      requestPending: true,
    });
  });

  test("reads a build pipeline worker from its pipeline, not from the registry", async () => {
    const build = stageSession("build", { key: "a" });
    const tab = pipelineWorkerTabId(build.sessionKey);
    const environment = { id: "e1", projectId: "p", name: "feature", status: "running" };
    const state = async (pipeline: unknown, over: Record<string, unknown> = {}) => {
      const { access, calls } = remote({
        get_environment: environment,
        get_worker_request_state: { requestPending: true, backgroundWorkPending: false },
        get_agent_registry: { entries: [] },
        get_build_pipeline: pipeline,
        ...over,
      });
      const read = await access.workerState("bk_leaf", "e1", tab);
      expect(calls.map((call) => call.command)).not.toContain("get_agent_registry");
      return read;
    };
    const running = pipelineSnapshot("e1", "p", [build]);
    expect(await state({ snapshot: running })).toMatchObject({
      environment: "running",
      tab: "working",
      requestPending: true,
      pipelineWorker: { runState: "active", turn: "working" },
    });
    // Idle between turns is no turn end: its run still has it as its live worker.
    const idle = pipelineSnapshot("e1", "p", [{ ...build, status: "idle" }], { phase: "paused" });
    const answered = {
      get_worker_request_state: { requestPending: false, backgroundWorkPending: false },
    };
    const between = await state({ snapshot: idle }, answered);
    expect(between).toMatchObject({
      environment: "running",
      tab: "unknown",
      requestPending: false,
      pipelineWorker: { runState: "active", turn: "idle" },
    });
    expect(between).not.toHaveProperty("pipelineWorker.ended");
    const complete = pipelineSnapshot("e1", "p", [{ ...build, status: "idle" }], {
      phase: "complete",
    });
    const over = { runState: "ended", ended: "completed" };
    expect(await state({ snapshot: complete })).toMatchObject({
      tab: "idle",
      pipelineWorker: over,
    });
    expect(await state({ snapshot: complete }, { get_environment: null })).toMatchObject({
      environment: "missing",
      pipelineWorker: over,
    });
    expect(await state(null)).toMatchObject({
      pipelineWorker: { runState: "gone", ended: "stopped" },
    });
    // No answer, or one this build cannot read, is no news.
    expect(await state("unknown")).toBe("unavailable");
    expect(await state({ snapshot: { phase: 4 } })).toBe("unavailable");
    expect(await state({ snapshot: { ...running, sessions: undefined } })).toBe("unavailable");
    expect(await state("unknown", { get_environment: null })).toEqual({
      environment: "missing",
      tab: "unknown",
    });
  });

  test("reads background work from the leaf even when its registry turn is idle", async () => {
    const { access } = remote({
      get_environment: { status: "running" },
      get_worker_request_state: { requestPending: false, backgroundWorkPending: true },
      get_agent_registry: { entries: [{ environmentId: "e1", tabId: "t", state: "idle" }] },
    });
    expect(await access.workerState("bk_leaf", "e1", "t")).toMatchObject({
      tab: "idle",
      requestPending: false,
      backgroundWorkPending: true,
    });
  });

  test("reads a running goal from the leaf's registry entry for that tab", async () => {
    const { access } = remote({
      get_environment: { status: "running" },
      get_agent_registry: {
        entries: [
          { environmentId: "e1", tabId: "t", state: "idle", goal: { running: true } },
          { environmentId: "e1", tabId: "stopped-goal", state: "idle", goal: { running: false } },
          { environmentId: "e1", tabId: "no-goal", state: "idle" },
        ],
      },
    });
    expect(await access.workerState("bk_leaf", "e1", "t")).toMatchObject({ goalRunning: true });
    expect(await access.workerState("bk_leaf", "e1", "stopped-goal")).toMatchObject({
      goalRunning: false,
    });
    expect(await access.workerState("bk_leaf", "e1", "no-goal")).toMatchObject({
      goalRunning: false,
    });
  });

  test("says work is gone only when the node answers that it has no such record", async () => {
    const gone = (
      answers: Record<string, unknown | Error>,
      kind: "environment" | "build-pipeline" | "multi-review" = "environment",
    ) => remote(answers).access.workGone("bk_leaf", { kind, id: "id-1" });

    expect(await gone({ get_environment: null })).toBe(true);
    expect(await gone({ get_environment: { id: "id-1" } })).toBe(false);
    // No answer, a failure and an unexpected shape are never evidence.
    expect(await gone({ get_environment: "unknown" })).toBe("unavailable");
    expect(await gone({ get_environment: new Error("offline") })).toBe("unavailable");
    expect(await gone({ get_environment: undefined })).toBe(false);

    for (const [kind, command] of [
      ["build-pipeline", "get_build_pipeline"],
      ["multi-review", "get_multi_review_workflow"],
    ] as const) {
      const row = { environmentId: "env-1", snapshot: { phase: "complete" } };
      expect(await gone({ [command]: null }, kind)).toBe(true);
      expect(await gone({ [command]: new Error("offline") }, kind)).toBe("unavailable");
      expect(await gone({ [command]: row, get_environment: null }, kind)).toBe(true);
      expect(await gone({ [command]: row, get_environment: { id: "env-1" } }, kind)).toBe(false);
      expect(await gone({ [command]: row, get_environment: "unknown" }, kind)).toBe("unavailable");
      // A workflow that names no environment is still there.
      expect(await gone({ [command]: { snapshot: {} }, get_environment: null }, kind)).toBe(false);
    }
  });

  test("maps lifecycle states and treats a missing node answer as unavailable", async () => {
    expect(
      await remote({ get_environment: null }).access.workerState("bk_leaf", "e1", "t"),
    ).toEqual({ environment: "missing", tab: "unknown" });
    expect(
      await remote({
        get_environment: { status: "running", deletionRequestedAt: "x" },
      }).access.workerState("bk_leaf", "e1", "t"),
    ).toMatchObject({ environment: "deleting" });
    expect(
      await remote({ get_environment: { status: "error" } }).access.workerState(
        "bk_leaf",
        "e",
        "t",
      ),
    ).toMatchObject({ environment: "error" });
    expect(
      await remote({ get_environment: new Error("not connected") }).access.workerState(
        "bk_leaf",
        "e1",
        "t",
      ),
    ).toBe("unavailable");
    expect(
      await remote({ get_build_pipeline: "unknown" }).access.workflow(
        "bk_leaf",
        "build-pipeline",
        "p1",
      ),
    ).toBe("unavailable");
    expect(
      await remote({
        get_multi_review_workflow: { snapshot: { id: "w" }, revision: 2, environmentId: "e1" },
      }).access.workflow("bk_leaf", "multi-review", "w"),
    ).toEqual({ snapshot: { id: "w" }, revision: 2, environmentId: "e1" });
    const testing = { order: "after-fixes" };
    expect(
      await remote({
        get_multi_review_workflow: { snapshot: { id: "w" }, testing },
      }).access.workflow("bk_leaf", "multi-review", "w"),
    ).toEqual({ snapshot: { id: "w", testing } });
  });
});

describe("bridgeRemoteCoordinatorEvents", () => {
  test("settles a remote worker once per burst and forwards workflow changes", async () => {
    let listener: ((event: string, payload: unknown, nodeId: string) => void) | null = null;
    const settled: string[] = [];
    const workflows: string[] = [];
    const due: Array<() => void> = [];
    bridgeRemoteCoordinatorEvents({
      onNodeEvent: (next) => {
        listener = next;
        return () => undefined;
      },
      settleRemoteWorker: async (nodeId, environmentId) => {
        settled.push(`${nodeId}/${environmentId}`);
        return undefined;
      },
      noteRemoteWorkflowChange: (nodeId, kind, id) => workflows.push(`${nodeId}/${kind}/${id}`),
      timers: { setTimeout: (callback) => due.push(callback), clearTimeout: () => undefined },
    });
    const emit = (payload: unknown) => listener!(RESOURCE_CHANGED_EVENT, payload, "bk_leaf");

    emit({ resource: "environment", id: "e1" });
    emit({ resource: "environment", id: "e1" });
    emit({ resource: "build-pipeline", id: "p1" });
    emit({ resource: "kanban", id: "x" });
    listener!("node-outbox-ready", { resource: "environment", id: "e2" }, "bk_leaf");
    expect(due).toHaveLength(1);
    due.shift()!();
    await Promise.resolve();

    expect(settled).toEqual(["bk_leaf/e1"]);
    expect(workflows).toEqual(["bk_leaf/build-pipeline/p1"]);
    emit({ resource: "environment", id: "e1" });
    expect(due).toHaveLength(1);
  });

  // A turn that ends beside background work changes no environment record.
  test("settles on a worker's turn change, folded into the same burst", () => {
    let listener: ((event: string, payload: unknown, nodeId: string) => void) | null = null;
    const settled: string[] = [];
    const completed: string[][] = [];
    const due: Array<() => void> = [];
    bridgeRemoteCoordinatorEvents({
      onNodeEvent: (next) => {
        listener = next;
        return () => undefined;
      },
      settleRemoteWorker: async (nodeId, environmentId, completedTurns) => {
        settled.push(`${nodeId}/${environmentId}`);
        completed.push(Array.from(completedTurns.keys()));
        return undefined;
      },
      noteRemoteWorkflowChange: () => undefined,
      timers: { setTimeout: (callback) => due.push(callback), clearTimeout: () => undefined },
    });

    const turn = (payload: unknown) =>
      listener!(nodeWorkerTurnChangedEvent.name, payload, "bk_leaf");
    turn({ environmentId: "e1", completedTabId: "tab-1" });
    // It resumed within the burst, which does not undo the turn it completed.
    turn({ environmentId: "e1" });
    turn({ environmentId: "e1", completedTabId: "tab-2" });
    turn({});
    listener!(RESOURCE_CHANGED_EVENT, { resource: "environment", id: "e1" }, "bk_leaf");
    expect(due).toHaveLength(1);
    due.shift()!();
    expect(settled).toEqual(["bk_leaf/e1"]);
    // Handed on once: the next burst starts with none.
    turn({ environmentId: "e1" });
    due.shift()!();
    expect(completed).toEqual([["tab-1", "tab-2"], []]);
  });

  test("looks once more when asked to, and does nothing after it is stopped", async () => {
    let listener: ((event: string, payload: unknown, nodeId: string) => void) | null = null;
    let settled = 0;
    let unsubscribed = 0;
    const cleared: unknown[] = [];
    const due: Array<{ callback: () => void; ms: number }> = [];
    const stop = bridgeRemoteCoordinatorEvents({
      onNodeEvent: (next) => {
        listener = next;
        return () => (unsubscribed += 1);
      },
      settleRemoteWorker: async () => {
        settled += 1;
        return 4_000;
      },
      noteRemoteWorkflowChange: () => undefined,
      timers: {
        setTimeout: (callback, ms) => {
          const timer = { callback, ms };
          due.push(timer);
          return timer;
        },
        clearTimeout: (timer) => cleared.push(timer),
      },
    });
    const change = () =>
      listener!(RESOURCE_CHANGED_EVENT, { resource: "environment", id: "e1" }, "bk_leaf");
    change();
    due.shift()!.callback();
    await Promise.resolve();
    // One more look per worker, however often it changes meanwhile.
    change();
    const [again, debounced] = due.splice(0);
    expect(again!.ms).toBe(4_000);
    debounced!.callback();
    await Promise.resolve();
    expect(due).toHaveLength(0);
    expect(settled).toBe(2);

    stop();
    expect(unsubscribed).toBe(1);
    expect(cleared).toEqual([again]);
    again!.callback();
    expect(settled).toBe(2);
  });

  test("forwards deletions at once, and only deletions", () => {
    let listener: ((event: string, payload: unknown, nodeId: string) => void) | null = null;
    const deleted: string[] = [];
    bridgeRemoteCoordinatorEvents({
      onNodeEvent: (next) => {
        listener = next;
        return () => undefined;
      },
      settleRemoteWorker: async () => undefined,
      noteRemoteWorkflowChange: () => undefined,
      noteRemoteWorkDeleted: (nodeId, work) => deleted.push(`${nodeId}/${work.kind}/${work.id}`),
      timers: { setTimeout: () => undefined, clearTimeout: () => undefined },
    });
    const emit = (payload: unknown) => listener!(RESOURCE_CHANGED_EVENT, payload, "bk_leaf");

    for (const resource of ["environment", "build-pipeline", "multi-review", "kanban"]) {
      emit({ resource, id: "saved" });
      emit({ resource, id: "gone", deleted: true });
    }
    expect(deleted).toEqual([
      "bk_leaf/environment/gone",
      "bk_leaf/build-pipeline/gone",
      "bk_leaf/multi-review/gone",
    ]);
  });
});
