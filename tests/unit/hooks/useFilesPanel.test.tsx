import { MAX_FILES_PANEL_DIRECTORIES } from "@orkestrator/protocol/files-panel-poll";
import { captureLogs, type LogCapture } from "@orkestrator/protocol/testing/log-capture";
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, waitFor } from "@testing-library/react";
import { renderHookInAppCommandScope } from "@/test/render-in-node-scope";
import * as realBackend from "@/lib/backend";
import { configStore } from "../../../apps/web/src/stores/configStore";
import { environmentStore } from "../../../apps/web/src/stores/environmentStore";
import { filesPanelStore } from "../../../apps/web/src/stores/filesPanelStore";
import { paneLayoutStore } from "../../../apps/web/src/stores/paneLayoutStore";
import { uiStore } from "../../../apps/web/src/stores/uiStore";
import type { FileNode, GitFileChange } from "../../../apps/web/src/lib/backend";
import type { Environment, RepositoryConfig } from "../../../apps/web/src/types";
import { createMockEnvironment } from "../utils/testFactories";
import {
  DEFAULT_TERMINAL_APPEARANCE,
  DEFAULT_TERMINAL_SCROLLBACK,
} from "../../../apps/web/src/constants/terminal";
import { mockToastError, mockToastSuccess } from "../../mocks/sonner";
import { setFilesPanelTestState } from "../../../apps/web/src/test/files-panel-state";
import { appCommandStore } from "../../../apps/web/src/test/app-command-store";
import { appCommandScope } from "@/lib/node-scope-slots";
import { resetFilesPanelPollForTests } from "@/lib/files-panel-poll";

const realBackendSnapshot = { ...realBackend };
let logs: LogCapture;

const mockGetGitStatus = mock<
  (
    containerId: string,
    targetBranch?: string,
    includeUncommitted?: boolean,
  ) => Promise<GitFileChange[]>
>(() => Promise.resolve([]));
const mockGetLocalGitStatus = mock<
  (
    worktreePath: string,
    targetBranch?: string,
    includeUncommitted?: boolean,
  ) => Promise<GitFileChange[]>
>(() => Promise.resolve([]));
const mockGetFileTree = mock<(containerId: string) => Promise<FileNode[]>>(() =>
  Promise.resolve([]),
);
const mockGetLocalFileTree = mock<(worktreePath: string) => Promise<FileNode[]>>(() =>
  Promise.resolve([]),
);
const snapshot = <T,>(value: T): realBackend.ConditionalSnapshot<T> => ({
  unchanged: false,
  digest: JSON.stringify(value),
  value,
});
const mockGetGitStatusSnapshot = mock<
  (
    containerId: string,
    targetBranch: string,
    knownDigest?: string,
  ) => Promise<realBackend.ConditionalSnapshot<GitFileChange[]>>
>(async (containerId: string, targetBranch: string) =>
  snapshot(await mockGetGitStatus(containerId, targetBranch, true)),
);
const mockGetLocalGitStatusSnapshot = mock<
  (
    worktreePath: string,
    targetBranch: string,
    knownDigest?: string,
  ) => Promise<realBackend.ConditionalSnapshot<GitFileChange[]>>
>(async (worktreePath: string, targetBranch: string) =>
  snapshot(await mockGetLocalGitStatus(worktreePath, targetBranch, true)),
);
const mockGetFileTreeSnapshot = mock<
  (
    containerId: string,
    knownDigest?: string,
  ) => Promise<realBackend.ConditionalSnapshot<FileNode[]>>
>(async (containerId: string) => snapshot(await mockGetFileTree(containerId)));
const mockGetLocalFileTreeSnapshot = mock<
  (
    worktreePath: string,
    knownDigest?: string,
  ) => Promise<realBackend.ConditionalSnapshot<FileNode[]>>
>(async (worktreePath: string) => snapshot(await mockGetLocalFileTree(worktreePath)));
const mockGetFileSubtreeSnapshot = mock<typeof realBackend.getFileSubtreeSnapshot>(async () =>
  snapshot({ children: [], truncated: false }),
);
const mockRevertContainerFile = mock<
  (environmentId: string, filePath: string, targetBranch: string) => Promise<string>
>((_environmentId, filePath) => Promise.resolve(filePath));
const mockDeleteContainerFile = mock<(environmentId: string, filePath: string) => Promise<string>>(
  (_environmentId, filePath) => Promise.resolve(filePath),
);
const mockRevertLocalFile = mock<
  (environmentId: string, filePath: string, targetBranch: string) => Promise<string>
>((_environmentId, filePath) => Promise.resolve(filePath));
const mockDeleteLocalFile = mock<(environmentId: string, filePath: string) => Promise<string>>(
  (_environmentId, filePath) => Promise.resolve(filePath),
);
const mockMoveContainerFile = mock<
  (environmentId: string, sourcePath: string, destinationDirectory: string) => Promise<string>
>((_environmentId, sourcePath, destinationDirectory) =>
  Promise.resolve(`${destinationDirectory}/${sourcePath.split("/").at(-1)}`),
);
const mockMoveLocalFile = mock<
  (environmentId: string, sourcePath: string, destinationDirectory: string) => Promise<string>
>((_environmentId, sourcePath, destinationDirectory) =>
  Promise.resolve(`${destinationDirectory}/${sourcePath.split("/").at(-1)}`),
);
const renamedPath = (filePath: string, newName: string) =>
  filePath.includes("/") ? `${filePath.slice(0, filePath.lastIndexOf("/"))}/${newName}` : newName;
const mockRenameContainerFile = mock<
  (
    environmentId: string,
    filePath: string,
    newName: string,
    kind: "file" | "folder",
  ) => Promise<string>
>((_environmentId, filePath, newName) => Promise.resolve(renamedPath(filePath, newName)));
const mockRenameLocalFile = mock<
  (
    environmentId: string,
    filePath: string,
    newName: string,
    kind: "file" | "folder",
  ) => Promise<string>
>((_environmentId, filePath, newName) => Promise.resolve(renamedPath(filePath, newName)));
const mockCreateContainerFolder = mock<
  (environmentId: string, parentDirectory: string, folderName: string) => Promise<string>
>((_environmentId, parentDirectory, folderName) =>
  Promise.resolve(parentDirectory === "." ? folderName : `${parentDirectory}/${folderName}`),
);
const mockCreateLocalFolder = mock<
  (environmentId: string, parentDirectory: string, folderName: string) => Promise<string>
>((_environmentId, parentDirectory, folderName) =>
  Promise.resolve(parentDirectory === "." ? folderName : `${parentDirectory}/${folderName}`),
);
const mockCreateContainerFile = mock<
  (environmentId: string, parentDirectory: string, fileName: string) => Promise<string>
>((_environmentId, parentDirectory, fileName) =>
  Promise.resolve(parentDirectory === "." ? fileName : `${parentDirectory}/${fileName}`),
);
const mockCreateLocalFile = mock<
  (environmentId: string, parentDirectory: string, fileName: string) => Promise<string>
>((_environmentId, parentDirectory, fileName) =>
  Promise.resolve(parentDirectory === "." ? fileName : `${parentDirectory}/${fileName}`),
);

const mockGetFilesPanelSnapshot = mock<typeof realBackend.getFilesPanelSnapshot>(
  async () => "unsupported",
);

mock.module("@/lib/backend", () => ({
  ...realBackendSnapshot,
  getFilesPanelSnapshot: mockGetFilesPanelSnapshot,
  getGitStatus: mockGetGitStatus,
  getLocalGitStatus: mockGetLocalGitStatus,
  getFileTree: mockGetFileTree,
  getLocalFileTree: mockGetLocalFileTree,
  getGitStatusSnapshot: mockGetGitStatusSnapshot,
  getLocalGitStatusSnapshot: mockGetLocalGitStatusSnapshot,
  getFileTreeSnapshot: mockGetFileTreeSnapshot,
  getFileSubtreeSnapshot: mockGetFileSubtreeSnapshot,
  getLocalFileTreeSnapshot: mockGetLocalFileTreeSnapshot,
  revertContainerFile: mockRevertContainerFile,
  deleteContainerFile: mockDeleteContainerFile,
  revertLocalFile: mockRevertLocalFile,
  deleteLocalFile: mockDeleteLocalFile,
  moveContainerFile: mockMoveContainerFile,
  moveLocalFile: mockMoveLocalFile,
  renameContainerFile: mockRenameContainerFile,
  renameLocalFile: mockRenameLocalFile,
  createContainerFolder: mockCreateContainerFolder,
  createLocalFolder: mockCreateLocalFolder,
  createContainerFile: mockCreateContainerFile,
  createLocalFile: mockCreateLocalFile,
}));

const { useFilesPanel, FileBatchActionError } =
  await import("../../../apps/web/src/hooks/useFilesPanel");
const { resetReadCoordinatorForTests } = await import("@/lib/read-coordinator");
const { installFakeReadCoordinator } = await import("@/lib/testing/read-coordinator");

const change: GitFileChange = {
  path: "src/App.tsx",
  filename: "App.tsx",
  directory: "src",
  status: "M",
  additions: 5,
  deletions: 2,
};

const tree: FileNode[] = [
  {
    name: "src",
    path: "src",
    isDirectory: true,
    children: [{ name: "App.tsx", path: "src/App.tsx", isDirectory: false }],
  },
];

function resetStores(
  environment: Environment | null = null,
  repositoryConfig: RepositoryConfig | null = environment
    ? {
        defaultBranch: "main",
        prBaseBranch: "develop",
      }
    : null,
) {
  appCommandStore(environmentStore).setState({
    environments: environment ? [environment] : [],
    isLoading: false,
    error: null,
    deletingEnvironments: new Set(),
  });

  appCommandStore(uiStore).setState({
    selectedProjectId: environment?.projectId ?? null,
    selectedEnvironmentId: environment?.id ?? null,
    selectedEnvironmentIds: [],
  });

  setFilesPanelTestState({
    isOpen: false,
    activeTab: "changes",
    changes: [],
    isLoadingChanges: false,
    fileTree: [],
    isLoadingTree: false,
    targetBranch: "main",
  });

  appCommandStore(paneLayoutStore).setState({
    environments: new Map(),
    hydration: new Map(),
    activeEnvironmentId: null,
  });

  appCommandStore(configStore).setState({
    config: {
      version: "1.0",
      global: {
        containerResources: { cpuCores: 2, memoryGb: 4 },
        envFilePatterns: [".env.local", ".env"],
        allowedDomains: [],
        terminalAppearance: { ...DEFAULT_TERMINAL_APPEARANCE },
        terminalScrollback: DEFAULT_TERMINAL_SCROLLBACK,
        agentSettings: {
          defaultAgent: "claude",
          platforms: {
            opencode: { model: "opencode/grok-code", mode: "terminal" },
            codex: { model: "gpt-5.3-codex", reasoningEffort: "medium", mode: "native" },
            claude: { mode: "terminal", claudeNativeBackend: "sdk" },
          },
        },
      },
      repositories:
        environment && repositoryConfig
          ? {
              [environment.projectId]: repositoryConfig,
            }
          : {},
    },
    isLoading: false,
    error: null,
  });
}

describe("useFilesPanel", () => {
  beforeEach(() => {
    logs = captureLogs();
    resetFilesPanelPollForTests(appCommandScope());
    mockGetFilesPanelSnapshot.mockReset().mockResolvedValue("unsupported");
    mockGetGitStatus.mockReset();
    mockGetLocalGitStatus.mockClear();
    mockGetFileTree.mockReset();
    mockGetLocalFileTree.mockClear();
    mockGetGitStatusSnapshot.mockClear();
    mockGetLocalGitStatusSnapshot.mockClear();
    mockGetFileTreeSnapshot.mockClear();
    mockGetFileSubtreeSnapshot.mockClear();
    mockGetLocalFileTreeSnapshot.mockClear();
    mockRevertContainerFile.mockClear();
    mockDeleteContainerFile.mockClear();
    mockRevertLocalFile.mockClear();
    mockDeleteLocalFile.mockClear();
    mockMoveContainerFile.mockClear();
    mockMoveLocalFile.mockClear();
    mockRenameContainerFile.mockClear();
    mockRenameLocalFile.mockClear();
    mockCreateContainerFolder.mockClear();
    mockCreateLocalFolder.mockClear();
    mockCreateContainerFile.mockClear();
    mockCreateLocalFile.mockClear();
    mockToastError.mockClear();
    mockToastSuccess.mockClear();
    mockGetGitStatus.mockImplementation(() => Promise.resolve([]));
    mockGetLocalGitStatus.mockImplementation(() => Promise.resolve([]));
    mockGetFileTree.mockImplementation(() => Promise.resolve([]));
    mockGetLocalFileTree.mockImplementation(() => Promise.resolve([]));
    mockGetGitStatusSnapshot.mockImplementation(async (containerId, targetBranch) =>
      snapshot(await mockGetGitStatus(containerId, targetBranch, true)),
    );
    mockGetLocalGitStatusSnapshot.mockImplementation(async (worktreePath, targetBranch) =>
      snapshot(await mockGetLocalGitStatus(worktreePath, targetBranch, true)),
    );
    mockGetFileTreeSnapshot.mockImplementation(async (containerId) =>
      snapshot(await mockGetFileTree(containerId)),
    );
    mockGetLocalFileTreeSnapshot.mockImplementation(async (worktreePath) =>
      snapshot(await mockGetLocalFileTree(worktreePath)),
    );
    mockRevertContainerFile.mockImplementation((_environmentId, filePath) =>
      Promise.resolve(filePath),
    );
    mockDeleteContainerFile.mockImplementation((_environmentId, filePath) =>
      Promise.resolve(filePath),
    );
    mockRevertLocalFile.mockImplementation((_environmentId, filePath) => Promise.resolve(filePath));
    mockDeleteLocalFile.mockImplementation((_environmentId, filePath) => Promise.resolve(filePath));
    mockMoveContainerFile.mockImplementation((_environmentId, sourcePath, destinationDirectory) =>
      Promise.resolve(`${destinationDirectory}/${sourcePath.split("/").at(-1)}`),
    );
    mockMoveLocalFile.mockImplementation((_environmentId, sourcePath, destinationDirectory) =>
      Promise.resolve(`${destinationDirectory}/${sourcePath.split("/").at(-1)}`),
    );
    mockRenameContainerFile.mockImplementation((_environmentId, filePath, newName) =>
      Promise.resolve(renamedPath(filePath, newName)),
    );
    mockRenameLocalFile.mockImplementation((_environmentId, filePath, newName) =>
      Promise.resolve(renamedPath(filePath, newName)),
    );
    mockCreateContainerFolder.mockImplementation((_environmentId, parentDirectory, folderName) =>
      Promise.resolve(parentDirectory === "." ? folderName : `${parentDirectory}/${folderName}`),
    );
    mockCreateLocalFolder.mockImplementation((_environmentId, parentDirectory, folderName) =>
      Promise.resolve(parentDirectory === "." ? folderName : `${parentDirectory}/${folderName}`),
    );
  });

  afterEach(() => {
    logs.restore();
    cleanup();
    resetStores();
  });

  afterAll(() => {
    mock.module("@/lib/backend", () => realBackendSnapshot);
  });

  test("loads local changes against the repository PR base branch when the panel opens", async () => {
    const environment = createMockEnvironment({
      id: "env-local",
      projectId: "project-1",
      environmentType: "local",
      worktreePath: "/tmp/worktree",
      status: "stopped",
    });
    resetStores(environment);
    setFilesPanelTestState({ isOpen: true, activeTab: "changes" });
    mockGetLocalGitStatus.mockImplementation(() => Promise.resolve([change]));

    renderHookInAppCommandScope(() => useFilesPanel());

    await waitFor(() => {
      expect(mockGetLocalGitStatus).toHaveBeenCalledWith("/tmp/worktree", "develop", true);
      expect(appCommandStore(filesPanelStore).getState().changes).toEqual([change]);
    });

    expect(mockGetGitStatus).not.toHaveBeenCalled();
    expect(appCommandStore(filesPanelStore).getState().targetBranch).toBe("develop");
    expect(appCommandStore(filesPanelStore).getState().isLoadingChanges).toBe(false);
  });

  test("loads local changes against the environment creation commit when available", async () => {
    const environment = createMockEnvironment({
      id: "env-local",
      projectId: "project-1",
      environmentType: "local",
      worktreePath: "/tmp/worktree",
      status: "stopped",
      createdFromCommit: "abc123def456",
    });
    resetStores(environment);
    setFilesPanelTestState({ isOpen: true, activeTab: "changes" });
    mockGetLocalGitStatus.mockImplementation(() => Promise.resolve([change]));

    renderHookInAppCommandScope(() => useFilesPanel());

    await waitFor(() => {
      expect(mockGetLocalGitStatus).toHaveBeenCalledWith("/tmp/worktree", "abc123def456", true);
      expect(appCommandStore(filesPanelStore).getState().targetBranch).toBe("abc123def456");
    });
  });

  test("loads container file tree only when a container environment is running", async () => {
    const environment = createMockEnvironment({
      id: "env-container",
      projectId: "project-1",
      environmentType: "containerized",
      containerId: "container-1",
      status: "running",
    });
    resetStores(environment);
    setFilesPanelTestState({ isOpen: true, activeTab: "all-files" });
    mockGetFileTree.mockImplementation(() => Promise.resolve(tree));
    mockGetGitStatus.mockImplementation(() => Promise.resolve([change]));

    const { result } = renderHookInAppCommandScope(() => useFilesPanel());

    await waitFor(() => {
      expect(mockGetFileTree).toHaveBeenCalledWith("container-1");
      expect(appCommandStore(filesPanelStore).getState().fileTree).toEqual(tree);
      expect(mockGetGitStatus).toHaveBeenCalledWith("container-1", "develop", true);
      expect(appCommandStore(filesPanelStore).getState().changes).toEqual([change]);
    });

    expect(result.current.isAvailable).toBe(true);
    expect(mockGetLocalFileTree).not.toHaveBeenCalled();
    expect(appCommandStore(filesPanelStore).getState().isLoadingTree).toBe(false);
  });

  test("loads container changes against the repository PR base branch", async () => {
    const environment = createMockEnvironment({
      id: "env-container",
      projectId: "project-1",
      environmentType: "containerized",
      containerId: "container-1",
      status: "running",
    });
    resetStores(environment);
    setFilesPanelTestState({ isOpen: true, activeTab: "changes" });
    mockGetGitStatus.mockImplementation(() => Promise.resolve([change]));

    renderHookInAppCommandScope(() => useFilesPanel());

    await waitFor(() => {
      expect(mockGetGitStatus).toHaveBeenCalledWith("container-1", "develop", true);
      expect(appCommandStore(filesPanelStore).getState().changes).toEqual([change]);
    });

    expect(mockGetLocalGitStatus).not.toHaveBeenCalled();
    expect(appCommandStore(filesPanelStore).getState().isLoadingChanges).toBe(false);
  });

  test("does not republish structurally identical changes or file trees", async () => {
    const environment = createMockEnvironment({
      id: "env-container",
      projectId: "project-1",
      environmentType: "containerized",
      containerId: "container-1",
      status: "running",
    });
    resetStores(environment);
    setFilesPanelTestState({ isOpen: true, activeTab: "all-files" });
    mockGetGitStatus.mockImplementation(() => Promise.resolve([{ ...change }]));
    mockGetFileTree.mockImplementation(() => Promise.resolve(JSON.parse(JSON.stringify(tree))));

    const { result } = renderHookInAppCommandScope(() => useFilesPanel());
    await waitFor(() => {
      expect(appCommandStore(filesPanelStore).getState().changes).toHaveLength(1);
      expect(appCommandStore(filesPanelStore).getState().fileTree).toHaveLength(1);
    });
    const changesBefore = appCommandStore(filesPanelStore).getState().changes;
    const treeBefore = appCommandStore(filesPanelStore).getState().fileTree;

    await act(async () => {
      await Promise.all([result.current.loadChanges(true), result.current.loadFileTree(true)]);
    });

    expect(appCommandStore(filesPanelStore).getState().changes).toBe(changesBefore);
    expect(appCommandStore(filesPanelStore).getState().fileTree).toBe(treeBefore);
  });

  test("reuses server digests after unchanged reads and publishes a later change", async () => {
    const environment = createMockEnvironment({
      id: "env-container",
      projectId: "project-1",
      environmentType: "containerized",
      containerId: "container-1",
      status: "running",
    });
    const nextChange = { ...change, additions: 9 };
    const nextTree: FileNode[] = [
      {
        name: "README.md",
        path: "README.md",
        isDirectory: false,
      },
    ];
    resetStores(environment);
    setFilesPanelTestState({ isOpen: true, activeTab: "all-files" });
    mockGetGitStatusSnapshot
      .mockResolvedValueOnce({
        unchanged: false,
        digest: "changes-v1",
        value: [change],
      })
      .mockResolvedValueOnce({
        unchanged: true,
        digest: "changes-v1",
      })
      .mockResolvedValueOnce({
        unchanged: false,
        digest: "changes-v2",
        value: [nextChange],
      });
    mockGetFileTreeSnapshot
      .mockResolvedValueOnce({
        unchanged: false,
        digest: "tree-v1",
        value: tree,
      })
      .mockResolvedValueOnce({
        unchanged: true,
        digest: "tree-v1",
      })
      .mockResolvedValueOnce({
        unchanged: false,
        digest: "tree-v2",
        value: nextTree,
      });

    const { result } = renderHookInAppCommandScope(() => useFilesPanel());
    await waitFor(() => {
      expect(appCommandStore(filesPanelStore).getState().changes).toEqual([change]);
      expect(appCommandStore(filesPanelStore).getState().fileTree).toEqual(tree);
    });
    const changesBefore = appCommandStore(filesPanelStore).getState().changes;
    const treeBefore = appCommandStore(filesPanelStore).getState().fileTree;

    await act(async () => {
      await Promise.all([result.current.loadChanges(true), result.current.loadFileTree(true)]);
    });

    expect(mockGetGitStatusSnapshot).toHaveBeenNthCalledWith(
      2,
      "container-1",
      "develop",
      "changes-v1",
    );
    expect(mockGetFileTreeSnapshot).toHaveBeenNthCalledWith(2, "container-1", "tree-v1", {
      expandedPaths: [],
    });
    expect(appCommandStore(filesPanelStore).getState().changes).toBe(changesBefore);
    expect(appCommandStore(filesPanelStore).getState().fileTree).toBe(treeBefore);

    await act(async () => {
      await Promise.all([result.current.loadChanges(true), result.current.loadFileTree(true)]);
    });

    expect(mockGetGitStatusSnapshot).toHaveBeenNthCalledWith(
      3,
      "container-1",
      "develop",
      "changes-v1",
    );
    expect(mockGetFileTreeSnapshot).toHaveBeenNthCalledWith(3, "container-1", "tree-v1", {
      expandedPaths: [],
    });
    expect(appCommandStore(filesPanelStore).getState().changes).toEqual([nextChange]);
    expect(appCommandStore(filesPanelStore).getState().fileTree).toEqual(nextTree);
  });

  test("loads container changes against the environment creation commit when available", async () => {
    const environment = createMockEnvironment({
      id: "env-container",
      projectId: "project-1",
      environmentType: "containerized",
      containerId: "container-1",
      status: "running",
      createdFromCommit: "abc123def456",
    });
    resetStores(environment);
    setFilesPanelTestState({ isOpen: true, activeTab: "changes" });
    mockGetGitStatus.mockImplementation(() => Promise.resolve([change]));

    renderHookInAppCommandScope(() => useFilesPanel());

    await waitFor(() => {
      expect(mockGetGitStatus).toHaveBeenCalledWith("container-1", "abc123def456", true);
      expect(appCommandStore(filesPanelStore).getState().changes).toEqual([change]);
    });
  });

  test("loads local file tree for available local environments", async () => {
    const environment = createMockEnvironment({
      id: "env-local",
      projectId: "project-1",
      environmentType: "local",
      worktreePath: "/tmp/worktree",
      status: "stopped",
    });
    resetStores(environment);
    setFilesPanelTestState({ isOpen: true, activeTab: "all-files" });
    mockGetLocalFileTree.mockImplementation(() => Promise.resolve(tree));

    const { result } = renderHookInAppCommandScope(() => useFilesPanel());

    await waitFor(() => {
      expect(mockGetLocalFileTree).toHaveBeenCalledWith("/tmp/worktree");
      expect(appCommandStore(filesPanelStore).getState().fileTree).toEqual(tree);
    });

    expect(result.current.isLocalEnvironment).toBe(true);
    expect(mockGetFileTree).not.toHaveBeenCalled();
    expect(appCommandStore(filesPanelStore).getState().isLoadingTree).toBe(false);
  });

  test("falls back to a non-main repository default when there is no PR base branch", async () => {
    const environment = createMockEnvironment({
      id: "env-local",
      projectId: "project-1",
      environmentType: "local",
      worktreePath: "/tmp/worktree",
      status: "stopped",
    });
    // Legacy repository configs predate prBaseBranch.
    resetStores(environment, { defaultBranch: "trunk" } as RepositoryConfig);
    setFilesPanelTestState({ isOpen: true, activeTab: "changes" });
    mockGetLocalGitStatus.mockImplementation(() => Promise.resolve([change]));

    renderHookInAppCommandScope(() => useFilesPanel());

    await waitFor(() => {
      expect(mockGetLocalGitStatus).toHaveBeenCalledWith("/tmp/worktree", "trunk", true);
      expect(appCommandStore(filesPanelStore).getState().targetBranch).toBe("trunk");
    });
  });

  test("clears stale data and reloads when the configured comparison branch changes", async () => {
    const environment = createMockEnvironment({
      id: "env-local",
      projectId: "project-1",
      environmentType: "local",
      worktreePath: "/tmp/worktree",
      status: "stopped",
    });
    const releaseChange = { ...change, additions: 11 };
    resetStores(environment, { defaultBranch: "trunk", prBaseBranch: "develop" });
    setFilesPanelTestState({ isOpen: true, activeTab: "changes" });
    mockGetLocalGitStatus.mockImplementation((_path, comparisonRef) =>
      Promise.resolve(comparisonRef === "release" ? [releaseChange] : [change]),
    );

    renderHookInAppCommandScope(() => useFilesPanel());
    await waitFor(() => {
      expect(mockGetLocalGitStatus).toHaveBeenCalledWith("/tmp/worktree", "develop", true);
      expect(appCommandStore(filesPanelStore).getState().changes).toEqual([change]);
    });

    act(() => {
      const config = appCommandStore(configStore).getState().config;
      appCommandStore(configStore).setState({
        config: config
          ? {
              ...config,
              repositories: {
                ...config.repositories,
                "project-1": { defaultBranch: "trunk", prBaseBranch: "release" },
              },
            }
          : config,
      });
    });

    await waitFor(() => {
      expect(mockGetLocalGitStatus).toHaveBeenCalledWith("/tmp/worktree", "release", true);
      expect(appCommandStore(filesPanelStore).getState().targetBranch).toBe("release");
      expect(appCommandStore(filesPanelStore).getState().changes).toEqual([releaseChange]);
    });
  });

  test("clears stale panel data when the selected environment is unavailable", () => {
    const environment = createMockEnvironment({
      id: "env-stopped",
      projectId: "project-1",
      environmentType: "containerized",
      containerId: "container-1",
      status: "stopped",
    });
    resetStores(environment);
    setFilesPanelTestState({
      isOpen: true,
      activeTab: "changes",
      changes: [change],
      fileTree: tree,
    });

    const { result } = renderHookInAppCommandScope(() => useFilesPanel());

    expect(result.current.isAvailable).toBe(false);
    expect(appCommandStore(filesPanelStore).getState().changes).toEqual([]);
    expect(appCommandStore(filesPanelStore).getState().fileTree).toEqual([]);
    expect(mockGetGitStatus).not.toHaveBeenCalled();
    expect(mockGetFileTree).not.toHaveBeenCalled();
  });

  test("manual loads clear their snapshots without calling the backend when unavailable", async () => {
    resetStores();
    appCommandStore(filesPanelStore).setState({ changes: [change], fileTree: tree });
    const { result } = renderHookInAppCommandScope(() => useFilesPanel());

    await act(async () => {
      await Promise.all([result.current.loadChanges(), result.current.loadFileTree()]);
    });

    expect(appCommandStore(filesPanelStore).getState().changes).toEqual([]);
    expect(appCommandStore(filesPanelStore).getState().fileTree).toEqual([]);
    expect(mockGetGitStatus).not.toHaveBeenCalled();
    expect(mockGetFileTree).not.toHaveBeenCalled();
  });

  test("prevents overlapping manual changes loads for the same selected environment", async () => {
    const environment = createMockEnvironment({
      id: "env-container",
      projectId: "project-1",
      environmentType: "containerized",
      containerId: "container-1",
      status: "running",
    });
    resetStores(environment);

    let resolveChanges: (changes: GitFileChange[]) => void = () => {};
    mockGetGitStatus.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveChanges = resolve;
        }),
    );

    const { result } = renderHookInAppCommandScope(() => useFilesPanel());

    let firstLoad: Promise<void>;
    let secondLoad: Promise<void>;
    act(() => {
      firstLoad = result.current.loadChanges();
      secondLoad = result.current.loadChanges();
    });

    expect(mockGetGitStatus).toHaveBeenCalledTimes(1);
    expect(appCommandStore(filesPanelStore).getState().isLoadingChanges).toBe(true);

    await act(async () => {
      resolveChanges([change]);
      await Promise.all([firstLoad, secondLoad]);
    });

    expect(appCommandStore(filesPanelStore).getState().changes).toEqual([change]);
    expect(appCommandStore(filesPanelStore).getState().isLoadingChanges).toBe(false);
  });

  test("prevents overlapping manual tree loads for the same selected environment", async () => {
    const environment = createMockEnvironment({
      id: "env-container",
      projectId: "project-1",
      environmentType: "containerized",
      containerId: "container-1",
      status: "running",
    });
    resetStores(environment);
    let resolveTree: (nodes: FileNode[]) => void = () => {};
    mockGetFileTree.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveTree = resolve;
        }),
    );
    const { result } = renderHookInAppCommandScope(() => useFilesPanel());

    let firstLoad: Promise<void>;
    let secondLoad: Promise<void>;
    act(() => {
      firstLoad = result.current.loadFileTree();
      secondLoad = result.current.loadFileTree();
    });

    expect(mockGetFileTree).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolveTree(tree);
      await Promise.all([firstLoad, secondLoad]);
    });
    expect(appCommandStore(filesPanelStore).getState().fileTree).toEqual(tree);
    expect(appCommandStore(filesPanelStore).getState().isLoadingTree).toBe(false);
  });

  test("manual changes load failure clears stale changes and resets loading", async () => {
    const environment = createMockEnvironment({
      id: "env-container",
      projectId: "project-1",
      environmentType: "containerized",
      containerId: "container-1",
      status: "running",
    });
    resetStores(environment);
    mockGetGitStatus.mockImplementation(() => Promise.reject(new Error("git failed")));

    const { result } = renderHookInAppCommandScope(() => useFilesPanel());
    act(() => appCommandStore(filesPanelStore).setState({ changes: [change] }));

    await act(async () => {
      await result.current.loadChanges();
    });

    expect(appCommandStore(filesPanelStore).getState().changes).toEqual([]);
    expect(appCommandStore(filesPanelStore).getState().isLoadingChanges).toBe(false);
  });

  test("silent changes load failure preserves existing changes and avoids loading indicator", async () => {
    const environment = createMockEnvironment({
      id: "env-container",
      projectId: "project-1",
      environmentType: "containerized",
      containerId: "container-1",
      status: "running",
    });
    resetStores(environment);
    mockGetGitStatus.mockImplementation(() => Promise.reject(new Error("git failed")));

    const { result } = renderHookInAppCommandScope(() => useFilesPanel());
    act(() => appCommandStore(filesPanelStore).setState({ changes: [change] }));

    await act(async () => {
      await result.current.loadChanges(true);
    });

    expect(appCommandStore(filesPanelStore).getState().changes).toEqual([change]);
    expect(appCommandStore(filesPanelStore).getState().isLoadingChanges).toBe(false);
  });

  test("manual file tree load failure keeps the last successful tree and resets loading", async () => {
    const environment = createMockEnvironment({
      id: "env-local",
      projectId: "project-1",
      environmentType: "local",
      worktreePath: "/tmp/worktree",
      status: "stopped",
    });
    resetStores(environment);
    mockGetLocalFileTree.mockImplementation(() => Promise.reject(new Error("tree failed")));

    const { result } = renderHookInAppCommandScope(() => useFilesPanel());
    act(() => appCommandStore(filesPanelStore).getState().setFileTree(tree, "current-tree"));

    await act(async () => {
      await result.current.loadFileTree();
    });

    expect(appCommandStore(filesPanelStore).getState().fileTree).toEqual(tree);
    expect(appCommandStore(filesPanelStore).getState().isLoadingTree).toBe(false);
  });

  test("silent file tree load failure preserves the existing tree", async () => {
    const environment = createMockEnvironment({
      id: "env-local",
      projectId: "project-1",
      environmentType: "local",
      worktreePath: "/tmp/worktree",
      status: "stopped",
    });
    resetStores(environment);
    mockGetLocalFileTree.mockImplementation(() => Promise.reject(new Error("tree failed")));

    const { result } = renderHookInAppCommandScope(() => useFilesPanel());
    act(() => appCommandStore(filesPanelStore).setState({ fileTree: tree }));

    await act(async () => {
      await result.current.loadFileTree(true);
    });

    expect(appCommandStore(filesPanelStore).getState().fileTree).toEqual(tree);
    expect(appCommandStore(filesPanelStore).getState().isLoadingTree).toBe(false);
  });

  test("ignores stale snapshots and starts fresh loads after switching environments", async () => {
    const firstEnvironment = createMockEnvironment({
      id: "env-a",
      projectId: "project-1",
      environmentType: "containerized",
      containerId: "container-a",
      status: "running",
    });
    const secondEnvironment = createMockEnvironment({
      id: "env-b",
      projectId: "project-1",
      environmentType: "containerized",
      containerId: "container-b",
      status: "running",
    });
    const secondChange = { ...change, path: "src/Second.tsx", filename: "Second.tsx" };
    const secondTree: FileNode[] = [
      { name: "Second.tsx", path: "src/Second.tsx", isDirectory: false },
    ];
    let resolveFirstChanges: (changes: GitFileChange[]) => void = () => {};
    let resolveFirstTree: (tree: FileNode[]) => void = () => {};

    resetStores(firstEnvironment);
    appCommandStore(environmentStore).setState({
      environments: [firstEnvironment, secondEnvironment],
    });
    setFilesPanelTestState({ isOpen: true, activeTab: "all-files" });
    mockGetGitStatus.mockImplementation((containerId) =>
      containerId === "container-a"
        ? new Promise((resolve) => {
            resolveFirstChanges = resolve;
          })
        : Promise.resolve([secondChange]),
    );
    mockGetFileTree.mockImplementation((containerId) =>
      containerId === "container-a"
        ? new Promise((resolve) => {
            resolveFirstTree = resolve;
          })
        : Promise.resolve(secondTree),
    );

    const { result } = renderHookInAppCommandScope(() => useFilesPanel());

    await waitFor(() => {
      expect(mockGetGitStatus).toHaveBeenCalledWith("container-a", "develop", true);
      expect(mockGetFileTree).toHaveBeenCalledWith("container-a");
    });

    act(() => {
      appCommandStore(uiStore).setState({ selectedEnvironmentId: "env-b" });
    });

    await waitFor(() => {
      expect(mockGetGitStatus).toHaveBeenCalledWith("container-b", "develop", true);
      expect(mockGetFileTree).toHaveBeenCalledWith("container-b");
      expect(appCommandStore(filesPanelStore).getState().changes).toEqual([secondChange]);
      expect(appCommandStore(filesPanelStore).getState().fileTree).toEqual(secondTree);
      expect(result.current.environmentId).toBe("env-b");
    });

    await act(async () => {
      resolveFirstChanges([change]);
      resolveFirstTree(tree);
      await Promise.resolve();
    });

    expect(appCommandStore(filesPanelStore).getState().changes).toEqual([secondChange]);
    expect(appCommandStore(filesPanelStore).getState().fileTree).toEqual(secondTree);
  });

  test("waits for pre-mutation refreshes before publishing fresh post-mutation snapshots", async () => {
    const environment = createMockEnvironment({
      id: "env-container",
      projectId: "project-1",
      environmentType: "containerized",
      containerId: "container-1",
      status: "running",
    });
    const staleChange = { ...change, additions: 1 };
    const freshChange = { ...change, additions: 9 };
    const staleTree: FileNode[] = [{ name: "stale.ts", path: "stale.ts", isDirectory: false }];
    const freshTree: FileNode[] = [{ name: "fresh.ts", path: "fresh.ts", isDirectory: false }];
    let resolveStaleChanges: (changes: GitFileChange[]) => void = () => {};
    let resolveStaleTree: (nodes: FileNode[]) => void = () => {};
    let changesCallCount = 0;
    let treeCallCount = 0;
    resetStores(environment);
    mockGetGitStatus.mockImplementation(() => {
      changesCallCount += 1;
      return changesCallCount === 1
        ? new Promise((resolve) => {
            resolveStaleChanges = resolve;
          })
        : Promise.resolve([freshChange]);
    });
    mockGetFileTree.mockImplementation(() => {
      treeCallCount += 1;
      return treeCallCount === 1
        ? new Promise((resolve) => {
            resolveStaleTree = resolve;
          })
        : Promise.resolve(freshTree);
    });

    const { result } = renderHookInAppCommandScope(() => useFilesPanel());
    let preMutationRefresh: Promise<unknown>;
    act(() => {
      preMutationRefresh = Promise.all([
        result.current.loadChanges(true),
        result.current.loadFileTree(true),
      ]);
    });
    expect(mockGetGitStatus).toHaveBeenCalledTimes(1);
    expect(mockGetFileTree).toHaveBeenCalledTimes(1);

    let mutation: Promise<void>;
    act(() => {
      mutation = result.current.deleteFile("src/App.tsx");
    });
    await waitFor(() => expect(mockDeleteContainerFile).toHaveBeenCalledTimes(1));
    expect(mockGetGitStatus).toHaveBeenCalledTimes(1);
    expect(mockGetFileTree).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveStaleChanges([staleChange]);
      resolveStaleTree(staleTree);
      await Promise.all([preMutationRefresh, mutation]);
    });

    expect(mockGetGitStatus).toHaveBeenCalledTimes(2);
    expect(mockGetFileTree).toHaveBeenCalledTimes(2);
    expect(appCommandStore(filesPanelStore).getState().changes).toEqual([freshChange]);
    expect(appCommandStore(filesPanelStore).getState().fileTree).toEqual(freshTree);
  });

  test.each(["delete", "rename"] as const)(
    "does not refresh or overwrite the new environment after switching during a folder %s",
    async (operation) => {
      const firstEnvironment = createMockEnvironment({
        id: "env-a",
        projectId: "project-1",
        environmentType: "containerized",
        containerId: "container-a",
        status: "running",
      });
      const secondEnvironment = createMockEnvironment({
        id: "env-b",
        projectId: "project-1",
        environmentType: "containerized",
        containerId: "container-b",
        status: "running",
      });
      const secondChange = { ...change, path: "src/Second.tsx", filename: "Second.tsx" };
      const secondTree: FileNode[] = [
        { name: "Second.tsx", path: "src/Second.tsx", isDirectory: false },
      ];
      let resolveMutation: (path: string) => void = () => {};
      resetStores(firstEnvironment);
      appCommandStore(environmentStore).setState({
        environments: [firstEnvironment, secondEnvironment],
      });
      const mockMutation =
        operation === "rename" ? mockRenameContainerFile : mockDeleteContainerFile;
      mockMutation.mockImplementation(
        () =>
          new Promise((resolve) => {
            resolveMutation = resolve;
          }),
      );

      const { result } = renderHookInAppCommandScope(() => useFilesPanel());
      let mutation: Promise<void | string>;
      act(() => {
        mutation =
          operation === "rename"
            ? result.current.renameFile("src", "lib", { target: "folder" })
            : result.current.deleteFile("src", { target: "folder" });
      });
      await waitFor(() => expect(result.current.fileActionPending).toBe("src"));

      act(() => {
        appCommandStore(uiStore).setState({ selectedEnvironmentId: "env-b" });
      });
      await waitFor(() => expect(result.current.environmentId).toBe("env-b"));
      const pendingLoadToken = Symbol("env-b-load");
      act(() => {
        appCommandStore(filesPanelStore).setState({
          changes: [secondChange],
          fileTree: secondTree,
          expandedFolders: ["src"],
          fileSubtrees: { src: { children: secondTree, truncated: false } },
          fileSubtreeDigests: { src: "env-b-digest" },
          folderLoadTokens: new Map([["src/loading", pendingLoadToken]]),
          loadingFolders: ["src/loading"],
        });
      });

      await act(async () => {
        resolveMutation(operation === "rename" ? "lib" : "src");
        await mutation;
      });

      expect(mockGetGitStatus).not.toHaveBeenCalled();
      expect(mockGetFileTree).not.toHaveBeenCalled();
      expect(appCommandStore(filesPanelStore).getState().changes).toEqual([secondChange]);
      expect(appCommandStore(filesPanelStore).getState().fileTree).toEqual(secondTree);
      expect(appCommandStore(filesPanelStore).getState().expandedFolders).toEqual(["src"]);
      expect(appCommandStore(filesPanelStore).getState().fileSubtrees.src?.children).toEqual(
        secondTree,
      );
      expect(appCommandStore(filesPanelStore).getState().fileSubtreeDigests).toEqual({
        src: "env-b-digest",
      });
      expect(appCommandStore(filesPanelStore).getState().folderLoadTokens.get("src/loading")).toBe(
        pendingLoadToken,
      );
      expect(appCommandStore(filesPanelStore).getState().loadingFolders).toEqual(["src/loading"]);
      expect(result.current.fileActionPending).toBeNull();
    },
  );

  test("setting and clearing a comparison override retargets snapshots and file reverts", async () => {
    const created = "c".repeat(40);
    const advanced = "d".repeat(40);
    const chosen = "e".repeat(40);
    const environment = createMockEnvironment({
      id: "env-local",
      projectId: "project-1",
      environmentType: "local",
      worktreePath: "/tmp/worktree",
      status: "stopped",
      createdFromCommit: created,
      diffBaseline: { createdFromCommit: created, commit: advanced },
    });
    resetStores(environment);
    setFilesPanelTestState({ isOpen: true, activeTab: "changes" });
    const { result } = renderHookInAppCommandScope(() => useFilesPanel());
    await waitFor(() =>
      expect(appCommandStore(filesPanelStore).getState().targetBranch).toBe(advanced),
    );
    act(() =>
      appCommandStore(environmentStore)
        .getState()
        .updateEnvironment(environment.id, {
          diffBaseOverride: { ref: "refs/heads/main", commit: chosen },
        }),
    );
    await waitFor(() =>
      expect(mockGetLocalGitStatusSnapshot).toHaveBeenCalledWith(
        "/tmp/worktree",
        chosen,
        undefined,
      ),
    );
    await act(async () => {
      await result.current.revertFile("src/App.tsx");
    });
    expect(mockRevertLocalFile).toHaveBeenLastCalledWith(environment.id, "src/App.tsx", chosen);
    mockGetLocalGitStatusSnapshot.mockClear();
    act(() =>
      appCommandStore(environmentStore)
        .getState()
        .updateEnvironment(environment.id, { diffBaseOverride: null }),
    );
    await waitFor(() =>
      expect(appCommandStore(filesPanelStore).getState().targetBranch).toBe(advanced),
    );
    await waitFor(() =>
      expect(mockGetLocalGitStatusSnapshot).toHaveBeenCalledWith(
        "/tmp/worktree",
        advanced,
        expect.any(String),
      ),
    );
    await act(async () => {
      await result.current.revertFile("src/App.tsx");
    });
    expect(mockGetLocalGitStatus).toHaveBeenLastCalledWith("/tmp/worktree", advanced, true);
    expect(mockRevertLocalFile).toHaveBeenLastCalledWith(environment.id, "src/App.tsx", advanced);
  });

  test("reverts local files against the comparison ref and refreshes both snapshots", async () => {
    const environment = createMockEnvironment({
      id: "env-local",
      projectId: "project-1",
      environmentType: "local",
      worktreePath: "/tmp/worktree",
      status: "stopped",
      createdFromCommit: "abc123def456",
    });
    resetStores(environment);
    const { result } = renderHookInAppCommandScope(() => useFilesPanel());

    await act(async () => {
      await result.current.revertFile("src/App.tsx");
    });

    expect(mockRevertLocalFile).toHaveBeenCalledWith("env-local", "src/App.tsx", "abc123def456");
    expect(mockGetLocalGitStatus).toHaveBeenCalledWith("/tmp/worktree", "abc123def456", true);
    expect(mockGetLocalFileTree).toHaveBeenCalledWith("/tmp/worktree");
    expect(result.current.fileActionPending).toBeNull();
  });

  test("deletes container files and refreshes both snapshots", async () => {
    const environment = createMockEnvironment({
      id: "env-container",
      projectId: "project-1",
      environmentType: "containerized",
      containerId: "container-1",
      status: "running",
    });
    resetStores(environment);
    const { result } = renderHookInAppCommandScope(() => useFilesPanel());

    await act(async () => {
      await result.current.deleteFile("src/App.tsx");
    });

    expect(mockDeleteContainerFile).toHaveBeenCalledWith("env-container", "src/App.tsx");
    expect(mockGetGitStatus).toHaveBeenCalledWith("container-1", "develop", true);
    expect(mockGetFileTree).toHaveBeenCalledWith("container-1");
    expect(result.current.fileActionPending).toBeNull();
  });

  test("routes the other mutation variants through the selected environment", async () => {
    const containerEnvironment = createMockEnvironment({
      id: "env-container",
      projectId: "project-1",
      environmentType: "containerized",
      containerId: "container-1",
      status: "running",
    });
    resetStores(containerEnvironment);
    const { result, unmount } = renderHookInAppCommandScope(() => useFilesPanel());

    await act(async () => {
      await result.current.revertFile("src/App.tsx");
    });
    expect(mockRevertContainerFile).toHaveBeenCalledWith("env-container", "src/App.tsx", "develop");
    unmount();

    const localEnvironment = createMockEnvironment({
      id: "env-local",
      projectId: "project-1",
      environmentType: "local",
      worktreePath: "/tmp/worktree",
      status: "stopped",
    });
    resetStores(localEnvironment);
    const localHook = renderHookInAppCommandScope(() => useFilesPanel());
    await act(async () => {
      await localHook.result.current.deleteFile("src/App.tsx");
    });
    expect(mockDeleteLocalFile).toHaveBeenCalledWith("env-local", "src/App.tsx");
  });

  test("routes local and container moves and refreshes authoritative snapshots", async () => {
    const containerEnvironment = createMockEnvironment({
      id: "env-container",
      projectId: "project-1",
      environmentType: "containerized",
      containerId: "container-1",
      status: "running",
    });
    resetStores(containerEnvironment);
    const containerHook = renderHookInAppCommandScope(() => useFilesPanel());
    mockMoveContainerFile.mockResolvedValueOnce("App.tsx");
    await act(async () => {
      await containerHook.result.current.moveFile("src/App.tsx", ".");
    });
    expect(mockMoveContainerFile).toHaveBeenCalledWith("env-container", "src/App.tsx", ".");
    expect(mockGetGitStatus).toHaveBeenCalledWith("container-1", "develop", true);
    expect(mockGetFileTree).toHaveBeenCalledWith("container-1");
    expect(mockToastSuccess).toHaveBeenCalledWith("File moved", { description: "App.tsx" });
    expect(containerHook.result.current.fileActionPending).toBeNull();
    containerHook.unmount();

    const localEnvironment = createMockEnvironment({
      id: "env-local",
      projectId: "project-1",
      environmentType: "local",
      worktreePath: "/tmp/worktree",
      status: "stopped",
    });
    resetStores(localEnvironment);
    const localHook = renderHookInAppCommandScope(() => useFilesPanel());
    await act(async () => {
      await localHook.result.current.moveFile("src/App.tsx", "archive");
    });
    expect(mockMoveLocalFile).toHaveBeenCalledWith("env-local", "src/App.tsx", "archive");
    expect(mockGetLocalGitStatus).toHaveBeenCalledWith("/tmp/worktree", "develop", true);
    expect(mockGetLocalFileTree).toHaveBeenCalledWith("/tmp/worktree");
  });

  test("routes local and container folder creation and refreshes authoritative snapshots", async () => {
    const containerEnvironment = createMockEnvironment({
      id: "env-container",
      projectId: "project-1",
      environmentType: "containerized",
      containerId: "container-1",
      status: "running",
    });
    resetStores(containerEnvironment);
    const containerHook = renderHookInAppCommandScope(() => useFilesPanel());
    mockCreateContainerFolder.mockResolvedValueOnce("src/hooks");
    await act(async () => {
      await expect(containerHook.result.current.createFolder("src", "hooks")).resolves.toBe(
        "src/hooks",
      );
    });
    expect(mockCreateContainerFolder).toHaveBeenCalledWith("env-container", "src", "hooks");
    expect(mockGetGitStatus).toHaveBeenCalledWith("container-1", "develop", true);
    expect(mockGetFileTree).toHaveBeenCalledWith("container-1");
    expect(mockToastSuccess).toHaveBeenCalledWith("Folder created", { description: "src/hooks" });
    expect(containerHook.result.current.fileActionPending).toBeNull();
    containerHook.unmount();

    const localEnvironment = createMockEnvironment({
      id: "env-local",
      projectId: "project-1",
      environmentType: "local",
      worktreePath: "/tmp/worktree",
      status: "stopped",
    });
    resetStores(localEnvironment);
    const localHook = renderHookInAppCommandScope(() => useFilesPanel());
    await act(async () => {
      await localHook.result.current.createFolder(".", "docs");
    });
    expect(mockCreateLocalFolder).toHaveBeenCalledWith("env-local", ".", "docs");
    expect(mockGetLocalGitStatus).toHaveBeenCalledWith("/tmp/worktree", "develop", true);
    expect(mockGetLocalFileTree).toHaveBeenCalledWith("/tmp/worktree");
  });

  test("routes local and container file creation and refreshes authoritative snapshots", async () => {
    const containerEnvironment = createMockEnvironment({
      id: "env-container",
      projectId: "project-1",
      environmentType: "containerized",
      containerId: "container-1",
      status: "running",
    });
    resetStores(containerEnvironment);
    const containerHook = renderHookInAppCommandScope(() => useFilesPanel());
    mockCreateContainerFile.mockResolvedValueOnce("src/notes.md");
    await act(async () => {
      await expect(containerHook.result.current.createFile("src", "notes.md")).resolves.toBe(
        "src/notes.md",
      );
    });
    expect(mockCreateContainerFile).toHaveBeenCalledWith("env-container", "src", "notes.md");
    expect(mockCreateLocalFile).not.toHaveBeenCalled();
    expect(mockGetGitStatus).toHaveBeenCalledWith("container-1", "develop", true);
    expect(mockGetFileTree).toHaveBeenCalledWith("container-1");
    expect(mockToastSuccess).toHaveBeenCalledWith("File created", { description: "src/notes.md" });
    expect(containerHook.result.current.fileActionPending).toBeNull();
    containerHook.unmount();

    const localEnvironment = createMockEnvironment({
      id: "env-local",
      projectId: "project-1",
      environmentType: "local",
      worktreePath: "/tmp/worktree",
      status: "stopped",
    });
    resetStores(localEnvironment);
    const localHook = renderHookInAppCommandScope(() => useFilesPanel());
    await act(async () => {
      await localHook.result.current.createFile(".", "TODO.md");
    });
    expect(mockCreateLocalFile).toHaveBeenCalledWith("env-local", ".", "TODO.md");
    expect(mockGetLocalGitStatus).toHaveBeenCalledWith("/tmp/worktree", "develop", true);
    expect(mockGetLocalFileTree).toHaveBeenCalledWith("/tmp/worktree");

    mockCreateLocalFile.mockRejectedValueOnce(
      new Error("A file or folder already exists at TODO.md"),
    );
    await act(async () => {
      await expect(localHook.result.current.createFile(".", "TODO.md")).rejects.toThrow(
        "already exists",
      );
    });
    expect(mockToastError).toHaveBeenCalledWith("Failed to create file", {
      description: "A file or folder already exists at TODO.md",
    });
    expect(localHook.result.current.fileActionPending).toBeNull();
  });

  test("routes local and container renames and refreshes authoritative snapshots", async () => {
    const containerEnvironment = createMockEnvironment({
      id: "env-container",
      projectId: "project-1",
      environmentType: "containerized",
      containerId: "container-1",
      status: "running",
    });
    resetStores(containerEnvironment);
    const containerHook = renderHookInAppCommandScope(() => useFilesPanel());
    await act(async () => {
      await expect(
        containerHook.result.current.renameFile("src/App.tsx", "Main.tsx"),
      ).resolves.toBe("src/Main.tsx");
    });
    expect(mockRenameContainerFile).toHaveBeenCalledWith(
      "env-container",
      "src/App.tsx",
      "Main.tsx",
      "file",
    );
    expect(mockGetGitStatus).toHaveBeenCalledWith("container-1", "develop", true);
    expect(mockGetFileTree).toHaveBeenCalledWith("container-1");
    expect(mockToastSuccess).toHaveBeenCalledWith("File renamed", { description: "src/Main.tsx" });
    expect(containerHook.result.current.fileActionPending).toBeNull();
    containerHook.unmount();

    const localEnvironment = createMockEnvironment({
      id: "env-local",
      projectId: "project-1",
      environmentType: "local",
      worktreePath: "/tmp/worktree",
      status: "stopped",
    });
    resetStores(localEnvironment);
    const localHook = renderHookInAppCommandScope(() => useFilesPanel());
    await act(async () => {
      await localHook.result.current.renameFile("README.md", "readme.md");
    });
    expect(mockRenameLocalFile).toHaveBeenCalledWith("env-local", "README.md", "readme.md", "file");
    expect(mockGetLocalGitStatus).toHaveBeenCalledWith("/tmp/worktree", "develop", true);
    expect(mockGetLocalFileTree).toHaveBeenCalledWith("/tmp/worktree");
  });

  test("refreshes snapshots after a failed rename and preserves the recovery error", async () => {
    const environment = createMockEnvironment({
      id: "env-container",
      projectId: "project-1",
      environmentType: "containerized",
      containerId: "container-1",
      status: "running",
    });
    resetStores(environment);
    let rejectRename: (error: Error) => void = () => {};
    mockRenameContainerFile.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejectRename = reject;
        }),
    );
    const { result } = renderHookInAppCommandScope(() => useFilesPanel());

    let mutation: Promise<string>;
    act(() => {
      mutation = result.current.renameFile("src/App.tsx", "Main.tsx");
    });
    await waitFor(() => expect(result.current.fileActionPending).toBe("src/App.tsx"));
    await act(async () => {
      rejectRename(new Error("Recover the original file from src/.recovery.rename"));
      await expect(mutation).rejects.toThrow("Recover the original file from src/.recovery.rename");
    });
    expect(result.current.fileActionPending).toBeNull();
    expect(mockGetGitStatus).toHaveBeenCalledWith("container-1", "develop", true);
    expect(mockGetFileTree).toHaveBeenCalledWith("container-1");
    expect(mockToastError).toHaveBeenCalledWith("Failed to rename file", {
      description: "Recover the original file from src/.recovery.rename",
    });
  });

  test("clears create-folder pending state after failure and does not refresh stale data", async () => {
    const environment = createMockEnvironment({
      id: "env-container",
      projectId: "project-1",
      environmentType: "containerized",
      containerId: "container-1",
      status: "running",
    });
    resetStores(environment);
    let rejectCreate: (error: Error) => void = () => {};
    mockCreateContainerFolder.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejectCreate = reject;
        }),
    );
    const { result } = renderHookInAppCommandScope(() => useFilesPanel());

    let mutation: Promise<string>;
    act(() => {
      mutation = result.current.createFolder("src", "hooks");
    });
    await waitFor(() => expect(result.current.fileActionPending).toBe("src\0hooks"));
    await act(async () => {
      rejectCreate(new Error("mkdir failed"));
      await expect(mutation).rejects.toThrow("mkdir failed");
    });
    expect(result.current.fileActionPending).toBeNull();
    expect(mockGetGitStatus).not.toHaveBeenCalled();
    expect(mockGetFileTree).not.toHaveBeenCalled();
    expect(mockToastError).toHaveBeenCalledWith("Failed to create folder", {
      description: "mkdir failed",
    });
  });

  test("clears move pending state after failure and does not refresh stale data", async () => {
    const environment = createMockEnvironment({
      id: "env-container",
      projectId: "project-1",
      environmentType: "containerized",
      containerId: "container-1",
      status: "running",
    });
    resetStores(environment);
    let rejectMove: (error: Error) => void = () => {};
    mockMoveContainerFile.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejectMove = reject;
        }),
    );
    const { result } = renderHookInAppCommandScope(() => useFilesPanel());

    let mutation: Promise<void>;
    act(() => {
      mutation = result.current.moveFile("src/App.tsx", "archive");
    });
    await waitFor(() => expect(result.current.fileActionPending).toBe("src/App.tsx"));
    await act(async () => {
      rejectMove(new Error("move failed"));
      await expect(mutation).rejects.toThrow("move failed");
    });
    expect(result.current.fileActionPending).toBeNull();
    expect(mockGetGitStatus).not.toHaveBeenCalled();
    expect(mockGetFileTree).not.toHaveBeenCalled();
    expect(mockToastError).toHaveBeenCalledWith("Failed to move file", {
      description: "move failed",
    });
  });

  test("blocks moving files that are open in any pane", async () => {
    const environment = createMockEnvironment({
      id: "env-local",
      projectId: "project-1",
      environmentType: "local",
      worktreePath: "/tmp/worktree",
      status: "stopped",
    });
    resetStores(environment);
    appCommandStore(paneLayoutStore).setState({
      activeEnvironmentId: "env-local",
      environments: new Map([
        [
          "env-local",
          {
            containerId: null,
            activePaneId: "pane",
            root: {
              kind: "leaf",
              id: "pane",
              activeTabId: "file-tab",
              tabs: [
                {
                  id: "file-tab",
                  type: "file",
                  fileData: {
                    filePath: "src/App.tsx",
                    isLocalEnvironment: true,
                    worktreePath: "/tmp/worktree",
                  },
                },
              ],
            },
          },
        ],
      ]),
    });
    const { result } = renderHookInAppCommandScope(() => useFilesPanel());

    await expect(result.current.moveFile("src/App.tsx", "archive")).rejects.toThrow(
      "Close the file's editor tab before moving it",
    );
    expect(mockMoveLocalFile).not.toHaveBeenCalled();
    expect(mockToastError).toHaveBeenCalledWith("Cannot move an open file", {
      description: "Close the file's editor tab before moving it",
    });
    expect(result.current.fileActionPending).toBeNull();
  });

  test("blocks renaming a file that is open in any pane", async () => {
    const environment = createMockEnvironment({
      id: "env-local",
      projectId: "project-1",
      environmentType: "local",
      worktreePath: "/tmp/worktree",
      status: "stopped",
    });
    resetStores(environment);
    appCommandStore(paneLayoutStore).setState({
      activeEnvironmentId: "env-local",
      environments: new Map([
        [
          "env-local",
          {
            containerId: null,
            activePaneId: "pane",
            root: {
              kind: "leaf",
              id: "pane",
              activeTabId: "file-tab",
              tabs: [
                {
                  id: "file-tab",
                  type: "file",
                  fileData: {
                    filePath: "src/App.tsx",
                    isLocalEnvironment: true,
                    worktreePath: "/tmp/worktree",
                  },
                },
              ],
            },
          },
        ],
      ]),
    });
    const { result } = renderHookInAppCommandScope(() => useFilesPanel());

    await act(async () => {
      await expect(result.current.renameFile("src/App.tsx", "Main.tsx")).rejects.toThrow(
        "Close the file's editor tab before renaming it",
      );
    });
    expect(mockRenameLocalFile).not.toHaveBeenCalled();
    expect(mockToastError).toHaveBeenCalledWith("Failed to rename file", {
      description: "Close the file's editor tab before renaming it",
    });
    expect(result.current.fileActionPending).toBeNull();
  });

  test("blocks renaming a folder that holds a file open in any pane", async () => {
    const environment = createMockEnvironment({
      id: "env-local",
      projectId: "project-1",
      environmentType: "local",
      worktreePath: "/tmp/worktree",
      status: "stopped",
    });
    resetStores(environment);
    appCommandStore(paneLayoutStore).setState({
      activeEnvironmentId: "env-local",
      environments: new Map([
        [
          "env-local",
          {
            containerId: null,
            activePaneId: "pane",
            root: {
              kind: "leaf",
              id: "pane",
              activeTabId: "file-tab",
              tabs: [
                {
                  id: "file-tab",
                  type: "file",
                  fileData: {
                    filePath: "src/App.tsx",
                    isLocalEnvironment: true,
                    worktreePath: "/tmp/worktree",
                  },
                },
              ],
            },
          },
        ],
      ]),
    });
    const { result } = renderHookInAppCommandScope(() => useFilesPanel());

    await act(async () => {
      await expect(result.current.renameFile("src", "lib", { target: "folder" })).rejects.toThrow(
        "Close the editor tabs of files in this folder before renaming it",
      );
    });
    expect(mockRenameLocalFile).not.toHaveBeenCalled();
    expect(mockToastError).toHaveBeenCalledWith("Failed to rename folder", {
      description: "Close the editor tabs of files in this folder before renaming it",
    });
    expect(result.current.fileActionPending).toBeNull();
  });

  test.each(["local", "containerized"] as const)(
    "renames a %s folder and keeps its expanded branch open",
    async (environmentType) => {
      const environment = createMockEnvironment({
        id: "env-folder",
        projectId: "project-1",
        environmentType,
        worktreePath: "/tmp/worktree",
        containerId: "container-1",
        status: "running",
      });
      resetStores(environment);
      appCommandStore(filesPanelStore).setState({
        expandedFolders: ["src", "src/hooks", "srcs", "docs"],
      });
      const { result } = renderHookInAppCommandScope(() => useFilesPanel());

      await act(async () => {
        await expect(result.current.renameFile("src", "lib", { target: "folder" })).resolves.toBe(
          "lib",
        );
      });
      if (environmentType === "local") {
        expect(mockRenameLocalFile).toHaveBeenCalledWith("env-folder", "src", "lib", "folder");
        expect(mockGetLocalFileTree).toHaveBeenCalledWith("/tmp/worktree");
      } else {
        expect(mockRenameContainerFile).toHaveBeenCalledWith("env-folder", "src", "lib", "folder");
        expect(mockGetFileTree).toHaveBeenCalledWith("container-1");
      }
      expect(mockToastSuccess).toHaveBeenCalledWith("Folder renamed", { description: "lib" });
      expect([...appCommandStore(filesPanelStore).getState().expandedFolders].sort()).toEqual([
        "docs",
        "lib",
        "lib/hooks",
        "srcs",
      ]);
      expect(result.current.fileActionPending).toBeNull();
    },
  );

  test("keeps pending state while a mutation runs and clears it after failure", async () => {
    const environment = createMockEnvironment({
      id: "env-container",
      projectId: "project-1",
      environmentType: "containerized",
      containerId: "container-1",
      status: "running",
    });
    resetStores(environment);
    let rejectDelete: (error: Error) => void = () => {};
    mockDeleteContainerFile.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejectDelete = reject;
        }),
    );
    const { result } = renderHookInAppCommandScope(() => useFilesPanel());

    let mutation: Promise<void>;
    act(() => {
      mutation = result.current.deleteFile("src/App.tsx");
    });
    await waitFor(() => expect(result.current.fileActionPending).toBe("src/App.tsx"));

    await act(async () => {
      rejectDelete(new Error("delete failed"));
      await expect(mutation).rejects.toThrow("delete failed");
    });

    expect(result.current.fileActionPending).toBeNull();
    expect(mockGetGitStatus).not.toHaveBeenCalled();
    expect(mockGetFileTree).not.toHaveBeenCalled();
  });

  test("reports revert failures without refreshing stale snapshots", async () => {
    const environment = createMockEnvironment({
      id: "env-local",
      projectId: "project-1",
      environmentType: "local",
      worktreePath: "/tmp/worktree",
      status: "stopped",
    });
    resetStores(environment);
    mockRevertLocalFile.mockRejectedValue(new Error("revert failed"));
    const { result } = renderHookInAppCommandScope(() => useFilesPanel());

    await act(async () => {
      await expect(result.current.revertFile("src/App.tsx")).rejects.toThrow("revert failed");
    });

    expect(result.current.fileActionPending).toBeNull();
    expect(mockGetLocalGitStatus).not.toHaveBeenCalled();
    expect(mockGetLocalFileTree).not.toHaveBeenCalled();
  });

  test("rejects mutations when the selected environment is unavailable", async () => {
    resetStores();
    const { result } = renderHookInAppCommandScope(() => useFilesPanel());

    await expect(result.current.revertFile("src/App.tsx")).rejects.toThrow(
      "The selected environment is not available",
    );
    await expect(result.current.deleteFile("src/App.tsx")).rejects.toThrow(
      "The selected environment is not available",
    );
    await expect(result.current.moveFile("src/App.tsx", "archive")).rejects.toThrow(
      "The selected environment is not available",
    );
    await expect(result.current.renameFile("src/App.tsx", "Main.tsx")).rejects.toThrow(
      "The selected environment is not available",
    );
    await expect(result.current.createFolder("src", "hooks")).rejects.toThrow(
      "The selected environment is not available",
    );
    expect(mockRevertContainerFile).not.toHaveBeenCalled();
    expect(mockDeleteContainerFile).not.toHaveBeenCalled();
    expect(mockRenameContainerFile).not.toHaveBeenCalled();
    expect(mockCreateContainerFolder).not.toHaveBeenCalled();
  });

  test("deletes and moves multiple files with a single refresh", async () => {
    const environment = createMockEnvironment({
      id: "env-container",
      projectId: "project-1",
      environmentType: "containerized",
      containerId: "container-1",
      status: "running",
    });
    resetStores(environment);
    const { result } = renderHookInAppCommandScope(() => useFilesPanel());

    await act(async () => {
      await result.current.deleteFile(["src/App.tsx", "README.md"]);
    });
    expect(mockDeleteContainerFile).toHaveBeenCalledWith("env-container", "src/App.tsx");
    expect(mockDeleteContainerFile).toHaveBeenCalledWith("env-container", "README.md");
    expect(mockGetGitStatus).toHaveBeenCalled();
    expect(mockGetFileTree).toHaveBeenCalled();
    expect(mockToastSuccess).toHaveBeenCalledWith("Files deleted", { description: "2 files" });

    mockGetGitStatus.mockClear();
    mockGetFileTree.mockClear();
    mockMoveContainerFile.mockResolvedValueOnce("App.tsx");
    mockMoveContainerFile.mockResolvedValueOnce("README.md");
    await act(async () => {
      await result.current.moveFile(["src/App.tsx", "README.md"], "archive");
    });
    expect(mockMoveContainerFile).toHaveBeenCalledWith("env-container", "src/App.tsx", "archive");
    expect(mockMoveContainerFile).toHaveBeenCalledWith("env-container", "README.md", "archive");
    expect(mockGetGitStatus).toHaveBeenCalled();
    expect(mockGetFileTree).toHaveBeenCalled();
    expect(mockToastSuccess).toHaveBeenCalledWith("Files moved", { description: "2 files" });
  });

  test("deletes a folder with folder wording and forgets its expanded branch", async () => {
    const environment = createMockEnvironment({
      id: "env-container",
      projectId: "project-1",
      environmentType: "containerized",
      containerId: "container-1",
      status: "running",
    });
    resetStores(environment);
    appCommandStore(filesPanelStore).setState({ expandedFolders: ["src", "docs"] });
    const { result } = renderHookInAppCommandScope(() => useFilesPanel());

    await act(async () => {
      await result.current.deleteFile(["src"], { target: "folder" });
    });
    expect(mockDeleteContainerFile).toHaveBeenCalledWith("env-container", "src");
    expect(mockGetFileTree).toHaveBeenCalled();
    expect(mockToastSuccess).toHaveBeenCalledWith("Folder deleted", { description: "src" });
    expect(appCommandStore(filesPanelStore).getState().expandedFolders).toEqual(["docs"]);

    // Model an I/O failure after git rm: root and subtree snapshots still
    // contain a file which has already been removed from the workspace/index.
    const survivingTree: FileNode[] = [
      { name: "docs", path: "docs", isDirectory: true, truncated: true },
    ];
    const remaining = {
      children: [{ name: "vendor", path: "docs/vendor", isDirectory: true }],
      truncated: false,
    };
    appCommandStore(filesPanelStore).setState({
      fileTree: survivingTree,
      fileSubtrees: { docs: { children: tree, truncated: false } },
    });
    mockGetFileTree.mockResolvedValue(survivingTree);
    mockGetGitStatus.mockResolvedValue([{ ...change, status: "D" }]);
    mockGetFileSubtreeSnapshot.mockResolvedValue(snapshot(remaining));
    mockGetFileTree.mockClear();
    mockGetGitStatus.mockClear();
    mockDeleteContainerFile.mockRejectedValueOnce(
      new Error("docs was not fully deleted: it contains a nested Git repository"),
    );
    let failure: unknown;
    await act(async () => {
      await result.current.deleteFile(["docs"], { target: "folder" }).catch((error: unknown) => {
        failure = error;
      });
    });
    expect(failure).toBeInstanceOf(Error);
    expect(mockToastError).toHaveBeenCalledWith("Failed to delete folder", {
      description: "docs was not fully deleted: it contains a nested Git repository",
    });
    expect(mockGetFileTree).toHaveBeenCalled();
    expect(mockGetGitStatus).toHaveBeenCalled();
    expect(mockGetFileSubtreeSnapshot).toHaveBeenCalled();
    expect(appCommandStore(filesPanelStore).getState().fileTree).toEqual(survivingTree);
    expect(appCommandStore(filesPanelStore).getState().fileSubtrees.docs).toEqual(remaining);
    expect(appCommandStore(filesPanelStore).getState().changes[0]?.status).toBe("D");
    // The surviving folder keeps its expansion and failure remains visible.
    expect(appCommandStore(filesPanelStore).getState().expandedFolders).toEqual(["docs"]);
  });

  test("rejects a batch move whose sources share a basename before any backend call", async () => {
    const environment = createMockEnvironment({
      id: "env-container",
      projectId: "project-1",
      environmentType: "containerized",
      containerId: "container-1",
      status: "running",
    });
    resetStores(environment);
    const { result } = renderHookInAppCommandScope(() => useFilesPanel());

    await expect(
      result.current.moveFile(["src/notes.txt", "lib/notes.txt"], "archive"),
    ).rejects.toThrow("Two or more selected files would be moved to archive/notes.txt");

    expect(mockMoveContainerFile).not.toHaveBeenCalled();
    expect(mockToastError).toHaveBeenCalledWith("Cannot move files", {
      description:
        "Two or more selected files would be moved to archive/notes.txt. Rename or deselect one before moving.",
    });
    expect(result.current.fileActionPending).toBeNull();
  });

  test("rejects a batch move whose destination is another selected source", async () => {
    const environment = createMockEnvironment({
      id: "env-container",
      projectId: "project-1",
      environmentType: "containerized",
      containerId: "container-1",
      status: "running",
    });
    resetStores(environment);
    const { result } = renderHookInAppCommandScope(() => useFilesPanel());

    await expect(
      result.current.moveFile(["src/notes.txt", "archive/notes.txt"], "archive"),
    ).rejects.toThrow("archive/notes.txt");

    expect(mockMoveContainerFile).not.toHaveBeenCalled();
  });

  test("continues past a partial delete failure and reports the completed count", async () => {
    const environment = createMockEnvironment({
      id: "env-container",
      projectId: "project-1",
      environmentType: "containerized",
      containerId: "container-1",
      status: "running",
    });
    resetStores(environment);
    mockDeleteContainerFile.mockImplementation((_environmentId, filePath) =>
      filePath === "src/b.ts"
        ? Promise.reject(new Error("permission denied"))
        : Promise.resolve(filePath),
    );
    const { result } = renderHookInAppCommandScope(() => useFilesPanel());

    let caught: unknown;
    await act(async () => {
      try {
        await result.current.deleteFile(["src/a.ts", "src/b.ts", "src/c.ts"]);
      } catch (error) {
        caught = error;
      }
    });

    expect(mockDeleteContainerFile).toHaveBeenCalledTimes(3);
    expect(mockGetGitStatus).toHaveBeenCalled();
    expect(mockGetFileTree).toHaveBeenCalled();
    expect(mockToastError).toHaveBeenCalledWith("Failed to delete files", {
      description: "2 of 3 files were changed before the failure: permission denied",
    });
    expect(caught).toBeInstanceOf(FileBatchActionError);
    expect((caught as InstanceType<typeof FileBatchActionError>).remainingPaths).toEqual([
      "src/b.ts",
    ]);
    expect((caught as InstanceType<typeof FileBatchActionError>).completedPaths).toEqual([
      "src/a.ts",
      "src/c.ts",
    ]);
    expect(result.current.fileActionPending).toBeNull();
  });

  test("continues past a partial move failure and reports the completed count", async () => {
    const environment = createMockEnvironment({
      id: "env-container",
      projectId: "project-1",
      environmentType: "containerized",
      containerId: "container-1",
      status: "running",
    });
    resetStores(environment);
    mockMoveContainerFile.mockImplementation((_environmentId, sourcePath, destinationDirectory) =>
      sourcePath === "src/b.ts"
        ? Promise.reject(new Error("destination in use"))
        : Promise.resolve(`${destinationDirectory}/${sourcePath.split("/").at(-1)}`),
    );
    const { result } = renderHookInAppCommandScope(() => useFilesPanel());

    let caught: unknown;
    await act(async () => {
      try {
        await result.current.moveFile(["src/a.ts", "src/b.ts"], "archive");
      } catch (error) {
        caught = error;
      }
    });

    expect(mockMoveContainerFile).toHaveBeenCalledTimes(2);
    expect(mockToastError).toHaveBeenCalledWith("Failed to move files", {
      description: "1 of 2 files were changed before the failure: destination in use",
    });
    expect(caught).toBeInstanceOf(FileBatchActionError);
    expect((caught as InstanceType<typeof FileBatchActionError>).remainingPaths).toEqual([
      "src/b.ts",
    ]);
  });

  test("de-duplicates repeated paths and ignores empty batches", async () => {
    const environment = createMockEnvironment({
      id: "env-container",
      projectId: "project-1",
      environmentType: "containerized",
      containerId: "container-1",
      status: "running",
    });
    resetStores(environment);
    const { result } = renderHookInAppCommandScope(() => useFilesPanel());

    await act(async () => {
      await result.current.deleteFile([]);
      await result.current.moveFile([], "archive");
    });
    expect(mockDeleteContainerFile).not.toHaveBeenCalled();
    expect(mockMoveContainerFile).not.toHaveBeenCalled();

    await act(async () => {
      await result.current.deleteFile(["src/App.tsx", "src/App.tsx"]);
    });
    expect(mockDeleteContainerFile).toHaveBeenCalledTimes(1);

    await act(async () => {
      await result.current.moveFile(["src/App.tsx", "src/App.tsx"], "archive");
    });
    expect(mockMoveContainerFile).toHaveBeenCalledTimes(1);
  });

  test("blocks a multi-file move when more than one selected file is open", async () => {
    const environment = createMockEnvironment({
      id: "env-local",
      projectId: "project-1",
      environmentType: "local",
      worktreePath: "/tmp/worktree",
      status: "stopped",
    });
    resetStores(environment);
    appCommandStore(paneLayoutStore).setState({
      activeEnvironmentId: "env-local",
      environments: new Map([
        [
          "env-local",
          {
            containerId: null,
            activePaneId: "pane",
            root: {
              kind: "leaf",
              id: "pane",
              activeTabId: "file-tab",
              tabs: [
                {
                  id: "file-tab",
                  type: "file",
                  fileData: {
                    filePath: "src/App.tsx",
                    isLocalEnvironment: true,
                    worktreePath: "/tmp/worktree",
                  },
                },
                {
                  id: "file-tab-2",
                  type: "file",
                  fileData: {
                    filePath: "src/main.ts",
                    isLocalEnvironment: true,
                    worktreePath: "/tmp/worktree",
                  },
                },
              ],
            },
          },
        ],
      ]),
    });
    const { result } = renderHookInAppCommandScope(() => useFilesPanel());

    await expect(
      result.current.moveFile(["src/App.tsx", "src/main.ts"], "archive"),
    ).rejects.toThrow("Close the selected files' editor tabs before moving them");
    expect(mockMoveLocalFile).not.toHaveBeenCalled();
    expect(mockToastError).toHaveBeenCalledWith("Cannot move open files", {
      description: "Close the selected files' editor tabs before moving them",
    });
  });

  test("silent auto-refresh reloads the active tab without toggling loading state", async () => {
    // The 5 s auto-refresh is scheduled by the read coordinator.
    const { clock } = installFakeReadCoordinator();

    try {
      const environment = createMockEnvironment({
        id: "env-container",
        projectId: "project-1",
        environmentType: "containerized",
        containerId: "container-1",
        status: "running",
      });
      resetStores(environment);
      setFilesPanelTestState({ isOpen: true, activeTab: "changes" });
      mockGetGitStatus
        .mockImplementationOnce(() => Promise.resolve([]))
        .mockImplementationOnce(() => Promise.resolve([change]));

      const { unmount } = renderHookInAppCommandScope(() => useFilesPanel());

      await waitFor(() => {
        expect(mockGetGitStatus).toHaveBeenCalledTimes(1);
      });
      expect(clock.pending).toBe(1);

      await act(() => clock.advance(5_000));

      await waitFor(() => {
        expect(mockGetGitStatus).toHaveBeenCalledTimes(2);
        expect(appCommandStore(filesPanelStore).getState().changes).toEqual([change]);
      });
      expect(appCommandStore(filesPanelStore).getState().isLoadingChanges).toBe(false);

      unmount();
      expect(clock.pending).toBe(0);
    } finally {
      resetReadCoordinatorForTests();
    }
  });

  test("silent auto-refresh publishes directories beyond the combined request cap", async () => {
    const { clock } = installFakeReadCoordinator();
    try {
      resetStores(
        createMockEnvironment({
          id: "env-container",
          projectId: "project-1",
          environmentType: "containerized",
          containerId: "container-1",
          status: "running",
        }),
      );
      const paths = Array.from(
        { length: MAX_FILES_PANEL_DIRECTORIES + 1 },
        (_, index) => `dir-${String(index).padStart(4, "0")}`,
      );
      const last = paths.at(-1)!;
      const boundedTree = paths.map((path) => ({
        name: path,
        path,
        isDirectory: true,
        truncated: true,
      }));
      mockGetFileTreeSnapshot.mockResolvedValue(snapshot(boundedTree));
      setFilesPanelTestState({ isOpen: true, activeTab: "all-files" });
      renderHookInAppCommandScope(() => useFilesPanel());
      const store = appCommandStore(filesPanelStore);
      await waitFor(() => expect(store.getState().fileTree).toEqual(boundedTree));
      act(() =>
        store.setState({
          expandedFolders: paths,
          fileSubtrees: Object.fromEntries(
            paths.map((path) => [path, { children: [], truncated: false }]),
          ),
        }),
      );
      const updated = {
        children: [{ name: "new.ts", path: `${last}/new.ts`, isDirectory: false }],
        truncated: false,
      };
      mockGetFileSubtreeSnapshot.mockImplementation(async (_container, directory) =>
        directory === last ? snapshot(updated) : { unchanged: true, digest: "unchanged" },
      );
      await act(() => clock.advance(5_000));
      await waitFor(() => expect(store.getState().fileSubtrees[last]).toEqual(updated));
      expect(mockGetFilesPanelSnapshot).not.toHaveBeenCalled();
    } finally {
      resetReadCoordinatorForTests();
    }
  });

  test.each(["unsupported", "combined", "failed"] as const)(
    "silent auto-refresh reloads changes and tree on the all-files tab (%s)",
    async (mode) => {
      const { clock } = installFakeReadCoordinator();

      try {
        const environment = createMockEnvironment({
          id: "env-container",
          projectId: "project-1",
          environmentType: "containerized",
          containerId: "container-1",
          status: "running",
        });
        const refreshedChange = { ...change, additions: 12 };
        const refreshedTree: FileNode[] = [
          {
            name: "updated.ts",
            path: "src/updated.ts",
            isDirectory: false,
          },
        ];
        resetStores(environment);
        setFilesPanelTestState({ isOpen: true, activeTab: "all-files" });
        const pending =
          Promise.withResolvers<Awaited<ReturnType<typeof mockGetFilesPanelSnapshot>>>();
        if (mode === "combined") mockGetFilesPanelSnapshot.mockReturnValueOnce(pending.promise);
        if (mode === "failed") mockGetFilesPanelSnapshot.mockRejectedValue(new Error("git failed"));
        mockGetGitStatus
          .mockImplementationOnce(() => Promise.resolve([]))
          .mockImplementationOnce(() => Promise.resolve([refreshedChange]));
        mockGetFileTree
          .mockImplementationOnce(() => Promise.resolve([]))
          .mockImplementationOnce(() => Promise.resolve(refreshedTree));

        renderHookInAppCommandScope(() => useFilesPanel());
        await waitFor(() => {
          expect(mockGetGitStatus).toHaveBeenCalledTimes(1);
          expect(mockGetFileTree).toHaveBeenCalledTimes(1);
          expect(appCommandStore(filesPanelStore).getState().isLoadingChanges).toBe(false);
          expect(appCommandStore(filesPanelStore).getState().isLoadingTree).toBe(false);
        });

        if (mode === "failed") {
          mockGetGitStatusSnapshot.mockRejectedValue(new Error("git failed"));
        }
        await act(() => clock.advance(5_000));

        if (mode === "combined") {
          expect(mockGetFilesPanelSnapshot).toHaveBeenCalledTimes(1);
          act(() => setFilesPanelTestState({ activeTab: "changes" }));
          act(() => setFilesPanelTestState({ activeTab: "all-files" }));
          expect(appCommandStore(filesPanelStore).getState().isLoadingTree).toBe(true);
          await act(async () => {
            pending.resolve({
              status: "changed",
              digest: "combined",
              tree: { value: refreshedTree, digest: "tree" },
              changes: { value: [refreshedChange], digest: "changes" },
            });
          });
        }

        await waitFor(() => {
          expect(appCommandStore(filesPanelStore).getState().fileTree).toEqual(refreshedTree);
          expect(appCommandStore(filesPanelStore).getState().changes).toEqual(
            mode === "failed" ? [] : [refreshedChange],
          );
        });
        expect(mockGetFileTree).toHaveBeenCalledTimes(mode === "combined" ? 1 : 2);
        if (mode === "failed") {
          mockGetFileTree.mockResolvedValueOnce(tree);
          await act(() => clock.advance(5_000));
          await waitFor(() =>
            expect(appCommandStore(filesPanelStore).getState().fileTree).toEqual(tree),
          );
          expect(mockGetFilesPanelSnapshot).toHaveBeenCalledTimes(2);
        }
        expect(appCommandStore(filesPanelStore).getState().isLoadingChanges).toBe(false);
        expect(appCommandStore(filesPanelStore).getState().isLoadingTree).toBe(false);
      } finally {
        resetReadCoordinatorForTests();
      }
    },
  );
});
