import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { ManualClock } from "@orkestrator/protocol/testing/manual-clock";
import * as backend from "@/lib/backend";
import { environmentStore } from "@/stores/environmentStore";
import { paneLayoutStore } from "@/stores/paneLayoutStore";
import type { Environment } from "@/types";
import type { PaneLeaf } from "@/types/paneLayout";
import { heldPaneLayoutRevision, startPaneLayoutPersistence } from "./pane-layout-persistence";
import { appCommandStore } from "@/test/app-command-store";

/**
 * Network-bytes 2013: a tab click is a selection against a base revision, not
 * two whole layouts, and its answer is the revision alone.
 */

let clock = new ManualClock();
const waitForTimers = () => clock.advanceAsync(20);

function seedEnvironment(): void {
  appCommandStore(environmentStore).setState({
    environments: [
      {
        id: "env-1",
        name: "env-1",
        projectId: "project-1",
        status: "running",
        environmentType: "docker",
        containerId: "container-1",
        branch: "main",
        createdAt: "2026-01-01T00:00:00.000Z",
      } as unknown as Environment,
    ],
  });
}

/** Hydrates env-1 with two tabs in its one pane, held at revision 4. */
function hydrateTwoTabs(): void {
  const store = appCommandStore(paneLayoutStore).getState();
  store.initialize("container-1", "env-1");
  store.beginHydration("env-1");
  const leaf: PaneLeaf = {
    kind: "leaf",
    id: "default",
    tabs: [
      { id: "first", type: "plain" },
      { id: "second", type: "plain" },
    ],
    activeTabId: "first",
  };
  store.finishHydration("env-1", {
    root: leaf,
    activePaneId: "default",
    containerId: "container-1",
    backendRevision: 4,
  });
}

function intentSpy() {
  return spyOn(backend, "applyPaneLayoutIntent").mockImplementation(
    async (environmentId, _base, desired) => ({
      ...desired,
      environmentId,
      updatedAt: "2026-01-02T00:00:00.000Z",
      revision: 9,
    }),
  );
}

describe("pane layout selection writes", () => {
  beforeEach(() => {
    clock = new ManualClock();
    seedEnvironment();
    appCommandStore(paneLayoutStore).setState({
      environments: new Map(),
      hydration: new Map(),
      activeEnvironmentId: null,
    });
  });
  afterEach(() => {
    mock.restore();
  });

  test("a tab click issues one selection request, no layouts and no layout read", async () => {
    const selection = spyOn(backend, "applyPaneLayoutSelection").mockImplementation(
      async (_environmentId, request) => ({
        applied: true,
        revision: request.baseRevision + 1,
        updatedAt: "2026-01-02T00:00:00.000Z",
      }),
    );
    const applyIntent = intentSpy();
    const getLayout = spyOn(backend, "getPaneLayout");
    hydrateTwoTabs();
    const stop = startPaneLayoutPersistence({
      timers: clock,
      hydrateDependencies: async () => undefined,
    });
    try {
      appCommandStore(paneLayoutStore).getState().setActiveTab("default", "second", "env-1");
      await waitForTimers();

      expect(selection).toHaveBeenCalledTimes(1);
      const [environmentId, request] = selection.mock.calls[0]!;
      expect(environmentId).toBe("env-1");
      expect(request).toEqual({
        baseRevision: 4,
        containerId: "container-1",
        activeTabIds: { default: "second" },
      });
      // The whole write, request and answer, is far below a kilobyte.
      const wire = JSON.stringify({ environmentId, ...request }).length + 80;
      expect(wire).toBeLessThan(1024);
      expect(applyIntent).not.toHaveBeenCalled();
      expect(getLayout).not.toHaveBeenCalled();
      expect(heldPaneLayoutRevision("env-1")).toEqual({ idle: true, revision: 5 });

      // The next click is against the revision the first one produced.
      appCommandStore(paneLayoutStore).getState().setActiveTab("default", "first", "env-1");
      await waitForTimers();
      expect(selection).toHaveBeenCalledTimes(2);
      expect(selection.mock.calls[1]![1].baseRevision).toBe(5);
      expect(applyIntent).not.toHaveBeenCalled();
    } finally {
      stop();
    }
  });

  test("a refused base takes the three-way merge with both layouts", async () => {
    const selection = spyOn(backend, "applyPaneLayoutSelection").mockResolvedValue({
      applied: false,
      revision: 6,
    });
    const applyIntent = intentSpy();
    hydrateTwoTabs();
    const stop = startPaneLayoutPersistence({
      timers: clock,
      hydrateDependencies: async () => undefined,
    });
    try {
      appCommandStore(paneLayoutStore).getState().setActiveTab("default", "second", "env-1");
      await waitForTimers();

      expect(selection).toHaveBeenCalledTimes(1);
      expect(applyIntent).toHaveBeenCalledTimes(1);
      const [, base, desired, intent] = applyIntent.mock.calls[0]!;
      expect((base.root as PaneLeaf).activeTabId).toBe("first");
      expect((desired.root as PaneLeaf).activeTabId).toBe("second");
      expect(intent).toEqual({ activeTabIds: { default: "second" } });
      expect(heldPaneLayoutRevision("env-1")).toEqual({ idle: true, revision: 9 });
    } finally {
      stop();
    }
  });

  test("a node without the command is asked once, then every click takes the intent", async () => {
    const selection = spyOn(backend, "applyPaneLayoutSelection").mockResolvedValue("unsupported");
    const applyIntent = intentSpy();
    hydrateTwoTabs();
    const stop = startPaneLayoutPersistence({
      timers: clock,
      hydrateDependencies: async () => undefined,
    });
    try {
      const store = appCommandStore(paneLayoutStore).getState();
      store.setActiveTab("default", "second", "env-1");
      await waitForTimers();
      store.setActiveTab("default", "first", "env-1");
      await waitForTimers();

      expect(selection).toHaveBeenCalledTimes(1);
      expect(applyIntent).toHaveBeenCalledTimes(2);
    } finally {
      stop();
    }
  });

  test("a structural change still sends both layouts", async () => {
    const selection = spyOn(backend, "applyPaneLayoutSelection");
    const applyIntent = intentSpy();
    hydrateTwoTabs();
    const stop = startPaneLayoutPersistence({
      timers: clock,
      hydrateDependencies: async () => undefined,
    });
    try {
      appCommandStore(paneLayoutStore)
        .getState()
        .addTab("default", { id: "third", type: "plain" }, "env-1");
      await waitForTimers();

      expect(selection).not.toHaveBeenCalled();
      expect(applyIntent).toHaveBeenCalledTimes(1);
    } finally {
      stop();
    }
  });
});
