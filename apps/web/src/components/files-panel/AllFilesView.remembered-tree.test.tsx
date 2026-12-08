import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, screen } from "@testing-library/react";
import * as realBackend from "@/lib/backend";
import type { FileNode } from "@/lib/backend";
import { worktreeSnapshotStore } from "@/stores/worktreeSnapshotStore";
import { TerminalProvider } from "@/contexts";
import { environmentStore, filesPanelStore, projectStore, uiStore } from "@/stores";
import type { Environment } from "@/types";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { appCommandStore } from "@/test/app-command-store";
import { setFilesPanelTestState } from "@/test/files-panel-state";
import { resetChangeProjectionStore } from "./change-projection-test-fixture";

const realBackendSnapshot = { ...realBackend };

type TreeAnswer = realBackend.ConditionalSnapshot<FileNode[]>;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((next, fail) => {
    resolve = next;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function tree(...names: string[]): FileNode[] {
  return names.map((name) => ({ name, path: name, isDirectory: false }));
}

/** One pending tree read per worktree; the test answers each. */
const pendingTrees = new Map<string, ReturnType<typeof deferred<TreeAnswer>>>();
const treeReads: string[] = [];
const getLocalFileTreeSnapshotMock = mock(
  async (worktreePath: string, _knownDigest?: string): Promise<TreeAnswer> => {
    treeReads.push(worktreePath);
    const pending = deferred<TreeAnswer>();
    pendingTrees.set(worktreePath, pending);
    return pending.promise;
  },
);

mock.module("@/lib/backend", () => ({
  ...realBackendSnapshot,
  getLocalFileTreeSnapshot: getLocalFileTreeSnapshotMock,
  getLocalGitStatusSnapshot: async () => ({ unchanged: false, digest: "changes", value: [] }),
}));

const { useFilesPanel } = await import("@/hooks/useFilesPanel");
const { AllFilesView } = await import("./AllFilesView");
const { MAX_RETAINED_FILES_VIEWS } = await import("@/stores/filesPanelStore");
const { resetReadCoordinatorForTests } = await import("@/lib/read-coordinator");
const { installFakeReadCoordinator } = await import("@/lib/testing/read-coordinator");

function environment(id: string): Environment {
  return {
    id,
    projectId: "project-1",
    environmentType: "local",
    worktreePath: `/${id}`,
    status: "running",
  } as Environment;
}

function FilesPanelTree() {
  useFilesPanel();
  return <AllFilesView />;
}

async function answerTree(environmentId: string, names: string[], digest = names.join(",")) {
  const pending = pendingTrees.get(`/${environmentId}`);
  if (!pending) throw new Error(`no tree read for ${environmentId}`);
  pendingTrees.delete(`/${environmentId}`);
  await act(async () => {
    pending.resolve({ unchanged: false, digest, value: tree(...names) });
    await Promise.resolve();
  });
}

function select(environmentId: string) {
  act(() => appCommandStore(uiStore).setState({ selectedEnvironmentId: environmentId }));
}

beforeEach(() => {
  installFakeReadCoordinator();
  pendingTrees.clear();
  treeReads.length = 0;
  resetChangeProjectionStore();
  appCommandStore(worktreeSnapshotStore).setState({ entries: new Map(), generation: null });
  appCommandStore(projectStore).setState({ projects: [] });
  appCommandStore(environmentStore).setState({
    environments: ["env-a", "env-b", "env-c", "env-d", "env-e", "env-f", "env-g"].map(environment),
  });
  appCommandStore(uiStore).setState({ selectedEnvironmentId: "env-a", selectedProjectId: null });
  // A fresh node state: nothing shown, nothing kept.
  appCommandStore(filesPanelStore).setState({
    fileSubtreeKey: "",
    retainedViews: new Map(),
    fileTree: [],
    fileTreeDigest: null,
    hasFileTree: false,
    changes: [],
    changesDigest: null,
    hasChanges: false,
    isLoadingTree: false,
    isLoadingChanges: false,
  });
  setFilesPanelTestState({ isOpen: true, activeTab: "all-files" });
});

afterEach(() => {
  cleanup();
  resetReadCoordinatorForTests();
});

afterAll(() => {
  mock.module("@/lib/backend", () => realBackendSnapshot);
});

describe("the file tree after an environment switch (plan item 2003)", () => {
  test("a kept tree is drawn at once with a refresh indicator, then replaced by the read", async () => {
    renderInAppCommandScope(
      <TerminalProvider>
        <FilesPanelTree />
      </TerminalProvider>,
    );
    // Nothing is kept for env-a yet: the spinner.
    expect(screen.getByText("Loading files...")).toBeTruthy();
    await answerTree("env-a", ["a.txt"]);
    expect(screen.getByText("a.txt")).toBeTruthy();

    // env-b has nothing kept: its spinner, and never env-a's tree.
    select("env-b");
    expect(screen.queryByText("a.txt") === null).toBe(true);
    expect(screen.getByText("Loading files...")).toBeTruthy();
    await answerTree("env-b", ["b.txt"]);
    expect(screen.getByText("b.txt")).toBeTruthy();

    // Back to env-a: its tree at once, no spinner, a small indicator.
    select("env-a");
    expect(screen.getByText("a.txt")).toBeTruthy();
    expect(screen.queryByText("b.txt") === null).toBe(true);
    expect(screen.queryByText("Loading files...") === null).toBe(true);
    expect(screen.getByTestId("files-tree-refreshing")).toBeTruthy();
    // The revalidation still runs, and sends the digest it holds.
    expect(treeReads).toEqual(["/env-a", "/env-b", "/env-a"]);
    expect(getLocalFileTreeSnapshotMock.mock.calls.at(-1)?.[1]).toBe("a.txt");

    await answerTree("env-a", ["a.txt", "new.txt"]);
    expect(screen.getByText("new.txt")).toBeTruthy();
    expect(screen.queryByTestId("files-tree-refreshing") === null).toBe(true);
  });

  test("an empty held tree shows the same refresh indicator on return", async () => {
    renderInAppCommandScope(
      <TerminalProvider>
        <FilesPanelTree />
      </TerminalProvider>,
    );
    await answerTree("env-a", [], "empty");
    select("env-b");
    select("env-a");
    expect(screen.getByText("No files found")).toBeTruthy();
    expect(screen.getByTestId("files-tree-refreshing")).toBeTruthy();
    await answerTree("env-a", []);
    expect(screen.queryByTestId("files-tree-refreshing") === null).toBe(true);
  });

  test("a visible return joins a revision refresh and keeps its indicator until settlement", async () => {
    renderInAppCommandScope(
      <TerminalProvider>
        <FilesPanelTree />
      </TerminalProvider>,
    );
    await answerTree("env-a", ["a.txt"]);
    select("env-b");
    act(() => {
      const store = appCommandStore(worktreeSnapshotStore).getState();
      store.setGeneration("generation");
      store.applySnapshot([
        {
          environmentId: "env-a",
          comparisonRef: "main",
          fileListRevision: 1,
          treeRevision: 2,
          targetGeneration: 1,
          freshness: "current",
          watched: true,
        },
      ]);
    });
    select("env-a");
    expect(screen.getByText("a.txt")).toBeTruthy();
    expect(screen.getByTestId("files-tree-refreshing")).toBeTruthy();
    expect(treeReads).toEqual(["/env-a", "/env-b", "/env-a"]);
    const pending = pendingTrees.get("/env-a")!;
    await act(async () =>
      pending.resolve({
        unchanged: true,
        digest: "a.txt",
        view: {
          environmentId: "env-a",
          generation: "generation",
          revision: 2,
          targetGeneration: 1,
          freshness: "current",
          watched: true,
        },
      }),
    );
    expect(screen.queryByTestId("files-tree-refreshing") === null).toBe(true);
  });

  test("failed refreshes keep a successful tree, and cold failures never seed one", async () => {
    renderInAppCommandScope(
      <TerminalProvider>
        <FilesPanelTree />
      </TerminalProvider>,
    );
    await answerTree("env-a", ["a.txt"]);
    select("env-b");
    await act(async () => pendingTrees.get("/env-b")!.reject(new Error("cold read failed")));
    expect(screen.getByText("Could not load files")).toBeTruthy();
    expect(appCommandStore(filesPanelStore).getState().hasFileTree).toBe(false);
    select("env-a");
    await act(async () => pendingTrees.get("/env-a")!.reject(new Error("refresh failed")));
    expect(screen.getByText("a.txt")).toBeTruthy();
    expect(screen.queryByTestId("files-tree-refreshing") === null).toBe(true);
    select("env-b");
    expect(screen.getByText("Loading files...")).toBeTruthy();
    expect(getLocalFileTreeSnapshotMock.mock.calls.at(-1)?.[1]).toBeUndefined();
  });

  test("an unchanged answer keeps the kept tree", async () => {
    renderInAppCommandScope(
      <TerminalProvider>
        <FilesPanelTree />
      </TerminalProvider>,
    );
    await answerTree("env-a", ["a.txt"]);
    select("env-b");
    await answerTree("env-b", ["b.txt"]);
    select("env-a");
    const pending = pendingTrees.get("/env-a")!;
    await act(async () => {
      pending.resolve({ unchanged: true, digest: "a.txt" });
      await Promise.resolve();
    });
    expect(screen.getByText("a.txt")).toBeTruthy();
    expect(screen.queryByTestId("files-tree-refreshing") === null).toBe(true);
  });

  test("the limit drops the least recently shown environment's tree", async () => {
    renderInAppCommandScope(
      <TerminalProvider>
        <FilesPanelTree />
      </TerminalProvider>,
    );
    const shown = ["env-a", "env-b", "env-c", "env-d", "env-e", "env-f"];
    // One shown plus MAX_RETAINED_FILES_VIEWS kept: the first falls out.
    expect(shown.length).toBe(MAX_RETAINED_FILES_VIEWS + 2);
    for (const id of shown) {
      select(id);
      await answerTree(id, [`${id}.txt`]);
    }
    const kept = [...appCommandStore(filesPanelStore).getState().retainedViews.keys()];
    expect(kept).toHaveLength(MAX_RETAINED_FILES_VIEWS);
    expect(kept.some((key) => key.startsWith("env-a\0"))).toBe(false);

    // A kept one is drawn at once; the dropped one starts on the spinner.
    select("env-b");
    expect(screen.getByText("env-b.txt")).toBeTruthy();
    select("env-a");
    expect(screen.getByText("Loading files...")).toBeTruthy();
  });

  test("a closed panel keeps its trees and reads nothing", async () => {
    const view = renderInAppCommandScope(
      <TerminalProvider>
        <FilesPanelTree />
      </TerminalProvider>,
    );
    await answerTree("env-a", ["a.txt"]);
    view.unmount();
    setFilesPanelTestState({ isOpen: false });
    select("env-b");
    expect(treeReads).toEqual(["/env-a"]);

    // Reopened on env-a: its tree at once, and one read behind it.
    select("env-a");
    setFilesPanelTestState({ isOpen: true });
    renderInAppCommandScope(
      <TerminalProvider>
        <FilesPanelTree />
      </TerminalProvider>,
    );
    expect(screen.getByText("a.txt")).toBeTruthy();
    expect(screen.queryByText("Loading files...") === null).toBe(true);
    expect(treeReads).toEqual(["/env-a", "/env-a"]);
  });
});
