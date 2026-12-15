import { appCommandScope } from "@/lib/node-scope-slots";
import { stopWatchingSetups } from "@/components/kanban/kanban-build-start";
import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import type { NodeSummary } from "@orkestrator/protocol/node-summaries";
import type { NodeStatus } from "@orkestrator/protocol/command-nodes";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { appCommandStore } from "../../../apps/web/src/test/app-command-store";
import type { KanbanTask } from "@/stores/kanbanStore";
import { portalStore } from "@/lib/portal/portal-store";
import { mockToastError } from "../../mocks/sonner";

/**
 * The ticket dialog's Machine choice reaches the build: both launchers (an
 * existing ticket's and create-and-build) get the machines the real
 * repository match finds, and a pick on another machine is what `startBuild`
 * receives. The launcher's own behaviour is covered beside it
 * (`BuildLaunchDialog.machines.test.tsx`).
 */

type StartBuild = ReturnType<typeof realUseBuildPipeline.useBuildPipeline>["startBuild"];
const startBuildMock = mock(
  async (..._args: Parameters<StartBuild>): Promise<string | undefined> => "pipeline-1",
);
const addTaskMock = mock(
  async (_projectId: string, _title: string, _description: string): Promise<string | undefined> =>
    "task-created",
);

import * as realUseBuildPipeline from "@/hooks/useBuildPipeline";
import * as realBackend from "@/lib/backend";
const realUseBuildPipelineSnapshot = { ...realUseBuildPipeline };
const realBackendSnapshot = { ...realBackend };

mock.module("@/hooks/useBuildPipeline", () => ({
  ...realUseBuildPipelineSnapshot,
  useBuildPipeline: () => ({ startBuild: startBuildMock, navigateToBuild: mock(() => {}) }),
}));
type TicketSnapshot = Awaited<ReturnType<typeof realBackend.getTicketOperation>>;
const unknownKey: TicketSnapshot = {
  installationId: "owner",
  namespace: "current",
  operation: null,
};
const savedTicket: TicketSnapshot = {
  installationId: "owner",
  namespace: "current",
  operation: {
    operationId: "op-1",
    revision: 1,
    stage: "done",
    state: "succeeded",
    ticketId: "task-created",
    ticketRevision: "2026-12-13T00:00:00.000Z",
    setup: "none",
    actions: [],
  },
};
const getTicketOperationMock = mock(async (_input: unknown) => unknownKey);
const createCompleteTicketMock = mock(async (_input: unknown) => savedTicket);
const deleteComposeDraftMock = mock(async (_draftKey: string) => {});
mock.module("@/lib/backend", () => ({
  ...realBackendSnapshot,
  getKanbanImageData: mock(async () => ""),
  getEnvironmentHead: mock(async () => null),
  getCachedOpenCodeModelCatalog: mock(async () => null),
  getComposeDraft: mock(async () => null),
  saveComposeDraft: mock(async () => ({ revision: 1 })),
  getTicketOperation: getTicketOperationMock,
  createCompleteTicket: createCompleteTicketMock,
  getKanbanTask: mock(async () => makeTask({ id: "task-created", title: "New ticket" })),
  deleteComposeDraft: deleteComposeDraftMock,
}));

const { KanbanTaskDialog } = await import("@/components/kanban/KanbanTaskDialog");
const { kanbanStore } = await import("@/stores/kanbanStore");
const { configStore } = await import("@/stores/configStore");
const initialConfig = appCommandStore(configStore).getState().config;
const { projectStore } = await import("@/stores/projectStore");

const initialKanbanState = appCommandStore(kanbanStore).getState();
const initialProjectState = appCommandStore(projectStore).getState();
const initialPortal = portalStore.store.getState();
const routed = spyOn(portalStore, "invokeOnNode");

/** Another machine holding the same repository, with a checkout there. */
const BUILDER: NodeSummary = {
  nodeId: "node-builder",
  available: true,
  view: { displayName: "Builder" },
  projects: [
    {
      ref: { backendId: "node-builder", projectId: "builder-web" },
      key: "node-builder:builder-web",
      name: "web",
      order: 0,
      repositoryHint: "github.com/acme/web",
      pathName: "web",
    },
  ],
  environments: [],
} as unknown as NodeSummary;

function makeTask(overrides: Partial<KanbanTask> = {}): KanbanTask {
  return {
    id: "task-1",
    projectId: "project-1",
    title: "Existing task",
    description: "A description",
    acceptanceCriteria: "Some criteria",
    kind: "feature",
    sections: {
      summary: "A description",
      acceptanceCriteria: [{ id: "ac-1", text: "Some criteria" }],
    },
    status: "backlog",
    order: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    comments: [],
    images: [],
    prUrl: null,
    ...overrides,
  } as KanbanTask;
}

/** Opens the launcher, picks Builder, waits for its Docker answer, starts in a container. */
async function launchOnBuilder() {
  fireEvent.click(screen.getByRole("button", { name: "Build…" }));
  fireEvent.click(screen.getByRole("combobox", { name: "Machine" }));
  fireEvent.click(await screen.findByRole("option", { name: /Builder/ }));
  const container = () =>
    within(screen.getByRole("radiogroup", { name: "Where it runs" })).getByRole("radio", {
      name: /^Container/,
    }) as HTMLInputElement;
  await waitFor(() => expect(container().disabled).toBe(false));
  fireEvent.click(container());
  fireEvent.click(screen.getByRole("button", { name: "Start build" }));
}

const builderChoice = {
  machine: "node-builder",
  nodeId: "node-builder",
  projectId: "builder-web",
  name: "Builder",
};

test.each(["restricted", "full"] as const)(
  "Kanban opens and submits its saved %s network choice",
  async (mode) => {
    appCommandStore(configStore).setState({
      config: {
        ...initialConfig,
        repositories: {
          ...initialConfig.repositories,
          "project-1": {
            defaultBranch: "main",
            prBaseBranch: "main",
            lastBuildNetworkAccessMode: mode,
          },
        },
      },
    });
    renderInAppCommandScope(<KanbanTaskDialog task={makeTask()} open onOpenChange={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Build…" }));
    fireEvent.click(
      within(screen.getByRole("radiogroup", { name: "Where it runs" })).getByRole("radio", {
        name: /^Container/,
      }),
    );
    const network = screen.getByRole("radiogroup", { name: "Network access" });
    expect(
      (
        within(network).getByRole("radio", {
          name: mode === "restricted" ? /Restricted/ : /Full access/,
        }) as HTMLInputElement
      ).checked,
    ).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Start build" }));
    await waitFor(() =>
      expect(startBuildMock).toHaveBeenCalledWith(
        expect.anything(),
        "containerized",
        expect.anything(),
        expect.objectContaining({ networkAccessMode: mode }),
      ),
    );
  },
);

beforeEach(() => {
  cleanup();
  appCommandStore(configStore).setState({ config: initialConfig });
  startBuildMock.mockReset();
  startBuildMock.mockResolvedValue("pipeline-1");
  getTicketOperationMock.mockReset();
  getTicketOperationMock.mockResolvedValue(unknownKey);
  createCompleteTicketMock.mockClear();
  deleteComposeDraftMock.mockClear();
  mockToastError.mockClear();
  addTaskMock.mockClear();
  routed.mockReset();
  routed.mockImplementation((async (_nodeId: unknown, command: string) =>
    command === "get_ticket_operation"
      ? { installationId: "builder", namespace: "window", operation: null }
      : command === "check_docker"
        ? { available: true }
        : command === "get_config"
          ? { repositories: {} }
          : undefined) as unknown as typeof portalStore.invokeOnNode);
  portalStore.store.setState({ nodes: [BUILDER] });
  appCommandStore(projectStore).setState({
    projects: [
      {
        id: "project-1",
        name: "Web",
        gitUrl: "https://github.com/acme/web.git",
        localPath: "/work/web",
        addedAt: "2026-08-11T00:00:00.000Z",
        order: 0,
      },
    ],
  });
  appCommandStore(kanbanStore).setState({
    ...initialKanbanState,
    tasks: [],
    loadTasks: mock(async () => {}),
    addTask: addTaskMock,
    updateTask: mock(async () => true),
    addImage: mock(async () => true),
  });
});

afterEach(() => {
  stopWatchingSetups(appCommandScope());
  cleanup();
});

afterAll(() => {
  routed.mockRestore();
  portalStore.store.setState(initialPortal, true);
  appCommandStore(projectStore).setState(initialProjectState, true);
  appCommandStore(kanbanStore).setState(initialKanbanState, true);
  mock.module("@/hooks/useBuildPipeline", () => realUseBuildPipelineSnapshot);
  mock.module("@/lib/backend", () => realBackendSnapshot);
});

describe("KanbanTaskDialog machine choice", () => {
  test("an existing ticket's build goes to the picked machine", async () => {
    const task = makeTask();
    renderInAppCommandScope(<KanbanTaskDialog task={task} open onOpenChange={() => {}} />);
    await launchOnBuilder();

    await waitFor(() => expect(startBuildMock).toHaveBeenCalled());
    const [startedTask, environmentType, , options] = startBuildMock.mock.calls[0]!;
    expect(startedTask).toBe(task);
    expect(environmentType).toBe("containerized");
    expect(options?.machine).toEqual(builderChoice);
  });

  test("create-and-build sends the new ticket to the picked machine", async () => {
    const created = makeTask({ id: "task-created", title: "New ticket" });
    renderInAppCommandScope(
      <KanbanTaskDialog task={null} open onOpenChange={() => {}} createForProjectId="project-1" />,
    );
    fireEvent.change(screen.getByPlaceholderText("Task title..."), {
      target: { value: created.title },
    });
    await launchOnBuilder();

    await waitFor(() => expect(startBuildMock).toHaveBeenCalled());
    const [startedTask, environmentType, , options] = startBuildMock.mock.calls[0]!;
    expect(startedTask.id).toBe("task-created");
    expect(environmentType).toBe("containerized");
    expect(options).toMatchObject({
      destination: { installationId: "builder", namespace: "window" },
      revision: "2026-12-13T00:00:00.000Z",
    });
    expect(options?.machine).toEqual(builderChoice);
  });

  test.each([
    {
      name: "a lost launch acknowledgement",
      fail: () => undefined,
    },
    {
      name: "a destination that has not synced the ticket revision yet",
      fail: (onFailure?: (message: string) => void) => {
        onFailure?.("Ticket changed. Reload before building.");
        return undefined;
      },
    },
  ])(
    "create-and-build on a machine keeps the draft after $name and retries under the original key",
    async ({ fail }) => {
      startBuildMock.mockImplementationOnce(async (...[, , , options]: Parameters<StartBuild>) =>
        fail(options?.onFailure),
      );
      // The owner lookup finds no row for a fresh key; once created, the
      // ledger has the saved ticket under it.
      getTicketOperationMock.mockResolvedValueOnce(unknownKey).mockResolvedValue(savedTicket);
      const close = mock((_open: boolean) => {});
      renderInAppCommandScope(
        <KanbanTaskDialog task={null} open onOpenChange={close} createForProjectId="project-1" />,
      );
      fireEvent.change(screen.getByPlaceholderText("Task title..."), {
        target: { value: "New ticket" },
      });
      await launchOnBuilder();

      await waitFor(() =>
        expect(mockToastError).toHaveBeenCalledWith(
          "Task saved. Retry the build with the same settings to start it.",
        ),
      );
      expect(close).not.toHaveBeenCalled();
      expect(deleteComposeDraftMock).not.toHaveBeenCalled();
      expect((screen.getByPlaceholderText("Task title...") as HTMLInputElement).value).toBe(
        "New ticket",
      );

      await launchOnBuilder();
      await waitFor(() => expect(close).toHaveBeenCalledWith(false));
      expect(createCompleteTicketMock).toHaveBeenCalledTimes(1);
      expect(startBuildMock).toHaveBeenCalledTimes(2);
      const [first, second] = startBuildMock.mock.calls.map((call) => call[3]);
      expect(second?.requestId).toBe(first?.requestId);
      expect(second).toMatchObject({
        destination: { installationId: "builder", namespace: "window" },
        revision: "2026-12-13T00:00:00.000Z",
        machine: builderChoice,
      });
      expect(first?.destination).toEqual(second?.destination);
      expect(deleteComposeDraftMock).toHaveBeenCalledTimes(1);
    },
  );

  test("create-and-build in a window connected directly to a leaf saves first, then launches through the leaf", async () => {
    // The window's own node is a leaf: it refuses a build in
    // `create_complete_ticket`, and relays the launch to its command node.
    portalStore.store.setState({ status: { mode: "leaf" } as NodeStatus });
    try {
      renderInAppCommandScope(
        <KanbanTaskDialog
          task={null}
          open
          onOpenChange={() => {}}
          createForProjectId="project-1"
        />,
      );
      fireEvent.change(screen.getByPlaceholderText("Task title..."), {
        target: { value: "New ticket" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Build…" }));
      fireEvent.click(screen.getByRole("button", { name: "Start build" }));

      await waitFor(() => expect(startBuildMock).toHaveBeenCalled());
      expect(createCompleteTicketMock).toHaveBeenCalledTimes(1);
      const created = createCompleteTicketMock.mock.calls[0]![0] as {
        build: unknown;
        requestId: string;
      };
      expect(created.build).toBeNull();
      const [startedTask, , , options] = startBuildMock.mock.calls[0]!;
      expect(startedTask.id).toBe("task-created");
      expect(options).toMatchObject({
        requestId: created.requestId,
        revision: "2026-12-13T00:00:00.000Z",
        destination: { installationId: "owner", namespace: "current" },
      });
      expect(options?.machine).toBeUndefined();
    } finally {
      portalStore.store.setState({ status: initialPortal.status });
    }
  });

  test("a build on this machine carries no machine", async () => {
    const task = makeTask();
    renderInAppCommandScope(<KanbanTaskDialog task={task} open onOpenChange={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Build…" }));
    expect(screen.getByRole("combobox", { name: "Machine" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Start build" }));

    await waitFor(() => expect(startBuildMock).toHaveBeenCalled());
    expect(startBuildMock.mock.calls[0]![3]?.machine).toBeUndefined();
  });
});
