import { actionHash } from "./action-scope.js";
import { readStoredValue, seedStore, upgradedLaunchReceipt } from "../storage/test-support.js";
import type { CoordinatorWorkflowAssociation } from "@orkestrator/protocol/coordinator";
import { MAX_COORDINATOR_WORKFLOW_ASSOCIATIONS } from "./workflow-retention.js";
import { BackendRuntime } from "../backend-runtime.js";
import { ControlMcpServer } from "../control-mcp/server.js";
import { coordinatorRuntimeId } from "@orkestrator/protocol/coordinator";
import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { StorageService, createEnvironment, createProject } from "../storage/service.js";
import { CoordinatorService } from "./service.js";
import { createCommandRegistry } from "../commands/registry.js";
import type { CommandContext } from "../commands/context.js";
import { runCommand } from "../shell.js";
import type {
  MultiReviewWorkflow,
  MultiReviewActionResult,
  StartMultiReviewInput,
} from "@orkestrator/protocol/multi-review";
import type { ResourceChange } from "@orkestrator/protocol/resource-events";
import type { PaneLayoutMergeInput } from "@orkestrator/protocol/pane-layout-merge";
import { MAX_TABS_PER_ENVIRONMENT, PANE_LAYOUT_VERSION } from "@orkestrator/protocol/pane-layout";
import { missingEnvironmentMessage } from "../missing-environment.js";
import { openMultiReviewTab } from "../review/tab-actions.js";

let root: string;
let storage: StorageService;
let context: CommandContext;
let scope: { projectId: string; coordinatorId: string; conversationId: string };
let environmentId: string;
let commands: ReturnType<typeof createCommandRegistry>;
let changes: ResourceChange[];
const selection = { agent: "codex" as const, model: "default", reasoningEffort: "high" };
let start: ReturnType<
  typeof mock<(input: StartMultiReviewInput, id?: string) => Promise<MultiReviewWorkflow>>
>;
let cancel: ReturnType<typeof mock<(id: string) => Promise<MultiReviewWorkflow>>>;
const input = () => ({
  environmentId,
  requestId: "button-1",
  reviewers: [selection],
  addressFindingsModel: selection,
});
const launch = (overrides = {}) =>
  commands.get("launch_coordinator_multi_review_action")!(
    { scope, input: { ...input(), ...overrides } },
    context,
  ) as Promise<MultiReviewActionResult>;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "ork-review-actions-"));
  const checkout = path.join(root, "checkout");
  await mkdir(checkout);
  for (const args of [
    ["init", "-b", "main"],
    ["config", "user.email", "test@example.invalid"],
    ["config", "user.name", "Test"],
  ])
    await runCommand("git", args, { cwd: checkout });
  await writeFile(path.join(checkout, "README.md"), "fixture\n");
  await runCommand("git", ["add", "."], { cwd: checkout });
  await runCommand("git", ["commit", "-m", "fixture"], { cwd: checkout });
  storage = new StorageService(path.join(root, "data"));
  await storage.init();
  const project = await storage.addProject(createProject("remote", checkout));
  await storage.patchRepositorySettings(project.id, { coordinatorOtherEnvironments: true });
  const coordinator = new CoordinatorService(storage, () => ({
    enabled: true,
    running: true,
    error: null,
  }));
  const snapshot = await coordinator.ensure(project.id);
  scope = {
    projectId: project.id,
    coordinatorId: snapshot.workspace.id,
    conversationId: snapshot.workspace.conversations[0]!.id,
  };
  const environment = createEnvironment(project.id, { name: "fixture", environmentType: "local" });
  Object.assign(environment, { status: "running", setupPhase: "ready", worktreePath: checkout });
  await storage.addEnvironment(environment);
  environmentId = environment.id;
  changes = [];
  storage.setResourceChangeListener((change) => changes.push(change));
  start = mock(async (input: StartMultiReviewInput, id = "primitive-review") => {
    const timestamp = new Date().toISOString();
    const workflow: MultiReviewWorkflow = {
      ...input,
      id,
      version: 1,
      controller: "backend",
      controllerFence: "private-test-fence",
      reviewers: input.reviewers.map((row, i) => ({
        ...row,
        id: `reviewer-${i}`,
        status: "pending",
      })),
      phase: "preparing",
      backendRevision: 0,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    const saved = await storage.createMultiReviewWorkflowIfNoActive(
      id,
      input.environmentId,
      1,
      workflow,
    );
    if (!saved) throw new Error("Another review won admission");
    return { ...workflow, backendRevision: saved.revision };
  });
  cancel = mock(async (id) => {
    const saved = await storage.getMultiReviewWorkflow(id);
    return {
      ...(saved!.snapshot as MultiReviewWorkflow),
      phase: "cancelling",
      cancellingSince: new Date().toISOString(),
    };
  });
  context = {
    storage,
    coordinators: coordinator,
    multiReviews: { start, cancel } as unknown as CommandContext["multiReviews"],
  } as CommandContext;
  commands = createCommandRegistry();
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

test("launch persists the root and selection, announces both resources, and rehydrates without a renderer", async () => {
  const outcome = await launch();
  expect(outcome).toMatchObject({
    outcome: "opened",
    reused: false,
    ui: { status: "opened", paneId: "default" },
  });
  expect(outcome.workflow.controllerFence).toBeUndefined();
  const restored = new StorageService(storage.getDataDir());
  await restored.init();
  expect((await restored.getMultiReviewWorkflow(outcome.workflow.id))?.snapshot).toMatchObject({
    id: outcome.workflow.id,
    addressFindingsModel: selection,
  });
  expect((await restored.getPaneLayout(environmentId))?.root).toMatchObject({
    activeTabId: outcome.ui.tabId,
    tabs: [
      {
        id: outcome.ui.tabId,
        type: "multi-review",
        multiReviewTabData: { workflowId: outcome.workflow.id, environmentId, isLocal: true },
      },
    ],
  });
  expect(changes.some((change) => change.resource === "multi-review")).toBe(true);
  expect(changes.some((change) => change.resource === "pane-layout")).toBe(true);
});

test("a command node's Multi Review starts in the mode it sends", async () => {
  const { requestId: _requestId, ...fields } = input();
  const controllerLaunch = async (reservedId: string, mode?: string, order?: string) => {
    const outcome = (await commands.get("launch_controller_multi_review")!(
      {
        input: { ...fields, requestId: reservedId },
        reservedId,
        ...(mode ? { reviewTestCoverage: mode } : {}),
        ...(order ? { pipelineTestOrder: order } : {}),
      },
      context,
    )) as MultiReviewActionResult;
    expect(outcome).toMatchObject({ reused: false, workflow: { id: reservedId } });
    const saved = (await storage.getMultiReviewWorkflow(reservedId))!;
    await storage.saveMultiReviewWorkflow(
      reservedId,
      environmentId,
      1,
      { ...(saved.snapshot as MultiReviewWorkflow), phase: "cancelled" },
      saved.revision,
    );
    return start.mock.calls.at(-1) as unknown[];
  };

  expect((await controllerLaunch("from-lenient", "lenient")).slice(1)).toEqual([
    "from-lenient",
    "lenient",
  ]);
  expect((await controllerLaunch("from-strict", "strict")).slice(1)).toEqual([
    "from-strict",
    "strict",
  ]);
  // No mode, or one this node does not know, leaves it to this node's settings.
  expect((await controllerLaunch("without-mode")).slice(1)).toEqual(["without-mode"]);
  expect((await controllerLaunch("from-newer", "future")).slice(1)).toEqual(["from-newer"]);
  // The command node's test order decides too.
  expect((await controllerLaunch("ordered", "strict", "after-fixes")).slice(1)).toEqual([
    "ordered",
    "strict",
    "after-fixes",
  ]);
  expect((await controllerLaunch("odd-order", "strict", "sideways")).slice(1)).toEqual([
    "odd-order",
    "strict",
  ]);
});

test("concurrent retries and a fresh registry use the same durable identity and reject changed payloads", async () => {
  const outcomes = await Promise.all(Array.from({ length: 5 }, () => launch()));
  commands = createCommandRegistry();
  const replay = await launch();
  expect(replay.workflow.id).toBe(outcomes[0]!.workflow.id);
  // The same request id again is that request's review, and says so.
  expect(replay.replayed).toBe(true);
  expect(start).toHaveBeenCalledTimes(1);
  await expect(launch({ targetBranch: "changed" })).rejects.toThrow("different payload");
  expect((await storage.getPaneLayout(environmentId))?.root).toMatchObject({
    tabs: [{ type: "multi-review" }],
  });
});

test("a pending receipt recovers the exact saved workflow after receipt completion failed", async () => {
  const complete = storage.coordinators.completeCoordinatorWorkflowAssociation.bind(
    storage.coordinators,
  );
  storage.coordinators.completeCoordinatorWorkflowAssociation = mock(async () => {
    throw new Error("disk unavailable");
  });
  const failed = await launch();
  expect(failed.outcome).toBe("partial");
  expect(failed.recovery).toContain("same requestId");
  storage.coordinators.completeCoordinatorWorkflowAssociation = complete;
  commands = createCommandRegistry();
  expect((await launch()).workflow.id).toBe(failed.workflow.id);
  expect(start).toHaveBeenCalledTimes(1);
});

test("existing active workflows reattach even with a different model selection and full tabs focus their existing root", async () => {
  const first = await launch();
  await fullLayout(first.workflow.id, first.ui.tabId);
  const second = await launch({
    requestId: "new-click",
    addressFindingsModel: { agent: "claude", model: "default" },
  });
  expect(second).toMatchObject({
    outcome: "opened",
    reused: true,
    workflow: { id: first.workflow.id },
    ui: { tabId: first.ui.tabId },
  });
  // Reattaching an active review under a new request id is not a replay.
  expect(second.replayed).toBeUndefined();
  expect(start).toHaveBeenCalledTimes(1);
  expect(cancel).not.toHaveBeenCalled();
  const associations = await storage.coordinators.listCoordinatorWorkflowAssociations(
    scope.projectId,
  );
  expect(associations).toHaveLength(1);
  expect(associations[0]?.requestAliases).toContainEqual(
    expect.objectContaining({ requestId: "new-click" }),
  );
  await expect(
    launch({
      requestId: "new-click",
      targetBranch: "changed",
      addressFindingsModel: { agent: "claude", model: "default" },
    }),
  ).rejects.toThrow("different payload");
});

test("an active review cannot be implicitly associated with another open conversation", async () => {
  await launch();
  const other = await context.coordinators!.createConversation(scope.projectId, "Other");
  const otherScope = {
    ...scope,
    conversationId: other.workspace.selectedConversationId,
  };
  await expect(
    commands.get("launch_coordinator_multi_review_action")!(
      { scope: otherScope, input: { ...input(), requestId: "other-conversation" } },
      context,
    ),
  ).rejects.toThrow("another conversation");
  expect(
    await storage.coordinators.listCoordinatorWorkflowAssociations(scope.projectId),
  ).toHaveLength(1);
});

async function fullLayout(workflowId?: string, tabId?: string) {
  const previous = await storage.getPaneLayout(environmentId);
  await storage.savePaneLayout(
    environmentId,
    {
      version: PANE_LAYOUT_VERSION,
      containerId: null,
      activePaneId: "default",
      root: {
        kind: "leaf",
        id: "default",
        activeTabId: `tab-${MAX_TABS_PER_ENVIRONMENT - 1}`,
        tabs: Array.from({ length: MAX_TABS_PER_ENVIRONMENT }, (_, i) =>
          i === 0 && workflowId
            ? {
                id: tabId,
                type: "multi-review",
                multiReviewTabData: { environmentId, workflowId, isLocal: true },
              }
            : { id: `tab-${i}`, type: "plain" },
        ),
      },
    },
    previous?.revision ?? 0,
  );
}

function consolidatedReport(): NonNullable<MultiReviewWorkflow["consolidatedReport"]> {
  return {
    reviewScope: {
      targetBranch: "main",
      baseRef: "origin/main...HEAD",
      commit: null,
      filesReviewed: [],
      filesSkipped: [],
      filesLeftUncommitted: [],
      commandsRun: [],
      commandsNotRun: [],
      limitations: [],
    },
    whatChanged: {
      overview: "Fixture",
      before: "Before",
      after: "After",
      keyCodeChanges: [],
      userImpact: "None",
    },
    riskProfile: { changeTypes: [], riskAreas: [], overallRisk: "low", reasoning: "Fixture" },
    testResults: { total: 0, passed: 0, failed: 0, notRun: 0, failures: [] },
    strengths: [],
    issues: [],
    testCoverageGaps: [],
    verdict: { ready: "yes", reasoning: "Fixture" },
    summaryOfChange: "Fixture",
    reviewSummary: "Fixture",
  };
}

test("tab limit and environment readiness fail before launch", async () => {
  await fullLayout();
  await expect(launch()).rejects.toThrow(`maximum ${MAX_TABS_PER_ENVIRONMENT}`);
  expect(start).not.toHaveBeenCalled();
  await storage.updateEnvironment(environmentId, { status: "stopped" });
  await expect(launch()).rejects.toThrow("Start the environment");
  expect(start).not.toHaveBeenCalled();
});

test("saved branch and review instruction defaults match the environment button", async () => {
  await storage.updateRepositoryConfig(scope.projectId, {
    defaultBranch: "main",
    prBaseBranch: "develop",
  });
  await storage.updateGlobalConfig({
    ...(await storage.loadConfig()).global,
    reviewInstruction: "Check failure recovery",
    agentSettings: { multiReview: { autoFix: true } },
  });
  const outcome = await launch();
  expect(outcome.workflow).toMatchObject({
    targetBranch: "develop",
    autoAddressFindings: true,
    reviewInstruction: "Check failure recovery",
    reviewers: [expect.objectContaining(selection)],
    addressFindingsModel: selection,
  });
});

test("an explicit blank review instruction clears the saved default for one launch", async () => {
  await storage.updateGlobalConfig({
    ...(await storage.loadConfig()).global,
    reviewInstruction: "Check failure recovery",
  });
  const outcome = await launch({ reviewInstruction: "" });
  expect(outcome.workflow.reviewInstruction).toBeUndefined();
  expect(start).toHaveBeenCalledWith(
    expect.objectContaining({ reviewInstruction: undefined }),
    outcome.workflow.id,
  );
});

test("reattach failure never cancels the already running review", async () => {
  const started = await launch();
  await fullLayout();
  const outcome = await launch({ requestId: "reattach" });
  expect(outcome).toMatchObject({
    outcome: "partial",
    reused: true,
    workflow: { id: started.workflow.id },
  });
  expect(cancel).not.toHaveBeenCalled();
});

test("a generation/readiness change during launch requests cancellation and retains recovery state", async () => {
  const implementation = start.getMockImplementation()!;
  start.mockImplementation(async (input, id) => {
    const workflow = await implementation(input, id);
    await storage.updateEnvironment(environmentId, { status: "stopped" });
    return workflow;
  });
  expect(await launch()).toMatchObject({ outcome: "partial", workflow: { phase: "cancelling" } });
  expect(cancel).toHaveBeenCalledTimes(1);
});

test("immediate cancellation after publication failure is reported without deleting the idempotency evidence", async () => {
  const implementation = start.getMockImplementation()!;
  start.mockImplementation(async (input, id) => {
    const workflow = await implementation(input, id);
    await fullLayout();
    return workflow;
  });
  cancel.mockImplementation(async (id) => ({
    ...((await storage.getMultiReviewWorkflow(id))!.snapshot as MultiReviewWorkflow),
    phase: "cancelled",
  }));
  const outcome = await launch();
  expect(outcome.recovery).toContain("was cancelled");
  expect(await storage.getMultiReviewWorkflow(outcome.workflow.id)).not.toBeNull();
  expect(
    (await storage.coordinators.listCoordinatorWorkflowAssociations(scope.projectId))[0]
      ?.resourceId,
  ).toBe(outcome.workflow.id);
});

test("launch failure creates no orphan tab and retry retains the reserved identity", async () => {
  const implementation = start.getMockImplementation()!;
  start.mockImplementationOnce(async () => {
    throw new Error("Git unavailable");
  });
  await expect(launch()).rejects.toThrow("Git unavailable");
  expect(await storage.getPaneLayout(environmentId)).toBeNull();
  start.mockImplementation(implementation);
  await launch();
  expect(start.mock.calls[0]![1]).toBe(start.mock.calls[1]![1]);
});

test.each([false, true])(
  "publication failure reports cancellation truthfully (cancel fails: %s)",
  async (cancelFails) => {
    const implementation = start.getMockImplementation()!;
    start.mockImplementation(async (input, id) => {
      const workflow = await implementation(input, id);
      await fullLayout();
      return workflow;
    });
    if (cancelFails)
      cancel.mockImplementation(async () => {
        throw new Error("bridge unavailable");
      });
    const outcome = await launch();
    expect(outcome).toMatchObject({ outcome: "partial", ui: { status: "unavailable" } });
    expect(outcome.recovery).toContain(
      cancelFails ? "Cancellation could not be confirmed" : "Cancellation is still in progress",
    );
    expect(await storage.getMultiReviewWorkflow(outcome.workflow.id)).not.toBeNull();
    expect(cancel).toHaveBeenCalledTimes(1);
  },
);

test("CAS retries preserve a concurrent tab addition and a stale renderer intent preserves the review", async () => {
  const save = storage.savePaneLayout.bind(storage);
  let raced = false;
  storage.savePaneLayout = async (id, layout, revision) => {
    if (!raced) {
      raced = true;
      await save(
        id,
        {
          version: PANE_LAYOUT_VERSION,
          containerId: null,
          activePaneId: "default",
          root: {
            kind: "leaf",
            id: "default",
            tabs: [{ id: "concurrent", type: "plain" }],
            activeTabId: "concurrent",
          },
        },
        0,
      );
    }
    return save(id, layout, revision);
  };
  const outcome = await launch();
  const base: PaneLayoutMergeInput = {
    version: PANE_LAYOUT_VERSION,
    containerId: null,
    activePaneId: "default",
    root: {
      kind: "leaf",
      id: "default",
      tabs: [{ id: "concurrent", type: "plain" }],
      activeTabId: "concurrent",
    },
  };
  const desired = structuredClone(base);
  if (desired.root.kind === "leaf") desired.root.tabs.push({ id: "renderer-new", type: "plain" });
  const merged = await storage.applyPaneLayoutIntent(environmentId, base, desired);
  expect(JSON.stringify(merged.root)).toContain(outcome.ui.tabId!);
  expect(JSON.stringify(merged.root)).toContain("renderer-new");
  expect(JSON.stringify(merged.root)).toContain("concurrent");
});

test("root open focuses a legacy ID across panes without confusing reviewer subtabs", async () => {
  const outcome = await launch();
  const previous = await storage.getPaneLayout(environmentId);
  await storage.savePaneLayout(
    environmentId,
    {
      version: PANE_LAYOUT_VERSION,
      containerId: null,
      activePaneId: "left",
      root: {
        kind: "split",
        id: "split",
        direction: "horizontal",
        sizes: [50, 50],
        children: [
          {
            kind: "leaf",
            id: "left",
            activeTabId: "reviewer",
            tabs: [
              {
                id: "reviewer",
                type: "multi-review",
                multiReviewTabData: { workflowId: outcome.workflow.id, reviewerId: "reviewer-0" },
              },
            ],
          },
          {
            kind: "leaf",
            id: "right",
            activeTabId: "plain",
            tabs: [
              {
                id: "legacy-root",
                type: "multi-review",
                multiReviewTabData: { workflowId: outcome.workflow.id },
              },
              { id: "plain", type: "plain" },
            ],
          },
        ],
      },
    },
    previous!.revision,
  );
  const opened = (await commands.get("open_coordinator_multi_review")!(
    { scope, workflowId: outcome.workflow.id },
    context,
  )) as MultiReviewActionResult;
  expect(opened.ui).toMatchObject({ status: "opened", paneId: "right", tabId: "legacy-root" });
  expect(start).toHaveBeenCalledTimes(1);
});

test("scoped launch/open reject another project and another conversation", async () => {
  const first = await launch();
  await expect(
    commands.get("open_coordinator_multi_review")!(
      { scope: { ...scope, projectId: "other" }, workflowId: first.workflow.id },
      context,
    ),
  ).rejects.toThrow("identity");
  const other = await context.coordinators!.createConversation(scope.projectId, "Other");
  await expect(
    commands.get("open_coordinator_multi_review")!(
      {
        scope: { ...scope, conversationId: other.workspace.selectedConversationId },
        workflowId: first.workflow.id,
      },
      context,
    ),
  ).rejects.toThrow("Adopt");
  const env = createEnvironment("another-project", { name: "other", environmentType: "local" });
  await storage.addEnvironment(env);
  await expect(launch({ environmentId: env.id })).rejects.toThrow(
    missingEnvironmentMessage(env.id),
  );
});

test("the project home is never a coordinator worker for launch or address", async () => {
  // `projectHome` is creation-only: an update cannot turn a worker into one.
  const worker = await storage.getEnvironment(environmentId);
  await storage.updateEnvironment(environmentId, { projectHome: true });
  expect((await storage.getEnvironment(environmentId))?.projectHome).toBeUndefined();
  const home = createEnvironment(scope.projectId, {
    name: "project-home",
    environmentType: "local",
  });
  Object.assign(home, {
    projectHome: true,
    status: "running",
    setupPhase: "ready",
    worktreePath: worker!.worktreePath,
  });
  await storage.addEnvironment(home);
  environmentId = home.id;
  await expect(launch()).rejects.toThrow("project checkout");
  expect(start).not.toHaveBeenCalled();

  // A review the user started on the project home stays theirs: the
  // coordinator may not address it, because the Address Findings session writes there.
  const rendererStarted = await start(
    {
      environmentId,
      projectId: scope.projectId,
      targetBranch: "main",
      reviewers: [selection],
      addressFindingsModel: selection,
    },
    "project-home-review",
  );
  const address = mock(async () => rendererStarted);
  context.multiReviews!.address = address;
  await expect(
    commands.get("address_coordinator_multi_review_action")!(
      { scope, workflowId: rendererStarted.id },
      context,
    ),
  ).rejects.toThrow("project checkout");
  expect(address).not.toHaveBeenCalled();
});

test("Address Findings opening is presentation-only, stable, and refuses pending handoffs", async () => {
  const launched = await launch();
  const workflow = {
    ...launched.workflow,
    addressFindingsSession: {
      ...selection,
      providerSessionId: "provider-1",
      sessionKey: "fix-session",
      status: "idle" as const,
      requestIds: [],
      startedAt: new Date().toISOString(),
    },
  };
  const first = await openMultiReviewTab(storage, workflow, "address-findings");
  const second = await openMultiReviewTab(storage, workflow, "address-findings");
  expect(second.tabId).toBe(first.tabId);
  expect(JSON.stringify((await storage.getPaneLayout(environmentId))?.root)).toContain(
    "provider-1",
  );
  await expect(
    openMultiReviewTab(storage, { ...workflow, addressPromptPending: true }, "address-findings"),
  ).rejects.toThrow("pending");
  expect(start).toHaveBeenCalledTimes(1);
});

test("Address Findings that cannot open yet names no tool the coordinator does not have", async () => {
  const launched = await launch();
  const { workflow } = launched;
  await storage.saveMultiReviewWorkflow(
    workflow.id,
    environmentId,
    1,
    {
      ...workflow,
      phase: "interactive",
      consolidatedReport: consolidatedReport(),
      addressPromptPending: true,
      addressSessionKey: `multi-review:${workflow.id}:interactive`,
      addressRequestId: `multi-review-address:${workflow.id}`,
      addressTabId: `multi-review-fix:${workflow.id}`,
    },
    workflow.backendRevision,
  );
  const opened = (await commands.get("open_coordinator_multi_review_fix")!(
    { scope, workflowId: workflow.id },
    context,
  )) as MultiReviewActionResult;
  expect(opened.ui.status).toBe("unavailable");
  expect(opened.recovery).toContain("open its Address Findings again");
  expect(opened.recovery).not.toContain("open_multi_review_address_findings");
});

test("address opens the root before persisting a handoff and reports pending without claiming delivery", async () => {
  const launched = await launch();
  const report = consolidatedReport();
  const ready = {
    ...launched.workflow,
    phase: "ready",
    consolidatedReport: report,
    addressFindingsSession: {
      ...selection,
      providerSessionId: "provider-1",
      sessionKey: "fix-session",
      status: "idle",
      requestIds: [],
      startedAt: new Date().toISOString(),
    },
  };
  await storage.saveMultiReviewWorkflow(
    ready.id,
    environmentId,
    1,
    ready,
    launched.workflow.backendRevision,
  );
  let handoffs = 0;
  const address = mock(async (id) => {
    expect(JSON.stringify((await storage.getPaneLayout(environmentId))?.root)).toContain(
      launched.ui.tabId!,
    );
    const saved = (await storage.getMultiReviewWorkflow(id))!;
    const current = saved.snapshot as MultiReviewWorkflow;
    if (current.addressPromptPending) return current;
    handoffs += 1;
    const pending: MultiReviewWorkflow = {
      ...current,
      phase: "interactive",
      addressPromptPending: true,
      addressSessionKey: `multi-review:${id}:interactive`,
      addressRequestId: `multi-review-address:${id}`,
      addressTabId: `multi-review-fix:${id}`,
    };
    const written = await storage.saveMultiReviewWorkflow(
      id,
      environmentId,
      1,
      pending,
      saved.revision,
    );
    return { ...pending, backendRevision: written.revision };
  });
  context.multiReviews!.address = address;
  const command = commands.get("address_coordinator_multi_review_action")!;
  for (let retry = 0; retry < 2; retry += 1) {
    const outcome = (await command(
      { scope, workflowId: ready.id },
      context,
    )) as MultiReviewActionResult;
    expect(outcome).toMatchObject({
      outcome: "pending",
      ui: { status: "opened", tabId: launched.ui.tabId },
      workflow: {
        addressPromptPending: true,
        addressRequestId: `multi-review-address:${ready.id}`,
      },
    });
    expect(outcome.recovery).toContain("Do not send a separate Address Findings prompt");
  }
  expect(handoffs).toBe(1);
});

test("address does not arm hidden work when the root cannot be presented", async () => {
  const launched = await launch();
  await fullLayout();
  const address = mock(async () => launched.workflow);
  context.multiReviews!.address = address;
  const outcome = (await commands.get("address_coordinator_multi_review_action")!(
    { scope, workflowId: launched.workflow.id },
    context,
  )) as MultiReviewActionResult;
  expect(outcome).toMatchObject({ outcome: "partial", ui: { status: "unavailable" } });
  expect(outcome.recovery).toContain(`maximum ${MAX_TABS_PER_ENVIRONMENT}`);
  expect(outcome.recovery).toContain("No Address Findings handoff was queued");
  expect(outcome.recovery).not.toContain("durable handoff key");
  expect(address).not.toHaveBeenCalled();
});

test("address preserves an opened root and reports the supervisor failure", async () => {
  const launched = await launch();
  context.multiReviews!.address = mock(async () => {
    throw new Error("The consolidated review is not ready to address");
  });
  const outcome = (await commands.get("address_coordinator_multi_review_action")!(
    { scope, workflowId: launched.workflow.id },
    context,
  )) as MultiReviewActionResult;
  expect(outcome).toMatchObject({ outcome: "partial", ui: { status: "opened" } });
  expect(outcome.recovery).toContain("The consolidated review is not ready to address");
  expect(outcome.recovery).toContain("could not be queued");
});

test("address accepts a renderer-started review with no coordinator association", async () => {
  const rendererStarted = await start(
    {
      environmentId,
      projectId: scope.projectId,
      targetBranch: "main",
      reviewers: [selection],
      addressFindingsModel: selection,
    },
    "renderer-review",
  );
  const ready: MultiReviewWorkflow = {
    ...rendererStarted,
    phase: "ready",
    consolidatedReport: consolidatedReport(),
    addressFindingsSession: {
      ...selection,
      providerSessionId: "provider-renderer",
      sessionKey: "renderer-fix-session",
      status: "idle",
      requestIds: [],
      startedAt: new Date().toISOString(),
    },
  };
  const written = await storage.saveMultiReviewWorkflow(
    ready.id,
    environmentId,
    1,
    ready,
    rendererStarted.backendRevision,
  );
  const address = mock(async () => ({
    ...ready,
    backendRevision: written.revision,
    phase: "interactive" as const,
    addressPromptPending: true,
    addressSessionKey: `multi-review:${ready.id}:interactive`,
    addressRequestId: `multi-review-address:${ready.id}`,
    addressTabId: `multi-review-fix:${ready.id}`,
  }));
  context.multiReviews!.address = address;
  const server = new ControlMcpServer(
    storage.getDataDir(),
    async <T>(command: string, args = {}) => (await commands.get(command)!(args, context)) as T,
    { port: 0 },
  );
  await server.start();
  try {
    const workspace = (await storage.coordinators.getCoordinatorWorkspace(scope.projectId))!;
    const conversation = workspace.conversations.find((item) => item.id === scope.conversationId)!;
    const credential = server.issueCoordinatorCredential({
      role: "coordinator",
      ...scope,
      mailboxIncarnationId: conversation.mailboxIncarnationId!,
      capabilities: ["multi-review"],
    });
    const response = await fetch(credential.url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${credential.token}`,
        Accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "address_multi_review", arguments: { workflowId: ready.id } },
      }),
    });
    const payload = await response.text();
    const json = response.headers.get("content-type")?.startsWith("text/event-stream")
      ? payload
          .split("\n")
          .find((line) => line.startsWith("data: "))!
          .slice(6)
      : payload;
    const result = JSON.parse(json).result;
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent.delivery).toBe("async");
    expect(result.structuredContent.wake).toContain("Address Findings done or failed");
    const outcome = result.structuredContent as MultiReviewActionResult;
    expect(outcome).toMatchObject({ outcome: "pending", workflow: { id: ready.id } });
    expect(address).toHaveBeenCalledWith(ready.id);
    expect(await storage.coordinators.listCoordinatorWorkflowAssociations(scope.projectId)).toEqual(
      [expect.objectContaining({ ...scope, kind: "multi-review", resourceId: ready.id })],
    );
    // The fix settles while no renderer is mounted; the saved association is
    // sufficient for the real observer to put the promised wake in the inbox.
    await storage.saveMultiReviewWorkflow(ready.id, environmentId, 1, {
      ...ready,
      phase: "interactive",
      addressPromptPending: false,
      addressFindingsSession: { ...ready.addressFindingsSession!, status: "idle" },
    });
    await context.coordinators!.reconcileWorkflowNotifications();
    const inbox = await storage.getAgentMailMailbox(
      coordinatorRuntimeId(scope.coordinatorId, scope.conversationId),
      conversation.tabId,
    );
    expect(inbox.messages.map((message) => message.notice?.state)).toEqual(["fix-done"]);
  } finally {
    await server.stop();
  }
});

test("terminal workflows remain idempotent and an explicitly deleted workflow is not relaunched", async () => {
  const launched = await launch();
  const reattachInput = { requestId: "terminal-reattach" };
  expect((await launch(reattachInput)).workflow.id).toBe(launched.workflow.id);
  await storage.saveMultiReviewWorkflow(
    launched.workflow.id,
    environmentId,
    1,
    { ...launched.workflow, phase: "cancelled" },
    launched.workflow.backendRevision,
  );
  expect((await launch()).workflow.phase).toBe("cancelled");
  expect((await launch(reattachInput)).workflow.phase).toBe("cancelled");
  await storage.deleteMultiReviewWorkflow(launched.workflow.id);
  await expect(launch()).rejects.toThrow("removed");
  await expect(launch(reattachInput)).rejects.toThrow("removed");
  expect(start).toHaveBeenCalledTimes(1);
});

test("a competing renderer launch wins admission once and is reopened", async () => {
  const implementation = start.getMockImplementation()!;
  start.mockImplementation(async (input) => {
    await implementation(input, "renderer-winner");
    throw new Error("Another review won admission");
  });
  const outcome = await launch();
  expect(outcome).toMatchObject({
    outcome: "opened",
    reused: true,
    workflow: { id: "renderer-winner" },
  });
  expect((await launch()).workflow.id).toBe("renderer-winner");
  expect(start).toHaveBeenCalledTimes(1);
  expect(cancel).not.toHaveBeenCalled();
});

test("an explicit auto-fix override wins over the saved default", async () => {
  await storage.updateGlobalConfig({
    ...(await storage.loadConfig()).global,
    agentSettings: { multiReview: { autoFix: true } },
  });
  const outcome = await launch({ autoAddressFindings: false });
  expect(outcome.workflow.autoAddressFindings).toBe(false);
  expect(start).toHaveBeenCalledWith(
    expect.objectContaining({ autoAddressFindings: false }),
    outcome.workflow.id,
  );
});

test("saved auto-PR alone applies as the button reads it", async () => {
  await storage.updateGlobalConfig({
    ...(await storage.loadConfig()).global,
    agentSettings: { multiReview: { autoPr: true } },
  });
  const outcome = await launch();
  expect(outcome.workflow).toMatchObject({ autoAddressFindings: false, autoPr: true });
});

test("a requested auto-PR brings its Address Findings even when saved auto-fix is off", async () => {
  await storage.updateGlobalConfig({
    ...(await storage.loadConfig()).global,
    agentSettings: { multiReview: { autoFix: false, autoPr: false } },
  });
  const outcome = await launch({ autoPr: true });
  expect(outcome.workflow).toMatchObject({ autoAddressFindings: true, autoPr: true });
  expect(start).toHaveBeenCalledWith(
    expect.objectContaining({ autoAddressFindings: true, autoPr: true }),
    outcome.workflow.id,
  );
});

test("omitted model rows use the saved Multi Review defaults and an explicit row still wins", async () => {
  await storage.updateGlobalConfig({
    ...(await storage.loadConfig()).global,
    enabledAgentPlatforms: ["claude", "codex"],
    agentSettings: {
      actionDefaults: {
        // Stale on purpose: only the environment's catalogue can correct it.
        review: { platform: "codex", model: "retired-codex", reasoningEffort: "high" },
        reviewPreparation: { platform: "claude", model: "opus" },
      },
    },
  });
  commands.set("get_native_agent_model_catalog", async () => [
    {
      platform: "codex",
      id: "gpt-5.6-codex",
      label: "GPT-5.6 Codex",
      reasoning: [{ id: "high", label: "High" }],
    },
    { platform: "claude", id: "opus", label: "Opus", reasoning: [{ id: "high", label: "High" }] },
  ]);
  const review = { agent: "codex", model: "gpt-5.6-codex", reasoningEffort: "high" };
  const outcome = (await commands.get("launch_coordinator_multi_review_action")!(
    { scope, input: { environmentId, requestId: "defaults-1", addressFindingsModel: selection } },
    context,
  )) as MultiReviewActionResult;
  expect(start).toHaveBeenCalledWith(
    expect.objectContaining({
      reviewers: [review, review],
      reviewModel: { agent: "claude", model: "opus" },
      addressFindingsModel: selection,
    }),
    outcome.workflow.id,
  );
});

test("cleanup removes snapshot history and adoption ownership while an old review still opens", async () => {
  const launched = await launch();
  const associations = await storage.coordinators.listCoordinatorWorkflowAssociations(
    scope.projectId,
  );
  const association = associations[0]!;
  const saved = (await storage.getMultiReviewWorkflow(launched.workflow.id))!;
  await storage.saveMultiReviewWorkflow(saved.id, saved.environmentId, saved.revision, {
    ...(saved.snapshot as MultiReviewWorkflow),
    phase: "cancelled",
  });
  const old = "2020-01-01T00:00:00.000Z";
  const store = readStoredValue<Record<string, unknown>>(root + "/data", "coordinators.json")!;
  seedStore(root + "/data", "coordinators.json", {
    ...store,
    workflows: [
      { ...association, createdAt: old, terminalNotifiedAt: old },
      ...Array.from(
        { length: MAX_COORDINATOR_WORKFLOW_ASSOCIATIONS - 1 },
        (_, index): CoordinatorWorkflowAssociation => ({
          ...association,
          id: `history-${index}`,
          requestId: `history-${index}`,
          resourceId: `gone-${index}`,
          createdAt: old,
          terminalNotifiedAt: old,
        }),
      ),
    ],
  });
  await storage.coordinators.saveCoordinatorWorkflowAssociation({
    ...association,
    id: "new",
    requestId: "new",
    resourceId: "new",
    createdAt: new Date().toISOString(),
  });
  expect(
    (await context.coordinators!.get(scope.projectId))!.workflows.some(
      (item) => item.id === association.id,
    ),
  ).toBe(false);
  await expect(
    storage.coordinators.adoptCoordinatorWorkflowAssociation(
      scope.projectId,
      scope.coordinatorId,
      association.id,
      scope.conversationId,
    ),
  ).rejects.toThrow("not found");
  const other = await context.coordinators!.createConversation(scope.projectId, "Other");
  const opened = (await commands.get("open_coordinator_multi_review")!(
    {
      scope: { ...scope, conversationId: other.workspace.selectedConversationId },
      workflowId: launched.workflow.id,
    },
    context,
  )) as MultiReviewActionResult;
  expect(opened.ui.status).toBe("opened");
  expect(start).toHaveBeenCalledTimes(1);
});

for (const custom of [false, true]) {
  test(`unassociated ${custom ? "custom fix" : "address"} refuses foreign environment without adoption or dispatch`, async () => {
    context.runtime = new BackendRuntime({ emit: () => undefined });
    const started = await launch();
    const stored = readStoredValue<Record<string, unknown>>(root + "/data", "coordinators.json")!;
    seedStore(root + "/data", "coordinators.json", { ...stored, workflows: [] });
    await storage.patchRepositorySettings(scope.projectId, {}, ["coordinatorOtherEnvironments"]);
    const address = mock(async () => {
      throw new Error("must not dispatch");
    });
    context.multiReviews!.address = address;
    context.multiReviews!.customAddressFindings = address;
    const command = custom
      ? "custom_fix_coordinator_multi_review_action"
      : "address_coordinator_multi_review_action";
    const args = custom
      ? {
          scope,
          input: { workflowId: started.workflow.id, requestId: "denied", instruction: "Fix" },
        }
      : { scope, workflowId: started.workflow.id };
    await expect(commands.get(command)!(args, context)).rejects.toThrow(
      "did not create that environment",
    );
    expect(address).not.toHaveBeenCalled();
    expect(
      await storage.coordinators.listCoordinatorWorkflowAssociations(scope.projectId),
    ).toHaveLength(0);
  });
}

test("a review launched with opt-in cannot grant mail or prompt access after revocation", async () => {
  await launch();
  await storage.patchRepositorySettings(scope.projectId, {}, ["coordinatorOtherEnvironments"]);
  const server = new ControlMcpServer(
    storage.getDataDir(),
    async <T>(command: string, args = {}) => (await commands.get(command)!(args, context)) as T,
    { port: 0 },
  );
  const workspace = (await storage.coordinators.getCoordinatorWorkspace(scope.projectId))!;
  const conversation = workspace.conversations.find((row) => row.id === scope.conversationId)!;
  const caller = {
    role: "coordinator" as const,
    ...scope,
    mailboxIncarnationId: conversation.mailboxIncarnationId!,
    capabilities: ["mail", "jobs"],
  };
  try {
    for (const [name, input] of [
      ["send_message", { requestId: "revoked-mail", toEnvironmentId: environmentId, body: "Work" }],
      [
        "send_prompt_to_tab",
        { requestId: "revoked-prompt", environmentId, tabId: "agent", prompt: "Work" },
      ],
    ] as const) {
      const result = await server.callCoordinatorTool(caller, name, input);
      expect(result.isError).toBe(true);
      expect(result.text).toContain("did not create that environment");
    }
  } finally {
    await server.stop();
  }
});

for (const custom of [false, true]) {
  test(`local ${custom ? "custom fix" : "address"} dispatches for a created environment with opt-in off`, async () => {
    context.runtime = new BackendRuntime({ emit: () => undefined });
    const launched = await launch();
    await storage.patchRepositorySettings(scope.projectId, {}, ["coordinatorOtherEnvironments"]);
    await storage.coordinators.saveCoordinatorWorkflowAssociation({
      id: "creator",
      ...scope,
      kind: "environment",
      resourceId: environmentId,
      baseCommit: "a".repeat(40),
      requestId: "created",
      createdAt: new Date().toISOString(),
    });
    const dispatch = mock(async () => ({
      ...launched.workflow,
      phase: "interactive" as const,
      addressPromptPending: true,
    }));
    context.multiReviews!.address = dispatch;
    context.multiReviews!.customAddressFindings = dispatch;
    const result = await commands.get(
      custom
        ? "custom_fix_coordinator_multi_review_action"
        : "address_coordinator_multi_review_action",
    )!(
      custom
        ? {
            scope,
            input: { workflowId: launched.workflow.id, requestId: "owned-fix", instruction: "Fix" },
          }
        : { scope, workflowId: launched.workflow.id },
      context,
    );
    expect(result).toMatchObject(
      custom
        ? { outcome: "pending", ui: { status: "opened" } }
        : { workflow: { phase: "interactive" } },
    );
    expect(dispatch).toHaveBeenCalledTimes(1);
  });
}

for (const alias of [false, true]) {
  // The former public names (`fixModel`, `autoFix`) retired with 4740 task 3: a
  // receipt hashed with them is a different payload, refused rather than replayed.
  test(`former-name launch ${alias ? "alias" : "pending receipt"} is refused after the rename`, async () => {
    const first = await launch({ autoAddressFindings: false });
    const records = await storage.coordinators.listCoordinatorWorkflowAssociations(scope.projectId);
    const requestId = alias ? "old-alias" : "button-1";
    const publicInput = {
      environmentId,
      requestId,
      reviewers: [selection],
      fixModel: selection,
      autoFix: false,
    };
    const payloadHash = actionHash({ action: "launch-multi-review", input: publicInput });
    const old = {
      ...records[0]!,
      pending: !alias,
      ...(alias ? { requestAliases: [{ requestId, payloadHash }] } : { payloadHash }),
    };
    const upgraded = upgradedLaunchReceipt(path.join(root, "upgrade"), old);
    expect(upgraded).toEqual(old);
    const store = readStoredValue<Record<string, unknown>>(
      storage.getDataDir(),
      "coordinators.json",
    )!;
    seedStore(storage.getDataDir(), "coordinators.json", { ...store, workflows: [upgraded] });
    await expect(launch({ requestId, autoAddressFindings: false })).rejects.toThrow(
      "different payload",
    );
    expect(start).toHaveBeenCalledTimes(1);
    expect((await storage.getMultiReviewWorkflow(first.workflow.id))?.snapshot).toBeDefined();
  });
}
