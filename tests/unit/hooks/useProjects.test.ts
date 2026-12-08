import { afterAll, describe, test, expect, beforeEach, mock } from "bun:test";
import { act, waitFor } from "@testing-library/react";
import { renderHookInAppCommandScope } from "@/test/render-in-node-scope";
import { projectStore } from "../../../apps/web/src/stores/projectStore";
import type { Project } from "../../../apps/web/src/types";
import { createMockProject } from "../utils/testFactories";
import { mockToastError, mockToastSuccess } from "../../mocks/sonner";
import * as realResourceSync from "../../../apps/web/src/lib/resource-sync";

const realResourceSyncSnapshot = { ...realResourceSync };
type ResourceResyncHandler = Parameters<typeof realResourceSync.onResourceResync>[0];
const capturedResyncHandlers = new Set<ResourceResyncHandler>();

// Mock backend module BEFORE importing the hook
const mockGetProjects = mock<() => Promise<Project[]>>(() => Promise.resolve([]));
const mockAddProject = mock<
  (gitUrl: string, localPath?: string, cloneOnly?: boolean) => Promise<Project>
>((gitUrl) =>
  Promise.resolve(createMockProject({ id: "new-project-id", name: "test-repo", gitUrl })),
);
const mockCreateProjectFromScratch = mock<(localPath: string) => Promise<Project>>((localPath) =>
  Promise.resolve(
    createMockProject({
      id: "scratch-project-id",
      name: "scratch-repo",
      gitUrl: "git@github.com:test/scratch-repo.git",
      localPath,
    }),
  ),
);
const mockRemoveProject = mock<(projectId: string) => Promise<void>>(() => Promise.resolve());
const mockValidateGitUrl = mock<(url: string) => Promise<boolean>>(() => Promise.resolve(true));
const mockReorderProjects = mock<(projectIds: string[]) => Promise<Project[]>>(() =>
  Promise.resolve([]),
);
const mockArrangeProjectsByIntent = mock<(intent: unknown, preview: unknown) => Promise<Project[]>>(
  () => Promise.resolve([]),
);
const mockUpdateProject = mock<
  (projectId: string, updates: Partial<Pick<Project, "name" | "localPath">>) => Promise<Project>
>((projectId, updates) => Promise.resolve(createMockProject({ id: projectId, ...updates })));

mock.module("@/lib/backend", () => ({
  getProjects: mockGetProjects,
  // An answer that names no revision, as a node without conditional list
  // reads gives: every load reads the list in full (UI-performance item 2005).
  getProjectsConditional: async () => ({
    status: "changed" as const,
    rows: await mockGetProjects(),
    knowledge: null,
  }),
  addProject: mockAddProject,
  createProjectFromScratch: mockCreateProjectFromScratch,
  removeProject: mockRemoveProject,
  validateGitUrl: mockValidateGitUrl,
  reorderProjects: mockReorderProjects,
  arrangeProjectsByIntent: mockArrangeProjectsByIntent,
  updateProject: mockUpdateProject,
}));

mock.module("@/lib/resource-sync", () => ({
  ...realResourceSyncSnapshot,
  onResourceResync: (handler: ResourceResyncHandler) => {
    capturedResyncHandlers.add(handler);
    const unsubscribeReal = realResourceSyncSnapshot.onResourceResync(handler);
    return () => {
      capturedResyncHandlers.delete(handler);
      unsubscribeReal();
    };
  },
}));

// Import hook AFTER mocking
import { useProjects } from "../../../apps/web/src/hooks/useProjects";
import { appCommandStore } from "../../../apps/web/src/test/app-command-store";

const { dispatchResourceChange, requestResourceResync, resetResourceSync } =
  realResourceSyncSnapshot;

async function deliverResync(request: realResourceSync.ResourceResyncRequest): Promise<void> {
  await act(async () => {
    await Promise.all([...capturedResyncHandlers].map((handler) => handler(request)));
  });
}

describe("useProjects", () => {
  beforeEach(() => {
    resetResourceSync();
    capturedResyncHandlers.clear();
    // Reset store between tests
    appCommandStore(projectStore).setState({
      projects: [],
      isLoading: false,
      error: null,
    });

    // Reset mocks
    mockGetProjects.mockClear();
    mockAddProject.mockClear();
    mockCreateProjectFromScratch.mockClear();
    mockRemoveProject.mockClear();
    mockValidateGitUrl.mockClear();
    mockReorderProjects.mockClear();
    mockArrangeProjectsByIntent.mockClear();
    mockUpdateProject.mockClear();

    // Reset to default implementations
    mockGetProjects.mockImplementation(() => Promise.resolve([]));
    mockAddProject.mockImplementation((gitUrl: string) =>
      Promise.resolve(createMockProject({ id: "new-project-id", name: "test-repo", gitUrl })),
    );
    mockCreateProjectFromScratch.mockImplementation((localPath: string) =>
      Promise.resolve(
        createMockProject({
          id: "scratch-project-id",
          name: "scratch-repo",
          gitUrl: "git@github.com:test/scratch-repo.git",
          localPath,
        }),
      ),
    );
    mockRemoveProject.mockImplementation(() => Promise.resolve());
    mockValidateGitUrl.mockImplementation(() => Promise.resolve(true));
    mockReorderProjects.mockImplementation(() => Promise.resolve([]));
    mockArrangeProjectsByIntent.mockImplementation(() => Promise.resolve([]));
    mockUpdateProject.mockImplementation((projectId, updates) =>
      Promise.resolve(createMockProject({ id: projectId, ...updates })),
    );
  });

  afterAll(() => {
    mock.module("@/lib/resource-sync", () => realResourceSyncSnapshot);
  });

  test("returns initial state", async () => {
    const { result } = renderHookInAppCommandScope(() => useProjects());

    // Wait for initial load to complete
    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    expect(result.current.projects).toEqual([]);
    expect(result.current.error).toBeNull();
  });

  test("loads projects on mount", async () => {
    const mockProjects: Project[] = [
      createMockProject({
        id: "project-1",
        name: "repo-1",
        gitUrl: "git@github.com:test/repo1.git",
      }),
    ];
    mockGetProjects.mockImplementation(() => Promise.resolve(mockProjects));

    const { result } = renderHookInAppCommandScope(() => useProjects());

    await waitFor(() => {
      expect(result.current.projects).toHaveLength(1);
    });

    expect(mockGetProjects).toHaveBeenCalled();
    expect(result.current.projects[0]?.id).toBe("project-1");
  });

  test("addProject adds a project successfully", async () => {
    const { result } = renderHookInAppCommandScope(() => useProjects());

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    let addedProject: Project | undefined;
    await act(async () => {
      addedProject = await result.current.addProject("git@github.com:test/repo.git");
    });

    expect(mockAddProject).toHaveBeenCalledWith(
      "git@github.com:test/repo.git",
      undefined,
      undefined,
    );
    expect(addedProject?.id).toBe("new-project-id");
    expect(result.current.projects).toHaveLength(1);
    expect(result.current.error).toBeNull();
  });

  test("forwards clone-only intent to the backend and stores the resulting project", async () => {
    const { result } = renderHookInAppCommandScope(() => useProjects());
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    await act(async () => {
      await result.current.addProject("https://github.com/acme/api.git", "/code/api", true);
    });
    expect(mockAddProject).toHaveBeenCalledWith(
      "https://github.com/acme/api.git",
      "/code/api",
      true,
    );
    expect(result.current.projects).toHaveLength(1);
  });

  test("addProject sets error on failure", async () => {
    const expectedError = new Error("Failed to add");
    mockAddProject.mockImplementation(() => Promise.reject(expectedError));

    const { result } = renderHookInAppCommandScope(() => useProjects());

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    let thrownError: Error | undefined;
    try {
      await act(async () => {
        await result.current.addProject("git@github.com:test/repo.git");
      });
    } catch (error) {
      thrownError = error as Error;
    }

    // Verify the correct error was thrown
    expect(thrownError).toBeDefined();
    expect(thrownError?.message).toBe("Failed to add");

    // Verify error state is set
    expect(result.current.error).toBe("Failed to add");
    expect(result.current.projects).toHaveLength(0);
  });

  test("createProjectFromScratch exposes loading, stores the project, and reports success", async () => {
    let resolveCreation!: (project: Project) => void;
    mockCreateProjectFromScratch.mockImplementation(
      () =>
        new Promise<Project>((resolve) => {
          resolveCreation = resolve;
        }),
    );

    const { result } = renderHookInAppCommandScope(() => useProjects());
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    let creation!: Promise<Project>;
    act(() => {
      creation = result.current.createProjectFromScratch("  /repos/new-project  ");
    });

    expect(mockCreateProjectFromScratch).toHaveBeenCalledWith("  /repos/new-project  ");
    expect(result.current.isLoading).toBe(true);
    expect(result.current.error).toBeNull();

    const createdProject = createMockProject({
      id: "scratch-project-id",
      name: "scratch-repo",
      gitUrl: "git@github.com:test/scratch-repo.git",
      localPath: "/repos/new-project",
    });
    await act(async () => {
      resolveCreation(createdProject);
      expect(await creation).toEqual(createdProject);
    });

    expect(result.current.isLoading).toBe(false);
    expect(result.current.projects).toEqual([createdProject]);
    expect(mockToastSuccess).toHaveBeenCalledWith("Project created", {
      description: "scratch-repo",
    });
    expect(mockToastError).not.toHaveBeenCalled();
  });

  test("createProjectFromScratch preserves Error failures and reports them", async () => {
    mockCreateProjectFromScratch.mockRejectedValue(new Error("GitHub authentication failed"));
    const { result } = renderHookInAppCommandScope(() => useProjects());
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    let thrownError: Error | undefined;
    try {
      await act(async () => {
        await result.current.createProjectFromScratch("/repos/new-project");
      });
    } catch (error) {
      thrownError = error as Error;
    }

    expect(thrownError?.message).toBe("GitHub authentication failed");
    expect(result.current.isLoading).toBe(false);
    expect(result.current.error).toBe("GitHub authentication failed");
    expect(result.current.projects).toEqual([]);
    expect(mockToastError).toHaveBeenCalledWith("Failed to create project", {
      description: "GitHub authentication failed",
    });
    expect(mockToastSuccess).not.toHaveBeenCalled();
  });

  test("createProjectFromScratch normalizes non-Error failures", async () => {
    mockCreateProjectFromScratch.mockRejectedValue({ reason: "unavailable" });
    const { result } = renderHookInAppCommandScope(() => useProjects());
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    let thrownError: Error | undefined;
    try {
      await act(async () => {
        await result.current.createProjectFromScratch("/repos/new-project");
      });
    } catch (error) {
      thrownError = error as Error;
    }

    expect(thrownError?.message).toBe("Failed to create project");
    expect(result.current.error).toBe("Failed to create project");
    expect(mockToastError).toHaveBeenCalledWith("Failed to create project", {
      description: "Failed to create project",
    });
  });

  test("removeProject removes a project successfully", async () => {
    // Start with a project in the store
    const existingProject = createMockProject({
      id: "project-1",
      name: "repo-1",
      gitUrl: "git@github.com:test/repo1.git",
    });

    appCommandStore(projectStore).setState({
      projects: [existingProject],
      isLoading: false,
      error: null,
    });

    // Don't auto-load projects on this test
    mockGetProjects.mockImplementation(() => Promise.resolve([existingProject]));

    const { result } = renderHookInAppCommandScope(() => useProjects());

    // Wait for mount load to complete
    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    await act(async () => {
      await result.current.removeProject("project-1");
    });

    expect(mockRemoveProject).toHaveBeenCalledWith("project-1");
    expect(result.current.projects).toHaveLength(0);
    expect(result.current.error).toBeNull();
  });

  test("removeProject sets error on failure", async () => {
    const expectedError = new Error("Failed to remove");
    mockRemoveProject.mockImplementation(() => Promise.reject(expectedError));

    const existingProject = createMockProject({
      id: "project-1",
      name: "repo-1",
      gitUrl: "git@github.com:test/repo1.git",
    });

    appCommandStore(projectStore).setState({
      projects: [existingProject],
      isLoading: false,
      error: null,
    });

    mockGetProjects.mockImplementation(() => Promise.resolve([existingProject]));

    const { result } = renderHookInAppCommandScope(() => useProjects());

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    let thrownError: Error | undefined;
    try {
      await act(async () => {
        await result.current.removeProject("project-1");
      });
    } catch (error) {
      thrownError = error as Error;
    }

    // Verify the correct error was thrown
    expect(thrownError).toBeDefined();
    expect(thrownError?.message).toBe("Failed to remove");

    expect(result.current.error).toBe("Failed to remove");
    // Project should still be in the store since removal failed
    expect(result.current.projects).toHaveLength(1);
  });

  test("updateProject persists and updates the matching store entry", async () => {
    const existingProject = createMockProject({
      id: "project-1",
      name: "before",
      localPath: null,
      order: 0,
    });
    const updatedProject = { ...existingProject, name: "after", localPath: "/repos/after" };
    appCommandStore(projectStore).setState({ projects: [existingProject] });
    mockGetProjects.mockImplementation(() => Promise.resolve([existingProject]));
    mockUpdateProject.mockImplementation(() => Promise.resolve(updatedProject));

    const { result } = renderHookInAppCommandScope(() => useProjects());
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    let updated: Project | undefined;
    await act(async () => {
      updated = await result.current.updateProject({
        id: "project-1",
        name: "after",
        localPath: "/repos/after",
      });
    });

    expect(mockUpdateProject).toHaveBeenCalledWith("project-1", {
      name: "after",
      localPath: "/repos/after",
    });
    expect(updated).toEqual(updatedProject);
    expect(result.current.projects[0]).toEqual(updatedProject);
  });

  test("clearing an icon survives a resource snapshot begun before the update response", async () => {
    const original = createMockProject({ id: "project-1", icon: "data:image/png;base64,YQ==" });
    const { icon: _icon, ...cleared } = original;
    mockGetProjects.mockResolvedValue([original]);
    const { result } = renderHookInAppCommandScope(() => useProjects());
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    const update = Promise.withResolvers<Project>();
    const snapshot = Promise.withResolvers<Project[]>();
    mockUpdateProject.mockImplementationOnce(() => update.promise);
    mockGetProjects.mockImplementationOnce(() => snapshot.promise);
    let saving!: Promise<Project>;
    act(() => {
      saving = result.current.updateProject({ ...original, icon: null });
    });
    act(() => dispatchResourceChange({ resource: "project", id: original.id, revision: 1 }));
    await waitFor(() => expect(mockGetProjects).toHaveBeenCalledTimes(2));
    await act(async () => {
      update.resolve(cleared);
      await saving;
    });
    expect(mockUpdateProject).toHaveBeenCalledWith(
      original.id,
      expect.objectContaining({ icon: null }),
    );
    expect(result.current.projects[0]).toEqual(cleared);
    expect("icon" in result.current.projects[0]!).toBe(false);
    await act(async () => {
      snapshot.resolve([original]);
      await snapshot.promise;
    });
    expect(appCommandStore(projectStore).getState().projects[0]).toEqual(cleared);
  });

  test("updateProject forwards a changed Git URL", async () => {
    const existingProject = createMockProject({
      id: "project-1",
      name: "repo",
      gitUrl: "https://github.com/old-owner/repo.git",
      localPath: null,
      order: 0,
    });
    const updatedProject = { ...existingProject, gitUrl: "git@github.com:new-owner/repo.git" };
    appCommandStore(projectStore).setState({ projects: [existingProject] });
    mockGetProjects.mockImplementation(() => Promise.resolve([existingProject]));
    mockUpdateProject.mockImplementation(() => Promise.resolve(updatedProject));

    const { result } = renderHookInAppCommandScope(() => useProjects());
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    await act(async () => {
      await result.current.updateProject({
        id: "project-1",
        name: "repo",
        gitUrl: "git@github.com:new-owner/repo.git",
        localPath: null,
      });
    });

    expect(mockUpdateProject).toHaveBeenCalledWith("project-1", {
      name: "repo",
      gitUrl: "git@github.com:new-owner/repo.git",
      localPath: null,
    });
    expect(result.current.projects[0]?.gitUrl).toBe("git@github.com:new-owner/repo.git");
  });

  test("updateProject preserves the store entry and reports backend failures", async () => {
    const existingProject = createMockProject({ id: "project-1", name: "before", order: 0 });
    appCommandStore(projectStore).setState({ projects: [existingProject] });
    mockGetProjects.mockImplementation(() => Promise.resolve([existingProject]));
    mockUpdateProject.mockImplementation(() => Promise.reject(new Error("Update failed")));

    const { result } = renderHookInAppCommandScope(() => useProjects());
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    let thrownError: Error | undefined;
    try {
      await act(async () => {
        await result.current.updateProject({
          id: "project-1",
          name: "after",
          localPath: null,
        });
      });
    } catch (error) {
      thrownError = error as Error;
    }

    expect(thrownError?.message).toBe("Update failed");
    expect(result.current.error).toBe("Update failed");
    expect(result.current.projects[0]).toEqual(existingProject);
  });

  test("reorderProjects applies the backend-confirmed order", async () => {
    const first = createMockProject({ id: "first", name: "first", order: 0 });
    const second = createMockProject({ id: "second", name: "second", order: 1 });
    const confirmed = [
      { ...second, order: 0 },
      { ...first, order: 1 },
    ];
    appCommandStore(projectStore).setState({ projects: [first, second] });
    mockGetProjects.mockImplementation(() => Promise.resolve([first, second]));
    mockReorderProjects.mockImplementation(() => Promise.resolve(confirmed));

    const { result } = renderHookInAppCommandScope(() => useProjects());
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    await act(async () => {
      await result.current.reorderProjects(["second", "first"]);
    });

    expect(mockReorderProjects).toHaveBeenCalledWith(["second", "first"]);
    expect(result.current.projects).toEqual(confirmed);
  });

  test("reorderProjects reloads the authoritative order after failure", async () => {
    const first = createMockProject({ id: "first", name: "first", order: 0 });
    const second = createMockProject({ id: "second", name: "second", order: 1 });
    appCommandStore(projectStore).setState({ projects: [first, second] });
    mockGetProjects.mockImplementation(() => Promise.resolve([first, second]));
    mockReorderProjects.mockImplementation(() => Promise.reject(new Error("Reorder failed")));

    const { result } = renderHookInAppCommandScope(() => useProjects());
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    mockGetProjects.mockClear();

    let thrownError: Error | undefined;
    try {
      await act(async () => {
        await result.current.reorderProjects(["second", "first"]);
      });
    } catch (error) {
      thrownError = error as Error;
    }

    expect(thrownError?.message).toBe("Reorder failed");
    expect(mockGetProjects).toHaveBeenCalledTimes(1);
    expect(result.current.projects).toEqual([first, second]);
    expect(result.current.error).toBe("Reorder failed");
  });

  test("a gesture is previewed optimistically, then the backend's result replaces it", async () => {
    const first = createMockProject({ id: "first", name: "first", order: 0 });
    const second = createMockProject({ id: "second", name: "second", order: 1 });
    const confirmed = [
      { ...second, order: 0, folder: "Work" },
      { ...first, order: 1 },
    ];
    appCommandStore(projectStore).setState({ projects: [first, second] });
    mockGetProjects.mockImplementation(() => Promise.resolve([first, second]));
    let observedDuringRequest: Project[] = [];
    mockArrangeProjectsByIntent.mockImplementation(() => {
      observedDuringRequest = appCommandStore(projectStore).getState().projects;
      return Promise.resolve(confirmed);
    });

    const { result } = renderHookInAppCommandScope(() => useProjects());
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    const intent = { kind: "move", activeId: "second", overId: "first" } as const;
    appCommandStore(projectStore).setState({
      projects: [
        { ...first, folder: "Work" },
        { ...second, order: 1 },
      ],
    });
    await act(async () => {
      await result.current.arrangeProjectsByIntent(intent);
    });

    expect(mockArrangeProjectsByIntent).toHaveBeenCalledWith(intent);
    // The sidebar must not wait for the round trip to show the new tree.
    expect(observedDuringRequest.map(({ id, folder }) => ({ id, folder }))).toEqual([
      { id: "second", folder: "Work" },
      { id: "first", folder: "Work" },
    ]);
    expect(result.current.projects).toEqual(confirmed);
  });

  test("a gesture that changes nothing is not sent", async () => {
    const alpha = createMockProject({ id: "alpha", name: "Alpha", order: 0, folder: "Work" });
    const zulu = createMockProject({ id: "zulu", name: "Zulu", order: 1, folder: "Work" });
    appCommandStore(projectStore).setState({ projects: [alpha, zulu] });
    mockGetProjects.mockImplementation(() => Promise.resolve([alpha, zulu]));
    mockArrangeProjectsByIntent.mockClear();

    const { result } = renderHookInAppCommandScope(() => useProjects());
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    await act(async () => {
      // Already alphabetized.
      await result.current.arrangeProjectsByIntent({ kind: "sort-folder", folder: "Work" });
    });
    expect(mockArrangeProjectsByIntent).not.toHaveBeenCalled();
  });

  test("a failed gesture rolls back to the authoritative tree", async () => {
    const first = createMockProject({ id: "first", name: "first", order: 0 });
    const second = createMockProject({ id: "second", name: "second", order: 1 });
    appCommandStore(projectStore).setState({ projects: [first, second] });
    mockGetProjects.mockImplementation(() => Promise.resolve([first, second]));
    mockArrangeProjectsByIntent.mockImplementation(() =>
      Promise.reject(new Error("Arrange failed")),
    );

    const { result } = renderHookInAppCommandScope(() => useProjects());
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    mockGetProjects.mockClear();

    let thrownError: Error | undefined;
    try {
      await act(async () => {
        await result.current.arrangeProjectsByIntent({
          kind: "add-to-folder",
          projectId: "second",
          folder: "Work",
        });
      });
    } catch (error) {
      thrownError = error as Error;
    }

    expect(thrownError?.message).toBe("Arrange failed");
    expect(mockGetProjects).toHaveBeenCalledTimes(1);
    expect(result.current.projects).toEqual([first, second]);
    expect(result.current.error).toBe("Arrange failed");
  });

  test("a failed gesture names folders in its toast only when folders changed", async () => {
    const first = createMockProject({ id: "first", name: "first", order: 0 });
    const second = createMockProject({ id: "second", name: "second", order: 1 });
    appCommandStore(projectStore).setState({ projects: [first, second] });
    mockGetProjects.mockImplementation(() => Promise.resolve([first, second]));
    mockArrangeProjectsByIntent.mockImplementation(() =>
      Promise.reject(new Error("Arrange failed")),
    );

    const { result } = renderHookInAppCommandScope(() => useProjects());
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    // A folder-free arrangement is a plain reorder — the most common sidebar
    // drag — so it must not report a feature the user never touched.
    await act(async () => {
      await result.current
        .arrangeProjectsByIntent({ kind: "move", activeId: "second", overId: "first" })
        .catch(() => {});
    });
    expect(mockToastError.mock.calls.at(-1)?.[0]).toBe("Failed to reorder projects");

    await act(async () => {
      await result.current
        .arrangeProjectsByIntent({ kind: "add-to-folder", projectId: "second", folder: "Work" })
        .catch(() => {});
    });
    expect(mockToastError.mock.calls.at(-1)?.[0]).toBe("Failed to update project folders");
  });

  test("validateGitUrl returns true for valid URL", async () => {
    const { result } = renderHookInAppCommandScope(() => useProjects());

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    let isValid: boolean | undefined;
    await act(async () => {
      isValid = await result.current.validateGitUrl("git@github.com:test/repo.git");
    });

    expect(isValid).toBe(true);
    expect(mockValidateGitUrl).toHaveBeenCalledWith("git@github.com:test/repo.git");
  });

  test("validateGitUrl returns false for invalid URL", async () => {
    mockValidateGitUrl.mockImplementation(() => Promise.resolve(false));

    const { result } = renderHookInAppCommandScope(() => useProjects());

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    let isValid: boolean | undefined;
    await act(async () => {
      isValid = await result.current.validateGitUrl("not-a-url");
    });

    expect(isValid).toBe(false);
  });

  test("validateGitUrl returns false on error", async () => {
    mockValidateGitUrl.mockImplementation(() => Promise.reject(new Error("Network error")));

    const { result } = renderHookInAppCommandScope(() => useProjects());

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    let isValid: boolean | undefined;
    await act(async () => {
      isValid = await result.current.validateGitUrl("git@github.com:test/repo.git");
    });

    expect(isValid).toBe(false);
  });

  test("getProjectById returns the correct project", async () => {
    const project = createMockProject({
      id: "project-1",
      name: "repo-1",
      gitUrl: "git@github.com:test/repo1.git",
    });

    appCommandStore(projectStore).setState({
      projects: [project],
      isLoading: false,
      error: null,
    });

    mockGetProjects.mockImplementation(() => Promise.resolve([project]));

    const { result } = renderHookInAppCommandScope(() => useProjects());

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    const found = result.current.getProjectById("project-1");
    expect(found).toEqual(project);
  });

  test("getProjectById returns undefined for non-existent project", async () => {
    const { result } = renderHookInAppCommandScope(() => useProjects());

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    const found = result.current.getProjectById("non-existent");
    expect(found).toBeUndefined();
  });

  test("loadProjects can be called manually", async () => {
    const mockProjects: Project[] = [
      createMockProject({
        id: "project-1",
        name: "repo-1",
        gitUrl: "git@github.com:test/repo1.git",
      }),
    ];

    // Start with no projects
    mockGetProjects.mockImplementation(() => Promise.resolve([]));

    const { result } = renderHookInAppCommandScope(() => useProjects());

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    // Clear previous calls from mount
    mockGetProjects.mockClear();

    // Update mock to return projects
    mockGetProjects.mockImplementation(() => Promise.resolve(mockProjects));

    await act(async () => {
      await result.current.loadProjects();
    });

    expect(mockGetProjects).toHaveBeenCalled();
    expect(result.current.projects).toHaveLength(1);
  });

  test("handles load error gracefully", async () => {
    mockGetProjects.mockImplementation(() => Promise.reject(new Error("Network error")));

    const { result } = renderHookInAppCommandScope(() => useProjects());

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    expect(result.current.error).toBe("Network error");
    expect(result.current.projects).toEqual([]);
  });

  test("deduplicates concurrent mount loads and shares loading state", async () => {
    let resolveProjects!: (projects: Project[]) => void;
    mockGetProjects.mockImplementation(
      () =>
        new Promise<Project[]>((resolve) => {
          resolveProjects = resolve;
        }),
    );

    const first = renderHookInAppCommandScope(() => useProjects());
    const second = renderHookInAppCommandScope(() => useProjects());

    expect(mockGetProjects).toHaveBeenCalledTimes(1);
    expect(first.result.current.isLoading).toBe(true);
    expect(second.result.current.isLoading).toBe(true);

    await act(async () => {
      resolveProjects([createMockProject({ id: "shared-project", name: "shared", order: 0 })]);
    });

    expect(first.result.current.isLoading).toBe(false);
    expect(second.result.current.isLoading).toBe(false);
    expect(first.result.current.projects.map((project) => project.id)).toEqual(["shared-project"]);
  });

  test("shares load errors across concurrent hook instances", async () => {
    let rejectProjects!: (error: Error) => void;
    mockGetProjects.mockImplementation(
      () =>
        new Promise<Project[]>((_, reject) => {
          rejectProjects = reject;
        }),
    );

    const first = renderHookInAppCommandScope(() => useProjects());
    const second = renderHookInAppCommandScope(() => useProjects());

    expect(mockGetProjects).toHaveBeenCalledTimes(1);

    await act(async () => {
      rejectProjects(new Error("Shared load failed"));
    });

    expect(first.result.current.isLoading).toBe(false);
    expect(second.result.current.isLoading).toBe(false);
    expect(first.result.current.error).toBe("Shared load failed");
    expect(second.result.current.error).toBe("Shared load failed");
  });

  test("does not let a mount snapshot overwrite a completed add", async () => {
    let resolveSnapshot!: (projects: Project[]) => void;
    mockGetProjects.mockImplementation(
      () =>
        new Promise<Project[]>((resolve) => {
          resolveSnapshot = resolve;
        }),
    );

    const { result } = renderHookInAppCommandScope(() => useProjects());

    await act(async () => {
      await result.current.addProject("git@github.com:test/new.git");
    });
    expect(result.current.projects.map((project) => project.id)).toEqual(["new-project-id"]);

    await act(async () => {
      resolveSnapshot([]);
    });

    expect(result.current.projects.map((project) => project.id)).toEqual(["new-project-id"]);
  });

  test("does not let a mount snapshot overwrite a completed scratch creation", async () => {
    let resolveSnapshot!: (projects: Project[]) => void;
    mockGetProjects.mockImplementation(
      () =>
        new Promise<Project[]>((resolve) => {
          resolveSnapshot = resolve;
        }),
    );

    const { result } = renderHookInAppCommandScope(() => useProjects());

    await act(async () => {
      await result.current.createProjectFromScratch("/repos/scratch-repo");
    });
    expect(result.current.projects.map((project) => project.id)).toEqual(["scratch-project-id"]);

    await act(async () => {
      resolveSnapshot([]);
    });

    expect(result.current.projects.map((project) => project.id)).toEqual(["scratch-project-id"]);
  });

  test("ignores a failed load that became obsolete after scratch creation", async () => {
    let rejectSnapshot!: (error: Error) => void;
    mockGetProjects.mockImplementation(
      () =>
        new Promise<Project[]>((_, reject) => {
          rejectSnapshot = reject;
        }),
    );

    const { result } = renderHookInAppCommandScope(() => useProjects());

    await act(async () => {
      await result.current.createProjectFromScratch("/repos/scratch-repo");
    });
    expect(result.current.error).toBeNull();

    await act(async () => {
      rejectSnapshot(new Error("obsolete load failure"));
    });

    expect(result.current.error).toBeNull();
    expect(result.current.projects.map((project) => project.id)).toEqual(["scratch-project-id"]);
  });

  test("a post-mutation load supersedes an older in-flight snapshot", async () => {
    const resolvers: Array<(projects: Project[]) => void> = [];
    mockGetProjects.mockImplementation(
      () => new Promise<Project[]>((resolve) => resolvers.push(resolve)),
    );

    const { result } = renderHookInAppCommandScope(() => useProjects());
    expect(mockGetProjects).toHaveBeenCalledTimes(1);

    act(() => {
      appCommandStore(projectStore)
        .getState()
        .addProject(createMockProject({ id: "locally-added", name: "local", order: 0 }));
    });

    let replacementLoad!: Promise<void>;
    act(() => {
      replacementLoad = result.current.loadProjects();
    });
    expect(mockGetProjects).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolvers[0]?.([]);
      await Promise.resolve();
    });
    expect(result.current.isLoading).toBe(true);
    expect(result.current.projects.map((project) => project.id)).toEqual(["locally-added"]);

    await act(async () => {
      resolvers[1]?.([createMockProject({ id: "authoritative", name: "backend", order: 0 })]);
      await replacementLoad;
    });

    expect(result.current.isLoading).toBe(false);
    expect(result.current.projects.map((project) => project.id)).toEqual(["authoritative"]);
  });

  test("reloads projects when a project resource change is announced", async () => {
    const { result } = renderHookInAppCommandScope(() => useProjects());
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    mockGetProjects.mockClear();
    mockGetProjects.mockImplementation(() =>
      Promise.resolve([createMockProject({ id: "remote-project", name: "remote", order: 0 })]),
    );

    await act(async () => {
      dispatchResourceChange({
        resource: "project",
        id: "remote-project",
        revision: 1,
      });
      await new Promise((resolve) => setTimeout(resolve, 80));
    });

    expect(mockGetProjects).toHaveBeenCalledTimes(1);
    expect(result.current.projects.map(({ id }) => id)).toEqual(["remote-project"]);
  });

  test("reloads projects after reconnect or revision-gap recovery", async () => {
    const { result } = renderHookInAppCommandScope(() => useProjects());
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    mockGetProjects.mockClear();
    mockGetProjects.mockImplementation(() =>
      Promise.resolve([
        createMockProject({ id: "recovered-project", name: "recovered", order: 0 }),
      ]),
    );

    await act(async () => {
      requestResourceResync();
      await Promise.resolve();
    });

    expect(mockGetProjects).toHaveBeenCalledTimes(1);
    expect(result.current.projects.map(({ id }) => id)).toEqual(["recovered-project"]);
  });

  test("ignores manifest and irrelevant selective resync requests", async () => {
    const { result } = renderHookInAppCommandScope(() => useProjects());
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    mockGetProjects.mockClear();

    await deliverResync({
      resources: new Set(["project"]),
      reason: "manifest",
    });
    await deliverResync({
      resources: new Set(["environment"]),
      reason: "explicit",
    });

    expect(mockGetProjects).not.toHaveBeenCalled();
  });

  test("reloads projects for a relevant selective explicit resync request", async () => {
    const { result } = renderHookInAppCommandScope(() => useProjects());
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    mockGetProjects.mockClear();
    mockGetProjects.mockResolvedValue([
      createMockProject({ id: "selective-project", name: "selective", order: 0 }),
    ]);

    await deliverResync({
      resources: new Set(["project"]),
      reason: "explicit",
    });

    expect(mockGetProjects).toHaveBeenCalledTimes(1);
    expect(result.current.projects.map(({ id }) => id)).toEqual(["selective-project"]);
  });

  test("unsubscribes project change and recovery listeners on unmount", async () => {
    const hook = renderHookInAppCommandScope(() => useProjects());
    await waitFor(() => expect(hook.result.current.isLoading).toBe(false));
    mockGetProjects.mockClear();
    hook.unmount();

    requestResourceResync();
    dispatchResourceChange({ resource: "project", id: "project-1", revision: 1 });
    await new Promise((resolve) => setTimeout(resolve, 80));

    expect(mockGetProjects).not.toHaveBeenCalled();
  });
});
