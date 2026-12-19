/**
 * The reads an environment's first open waits on (ui-performance plan item
 * 2004, NV-3): the workflow list boot hydration already read is not read
 * again, and a layout read ahead on pointer intent answers hydration.
 */
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import type { ReactNode } from "react";
import { cleanup, waitFor } from "@testing-library/react";
import { unknownBackendCommandMessage } from "@orkestrator/protocol/unknown-command";
import { PANE_LAYOUT_VERSION } from "@orkestrator/protocol/pane-layout";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import * as realDndKitCore from "@dnd-kit/core";
import * as realBackend from "@/lib/backend";
import { TerminalProvider } from "@/contexts";
import { EnvironmentHydrationBatcher, hydrateBootMultiReviewWorkflows } from "@/lib/boot-hydration";
import { resetMultiReviewPersistenceForTests } from "@/lib/multi-review-persistence";
import { appCommandScope } from "@/lib/node-scope-slots";
import { closeVisit, selectVisit, visit } from "@/lib/open-timing";
import { setOpenEnvironmentSeedClockForTests } from "@/lib/open-environment-seed";
import { clearPrefetchedPaneLayouts, prefetchPaneLayout } from "@/lib/pane-layout-prefetch";
import { environmentStore } from "@/stores/environmentStore";
import { paneLayoutStore } from "@/stores/paneLayoutStore";
import type { Environment, PersistedWorkflowRecord } from "@/types";
import type { PersistedPaneLayout } from "@/types/paneLayout";
import { appCommandStore } from "@/test/app-command-store";

const realDndKitCoreSnapshot = { ...realDndKitCore };
const realBackendSnapshot = { ...realBackend };

const openEnvironmentMock = mock(realBackend.openEnvironment);
const getPaneLayoutMock = mock(async (_environmentId: string): Promise<unknown> => null);
const listMultiReviewWorkflowsMock = mock(
  async (_environmentId: string): Promise<PersistedWorkflowRecord<unknown>[]> => [],
);

mock.module("@/components/pane-layout", () => ({ PaneTree: () => null }));
mock.module("@/lib/backend", () => ({
  ...realBackendSnapshot,
  getSetupCommands: mock(async () => []),
  getEnvironmentSetupSession: mock(async () => null),
  getSessionsByEnvironment: mock(async () => []),
  getPaneLayout: getPaneLayoutMock,
  openEnvironment: openEnvironmentMock,
  savePaneLayout: mock(async () => undefined),
  listMultiReviewWorkflows: listMultiReviewWorkflowsMock,
  getBuildPipelineConditional: mock(async () => null),
}));
mock.module("./TerminalPortalHost", () => ({ TerminalPortalHost: () => null }));
mock.module("./InitializationLogs", () => ({ InitializationLogs: () => null }));
mock.module("@dnd-kit/core", () => ({
  ...realDndKitCoreSnapshot,
  DndContext: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

const { TerminalContainer } = await import("./TerminalContainer");

afterAll(() => {
  mock.module("@dnd-kit/core", () => realDndKitCoreSnapshot);
  mock.module("@/lib/backend", () => realBackendSnapshot);
});

const ENVIRONMENT_ID = "env-first-visit";

function environment(): Environment {
  return {
    id: ENVIRONMENT_ID,
    projectId: "project-1",
    name: "first visit",
    branch: "main",
    containerId: "container-1",
    status: "running",
    prUrl: null,
    prState: null,
    hasMergeConflicts: null,
    createdAt: "2026-12-08T00:00:00.000Z",
    networkAccessMode: "restricted",
    order: 0,
    environmentType: "containerized",
    setupPhase: "ready",
  } as Environment;
}

function savedLayout(): PersistedPaneLayout {
  return {
    environmentId: ENVIRONMENT_ID,
    version: PANE_LAYOUT_VERSION,
    containerId: "container-1",
    activePaneId: "default",
    root: {
      kind: "leaf",
      id: "default",
      tabs: [{ id: "saved-terminal", type: "plain" }],
      activeTabId: "saved-terminal",
    },
    updatedAt: "2026-12-08T00:00:00.000Z",
    revision: 4,
  };
}

beforeEach(() => {
  cleanup();
  resetMultiReviewPersistenceForTests();
  clearPrefetchedPaneLayouts(appCommandScope());
  openEnvironmentMock.mockReset();
  openEnvironmentMock.mockResolvedValue({
    layout: null,
    focusedTabId: null,
    focused: { kind: "none" },
  });
  getPaneLayoutMock.mockReset();
  getPaneLayoutMock.mockImplementation(async () => savedLayout());
  listMultiReviewWorkflowsMock.mockReset();
  listMultiReviewWorkflowsMock.mockImplementation(async () => []);
  appCommandStore(environmentStore).setState({ environments: [environment()] });
  appCommandStore(paneLayoutStore).setState({
    environments: new Map(),
    hydration: new Map(),
    activeEnvironmentId: null,
  });
});

function openEnvironment() {
  renderInAppCommandScope(
    <TerminalProvider>
      <TerminalContainer
        environmentId={ENVIRONMENT_ID}
        containerId="container-1"
        isContainerRunning
        isActive
      />
    </TerminalProvider>,
  );
}

async function expectRestoredTabs(): Promise<void> {
  await waitFor(() => {
    const state = appCommandStore(paneLayoutStore).getState();
    expect(state.hydration.get(ENVIRONMENT_ID)).toBe("done");
    expect(state.getAllTabs(ENVIRONMENT_ID).map((tab) => tab.id)).toEqual(["saved-terminal"]);
  });
}

describe("first open of an environment", () => {
  test("a first visit starts the seed beside hydration and restores the terminal when the node refuses it", async () => {
    let now = 1_000_000;
    setOpenEnvironmentSeedClockForTests(appCommandScope(), () => now);
    const saved = Promise.withResolvers<PersistedPaneLayout>();
    getPaneLayoutMock.mockReturnValueOnce(saved.promise);
    openEnvironmentMock.mockRejectedValueOnce(
      new Error(unknownBackendCommandMessage("open_environment")),
    );
    openEnvironment();
    await waitFor(() => expect(openEnvironmentMock).toHaveBeenCalledWith(ENVIRONMENT_ID));
    expect(getPaneLayoutMock).toHaveBeenCalledWith(ENVIRONMENT_ID);
    expect(appCommandStore(paneLayoutStore).getState().hydration.get(ENVIRONMENT_ID)).toBe(
      "pending",
    );
    saved.resolve(savedLayout());
    await expectRestoredTabs();
    now += 900_000;
  });

  test("issues no second Multi Review list read for an environment boot hydration covered", async () => {
    const listBatch = mock(async (environmentIds: string[]) => ({
      environments: environmentIds.map((environmentId) => ({
        environmentId,
        promptQueues: { status: "ok" as const, records: [] },
        multiReviewWorkflows: { status: "ok" as const, records: [] },
      })),
    }));
    const batcher = new EnvironmentHydrationBatcher({
      listBatch,
      listPromptQueues: async () => [],
      listMultiReviewWorkflows: listMultiReviewWorkflowsMock,
      schedule: (flush) => flush(),
    });
    await hydrateBootMultiReviewWorkflows(ENVIRONMENT_ID, batcher, appCommandScope());

    openEnvironment();
    await expectRestoredTabs();

    expect(listBatch).toHaveBeenCalledTimes(1);
    expect(listMultiReviewWorkflowsMock).not.toHaveBeenCalled();
  });

  test("still lists the workflows of an environment boot hydration did not cover", async () => {
    openEnvironment();
    await expectRestoredTabs();
    expect(listMultiReviewWorkflowsMock).toHaveBeenCalledTimes(1);
  });

  test("uses a layout prefetched on pointer intent without a second get_pane_layout", async () => {
    expect(prefetchPaneLayout(ENVIRONMENT_ID, appCommandScope())).toBe(true);
    expect(getPaneLayoutMock).toHaveBeenCalledTimes(1);
    // The prefetch alone shows nothing.
    expect(appCommandStore(paneLayoutStore).getState().environments.has(ENVIRONMENT_ID)).toBe(
      false,
    );

    openEnvironment();
    await expectRestoredTabs();
    expect(getPaneLayoutMock).toHaveBeenCalledTimes(1);
  });

  test("without a prefetch, hydration reads the layout itself", async () => {
    openEnvironment();
    await expectRestoredTabs();
    expect(getPaneLayoutMock).toHaveBeenCalledTimes(1);
  });
});

describe("open timing of the layout read", () => {
  const owner = {};
  afterEach(() => closeVisit(owner));

  test("a rejected layout read is recorded as failed, with no dependency stage", async () => {
    selectVisit(owner, { nodeId: appCommandScope().nodeId, environmentId: ENVIRONMENT_ID }, true);
    getPaneLayoutMock.mockImplementation(async () => {
      throw new Error("backend unavailable");
    });
    openEnvironment();
    const v = visit(appCommandScope().nodeId, ENVIRONMENT_ID)!;
    await waitFor(() => expect(v.report.mountedMs).toBeNumber());
    expect(v.report.layout).toBe("failed");
    expect(v.report.layoutMs).toBeNumber();
    expect(v.report.dependenciesMs).toBeUndefined();
  });

  test("an answered layout read records the read and its dependencies", async () => {
    selectVisit(owner, { nodeId: appCommandScope().nodeId, environmentId: ENVIRONMENT_ID }, true);
    openEnvironment();
    await expectRestoredTabs();
    const v = visit(appCommandScope().nodeId, ENVIRONMENT_ID)!;
    await waitFor(() => expect(v.report.mountedMs).toBeNumber());
    expect(v.report).toMatchObject({ layout: "read", route: "command" });
    expect(v.report.dependenciesMs).toBeNumber();
  });
});
