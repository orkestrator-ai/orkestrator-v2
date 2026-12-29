/**
 * What the pending-work line counts once work has ended: messages to build
 * pipeline workers and builds, on the real mail world. A leaf is simulated at
 * its commands, so the reads go through the real `NodeCoordinatorRemote`.
 */
import { afterEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { AgentMailError } from "@orkestrator/protocol/agent-mail";
import type { BuildPipeline } from "@orkestrator/protocol/build-pipeline";
import type { CoordinatorWorkflowAssociation } from "@orkestrator/protocol/coordinator";
import type { MultiReviewWorkflow } from "@orkestrator/protocol/multi-review";
import { pipelineWorkerTabId } from "@orkestrator/protocol/pipeline-worker-mail";

import { type MailActor, MailWorld } from "../agent-mail-world-test-support.js";
import {
  addPipelineEnvironment,
  PIPELINE_ID,
  pipelineSnapshot,
  savePipeline,
  stageSession,
} from "../build-pipeline/pipeline-worker-mail-test-support.js";
import { NodeCoordinatorRemote } from "../nodes/node-coordinator-remote.js";
import { WorkerTabCloseAdmission } from "../worker-tab-close-admission.js";
import { listCoordinatorOpenWork, readCoordinatorWaitingOn } from "./context-reads.js";
import { pipelineWorkerRun, readPipelineWorker } from "./pipeline-worker-runs.js";
import type { MailCollection } from "./remote.js";
import type { CoordinatorStatusWakeTimers } from "./status-wakes.js";
import { REMOTE_WORK_UNREADABLE_MS } from "./work-readings.js";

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
  /** Whether the coordinator machine could collect the leaf's outbox. */
  collected: MailCollection = true;
  /** Sent, once each, by the next collection that succeeds. */
  outbox: Array<() => Promise<unknown>> = [];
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
    collectMail: async () => {
      if (this.collected === true) for (const send of this.outbox.splice(0)) await send();
      return this.collected;
    },
  });
}

const build = stageSession("build", { key: "a" });
const workerTab = pipelineWorkerTabId(build.sessionKey);

async function setup(
  options: {
    followsBuild?: boolean;
    message?: boolean;
    local?: boolean;
    timers?: CoordinatorStatusWakeTimers;
  } = {},
) {
  const world = await MailWorld.create({
    statusWakes: { coalesceMs: 0, ...(options.timers ? { timers: options.timers } : {}) },
  });
  worlds.push(world);
  const leaf = new Leaf();
  leaf.pipeline = pipelineSnapshot(LEAF_ENV, "leaf-project", [build], { phase: "building" });
  if (!options.local) world.coordinator.setRemoteAccess(leaf.access);
  const environmentId = options.local ? await addPipelineEnvironment(world) : LEAF_ENV;
  if (options.local)
    await savePipeline(world.storage, localPipeline(world, environmentId, { phase: "building" }));
  const main = await world.main();
  const save = (item: Partial<CoordinatorWorkflowAssociation>) =>
    world.storage.coordinators.saveCoordinatorWorkflowAssociation({
      id: "record",
      projectId: world.projectId,
      coordinatorId: world.coordinatorId,
      conversationId: main.conversationId!,
      kind: "build-pipeline",
      resourceId: PIPELINE_ID,
      ...(options.local ? {} : { nodeId: NODE }),
      requestId: `request-${item.id}`,
      createdAt: new Date().toISOString(),
      ...item,
    });
  if (options.followsBuild !== false) await save({ id: "build" });
  /** The coordinator messages the build's worker. */
  const ask = async () => {
    await save({ id: "message", kind: "environment", resourceId: environmentId });
    await world.storage.coordinators.openCoordinatorDelegation(
      new WorkerTabCloseAdmission(),
      "message",
      workerTab,
    );
  };
  if (options.message !== false) await ask();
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
      readings: world.coordinator.workReadings,
    }))!;
  const list = () =>
    listCoordinatorOpenWork(world.storage, {
      coordinatorId: world.coordinatorId,
      projectId: world.projectId,
      readings: world.coordinator.workReadings,
    });
  const reply = () => sendReply(world, main);
  /** Every mail sent from here on, with the state of the request as it went out. */
  const watchMail = () => {
    const send = world.storage.sendAgentMail.bind(world.storage);
    const sent: Array<{ subject?: string; request?: string }> = [];
    spyOn(world.storage, "sendAgentMail").mockImplementation(async (...args) => {
      const request = (await record("message"))?.delegation?.state;
      sent.push({ subject: args[1].subject, request });
      return send(...args);
    });
    return sent;
  };
  /** What the coordinator was woken with, notice by notice. */
  const told = async () => {
    await world.deliver();
    return world.carriers(main).flatMap((turn) => turn.map((carrier) => carrier.subject ?? ""));
  };
  return {
    world,
    leaf,
    main,
    save,
    ask,
    record,
    sweep,
    waitingOn,
    list,
    reply,
    watchMail,
    told,
    environmentId,
  };
}

const REPLY = "The parser keeps comments.";

/** The leaf worker's answer, as the mail collector delivers it here. */
function sendReply(world: MailWorld, main: MailActor) {
  return world.storage.sendAgentMail(
    {
      kind: "node",
      nodeId: NODE,
      nodeName: "Build box",
      role: "agent",
      projectId: world.projectId,
      environmentId: LEAF_ENV,
      tabId: workerTab,
      title: "build",
    },
    {
      requestId: "reply",
      toEnvironmentId: main.environmentId,
      toTabId: main.tabId,
      body: REPLY,
    },
  );
}

const building = (overrides: Partial<BuildPipeline> = {}) =>
  pipelineSnapshot(LEAF_ENV, "leaf-project", [build], { phase: "building", ...overrides });

function localPipeline(world: MailWorld, environmentId: string, overrides: Partial<BuildPipeline>) {
  return pipelineSnapshot(environmentId, world.projectId, [build], overrides);
}

const ended = (overrides: Partial<BuildPipeline> = {}) =>
  pipelineSnapshot(LEAF_ENV, "leaf-project", [{ ...build, status: "idle" }], {
    phase: "complete",
    ...overrides,
  });

const failed = { phase: "failed" as const, error: "Provider failed" };
const reviewing = () =>
  pipelineSnapshot(
    LEAF_ENV,
    "leaf-project",
    [{ ...build, status: "idle" }, stageSession("review", { key: "b" })],
    { phase: "reviewing" },
  );

async function refuseMail(world: MailWorld, work: () => Promise<void>) {
  const refused = spyOn(world.storage, "sendAgentMail").mockRejectedValue(
    new AgentMailError("store-full", "full"),
  );
  await work();
  refused.mockRestore();
}

describe("a message to a pipeline worker", () => {
  for (const [name, pipeline, state] of [
    ["completes", ended(), "completed"],
    ["fails", ended(failed), "failed"],
    ["is cancelled", ended({ phase: "failed", error: "Build cancelled" }), "stopped"],
  ] as const)
    test(`is settled when its pipeline ${name}, with the pipeline's notice only`, async () => {
      const { leaf, record, sweep, waitingOn, told } = await setup();
      await sweep();
      expect(await waitingOn()).toMatchObject({ total: 1, pending: { builds: 1 } });

      leaf.pipeline = pipeline;
      await sweep();
      expect(await waitingOn()).toMatchObject({ total: 0, pending: {}, unsure: {} });
      expect((await record("message"))?.delegation).toMatchObject({ state });
      await sweep();
      expect(await told()).toEqual([expect.stringContaining("Build pipeline")]);

      // The environment's deletion, hours later, adds nothing.
      leaf.pipeline = null;
      leaf.environment = null;
      await sweep();
      expect(await told()).toHaveLength(1);
    });

  test("adds no notice when the main conversation was closed meanwhile", async () => {
    const { world, leaf, sweep, record } = await setup();
    await world.closeMain();
    leaf.pipeline = ended();
    await sweep();
    expect((await record("message"))?.delegation).toMatchObject({
      state: "completed",
      wokenAt: expect.any(String),
    });
    // Sending one would have started a new main to receive it.
    const workspace = await world.storage.coordinators.getCoordinatorWorkspace(world.projectId);
    expect(workspace!.conversations.filter((item) => !item.closedAt)).toEqual([]);
  });

  test("wakes once when only the worker ended and its pipeline goes on", async () => {
    const { leaf, sweep, waitingOn, told } = await setup();
    leaf.pipeline = reviewing();
    await sweep();
    expect(await waitingOn()).toMatchObject({ total: 0, pending: { builds: 1 } });
    await sweep();
    expect(await told()).toEqual(["Worker parser-fix on Build box finished"]);
  });

  test("wakes when nobody follows the pipeline", async () => {
    const { leaf, sweep, waitingOn, told } = await setup({ followsBuild: false });
    leaf.pipeline = ended();
    await sweep();
    expect(await waitingOn()).toMatchObject({ total: 0, pending: {} });
    expect(await told()).toEqual(["Worker parser-fix on Build box finished"]);
  });

  test("releases a held reply once, although the pipeline's notice covers the rest", async () => {
    const { world, main, leaf, sweep, record, reply } = await setup();
    expect((await reply()).placement).toBe("inject-held");
    await sweep();
    await world.deliver();
    expect(world.received(main)).toEqual([]);

    // Its worker ended; the environment is still there.
    leaf.pipeline = reviewing();
    await sweep();
    await world.deliver();
    const replies = () => world.received(main).filter((body) => body === REPLY);
    expect(replies()).toHaveLength(1);
    expect((await record("message"))?.delegation).toMatchObject({ wakeKind: "report" });

    await world.finishTurn(main);
    leaf.pipeline = ended();
    await sweep();
    leaf.environment = null;
    leaf.pipeline = null;
    await sweep();
    await world.deliver();
    expect(replies()).toHaveLength(1);
    expect(
      world.received(main).filter((body) => body.includes("without sending a report")),
    ).toEqual([]);
  });

  test("releases a held reply when the pipeline itself ended", async () => {
    const { world, main, leaf, sweep, reply } = await setup();
    await reply();
    leaf.pipeline = ended();
    await sweep();
    await sweep();
    await world.deliver();
    await world.finishTurn(main);
    expect(world.received(main).filter((body) => body === REPLY)).toHaveLength(1);
  });

  test("is not counted while its machine's mail cannot be collected, and its reply still arrives", async () => {
    const { world, main, leaf, sweep, waitingOn, list, record, reply } = await setup();
    leaf.pipeline = ended();
    leaf.collected = false;
    leaf.outbox.push(reply);
    for (let pass = 0; pass < 3; pass += 1) {
      await sweep();
      expect(await waitingOn()).toMatchObject({ total: 0, pending: {}, unsure: {} });
      expect(await list()).toEqual([]);
    }
    // Still open, so the reply is taken as its answer once it can be collected.
    expect((await record("message"))?.delegation?.state).toBe("running");

    leaf.collected = true;
    await sweep();
    await sweep();
    expect((await record("message"))?.delegation).toMatchObject({
      state: "completed",
      wakeKind: "report",
      wokenAt: expect.any(String),
    });
    await world.deliver();
    await world.finishTurn(main);
    await world.deliver();
    const received = world.received(main);
    expect(received.filter((body) => body === REPLY)).toHaveLength(1);
    expect(received.filter((body) => body.includes("without sending a report"))).toEqual([]);
  });

  test("counts again when its worker goes on after its mail could not be collected", async () => {
    const { leaf, sweep, waitingOn } = await setup();
    leaf.pipeline = ended(failed);
    leaf.collected = false;
    await sweep();
    expect(await waitingOn()).toMatchObject({ total: 0 });
    leaf.pipeline = building();
    await sweep();
    expect(await waitingOn()).toMatchObject({ total: 1 });
  });

  test("is not held open by a reply that waits on its machine only for room here", async () => {
    const { leaf, sweep, waitingOn, record } = await setup();
    leaf.pipeline = ended();
    leaf.collected = { noRoomThrough: 4 };
    await sweep();
    expect(await waitingOn()).toMatchObject({ total: 0 });
    expect((await record("message"))?.delegation).toMatchObject({ outboxWaitingThrough: 4 });
  });

  test("is settled before the pipeline's notice goes out on the repair sweep", async () => {
    const { world, leaf, watchMail } = await setup();
    leaf.pipeline = ended();
    const sent = watchMail();
    await world.coordinator.reconcileWorkflowNotifications();
    expect(sent).toEqual([
      { subject: expect.stringContaining("Build pipeline"), request: "completed" },
    ]);
  });

  test("releases its reply only once the ended pipeline is no longer counted", async () => {
    const { world, leaf, sweep, waitingOn, reply } = await setup();
    await reply();
    await sweep();
    expect(await waitingOn()).toMatchObject({ total: 1, pending: { builds: 1 } });
    const release = world.storage.releaseDelegationHeldAgentMail.bind(world.storage);
    const lines: unknown[] = [];
    spyOn(world.storage, "releaseDelegationHeldAgentMail").mockImplementation(async (...args) => {
      lines.push(await waitingOn());
      return release(...args);
    });
    leaf.pipeline = ended();
    await sweep();
    expect(lines).toEqual([expect.objectContaining({ total: 0, pending: {}, unsure: {} })]);
  });

  test("stays open while its worker is idle between turns, until it really ends", async () => {
    const { leaf, sweep, record, watchMail } = await setup({ followsBuild: false });
    const sent = watchMail();
    await sweep();
    leaf.pipeline = pipelineSnapshot(LEAF_ENV, "leaf-project", [{ ...build, status: "idle" }], {
      phase: "paused",
    });
    await sweep();
    // Long past the time a new request gets to start.
    setSystemTime(Date.now() + 60 * 60_000);
    await sweep();
    expect((await record("message"))?.delegation?.state).toBe("running");
    leaf.pipeline = building();
    await sweep();
    expect(sent).toEqual([]);
    leaf.pipeline = ended();
    await sweep();
    await sweep();
    expect(sent).toEqual([
      { subject: "Worker parser-fix on Build box finished", request: "completed" },
    ]);
  });

  test("wakes when the pipeline's notice told only of an end before it", async () => {
    const { leaf, sweep, ask, record, watchMail } = await setup({ message: false });
    leaf.pipeline = ended(failed);
    await sweep();
    expect((await record("build"))?.terminalNotifiedAt).toEqual(expect.any(String));

    // Restarted from the app, which leaves the follow marked as told.
    setSystemTime(Date.now() + 60_000);
    leaf.pipeline = building();
    await ask();
    const sent = watchMail();
    await sweep();
    expect(sent).toEqual([]);
    leaf.pipeline = ended(failed);
    await sweep();
    await sweep();
    expect(sent).toEqual([{ subject: "Worker parser-fix on Build box failed", request: "failed" }]);
  });

  test("wakes this coordinator when the pipeline's notice goes to a command node", async () => {
    const { world, sweep, watchMail, environmentId } = await setup({ local: true });
    const queued: unknown[] = [];
    world.coordinator.noticeRouter.setOutbox({
      routeNotice: async () => ({
        kind: "command-node",
        controllerId: "bk_command",
        controllerName: "Command",
      }),
      queueNotice: async (_controllerId, item) => {
        queued.push(item.subject);
      },
    });
    const sent = watchMail();
    await savePipeline(world.storage, localPipeline(world, environmentId, failed));
    await sweep();
    await sweep();
    expect(queued).toEqual([expect.stringContaining("Build pipeline")]);
    expect(sent).toEqual([
      { subject: expect.stringMatching(/^Worker .* failed$/), request: "failed" },
    ]);
  });

  test("stays open while its pipeline's record reads incomplete", async () => {
    const { leaf, sweep, record, watchMail } = await setup({ followsBuild: false });
    const sent = watchMail();
    for (const missing of ["sessions", "environmentId", "currentSessionIndex"] as const) {
      leaf.pipeline = { ...building(), [missing]: undefined } as BuildPipeline;
      await sweep();
      expect((await record("message"))?.delegation?.state).toBe("running");
    }
    leaf.pipeline = building();
    await sweep();
    expect((await record("message"))?.delegation?.state).toBe("running");
    expect(sent).toEqual([]);
  });

  test("is settled before the pipeline's notice goes out", async () => {
    const due: Array<() => void> = [];
    const { world, leaf, record } = await setup({
      timers: {
        now: () => Date.now(),
        setTimeout: (callback) => due.push(callback),
        clearTimeout: () => undefined,
      },
    });
    leaf.pipeline = ended();
    const send = world.storage.sendAgentMail.bind(world.storage);
    const states: unknown[] = [];
    const sent = Promise.withResolvers<void>();
    spyOn(world.storage, "sendAgentMail").mockImplementation(async (...args) => {
      states.push((await record("message"))?.delegation?.state);
      const message = await send(...args);
      sent.resolve();
      return message;
    });
    world.coordinator.statusWakes.noteRemoteWorkflowChange(NODE, "build-pipeline", PIPELINE_ID);
    due.shift()!();
    await sent.promise;
    await world.coordinator.statusWakes.settled();
    expect(states).toEqual(["completed"]);
  });

  test("on this machine follows the same rules", async () => {
    const { world, sweep, waitingOn, told, record, environmentId } = await setup({ local: true });
    await sweep();
    expect(await waitingOn()).toMatchObject({ total: 1, pending: { builds: 1 } });
    await savePipeline(world.storage, localPipeline(world, environmentId, failed));
    await sweep();
    expect(await waitingOn()).toMatchObject({ total: 0, pending: {}, unsure: {} });
    expect((await record("message"))?.delegation?.state).toBe("failed");
    expect(await told()).toEqual([expect.stringContaining("Build pipeline")]);
  });
});

describe("a finished build", () => {
  test("is not counted when its final notice was refused, which is still sent later", async () => {
    const { world, leaf, record, sweep, waitingOn, told } = await setup({ message: false });
    leaf.pipeline = ended();
    await refuseMail(world, sweep);
    expect((await record("build"))?.terminalNotifiedAt).toBeUndefined();
    expect(await waitingOn()).toMatchObject({ pending: {}, unsure: {}, stopped: {} });
    await sweep();
    expect(await told()).toHaveLength(1);
  });

  test("is not counted once its record is gone from its machine", async () => {
    const { leaf, sweep, waitingOn } = await setup({ message: false });
    leaf.pipeline = null;
    leaf.environment = null;
    await sweep();
    expect(await waitingOn()).toMatchObject({ pending: {}, unsure: {}, stopped: {} });
  });

  test("on this machine is not counted while its notice is refused", async () => {
    const { world, sweep, waitingOn, environmentId } = await setup({ local: true, message: false });
    await savePipeline(world.storage, localPipeline(world, environmentId, failed));
    await refuseMail(world, sweep);
    expect((await waitingOn()).pending).toEqual({});
  });
});

test("a start that failed keeps a reservation, which is not counted", async () => {
  const { world, main, save, waitingOn } = await setup({ message: false, followsBuild: false });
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
  // The retry is the only one that counts.
  await save({ id: "retry" });
  expect((await waitingOn()).pending).toEqual({ builds: 1 });
});

test("a build whose machine is silent is a sure wake for five minutes, then unsure", async () => {
  expect(REMOTE_WORK_UNREADABLE_MS).toBe(5 * 60_000);
  const { leaf, sweep, waitingOn } = await setup({ message: false });
  await sweep();
  const readAt = Date.now();
  leaf.reachable = false;
  setSystemTime(readAt + REMOTE_WORK_UNREADABLE_MS - 1_000);
  await sweep();
  expect(await waitingOn()).toMatchObject({ pending: { builds: 1 }, unsure: {} });
  setSystemTime(readAt + REMOTE_WORK_UNREADABLE_MS + 1_000);
  await sweep();
  expect(await waitingOn()).toMatchObject({ pending: {}, unsure: { builds: 1 } });
  // It answers again.
  leaf.reachable = true;
  await sweep();
  expect(await waitingOn()).toMatchObject({ pending: { builds: 1 }, unsure: {} });
});

test("a build in a phase this version does not know is unsure after five minutes", async () => {
  const { leaf, sweep, waitingOn, list } = await setup({ message: false });
  await sweep();
  const readAt = Date.now();
  leaf.pipeline = building({ phase: "deploying" as never });
  for (const minutes of [1, 2, 3, 4]) {
    setSystemTime(readAt + minutes * 60_000);
    await sweep();
    expect(await waitingOn()).toMatchObject({ pending: { builds: 1 }, unsure: {} });
  }
  setSystemTime(readAt + REMOTE_WORK_UNREADABLE_MS + 1_000);
  await sweep();
  expect(await waitingOn()).toMatchObject({ pending: {}, unsure: { builds: 1 } });
  expect(await list()).toEqual([{ associationId: "build", standing: "unsure" }]);
});

test("records already stuck are corrected by the first sweep after a restart", async () => {
  const { world, leaf, save, waitingOn } = await setup();
  await save({ id: "deleted", resourceId: "99999999-2222-4333-8444-555555555555" });
  leaf.pipeline = ended();
  const byId = leaf.access.workflow.bind(leaf.access);
  spyOn(leaf.access, "workflow").mockImplementation(async (nodeId, kind, id) =>
    id === PIPELINE_ID ? byId(nodeId, kind, id) : null,
  );
  await world.restart();
  world.coordinator.setRemoteAccess(leaf.access);
  await world.coordinator.reconcileWorkflowNotifications();
  await world.coordinator.reconcileWorkerDelegations();
  expect(
    await readCoordinatorWaitingOn(world.storage, {
      coordinatorId: world.coordinatorId,
      projectId: world.projectId,
      readings: world.coordinator.workReadings,
    }),
  ).toMatchObject({ total: 0, pending: {}, unsure: {} });
  expect(await waitingOn()).toMatchObject({ total: 0 });
});

test("the open work list and the line name the same work", async () => {
  const { leaf, sweep, waitingOn, list } = await setup();
  await sweep();
  expect(await waitingOn()).toMatchObject({ names: ["parser-fix"], total: 1 });
  expect(await list()).toEqual([
    { associationId: "message", standing: "pending", name: "parser-fix" },
    { associationId: "build", standing: "pending" },
  ]);
  leaf.pipeline = ended();
  await sweep();
  expect(await waitingOn()).toMatchObject({ total: 0, pending: {} });
  expect(await list()).toEqual([]);
});

test("a Multi Review reviewer is read from its review", () => {
  const sessionKey = "multi-review:review-1:reviewer:0";
  const tab = pipelineWorkerTabId(sessionKey);
  expect(pipelineWorkerRun(tab)).toEqual({ kind: "multi-review", id: "review-1" });
  expect(pipelineWorkerRun("startup-agent")).toBeNull();
  const review = (phase: string, status: string) =>
    ({
      id: "review-1",
      environmentId: "env-1",
      phase,
      reviewers: [{ sessionKey, providerSessionId: "s", status, agent: "codex" }],
    }) as unknown as MultiReviewWorkflow;
  expect(readPipelineWorker(tab, review("reviewing", "running"))).toMatchObject({
    runState: "active",
    turn: "working",
  });
  expect(readPipelineWorker(tab, review("consolidating", "completed"))).toMatchObject({
    runState: "active",
    ended: "completed",
  });
  expect(readPipelineWorker(tab, review("cancelled", "running"))).toMatchObject({
    runState: "ended",
    ended: "stopped",
  });
  expect(readPipelineWorker(tab, null)).toMatchObject({ runState: "gone", ended: "stopped" });
  // A record this build cannot read, a partial one or another run's is no evidence.
  expect(readPipelineWorker(tab, { reviewers: [] })).toBeNull();
  const live = review("reviewing", "running");
  expect(readPipelineWorker(tab, { ...live, reviewers: undefined })).toBeNull();
  expect(readPipelineWorker(tab, { ...live, environmentId: undefined })).toBeNull();
  expect(readPipelineWorker(tab, { ...live, id: "review-2" })).toBeNull();
  // A whole record that no longer lists it is: its step was restarted.
  expect(readPipelineWorker(tab, { ...live, reviewers: [] })).toMatchObject({
    runState: "active",
    ended: "stopped",
  });
});
