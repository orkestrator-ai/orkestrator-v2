import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import {
  cleanupNodeScopes,
  renderInAppCommandScope,
  renderInNodeScope,
} from "@/test/render-in-node-scope";
import * as realBackend from "@/lib/backend";
import { environmentStore, filesPanelStore, projectStore, uiStore } from "@/stores";
import { TerminalProvider } from "@/contexts/TerminalContext";
import { mockToastError } from "../../../../../tests/mocks/sonner";
import type { Environment, Project } from "@/types";
import { setFilesPanelTestState } from "@/test/files-panel-state";
import { appCommandStore } from "@/test/app-command-store";
import { FederationProvider } from "@/components/federation/FederationProvider";
import { portalStore } from "@/lib/portal/portal-store";
import { invoke } from "@/lib/native/backend";
import type { BackendId } from "@orkestrator/protocol/federation";

const originalBackend = { ...realBackend };
const deleteLocalFile = mock<(id: string, path: string) => Promise<string>>(
  async (_id, path) => path,
);
const folderTree = [{ name: "docs", path: "docs", isDirectory: true, children: [] }];
let remainingTree = folderTree;

let rejectHome: (error: Error) => void;
let resolveHome: (home: Environment) => void;
const ensureHome = mock(
  () =>
    new Promise<Environment>((resolve, reject) => {
      resolveHome = resolve;
      rejectHome = reject;
    }),
);
mock.module("@/lib/backend", () => ({
  ...originalBackend,
  ensureProjectHomeEnvironment: ensureHome,
  deleteLocalFile,
  getLocalFileTreeSnapshot: async () => ({
    unchanged: false,
    digest: JSON.stringify(remainingTree),
    value: remainingTree,
  }),
  getLocalGitStatusSnapshot: async () => ({ unchanged: false, digest: "[]", value: [] }),
}));
const { FilesPanel } = await import("./FilesPanel");
const { resetReadCoordinatorForTests } = await import("@/lib/read-coordinator");

beforeEach(() => {
  ensureHome.mockClear();
  deleteLocalFile.mockClear();
  deleteLocalFile.mockImplementation(async (_id, path) => path);
  remainingTree = folderTree;
  mockToastError.mockClear();
  appCommandStore(projectStore).setState({
    projects: [{ id: "project-1", localPath: "/checkout" } as Project],
  });
  appCommandStore(uiStore).setState({
    selectedEnvironmentId: null,
    selectedProjectId: "project-1",
  });
  appCommandStore(environmentStore).setState({ environments: [] });
  setFilesPanelTestState({
    isOpen: false,
    activeTab: "all-files",
    pendingFileOpens: [],
    fileTree: [],
  });
});
afterEach(() => {
  cleanup();
  resetReadCoordinatorForTests();
});
afterAll(() => {
  mock.module("@/lib/backend", () => originalBackend);
});

test("two board file opens wait for home creation and retain their order", async () => {
  renderInAppCommandScope(
    <TerminalProvider>
      <FilesPanel />
    </TerminalProvider>,
  );
  act(() =>
    appCommandStore(filesPanelStore).setState({
      fileTree: [
        { name: "first.txt", path: "first.txt", isDirectory: false },
        { name: "second.txt", path: "second.txt", isDirectory: false },
      ],
    }),
  );
  fireEvent.click(screen.getByText("first.txt"));
  fireEvent.click(screen.getByText("second.txt"));
  expect(ensureHome).toHaveBeenCalledTimes(1);
  expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBeNull();
  await act(async () =>
    resolveHome({
      id: "home-1",
      projectId: "project-1",
      projectHome: true,
      worktreePath: "/checkout",
      environmentType: "local",
      status: "running",
    } as Environment),
  );
  await waitFor(() =>
    expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBe("home-1"),
  );
  expect(appCommandStore(uiStore).getState().projectBoardTab).toBe("home");
  expect(
    appCommandStore(filesPanelStore)
      .getState()
      .pendingFileOpens.map((request) => request.filePath),
  ).toEqual(["first.txt", "second.txt"]);
  expect(
    appCommandStore(environmentStore)
      .getState()
      .environments.map((environment) => environment.id),
  ).toEqual(["home-1"]);
});

test("shows delayed announcements and a container's remote freshness without hiding the lists", async () => {
  const { worktreeSnapshotStore } = await import("@/stores/worktreeSnapshotStore");
  appCommandStore(uiStore).setState({
    selectedEnvironmentId: "env-1",
    selectedProjectId: "project-1",
  });
  setFilesPanelTestState({ isOpen: false, activeTab: "changes" });
  appCommandStore(worktreeSnapshotStore).setState({
    syncStatus: "current",
    entries: new Map([
      [
        "env-1",
        {
          environmentId: "env-1",
          targetGeneration: 1,
          comparisonRef: "origin/main",
          fileListRevision: 1,
          treeRevision: 1,
          freshness: "current",
          watched: false,
          remote: { state: "current" },
        },
      ],
    ]),
  });
  try {
    renderInAppCommandScope(
      <TerminalProvider>
        <FilesPanel />
      </TerminalProvider>,
    );
    expect(document.querySelector("[data-freshness]") === null).toBe(true);

    act(() => {
      appCommandStore(worktreeSnapshotStore).getState().setSyncStatus("degraded");
      appCommandStore(worktreeSnapshotStore)
        .getState()
        .applyChange({
          ...appCommandStore(worktreeSnapshotStore).getState().entries.get("env-1")!,
          remote: { state: "stale", failure: "network" },
        });
    });
    expect(document.querySelector('[data-freshness="degraded"]')?.textContent).toContain(
      "periodic re-read",
    );
    const remote = document.querySelector('[data-freshness="remote-stale"]');
    expect(remote?.textContent).toContain("origin/main");
    expect(remote?.textContent).toContain("exact");

    // The remote baseline belongs to the Changes tab only.
    act(() => appCommandStore(filesPanelStore).setState({ activeTab: "all-files" }));
    expect(document.querySelector('[data-freshness="remote-stale"]') === null).toBe(true);

    act(() => appCommandStore(worktreeSnapshotStore).getState().setSyncStatus("current"));
    expect(document.querySelector("[data-freshness]") === null).toBe(true);
  } finally {
    appCommandStore(worktreeSnapshotStore).setState({
      entries: new Map(),
      generation: null,
      syncStatus: "idle",
    });
  }
});

test("a failed board file open strips Electron's invoke prefix from its toast", async () => {
  renderInAppCommandScope(
    <TerminalProvider>
      <FilesPanel />
    </TerminalProvider>,
  );
  act(() =>
    appCommandStore(filesPanelStore).setState({
      fileTree: [{ name: "first.txt", path: "first.txt", isDirectory: false }],
    }),
  );
  fireEvent.click(screen.getByText("first.txt"));
  await act(async () =>
    rejectHome(
      new Error(
        "Error invoking remote method 'orkestrator:invoke': Error: checkout does not exist",
      ),
    ),
  );
  await waitFor(() =>
    expect(mockToastError).toHaveBeenCalledWith("Could not open the project home", {
      description: "checkout does not exist",
    }),
  );
  expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBeNull();
  expect(appCommandStore(filesPanelStore).getState().pendingFileOpens).toEqual([]);
});

for (const fails of [false, true]) {
  test(`Delete folder runs the real menu/dialog/hook flow and ${fails ? "retains the failed action for retry" : "closes on success"}`, async () => {
    const environment = {
      id: "env-folder",
      projectId: "project-1",
      environmentType: "local",
      worktreePath: "/checkout",
      status: "running",
    } as Environment;
    appCommandStore(environmentStore).setState({ environments: [environment] });
    appCommandStore(uiStore).setState({ selectedEnvironmentId: environment.id });
    renderInAppCommandScope(
      <TerminalProvider>
        <FilesPanel />
      </TerminalProvider>,
    );
    act(() =>
      appCommandStore(filesPanelStore).setState({
        fileTree: folderTree,
        expandedFolders: ["docs"],
      }),
    );
    fireEvent.contextMenu(screen.getByRole("button", { name: "docs" }));
    fireEvent.click(await screen.findByText("Delete folder"));
    expect(await screen.findByRole("alertdialog")).toBeTruthy();
    expect(screen.getByText("Delete folder?")).toBeTruthy();
    if (fails)
      deleteLocalFile.mockRejectedValueOnce(
        new Error("Cannot delete docs: nested Git repository at docs/vendor"),
      );
    else remainingTree = [];
    fireEvent.click(screen.getByRole("button", { name: /^Delete folder$/ }));
    await waitFor(() => expect(deleteLocalFile).toHaveBeenCalledWith("env-folder", "docs"));
    if (fails) {
      await waitFor(() =>
        expect(mockToastError).toHaveBeenCalledWith("Failed to delete folder", {
          description: "Cannot delete docs: nested Git repository at docs/vendor",
        }),
      );
      expect(screen.getByRole("alertdialog")).toBeTruthy();
      expect(screen.getByRole("button", { name: /^Delete folder$/ }).hasAttribute("disabled")).toBe(
        false,
      );
      remainingTree = [];
      fireEvent.click(screen.getByRole("button", { name: /^Delete folder$/ }));
    }
    await waitFor(() => expect(screen.queryByRole("alertdialog") === null).toBe(true));
    expect(appCommandStore(filesPanelStore).getState().expandedFolders).not.toContain("docs");
    expect(appCommandStore(filesPanelStore).getState().fileTree).toEqual([]);
    expect(deleteLocalFile).toHaveBeenCalledTimes(fails ? 2 : 1);
  });
}

for (const sourceKind of ["checkout", "leaf workspace", "container workspace"] as const) {
  test(`All Files uses the ${sourceKind} as a file sync source`, async () => {
    const initialPortal = portalStore.store.getState();
    const invokeMock = invoke as unknown as ReturnType<typeof mock>;
    const nodeId = (sourceKind === "leaf workspace" ? "bk_leaf" : "bk_self") as BackendId;
    const source = {
      nodeId,
      scope: sourceKind === "checkout" ? { projectId: "project-1" } : { environmentId: "env-sync" },
    };
    const summaries = {
      selfId: "bk_self",
      nodes: [
        {
          nodeId: "bk_leaf",
          view: { displayName: "Leaf", connection: { state: "connected", lastError: null } },
          available: true,
          freshness: "current",
          loadedAt: 0,
          truncated: false,
          lastError: null,
          projects: [],
          environments: [],
        },
      ],
    };
    invokeMock.mockImplementation(async (command: string) => {
      if (command === "get_node_summaries") return summaries;
      if (command === "get_file_sync_machines")
        return {
          source: {
            nodeId,
            nodeName: "Source",
            path: "sync.txt",
            projectName: "Project",
            exists: true,
          },
          machines: [],
        };
      return undefined;
    });
    const panel = (
      <FederationProvider>
        <TerminalProvider>
          <FilesPanel />
        </TerminalProvider>
      </FederationProvider>
    );
    const environment = {
      id: "env-sync",
      projectId: "project-1",
      status: "running",
      ...(sourceKind === "container workspace"
        ? { environmentType: "containerized", containerId: "fake-container" }
        : { environmentType: "local", worktreePath: "/workspace" }),
    } as Environment;
    try {
      if (sourceKind === "container workspace") {
        appCommandStore(environmentStore).setState({ environments: [environment] });
        appCommandStore(uiStore).setState({ selectedEnvironmentId: environment.id });
      }
      const { scope } =
        sourceKind === "leaf workspace"
          ? renderInNodeScope(panel, { nodeId, role: "leaf" })
          : renderInAppCommandScope(panel);
      act(() => {
        if (sourceKind === "leaf workspace") {
          scope.store(environmentStore).setState({ environments: [environment] });
          scope
            .store(uiStore)
            .setState({ selectedEnvironmentId: environment.id, selectedProjectId: "project-1" });
        }
      });
      act(() => {
        scope.store(filesPanelStore).setState({
          activeTab: "all-files",
          fileTree: [{ name: "sync.txt", path: "sync.txt", isDirectory: false }],
        });
      });
      await waitFor(() => expect(portalStore.store.getState().nodes.length).toBe(1));
      fireEvent.contextMenu(screen.getByRole("button", { name: "sync.txt" }));
      fireEvent.click(await screen.findByText("Sync across machines…"));
      await waitFor(() =>
        expect(
          invokeMock.mock.calls.some(
            ([command, args]) =>
              command === "get_file_sync_machines" &&
              JSON.stringify(args.source) === JSON.stringify(source),
          ),
        ).toBe(true),
      );
    } finally {
      cleanupNodeScopes();
      portalStore.store.setState(initialPortal, true);
      invokeMock.mockReset();
      invokeMock.mockImplementation(() => Promise.resolve());
    }
  });
}
