import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { installVirtualTimeout, type VirtualTimeout } from "@/test/virtual-timeout";
import type { Environment } from "@/types";
import type { PaneLeaf, PersistedPaneLayout } from "@/types/paneLayout";
import * as backend from "@/lib/backend";
import { RESOURCE_COALESCE_MS, dispatchResourceChange, resetResourceSync } from "./resource-sync";
import { startStoreResourceSync } from "./store-resource-sync";
import {
  createPersistedPaneLayoutInput,
  startPaneLayoutPersistence,
} from "./pane-layout-persistence";
import { appCommandStore } from "@/test/app-command-store";
import { environmentStore } from "@/stores/environmentStore";
import { paneLayoutStore } from "@/stores/paneLayoutStore";
import { projectStore } from "@/stores/projectStore";

/**
 * Network-bytes 2013: a pane-layout change that names the revision this
 * client already holds (its own save's echo) is not re-read; every other
 * change still is, and merges.
 */

const realSetTimeout = globalThis.setTimeout;
const realSleep = (ms: number) => new Promise<void>((resolve) => realSetTimeout(resolve, ms));
let clock: VirtualTimeout | null = null;
async function settle(): Promise<void> {
  for (let turn = 0; turn < 5; turn++) {
    for (let microtask = 0; microtask < 20; microtask++) await Promise.resolve();
    await realSleep(0);
  }
}
const tick = (ms = 80) => clock!.elapse(ms, settle);

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

const environment = {
  id: "env-1",
  name: "env-1",
  projectId: "project-1",
  status: "running",
  environmentType: "local",
  branch: "main",
  createdAt: "2026-01-01T00:00:00.000Z",
} as Environment;

let stops: Array<() => void> = [];

/**
 * One fake backend record at revision 4 with two tabs. Selections apply like
 * `apply_pane_layout_selection`; reads answer the record when served.
 */
function startFake() {
  appCommandStore(environmentStore).setState({ environments: [environment] });
  const paneStore = appCommandStore(paneLayoutStore).getState();
  paneStore.initialize(null, "env-1");
  paneStore.beginHydration("env-1");
  const leaf: PaneLeaf = {
    kind: "leaf",
    id: "default",
    tabs: [
      { id: "first", type: "plain" },
      { id: "second", type: "plain" },
    ],
    activeTabId: "first",
  };
  const hydrated = { root: leaf, activePaneId: "default", containerId: null, backendRevision: 4 };
  let record: PersistedPaneLayout | null = {
    ...createPersistedPaneLayoutInput(hydrated),
    environmentId: "env-1",
    updatedAt: "2026-12-12T00:00:00.000Z",
    revision: 4,
  };
  const selectionGates: Array<ReturnType<typeof gate> | null> = [];
  const selection = spyOn(backend, "applyPaneLayoutSelection").mockImplementation(
    async (_environmentId, request) => {
      const call = selection.mock.calls.length - 1;
      if (!record || record.revision !== request.baseRevision) {
        return { applied: false, revision: record?.revision ?? 0 };
      }
      const root = structuredClone(record.root) as PaneLeaf;
      root.activeTabId = request.activeTabIds?.[root.id] ?? root.activeTabId;
      record = { ...record, root, revision: record.revision + 1 };
      const answer = { applied: true, revision: record.revision };
      await selectionGates[call]?.opened;
      return answer;
    },
  );
  const applyIntent = spyOn(backend, "applyPaneLayoutIntent");
  const getPaneLayout = mock(async (_environmentId: string) => structuredClone(record));
  const stopPersistence = startPaneLayoutPersistence({
    hydrateDependencies: async () => undefined,
  });
  const stopSync = startStoreResourceSync({
    getProjects: async () => appCommandStore(projectStore).getState().projects,
    getEnvironmentSnapshots: async () => [environment],
    getAgentMailSummary: async () => ({ revision: 0, mailboxes: [] }),
    getPaneLayout: getPaneLayout as never,
  });
  paneStore.finishHydration("env-1", hydrated);
  stops.push(stopSync, stopPersistence);
  return {
    selection,
    selectionGates,
    applyIntent,
    getPaneLayout,
    record: () => record,
    setRecord: (next: PersistedPaneLayout | null) => {
      record = next;
    },
  };
}

function activeTab(): string | null | undefined {
  return appCommandStore(paneLayoutStore).getState().getPane("default", "env-1")?.activeTabId;
}

function click(tabId: string): void {
  appCommandStore(paneLayoutStore).getState().setActiveTab("default", tabId, "env-1");
}

let feedRevision = 100;
function announce(recordRevision?: number): void {
  feedRevision += 1;
  dispatchResourceChange({
    resource: "pane-layout",
    id: "env-1",
    revision: feedRevision,
    ...(recordRevision === undefined ? {} : { recordRevision }),
  });
}

describe("pane-layout echoes", () => {
  beforeEach(() => {
    clock = installVirtualTimeout(RESOURCE_COALESCE_MS, { label: "resource-sync coalescing" });
    resetResourceSync();
    appCommandStore(projectStore).setState({ projects: [] });
    appCommandStore(paneLayoutStore).setState({
      environments: new Map(),
      hydration: new Map(),
      activeEnvironmentId: null,
    });
  });
  afterEach(() => {
    for (const stop of stops.reverse()) stop();
    stops = [];
    resetResourceSync();
    mock.restore();
    expect(clock?.restore()).toBe(0);
    clock = null;
    appCommandStore(environmentStore).setState({ environments: [] });
  });

  test("a tab click's own echo is not read back", async () => {
    const fake = startFake();
    click("second");
    await tick();
    expect(fake.selection).toHaveBeenCalledTimes(1);
    expect(fake.record()?.revision).toBe(5);

    announce(5);
    await tick();

    expect(fake.getPaneLayout).not.toHaveBeenCalled();
    expect(fake.applyIntent).not.toHaveBeenCalled();
    expect(activeTab()).toBe("second");
  });

  test("a concurrent change from another window is still read and merged", async () => {
    const fake = startFake();
    click("second");
    await tick();
    // Another window adds a tab at revision 6.
    const other = structuredClone(fake.record()!);
    (other.root as PaneLeaf).tabs.push({ id: "theirs", type: "plain" });
    fake.setRecord({ ...other, revision: 6 });

    announce(6);
    await tick();

    expect(fake.getPaneLayout).toHaveBeenCalledTimes(1);
    const tabs = appCommandStore(paneLayoutStore).getState().getPane("default", "env-1")?.tabs;
    expect(tabs?.map(({ id }) => id)).toEqual(["first", "second", "theirs"]);
    expect(activeTab()).toBe("second");
  });

  test("an echo that arrives while the click is in flight is compared once it settles", async () => {
    const fake = startFake();
    const answer = gate();
    fake.selectionGates.push(answer);
    click("second");
    await tick();
    expect(fake.record()?.revision).toBe(5);

    announce(5);
    await tick();
    answer.open();
    await tick();

    expect(fake.getPaneLayout).not.toHaveBeenCalled();
  });

  test("another window's change during the click is read once the click settles", async () => {
    const fake = startFake();
    const answer = gate();
    fake.selectionGates.push(answer);
    click("second");
    await tick();
    const other = structuredClone(fake.record()!);
    (other.root as PaneLeaf).tabs.push({ id: "theirs", type: "plain" });
    fake.setRecord({ ...other, revision: 6 });

    announce(5);
    announce(6);
    await tick();
    expect(fake.getPaneLayout).not.toHaveBeenCalled();
    answer.open();
    await tick();

    expect(fake.getPaneLayout).toHaveBeenCalledTimes(1);
    const tabs = appCommandStore(paneLayoutStore).getState().getPane("default", "env-1")?.tabs;
    expect(tabs?.map(({ id }) => id)).toContain("theirs");
  });

  test("after a change with no revision (a deletion), a held revision is read again", async () => {
    const fake = startFake();
    // The layout is deleted: its announcement names no revision and the read
    // finds nothing.
    fake.setRecord(null);
    announce();
    await tick();
    expect(fake.getPaneLayout).toHaveBeenCalledTimes(1);

    // A recreated row restarts its revisions and happens to reach 4 again.
    const recreated: PersistedPaneLayout = {
      ...createPersistedPaneLayoutInput({
        root: {
          kind: "leaf",
          id: "default",
          tabs: [{ id: "new", type: "plain" }],
          activeTabId: "new",
        },
        activePaneId: "default",
        containerId: null,
      }),
      environmentId: "env-1",
      updatedAt: "2026-12-12T00:00:00.000Z",
      revision: 4,
    };
    fake.setRecord(recreated);
    announce(4);
    await tick();

    // Read, not skipped as the held revision. (Whether the read is installed
    // is the adopt guard's call, which this change leaves as it was.)
    expect(fake.getPaneLayout).toHaveBeenCalledTimes(2);
  });
});
