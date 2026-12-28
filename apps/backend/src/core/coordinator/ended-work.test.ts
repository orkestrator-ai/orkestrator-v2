/**
 * What the pending-work line counts once work has ended: messages to build
 * pipeline workers and builds, on the real mail world. A leaf is simulated at
 * its commands, so the reads go through the real `NodeCoordinatorRemote`.
 */
import { afterEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { AgentMailError } from "@orkestrator/protocol/agent-mail";
import type { BuildPipeline } from "@orkestrator/protocol/build-pipeline";
import type { CoordinatorWorkflowAssociation } from "@orkestrator/protocol/coordinator";
import { pipelineWorkerTabId } from "@orkestrator/protocol/pipeline-worker-mail";

import { MailWorld } from "../agent-mail-world-test-support.js";
import {
  PIPELINE_ID,
  pipelineSnapshot,
  stageSession,
} from "../build-pipeline/pipeline-worker-mail-test-support.js";
import { NodeCoordinatorRemote } from "../nodes/node-coordinator-remote.js";
import { WorkerTabCloseAdmission } from "../worker-tab-close-admission.js";
import { readCoordinatorWaitingOn } from "./context-reads.js";

const NODE = "bk_leaf";
const LEAF_ENV = "leaf-env";
const worlds: MailWorld[] = [];

afterEach(async () => {
  for (const world of worlds.splice(0)) await world.close();
  setSystemTime();
});

/** A leaf node, answered command by command. */
class Leaf {
  reachable = true;
  environment: Record<string, unknown> | null = {
    id: LEAF_ENV,
    projectId: "leaf-project",
    name: "parser-fix",
    status: "running",
  };
  pipeline: BuildPipeline | null = null;

  readonly access = new NodeCoordinatorRemote({
    invokeOnNode: async ({ command }) => {
      if (!this.reachable) throw new Error("Node is not connected");
      const answers: Record<string, unknown> = {
        get_environment: this.environment,
        get_worker_request_state: { requestPending: false, backgroundWorkPending: false },
        // As a real one: pane tabs only, never a pipeline's workers.
        get_agent_registry: { entries: [] },
        get_build_pipeline: this.pipeline
          ? { snapshot: this.pipeline, revision: 3, updatedAt: new Date().toISOString() }
          : null,
      };
      return { outcome: "ok", result: answers[command] };
    },
    summaries: async () =>
      ({ nodes: [{ nodeId: NODE, view: { displayName: "Build box" } }] }) as never,
    collectMail: async () => true,
  });
}

const build = stageSession("build", { key: "a" });
const workerTab = pipelineWorkerTabId(build.sessionKey);

async function setup(options: { followsBuild?: boolean; message?: boolean } = {}) {
  const world = await MailWorld.create({ statusWakes: { coalesceMs: 0 } });
  worlds.push(world);
  const leaf = new Leaf();
  leaf.pipeline = pipelineSnapshot(LEAF_ENV, "leaf-project", [build], { phase: "building" });
  world.coordinator.setRemoteAccess(leaf.access);
  const main = await world.main();
  const save = (item: Partial<CoordinatorWorkflowAssociation>) =>
    world.storage.coordinators.saveCoordinatorWorkflowAssociation({
      id: "record",
      projectId: world.projectId,
      coordinatorId: world.coordinatorId,
      conversationId: main.conversationId!,
      kind: "build-pipeline",
      resourceId: PIPELINE_ID,
      nodeId: NODE,
      requestId: `request-${item.id}`,
      createdAt: new Date().toISOString(),
      ...item,
    });
  if (options.followsBuild !== false) await save({ id: "build" });
  if (options.message !== false) {
    await save({ id: "message", kind: "environment", resourceId: LEAF_ENV });
    await world.storage.coordinators.openCoordinatorDelegation(
      new WorkerTabCloseAdmission(),
      "message",
      workerTab,
    );
  }
  const record = async (id: string) =>
    (await world.storage.coordinators.listAllCoordinatorWorkflowAssociations()).find(
      (item) => item.id === id,
    );
  /** One pass of the 60 s coordinator-repair sweep. */
  const sweep = async () => {
    await world.coordinator.reconcileWorkflowNotifications();
    await world.coordinator.reconcileWorkerDelegations();
  };
  const waitingOn = async () =>
    (await readCoordinatorWaitingOn(world.storage, {
      coordinatorId: world.coordinatorId,
      projectId: world.projectId,
    }))!;
  return { world, leaf, main, save, record, sweep, waitingOn };
}

const ended = (overrides: Partial<BuildPipeline> = {}) =>
  pipelineSnapshot(LEAF_ENV, "leaf-project", [{ ...build, status: "idle" }], {
    phase: "complete",
    ...overrides,
  });

describe("reproduction", () => {
  test("false worker: a message to a remote pipeline worker that ended", async () => {
    const { leaf, sweep, waitingOn } = await setup();
    leaf.pipeline = ended();
    await sweep();
    expect(await waitingOn()).toMatchObject({ total: 0 });
  });

  test("false build: its final notice was refused while mail was full", async () => {
    const { world, leaf, sweep, waitingOn } = await setup({ message: false });
    const refused = spyOn(world.storage, "sendAgentMail").mockRejectedValue(
      new AgentMailError("store-full", "full"),
    );
    leaf.pipeline = ended();
    await sweep();
    refused.mockRestore();
    expect((await waitingOn()).pending).toEqual({});
  });

  test("false build: its record is gone from its machine", async () => {
    const { leaf, sweep, waitingOn } = await setup({ message: false });
    leaf.pipeline = null;
    leaf.environment = null;
    await sweep();
    expect((await waitingOn()).pending).toEqual({});
  });

  test("a start that failed keeps a reservation, which is not counted", async () => {
    const { world, main, waitingOn } = await setup({ message: false, followsBuild: false });
    await world.storage.coordinators.reserveCoordinatorWorkflowAssociation({
      id: "failed-start",
      projectId: world.projectId,
      coordinatorId: world.coordinatorId,
      conversationId: main.conversationId!,
      kind: "build-pipeline",
      resourceId: "pending:request-1",
      nodeId: NODE,
      requestId: "request-1",
      createdAt: new Date().toISOString(),
    });
    expect((await waitingOn()).pending).toEqual({});
  });
});
