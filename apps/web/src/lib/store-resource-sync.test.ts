import { createDefaultAppConfig } from "@orkestrator/protocol/app-config-defaults";
import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { installControlledTimeout } from "../../../../tests/helpers/controlled-timeout";
import { installVirtualTimeout, type VirtualTimeout } from "@/test/virtual-timeout";
import { captureLogs } from "@orkestrator/protocol/testing/log-capture";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ScopedResourceRevisionManifest } from "@orkestrator/protocol/resource-events";
import type { Environment } from "@/types";
import type { PersistedPaneLayout } from "@/types/paneLayout";

// Each of the modules stubbed below has its own test file. Snapshot the real
// modules before replacing them and restore in afterAll, so a non-isolated run
// does not leave those suites testing these fakes (testing guide, Bun mock rules).
import * as realBuildPipeline from "@/lib/build-pipeline-persistence";
import { appCommandScope } from "@/lib/node-scope-slots";
import {
  clearPrefetchedPaneLayouts,
  prefetchPaneLayout,
  takePrefetchedPaneLayout,
} from "@/lib/pane-layout-prefetch";
import * as realMultiReview from "@/lib/multi-review-persistence";
import * as realPromptQueue from "@/lib/prompt-queue-persistence";
import * as realPromptQueueSources from "@/lib/prompt-queue-sources";

const realModules = {
  "@/lib/build-pipeline-persistence": { ...realBuildPipeline },
  "@/lib/multi-review-persistence": { ...realMultiReview },
  "@/lib/prompt-queue-persistence": { ...realPromptQueue },
  "@/lib/prompt-queue-sources": { ...realPromptQueueSources },
};

afterAll(() => {
  for (const [path, module] of Object.entries(realModules)) {
    mock.module(path, () => module);
  }
});

/**
 * Every binding in this module is a guard plus a refetch, and the guards are
 * what stop a change for a scope this client is not showing from reloading the
 * wrong board or resurrecting a pipeline another client just finished. The
 * refetch targets are mocked so each test asserts on routing rather than on the
 * downstream store's own loading behaviour.
 */

const hydrateBuildPipeline = mock(async (_id: string) => null as unknown);
const hydrateBuildPipelinesForProject = mock(async (_id: string) => []);
const hydrateMultiReviewWorkflow = mock(async (_id: string) => null as unknown);
const hydrateMultiReviewWorkflowsForEnvironment = mock(async (_id: string) => []);
const hydratePromptQueuesForEnvironment = mock(async (_id: string, _sources: unknown) => undefined);
const hydratePromptQueue = mock(async (_queueKey: string, _sources: unknown) => undefined);
const createPromptQueueSources = mock(() => []);

mock.module("@/lib/build-pipeline-persistence", () => ({
  buildPipelineChangeReadOptions: realBuildPipeline.buildPipelineChangeReadOptions,
  hydrateBuildPipeline,
  hydrateBuildPipelinesForProject,
  isBuildPipelineKnownUnavailable: () => false,
}));
mock.module("@/lib/multi-review-persistence", () => ({
  hydrateMultiReviewWorkflow,
  hydrateMultiReviewWorkflowsForEnvironment,
  isMultiReviewWorkflowKnownUnavailable: () => false,
}));
mock.module("@/lib/prompt-queue-persistence", () => ({
  hydratePromptQueue,
  hydratePromptQueuesForEnvironment,
  parsePromptQueueKey: realPromptQueue.parsePromptQueueKey,
}));
mock.module("@/lib/prompt-queue-sources", () => ({ createPromptQueueSources }));

const {
  BOOT_ANNOUNCE_COALESCE_MS,
  RESOURCE_COALESCE_MS,
  dispatchResourceChange,
  requestResourceResync,
  resetResourceSync,
  startResourceSync,
} = await import("./resource-sync");
const {
  DEFERRED_WORKFLOW_RETRY_MS,
  MAX_DEFERRED_WORKFLOW_READS,
  STORE_RESOURCE_HANDLERS,
  startStoreResourceSync,
} = await import("./store-resource-sync");
const { armBuildPipelineTabActivation, armStartupAgentTabActivation } =
  await import("./pane-layout-authoritative");
const {
  getWindowBuildPipelineActivation,
  hasWindowBuildPipelineHandoffResolved,
  hasWindowStartupAgentActivation,
} = await import("./pane-selection-storage");
const { startEnvironmentInBackground } =
  await import("@/components/environments/CreateEnvironmentFlowDialog");
const { buildPipelineStore } = await import("@/stores/buildPipelineStore");
const { appCommandStore } = await import("@/test/app-command-store");
const { configStore } = await import("@/stores/configStore");
const { environmentStore } = await import("@/stores/environmentStore");
const { featurePlanStore } = await import("@/stores/featurePlanStore");
const { kanbanStore } = await import("@/stores/kanbanStore");
const { multiReviewStore } = await import("@/stores/multiReviewStore");
const { paneLayoutStore } = await import("@/stores/paneLayoutStore");
const { projectStore } = await import("@/stores/projectStore");
const { sessionStore } = await import("@/stores/sessionStore");
const { agentMailStore } = await import("@/stores/agentMailStore");
const { PANE_LAYOUT_VERSION } = await import("@/types/paneLayout");

const startTestStoreResourceSync = (options: Parameters<typeof startStoreResourceSync>[0] = {}) =>
  startStoreResourceSync({
    getProjects: async () => appCommandStore(projectStore).getState().projects,
    getEnvironmentSnapshots: async (projectId: string) =>
      appCommandStore(environmentStore)
        .getState()
        .environments.filter((environment) => environment.projectId === projectId),
    getAgentMailSummary: async () => ({ revision: 0, mailboxes: [] }),
    ...options,
  });

const realSetTimeout = globalThis.setTimeout;
const realSleep = (ms: number) => new Promise<void>((resolve) => realSetTimeout(resolve, ms));

/** Real macrotask turns a delivered change gets to finish the promise chains it started. */
const SETTLE_TURNS = 5;

/**
 * Runs the promise and zero-delay work a delivered change started. Everything
 * the bindings await here is a mock or a store update, so it settles within a
 * few turns; reads on a real clock or real I/O are awaited with `waitForState`.
 */
async function settle(): Promise<void> {
  for (let turn = 0; turn < SETTLE_TURNS; turn++) {
    for (let microtask = 0; microtask < 20; microtask++) await Promise.resolve();
    await realSleep(0);
  }
}

/**
 * resource-sync holds every announcement for its coalescing window before
 * delivering it. That window runs on a virtual clock (installed per test), so
 * letting `ms` pass delivers what falls due in it without waiting, and the
 * assertion that follows sees the delivery's outcome rather than a sleep that
 * merely outlasted it.
 */
let coalesceClock: VirtualTimeout | null = null;
const tick = (ms = 80) => {
  if (!coalesceClock) throw new Error("tick() needs the coalescing clock installed by beforeEach");
  return coalesceClock.elapse(ms, settle);
};

function scopedManifest(
  overrides: Partial<ScopedResourceRevisionManifest> = {},
): ScopedResourceRevisionManifest {
  return {
    generation: "a".repeat(32),
    cursor: 1,
    highWater: 1,
    reset: false,
    resetResources: [],
    changes: [],
    revisions: {},
    hasMore: false,
    ...overrides,
  };
}

async function waitForState(
  predicate: () => boolean,
  description: string,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${description}`);
    await realSleep(5);
    await tick(5);
  }
}

let detach: (() => void) | null = null;

function environment(id: string): Environment {
  return {
    id,
    name: id,
    projectId: "project-1",
    status: "running",
    environmentType: "local",
    branch: "main",
    createdAt: "2026-01-01T00:00:00.000Z",
  } as Environment;
}

function pipeline(id: string, backendRevision: number) {
  return {
    id,
    taskId: "task-1",
    projectId: "project-1",
    environmentId: "env-1",
    phase: "building",
    sessions: [],
    currentSessionIndex: -1,
    iteration: 0,
    maxIterations: 3,
    createdAt: "2026-01-01T00:00:00.000Z",
    taskTitle: "Test task",
    taskSnapshot: { title: "t", description: "", acceptanceCriteria: "", comments: [], images: [] },
    backendRevision,
  } as never;
}

beforeEach(() => {
  coalesceClock = installVirtualTimeout(RESOURCE_COALESCE_MS, {
    label: "resource-sync coalescing",
  });
  localStorage.clear();
  resetResourceSync();
  hydrateBuildPipeline.mockClear();
  hydrateBuildPipeline.mockImplementation(async () => null);
  hydrateBuildPipelinesForProject.mockClear();
  hydrateBuildPipelinesForProject.mockImplementation(async () => []);
  hydrateMultiReviewWorkflow.mockClear();
  hydrateMultiReviewWorkflow.mockImplementation(async () => null);
  hydrateMultiReviewWorkflowsForEnvironment.mockClear();
  hydrateMultiReviewWorkflowsForEnvironment.mockImplementation(async () => []);
  hydratePromptQueuesForEnvironment.mockClear();
  hydratePromptQueue.mockClear();
  appCommandStore(environmentStore).setState({ environments: [] });
  appCommandStore(buildPipelineStore).setState({
    pipelines: new Map(),
    buildEnvironmentIds: new Set(),
  });
  appCommandStore(kanbanStore).setState({ currentProjectId: null, currentNotesProjectId: null });
  appCommandStore(featurePlanStore).setState({ currentProjectId: null });
  appCommandStore(projectStore).setState({ projects: [] });
  appCommandStore(multiReviewStore).setState({ workflows: new Map() });
  appCommandStore(paneLayoutStore).setState({
    environments: new Map(),
    hydration: new Map(),
    activeEnvironmentId: null,
  });
  appCommandStore(configStore).setState({
    config: structuredClone(appCommandStore(configStore).getInitialState().config),
    isLoading: false,
    error: null,
    // Actions, not just data: a case below replaces `setConfig` with a spy, and
    // Zustand stores are module singletons shared with every other suite in the
    // same registry. Leaving the spy installed makes a later file's
    // `setConfig(...)` a silent no-op.
    setConfig: appCommandStore(configStore).getInitialState().setConfig,
  });
  appCommandStore(agentMailStore).setState(appCommandStore(agentMailStore).getInitialState());
  detach = startTestStoreResourceSync();
});

afterEach(() => {
  detach?.();
  detach = null;
  resetResourceSync();
  expect(coalesceClock?.restore()).toBe(0);
  coalesceClock = null;
});

describe("agent-mail binding", () => {
  test("authoritative resync repairs cached transcript metadata after missing mailbox events", async () => {
    detach?.();
    const mailboxId = "env-1\0tab-1";
    appCommandStore(configStore)
      .getState()
      .updateGlobalConfig({
        agentMessaging: {
          ...appCommandStore(configStore).getState().config.global.agentMessaging!,
          enabled: true,
        },
      });
    appCommandStore(agentMailStore).setState({
      mailboxes: new Map([
        [
          mailboxId,
          {
            descriptor: { mailboxId, environmentId: "env-1", tabId: "tab-1" },
            messages: [],
            revision: 1,
          } as never,
        ],
      ]),
    });
    const refreshMailboxes = mock(async () => undefined);
    appCommandStore(agentMailStore).setState({ refreshMailboxes });
    detach = startTestStoreResourceSync({
      getAgentMailSummary: async () => ({
        revision: 2,
        mailboxes: [
          {
            mailboxId,
            projectId: "project-1",
            environmentId: "env-1",
            tabId: "tab-1",
            revision: 2,
            unreadCount: 0,
            userUnseenCount: 0,
            agentUnackedCount: 0,
            pendingInjectCount: 0,
            failedInjectCount: 0,
          },
        ],
      }),
    });
    // Cursor expiry requests an authoritative resync; no mailbox event is replayed.
    requestResourceResync();
    await waitForState(() => refreshMailboxes.mock.calls.length === 1, "observed mailbox resync");
    expect(refreshMailboxes).toHaveBeenCalledWith([{ environmentId: "env-1", tabId: "tab-1" }]);
  });

  test("adopts authoritative summaries only while messaging is enabled", async () => {
    detach?.();
    const getAgentMailSummary = mock(async () => ({
      revision: 4,
      mailboxes: [
        {
          mailboxId: "env-1\0tab-1",
          projectId: "project-1",
          environmentId: "env-1",
          tabId: "tab-1",
          unreadCount: 2,
          userUnseenCount: 2,
          agentUnackedCount: 2,
          pendingInjectCount: 0,
          failedInjectCount: 0,
          revision: 4,
        },
      ],
    }));
    detach = startTestStoreResourceSync({ getAgentMailSummary });
    dispatchResourceChange({ resource: "agent-mail-summary", id: "all", revision: 1 });
    await tick();
    expect(getAgentMailSummary).toHaveBeenCalledTimes(1);
    expect(
      appCommandStore(agentMailStore).getState().summary.get("env-1\0tab-1")?.unreadCount,
    ).toBe(2);

    appCommandStore(configStore)
      .getState()
      .updateGlobalConfig({
        agentMessaging: {
          ...appCommandStore(configStore).getState().config.global.agentMessaging!,
          enabled: false,
        },
      });
    dispatchResourceChange({ resource: "agent-mail-summary", id: "all", revision: 2 });
    await tick();
    expect(getAgentMailSummary).toHaveBeenCalledTimes(1);
    expect(appCommandStore(agentMailStore).getState().summary.size).toBe(0);
  });

  test("refreshes an already-hydrated mailbox on its record event", async () => {
    const mailboxId = "env-1\0tab-1";
    appCommandStore(agentMailStore).setState({
      mailboxes: new Map([
        [
          mailboxId,
          {
            descriptor: { mailboxId, environmentId: "env-1", tabId: "tab-1" },
            messages: [],
            revision: 1,
          } as never,
        ],
      ]),
    });
    const refreshMailbox = mock(async () => undefined);
    appCommandStore(agentMailStore).setState({ refreshMailbox });
    dispatchResourceChange({ resource: "agent-mail", id: mailboxId, revision: 1 });
    await tick();
    expect(refreshMailbox).toHaveBeenCalledWith("env-1", "tab-1");
  });

  test("skips an empty batch and retries after a stale mailbox refresh fails", async () => {
    detach?.();
    const mailboxId = "env-1\0tab-1";
    appCommandStore(configStore)
      .getState()
      .updateGlobalConfig({
        agentMessaging: {
          ...appCommandStore(configStore).getState().config.global.agentMessaging!,
          enabled: true,
        },
      });
    const refreshMailboxes = mock(async () => undefined);
    appCommandStore(agentMailStore).setState({ refreshMailboxes });
    let entries: unknown[] = [];
    let summaryRevision = 2;
    detach = startTestStoreResourceSync({
      getAgentMailSummary: async () => ({ revision: summaryRevision, mailboxes: entries }) as never,
    });
    dispatchResourceChange({ resource: "agent-mail-summary", id: "all", revision: 2 });
    await waitForState(
      () => appCommandStore(agentMailStore).getState().revision === 2,
      "empty mail summary",
    );
    expect(refreshMailboxes).not.toHaveBeenCalled();

    // A transcript cached this mailbox at revision 1; the summary moves past it.
    appCommandStore(agentMailStore).setState({
      mailboxes: new Map([
        [
          mailboxId,
          {
            descriptor: { mailboxId, environmentId: "env-1", tabId: "tab-1" },
            messages: [],
            revision: 1,
          } as never,
        ],
      ]),
    });
    const entry = (revision: number) => ({
      mailboxId,
      projectId: "project-1",
      environmentId: "env-1",
      tabId: "tab-1",
      revision,
      unreadCount: 0,
      userUnseenCount: 0,
      agentUnackedCount: 0,
      pendingInjectCount: 0,
      failedInjectCount: 0,
    });
    refreshMailboxes.mockImplementationOnce(async () => {
      throw new Error("mailbox batch offline");
    });
    summaryRevision = 3;
    entries = [entry(3)];
    dispatchResourceChange({ resource: "agent-mail-summary", id: "all", revision: 3 });
    await waitForState(() => refreshMailboxes.mock.calls.length === 1, "failed mailbox batch");

    summaryRevision = 4;
    entries = [entry(4)];
    dispatchResourceChange({ resource: "agent-mail-summary", id: "all", revision: 4 });
    await waitForState(() => refreshMailboxes.mock.calls.length === 2, "retried mailbox batch");
  });
});

describe("prompt-queue binding", () => {
  test("refetches the environment's queues when it is known to this client", async () => {
    appCommandStore(environmentStore).setState({ environments: [environment("env-1")] });

    dispatchResourceChange({ resource: "prompt-queue", id: "env-1", revision: 1 });
    await tick();

    expect(hydratePromptQueuesForEnvironment).toHaveBeenCalledTimes(1);
    expect(hydratePromptQueuesForEnvironment.mock.calls[0]?.[0]).toBe("env-1");
  });

  test("a change to one queue reads that queue alone (network-bytes 1012)", async () => {
    appCommandStore(environmentStore).setState({ environments: [environment("env-1")] });
    const queueKey = "claude\u0000env-env-1:tab-1";

    dispatchResourceChange({
      resource: "prompt-queue",
      id: "env-1",
      recordId: queueKey,
      revision: 1,
    });
    await tick();

    expect(hydratePromptQueue).toHaveBeenCalledTimes(1);
    expect(hydratePromptQueue.mock.calls[0]?.[0]).toBe(queueKey);
    expect(hydratePromptQueuesForEnvironment).not.toHaveBeenCalled();
  });

  test("two queues coalesced into one change re-read the environment", async () => {
    appCommandStore(environmentStore).setState({ environments: [environment("env-1")] });

    dispatchResourceChange({
      resource: "prompt-queue",
      id: "env-1",
      recordId: "claude\u0000env-env-1:tab-1",
      revision: 1,
    });
    dispatchResourceChange({
      resource: "prompt-queue",
      id: "env-1",
      recordId: "codex\u0000env-env-1:tab-2",
      revision: 2,
    });
    await tick();

    expect(hydratePromptQueue).not.toHaveBeenCalled();
    expect(hydratePromptQueuesForEnvironment).toHaveBeenCalledTimes(1);
  });

  test("ignores a queue change for an environment this client has not loaded", async () => {
    dispatchResourceChange({ resource: "prompt-queue", id: "env-unknown", revision: 1 });
    await tick();

    expect(hydratePromptQueuesForEnvironment).not.toHaveBeenCalled();
  });

  test("does not reject when the refetch fails", async () => {
    appCommandStore(environmentStore).setState({ environments: [environment("env-1")] });
    hydratePromptQueuesForEnvironment.mockImplementationOnce(async () => {
      throw new Error("backend down");
    });

    dispatchResourceChange({ resource: "prompt-queue", id: "env-1", revision: 1 });
    await tick();

    expect(hydratePromptQueuesForEnvironment).toHaveBeenCalledTimes(1);
  });
});

describe("session binding", () => {
  test("reloads sessions for a known environment", async () => {
    const loadSessionsForEnvironment = mock(async () => {});
    appCommandStore(environmentStore).setState({ environments: [environment("env-1")] });
    appCommandStore(sessionStore).setState({ loadSessionsForEnvironment } as never);

    dispatchResourceChange({ resource: "session", id: "env-1", revision: 1 });
    await tick();

    expect(loadSessionsForEnvironment).toHaveBeenCalledWith("env-1");
  });

  test("ignores sessions for an environment this client has not loaded", async () => {
    const loadSessionsForEnvironment = mock(async () => {});
    appCommandStore(sessionStore).setState({ loadSessionsForEnvironment } as never);

    dispatchResourceChange({ resource: "session", id: "env-unknown", revision: 1 });
    await tick();

    expect(loadSessionsForEnvironment).not.toHaveBeenCalled();
  });
});

describe("kanban and notes bindings", () => {
  test("reloads the board only for the project currently open", async () => {
    const loadTasks = mock(async () => {});
    appCommandStore(kanbanStore).setState({ currentProjectId: "project-1", loadTasks } as never);

    dispatchResourceChange({ resource: "kanban", id: "project-1", revision: 1 });
    await tick();

    expect(loadTasks).toHaveBeenCalledWith("project-1");
  });

  test("a change naming one ticket re-reads that ticket, not the board (PL-3)", async () => {
    const loadTasks = mock(async () => {});
    const refreshTask = mock(async (_projectId: string, _taskId: string) => {});
    appCommandStore(kanbanStore).setState({
      currentProjectId: "project-1",
      loadTasks,
      refreshTask,
    } as never);

    dispatchResourceChange({ resource: "kanban", id: "project-1", recordId: "t-1", revision: 1 });
    dispatchResourceChange({ resource: "kanban", id: "project-1", recordId: "t-1", revision: 2 });
    await tick();

    expect(refreshTask).toHaveBeenCalledTimes(1);
    expect(refreshTask).toHaveBeenCalledWith("project-1", "t-1");
    expect(loadTasks).not.toHaveBeenCalled();
  });

  test.each([
    ["two tickets", "t-2"],
    ["a ticket and a board-wide change", undefined],
  ])("%s in one window coalesce into one board read", async (_name, second) => {
    const loadTasks = mock(async () => {});
    const refreshTask = mock(async (_projectId: string, _taskId: string) => {});
    appCommandStore(kanbanStore).setState({
      currentProjectId: "project-1",
      loadTasks,
      refreshTask,
    } as never);

    dispatchResourceChange({ resource: "kanban", id: "project-1", recordId: "t-1", revision: 1 });
    dispatchResourceChange({
      resource: "kanban",
      id: "project-1",
      ...(second ? { recordId: second } : {}),
      revision: 2,
    });
    await tick();

    expect(loadTasks).toHaveBeenCalledTimes(1);
    expect(loadTasks).toHaveBeenCalledWith("project-1");
    expect(refreshTask).not.toHaveBeenCalled();
  });

  test("a ticket change replayed by the manifest reads the board (reconciliation)", async () => {
    const loadTasks = mock(async () => {});
    const refreshTask = mock(async (_projectId: string, _taskId: string) => {});
    appCommandStore(kanbanStore).setState({
      currentProjectId: "project-1",
      loadTasks,
      refreshTask,
    } as never);

    startResourceSync({
      loadScopedManifest: async () =>
        scopedManifest({
          changes: [{ resource: "kanban", id: "project-1", recordId: "t-1", revision: 1 }],
        }),
    });
    await tick();

    expect(loadTasks).toHaveBeenCalledWith("project-1");
    expect(refreshTask).not.toHaveBeenCalled();
  });

  test("ignores a board change for a project the user has navigated away from", async () => {
    const loadTasks = mock(async () => {});
    appCommandStore(kanbanStore).setState({ currentProjectId: "project-1", loadTasks } as never);

    dispatchResourceChange({ resource: "kanban", id: "project-2", revision: 1 });
    await tick();

    expect(loadTasks).not.toHaveBeenCalled();
  });

  test("reloads notes only for the project whose notes are open", async () => {
    const loadNotes = mock(async () => {});
    appCommandStore(kanbanStore).setState({
      currentNotesProjectId: "project-1",
      loadNotes,
    } as never);

    dispatchResourceChange({ resource: "project-notes", id: "project-1", revision: 1 });
    await tick();
    dispatchResourceChange({ resource: "project-notes", id: "project-2", revision: 2 });
    await tick();

    expect(loadNotes).toHaveBeenCalledTimes(1);
    expect(loadNotes).toHaveBeenCalledWith("project-1");
  });
});

describe("feature-plan binding", () => {
  test("reloads features only for the project currently open", async () => {
    const loadFeatures = mock(async () => {});
    appCommandStore(featurePlanStore).setState({
      currentProjectId: "project-1",
      loadFeatures,
    } as never);

    dispatchResourceChange({ resource: "feature-plan", id: "project-1", revision: 1 });
    await tick();
    dispatchResourceChange({ resource: "feature-plan", id: "project-2", revision: 2 });
    await tick();

    expect(loadFeatures).toHaveBeenCalledTimes(1);
    expect(loadFeatures).toHaveBeenCalledWith("project-1");
  });
});

describe("config binding", () => {
  test("refetches and installs the config for any config change", async () => {
    // Config is global, so unlike the project-scoped bindings there is no
    // scope guard to satisfy — every client wants every config change.
    const setConfig = mock(() => {});
    const realSetConfig = appCommandStore(configStore).getState().setConfig;
    appCommandStore(configStore).setState({ setConfig } as never);
    try {
      dispatchResourceChange({ resource: "config", id: "app", revision: 1 });
      await tick();

      expect(setConfig).toHaveBeenCalledTimes(1);
    } finally {
      appCommandStore(configStore).setState({ setConfig: realSetConfig });
    }
  });
});

describe("build-pipeline binding", () => {
  test("rehydrates the pipeline from the backend", async () => {
    dispatchResourceChange({ resource: "build-pipeline", id: "pipeline-1", revision: 1 });
    await tick();

    // Control state only: no transcript of this pipeline is on screen.
    expect(hydrateBuildPipeline).toHaveBeenCalledWith(
      "pipeline-1",
      undefined,
      {},
      appCommandScope(),
    );
  });

  test("patches bodies too while a transcript of the pipeline is on screen", async () => {
    const stop = realBuildPipeline.watchBuildPipelineTranscript("pipeline-1", "session-1");
    try {
      dispatchResourceChange({ resource: "build-pipeline", id: "pipeline-1", revision: 1 });
      await tick();

      expect(hydrateBuildPipeline).toHaveBeenCalledWith(
        "pipeline-1",
        undefined,
        { transcripts: true, prioritySessionKey: "session-1" },
        appCommandScope(),
      );
    } finally {
      stop();
    }
  });

  test("drops a locally persisted pipeline the backend no longer holds", async () => {
    // Treating "not found" as authoritative is what stops a stale tab resuming
    // a build another client already finished.
    appCommandStore(buildPipelineStore).setState({
      pipelines: new Map([["pipeline-1", pipeline("pipeline-1", 4)]]),
      buildEnvironmentIds: new Set(["env-1"]),
    });

    dispatchResourceChange({ resource: "build-pipeline", id: "pipeline-1", revision: 5 });
    await tick();

    expect(appCommandStore(buildPipelineStore).getState().pipelines.has("pipeline-1")).toBe(false);
  });

  test("keeps a pipeline the backend has never seen", async () => {
    // backendRevision 0 means a sibling client may still be mid-way through
    // creating it; deleting locally would race that.
    appCommandStore(buildPipelineStore).setState({
      pipelines: new Map([["pipeline-new", pipeline("pipeline-new", 0)]]),
      buildEnvironmentIds: new Set(["env-1"]),
    });

    dispatchResourceChange({ resource: "build-pipeline", id: "pipeline-new", revision: 1 });
    await tick();

    expect(appCommandStore(buildPipelineStore).getState().pipelines.has("pipeline-new")).toBe(true);
  });

  test("keeps the local pipeline when the backend still holds it", async () => {
    hydrateBuildPipeline.mockImplementationOnce(async () => pipeline("pipeline-1", 5));
    appCommandStore(buildPipelineStore).setState({
      pipelines: new Map([["pipeline-1", pipeline("pipeline-1", 4)]]),
      buildEnvironmentIds: new Set(["env-1"]),
    });

    dispatchResourceChange({ resource: "build-pipeline", id: "pipeline-1", revision: 5 });
    await tick();

    expect(appCommandStore(buildPipelineStore).getState().pipelines.has("pipeline-1")).toBe(true);
  });

  test("leaves the store alone when the refetch fails", async () => {
    hydrateBuildPipeline.mockImplementationOnce(async () => {
      throw new Error("backend down");
    });
    appCommandStore(buildPipelineStore).setState({
      pipelines: new Map([["pipeline-1", pipeline("pipeline-1", 4)]]),
      buildEnvironmentIds: new Set(["env-1"]),
    });

    dispatchResourceChange({ resource: "build-pipeline", id: "pipeline-1", revision: 5 });
    await tick();

    expect(appCommandStore(buildPipelineStore).getState().pipelines.has("pipeline-1")).toBe(true);
  });
});

describe("multi-review binding", () => {
  test("rehydrates the backend-owned workflow projection", async () => {
    dispatchResourceChange({ resource: "multi-review", id: "multi-1", revision: 1 });
    await tick();

    expect(hydrateMultiReviewWorkflow).toHaveBeenCalledWith("multi-1", appCommandScope());
  });

  test("contains a backend refresh failure", async () => {
    hydrateMultiReviewWorkflow.mockImplementationOnce(async () => {
      throw new Error("backend down");
    });
    dispatchResourceChange({ resource: "multi-review", id: "multi-offline", revision: 1 });
    await tick();

    expect(hydrateMultiReviewWorkflow).toHaveBeenCalledTimes(1);
  });
});

describe("workflow bindings in a hidden window", () => {
  function setVisibility(state: DocumentVisibilityState): void {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
    document.dispatchEvent(new Event("visibilitychange"));
  }

  afterEach(() => {
    setVisibility("visible");
  });

  test("remembers pipeline and review changes and reads each once when shown", async () => {
    setVisibility("hidden");
    for (let revision = 1; revision <= 3; revision++) {
      dispatchResourceChange({ resource: "build-pipeline", id: "pipeline-1", revision });
      dispatchResourceChange({ resource: "multi-review", id: "multi-1", revision });
      await tick(60);
    }
    expect(hydrateBuildPipeline).not.toHaveBeenCalled();
    expect(hydrateMultiReviewWorkflow).not.toHaveBeenCalled();

    setVisibility("visible");
    await tick();

    expect(hydrateBuildPipeline).toHaveBeenCalledTimes(1);
    expect(hydrateBuildPipeline).toHaveBeenCalledWith(
      "pipeline-1",
      undefined,
      {},
      appCommandScope(),
    );
    expect(hydrateMultiReviewWorkflow).toHaveBeenCalledTimes(1);
    expect(hydrateMultiReviewWorkflow).toHaveBeenCalledWith("multi-1", appCommandScope());
  });

  for (const overflow of [false, true]) {
    test(`retries acknowledged hidden scoped changes after a failed ${overflow ? "overflow" : "point"} read and unchanged manifest`, async () => {
      appCommandStore(projectStore).setState({ projects: [{ id: "project-1" } as never] });
      appCommandStore(environmentStore).setState({ environments: [environment("env-1")] });
      setVisibility("hidden");
      const retry = installControlledTimeout(DEFERRED_WORKFLOW_RETRY_MS);
      const read = overflow ? hydrateBuildPipelinesForProject : hydrateBuildPipeline;
      read.mockImplementationOnce(async () => {
        throw new Error("transient read failure");
      });
      const reviewRead = overflow
        ? hydrateMultiReviewWorkflowsForEnvironment
        : hydrateMultiReviewWorkflow;
      reviewRead.mockImplementationOnce(async () => {
        throw new Error("transient review failure");
      });
      const changes = overflow
        ? Array.from({ length: MAX_DEFERRED_WORKFLOW_READS + 1 }, (_, index) => ({
            resource: "multi-review" as const,
            id: `multi-${index}`,
            revision: index + 1,
          }))
        : [
            { resource: "build-pipeline" as const, id: "pipeline-1", revision: 1 },
            { resource: "multi-review" as const, id: "multi-1", revision: 2 },
          ];
      const originalSetInterval = globalThis.setInterval;
      const originalClearInterval = globalThis.clearInterval;
      let poll!: () => void;
      globalThis.setInterval = ((callback: () => void) => {
        poll = callback;
        return 42 as unknown as ReturnType<typeof setInterval>;
      }) as typeof setInterval;
      globalThis.clearInterval = (() => {}) as typeof clearInterval;
      const calls: number[] = [];
      const loadScopedManifest = mock(async (_generation: string | undefined, cursor: number) => {
        calls.push(cursor);
        return {
          generation: "a".repeat(32),
          cursor: changes.length,
          highWater: changes.length,
          reset: false,
          resetResources: [],
          changes: cursor === 0 ? changes : [],
          revisions: { "build-pipeline": "b".repeat(32), "multi-review": "c".repeat(32) },
          hasMore: false,
        };
      });
      let stop: (() => void) | undefined;
      try {
        stop = startResourceSync({ loadScopedManifest });
        await waitForState(() => calls.length === 1, "first scoped manifest");
        // The next request proves the hidden change was acknowledged.
        poll();
        await waitForState(() => calls.length === 2, "acknowledged scoped manifest");
        expect(calls[1]).toBe(changes.length);
        expect(read).not.toHaveBeenCalled();
        setVisibility("visible");
        await waitForState(() => retry.pendingCount() === 1, "failed read retry");
        expect(read).toHaveBeenCalledTimes(1);
        expect(reviewRead).toHaveBeenCalledTimes(1);
        poll();
        await waitForState(() => calls.length === 3, "unchanged scoped manifest");
        expect(calls[2]).toBe(changes.length);
        retry.advance();
        await waitForState(
          () => read.mock.calls.length === 2 && reviewRead.mock.calls.length === 2,
          "recovered deferred reads",
        );
        // Wait for the single-flight flush to settle, then prove no retry remains.
        for (let i = 0; i < 20; i++) await Promise.resolve();
        retry.assertDrained();
        expect(read).toHaveBeenCalledTimes(2);
        expect(reviewRead).toHaveBeenCalledTimes(2);
      } finally {
        stop?.();
        detach?.();
        retry.restore();
        globalThis.setInterval = originalSetInterval;
        globalThis.clearInterval = originalClearInterval;
      }
    });
  }

  test("reconciles both collections instead when too many ids changed while hidden", async () => {
    appCommandStore(projectStore).setState({ projects: [{ id: "project-1" } as never] });
    appCommandStore(environmentStore).setState({ environments: [environment("env-1")] });
    setVisibility("hidden");
    for (let index = 0; index <= MAX_DEFERRED_WORKFLOW_READS; index++) {
      dispatchResourceChange({ resource: "multi-review", id: `multi-${index}`, revision: index });
    }
    await tick(60);

    setVisibility("visible");
    await tick();

    expect(hydrateMultiReviewWorkflow).not.toHaveBeenCalled();
    expect(hydrateMultiReviewWorkflowsForEnvironment).toHaveBeenCalledWith(
      "env-1",
      appCommandScope(),
    );
    expect(hydrateBuildPipelinesForProject).toHaveBeenCalledWith(
      "project-1",
      undefined,
      appCommandScope(),
    );
  });
});

describe("pane-layout binding", () => {
  test("shows a tab created by another client and adopts backend selection", async () => {
    detach?.();
    appCommandStore(environmentStore).setState({ environments: [environment("env-1")] });
    const paneStore = appCommandStore(paneLayoutStore).getState();
    paneStore.initialize(null, "env-1");
    paneStore.addTab(
      "default",
      {
        id: "review-3",
        type: "agent-native",
        displayTitle: "Review",
        nativeAgentData: {
          environmentId: "env-1",
          isLocal: true,
          sessionId: "session-3",
        },
      },
      "env-1",
    );
    paneStore.beginHydration("env-1");
    paneStore.finishHydration(
      "env-1",
      appCommandStore(paneLayoutStore).getState().environments.get("env-1"),
    );

    const getPaneLayout = mock(async () => ({
      version: PANE_LAYOUT_VERSION,
      environmentId: "env-1",
      containerId: null,
      activePaneId: "default",
      root: {
        kind: "leaf",
        id: "default",
        tabs: [
          {
            id: "review-3",
            type: "agent-native",
            displayTitle: "Review",
            nativeAgentData: {
              environmentId: "env-1",
              sessionId: "session-3",
              isLocal: true,
            },
          },
          {
            id: "review-4",
            type: "agent-native",
            displayTitle: "Review",
            nativeAgentData: {
              environmentId: "env-1",
              sessionId: "session-4",
              isLocal: true,
            },
          },
        ],
        activeTabId: "review-4",
      },
      updatedAt: "2026-07-29T08:00:00.000Z",
      revision: 4,
    }));
    detach = startTestStoreResourceSync({ getPaneLayout: getPaneLayout as never });

    dispatchResourceChange({ resource: "pane-layout", id: "env-1", revision: 1 });
    await tick();

    const pane = appCommandStore(paneLayoutStore).getState().getPane("default", "env-1");
    expect(getPaneLayout).toHaveBeenCalledWith("env-1");
    expect(pane?.tabs.map(({ id }) => id)).toEqual(["review-3", "review-4"]);
    expect(pane?.activeTabId).toBe("review-4");
    expect(pane?.tabs[1]?.nativeAgentData?.sessionId).toBe("session-4");
  });

  test("a layout change drops a layout read ahead of the environment's first open", async () => {
    detach?.();
    const scope = appCommandScope();
    appCommandStore(environmentStore).setState({
      environments: [environment("env-1"), environment("env-2")],
    });
    // Neither environment is hydrated: the change cannot refresh them, so the
    // held read is all that could carry a stale layout into the first open.
    detach = startTestStoreResourceSync({ getPaneLayout: mock(async () => null) as never });
    clearPrefetchedPaneLayouts(scope);
    try {
      expect(prefetchPaneLayout("env-1", scope)).toBe(true);
      expect(prefetchPaneLayout("env-2", scope)).toBe(true);

      dispatchResourceChange({ resource: "pane-layout", id: "env-1", revision: 1 });
      await tick();

      expect(takePrefetchedPaneLayout("env-1", scope)).toBeUndefined();
      const kept = takePrefetchedPaneLayout("env-2", scope);
      expect(kept).toBeDefined();
      void kept?.catch(() => undefined);
    } finally {
      clearPrefetchedPaneLayouts(scope);
    }
  });

  test("moves focus to the build tab on setup completion without a pane-layout frame", async () => {
    detach?.();
    appCommandStore(environmentStore).setState({ environments: [environment("env-1")] });
    appCommandStore(buildPipelineStore).setState({
      pipelines: new Map([["pipe-1", pipeline("pipe-1", 1)]]),
    } as never);

    // The renderer is sitting on the setup terminal it seeded while the setup
    // script ran, exactly as it does mid-provision.
    const paneStore = appCommandStore(paneLayoutStore).getState();
    paneStore.initialize(null, "env-1");
    paneStore.addTab(
      "default",
      {
        id: "build-pipe-1",
        type: "claude-build",
        buildTabData: {
          environmentId: "env-1",
          pipelineId: "pipe-1",
          taskId: "task-1",
          isLocal: true,
        },
      },
      "env-1",
    );
    paneStore.addTab("default", { id: "default", type: "plain", isSetupTab: true }, "env-1");
    paneStore.beginHydration("env-1");
    paneStore.finishHydration(
      "env-1",
      appCommandStore(paneLayoutStore).getState().environments.get("env-1"),
    );
    expect(
      appCommandStore(paneLayoutStore).getState().getPane("default", "env-1")?.activeTabId,
    ).toBe("default");

    // The backend already handed selection to the build surface.
    const getPaneLayout = mock(async () => ({
      version: PANE_LAYOUT_VERSION,
      environmentId: "env-1",
      containerId: null,
      activePaneId: "default",
      root: {
        kind: "leaf",
        id: "default",
        tabs: [
          {
            id: "build-pipe-1",
            type: "claude-build",
            buildTabData: {
              environmentId: "env-1",
              pipelineId: "pipe-1",
              taskId: "task-1",
              isLocal: true,
            },
          },
          { id: "default", type: "plain", isSetupTab: true },
        ],
        activeTabId: "build-pipe-1",
      },
      updatedAt: "2026-07-29T08:00:00.000Z",
      revision: 7,
    }));

    let emitSetupComplete: ((environmentId: string, success?: boolean) => void) | null = null;
    const listen = mock(async (event: string, handler: (e: { payload: unknown }) => void) => {
      if (event === "environment-setup-complete") {
        emitSetupComplete = (environmentId, success = true) =>
          handler({ payload: { environment_id: environmentId, success } });
      }
      return () => {};
    });

    detach = startTestStoreResourceSync({
      getPaneLayout: getPaneLayout as never,
      listen: listen as never,
    });
    await tick();

    // Deliberately never dispatch a "pane-layout" resource change: this is the
    // frame a mid-write or briefly disconnected client misses, which used to
    // strand the user on the setup terminal while the build ran unseen.
    emitSetupComplete!("env-1");
    await tick();

    expect(getPaneLayout).toHaveBeenCalledWith("env-1");
    expect(
      appCommandStore(paneLayoutStore).getState().getPane("default", "env-1")?.activeTabId,
    ).toBe("build-pipe-1");

    // A failed setup publishes the same event. The backend is still the
    // authority on what the layout should be, so re-reading it is correct there
    // too — what must not happen is the refresh being skipped or throwing.
    getPaneLayout.mockClear();
    emitSetupComplete!("env-1", false);
    await tick();
    expect(getPaneLayout).toHaveBeenCalledWith("env-1");
  });

  test("commits a pipeline handoff when setup completion refreshes the layout", async () => {
    detach?.();
    const descriptor = Object.getOwnPropertyDescriptor(window, "orkestrator");
    Object.defineProperty(window, "orkestrator", {
      configurable: true,
      value: { isolatedViewState: true },
    });
    try {
      appCommandStore(environmentStore).setState({
        environments: [
          {
            ...environment("env-1"),
            setupPhase: "running",
            setupScriptsComplete: false,
          },
        ],
      });
      appCommandStore(buildPipelineStore).setState({
        pipelines: new Map([["pipe-1", pipeline("pipe-1", 1)]]),
      } as never);

      const paneStore = appCommandStore(paneLayoutStore).getState();
      paneStore.initialize(null, "env-1");
      paneStore.addTab("default", { id: "default", type: "plain", isSetupTab: true }, "env-1");
      paneStore.addTab(
        "default",
        {
          id: "build-pipe-1",
          type: "claude-build",
          buildTabData: {
            environmentId: "env-1",
            pipelineId: "pipe-1",
            taskId: "task-1",
            isLocal: true,
          },
        },
        "env-1",
      );
      paneStore.setActiveTab("default", "default", "env-1");
      paneStore.beginHydration("env-1");
      paneStore.finishHydration(
        "env-1",
        appCommandStore(paneLayoutStore).getState().environments.get("env-1"),
      );

      armBuildPipelineTabActivation("env-1", "pipe-1");
      expect(getWindowBuildPipelineActivation("env-1")).toBe("pipe-1");
      expect(
        appCommandStore(paneLayoutStore).getState().getPane("default", "env-1")?.activeTabId,
      ).toBe("default");

      appCommandStore(environmentStore).setState({
        environments: [
          {
            ...environment("env-1"),
            setupPhase: "ready",
            setupScriptsComplete: true,
          },
        ],
      });

      const getPaneLayout = mock(async () => ({
        version: PANE_LAYOUT_VERSION,
        environmentId: "env-1",
        containerId: null,
        activePaneId: "default",
        root: {
          kind: "leaf" as const,
          id: "default",
          tabs: [
            { id: "default", type: "plain" as const, isSetupTab: true },
            {
              id: "build-pipe-1",
              type: "claude-build" as const,
              buildTabData: {
                environmentId: "env-1",
                pipelineId: "pipe-1",
                taskId: "task-1",
                isLocal: true,
              },
            },
          ],
          activeTabId: "build-pipe-1",
        },
        updatedAt: "2026-07-29T08:00:00.000Z",
        revision: 7,
      }));

      let emitSetupComplete: ((environmentId: string) => void) | null = null;
      const listen = mock(async (event: string, handler: (e: { payload: unknown }) => void) => {
        if (event === "environment-setup-complete") {
          emitSetupComplete = (environmentId) =>
            handler({ payload: { environment_id: environmentId, success: true } });
        }
        return () => {};
      });

      detach = startTestStoreResourceSync({
        getPaneLayout: getPaneLayout as never,
        listen: listen as never,
      });
      await tick();

      emitSetupComplete!("env-1");
      await tick();

      expect(
        appCommandStore(paneLayoutStore).getState().getPane("default", "env-1")?.activeTabId,
      ).toBe("build-pipe-1");
      expect(getWindowBuildPipelineActivation("env-1")).toBeNull();
    } finally {
      if (descriptor) Object.defineProperty(window, "orkestrator", descriptor);
      else delete window.orkestrator;
    }
  });

  test("moves an unarmed window onto a pipeline the backend published", async () => {
    detach?.();
    const descriptor = Object.getOwnPropertyDescriptor(window, "orkestrator");
    Object.defineProperty(window, "orkestrator", {
      configurable: true,
      value: { isolatedViewState: true },
    });
    try {
      appCommandStore(environmentStore).setState({
        environments: [
          {
            ...environment("env-1"),
            setupPhase: "running",
            setupScriptsComplete: false,
          },
        ],
      });
      appCommandStore(buildPipelineStore).setState({
        pipelines: new Map([["pipe-1", pipeline("pipe-1", 1)]]),
      } as never);

      const paneStore = appCommandStore(paneLayoutStore).getState();
      paneStore.initialize(null, "env-1");
      paneStore.addTab("default", { id: "default", type: "plain", isSetupTab: true }, "env-1");
      paneStore.addTab(
        "default",
        {
          id: "build-pipe-1",
          type: "claude-build",
          buildTabData: {
            environmentId: "env-1",
            pipelineId: "pipe-1",
            taskId: "task-1",
            isLocal: true,
          },
        },
        "env-1",
      );
      paneStore.setActiveTab("default", "default", "env-1");
      paneStore.beginHydration("env-1");
      paneStore.finishHydration(
        "env-1",
        appCommandStore(paneLayoutStore).getState().environments.get("env-1"),
      );

      // No armBuildPipelineTabActivation: a coordinator or agent started this
      // pipeline, so this window holds no one-shot of its own.
      expect(getWindowBuildPipelineActivation("env-1")).toBeNull();

      appCommandStore(environmentStore).setState({
        environments: [
          {
            ...environment("env-1"),
            setupPhase: "ready",
            setupScriptsComplete: true,
          },
        ],
      });

      const getPaneLayout = mock(async () => ({
        version: PANE_LAYOUT_VERSION,
        environmentId: "env-1",
        containerId: null,
        activePaneId: "default",
        root: {
          kind: "leaf" as const,
          id: "default",
          tabs: [
            { id: "default", type: "plain" as const, isSetupTab: true },
            {
              id: "build-pipe-1",
              type: "claude-build" as const,
              buildTabData: {
                environmentId: "env-1",
                pipelineId: "pipe-1",
                taskId: "task-1",
                isLocal: true,
              },
            },
          ],
          activeTabId: "build-pipe-1",
        },
        updatedAt: "2026-07-29T08:00:00.000Z",
        revision: 7,
      }));

      detach = startTestStoreResourceSync({ getPaneLayout: getPaneLayout as never });
      await tick();

      dispatchResourceChange({ resource: "pane-layout", id: "env-1", revision: 3 });
      await tick();

      expect(
        appCommandStore(paneLayoutStore).getState().getPane("default", "env-1")?.activeTabId,
      ).toBe("build-pipe-1");
      expect(hasWindowBuildPipelineHandoffResolved("env-1", "pipe-1")).toBe(true);
      expect(getWindowBuildPipelineActivation("env-1")).toBeNull();
    } finally {
      if (descriptor) Object.defineProperty(window, "orkestrator", descriptor);
      else delete window.orkestrator;
    }
  });

  test("still shows the pipeline tab after the user leaves and returns during setup", async () => {
    detach?.();
    const descriptor = Object.getOwnPropertyDescriptor(window, "orkestrator");
    Object.defineProperty(window, "orkestrator", {
      configurable: true,
      value: { isolatedViewState: true },
    });
    try {
      appCommandStore(environmentStore).setState({
        environments: [
          {
            ...environment("env-1"),
            setupPhase: "running",
            setupScriptsComplete: false,
          },
          environment("env-2"),
        ],
      });
      appCommandStore(buildPipelineStore).setState({
        pipelines: new Map([["pipe-1", pipeline("pipe-1", 1)]]),
      } as never);

      const paneStore = appCommandStore(paneLayoutStore).getState();
      paneStore.initialize(null, "env-1");
      paneStore.addTab("default", { id: "default", type: "plain", isSetupTab: true }, "env-1");
      paneStore.addTab(
        "default",
        {
          id: "build-pipe-1",
          type: "claude-build",
          buildTabData: {
            environmentId: "env-1",
            pipelineId: "pipe-1",
            taskId: "task-1",
            isLocal: true,
          },
        },
        "env-1",
      );
      paneStore.setActiveTab("default", "default", "env-1");
      paneStore.beginHydration("env-1");
      paneStore.finishHydration(
        "env-1",
        appCommandStore(paneLayoutStore).getState().environments.get("env-1"),
      );
      paneStore.initialize(null, "env-2");
      paneStore.beginHydration("env-2");
      paneStore.finishHydration(
        "env-2",
        appCommandStore(paneLayoutStore).getState().environments.get("env-2"),
      );
      paneStore.setActiveEnvironment("env-2");

      armBuildPipelineTabActivation("env-1", "pipe-1");
      expect(
        appCommandStore(paneLayoutStore).getState().getPane("default", "env-1")?.activeTabId,
      ).toBe("default");

      appCommandStore(environmentStore).setState({
        environments: [
          {
            ...environment("env-1"),
            setupPhase: "ready",
            setupScriptsComplete: true,
          },
          environment("env-2"),
        ],
      });

      const getPaneLayout = mock(async (environmentId: string) =>
        environmentId === "env-1"
          ? {
              version: PANE_LAYOUT_VERSION,
              environmentId: "env-1",
              containerId: null,
              activePaneId: "default",
              root: {
                kind: "leaf" as const,
                id: "default",
                tabs: [
                  { id: "default", type: "plain" as const, isSetupTab: true },
                  {
                    id: "build-pipe-1",
                    type: "claude-build" as const,
                    buildTabData: {
                      environmentId: "env-1",
                      pipelineId: "pipe-1",
                      taskId: "task-1",
                      isLocal: true,
                    },
                  },
                ],
                activeTabId: "build-pipe-1",
              },
              updatedAt: "2026-07-29T08:00:00.000Z",
              revision: 8,
            }
          : null,
      );

      let emitSetupComplete: ((environmentId: string) => void) | null = null;
      const listen = mock(async (event: string, handler: (e: { payload: unknown }) => void) => {
        if (event === "environment-setup-complete") {
          emitSetupComplete = (environmentId) =>
            handler({ payload: { environment_id: environmentId, success: true } });
        }
        return () => {};
      });

      detach = startTestStoreResourceSync({
        getPaneLayout: getPaneLayout as never,
        listen: listen as never,
      });
      await tick();

      emitSetupComplete!("env-1");
      await tick();

      expect(
        appCommandStore(paneLayoutStore).getState().getPane("default", "env-1")?.activeTabId,
      ).toBe("build-pipe-1");
      expect(getWindowBuildPipelineActivation("env-1")).toBeNull();

      appCommandStore(paneLayoutStore).getState().setActiveEnvironment("env-1");
      expect(appCommandStore(paneLayoutStore).getState().activeEnvironmentId).toBe("env-1");
      expect(
        appCommandStore(paneLayoutStore).getState().getPane("default", "env-1")?.activeTabId,
      ).toBe("build-pipe-1");
    } finally {
      if (descriptor) Object.defineProperty(window, "orkestrator", descriptor);
      else delete window.orkestrator;
    }
  });

  test("activates a rebuild pipeline tab when setup was already complete", async () => {
    detach?.();
    const descriptor = Object.getOwnPropertyDescriptor(window, "orkestrator");
    Object.defineProperty(window, "orkestrator", {
      configurable: true,
      value: { isolatedViewState: true },
    });
    try {
      appCommandStore(environmentStore).setState({
        environments: [
          {
            ...environment("env-1"),
            setupPhase: "ready",
            setupScriptsComplete: true,
          },
        ],
      });
      appCommandStore(buildPipelineStore).setState({
        pipelines: new Map([
          ["pipe-old", pipeline("pipe-old", 1)],
          ["pipe-new", pipeline("pipe-new", 1)],
        ]),
      } as never);

      const paneStore = appCommandStore(paneLayoutStore).getState();
      paneStore.initialize(null, "env-1");
      paneStore.addTab(
        "default",
        {
          id: "build-pipe-old",
          type: "claude-build",
          buildTabData: {
            environmentId: "env-1",
            pipelineId: "pipe-old",
            taskId: "task-old",
            isLocal: true,
          },
        },
        "env-1",
      );
      paneStore.setActiveTab("default", "build-pipe-old", "env-1");
      paneStore.beginHydration("env-1");
      paneStore.finishHydration(
        "env-1",
        appCommandStore(paneLayoutStore).getState().environments.get("env-1"),
      );

      armBuildPipelineTabActivation("env-1", "pipe-new");
      expect(
        appCommandStore(paneLayoutStore).getState().getPane("default", "env-1")?.activeTabId,
      ).toBe("build-pipe-old");
      expect(getWindowBuildPipelineActivation("env-1")).toBe("pipe-new");

      const getPaneLayout = mock(async () => ({
        version: PANE_LAYOUT_VERSION,
        environmentId: "env-1",
        containerId: null,
        activePaneId: "default",
        root: {
          kind: "leaf" as const,
          id: "default",
          tabs: [
            {
              id: "build-pipe-old",
              type: "claude-build" as const,
              buildTabData: {
                environmentId: "env-1",
                pipelineId: "pipe-old",
                taskId: "task-old",
                isLocal: true,
              },
            },
            {
              id: "build-pipe-new",
              type: "claude-build" as const,
              buildTabData: {
                environmentId: "env-1",
                pipelineId: "pipe-new",
                taskId: "task-new",
                isLocal: true,
              },
            },
          ],
          activeTabId: "build-pipe-new",
        },
        updatedAt: "2026-07-29T08:00:00.000Z",
        revision: 9,
      }));

      detach = startTestStoreResourceSync({
        getPaneLayout: getPaneLayout as never,
      });
      await tick();

      dispatchResourceChange({ resource: "pane-layout", id: "env-1", revision: 9 });
      await tick();

      expect(
        appCommandStore(paneLayoutStore).getState().getPane("default", "env-1")?.activeTabId,
      ).toBe("build-pipe-new");
      expect(getWindowBuildPipelineActivation("env-1")).toBeNull();
    } finally {
      if (descriptor) Object.defineProperty(window, "orkestrator", descriptor);
      else delete window.orkestrator;
    }
  });

  test("stops observing setup completion once detached", async () => {
    detach?.();
    appCommandStore(environmentStore).setState({ environments: [environment("env-1")] });

    const getPaneLayout = mock(async () => null);
    let emitSetupComplete: ((environmentId: string) => void) | null = null;
    const unlisten = mock(() => {});
    const listen = mock(async (event: string, handler: (e: { payload: unknown }) => void) => {
      if (event === "environment-setup-complete") {
        emitSetupComplete = (environmentId) =>
          handler({ payload: { environment_id: environmentId } });
      }
      return unlisten;
    });

    const stop = startTestStoreResourceSync({
      getPaneLayout: getPaneLayout as never,
      listen: listen as never,
    });
    await tick();

    stop();
    expect(unlisten).toHaveBeenCalled();

    // Even if a frame is already in flight when the subscription is torn down,
    // it must not reach into stores this sync no longer owns.
    getPaneLayout.mockClear();
    emitSetupComplete!("env-1");
    await tick();
    expect(getPaneLayout).not.toHaveBeenCalled();
  });

  test("detaches a setup-completion listener that resolves after disposal", async () => {
    detach?.();

    let resolveListen: ((stop: () => void) => void) | null = null;
    const unlisten = mock(() => {});
    const listen = mock((event: string) =>
      event === "environment-setup-complete"
        ? new Promise<() => void>((resolve) => {
            resolveListen = resolve;
          })
        : Promise.resolve(() => {}),
    );

    const stop = startTestStoreResourceSync({
      getPaneLayout: mock(async () => null) as never,
      listen: listen as never,
    });

    // Disposal wins the race: the subscription does not exist yet, so the only
    // place it can be cleaned up is the resolution handler itself. Without that,
    // the listener outlives the sync it belongs to.
    stop();
    expect(unlisten).not.toHaveBeenCalled();
    resolveListen!(unlisten);
    await tick();
    expect(unlisten).toHaveBeenCalled();
  });

  test("warns and keeps the sync alive when observing setup completion fails", async () => {
    detach?.();

    // A native bridge that throws while subscribing must not take down the
    // whole store sync: the ordinary resource-change feed still works, and the
    // handoff still converges through it.
    const listen = mock(async () => {
      throw new Error("native bridge unavailable");
    });
    const logs = captureLogs();
    try {
      const stop = startTestStoreResourceSync({
        getPaneLayout: mock(async () => null) as never,
        listen: listen as never,
      });
      await tick();

      // The rejection is contained and attributed to the subscription it came
      // from, rather than surfacing as an unhandled rejection.
      expect(logs.records()).toContainEqual(
        expect.objectContaining({
          level: "warn",
          area: "web.resource-sync",
          event: "setup-completion.observe-failed",
        }),
      );

      // The sync remains usable and tears down cleanly despite the failure.
      expect(() => stop()).not.toThrow();
    } finally {
      logs.restore();
    }
  });

  test("replays a change that arrives while initial layout hydration is pending", async () => {
    detach?.();
    appCommandStore(environmentStore).setState({ environments: [environment("env-1")] });
    const paneStore = appCommandStore(paneLayoutStore).getState();
    paneStore.initialize(null, "env-1");
    paneStore.beginHydration("env-1");

    const getPaneLayout = mock(async () => ({
      version: PANE_LAYOUT_VERSION,
      environmentId: "env-1",
      containerId: null,
      activePaneId: "default",
      root: {
        kind: "leaf",
        id: "default",
        tabs: [
          { id: "terminal-1", type: "plain" },
          {
            id: "review-mobile",
            type: "agent-native",
            nativeAgentData: {
              environmentId: "env-1",
              sessionId: "session-mobile",
              isLocal: true,
            },
          },
        ],
        activeTabId: "review-mobile",
      },
      updatedAt: "2026-07-29T08:00:00.000Z",
      revision: 2,
    }));
    detach = startTestStoreResourceSync({ getPaneLayout: getPaneLayout as never });

    dispatchResourceChange({ resource: "pane-layout", id: "env-1", revision: 1 });
    await tick();
    expect(getPaneLayout).not.toHaveBeenCalled();

    appCommandStore(paneLayoutStore)
      .getState()
      .finishHydration("env-1", {
        containerId: null,
        activePaneId: "default",
        root: {
          kind: "leaf",
          id: "default",
          tabs: [{ id: "terminal-1", type: "plain" }],
          activeTabId: "terminal-1",
        },
      });
    await tick();

    expect(getPaneLayout).toHaveBeenCalledWith("env-1");
    expect(
      appCommandStore(paneLayoutStore)
        .getState()
        .getAllTabs("env-1")
        .map(({ id }) => id),
    ).toEqual(["terminal-1", "review-mobile"]);
  });

  test("preserves renderer-only launch and connection fields on self-echo", async () => {
    detach?.();
    appCommandStore(environmentStore).setState({ environments: [environment("env-1")] });
    const paneStore = appCommandStore(paneLayoutStore).getState();
    paneStore.initialize(null, "env-1");
    for (const [id, type, dataKey, port] of [
      ["claude", "agent-native", "nativeAgentData", 4101],
      ["codex", "agent-native", "nativeAgentData", 4102],
      ["opencode", "agent-native", "nativeAgentData", 4103],
    ] as const) {
      paneStore.addTab(
        "default",
        {
          id,
          type,
          initialPrompt: `prompt-${id}`,
          initialCommands: [`command-${id}`],
          [dataKey]: {
            environmentId: "env-1",
            isLocal: true,
            hostPort: port,
            sessionId: `local-${id}`,
          },
        },
        "env-1",
      );
    }
    paneStore.beginHydration("env-1");
    paneStore.finishHydration(
      "env-1",
      appCommandStore(paneLayoutStore).getState().environments.get("env-1"),
    );
    const getPaneLayout = mock(async () => ({
      version: PANE_LAYOUT_VERSION,
      environmentId: "env-1",
      containerId: null,
      activePaneId: "default",
      root: {
        kind: "leaf",
        id: "default",
        tabs: [
          {
            id: "claude",
            type: "agent-native",
            nativeAgentData: {
              environmentId: "env-1",
              isLocal: true,
              sessionId: "backend-claude",
            },
          },
          {
            id: "codex",
            type: "agent-native",
            nativeAgentData: {
              environmentId: "env-1",
              isLocal: true,
              sessionId: "backend-codex",
            },
          },
          {
            id: "opencode",
            type: "agent-native",
            nativeAgentData: {
              environmentId: "env-1",
              isLocal: true,
              sessionId: "backend-opencode",
            },
          },
          { id: "remote", type: "plain" },
        ],
        activeTabId: "remote",
      },
      updatedAt: "2026-07-29T08:00:00.000Z",
      revision: 5,
    }));
    detach = startTestStoreResourceSync({ getPaneLayout: getPaneLayout as never });

    dispatchResourceChange({ resource: "pane-layout", id: "env-1", revision: 1 });
    await tick();

    const byId = new Map(
      appCommandStore(paneLayoutStore)
        .getState()
        .getAllTabs("env-1")
        .map((tab) => [tab.id, tab]),
    );
    expect(byId.get("claude")).toMatchObject({
      initialPrompt: "prompt-claude",
      initialCommands: ["command-claude"],
      nativeAgentData: { hostPort: 4101, sessionId: "backend-claude" },
    });
    expect(byId.get("codex")).toMatchObject({
      initialPrompt: "prompt-codex",
      initialCommands: ["command-codex"],
      nativeAgentData: { hostPort: 4102, sessionId: "backend-codex" },
    });
    expect(byId.get("opencode")).toMatchObject({
      initialPrompt: "prompt-opencode",
      initialCommands: ["command-opencode"],
      nativeAgentData: { hostPort: 4103, sessionId: "backend-opencode" },
    });
    expect(byId.has("remote")).toBe(true);
  });

  test("hydrates referenced pipeline and review records before validating tabs", async () => {
    detach?.();
    appCommandStore(environmentStore).setState({ environments: [environment("env-1")] });
    const paneStore = appCommandStore(paneLayoutStore).getState();
    paneStore.initialize(null, "env-1");
    paneStore.addTab("default", { id: "base", type: "plain" }, "env-1");
    paneStore.beginHydration("env-1");
    paneStore.finishHydration(
      "env-1",
      appCommandStore(paneLayoutStore).getState().environments.get("env-1"),
    );
    hydrateBuildPipeline.mockImplementationOnce(async (pipelineId) => {
      appCommandStore(buildPipelineStore).setState({
        pipelines: new Map([[pipelineId, pipeline(pipelineId, 1)]]),
      } as never);
      return pipeline(pipelineId, 1);
    });
    hydrateMultiReviewWorkflow.mockImplementationOnce(async (workflowId) => {
      appCommandStore(multiReviewStore).setState({
        workflows: new Map([
          [workflowId, { id: workflowId, environmentId: "env-1", backendRevision: 1 } as never],
        ]),
      });
      return {} as never;
    });
    const getPaneLayout = mock(async () => ({
      version: PANE_LAYOUT_VERSION,
      environmentId: "env-1",
      containerId: null,
      activePaneId: "default",
      root: {
        kind: "leaf",
        id: "default",
        tabs: [
          { id: "base", type: "plain" },
          {
            id: "build",
            type: "claude-build",
            buildTabData: {
              environmentId: "env-1",
              pipelineId: "pipeline-remote",
              taskId: "task-1",
              isLocal: true,
            },
          },
          {
            id: "review",
            type: "multi-review",
            multiReviewTabData: {
              environmentId: "env-1",
              workflowId: "workflow-remote",
              isLocal: true,
            },
          },
        ],
        activeTabId: "base",
      },
      updatedAt: "2026-07-29T08:00:00.000Z",
      revision: 2,
    }));
    detach = startTestStoreResourceSync({ getPaneLayout: getPaneLayout as never });

    dispatchResourceChange({ resource: "pane-layout", id: "env-1", revision: 1 });
    await tick();

    expect(hydrateBuildPipeline).toHaveBeenCalledWith(
      "pipeline-remote",
      undefined,
      {},
      appCommandScope(),
    );
    expect(hydrateMultiReviewWorkflow).toHaveBeenCalledWith("workflow-remote", appCommandScope());
    expect(
      appCommandStore(paneLayoutStore)
        .getState()
        .getAllTabs("env-1")
        .map(({ id }) => id),
    ).toEqual(["base", "build", "review"]);
  });

  test("does not adopt a layout after disposal during dependency hydration", async () => {
    detach?.();
    appCommandStore(environmentStore).setState({ environments: [environment("env-1")] });
    const paneStore = appCommandStore(paneLayoutStore).getState();
    paneStore.initialize(null, "env-1");
    paneStore.addTab("default", { id: "base", type: "plain" }, "env-1");
    paneStore.beginHydration("env-1");
    paneStore.finishHydration(
      "env-1",
      appCommandStore(paneLayoutStore).getState().environments.get("env-1"),
    );

    let releaseDependency!: () => void;
    let markDependencyStarted!: () => void;
    const dependencyStarted = new Promise<void>((resolve) => {
      markDependencyStarted = resolve;
    });
    const dependencyBlocked = new Promise<void>((resolve) => {
      releaseDependency = resolve;
    });
    hydrateMultiReviewWorkflow.mockImplementationOnce(async () => {
      markDependencyStarted();
      await dependencyBlocked;
      return undefined;
    });
    const getPaneLayout = mock(async () => ({
      version: PANE_LAYOUT_VERSION,
      environmentId: "env-1",
      containerId: null,
      activePaneId: "default",
      root: {
        kind: "leaf",
        id: "default",
        tabs: [
          { id: "base", type: "plain" },
          {
            id: "review-after-detach",
            type: "multi-review",
            multiReviewTabData: { workflowId: "workflow-after-detach" },
          },
        ],
        activeTabId: "base",
      },
      updatedAt: "2026-07-29T08:00:00.000Z",
      revision: 3,
    }));
    const adoptPaneLayout = mock(() => true);
    detach = startTestStoreResourceSync({
      getPaneLayout: getPaneLayout as never,
      adoptPaneLayout,
    });

    dispatchResourceChange({ resource: "pane-layout", id: "env-1", revision: 3 });
    await dependencyStarted;
    detach?.();
    detach = null;
    releaseDependency();
    await tick(0);

    expect(adoptPaneLayout).not.toHaveBeenCalled();
    expect(
      appCommandStore(paneLayoutStore)
        .getState()
        .getAllTabs("env-1")
        .map(({ id }) => id),
    ).toEqual(["base"]);
  });

  test("ignores a delayed layout response after the container is replaced", async () => {
    detach?.();
    const containerEnvironment = (containerId: string) =>
      ({
        ...environment("env-1"),
        environmentType: "containerized",
        containerId,
      }) as Environment;
    appCommandStore(environmentStore).setState({
      environments: [containerEnvironment("container-a")],
    });
    const paneStore = appCommandStore(paneLayoutStore).getState();
    paneStore.initialize("container-a", "env-1");
    paneStore.addTab("default", { id: "container-a-tab", type: "plain" }, "env-1");
    paneStore.beginHydration("env-1");
    paneStore.finishHydration(
      "env-1",
      appCommandStore(paneLayoutStore).getState().environments.get("env-1"),
    );
    let resolveLayout!: (value: unknown) => void;
    let markLayoutRequestStarted!: () => void;
    const layoutRequestStarted = new Promise<void>((resolve) => {
      markLayoutRequestStarted = resolve;
    });
    const getPaneLayout = mock(
      () =>
        new Promise((resolve) => {
          resolveLayout = resolve;
          markLayoutRequestStarted();
        }),
    );
    detach = startTestStoreResourceSync({ getPaneLayout: getPaneLayout as never });

    dispatchResourceChange({ resource: "pane-layout", id: "env-1", revision: 1 });
    await layoutRequestStarted;
    appCommandStore(environmentStore).setState({
      environments: [containerEnvironment("container-b")],
    });
    // TerminalContainer resets the old container's tabs before initializing
    // the replacement. Mirror that production transition here so this test
    // isolates the delayed authoritative read rather than initialize()'s
    // intentional preservation of tabs inserted before a container mounts.
    appCommandStore(paneLayoutStore).getState().reset("env-1");
    appCommandStore(paneLayoutStore).getState().initialize("container-b", "env-1");
    appCommandStore(paneLayoutStore)
      .getState()
      .addTab("default", { id: "container-b-tab", type: "plain" }, "env-1");
    // Initializing a replacement container intentionally preserves already
    // opened tabs so that an active build or agent tab is not lost during a
    // container restart. Capture that authoritative local state before the
    // stale request resolves: the assertion below verifies the response does
    // not install its own tab tree over this generation.
    const tabsBeforeStaleResponse = appCommandStore(paneLayoutStore)
      .getState()
      .getAllTabs("env-1")
      .map(({ id }) => id);
    resolveLayout({
      version: PANE_LAYOUT_VERSION,
      environmentId: "env-1",
      containerId: "container-a",
      activePaneId: "default",
      root: {
        kind: "leaf",
        id: "default",
        tabs: [{ id: "stale-a-tab", type: "plain" }],
        activeTabId: "stale-a-tab",
      },
      updatedAt: "2026-07-29T08:00:00.000Z",
      revision: 2,
    });
    await tick(0);

    expect(
      appCommandStore(paneLayoutStore)
        .getState()
        .getAllTabs("env-1")
        .map(({ id }) => id),
    ).toEqual(tabsBeforeStaleResponse);
    expect(
      appCommandStore(paneLayoutStore)
        .getState()
        .getAllTabs("env-1")
        .map(({ id }) => id),
    ).not.toContain("stale-a-tab");
    expect(
      appCommandStore(paneLayoutStore)
        .getState()
        .getAllTabs("env-1")
        .some(({ id }) => id === "stale-a-tab"),
    ).toBe(false);
    expect(appCommandStore(paneLayoutStore).getState().environments.get("env-1")?.containerId).toBe(
      "container-b",
    );
  });

  test("ignores older overlapping reads and pending reads after detach", async () => {
    detach?.();
    appCommandStore(environmentStore).setState({ environments: [environment("env-1")] });
    const paneStore = appCommandStore(paneLayoutStore).getState();
    paneStore.initialize(null, "env-1");
    paneStore.addTab("default", { id: "base", type: "plain" }, "env-1");
    paneStore.beginHydration("env-1");
    paneStore.finishHydration(
      "env-1",
      appCommandStore(paneLayoutStore).getState().environments.get("env-1"),
    );
    const resolvers: Array<(value: unknown) => void> = [];
    const getPaneLayout = mock(
      () =>
        new Promise((resolve) => {
          resolvers.push(resolve);
        }),
    );
    detach = startTestStoreResourceSync({ getPaneLayout: getPaneLayout as never });
    const saved = (tabId: string, revision: number) => ({
      version: PANE_LAYOUT_VERSION,
      environmentId: "env-1",
      containerId: null,
      activePaneId: "default",
      root: {
        kind: "leaf",
        id: "default",
        tabs: [{ id: tabId, type: "plain" }],
        activeTabId: tabId,
      },
      updatedAt: "2026-07-29T08:00:00.000Z",
      revision,
    });

    dispatchResourceChange({ resource: "pane-layout", id: "env-1", revision: 1 });
    await tick();
    dispatchResourceChange({ resource: "pane-layout", id: "env-1", revision: 2 });
    await tick();
    resolvers[1]?.(saved("newer", 3));
    await tick(0);
    resolvers[0]?.(saved("older", 2));
    await tick(0);
    expect(
      appCommandStore(paneLayoutStore)
        .getState()
        .getAllTabs("env-1")
        .map(({ id }) => id),
    ).toEqual(["newer"]);

    dispatchResourceChange({ resource: "pane-layout", id: "env-1", revision: 3 });
    await tick();
    detach?.();
    detach = null;
    resolvers[2]?.(saved("after-detach", 4));
    await tick(0);
    expect(
      appCommandStore(paneLayoutStore)
        .getState()
        .getAllTabs("env-1")
        .map(({ id }) => id),
    ).toEqual(["newer"]);
  });

  test("contains fetch failures, invalid snapshots, and declined adoption", async () => {
    detach?.();
    appCommandStore(environmentStore).setState({ environments: [environment("env-1")] });
    const paneStore = appCommandStore(paneLayoutStore).getState();
    paneStore.initialize(null, "env-1");
    paneStore.addTab("default", { id: "base", type: "plain" }, "env-1");
    paneStore.beginHydration("env-1");
    paneStore.finishHydration(
      "env-1",
      appCommandStore(paneLayoutStore).getState().environments.get("env-1"),
    );
    const getPaneLayout = mock()
      .mockImplementationOnce(async () => {
        throw new Error("offline");
      })
      .mockImplementationOnce(async () => null)
      .mockImplementationOnce(async () => ({
        version: PANE_LAYOUT_VERSION,
        environmentId: "env-1",
        containerId: null,
        activePaneId: "default",
        root: { kind: "broken" },
        updatedAt: "2026-07-29T08:00:00.000Z",
        revision: 2,
      }))
      .mockImplementationOnce(async () => ({
        version: PANE_LAYOUT_VERSION,
        environmentId: "env-1",
        containerId: null,
        activePaneId: "default",
        root: {
          kind: "leaf",
          id: "default",
          tabs: [{ id: "declined", type: "plain" }],
          activeTabId: "declined",
        },
        updatedAt: "2026-07-29T08:00:00.000Z",
        revision: 3,
      }));
    const adoptPaneLayout = mock(() => false);
    detach = startTestStoreResourceSync({
      getPaneLayout: getPaneLayout as never,
      adoptPaneLayout,
    });

    for (let revision = 1; revision <= 4; revision += 1) {
      dispatchResourceChange({ resource: "pane-layout", id: "env-1", revision });
      await tick();
    }

    expect(getPaneLayout).toHaveBeenCalledTimes(4);
    expect(adoptPaneLayout).toHaveBeenCalledTimes(1);
    expect(
      appCommandStore(paneLayoutStore)
        .getState()
        .getAllTabs("env-1")
        .map(({ id }) => id),
    ).toEqual(["base"]);
  });

  test("re-reads a snapshot it declined once the local write chain settles", async () => {
    detach?.();
    appCommandStore(environmentStore).setState({ environments: [environment("env-1")] });
    const paneStore = appCommandStore(paneLayoutStore).getState();
    paneStore.initialize(null, "env-1");
    paneStore.addTab("default", { id: "base", type: "plain" }, "env-1");
    paneStore.beginHydration("env-1");
    paneStore.finishHydration(
      "env-1",
      appCommandStore(paneLayoutStore).getState().environments.get("env-1"),
    );

    const remoteLayout = (revision: number) => ({
      version: PANE_LAYOUT_VERSION,
      environmentId: "env-1",
      containerId: null,
      activePaneId: "default",
      root: {
        kind: "leaf",
        id: "default",
        tabs: [
          { id: "base", type: "plain" },
          { id: "from-other-client", type: "plain" },
        ],
        activeTabId: "base",
      },
      updatedAt: "2026-07-29T08:00:00.000Z",
      revision,
    });
    const getPaneLayout = mock(async () => remoteLayout(5));
    // The first adoption is declined because a local write is in flight; the
    // second, after that write settled, is accepted.
    const adoptPaneLayout = mock(() => adoptPaneLayout.mock.calls.length > 1);
    const settledBinding: { notify: ((environmentId: string) => void) | null } = {
      notify: null,
    };
    const onWriteSettled = mock((handler: (environmentId: string) => void) => {
      settledBinding.notify = handler;
      return () => {
        settledBinding.notify = null;
      };
    });

    detach = startTestStoreResourceSync({
      getPaneLayout: getPaneLayout as never,
      adoptPaneLayout,
      onPaneLayoutWriteSettled: onWriteSettled as never,
    });

    dispatchResourceChange({ resource: "pane-layout", id: "env-1", revision: 5 });
    await tick();
    expect(adoptPaneLayout).toHaveBeenCalledTimes(1);
    expect(
      appCommandStore(paneLayoutStore)
        .getState()
        .getAllTabs("env-1")
        .map(({ id }) => id),
    ).toEqual(["base"]);

    // Without this replay the dropped snapshot is only recoverable if the write
    // it deferred to succeeds and announces its own revision.
    settledBinding.notify?.("env-1");
    await tick();

    expect(getPaneLayout).toHaveBeenCalledTimes(2);
    expect(
      appCommandStore(paneLayoutStore)
        .getState()
        .getAllTabs("env-1")
        .map(({ id }) => id),
    ).toEqual(["base", "from-other-client"]);

    // A settle for an environment with nothing queued is not a refresh trigger.
    settledBinding.notify?.("env-1");
    await tick();
    expect(getPaneLayout).toHaveBeenCalledTimes(2);
  });

  test("keeps an ambiguous startup handoff through declined adoption and focuses on retry", async () => {
    detach?.();
    const descriptor = Object.getOwnPropertyDescriptor(window, "orkestrator");
    Object.defineProperty(window, "orkestrator", {
      configurable: true,
      value: { isolatedViewState: true },
    });
    const originalConsoleError = console.error;
    console.error = mock(() => {});
    try {
      appCommandStore(environmentStore).setState({ environments: [environment("env-1")] });
      const paneStore = appCommandStore(paneLayoutStore).getState();
      paneStore.initialize(null, "env-1");
      paneStore.addTab("default", { id: "setup", type: "plain", isSetupTab: true }, "env-1");
      paneStore.beginHydration("env-1");
      paneStore.finishHydration(
        "env-1",
        appCommandStore(paneLayoutStore).getState().environments.get("env-1"),
      );

      armStartupAgentTabActivation("env-1");
      startEnvironmentInBackground(async () => {
        // Admission happened in the backend, but the renderer lost the reply.
        throw new Error("response lost after admission");
      }, "env-1");
      await tick(0);
      expect(hasWindowStartupAgentActivation("env-1")).toBe(true);

      const readyLayout = {
        version: PANE_LAYOUT_VERSION,
        environmentId: "env-1",
        containerId: null,
        activePaneId: "default",
        root: {
          kind: "leaf" as const,
          id: "default",
          tabs: [
            { id: "setup", type: "plain" as const, isSetupTab: true },
            {
              id: "startup-agent",
              type: "agent-native" as const,
              nativeAgentData: {
                environmentId: "env-1",
                platform: "codex" as const,
                sessionId: "provider-session",
                isLocal: true,
              },
            },
          ],
          activeTabId: "startup-agent",
        },
        updatedAt: "2026-09-09T08:00:00.000Z",
        revision: 5,
      };
      const getPaneLayout = mock(async () => readyLayout);
      const adoptPaneLayout = mock(() => adoptPaneLayout.mock.calls.length > 1);
      const settledBinding: { notify: ((environmentId: string) => void) | null } = {
        notify: null,
      };
      detach = startTestStoreResourceSync({
        getPaneLayout: getPaneLayout as never,
        adoptPaneLayout,
        onPaneLayoutWriteSettled: ((handler: (environmentId: string) => void) => {
          settledBinding.notify = handler;
          return () => {
            settledBinding.notify = null;
          };
        }) as never,
      });

      dispatchResourceChange({ resource: "pane-layout", id: "env-1", revision: 5 });
      await tick();
      expect(appCommandStore(paneLayoutStore).getState().getActivePane("env-1")?.activeTabId).toBe(
        "setup",
      );
      expect(hasWindowStartupAgentActivation("env-1")).toBe(true);

      settledBinding.notify?.("env-1");
      await tick();

      expect(adoptPaneLayout).toHaveBeenCalledTimes(2);
      expect(appCommandStore(paneLayoutStore).getState().getActivePane("env-1")?.activeTabId).toBe(
        "startup-agent",
      );
      expect(hasWindowStartupAgentActivation("env-1")).toBe(false);
    } finally {
      console.error = originalConsoleError;
      if (descriptor) Object.defineProperty(window, "orkestrator", descriptor);
      else delete window.orkestrator;
    }
  });

  test("hands a prompt-less inactive environment to its startup agent after a setup-ready snapshot that still shows setup", async () => {
    detach?.();
    const descriptor = Object.getOwnPropertyDescriptor(window, "orkestrator");
    Object.defineProperty(window, "orkestrator", {
      configurable: true,
      value: { isolatedViewState: true },
    });
    try {
      appCommandStore(environmentStore).setState({
        environments: [
          {
            ...environment("env-1"),
            setupPhase: "ready",
            setupScriptsComplete: true,
            pendingAgentLaunch: false,
          },
        ],
      });
      const paneStore = appCommandStore(paneLayoutStore).getState();
      paneStore.initialize(null, "env-1");
      paneStore.addTab("default", { id: "default", type: "plain", isSetupTab: true }, "env-1");
      paneStore.beginHydration("env-1");
      paneStore.finishHydration(
        "env-1",
        appCommandStore(paneLayoutStore).getState().environments.get("env-1"),
      );

      armStartupAgentTabActivation("env-1");
      const setupTab = { id: "default", type: "plain" as const, isSetupTab: true };
      const promptlessAgentTab = {
        id: "startup-agent",
        type: "agent-native" as const,
        nativeAgentData: { environmentId: "env-1", isLocal: true },
      };
      const staleLayout = {
        version: PANE_LAYOUT_VERSION,
        environmentId: "env-1",
        containerId: null,
        activePaneId: "default",
        root: {
          kind: "leaf" as const,
          id: "default",
          tabs: [setupTab, promptlessAgentTab],
          activeTabId: "default",
        },
        updatedAt: "2026-09-14T08:00:00.000Z",
        revision: 4,
      };
      const handedOffLayout = {
        ...staleLayout,
        revision: 5,
        updatedAt: "2026-09-14T08:00:01.000Z",
        root: { ...staleLayout.root, activeTabId: "startup-agent" },
      };

      let revision = 4;
      const getPaneLayout = mock(async () => (revision === 4 ? staleLayout : handedOffLayout));
      detach = startTestStoreResourceSync({
        getPaneLayout: getPaneLayout as never,
        adoptPaneLayout: () => true,
      });

      // No TerminalContainer is mounted: this is the inactive-environment path
      // that depends on the persisted window activation surviving the stale
      // setup-ready snapshot until the backend publishes the handoff.
      dispatchResourceChange({ resource: "pane-layout", id: "env-1", revision: 4 });
      await tick();
      expect(appCommandStore(paneLayoutStore).getState().getActivePane("env-1")?.activeTabId).toBe(
        "default",
      );
      expect(hasWindowStartupAgentActivation("env-1")).toBe(true);

      revision = 5;
      dispatchResourceChange({ resource: "pane-layout", id: "env-1", revision: 5 });
      await tick();
      expect(appCommandStore(paneLayoutStore).getState().getActivePane("env-1")?.activeTabId).toBe(
        "startup-agent",
      );
      expect(hasWindowStartupAgentActivation("env-1")).toBe(false);

      // Returning or reloading the initiating window must keep the user's later
      // setup-tab choice; the retired one-shot must not steal focus again.
      appCommandStore(paneLayoutStore).getState().setActiveTab("default", "default", "env-1");
      dispatchResourceChange({ resource: "pane-layout", id: "env-1", revision: 6 });
      await tick();
      expect(appCommandStore(paneLayoutStore).getState().getActivePane("env-1")?.activeTabId).toBe(
        "default",
      );
      expect(hasWindowStartupAgentActivation("env-1")).toBe(false);
    } finally {
      if (descriptor) Object.defineProperty(window, "orkestrator", descriptor);
      else delete window.orkestrator;
    }
  });

  test("ignores a change for an environment this client has not loaded", async () => {
    detach?.();
    appCommandStore(environmentStore).setState({ environments: [] });
    const getPaneLayout = mock(async () => null);
    detach = startTestStoreResourceSync({ getPaneLayout: getPaneLayout as never });

    dispatchResourceChange({ resource: "pane-layout", id: "env-unknown", revision: 1 });
    await tick();

    expect(getPaneLayout).not.toHaveBeenCalled();
  });

  test("applies a pane-layout snapshot after empty hydration left no local record", async () => {
    detach?.();
    appCommandStore(environmentStore).setState({ environments: [environment("env-1")] });
    const paneStore = appCommandStore(paneLayoutStore).getState();
    paneStore.beginHydration("env-1");
    paneStore.finishHydration("env-1");
    expect(appCommandStore(paneLayoutStore).getState().environments.has("env-1")).toBe(false);

    const getPaneLayout = mock(async () => ({
      version: PANE_LAYOUT_VERSION,
      environmentId: "env-1",
      containerId: null,
      activePaneId: "default",
      root: {
        kind: "leaf",
        id: "default",
        tabs: [
          {
            id: "startup-agent",
            type: "agent-native",
            nativeAgentData: {
              environmentId: "env-1",
              sessionId: "late-session",
              isLocal: true,
            },
          },
        ],
        activeTabId: "startup-agent",
      },
      updatedAt: "2026-07-29T12:00:00.000Z",
      revision: 2,
    }));
    detach = startTestStoreResourceSync({ getPaneLayout: getPaneLayout as never });

    dispatchResourceChange({ resource: "pane-layout", id: "env-1", revision: 2 });
    await tick();

    expect(getPaneLayout).toHaveBeenCalledWith("env-1");
    expect(appCommandStore(paneLayoutStore).getState().getAllTabs("env-1")).toMatchObject([
      {
        id: "startup-agent",
        nativeAgentData: { sessionId: "late-session" },
      },
    ]);
  });

  test("drops a snapshot once the environment changed shape mid-read", async () => {
    detach?.();
    appCommandStore(environmentStore).setState({
      environments: [{ ...environment("env-1"), worktreePath: "/tmp/before" } as never],
    });
    const paneStore = appCommandStore(paneLayoutStore).getState();
    paneStore.initialize(null, "env-1");
    paneStore.addTab("default", { id: "base", type: "plain" }, "env-1");
    paneStore.beginHydration("env-1");
    paneStore.finishHydration(
      "env-1",
      appCommandStore(paneLayoutStore).getState().environments.get("env-1"),
    );

    const getPaneLayout = mock(async () => {
      // The environment is re-created onto a different worktree while the read
      // is in flight, so its file tabs would resolve against the wrong tree.
      appCommandStore(environmentStore).setState({
        environments: [{ ...environment("env-1"), worktreePath: "/tmp/after" } as never],
      });
      return {
        version: PANE_LAYOUT_VERSION,
        environmentId: "env-1",
        containerId: null,
        activePaneId: "default",
        root: {
          kind: "leaf",
          id: "default",
          tabs: [
            { id: "base", type: "plain" },
            { id: "late", type: "plain" },
          ],
          activeTabId: "base",
        },
        updatedAt: "2026-07-29T08:00:00.000Z",
        revision: 6,
      };
    });
    detach = startTestStoreResourceSync({ getPaneLayout: getPaneLayout as never });

    dispatchResourceChange({ resource: "pane-layout", id: "env-1", revision: 6 });
    await tick();

    expect(
      appCommandStore(paneLayoutStore)
        .getState()
        .getAllTabs("env-1")
        .map(({ id }) => id),
    ).toEqual(["base"]);
  });

  test("drops a snapshot when its environment disappears during the read", async () => {
    detach?.();
    appCommandStore(environmentStore).setState({ environments: [environment("env-1")] });
    const paneStore = appCommandStore(paneLayoutStore).getState();
    paneStore.initialize(null, "env-1");
    paneStore.addTab("default", { id: "base", type: "plain" }, "env-1");
    paneStore.beginHydration("env-1");
    paneStore.finishHydration(
      "env-1",
      appCommandStore(paneLayoutStore).getState().environments.get("env-1"),
    );
    const getPaneLayout = mock(async () => {
      appCommandStore(environmentStore).setState({ environments: [] });
      return {
        version: PANE_LAYOUT_VERSION,
        environmentId: "env-1",
        containerId: null,
        activePaneId: "default",
        root: {
          kind: "leaf",
          id: "default",
          tabs: [
            { id: "base", type: "plain" },
            { id: "late", type: "plain" },
          ],
          activeTabId: "base",
        },
        updatedAt: "2026-07-29T08:00:00.000Z",
        revision: 7,
      };
    });
    const adoptPaneLayout = mock(() => true);
    detach = startTestStoreResourceSync({
      getPaneLayout: getPaneLayout as never,
      adoptPaneLayout,
    });

    dispatchResourceChange({ resource: "pane-layout", id: "env-1", revision: 7 });
    await tick();

    expect(adoptPaneLayout).not.toHaveBeenCalled();
    expect(
      appCommandStore(paneLayoutStore)
        .getState()
        .getAllTabs("env-1")
        .map(({ id }) => id),
    ).toEqual(["base"]);
  });

  test("drops a snapshot when pane hydration disappears during the read", async () => {
    detach?.();
    appCommandStore(environmentStore).setState({ environments: [environment("env-1")] });
    const paneStore = appCommandStore(paneLayoutStore).getState();
    paneStore.initialize(null, "env-1");
    paneStore.addTab("default", { id: "base", type: "plain" }, "env-1");
    paneStore.beginHydration("env-1");
    paneStore.finishHydration(
      "env-1",
      appCommandStore(paneLayoutStore).getState().environments.get("env-1"),
    );
    const getPaneLayout = mock(async () => {
      appCommandStore(paneLayoutStore).setState({ hydration: new Map() });
      return {
        version: PANE_LAYOUT_VERSION,
        environmentId: "env-1",
        containerId: null,
        activePaneId: "default",
        root: {
          kind: "leaf",
          id: "default",
          tabs: [
            { id: "base", type: "plain" },
            { id: "late", type: "plain" },
          ],
          activeTabId: "base",
        },
        updatedAt: "2026-07-29T08:00:00.000Z",
        revision: 8,
      };
    });
    const adoptPaneLayout = mock(() => true);
    detach = startTestStoreResourceSync({
      getPaneLayout: getPaneLayout as never,
      adoptPaneLayout,
    });

    dispatchResourceChange({ resource: "pane-layout", id: "env-1", revision: 8 });
    await tick();

    expect(adoptPaneLayout).not.toHaveBeenCalled();
    expect(
      appCommandStore(paneLayoutStore)
        .getState()
        .getAllTabs("env-1")
        .map(({ id }) => id),
    ).toEqual(["base"]);
  });

  test("drops a snapshot once the environment type changed mid-read", async () => {
    detach?.();
    appCommandStore(environmentStore).setState({ environments: [environment("env-1")] });
    const paneStore = appCommandStore(paneLayoutStore).getState();
    paneStore.initialize(null, "env-1");
    paneStore.addTab("default", { id: "base", type: "plain" }, "env-1");
    paneStore.beginHydration("env-1");
    paneStore.finishHydration(
      "env-1",
      appCommandStore(paneLayoutStore).getState().environments.get("env-1"),
    );

    const getPaneLayout = mock(async () => {
      appCommandStore(environmentStore).setState({
        environments: [
          {
            ...environment("env-1"),
            environmentType: "docker",
            containerId: null,
          } as never,
        ],
      });
      return {
        version: PANE_LAYOUT_VERSION,
        environmentId: "env-1",
        containerId: null,
        activePaneId: "default",
        root: {
          kind: "leaf",
          id: "default",
          tabs: [
            { id: "base", type: "plain" },
            { id: "late", type: "plain" },
          ],
          activeTabId: "base",
        },
        updatedAt: "2026-07-29T08:00:00.000Z",
        revision: 7,
      };
    });
    detach = startTestStoreResourceSync({ getPaneLayout: getPaneLayout as never });

    dispatchResourceChange({ resource: "pane-layout", id: "env-1", revision: 7 });
    await tick();

    expect(
      appCommandStore(paneLayoutStore)
        .getState()
        .getAllTabs("env-1")
        .map(({ id }) => id),
    ).toEqual(["base"]);
  });

  test("drops a snapshot superseded while its dependencies were hydrating", async () => {
    detach?.();
    appCommandStore(environmentStore).setState({ environments: [environment("env-1")] });
    const paneStore = appCommandStore(paneLayoutStore).getState();
    paneStore.initialize(null, "env-1");
    paneStore.addTab("default", { id: "base", type: "plain" }, "env-1");
    paneStore.beginHydration("env-1");
    paneStore.finishHydration(
      "env-1",
      appCommandStore(paneLayoutStore).getState().environments.get("env-1"),
    );

    const staleLayout = {
      version: PANE_LAYOUT_VERSION,
      environmentId: "env-1",
      containerId: null,
      activePaneId: "default",
      root: {
        kind: "leaf",
        id: "default",
        tabs: [
          { id: "base", type: "plain" },
          {
            id: "stale",
            type: "multi-review",
            multiReviewTabData: { workflowId: "workflow-stale" },
          },
        ],
        activeTabId: "base",
      },
      updatedAt: "2026-07-29T08:00:00.000Z",
      revision: 8,
    };
    const freshLayout = {
      version: PANE_LAYOUT_VERSION,
      environmentId: "env-1",
      containerId: null,
      activePaneId: "default",
      root: {
        kind: "leaf",
        id: "default",
        tabs: [
          { id: "base", type: "plain" },
          { id: "fresh", type: "plain" },
        ],
        activeTabId: "fresh",
      },
      updatedAt: "2026-07-29T08:00:01.000Z",
      revision: 9,
    };
    const getPaneLayout = mock()
      .mockImplementationOnce(async () => staleLayout)
      .mockImplementationOnce(async () => freshLayout);
    let releaseStaleDependency!: () => void;
    let markStaleDependencyStarted!: () => void;
    const staleDependencyStarted = new Promise<void>((resolve) => {
      markStaleDependencyStarted = resolve;
    });
    const staleDependencyBlocked = new Promise<void>((resolve) => {
      releaseStaleDependency = resolve;
    });
    hydrateMultiReviewWorkflow.mockImplementationOnce(async () => {
      markStaleDependencyStarted();
      await staleDependencyBlocked;
      return undefined;
    });
    detach = startTestStoreResourceSync({ getPaneLayout: getPaneLayout as never });

    dispatchResourceChange({ resource: "pane-layout", id: "env-1", revision: 8 });
    await staleDependencyStarted;
    dispatchResourceChange({ resource: "pane-layout", id: "env-1", revision: 9 });
    await tick();
    releaseStaleDependency();
    await tick(0);

    expect(
      appCommandStore(paneLayoutStore)
        .getState()
        .getAllTabs("env-1")
        .map(({ id }) => id),
    ).toEqual(["base", "fresh"]);
    expect(
      appCommandStore(paneLayoutStore).getState().getPane("default", "env-1")?.activeTabId,
    ).toBe("fresh");
  });

  test("removes a deferred refresh when its hydration record disappears", async () => {
    detach?.();
    appCommandStore(environmentStore).setState({ environments: [environment("env-1")] });
    const paneStore = appCommandStore(paneLayoutStore).getState();
    paneStore.initialize(null, "env-1");
    paneStore.addTab("default", { id: "base", type: "plain" }, "env-1");
    paneStore.beginHydration("env-1");
    const getPaneLayout = mock(async () => null);
    detach = startTestStoreResourceSync({ getPaneLayout: getPaneLayout as never });

    dispatchResourceChange({ resource: "pane-layout", id: "env-1", revision: 10 });
    await tick();
    expect(getPaneLayout).not.toHaveBeenCalled();

    appCommandStore(paneLayoutStore).setState({ hydration: new Map() });
    appCommandStore(paneLayoutStore)
      .getState()
      .finishHydration(
        "env-1",
        appCommandStore(paneLayoutStore).getState().environments.get("env-1"),
      );
    await tick(0);
    expect(getPaneLayout).not.toHaveBeenCalled();

    dispatchResourceChange({ resource: "pane-layout", id: "env-1", revision: 11 });
    await tick();
    expect(getPaneLayout).toHaveBeenCalledTimes(1);
  });

  test("forgets a declined refresh when its pane environment disappears", async () => {
    detach?.();
    appCommandStore(environmentStore).setState({ environments: [environment("env-1")] });
    const paneStore = appCommandStore(paneLayoutStore).getState();
    paneStore.initialize(null, "env-1");
    paneStore.addTab("default", { id: "base", type: "plain" }, "env-1");
    paneStore.beginHydration("env-1");
    paneStore.finishHydration(
      "env-1",
      appCommandStore(paneLayoutStore).getState().environments.get("env-1"),
    );
    const getPaneLayout = mock(async () => ({
      version: PANE_LAYOUT_VERSION,
      environmentId: "env-1",
      containerId: null,
      activePaneId: "default",
      root: {
        kind: "leaf",
        id: "default",
        tabs: [{ id: "remote", type: "plain" }],
        activeTabId: "remote",
      },
      updatedAt: "2026-07-29T08:00:00.000Z",
      revision: 12,
    }));
    const settledBinding: { notify: ((environmentId: string) => void) | null } = {
      notify: null,
    };
    const onWriteSettled = mock((handler: (environmentId: string) => void) => {
      settledBinding.notify = handler;
      return () => {
        settledBinding.notify = null;
      };
    });
    detach = startTestStoreResourceSync({
      getPaneLayout: getPaneLayout as never,
      adoptPaneLayout: () => false,
      onPaneLayoutWriteSettled: onWriteSettled as never,
    });

    dispatchResourceChange({ resource: "pane-layout", id: "env-1", revision: 12 });
    await tick();
    expect(getPaneLayout).toHaveBeenCalledTimes(1);

    appCommandStore(paneLayoutStore).setState({ environments: new Map() });
    settledBinding.notify?.("env-1");
    await tick();

    expect(getPaneLayout).toHaveBeenCalledTimes(1);
  });
});

/**
 * Code item 9 of the service preview rollout: a pane-layout echo of an older
 * local save must never re-apply that save's `browserData.url` over a newer
 * local one, and another client's save must reach an open, hydrated renderer.
 * These drive the production write path (`apply_pane_layout_intent`) and the
 * change-feed refresh together against one fake backend record.
 */
describe("pane-layout echo ordering", () => {
  function gate() {
    let open!: () => void;
    const opened = new Promise<void>((resolve) => {
      open = resolve;
    });
    return { opened, open };
  }

  function browserTab(url: string) {
    return { id: "browser-1", type: "browser" as const, browserData: { url } };
  }

  function tabUrl(): string | undefined {
    return appCommandStore(paneLayoutStore).getState().getPane("default", "env-1")?.tabs[0]
      ?.browserData?.url;
  }

  /** A fake backend record: intents merge like the backend and bump the revision. */
  async function startFakeBackend(initialUrl: string) {
    const backend = await import("@/lib/backend");
    const { startPaneLayoutPersistence, createPersistedPaneLayoutInput } =
      await import("./pane-layout-persistence");
    const { mergePersistedPaneLayouts } = await import("@orkestrator/protocol/pane-layout-merge");

    appCommandStore(environmentStore).setState({ environments: [environment("env-1")] });
    const paneStore = appCommandStore(paneLayoutStore).getState();
    paneStore.initialize(null, "env-1");
    paneStore.addTab("default", browserTab(initialUrl), "env-1");
    const hydrated = {
      ...appCommandStore(paneLayoutStore).getState().environments.get("env-1")!,
      backendRevision: 4,
    };
    let record: PersistedPaneLayout = {
      ...createPersistedPaneLayoutInput(hydrated),
      environmentId: "env-1",
      updatedAt: "2026-10-25T00:00:00.000Z",
      revision: 4,
    };
    const intentGates: Array<ReturnType<typeof gate> | null> = [];
    const applyIntent = spyOn(backend, "applyPaneLayoutIntent").mockImplementation(
      async (_environmentId, base, desired) => {
        const current = {
          version: record.version,
          containerId: record.containerId,
          activePaneId: record.activePaneId,
          root: record.root,
        };
        record = {
          ...mergePersistedPaneLayouts(base, desired, current as typeof desired),
          environmentId: "env-1",
          updatedAt: "2026-10-25T00:00:00.000Z",
          revision: record.revision + 1,
        };
        const saved = structuredClone(record);
        await intentGates[applyIntent.mock.calls.length - 1]?.opened;
        return saved;
      },
    );
    const readGates: Array<ReturnType<typeof gate> | null> = [];
    const getPaneLayout = mock(async (_environmentId: string) => {
      // The read observes the record when it is served; only its answer is late.
      const snapshot = structuredClone(record);
      await readGates[getPaneLayout.mock.calls.length - 1]?.opened;
      return snapshot;
    });

    const stopPersistence = startPaneLayoutPersistence({
      hydrateDependencies: async () => undefined,
    });
    detach?.();
    detach = startTestStoreResourceSync({ getPaneLayout: getPaneLayout as never });
    paneStore.beginHydration("env-1");
    appCommandStore(paneLayoutStore).getState().finishHydration("env-1", hydrated);

    const urls: Array<string | undefined> = [];
    const unsubscribe = appCommandStore(paneLayoutStore).subscribe(() => {
      const url = tabUrl();
      if (urls.at(-1) !== url) urls.push(url);
    });
    return {
      intentGates,
      readGates,
      applyIntent,
      getPaneLayout,
      urls,
      record: () => record,
      setRecord: (next: PersistedPaneLayout) => {
        record = next;
      },
      stop: () => {
        unsubscribe();
        stopPersistence();
        applyIntent.mockRestore();
      },
    };
  }

  for (const echoArrives of ["after the newer save settles", "while the newer save is in flight"]) {
    test(`an older local save's echo of a plain URL tab is ignored ${echoArrives}`, async () => {
      const fake = await startFakeBackend("http://localhost:3000/");
      try {
        const gateA = gate();
        const gateB = gate();
        const echo = gate();
        fake.intentGates.push(gateA, echoArrives === "after the newer save settles" ? null : gateB);
        fake.readGates.push(echo);

        appCommandStore(paneLayoutStore)
          .getState()
          .updateTabBrowserUrl("browser-1", "http://localhost:3000/a", "env-1");
        await waitForState(() => fake.applyIntent.mock.calls.length === 1, "save A");
        // Save A is durable (revision 5); its announcement's read is slow.
        dispatchResourceChange({ resource: "pane-layout", id: "env-1", revision: 5 });
        await waitForState(() => fake.getPaneLayout.mock.calls.length === 1, "echo read");

        appCommandStore(paneLayoutStore)
          .getState()
          .updateTabBrowserUrl("browser-1", "http://localhost:3000/b", "env-1");
        gateA.open();
        await waitForState(() => fake.applyIntent.mock.calls.length === 2, "save B");
        expect(fake.record().revision).toBe(6);

        if (echoArrives === "after the newer save settles") {
          await waitForState(
            () =>
              appCommandStore(paneLayoutStore).getState().environments.get("env-1")
                ?.backendRevision === 6,
            "save B installed",
          );
          echo.open();
          await tick();
        } else {
          echo.open();
          await tick();
          gateB.open();
          // The declined echo is re-read once the write chain is idle.
          await waitForState(() => fake.getPaneLayout.mock.calls.length === 2, "re-read");
          await tick();
        }

        expect(tabUrl()).toBe("http://localhost:3000/b");
        expect(fake.urls).toEqual(["http://localhost:3000/a", "http://localhost:3000/b"]);

        // The newer announcement then converges on the same URL.
        dispatchResourceChange({ resource: "pane-layout", id: "env-1", revision: 6 });
        await tick();
        expect(tabUrl()).toBe("http://localhost:3000/b");
        expect(fake.urls.at(-1)).toBe("http://localhost:3000/b");
        expect(fake.urls.filter((url) => url === "http://localhost:3000/a")).toHaveLength(1);
      } finally {
        fake.stop();
      }
    });
  }

  for (const client of ["a browser client", "an Electron window"]) {
    test(`another client's save with a different tab set reaches ${client} that already hydrated`, async () => {
      const descriptor = Object.getOwnPropertyDescriptor(window, "orkestrator");
      if (client === "an Electron window") {
        // Electron windows keep their own pane selection while adopting structure.
        Object.defineProperty(window, "orkestrator", {
          configurable: true,
          value: { isolatedViewState: true },
        });
      }
      const fake = await startFakeBackend("http://localhost:3000/");
      try {
        // `save_pane_layout` from another client: a full replacement at revision 5.
        const next = structuredClone(fake.record());
        (next.root as { tabs: unknown[] }).tabs = [
          browserTab("http://localhost:3000/"),
          { id: "browser-2", type: "browser", browserData: { url: "http://localhost:4000/" } },
        ];
        fake.setRecord({ ...next, revision: 5 });
        dispatchResourceChange({ resource: "pane-layout", id: "env-1", revision: 5 });
        await waitForState(
          () =>
            appCommandStore(paneLayoutStore).getState().getPane("default", "env-1")?.tabs.length ===
            2,
          "the external tab set",
        );
        expect(
          appCommandStore(paneLayoutStore).getState().environments.get("env-1")?.backendRevision,
        ).toBe(5);
        // Adopting it wrote nothing back.
        expect(fake.applyIntent).not.toHaveBeenCalled();
      } finally {
        fake.stop();
        if (client === "an Electron window") {
          if (descriptor) Object.defineProperty(window, "orkestrator", descriptor);
          else Reflect.deleteProperty(window, "orkestrator");
        }
      }
    });
  }
});

describe("authoritative resync", () => {
  test("converges renderer collections through the real command boundary after a backend restart", async () => {
    detach?.();
    detach = null;

    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "ork-resource-restart-"));
    const { StorageService, createEnvironment, createProject } =
      await import("../../../backend/src/core/storage/service");
    const { createCommandRegistry } = await import("../../../backend/src/core/commands/registry");
    const nativeEvents = await import("@/lib/native/events");
    const listenMock = nativeEvents.listen as ReturnType<typeof mock>;
    const eventHandlers = new Map<string, (event: { payload: unknown }) => void>();
    listenMock.mockImplementation(
      async (event: string, handler: (event: { payload: unknown }) => void) => {
        eventHandlers.set(event, handler);
        return () => eventHandlers.delete(event);
      },
    );

    let stopTransport: (() => void) | undefined;
    let stopStores: (() => void) | undefined;
    try {
      const firstBackend = new StorageService(dataDir);
      await firstBackend.init();
      const project = await firstBackend.addProject(
        createProject("https://example.test/owner/project.git"),
      );
      const environmentSnapshot = await firstBackend.addEnvironment(
        createEnvironment(project.id, {
          name: "Before restart",
          environmentType: "local",
        }),
      );
      let activeBackend = firstBackend;
      const commands = createCommandRegistry();
      const commandContext = () => ({ storage: activeBackend }) as never;
      const invokeCommand = async (name: string, args: Record<string, unknown>) => {
        const command = commands.get(name);
        if (!command) throw new Error(`Missing command: ${name}`);
        return command(args, commandContext());
      };
      const manifestCalls: Array<{
        knownGeneration?: string;
        knownRevisions?: Record<string, string>;
      }> = [];

      appCommandStore(sessionStore).setState({
        loadSessionsForEnvironment: mock(async () => undefined),
      } as never);
      stopStores = startStoreResourceSync({
        getConfig: async () => ({}) as never,
        getProjects: async () => (await invokeCommand("get_projects", {})) as never,
        getEnvironmentSnapshots: async (projectId: string) =>
          (await invokeCommand("get_environment_snapshots", { projectId })) as never,
        getAgentMailSummary: async () =>
          (await invokeCommand("get_agent_mail_summary", {})) as never,
      });
      stopTransport = startResourceSync({
        loadScopedManifest: async (knownGeneration, cursor, knownRevisions, highWater) => {
          manifestCalls.push({ knownGeneration, knownRevisions });
          return (await invokeCommand("get_scoped_resource_revision_manifest", {
            knownGeneration,
            cursor,
            knownRevisions,
            highWater,
          })) as never;
        },
      });

      await waitForState(
        () =>
          eventHandlers.has(nativeEvents.NATIVE_EVENT_STREAM_CONNECTED_EVENT) &&
          manifestCalls.length >= 1,
        "attach-time resync and connection listener",
      );
      const connected = eventHandlers.get(nativeEvents.NATIVE_EVENT_STREAM_CONNECTED_EVENT);
      if (!connected) throw new Error("Connection listener did not attach");
      // Pin the first announcement to the attach-time window before any
      // restart work can expire BOOT_ANNOUNCE_COALESCE_MS. A coalesced boot
      // connect must not start a second load.
      connected({ payload: undefined });
      expect(manifestCalls).toHaveLength(1);

      await waitForState(
        () =>
          appCommandStore(projectStore)
            .getState()
            .projects.some(({ id }) => id === project.id) &&
          appCommandStore(environmentStore)
            .getState()
            .environments.some(({ id }) => id === environmentSnapshot.id),
        "initial project and environment hydration",
      );
      expect(appCommandStore(projectStore).getState().projects).toEqual([project]);
      expect(appCommandStore(environmentStore).getState().environments).toEqual([
        expect.objectContaining({
          id: environmentSnapshot.id,
          name: environmentSnapshot.name,
        }),
      ]);
      const firstGeneration = manifestCalls[0]?.knownGeneration;
      expect(firstGeneration).toBeUndefined();

      const restartedBackend = new StorageService(dataDir);
      await restartedBackend.init();
      activeBackend = restartedBackend;
      await restartedBackend.updateProject(project.id, { name: "After restart" });
      await restartedBackend.updateEnvironment(environmentSnapshot.id, {
        name: "After restart",
      });

      // A later announcement models the backend process reconnect that must
      // retain the first generation. It is outside the boot window by design.
      connected({ payload: undefined });
      await waitForState(
        () =>
          manifestCalls.length >= 2 &&
          appCommandStore(projectStore)
            .getState()
            .projects.some(({ name }) => name === "After restart") &&
          appCommandStore(environmentStore)
            .getState()
            .environments.some(({ name }) => name === "After restart"),
        "post-restart authoritative collection hydration",
      );
      // Polling stops at the first satisfying observation, which on its own
      // cannot prove no follow-up load is still queued. Settle past the
      // attach-time window so an extra manifest load is counted here instead
      // of after the test has already passed.
      await realSleep(BOOT_ANNOUNCE_COALESCE_MS);

      expect(manifestCalls).toHaveLength(2);
      expect(manifestCalls[1]?.knownGeneration).toEqual(expect.any(String));
      expect(manifestCalls[1]?.knownGeneration).not.toBe(restartedBackend.getResourceGeneration());
      expect(appCommandStore(projectStore).getState().projects).toEqual([
        expect.objectContaining({ id: project.id, name: "After restart" }),
      ]);
      expect(appCommandStore(environmentStore).getState().environments).toEqual([
        expect.objectContaining({ id: environmentSnapshot.id, name: "After restart" }),
      ]);
    } finally {
      stopTransport?.();
      stopStores?.();
      listenMock.mockImplementation(async () => () => undefined);
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  }, 20_000);

  test("does not let an older project snapshot overwrite a newer collection", async () => {
    detach?.();
    const stale = { id: "project-stale", name: "stale", order: 0 } as never;
    const current = { id: "project-current", name: "current", order: 0 } as never;
    let resolveProjects!: (projects: never[]) => void;
    const getProjects = mock()
      .mockImplementationOnce(
        () =>
          new Promise<never[]>((resolve) => {
            resolveProjects = resolve;
          }),
      )
      .mockImplementation(async () => [current]);
    detach = startTestStoreResourceSync({
      getProjects: getProjects as never,
      getEnvironmentSnapshots: mock(async () => []) as never,
    });

    requestResourceResync();
    await tick(0);
    appCommandStore(projectStore).setState({ projects: [current] });
    resolveProjects([stale]);
    await tick();

    expect(appCommandStore(projectStore).getState().projects).toEqual([current]);
    expect(getProjects).toHaveBeenCalledTimes(2);
  });

  test("reruns project hydration when its mutation version changes mid-read", async () => {
    detach?.();
    const initial = { id: "project-initial", name: "initial", order: 0 } as never;
    const stale = { id: "project-stale", name: "stale", order: 0 } as never;
    const converged = { id: "project-current", name: "current", order: 0 } as never;
    appCommandStore(projectStore).setState({ projects: [initial] });
    let resolveProjects!: (projects: never[]) => void;
    const getProjects = mock()
      .mockImplementationOnce(
        () =>
          new Promise<never[]>((resolve) => {
            resolveProjects = resolve;
          }),
      )
      .mockImplementation(async () => [converged]);
    detach = startTestStoreResourceSync({
      getProjects: getProjects as never,
      getEnvironmentSnapshots: mock(async () => []) as never,
    });

    requestResourceResync();
    await tick(0);
    // Leave the array identity alone so this specifically exercises the
    // applySnapshot mutation-version rejection path.
    appCommandStore(projectStore).getState().invalidateSnapshots();
    resolveProjects([stale]);
    await tick();

    expect(getProjects).toHaveBeenCalledTimes(2);
    expect(appCommandStore(projectStore).getState().projects).toEqual([converged]);
  });

  test("does not let an older environment snapshot overwrite a newer collection", async () => {
    detach?.();
    const project = { id: "project-1", name: "project", order: 0 } as never;
    const stale = environment("env-stale");
    const current = environment("env-current");
    appCommandStore(projectStore).setState({ projects: [project] });
    let resolveEnvironments!: (environments: Environment[]) => void;
    const getEnvironmentSnapshots = mock()
      .mockImplementationOnce(
        () =>
          new Promise<Environment[]>((resolve) => {
            resolveEnvironments = resolve;
          }),
      )
      .mockImplementation(async () => [current]);
    detach = startTestStoreResourceSync({
      getProjects: mock(async () => [project]) as never,
      getEnvironmentSnapshots: getEnvironmentSnapshots as never,
    });

    requestResourceResync();
    await tick(0);
    appCommandStore(environmentStore).setState({ environments: [current] });
    resolveEnvironments([stale]);
    await tick();

    expect(appCommandStore(environmentStore).getState().environments).toEqual([current]);
    expect(getEnvironmentSnapshots).toHaveBeenCalledTimes(2);
  });

  test("rehydrates project and environment collections without mounted UI loaders", async () => {
    detach?.();
    const project = { id: "project-new", name: "new", order: 0 } as never;
    const authoritativeEnvironment = {
      ...environment("env-new"),
      projectId: "project-new",
    };
    const getProjects = mock(async () => [project]);
    const getEnvironmentSnapshots = mock(async (projectId: string) =>
      projectId === "project-new" ? [authoritativeEnvironment] : [],
    );
    detach = startTestStoreResourceSync({
      getProjects: getProjects as never,
      getEnvironmentSnapshots: getEnvironmentSnapshots as never,
    });

    requestResourceResync();
    await tick();

    expect(appCommandStore(projectStore).getState().projects).toEqual([project]);
    expect(appCommandStore(environmentStore).getState().environments).toEqual([
      authoritativeEnvironment,
    ]);
    expect(getEnvironmentSnapshots).toHaveBeenCalledWith("project-new");
  });

  test("refreshes every active backend-owned store after a reconnect or gap", async () => {
    const loadSessionsForEnvironment = mock(async () => {});
    const loadTasks = mock(async () => {});
    const loadNotes = mock(async () => {});
    const loadFeatures = mock(async () => {});
    appCommandStore(environmentStore).setState({ environments: [environment("env-1")] });
    appCommandStore(projectStore).setState({
      projects: [{ id: "project-1" } as never],
    });
    appCommandStore(sessionStore).setState({ loadSessionsForEnvironment } as never);
    appCommandStore(kanbanStore).setState({
      currentProjectId: "project-1",
      currentNotesProjectId: "project-1",
      loadTasks,
      loadNotes,
    } as never);
    appCommandStore(featurePlanStore).setState({
      currentProjectId: "project-1",
      loadFeatures,
    } as never);

    requestResourceResync();
    await tick();

    expect(hydratePromptQueuesForEnvironment).toHaveBeenCalledWith(
      "env-1",
      expect.anything(),
      expect.any(Function),
    );
    expect(loadSessionsForEnvironment).toHaveBeenCalledWith("env-1");
    expect(hydrateMultiReviewWorkflowsForEnvironment).toHaveBeenCalledWith(
      "env-1",
      appCommandScope(),
    );
    expect(hydrateBuildPipelinesForProject).toHaveBeenCalledWith(
      "project-1",
      undefined,
      appCommandScope(),
    );
    expect(loadTasks).toHaveBeenCalledWith("project-1");
    expect(loadNotes).toHaveBeenCalledWith("project-1");
    expect(loadFeatures).toHaveBeenCalledWith("project-1");
  });

  test("removes persisted pipelines absent from authoritative lists", async () => {
    appCommandStore(environmentStore).setState({ environments: [environment("env-1")] });
    appCommandStore(projectStore).setState({ projects: [{ id: "project-1" } as never] });
    appCommandStore(buildPipelineStore).setState({
      pipelines: new Map([["pipeline-1", pipeline("pipeline-1", 4)]]),
      buildEnvironmentIds: new Set(["env-1"]),
    });

    requestResourceResync();
    await tick();

    expect(appCommandStore(buildPipelineStore).getState().pipelines.has("pipeline-1")).toBe(false);
  });

  test("keeps unsaved local records when an authoritative list does not contain them", async () => {
    appCommandStore(environmentStore).setState({ environments: [environment("env-1")] });
    appCommandStore(projectStore).setState({ projects: [{ id: "project-1" } as never] });
    appCommandStore(buildPipelineStore).setState({
      pipelines: new Map([["pipeline-1", pipeline("pipeline-1", 0)]]),
      buildEnvironmentIds: new Set(["env-1"]),
    });

    requestResourceResync();
    await tick();

    expect(appCommandStore(buildPipelineStore).getState().pipelines.has("pipeline-1")).toBe(true);
  });

  test("retries a failed config refresh on the next resync", async () => {
    detach?.();
    const getConfig = mock()
      .mockImplementationOnce(async () => {
        throw new Error("backend down");
      })
      .mockImplementationOnce(async () => ({ theme: "dark" }));
    const setConfig = mock(() => {});
    appCommandStore(configStore).setState({ setConfig } as never);
    detach = startTestStoreResourceSync({ getConfig: getConfig as never });

    requestResourceResync();
    await tick();
    expect(setConfig).not.toHaveBeenCalled();

    requestResourceResync();
    await tick();
    expect(getConfig).toHaveBeenCalledTimes(2);
    expect(setConfig).toHaveBeenCalledWith({ theme: "dark" });
  });

  test("retries failed project and environment collection reads", async () => {
    detach?.();
    const project = { id: "project-1", name: "project", order: 0 } as never;
    const authoritativeEnvironment = environment("env-1");
    const getProjects = mock()
      .mockImplementationOnce(async () => {
        throw new Error("projects offline");
      })
      .mockImplementation(async () => [project]);
    const getEnvironmentSnapshots = mock()
      .mockImplementationOnce(async () => {
        throw new Error("environments offline");
      })
      .mockImplementation(async () => [authoritativeEnvironment]);
    appCommandStore(projectStore).setState({ projects: [project] });
    const environmentState = appCommandStore(environmentStore);
    environmentState.setState({
      authoritativeProjectIds: new Set(),
      failedInitialProjectIds: new Set(),
    });
    detach = startTestStoreResourceSync({
      getProjects: getProjects as never,
      getEnvironmentSnapshots: getEnvironmentSnapshots as never,
    });

    requestResourceResync();
    await tick();
    expect(environmentState.getState().failedInitialProjectIds.has("project-1")).toBe(true);
    requestResourceResync();
    await tick();

    expect(environmentState.getState().failedInitialProjectIds.size).toBe(0);
    expect(getProjects).toHaveBeenCalledTimes(2);
    expect(getEnvironmentSnapshots).toHaveBeenCalledTimes(2);
    expect(appCommandStore(environmentStore).getState().environments).toEqual([
      authoritativeEnvironment,
    ]);
  });

  test("a config read in flight holds later triggers to one trailing read (network-bytes 1012)", async () => {
    detach?.();
    const resolvers: Array<(value: unknown) => void> = [];
    const getConfig = mock(
      () =>
        new Promise((resolve) => {
          resolvers.push(resolve);
        }),
    );
    const setConfig = mock(() => {});
    appCommandStore(configStore).setState({ setConfig } as never);
    detach = startTestStoreResourceSync({ getConfig: getConfig as never });

    requestResourceResync();
    await tick();
    expect(getConfig).toHaveBeenCalledTimes(1);
    // Changes while that read is out (each past the coalescing window): none
    // starts a parallel read.
    dispatchResourceChange({ resource: "config", id: "app", revision: 1 });
    await tick();
    dispatchResourceChange({ resource: "config", id: "app", revision: 2 });
    await tick();
    expect(getConfig).toHaveBeenCalledTimes(1);

    resolvers[0]?.({ theme: "light" });
    await tick(0);
    // The first answer may predate the changes, so exactly one trailing read follows.
    expect(getConfig).toHaveBeenCalledTimes(2);
    resolvers[1]?.({ theme: "dark" });
    await tick(0);

    expect(getConfig).toHaveBeenCalledTimes(2);
    expect(setConfig).toHaveBeenCalledTimes(2);
    expect(setConfig).toHaveBeenLastCalledWith({ theme: "dark" });
  });

  test("one config change issues one get_config (network-bytes 1012)", async () => {
    detach?.();
    const getConfig = mock(async () => ({ theme: "dark" }));
    const setConfig = mock(() => {});
    appCommandStore(configStore).setState({ setConfig } as never);
    detach = startTestStoreResourceSync({ getConfig: getConfig as never });

    dispatchResourceChange({ resource: "config", id: "app", revision: 1 });
    await tick();

    expect(getConfig).toHaveBeenCalledTimes(1);
    expect(setConfig).toHaveBeenCalledTimes(1);
  });

  test("a stalled config read does not hold triggers back forever", async () => {
    detach?.();
    const realNow = Date.now;
    let now = realNow();
    Date.now = () => now;
    try {
      let resolveStalled: ((value: unknown) => void) | undefined;
      const getConfig = mock()
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveStalled = resolve;
            }),
        )
        .mockImplementation(async () => ({ theme: "dark" }));
      const setConfig = mock(() => {});
      appCommandStore(configStore).setState({ setConfig } as never);
      detach = startTestStoreResourceSync({ getConfig: getConfig as never });

      requestResourceResync();
      await tick();
      now += 11_000;
      dispatchResourceChange({ resource: "config", id: "app", revision: 1 });
      await tick();

      expect(getConfig).toHaveBeenCalledTimes(2);
      expect(setConfig).toHaveBeenLastCalledWith({ theme: "dark" });
      // The stalled answer arrives late and is older: it is not installed.
      resolveStalled?.({ theme: "light" });
      await tick(0);
      expect(setConfig).not.toHaveBeenCalledWith({ theme: "light" });
    } finally {
      Date.now = realNow;
    }
  });

  test("the queued config refresh settles at the deadline while the original read is pending", async () => {
    detach?.();
    const realNow = Date.now;
    const now = realNow();
    Date.now = () => now;
    const deadline = installControlledTimeout(10_000);
    const replacement = createDefaultAppConfig();
    const original = Promise.withResolvers<typeof replacement>();
    const getConfig = mock(async () => replacement).mockReturnValueOnce(original.promise);
    const setConfig = mock(() => {});
    appCommandStore(configStore).setState({ setConfig } as never);

    let refresh: () => unknown;
    const config = STORE_RESOURCE_HANDLERS.find(({ name }) => name === "config")!;
    detach = startStoreResourceSync(
      { getConfig },
      {
        handlers: [
          {
            ...config,
            register(context) {
              config.register({
                ...context,
                onResourceChanged(resource, handler) {
                  refresh = () => handler({ resource, id: "app", revision: 1 });
                },
              });
            },
          },
        ],
      },
    );
    try {
      const active = refresh!();
      let settled = false;
      const queued = Promise.resolve(refresh!()).then(() => {
        settled = true;
      });
      expect(getConfig).toHaveBeenCalledTimes(1);
      expect(deadline.advance()).toBe(1);
      await settle();
      expect(settled).toBe(true);
      await queued;
      expect(setConfig).toHaveBeenCalledTimes(1);
      expect(setConfig).toHaveBeenLastCalledWith(replacement);

      original.resolve({ ...replacement, version: "older" });
      await active;
      expect(setConfig).toHaveBeenCalledTimes(1);
    } finally {
      detach?.();
      Date.now = realNow;
      deadline.restore();
    }
  });

  test("ignores a resync result after detaching", async () => {
    detach?.();
    let resolveConfig: ((value: unknown) => void) | undefined;
    const getConfig = mock(
      () =>
        new Promise((resolve) => {
          resolveConfig = resolve;
        }),
    );
    const setConfig = mock(() => {});
    appCommandStore(configStore).setState({ setConfig } as never);
    detach = startTestStoreResourceSync({ getConfig: getConfig as never });

    requestResourceResync();
    detach();
    detach = null;
    resolveConfig?.({ theme: "dark" });
    await tick(0);

    expect(setConfig).not.toHaveBeenCalled();
  });

  test("waits for dependency hydration before applying pane layouts", async () => {
    detach?.();
    appCommandStore(environmentStore).setState({ environments: [environment("env-1")] });
    appCommandStore(projectStore).setState({ projects: [{ id: "project-1" } as never] });
    const paneStore = appCommandStore(paneLayoutStore).getState();
    paneStore.initialize(null, "env-1");
    paneStore.addTab("default", { id: "base", type: "plain" }, "env-1");
    paneStore.beginHydration("env-1");
    paneStore.finishHydration(
      "env-1",
      appCommandStore(paneLayoutStore).getState().environments.get("env-1"),
    );
    let releaseReviews!: () => void;
    const reviewsBlocked = new Promise<void>((resolve) => {
      releaseReviews = resolve;
    });
    hydrateMultiReviewWorkflowsForEnvironment.mockImplementationOnce(async () => {
      await reviewsBlocked;
      return [];
    });
    const getPaneLayout = mock(async () => null);
    detach = startTestStoreResourceSync({ getPaneLayout: getPaneLayout as never });

    requestResourceResync();
    await tick(0);
    expect(getPaneLayout).not.toHaveBeenCalled();
    releaseReviews();
    await tick();
    expect(getPaneLayout).toHaveBeenCalledWith("env-1");
  });

  test("continues pane resync after another authoritative read fails", async () => {
    detach?.();
    appCommandStore(environmentStore).setState({ environments: [environment("env-1")] });
    appCommandStore(projectStore).setState({ projects: [{ id: "project-1" } as never] });
    const paneStore = appCommandStore(paneLayoutStore).getState();
    paneStore.initialize(null, "env-1");
    paneStore.beginHydration("env-1");
    paneStore.finishHydration("env-1");
    hydratePromptQueuesForEnvironment.mockImplementationOnce(async () => {
      throw new Error("queue offline");
    });
    const getPaneLayout = mock(async () => null);
    detach = startTestStoreResourceSync({ getPaneLayout: getPaneLayout as never });

    requestResourceResync();
    await tick();

    expect(getPaneLayout).toHaveBeenCalledWith("env-1");
  });

  test("reports a failed pane read without abandoning the other environments", async () => {
    detach?.();
    appCommandStore(environmentStore).setState({
      environments: [environment("env-1"), environment("env-2")],
    });
    appCommandStore(projectStore).setState({ projects: [{ id: "project-1" } as never] });
    const paneStore = appCommandStore(paneLayoutStore).getState();
    for (const environmentId of ["env-1", "env-2"]) {
      paneStore.initialize(null, environmentId);
      appCommandStore(paneLayoutStore).getState().beginHydration(environmentId);
      appCommandStore(paneLayoutStore).getState().finishHydration(environmentId);
    }
    const getPaneLayout = mock(async (environmentId: string) => {
      if (environmentId === "env-1") throw new Error("pane read offline");
      return null;
    });
    detach = startTestStoreResourceSync({ getPaneLayout: getPaneLayout as never });

    // A rejected read is settled, not awaited-and-thrown: one bad environment
    // must not strand the reconnect resync for every other one.
    requestResourceResync();
    await tick();

    expect(getPaneLayout.mock.calls.map(([id]) => id).sort()).toEqual(["env-1", "env-2"]);
  });

  test("retries a deferred pane read that fails after initial hydration", async () => {
    detach?.();
    appCommandStore(environmentStore).setState({ environments: [environment("env-1")] });
    appCommandStore(projectStore).setState({ projects: [{ id: "project-1" } as never] });
    const paneStore = appCommandStore(paneLayoutStore).getState();
    paneStore.initialize(null, "env-1");
    paneStore.beginHydration("env-1");
    const getPaneLayout = mock()
      .mockImplementationOnce(async () => {
        throw new Error("pane offline");
      })
      .mockImplementation(async () => null);
    detach = startTestStoreResourceSync({ getPaneLayout: getPaneLayout as never });

    requestResourceResync();
    await tick(0);
    expect(getPaneLayout).not.toHaveBeenCalled();
    appCommandStore(paneLayoutStore).getState().finishHydration("env-1");
    await tick();
    expect(getPaneLayout).toHaveBeenCalledTimes(1);

    requestResourceResync();
    await tick();
    expect(getPaneLayout).toHaveBeenCalledTimes(2);
  });

  test("does not acknowledge a pane manifest revision until deferred hydration succeeds", async () => {
    detach?.();
    appCommandStore(environmentStore).setState({ environments: [environment("env-1")] });
    const paneStore = appCommandStore(paneLayoutStore).getState();
    paneStore.initialize(null, "env-1");
    paneStore.beginHydration("env-1");
    const getPaneLayout = mock()
      .mockImplementationOnce(async () => {
        throw new Error("pane offline");
      })
      .mockImplementation(async () => null);
    detach = startTestStoreResourceSync({ getPaneLayout: getPaneLayout as never });
    const manifestArguments: Array<{ generation?: string; revisions?: unknown }> = [];
    const loadScopedManifest = mock(
      async (generation: string | undefined, _cursor: number, revisions: unknown) => {
        manifestArguments.push({ generation, revisions });
        return scopedManifest({
          resetResources: ["pane-layout"],
          revisions: { "pane-layout": "b".repeat(32) },
        });
      },
    );
    const originalSetInterval = globalThis.setInterval;
    const originalClearInterval = globalThis.clearInterval;
    let intervalCallback: (() => void) | undefined;
    globalThis.setInterval = ((callback: TimerHandler) => {
      intervalCallback = callback as () => void;
      return 42 as unknown as ReturnType<typeof setInterval>;
    }) as unknown as typeof setInterval;
    globalThis.clearInterval = mock(() => undefined) as unknown as typeof clearInterval;
    let stopResourceSync: (() => void) | null = null;
    try {
      stopResourceSync = startResourceSync({ loadScopedManifest });
      await tick(10);
      expect(getPaneLayout).not.toHaveBeenCalled();
      appCommandStore(paneLayoutStore).getState().finishHydration("env-1");
      await tick();
      expect(getPaneLayout).toHaveBeenCalledTimes(1);

      intervalCallback?.();
      await tick();

      expect(getPaneLayout).toHaveBeenCalledTimes(2);
      expect(manifestArguments).toHaveLength(2);
      expect(manifestArguments[1]).toEqual({ generation: undefined, revisions: {} });
    } finally {
      stopResourceSync?.();
      globalThis.setInterval = originalSetInterval;
      globalThis.clearInterval = originalClearInterval;
    }
  });

  test("coalesces a resync requested while one is running into one follow-up", async () => {
    detach?.();
    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const getConfig = mock()
      .mockImplementationOnce(async () => {
        await firstBlocked;
        return { theme: "first" };
      })
      .mockImplementationOnce(async () => ({ theme: "second" }));
    detach = startTestStoreResourceSync({ getConfig: getConfig as never });

    requestResourceResync();
    requestResourceResync();
    await tick(0);
    expect(getConfig).toHaveBeenCalledTimes(1);
    releaseFirst();
    await tick();
    expect(getConfig).toHaveBeenCalledTimes(2);
  });

  test("unions selective resource sets queued behind an active resync", async () => {
    detach?.();
    let releaseConfig!: () => void;
    const blocked = new Promise<void>((resolve) => {
      releaseConfig = resolve;
    });
    const getConfig = mock(async () => {
      await blocked;
      return { theme: "dark" };
    });
    const loadTasks = mock(async () => {});
    appCommandStore(kanbanStore).setState({ currentProjectId: "project-1", loadTasks } as never);
    detach = startTestStoreResourceSync({ getConfig: getConfig as never });
    const stableGeneration = "a".repeat(32);

    startResourceSync({
      loadScopedManifest: async () =>
        scopedManifest({
          generation: stableGeneration,
          reset: false,
          resetResources: ["config"],
          revisions: { config: "b".repeat(32) },
        }),
    });
    await tick(0);
    startResourceSync({
      loadScopedManifest: async () =>
        scopedManifest({
          generation: stableGeneration,
          reset: false,
          resetResources: ["kanban"],
          revisions: { kanban: "c".repeat(32) },
        }),
    });
    await tick(10);
    expect(getConfig).toHaveBeenCalledTimes(1);
    expect(loadTasks).not.toHaveBeenCalled();

    releaseConfig();
    await tick();
    expect(loadTasks).toHaveBeenCalledWith("project-1");
  });

  test("keeps a queued full resync authoritative over later selective requests", async () => {
    detach?.();
    let releaseConfig!: () => void;
    const blocked = new Promise<void>((resolve) => {
      releaseConfig = resolve;
    });
    const getConfig = mock()
      .mockImplementationOnce(async () => {
        await blocked;
        return { theme: "first" };
      })
      .mockImplementation(async () => ({ theme: "full" }));
    const getProjects = mock(async () => []);
    detach = startTestStoreResourceSync({
      getConfig: getConfig as never,
      getProjects: getProjects as never,
    });
    const stableGeneration = "a".repeat(32);

    startResourceSync({
      loadScopedManifest: async () =>
        scopedManifest({
          generation: stableGeneration,
          reset: false,
          resetResources: ["config"],
          revisions: { config: "b".repeat(32) },
        }),
    });
    await tick(0);
    requestResourceResync();
    startResourceSync({
      loadScopedManifest: async () =>
        scopedManifest({
          generation: stableGeneration,
          reset: false,
          resetResources: ["feature-plan"],
          revisions: { "feature-plan": "c".repeat(32) },
        }),
    });
    await tick(10);
    releaseConfig();
    await tick();

    expect(getConfig).toHaveBeenCalledTimes(2);
    expect(getProjects).toHaveBeenCalledTimes(1);
  });

  test("hydrates only resources named by a selective manifest", async () => {
    detach?.();
    const getConfig = mock(async () => ({ theme: "dark" }));
    const getProjects = mock(async () => []);
    const getEnvironmentSnapshots = mock(async () => []);
    detach = startTestStoreResourceSync({
      getConfig: getConfig as never,
      getProjects: getProjects as never,
      getEnvironmentSnapshots: getEnvironmentSnapshots as never,
    });

    startResourceSync({
      loadScopedManifest: async () =>
        scopedManifest({
          reset: false,
          resetResources: ["config"],
          revisions: { config: "b".repeat(32) },
        }),
    });
    await tick();

    expect(getConfig).toHaveBeenCalledTimes(1);
    expect(getProjects).not.toHaveBeenCalled();
    expect(getEnvironmentSnapshots).not.toHaveBeenCalled();
  });

  test("converges a generation reset through manifest phases into final stores", async () => {
    detach?.();
    const order: string[] = [];
    const project = { id: "project-new", name: "new", order: 0 } as never;
    const authoritativeEnvironment = {
      ...environment("env-new"),
      projectId: "project-new",
    };
    detach = startTestStoreResourceSync({
      getProjects: mock(async () => {
        order.push("project");
        return [project];
      }) as never,
      getEnvironmentSnapshots: mock(async () => {
        order.push("environment");
        return [authoritativeEnvironment];
      }) as never,
    });

    startResourceSync({
      loadScopedManifest: async () =>
        scopedManifest({
          reset: true,
          resetResources: ["project", "environment"],
          revisions: {
            project: "b".repeat(32),
            environment: "c".repeat(32),
          },
        }),
    });
    await tick();

    expect(order).toEqual(["project", "environment"]);
    expect(appCommandStore(projectStore).getState().projects).toEqual([project]);
    expect(appCommandStore(environmentStore).getState().environments).toEqual([
      authoritativeEnvironment,
    ]);
  });
});

describe("detach", () => {
  test("stops routing once detached", async () => {
    appCommandStore(environmentStore).setState({ environments: [environment("env-1")] });
    detach?.();
    detach = null;

    dispatchResourceChange({ resource: "prompt-queue", id: "env-1", revision: 1 });
    await tick();

    expect(hydratePromptQueuesForEnvironment).not.toHaveBeenCalled();
  });
});
