import { afterEach, beforeEach, expect, test } from "bun:test";
import type { BackendId } from "@orkestrator/protocol/federation";
import { gitHubPullRequestKey } from "@orkestrator/protocol/github-pull-requests";
import type { StoreApi } from "zustand/vanilla";
import { COMMAND_STORAGE_NODE, desktopConnectionStorageKey } from "@/lib/desktop-storage-key";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { WindowScope } from "@/lib/node-scope/window-scope";
import { FakeNodeClient } from "@/test/render-in-node-scope";
import { FILES_PANEL_DEFAULT_WIDTH_PX, useFilesPanelChromeStore } from "./filesPanelChromeStore";
import {
  filesPanelStore,
  isOptimisticallyRemoved,
  MAX_RETAINED_FILES_VIEWS,
  optimisticallyRemovedPaths,
  withoutRemovedNodes,
  mergePersistedFilesPanelState as merge,
  type FilesPanelState,
} from "./filesPanelStore";

const ref = (number: number) => ({ owner: "acme", repo: "repo", number });
const key = (number: number) => gitHubPullRequestKey(ref(number));
const LEAF_ID = "bk_leaf-node" as BackendId;

let windowScope: WindowScope;
let command: NodeScope;
let store: StoreApi<FilesPanelState>;
const tabs = (id = "one") => store.getState().pullRequestTabs[id] ?? [];
const openLeaf = () =>
  windowScope.open({ role: "leaf", client: new FakeNodeClient({ nodeId: LEAF_ID }) });

beforeEach(() => {
  localStorage.clear();
  windowScope = new WindowScope();
  command = windowScope.open({ role: "command", client: new FakeNodeClient() });
  store = command.store(filesPanelStore);
  useFilesPanelChromeStore.setState({ isOpen: false, panelWidth: FILES_PANEL_DEFAULT_WIDTH_PX });
});
afterEach(() => {
  windowScope.dispose();
  localStorage.clear();
});

test("opening and reopening deduplicates refs and reapplies the requested view", () => {
  store.getState().openPullRequest("one", ref(1), "code");
  store.getState().openPullRequest("one", { ...ref(1), owner: "ACME" }, "timeline");
  expect(tabs()).toHaveLength(1);
  expect(tabs()[0]).toMatchObject({ key: key(1), view: "timeline", openRequest: 1 });
  store.getState().openPullRequest("two", ref(2));
  expect(tabs()).toHaveLength(1);
  expect(tabs("two")[0]?.ref.number).toBe(2);
});

test("closing selects the next neighbour, then the previous, then the list", () => {
  for (const number of [1, 2, 3]) store.getState().openPullRequest("one", ref(number));
  store.getState().setActiveTab(`pull-request:${key(2)}`);
  store.getState().closePullRequest("one", key(2));
  expect(store.getState().activeTab).toBe(`pull-request:${key(3)}`);
  store.getState().closePullRequest("one", key(3));
  expect(store.getState().activeTab).toBe(`pull-request:${key(1)}`);
  store.getState().closePullRequest("one", key(1));
  expect(store.getState().activeTab).toBe("pull-requests");
});

test("closing inactive or missing tabs preserves selection; summaries update their tab", () => {
  store.getState().openPullRequest("one", ref(1));
  store.getState().openPullRequest("one", ref(2));
  const summary = { title: "Merged feature", state: "merged" as const, isDraft: false };
  store.getState().updatePullRequestTab("one", key(2), summary);
  expect(tabs()[1]).toMatchObject(summary);
  store.getState().closePullRequest("one", key(1));
  store.getState().closePullRequest("one", "missing");
  expect(store.getState().activeTab).toBe(`pull-request:${key(2)}`);
});

test("tab and target bounds evict oldest entries", () => {
  for (let i = 1; i <= 12; i++) store.getState().openPullRequest("one", ref(i));
  expect(tabs()).toHaveLength(8);
  expect(tabs()[0]?.ref.number).toBe(5);
  for (let i = 0; i < 50; i++) store.getState().openPullRequest(`target-${i}`, ref(1));
  expect(Object.keys(store.getState().pullRequestTabs)).toHaveLength(50);
  expect(tabs()).toHaveLength(0);
});

test("persisted tabs reject malformed refs, recompute keys and reset transient requests", () => {
  const values = [
    null,
    { ref: ref(0) },
    { ref: { ...ref(1), repo: "../bad" } },
    {
      key: "forged",
      ref: ref(1),
      view: "code",
      openRequest: 99,
      title: "x".repeat(400),
      state: "invalid",
      isDraft: "yes",
    },
  ];
  const restored = merge({ pullRequestTabs: { one: values, invalid: true } }, store.getState());
  const result = restored.pullRequestTabs.one!;
  expect(result).toHaveLength(1);
  expect(result[0]).toMatchObject({
    key: key(1),
    ref: ref(1),
    view: "summary",
    openRequest: 0,
    title: "x".repeat(300),
    state: undefined,
    isDraft: false,
  });
  expect(merge(null, store.getState()).pullRequestTabs).toEqual({});
});

test("persisted state enforces target and tab bounds and ignores invalid containers", () => {
  const values = Array.from({ length: 15 }, (_, i) => ({ ref: ref(i + 1) }));
  const entries = Object.fromEntries(Array.from({ length: 55 }, (_, i) => [`saved-${i}`, values]));
  const restored = merge({ pullRequestTabs: entries }, store.getState());
  expect(Object.keys(restored.pullRequestTabs)).toHaveLength(50);
  expect(restored.pullRequestTabs["saved-0"]).toBeUndefined();
  expect(restored.pullRequestTabs["saved-54"]).toHaveLength(8);
  for (const invalid of [null, [], true, "invalid"]) {
    expect(merge({ pullRequestTabs: invalid }, store.getState()).pullRequestTabs).toEqual({});
  }
});

const subtree = { children: [], truncated: false };

function resetFolders() {
  store.setState({
    fileSubtreeKey: "A",
    fileSubtrees: {},
    loadingFolders: [],
    folderLoadTokens: new Map(),
    failedFolders: [],
    expandedFolders: ["parent", "parent/child", "other"],
  });
  return store.getState();
}

test("collapse forgets descendant results, failures and pending requests without affecting siblings", () => {
  const state = resetFolders();
  const child = state.beginFolderLoad("A", "parent/child", false)!;
  store.setState({
    fileSubtrees: { parent: subtree, "parent/loaded": subtree, other: subtree },
    failedFolders: ["parent/failed", "other/failed"],
  });
  state.setFolderExpanded("parent", false);
  expect(store.getState().fileSubtrees).toEqual({ other: subtree });
  expect(store.getState().failedFolders).toEqual(["other/failed"]);
  expect(store.getState().loadingFolders).toEqual([]);
  state.setFolderExpanded("parent", true);
  const replacement = state.beginFolderLoad("A", "parent/child", false)!;
  expect(replacement).toBeTruthy();
  expect(state.finishFolderLoad("A", "parent/child", child, subtree)).toBe(false);
  expect(store.getState().folderLoadTokens.get("parent/child")).toBe(replacement);
});

for (const oldFirst of [true, false]) {
  test(`target A → B → A rejects obsolete completion (${oldFirst ? "old" : "new"} first)`, () => {
    const state = resetFolders();
    const old = state.beginFolderLoad("A", "parent", false)!;
    state.resetFileSubtrees("B");
    state.resetFileSubtrees("A");
    const current = state.beginFolderLoad("A", "parent", false)!;
    if (oldFirst) {
      expect(state.finishFolderLoad("A", "parent", old, null)).toBe(false);
      expect(store.getState().loadingFolders).toEqual(["parent"]);
    }
    expect(state.finishFolderLoad("A", "parent", current, subtree)).toBe(true);
    expect(state.finishFolderLoad("A", "parent", old, null)).toBe(false);
    expect(store.getState().fileSubtrees.parent).toEqual(subtree);
    expect(store.getState().failedFolders).toEqual([]);
  });
}

for (const path of ["constructor", "toString", "valueOf", "hasOwnProperty", "__proto__"]) {
  test(`loads and stores the valid folder name ${path}`, () => {
    const state = resetFolders();
    state.setFolderExpanded(path, true);
    const token = state.beginFolderLoad("A", path, false)!;
    expect(typeof token).toBe("symbol");
    state.finishFolderLoad("A", path, token, subtree);
    expect(Object.hasOwn(store.getState().fileSubtrees, path)).toBe(true);
    expect(store.getState().fileSubtrees[path]).toEqual(subtree);
    expect(state.beginFolderLoad("A", path, false)).toBeNull();
  });
}

test("load guards deduplicate, failures preserve contents, and retry allows a fresh read", () => {
  const state = resetFolders();
  expect(state.beginFolderLoad("B", "parent", true)).toBeNull();
  const first = state.beginFolderLoad("A", "parent", false)!;
  expect(state.beginFolderLoad("A", "parent", true)).toBeNull();
  state.finishFolderLoad("A", "parent", first, subtree);
  expect(state.beginFolderLoad("A", "parent", false)).toBeNull();
  const refresh = state.beginFolderLoad("A", "parent", true)!;
  state.finishFolderLoad("A", "parent", refresh, null);
  expect(store.getState().fileSubtrees.parent).toEqual(subtree);
  expect(state.beginFolderLoad("A", "parent", false)).toBeNull();
  state.retryFolderLoad("parent");
  const retry = state.beginFolderLoad("A", "parent", false)!;
  state.finishFolderLoad("A", "parent", retry, subtree);
  expect(store.getState().failedFolders).toEqual([]);
});

test("opening the panel on one node opens it for all; folders and tabs stay per node", () => {
  const leaf = openLeaf().store(filesPanelStore);
  leaf.getState().openPullRequest("env", ref(1));
  expect(useFilesPanelChromeStore.getState().isOpen).toBe(true);
  expect(leaf.getState().activeTab).toBe(`pull-request:${key(1)}`);
  // The command node's tab and pull request tabs are its own.
  expect(store.getState().activeTab).toBe("changes");
  expect(store.getState().pullRequestTabs).toEqual({});

  useFilesPanelChromeStore.getState().closePanel();
  store.getState().openPanelOnAllFiles();
  expect(useFilesPanelChromeStore.getState().isOpen).toBe(true);
  expect(store.getState().activeTab).toBe("all-files");
  expect(leaf.getState().activeTab).toBe(`pull-request:${key(1)}`);

  store.getState().setFolderExpanded("src", true);
  leaf.getState().setFolderExpanded("lib", true);
  expect(store.getState().expandedFolders).toEqual(["src"]);
  expect(leaf.getState().expandedFolders).toEqual(["lib"]);
});

test("persistence keys are per node, and a reopened scope reads its own node's state", () => {
  const leafScope = openLeaf();
  store.getState().setFolderExpanded("src", true);
  leafScope.store(filesPanelStore).getState().setFolderExpanded("lib", true);
  const commandKey = desktopConnectionStorageKey("files-panel-storage", command);
  const leafKey = desktopConnectionStorageKey("files-panel-storage", leafScope);
  expect(leafKey).not.toBe(commandKey);
  expect(JSON.parse(localStorage.getItem(commandKey)!).state.expandedFolders).toEqual(["src"]);
  expect(JSON.parse(localStorage.getItem(leafKey)!).state.expandedFolders).toEqual(["lib"]);
  // The window's width is not part of a node's stored panel state.
  expect(JSON.parse(localStorage.getItem(commandKey)!).state.panelWidth).toBeUndefined();

  windowScope.dispose();
  windowScope = new WindowScope();
  command = windowScope.open({ role: "command", client: new FakeNodeClient() });
  expect(command.store(filesPanelStore).getState().expandedFolders).toEqual(["src"]);
  expect(openLeaf().store(filesPanelStore).getState().expandedFolders).toEqual(["lib"]);
});

test("a stored value from before the split restores folders and leaves the width to the window", () => {
  localStorage.setItem(
    desktopConnectionStorageKey("files-panel-storage", COMMAND_STORAGE_NODE),
    JSON.stringify({
      state: { panelWidth: 400, expandedFolders: ["src", 7], collapsedFolders: ["tests"] },
      version: 0,
    }),
  );
  windowScope.dispose();
  windowScope = new WindowScope();
  const restored = windowScope
    .open({ role: "command", client: new FakeNodeClient() })
    .store(filesPanelStore)
    .getState();
  expect(restored.expandedFolders).toEqual(["src"]);
  expect("panelWidth" in restored).toBe(false);
  expect("collapsedFolders" in restored).toBe(false);
});

test("showing another key keeps the shown view and restores the other's (plan item 2003)", () => {
  const treeA = [{ name: "a.txt", path: "a.txt", isDirectory: false }];
  const changesA = [
    { path: "a.txt", filename: "a.txt", directory: "", status: "M", additions: 1, deletions: 0 },
  ];
  const state = store.getState();
  state.showFilesView("A");
  state.setFileTree(treeA, "tree-a");
  state.setChanges(changesA, "changes-a");
  state.setFolderExpanded("dir", true);
  const token = state.beginFolderLoad("A", "dir", false)!;
  expect(state.finishFolderLoad("A", "dir", token, { children: [], truncated: false }, "d")).toBe(
    true,
  );

  // B has nothing kept: nothing of A is shown for it.
  state.showFilesView("B");
  expect(store.getState()).toMatchObject({
    fileSubtreeKey: "B",
    fileTree: [],
    hasFileTree: false,
    changes: [],
    hasChanges: false,
    fileSubtrees: {},
    fileTreeDigest: null,
  });
  // A read for A that lands now is fenced off.
  expect(state.beginFolderLoad("A", "dir", true)).toBeNull();

  state.showFilesView("A");
  expect(store.getState()).toMatchObject({
    fileSubtreeKey: "A",
    fileTree: treeA,
    hasFileTree: true,
    changes: changesA,
    fileSubtrees: { dir: { children: [], truncated: false } },
    fileSubtreeDigests: { dir: "d" },
  });
  expect(store.getState().fileTreeDigest).toEqual({ value: "tree-a", of: treeA });
  // Showing the key already shown changes nothing.
  const before = store.getState();
  state.showFilesView("A");
  expect(store.getState()).toBe(before);
});

test("a digest is dropped by any write that does not carry one", () => {
  const state = store.getState();
  state.showFilesView("A");
  state.setFileTree([], "empty");
  expect(store.getState().fileTreeDigest?.value).toBe("empty");
  state.setFileTree([]);
  expect(store.getState().fileTreeDigest).toBeNull();
  expect(store.getState().hasFileTree).toBe(true);
});

test("forgetting a key drops its shown and kept views", () => {
  const state = store.getState();
  state.showFilesView("A");
  state.setFileTree([{ name: "a", path: "a", isDirectory: false }], "a");
  state.showFilesView("B");
  state.setFileTree([{ name: "b", path: "b", isDirectory: false }], "b");
  state.forgetFilesView("A");
  expect(store.getState().retainedViews.has("A")).toBe(false);
  expect(store.getState().fileTree).toHaveLength(1);
  state.forgetFilesView("B");
  expect(store.getState()).toMatchObject({ fileSubtreeKey: "B", fileTree: [], hasFileTree: false });
});

test("the kept views are bounded, least recently shown dropped first", () => {
  const state = store.getState();
  const keys = Array.from({ length: MAX_RETAINED_FILES_VIEWS + 2 }, (_, index) => `K${index}`);
  for (const id of keys) {
    state.showFilesView(id);
    state.setFileTree([], id);
  }
  // Showing K0 back would need it kept; K0 fell out, K1 is the oldest kept.
  expect([...store.getState().retainedViews.keys()]).toEqual(keys.slice(1, -1));
  state.showFilesView("K1");
  expect(store.getState().hasFileTree).toBe(true);
  state.showFilesView("K0");
  expect(store.getState().hasFileTree).toBe(false);
  expect(store.getState().retainedViews.size).toBe(MAX_RETAINED_FILES_VIEWS);
});

test("optimistic removals hide paths only from the target they were made on (FB-10c)", () => {
  store.getState().resetFileSubtrees("env-a");
  const revert = store
    .getState()
    .hideFilesOptimistically({ key: "env-a", paths: ["src/a.ts"], fromTree: false });
  store.getState().hideFilesOptimistically({ key: "env-a", paths: ["docs"], fromTree: true });
  store.getState().hideFilesOptimistically({ key: "env-b", paths: ["other.ts"], fromTree: true });

  expect(optimisticallyRemovedPaths(store.getState(), "changes")).toEqual(["src/a.ts", "docs"]);
  expect(optimisticallyRemovedPaths(store.getState(), "tree")).toEqual(["docs"]);
  const removed = optimisticallyRemovedPaths(store.getState(), "tree");
  expect(isOptimisticallyRemoved("docs/guide.md", removed)).toBe(true);
  expect(isOptimisticallyRemoved("docs-old/guide.md", removed)).toBe(false);
  expect(
    withoutRemovedNodes(
      [
        { name: "docs", path: "docs", isDirectory: true, children: [] },
        {
          name: "src",
          path: "src",
          isDirectory: true,
          children: [{ name: "a.ts", path: "src/a.ts", isDirectory: false }],
        },
      ],
      removed,
    ).map((node) => node.path),
  ).toEqual(["src"]);

  store.getState().releaseOptimisticRemoval(revert);
  expect(optimisticallyRemovedPaths(store.getState(), "changes")).toEqual(["docs"]);
});
