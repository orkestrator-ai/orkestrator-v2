import { COORDINATOR_WORKFLOW_STATUS_WAKE } from "@orkestrator/protocol/coordinator";
import {
  isMultiReviewWorkflow,
  MULTI_REVIEW_WORKFLOW_VERSION,
  type MultiReviewPhase,
  type MultiReviewWorkflow,
} from "@orkestrator/protocol/multi-review";
import { newReviewValidationRun } from "@orkestrator/protocol/review-workflow";
import { unknownBackendCommandMessage } from "@orkestrator/protocol/unknown-command";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import path from "node:path";

import { MailWorld, type MailActor } from "../agent-mail-world-test-support.js";
import { BackendRuntime } from "../backend-runtime.js";
import { ControlMcpServer } from "../control-mcp/server.js";
import { coordinatorRoleCapabilities, type CoordinatorControlScope } from "../control-mcp/tools.js";
import { cleanReport } from "../review/service-test-support.js";
import { MultiReviewService } from "../review/service.js";
import { createEnvironment, createProject, StorageService } from "../storage/service.js";
import type { CommandContext, CommandHandler } from "./context.js";
import { createCommandRegistry } from "./registry.js";

// A coordinator resuming a paused Multi Review, here and on a connected node:
// the real tool, scope check, commands, review service and stores on both. Only
// the node transport, the turn state and the supervisor's next pass (its work
// after a resume is `review/validation-unread.test.ts`) are simulated.

const LEAF = "bk_leaf";
const REVIEW = "review-1";
const AT = new Date(0).toISOString();

let world: MailWorld;
let main: MailActor;
let mcp: ControlMcpServer;
let scope: CoordinatorControlScope;
let leaf: StorageService;
let services: MultiReviewService[];
let projects: { local: string; leaf: string };
/** Commands the review services sent to their environments. */
let environmentCalls: string[];
let routed: string[];
let turn: "working" | "idle";
/** What an older machine does not know, and what it answers instead of its command. */
let unknownThere: string | undefined;
let loseAnswer: string | undefined;

const tool = (input: Record<string, unknown> = {}, as: Partial<CoordinatorControlScope> = {}) =>
  mcp.callCoordinatorTool({ ...scope, ...as }, "resume_multi_review", {
    workflowId: REVIEW,
    ...input,
  });

/** The record as `stopUnread` leaves it: paused by itself, its tests left running. */
function stoppedUnread(): Partial<MultiReviewWorkflow> {
  return {
    phase: "paused",
    pausedFromPhase: "preparing",
    pausedStep: "prepare",
    error: "The environment did not answer. Resume to ask again: what has finished is kept.",
    validationRun: {
      ...newReviewValidationRun("run-1", {
        headRef: "a".repeat(40),
        commands: [],
        limitations: ["None"],
      }),
      status: "running",
      startedAt: AT,
      unread: { tries: 30, retryAt: AT, exhausted: true },
    },
  };
}

/** The record as the user's Pause leaves it, in any release. */
const pausedByUser: Partial<MultiReviewWorkflow> = {
  phase: "paused",
  pausedFromPhase: "preparing",
  pausedStep: "prepare",
};

async function saveReview(where: "local" | "leaf", change: Partial<MultiReviewWorkflow>) {
  const storage = where === "local" ? world.storage : leaf;
  const environmentId = `env-${where}`;
  const workflow: MultiReviewWorkflow = {
    version: MULTI_REVIEW_WORKFLOW_VERSION,
    controller: "backend",
    id: REVIEW,
    environmentId,
    projectId: projects[where],
    targetBranch: "main",
    phase: "preparing",
    reviewers: [{ id: "reviewer-1", agent: "claude", model: "opus", status: "pending" }],
    addressFindingsModel: { agent: "codex", model: "gpt-6" },
    createdAt: AT,
    updatedAt: AT,
    backendRevision: 1,
    ...change,
  };
  await storage.saveMultiReviewWorkflow(REVIEW, environmentId, 1, workflow);
  return workflow;
}

const stored = async (where: "local" | "leaf") =>
  (await (where === "local" ? world.storage : leaf).getMultiReviewWorkflow(REVIEW))!
    .snapshot as MultiReviewWorkflow;

const follows = async () =>
  (await world.storage.coordinators.listCoordinatorWorkflowAssociations(world.projectId)).filter(
    (item) => item.kind === "multi-review",
  );

const follow = (extra: Record<string, unknown> = {}) =>
  world.storage.coordinators.saveCoordinatorWorkflowAssociation({
    id: "follow",
    projectId: scope.projectId,
    coordinatorId: scope.coordinatorId,
    conversationId: scope.conversationId,
    kind: "multi-review",
    resourceId: REVIEW,
    requestId: "launch",
    createdAt: AT,
    ...extra,
  });

async function notices() {
  await world.coordinator.reconcileWorkflowNotifications();
  await world.coordinator.statusWakes.settled();
  await world.deliver();
}

beforeEach(async () => {
  world = await MailWorld.create({ statusWakes: { coalesceMs: 0 } });
  main = await world.main();
  const gitUrl = "https://github.com/acme/site.git";
  await world.storage.updateProject(world.projectId, { gitUrl });
  leaf = new StorageService(path.join(world.root, "leaf"));
  await leaf.init();
  const project = await leaf.addProject(createProject(gitUrl, path.join(world.root, "checkout")));
  projects = { local: world.projectId, leaf: project.id };
  for (const where of ["local", "leaf"] as const) {
    const environment = createEnvironment(projects[where], {
      name: "worker",
      environmentType: "local",
    });
    environment.id = `env-${where}`;
    await (where === "local" ? world.storage : leaf).addEnvironment(environment);
  }
  environmentCalls = [];
  routed = [];
  turn = "working";
  unknownThere = undefined;
  loseAnswer = undefined;
  services = [world.storage, leaf].map((storage) => {
    const service = new MultiReviewService(
      storage,
      async <T>(command: string): Promise<T> => {
        environmentCalls.push(command);
        throw new Error(`Unexpected ${command}`);
      },
      { autoAdvance: false },
    );
    spyOn(service, "advanceNow").mockResolvedValue(undefined);
    return service;
  });
  const commands = createCommandRegistry();
  const runtime = () => new BackendRuntime({ emit: () => undefined });
  const leafContext = {
    storage: leaf,
    emit: () => undefined,
    runtime: runtime(),
    multiReviews: services[1],
  } as unknown as CommandContext;
  const rootContext = {
    storage: world.storage,
    coordinators: world.coordinator,
    multiReviews: services[0],
    nativeAgents: { sessionTurnActivitySnapshot: () => turn },
    nodes: { status: async () => ({ nodeId: "bk_command", mode: "command" }) },
    nodePortal: {
      summaries: async () => ({
        selfId: "bk_command",
        nodes: [
          {
            nodeId: LEAF,
            available: true,
            view: { displayName: "Build node" },
            projects: [{ ref: { projectId: project.id }, repositoryHint: "github.com/acme/site" }],
          },
        ],
      }),
      invokeOnNode: async ({ command, args }: { command: string; args: never }) => {
        routed.push(command);
        if (command === unknownThere) throw new Error(unknownBackendCommandMessage(command));
        const result = await (commands.get(command) as CommandHandler)(args, leafContext);
        return command === loseAnswer ? { outcome: "unknown" } : { outcome: "ok", result };
      },
    },
    runtime: runtime(),
  } as unknown as CommandContext;
  mcp = new ControlMcpServer(
    world.root,
    async <T>(command: string, args = {}, options?: { signal?: AbortSignal }) =>
      (await commands.get(command)!(args, rootContext, options)) as T,
  );
  await world.storage.patchRepositorySettings(world.projectId, {
    coordinatorOtherEnvironments: true,
  });
  await world.coordinator.assignConversationAgent(world.projectId, main.conversationId!, "claude");
  const { workspace } = await world.coordinator.ensure(world.projectId);
  const conversation = workspace.conversations.find((item) => item.role === "main")!;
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
  await mcp?.stop();
  for (const service of services) await service.shutdown();
  await world.close();
});

/** The conversation's newest turn came from the user, or from mail. */
async function turnFrom(origin: "user" | "mail") {
  const lastTurnStartedAt = new Date().toISOString();
  await world.storage.coordinators.mutateCoordinatorWorkspace(world.projectId, (workspace) => ({
    ...workspace!,
    conversations: workspace!.conversations.map((conversation) =>
      conversation.id === scope.conversationId
        ? { ...conversation, lastTurnOrigin: origin, lastTurnStartedAt }
        : conversation,
    ),
  }));
}

for (const where of ["local", "leaf"] as const) {
  const on = where === "leaf" ? { nodeId: LEAF } : {};

  test(`a review that stopped by itself goes on from its paused step (${where})`, async () => {
    const before = await saveReview(where, {
      ...stoppedUnread(),
      reviewers: [
        {
          id: "reviewer-1",
          agent: "claude",
          model: "opus",
          status: "completed",
          report: cleanReport,
        },
      ] as MultiReviewWorkflow["reviewers"],
    });
    // Nobody asked: the wake that told the coordinator started this turn.
    await turnFrom("mail");
    const resumed = await tool(on);
    expect(resumed).toMatchObject({
      isError: false,
      structuredContent: {
        workflowId: REVIEW,
        step: "prepare",
        phase: "preparing",
        followed: true,
        delivery: "async",
        wake: COORDINATOR_WORKFLOW_STATUS_WAKE,
        ...on,
      },
    });
    const after = await stored(where);
    expect(after.phase).toBe("preparing");
    expect(after.pausedStep).toBeUndefined();
    expect(after.error).toBeUndefined();
    // The same test run and the finished reviewer are still there, and nothing was stopped.
    expect(after.validationRun).toMatchObject({ id: "run-1", status: "running" });
    expect(after.validationRun?.unread).toBeUndefined();
    expect(after.reviewers).toEqual(before.reviewers);
    expect(environmentCalls).toEqual([]);
    expect(routed.includes("resume_multi_review_step")).toBe(where === "leaf");
  });

  test(`a review the user paused stays paused unless they ask in this turn (${where})`, async () => {
    await saveReview(where, pausedByUser);
    await turnFrom("user");
    const unasked = await tool(on);
    expect(unasked.isError).toBe(true);
    expect(unasked.text).toContain("The user paused this Multi Review by hand");

    // Saying they asked is not enough outside a turn they started themselves.
    await turnFrom("mail");
    const fromMail = await tool({ ...on, userAsked: true });
    await turnFrom("user");
    const scheduled = await tool({ ...on, userAsked: true }, { turnOrigin: "user" });
    turn = "idle";
    const late = await tool({ ...on, userAsked: true });
    for (const refused of [fromMail, scheduled, late]) {
      expect(refused.isError).toBe(true);
      expect(refused.text).toContain("only in a turn the user started");
    }
    expect(await stored(where)).toMatchObject(pausedByUser);
    expect(await follows()).toEqual([]);

    turn = "working";
    const asked = await tool({ ...on, userAsked: true });
    expect(asked).toMatchObject({ isError: false, structuredContent: { phase: "preparing" } });
    expect((await stored(where)).phase).toBe("preparing");
  });

  test(`a coordinator that may not act there resumes nothing (${where})`, async () => {
    await saveReview(where, stoppedUnread());
    await world.storage.patchRepositorySettings(world.projectId, {}, [
      "coordinatorOtherEnvironments",
    ]);
    const refused = await tool(on);
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("did not create that environment");
    expect((await stored(where)).phase).toBe("paused");
  });
}

test.each<[MultiReviewPhase, string]>([
  ["preparing", "already running"],
  ["reviewing", "already running"],
  ["consolidating", "already running"],
  ["addressing-findings", "already running"],
  ["ready", "address_multi_review"],
  ["interactive", "Address Findings session"],
  ["completed", "has finished"],
  ["cancelling", "do not start another"],
  ["cancelled", "do not start another"],
  ["failed", "restart the failed step"],
])("a %s review is refused with its state and what to do", async (phase, next) => {
  await saveReview("local", { phase });
  const refused = await tool();
  expect(refused.isError).toBe(true);
  expect(refused.text).toContain(`is ${phase}, not paused`);
  expect(refused.text).toContain("Nothing was resumed");
  expect(refused.text).toContain(next);
  expect((await stored("local")).phase).toBe(phase);
});

test("a review of another project, or none, is not found", async () => {
  expect((await tool()).text).toContain("not found in this project");
  await saveReview("local", { ...stoppedUnread(), projectId: "other" });
  expect((await tool()).text).toContain("not found in this project");
});

test("a pause the user makes meanwhile is kept", async () => {
  await saveReview("local", stoppedUnread());
  const read = world.storage.getMultiReviewWorkflow.bind(world.storage);
  const resume = services[0]!.resumeStep.bind(services[0]);
  spyOn(services[0]!, "resumeStep").mockImplementationOnce(async (...args) => {
    await saveReview("local", pausedByUser);
    return resume(...args);
  });
  const refused = await tool();
  expect(refused.isError).toBe(true);
  expect(refused.text).toContain("The user paused this review");
  expect((await read(REVIEW))!.snapshot).toMatchObject(pausedByUser);
});

test("an older machine without the command is a clear refusal", async () => {
  await saveReview("leaf", stoppedUnread());
  unknownThere = "resume_multi_review_step";
  const refused = await tool({ nodeId: LEAF });
  expect(refused.isError).toBe(true);
  expect(refused.text).toContain("Build node runs an older Orkestrator");
  expect(refused.text).toContain("update it");
  expect(await follows()).toEqual([]);
});

test("a lost answer says to read the review, and the next call finds it running", async () => {
  await saveReview("leaf", stoppedUnread());
  loseAnswer = "resume_multi_review_step";
  const lost = await tool({ nodeId: LEAF });
  expect(lost.isError).toBe(true);
  expect(lost.text).toContain("outcome is unknown");
  expect(lost.text).toContain("get_multi_review");
  expect((await tool({ nodeId: LEAF })).text).toContain("is preparing, not paused");
});

test("the pause is told with the tool, and the resumed review wakes the coordinator again", async () => {
  await saveReview("local", stoppedUnread());
  await follow();
  await notices();
  expect(world.wakes(main)).toBe(1);
  expect(world.deliveredPrompts(main).join("\n")).toContain("resume_multi_review");
  await world.finishTurn(main);

  expect((await tool()).structuredContent).toMatchObject({ followed: true });
  expect(await follows()).toHaveLength(1);
  await notices();
  expect(world.wakes(main)).toBe(1);

  // It pauses once more, which is news again.
  const again = stoppedUnread();
  again.validationRun!.unread!.retryAt = new Date(60_000).toISOString();
  await saveReview("local", again);
  await notices();
  expect(world.wakes(main)).toBe(2);
});

test("a follow that had ended is opened again", async () => {
  await saveReview("local", stoppedUnread());
  await follow();
  await world.storage.coordinators.markCoordinatorWorkflowNotified("follow", 1);
  expect((await tool()).structuredContent).toMatchObject({ followed: true });
  const [reopened] = await follows();
  expect(reopened?.terminalNotifiedAt).toBeUndefined();
});

test("a review another conversation follows says so", async () => {
  await saveReview("local", stoppedUnread());
  const side = await world.addSide();
  await follow({ conversationId: side.conversationId });
  const resumed = await tool();
  expect(resumed).toMatchObject({ isError: false, structuredContent: { followed: false } });
  expect(resumed.text).toContain("adopt_workflow");
  expect(resumed.structuredContent).not.toHaveProperty("wake");
});

test("the records used here are ones the review's own guard accepts", async () => {
  expect(isMultiReviewWorkflow(await saveReview("local", stoppedUnread()))).toBe(true);
  expect(isMultiReviewWorkflow(await saveReview("local", pausedByUser))).toBe(true);
});
