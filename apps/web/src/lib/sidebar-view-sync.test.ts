import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { UnknownCommandError } from "@orkestrator/protocol/contract/errors";
import {
  SIDEBAR_VIEW_DEFAULTS,
  type SidebarViewSettings,
} from "@orkestrator/protocol/sidebar-view-settings";
import { revealMachineProject } from "@/components/federation/useRevealMachineProject";
import type { MachineView } from "@/lib/federation/aggregate";
import { shownSidebarView } from "@/lib/federation/shown-sidebar-view";
import { invoke as nativeInvoke } from "@/lib/native/backend";
import { dispatchResourceChange, requestResourceResync } from "@/lib/resource-sync";
import { useMachineViewStore } from "@/stores/machineViewStore";
import { useUIChromeStore } from "@/stores/uiChromeStore";
import {
  SIDEBAR_VIEW_IMPORTED_KEY,
  SIDEBAR_VIEW_PENDING_KEY,
  SIDEBAR_VIEW_RETRY_DELAYS_MS,
  startSidebarViewSync,
} from "./sidebar-view-sync";

const invokeMock = nativeInvoke as unknown as ReturnType<typeof mock>;
let stop: (() => void) | null = null;

async function settle() {
  for (let index = 0; index < 40; index += 1) await Promise.resolve();
}
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** What the sidebar renders from. */
function shown(): SidebarViewSettings {
  const { environmentSortMode, projectSortOrder, activitySortOrder } = useUIChromeStore.getState();
  const { environmentOrdering, grouping } = useMachineViewStore.getState();
  return {
    environmentSortMode,
    projectSortOrder,
    activitySortOrder,
    environmentOrdering,
    grouping,
  };
}

function show(settings: Partial<SidebarViewSettings>) {
  const { environmentOrdering, grouping, ...chrome } = { ...SIDEBAR_VIEW_DEFAULTS, ...settings };
  useUIChromeStore.setState(chrome);
  useMachineViewStore.setState({ environmentOrdering, grouping, revealedProject: null });
}

/** Another browser, or this one after a reload: only `storage` is kept. */
async function restartWith(storage: Record<string, string>, settings = {}) {
  stop?.();
  localStorage.clear();
  show(settings);
  for (const [key, value] of Object.entries(storage)) localStorage.setItem(key, value);
  start();
  await settle();
}

/** Every write is refused, as when the browser's storage is full. */
async function withFullStorage(run: () => Promise<void>) {
  // The global is replaced, not spied on: see CoordinatorActionsPanel.test.tsx.
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage")!;
  const real = localStorage;
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => real.getItem(key),
      removeItem: (key: string) => real.removeItem(key),
      setItem: () => {
        throw new DOMException("full", "QuotaExceededError");
      },
    },
  });
  try {
    await run();
  } finally {
    Object.defineProperty(globalThis, "localStorage", descriptor);
  }
}

/** A command node, shared by every client the test starts. */
function fakeNode(settings: Partial<SidebarViewSettings> = {}) {
  const node = { revision: Object.keys(settings).length ? 1 : 0, settings };
  const updates: Array<Record<string, unknown>> = [];
  const control: { fail: unknown; hold: Promise<void> | null } = { fail: null, hold: null };
  invokeMock.mockImplementation(async (command: string, args: Record<string, unknown>) => {
    if (!command.endsWith("_sidebar_view_settings")) return undefined;
    if (control.hold) await control.hold;
    if (control.fail) throw control.fail;
    if (command === "update_sidebar_view_settings") {
      updates.push(args);
      const patch = args.settings as Partial<SidebarViewSettings>;
      node.settings = args.onlyUnset
        ? { ...patch, ...node.settings }
        : { ...node.settings, ...patch };
      node.revision += 1;
    }
    return { revision: node.revision, settings: { ...node.settings } };
  });
  return { node, updates, control };
}

function start() {
  stop?.();
  stop = startSidebarViewSync();
}

beforeEach(() => {
  invokeMock.mockReset();
  localStorage.clear();
  show({});
});

afterEach(() => {
  stop?.();
  stop = null;
  show({});
  localStorage.clear();
  invokeMock.mockReset();
  invokeMock.mockImplementation(() => Promise.resolve());
});

describe("the sort menu's choices on the command node", () => {
  test("a client with empty storage gets back every choice it made", async () => {
    const { node } = fakeNode();
    start();
    await settle();
    useUIChromeStore.getState().setEnvironmentSortMode("activity");
    useUIChromeStore.getState().setActivitySortOrder("oldest");
    useUIChromeStore.getState().setProjectSortOrder("manual");
    useMachineViewStore.getState().setEnvironmentOrdering("manual");
    useMachineViewStore.getState().setGrouping("compact");
    await settle();
    const chosen: SidebarViewSettings = {
      environmentSortMode: "activity",
      activitySortOrder: "oldest",
      projectSortOrder: "manual",
      environmentOrdering: "manual",
      grouping: "compact",
    };
    expect(node.settings).toEqual(chosen);

    // The phone reconnects with nothing of its own.
    stop?.();
    localStorage.clear();
    show({});
    start();
    await settle();
    expect(shown()).toEqual(chosen);
  });

  test("nothing chosen shows the defaults and writes nothing", async () => {
    const { updates } = fakeNode();
    // An earlier build stored Manual as its default.
    show({ projectSortOrder: "manual" });
    start();
    await settle();
    expect(shown()).toEqual(SIDEBAR_VIEW_DEFAULTS);
    expect(updates).toEqual([]);
  });

  test("this browser's earlier choices are offered once and never replace stored ones", async () => {
    const { node, updates } = fakeNode({ environmentSortMode: "project" });
    show({
      environmentSortMode: "activity",
      environmentOrdering: "manual",
      projectSortOrder: "manual",
    });
    start();
    await settle();
    expect(updates).toEqual([
      {
        settings: { environmentSortMode: "activity", environmentOrdering: "manual" },
        onlyUnset: true,
      },
    ]);
    expect(shown()).toEqual({ ...SIDEBAR_VIEW_DEFAULTS, environmentOrdering: "manual" });
    expect(localStorage.getItem(SIDEBAR_VIEW_IMPORTED_KEY)).toBe("1");

    // Later starts only read, whatever this browser still shows.
    node.settings = {};
    start();
    await settle();
    expect(updates).toHaveLength(1);
    expect(shown()).toEqual(SIDEBAR_VIEW_DEFAULTS);
  });

  test("one menu choice that sets both stores is one save", async () => {
    const { updates } = fakeNode();
    start();
    await settle();
    useMachineViewStore.getState().setGrouping("compact");
    useUIChromeStore.getState().setEnvironmentSortMode("activity");
    // Not a menu choice: other chrome is this client's own.
    useUIChromeStore.getState().setSidebarWidth(300);
    await settle();
    expect(updates).toEqual([
      { settings: { environmentSortMode: "activity", grouping: "compact" } },
    ]);
  });

  test("another client's change arrives by hint and is not written back", async () => {
    const { node, updates } = fakeNode();
    start();
    await settle();
    node.settings = { projectSortOrder: "manual" };
    dispatchResourceChange({
      resource: "sidebar-view-settings",
      id: "sidebar-view-settings",
      revision: 4,
    });
    await wait(70);
    await settle();
    expect(shown().projectSortOrder).toBe("manual");
    expect(updates).toEqual([]);
  });

  test("a reconnect that lost events reads the choices again", async () => {
    const { node } = fakeNode();
    start();
    await settle();
    node.settings = { grouping: "compact" };
    requestResourceResync();
    await settle();
    expect(shown().grouping).toBe("compact");
  });

  test("a choice made while the first read runs is kept and saved", async () => {
    const { node, control } = fakeNode({ projectSortOrder: "recent", grouping: "compact" });
    let release = () => {};
    control.hold = new Promise((resolve) => (release = resolve));
    start();
    useUIChromeStore.getState().setProjectSortOrder("manual");
    await settle();
    control.hold = null;
    release();
    await settle();
    expect(shown()).toMatchObject({ projectSortOrder: "manual", grouping: "compact" });
    expect(node.settings.projectSortOrder).toBe("manual");
  });

  test("a save that fails is kept and retried", async () => {
    const { node, control } = fakeNode();
    start();
    await settle();
    control.fail = new Error("offline");
    useUIChromeStore.getState().setProjectSortOrder("manual");
    await settle();
    expect(shown().projectSortOrder).toBe("manual");
    expect(node.settings).toEqual({});
    control.fail = null;
    await wait(SIDEBAR_VIEW_RETRY_DELAYS_MS[0]! + 50);
    await settle();
    expect(node.settings).toEqual({ projectSortOrder: "manual" });
    expect(shown().projectSortOrder).toBe("manual");
  });

  test("a choice that was not saved survives a reload", async () => {
    const { node, updates, control } = fakeNode({ projectSortOrder: "recent" });
    start();
    await settle();
    control.fail = new Error("offline");
    useUIChromeStore.getState().setProjectSortOrder("manual");
    await settle();
    const kept = { ...localStorage } as Record<string, string>;
    expect(kept[SIDEBAR_VIEW_PENDING_KEY]).toBe('{"projectSortOrder":"manual"}');

    control.fail = null;
    await restartWith(kept, { projectSortOrder: "manual" });
    expect(node.settings.projectSortOrder).toBe("manual");
    expect(shown().projectSortOrder).toBe("manual");
    expect(localStorage.getItem(SIDEBAR_VIEW_PENDING_KEY)).toBeNull();

    // Saved once: a later start does not undo another client's newer choice.
    node.settings = { projectSortOrder: "recent" };
    start();
    await settle();
    expect(shown().projectSortOrder).toBe("recent");
    expect(updates).toHaveLength(1);
  });

  test("a save that lands after the sync stopped is not repeated", async () => {
    const { node, control } = fakeNode();
    start();
    await settle();
    let release = () => {};
    control.hold = new Promise((resolve) => (release = resolve));
    useUIChromeStore.getState().setProjectSortOrder("manual");
    await settle();
    stop?.();
    expect(localStorage.getItem(SIDEBAR_VIEW_PENDING_KEY)).not.toBeNull();
    control.hold = null;
    release();
    await settle();
    expect(node.settings.projectSortOrder).toBe("manual");
    expect(localStorage.getItem(SIDEBAR_VIEW_PENDING_KEY)).toBeNull();
  });

  test("a chosen default is saved, so another browser's import cannot replace it", async () => {
    const { node } = fakeNode({ grouping: "compact" });
    start();
    await settle();
    // Full list, whose project sort is what the sidebar already had.
    useMachineViewStore.getState().setGrouping("repository");
    useUIChromeStore.getState().setEnvironmentSortMode("project");
    await settle();
    expect(node.settings).toEqual({ grouping: "repository", environmentSortMode: "project" });

    await restartWith({}, { environmentSortMode: "activity" });
    expect(node.settings.environmentSortMode).toBe("project");
    expect(shown()).toEqual(SIDEBAR_VIEW_DEFAULTS);
  });

  test("a choice made while the import runs is saved over it", async () => {
    const { node, updates, control } = fakeNode();
    show({ environmentSortMode: "activity", grouping: "compact" });
    let release = () => {};
    control.hold = new Promise((resolve) => (release = resolve));
    start();
    useMachineViewStore.getState().setGrouping("repository");
    await settle();
    control.hold = null;
    release();
    await settle();
    expect(updates).toEqual([
      { settings: { environmentSortMode: "activity", grouping: "compact" }, onlyUnset: true },
      { settings: { grouping: "repository" } },
    ]);
    expect(node.settings).toEqual({ environmentSortMode: "activity", grouping: "repository" });
    expect(shown()).toMatchObject({ environmentSortMode: "activity", grouping: "repository" });
  });

  test("an import that fails is retried as an import", async () => {
    const { node, updates, control } = fakeNode({ environmentSortMode: "project" });
    show({ environmentSortMode: "activity", environmentOrdering: "manual" });
    control.fail = new Error("offline");
    start();
    await settle();
    expect(localStorage.getItem(SIDEBAR_VIEW_IMPORTED_KEY)).toBeNull();
    control.fail = null;
    await wait(SIDEBAR_VIEW_RETRY_DELAYS_MS[0]! + 50);
    await settle();
    expect(updates).toEqual([
      {
        settings: { environmentSortMode: "activity", environmentOrdering: "manual" },
        onlyUnset: true,
      },
    ]);
    expect(node.settings).toEqual({
      environmentSortMode: "project",
      environmentOrdering: "manual",
    });
    expect(localStorage.getItem(SIDEBAR_VIEW_IMPORTED_KEY)).toBe("1");
  });

  test("full browser storage stops neither the node's choices nor new ones", async () => {
    const { node, updates } = fakeNode({
      projectSortOrder: "manual",
      grouping: "compact",
      environmentOrdering: "manual",
    });
    const { sidebarWidth } = useUIChromeStore.getState();
    await withFullStorage(async () => {
      start();
      await settle();
      expect(shown()).toEqual({ ...SIDEBAR_VIEW_DEFAULTS, ...node.settings });
      useUIChromeStore.getState().setSidebarWidth(sidebarWidth + 10);
      await settle();
      expect(updates).toEqual([]);
      useMachineViewStore.getState().setGrouping("repository");
      await settle();
      expect(updates).toEqual([{ settings: { grouping: "repository" } }]);
    });
    useUIChromeStore.getState().setSidebarWidth(sidebarWidth);
  });

  test("revealing a machine's project shows the full list and saves nothing", async () => {
    const chosen = { environmentSortMode: "activity", grouping: "compact" } as const;
    const { node, updates } = fakeNode({ ...chosen });
    start();
    await settle();
    const machine = {
      connectionId: "bk_mbp3",
      projects: [{ key: "bk_mbp3/tg", ref: { projectId: "tg" } }],
    } as unknown as MachineView;
    revealMachineProject([machine], machine, "tg");
    await settle();
    expect(shownSidebarView()).toEqual({ grouping: "repository", sortMode: "project" });
    expect(updates).toEqual([]);
    expect(node.settings).toEqual(chosen);

    // A choice made meanwhile is the user's, for the part it names.
    useUIChromeStore.getState().setEnvironmentSortMode("activity");
    expect(shownSidebarView()).toEqual({ grouping: "repository", sortMode: "activity" });

    // Selecting something else brings the chosen view back.
    useMachineViewStore.getState().revealProject(null);
    expect(shownSidebarView()).toEqual({ grouping: "compact", sortMode: "activity" });
  });

  test("a node without the commands leaves this browser's choices alone", async () => {
    const { control } = fakeNode();
    control.fail = new UnknownCommandError({
      message: "Unknown backend command: get_sidebar_view_settings",
      command: "get_sidebar_view_settings",
    });
    show({ environmentSortMode: "activity" });
    start();
    await settle();
    useUIChromeStore.getState().setProjectSortOrder("manual");
    await settle();
    expect(shown()).toMatchObject({ environmentSortMode: "activity", projectSortOrder: "manual" });
    expect(localStorage.getItem(SIDEBAR_VIEW_IMPORTED_KEY)).toBeNull();
    // Once updated, the node may hold another client's newer choice.
    expect(localStorage.getItem(SIDEBAR_VIEW_PENDING_KEY)).toBeNull();
    const calls = invokeMock.mock.calls.length;
    await wait(SIDEBAR_VIEW_RETRY_DELAYS_MS[0]! + 50);
    expect(invokeMock.mock.calls.length).toBe(calls);
  });

  test("stopping ends the retries and the saving", async () => {
    const { control } = fakeNode();
    control.fail = new Error("offline");
    start();
    await settle();
    stop?.();
    const calls = invokeMock.mock.calls.length;
    useUIChromeStore.getState().setProjectSortOrder("manual");
    await wait(SIDEBAR_VIEW_RETRY_DELAYS_MS[0]! + 50);
    expect(invokeMock.mock.calls.length).toBe(calls);
  });
});
