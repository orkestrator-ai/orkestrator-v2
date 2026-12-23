import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import type {
  AgentInteractionRequest,
  AgentInteractionResolution,
} from "@orkestrator/protocol/agent-interactions";
import { UNATTENDED_AGENT_INTERACTION_POLICY } from "@orkestrator/protocol/agent-interactions";
import type { BuildPipeline } from "@orkestrator/protocol/build-pipeline";
import { pipelineWorkerTabId } from "@orkestrator/protocol/pipeline-worker-mail";
import type { WorkerPlanView } from "@orkestrator/protocol/worker-plans";
import { MailWorld } from "../agent-mail-world-test-support.js";
import { BackendRuntime } from "../backend-runtime.js";
import type { CommandContext, CommandHandler } from "../commands/context.js";
import { createCommandRegistry } from "../commands/registry.js";
import { ControlMcpServer } from "../control-mcp/server.js";
import { coordinatorRoleCapabilities, type CoordinatorControlScope } from "../control-mcp/tools.js";
import { buildPipelineStatus } from "../coordinator/build-pipeline-status.js";
import { createEnvironment } from "../storage/service.js";
import type { BuildPipelineProvider } from "./provider.js";
import { BuildPipelineService } from "./service.js";
import { PIPELINE_PLAN_WAIT_MS, stageInteractionPolicy } from "./worker-plans.js";

/** A real pipeline, coordinator and tool dispatch. Only the step's agent is a fake. */

const PLAN = "# Plan\n\n1. Add the step";
const LAUNCH = "launch-1";

let world: MailWorld;
let mcp: ControlMcpServer;
let pipelines: BuildPipelineService;
let scope: CoordinatorControlScope;
let environmentId: string;
let requests: AgentInteractionRequest[];
/** What the step's running agent reports beside its status. */
let tasks: { id: string; description: string; status: "running" }[];
const resolve = mock(
  async (sessionId: string, interactionId: string, _resolution: AgentInteractionResolution) => {
    requests = requests.filter((request) => request.id !== interactionId);
    return { result: "applied" as const, sessionId, interactionId, revision: 2 };
  },
);
const hold = mock(async (sessionId: string, interactionId: string) => ({
  result: "applied" as const,
  sessionId,
  interactionId,
  revision: 2,
}));

function request(
  sessionId: string,
  overrides: Partial<AgentInteractionRequest> = {},
): AgentInteractionRequest {
  const now = Date.now();
  return {
    version: 1,
    id: "plan-1",
    provider: "claude",
    kind: "plan-approval",
    origin: "build-pipeline",
    sessionId,
    state: "pending",
    revision: 1,
    createdAt: now,
    updatedAt: now,
    presentation: { title: "Approve the plan", body: PLAN, questions: [], planAvailable: true },
    ...overrides,
  };
}

async function stored(id: string): Promise<BuildPipeline> {
  return (await world.storage.getBuildPipeline(id))!.snapshot as BuildPipeline;
}

async function building(coordinatorLaunchId?: string) {
  const started = await pipelines.start(
    {
      taskId: "task-1",
      projectId: world.projectId,
      environmentType: "local",
      agentType: "claude",
      taskTitle: "Add a step",
      taskSnapshot: {
        title: "Add a step",
        description: "Do it",
        acceptanceCriteria: "Done",
        comments: [],
        images: [],
      },
      existingEnvironmentId: environmentId,
    },
    coordinatorLaunchId,
  );
  await pipelines.advanceNow(started.id);
  await pipelines.advanceNow(started.id);
  const running = await stored(started.id);
  expect(running.phase).toBe("building");
  const session = running.sessions[running.currentSessionIndex]!;
  return { id: started.id, session, tabId: pipelineWorkerTabId(session.sessionKey) };
}

async function call(name: string, args: Record<string, unknown>) {
  const result = await mcp.callCoordinatorTool(scope, name, { environmentId, ...args });
  return {
    isError: result.isError === true,
    text: result.text,
    value: result.isError ? {} : (JSON.parse(result.text) as Record<string, unknown>),
  };
}

const plan = async (tabId: string) =>
  (await call("get_tab_state", { tabId })).value.plan as WorkerPlanView;

let sent = 0;
const answer = (tabId: string, input: Record<string, unknown>) =>
  call("answer_worker_question", { requestId: `answer-${++sent}`, tabId, plan: input });

beforeEach(async () => {
  resolve.mockClear();
  hold.mockClear();
  requests = [];
  tasks = [];
  world = await MailWorld.create();
  const environment = createEnvironment(world.projectId, {
    name: "build",
    environmentType: "local",
  });
  Object.assign(environment, {
    status: "running",
    worktreePath: world.root,
    setupScriptsComplete: true,
  });
  await world.storage.addEnvironment(environment);
  environmentId = environment.id;
  let sessions = 0;
  const provider = {
    agent: "claude",
    registerSession: () => undefined,
    createSession: async (phase: string) => `${phase}-${++sessions}`,
    send: async () => undefined,
    status: async () => (requests.length ? "blocked" : "running"),
    observeSession: async () => ({
      status: requests.length ? "blocked" : "running",
      activity: { backgroundTasks: tasks },
    }),
    messages: async () => [],
    structured: async () => null,
    abort: async () => undefined,
    interactions: {
      listPendingInteractions: async () => ({ version: 1, revision: 1, requests }),
      resolveInteraction: resolve,
      holdInteraction: hold,
    },
  } as unknown as BuildPipelineProvider;
  const commands = createCommandRegistry();
  const invoke = async <T>(command: string): Promise<T> => {
    if (command === "get_environment_uncommitted_paths")
      return { head: "1".repeat(40), paths: [] } as T;
    if (["start_environment", "run_environment_setup"].includes(command))
      return (await world.storage.getEnvironment(environmentId)) as T;
    if (command === "update_environment_agent_settings")
      return (await world.storage.getEnvironment(environmentId)) as T;
    if (command === "get_kanban_tasks") return [] as T;
    return undefined as T;
  };
  pipelines = new BuildPipelineService(world.storage, invoke, {
    autoAdvance: false,
    provider: async () => provider,
  });
  const context = {
    storage: world.storage,
    coordinators: world.coordinator,
    emit: () => undefined,
    runtime: new BackendRuntime({ emit: () => undefined }),
    buildPipelines: pipelines,
  } as unknown as CommandContext;
  commands.set("get_build_pipeline_session_projection", (async () => ({
    composer: { selectedModeId: "plan" },
  })) as CommandHandler);
  mcp = new ControlMcpServer(
    world.root,
    async <T>(command: string, args = {}) => (await commands.get(command)!(args, context)) as T,
  );
  const conversation = (await world.coordinator.ensure(world.projectId)).workspace
    .conversations[0]!;
  scope = {
    role: "coordinator",
    projectId: world.projectId,
    coordinatorId: world.coordinatorId,
    conversationId: conversation.id,
    mailboxIncarnationId: conversation.mailboxIncarnationId!,
    capabilities: coordinatorRoleCapabilities("main"),
  };
});

afterEach(async () => {
  await mcp.stop();
  await pipelines.shutdown();
  await world.close();
});

/** The record `start_build_pipeline` leaves: this coordinator started that pipeline. */
const associate = (pipelineId: string, id = LAUNCH) =>
  world.storage.coordinators.saveCoordinatorWorkflowAssociation({
    id,
    projectId: world.projectId,
    coordinatorId: world.coordinatorId,
    conversationId: scope.conversationId,
    kind: "build-pipeline",
    createdEnvironmentId: environmentId,
    resourceId: pipelineId,
    requestId: id,
    createdAt: new Date().toISOString(),
  });

describe("a pipeline step's plan", () => {
  test("waits, tells its coordinator how to read it, and is accepted there", async () => {
    const { id, session, tabId } = await building(LAUNCH);
    await associate(id);
    expect((await plan(tabId)).state).toBe("planning");

    requests = [request(session.sdkSessionId)];
    await pipelines.advanceNow(id);
    await pipelines.advanceNow(id);
    expect(resolve).not.toHaveBeenCalled();
    expect(hold).toHaveBeenCalledTimes(1);
    const waiting = await stored(id);
    expect(waiting.phase).toBe("building");
    const status = buildPipelineStatus(waiting as never, id)!;
    expect(status.headline).toBe("has a plan waiting to be accepted");
    expect(status.tools.join(" ")).toContain(tabId);
    expect(status.details.join(" ")).toContain("answer_worker_question");
    expect(JSON.stringify(waiting)).not.toContain("Add the step");
    expect(JSON.stringify(status)).not.toContain(PLAN);

    const view = await plan(tabId);
    expect(view).toMatchObject({ state: "waiting" });
    expect(view.text).toContain(PLAN);
    const accepted = await answer(tabId, { planId: view.planId, decision: "accept" });
    expect(accepted.value).toMatchObject({ result: "accepted", planId: view.planId });
    expect(resolve.mock.calls[0]).toEqual([
      session.sdkSessionId,
      "plan-1",
      expect.objectContaining({ action: "answer" }),
    ]);
    const after = await stored(id);
    expect(after.planWaiting).toBeUndefined();
    expect(after.sessions[after.currentSessionIndex]!.planDecisions).toEqual([
      { planId: view.planId!, decision: "accepted", by: "coordinator", at: expect.any(String) },
    ]);

    const again = await answer(tabId, { planId: view.planId, decision: "accept" });
    expect(again.value).toMatchObject({ result: "accepted", repeated: true });
    expect(resolve).toHaveBeenCalledTimes(1);
    await pipelines.advanceNow(id);
    expect((await stored(id)).phase).toBe("building");
  });

  test("is sent back with the coordinator's comment", async () => {
    const { id, session, tabId } = await building(LAUNCH);
    await associate(id);
    requests = [request(session.sdkSessionId)];
    const { planId } = await plan(tabId);
    const returned = await answer(tabId, { planId, decision: "revise", comment: "Smaller steps" });
    expect(returned.value).toMatchObject({ result: "returned" });
    expect(resolve.mock.calls[0]![2]).toMatchObject({
      action: "decline",
      feedback: expect.stringContaining("Smaller steps"),
    });
  });

  test("another request beside it, or after it is accepted, is still refused", async () => {
    const { id, session, tabId } = await building(LAUNCH);
    await associate(id);
    const command = (requestId: string) =>
      request(session.sdkSessionId, {
        id: requestId,
        kind: "question",
        presentation: { title: "Which one?", questions: [] },
      });
    requests = [request(session.sdkSessionId), command("beside")];
    await pipelines.advanceNow(id);
    expect(resolve.mock.calls.map((entry) => [entry[1], entry[2].action])).toEqual([
      ["beside", "decline"],
    ]);
    const { planId } = await plan(tabId);
    await answer(tabId, { planId, decision: "accept" });
    requests = [request(session.sdkSessionId, { id: "run", kind: "command-approval" })];
    await pipelines.advanceNow(id);
    expect(resolve.mock.calls.at(-1)![1]).toBe("run");
    expect(resolve.mock.calls.at(-1)![2].action).toBe("deny");
    expect((await stored(id)).phase).toBe("failed");
  });

  test("nobody answers for an hour: it is refused, as an unattended plan always was", async () => {
    const { id, session, tabId } = await building(LAUNCH);
    await associate(id);
    requests = [request(session.sdkSessionId)];
    await pipelines.advanceNow(id);
    const record = (await world.storage.getBuildPipeline(id))!;
    const snapshot = record.snapshot as BuildPipeline;
    snapshot.planWaiting!.since = new Date(Date.now() - PIPELINE_PLAN_WAIT_MS - 1).toISOString();
    await world.storage.saveBuildPipeline(
      id,
      snapshot.projectId,
      snapshot.environmentId,
      record.version,
      snapshot,
      record.revision,
    );
    const { planId } = await plan(tabId);
    await pipelines.advanceNow(id);
    expect(resolve.mock.calls[0]![2].action).toBe("deny");
    expect((await stored(id)).phase).toBe("failed");
    const late = await answer(tabId, { planId, decision: "accept" });
    expect(late.value).toMatchObject({ result: "stale" });
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  test("a plan that ends in the same pass the running step's activity changed fails nothing", async () => {
    const { id, session } = await building(LAUNCH);
    await associate(id);
    await pipelines.advanceNow(id);
    requests = [request(session.sdkSessionId)];
    await pipelines.advanceNow(id);
    expect((await stored(id)).planWaiting).toBeDefined();
    // The agent gave the plan up and went on: this pass clears the wait, then
    // saves again for the task card.
    requests = [];
    tasks = [{ id: "task-1", description: "Run the tests", status: "running" }];
    await pipelines.advanceNow(id);
    const after = await stored(id);
    expect(after.error).toBeUndefined();
    expect(after.phase).toBe("building");
    expect(after.planWaiting).toBeUndefined();
    expect(after.sessions[after.currentSessionIndex]!.activity?.backgroundTasks).toHaveLength(1);
  });

  for (const how of ["the user", "the coordinator"] as const)
    test(`a step started again by ${how} after the hour does not inherit the refused plan`, async () => {
      const { id, session } = await building(LAUNCH);
      await associate(id);
      requests = [request(session.sdkSessionId)];
      await pipelines.advanceNow(id);
      const record = (await world.storage.getBuildPipeline(id))!;
      const snapshot = record.snapshot as BuildPipeline;
      snapshot.planWaiting!.since = new Date(Date.now() - PIPELINE_PLAN_WAIT_MS - 1).toISOString();
      await world.storage.saveBuildPipeline(
        id,
        snapshot.projectId,
        snapshot.environmentId,
        record.version,
        snapshot,
        record.revision,
      );
      await pipelines.advanceNow(id);
      const failed = await stored(id);
      expect(failed.phase).toBe("failed");
      expect(failed.planWaiting).toBeUndefined();

      if (how === "the user") await pipelines.retryInteractionFailure(id);
      else await pipelines.restartForCoordinator(id, undefined);
      tasks = [{ id: "task-1", description: "Run the tests", status: "running" }];
      await pipelines.advanceNow(id);
      await pipelines.advanceNow(id);
      const again = await stored(id);
      expect(again.error).toBeUndefined();
      expect(again.phase).toBe("building");
      const current = again.sessions[again.currentSessionIndex]!;
      expect(current.sdkSessionId).not.toBe(session.sdkSessionId);
      expect(current.activity?.backgroundTasks).toHaveLength(1);
      // Its own plan is a new wait, with its own hour.
      requests = [request(current.sdkSessionId)];
      await pipelines.advanceNow(id);
      expect((await stored(id)).planWaiting?.sessionKey).toBe(current.sessionKey);
      expect((await stored(id)).phase).toBe("building");
    });

  test("a pipeline this coordinator did not start is not its to answer", async () => {
    const { id, session, tabId } = await building(LAUNCH);
    // Followed, or started by someone else: a different launch.
    await associate(id, "another-launch");
    requests = [request(session.sdkSessionId)];
    const { planId } = await plan(tabId);
    const refused = await answer(tabId, { planId, decision: "accept" });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("did not start that pipeline");
    expect(resolve).not.toHaveBeenCalled();
  });

  test("a pipeline no coordinator started refuses a plan at once, as before", async () => {
    const { id, session } = await building();
    requests = [request(session.sdkSessionId)];
    await pipelines.advanceNow(id);
    expect(resolve.mock.calls[0]![2].action).toBe("deny");
    expect(((await stored(id)) as { planWaiting?: unknown }).planWaiting).toBeUndefined();
  });

  test("only a step that may build waits", () => {
    const own = { coordinatorLaunchId: LAUNCH } as Pick<BuildPipeline, "coordinatorLaunchId">;
    expect(stageInteractionPolicy(own, true)).toBe(UNATTENDED_AGENT_INTERACTION_POLICY);
    expect(stageInteractionPolicy({}, false)).toBe(UNATTENDED_AGENT_INTERACTION_POLICY);
    const policy = stageInteractionPolicy(own, false);
    // Everything but the plan is answered as it always was.
    expect(policy).toEqual({
      ...UNATTENDED_AGENT_INTERACTION_POLICY,
      kinds: { ...UNATTENDED_AGENT_INTERACTION_POLICY.kinds, "plan-approval": "await-user" },
    });
  });
});
