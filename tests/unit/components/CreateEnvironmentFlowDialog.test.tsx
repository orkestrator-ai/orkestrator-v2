import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { createContext, useContext, useState, type ComponentProps } from "react";
import type { Environment } from "@/types";
import type { GitHubCredentialStatus } from "@/lib/backend";
import type { CreateFeatureBuildResult } from "@orkestrator/protocol/feature-build";
import { captureLogs } from "@orkestrator/protocol/testing/log-capture";
import { claudeOptionsStore } from "@/stores/claudeOptionsStore";
import { agentModelCatalogStore } from "@/stores/agentModelCatalogStore";
import { configStore } from "@/stores/configStore";
import { projectStore } from "@/stores/projectStore";
import { uiStore } from "@/stores/uiStore";
import { buildPipelineStore } from "@/stores/buildPipelineStore";
import { environmentStore } from "@/stores/environmentStore";
import { buildPipelineFixture } from "@/test/build-pipeline-fixture";
import { DockerAvailabilityProvider } from "@/contexts/DockerAvailabilityContext";
import { mockToastError, mockToastWarning } from "../../mocks/sonner";
import { consumeWindowStartupAgentActivation } from "@/lib/pane-selection-storage";

// Snapshot the real module before replacing it, and restore it afterwards, so
// other suites that need the genuine backend wrappers are unaffected.
import * as realBackend from "@/lib/backend";
const realBackendSnapshot = { ...realBackend };

const updateEnvironmentAgentSettingsMock = mock(
  async (environmentId: string, ...rest: unknown[]) =>
    ({ id: environmentId, interactionMode: rest[6] }) as Environment,
);
const getContainerGitHubCredentialStatusMock = mock(async (): Promise<GitHubCredentialStatus> => ({
  source: "host-cli",
  available: true,
}));
const createFeatureBuildMock = mock(
  async (..._args: unknown[]): Promise<CreateFeatureBuildResult> => ({
    taskId: "task-1",
    pipelineId: "pipeline-1",
    environmentId: "env-feature",
  }),
);
const getBuildPipelineConditionalMock = mock(async (..._args: unknown[]) => null);
const getEnvironmentMock = mock(
  async (environmentId: string): Promise<Environment | null> =>
    ({
      id: environmentId,
      projectId: "project-1",
      name: "feature-environment",
      branch: "feature-environment",
      status: "creating",
      createdAt: "2026-08-29T00:00:00.000Z",
      order: 0,
      environmentType: "containerized",
    }) as Environment,
);

mock.module("@/lib/backend", () => ({
  ...realBackendSnapshot,
  getContainerGitHubCredentialStatus: getContainerGitHubCredentialStatusMock,
  updateEnvironmentAgentSettings: updateEnvironmentAgentSettingsMock,
  createFeatureBuild: createFeatureBuildMock,
  getBuildPipelineConditional: getBuildPipelineConditionalMock,
  getEnvironment: getEnvironmentMock,
}));

// The flow creates, updates and starts through its node's `useEnvironmentActions`;
// each case supplies those operations.
import * as realHooks from "@/hooks";
const realHooksSnapshot = { ...realHooks };
type FlowOperations = Pick<
  ReturnType<typeof realHooks.useEnvironmentActions>,
  "createEnvironment" | "updateEnvironment" | "startEnvironment"
>;
const Operations = createContext<FlowOperations | null>(null);
mock.module("@/hooks", () => ({
  ...realHooksSnapshot,
  useEnvironmentActions: () => useContext(Operations),
}));

afterAll(() => {
  mock.module("@/lib/backend", () => realBackendSnapshot);
  mock.module("@/hooks", () => realHooksSnapshot);
});

const {
  CreateEnvironmentFlowDialog: FlowDialog,
  resolveEnvironmentAgentSettings,
  resolveEnvironmentAgentLaunchSettings,
  resolveEnvironmentCreateRequest,
} = await import("@/components/environments/CreateEnvironmentFlowDialog");
import type { ClaudeOptions } from "@/components/environments/CreateEnvironmentDialog";
import type { CreateEnvironmentLaunch } from "@/lib/backend/projects-environments";
import {
  isPendingEnvironmentId,
  PENDING_ENVIRONMENT_ID_PREFIX,
  resetEnvironmentCreateStoreForTests,
  useEnvironmentCreateStore,
} from "@/stores/environmentCreateStore";
import { PendingEnvironmentRows } from "@/components/sidebar/PendingEnvironmentRows";
import { useAppDialogStore } from "@/stores/appDialogStore";
import { appCommandStore } from "../../../apps/web/src/test/app-command-store";

function CreateEnvironmentFlowDialog({
  createEnvironment,
  updateEnvironment,
  startEnvironment,
  ...props
}: ComponentProps<typeof FlowDialog> & {
  createEnvironment: (...args: never[]) => Promise<Environment>;
  updateEnvironment: () => void;
  startEnvironment: (...args: never[]) => Promise<unknown>;
}) {
  const operations = {
    createEnvironment,
    updateEnvironment,
    startEnvironment,
  } as unknown as FlowOperations;
  return (
    <Operations.Provider value={operations}>
      <FlowDialog {...props} />
    </Operations.Provider>
  );
}

const baseOptions: ClaudeOptions = {
  environmentType: "containerized",
  environmentName: "",
  launchAgent: true,
  agentType: "claude",
  // The create dialog's own transient selection, which keeps a flat mode per
  // platform. Only the launching agent's is written to durable settings.
  claudeMode: "terminal",
  opencodeMode: "terminal",
  codexMode: "native",
  grokMode: "native",
  model: "default",
  initialPrompt: "",
  initialPromptAttachments: [],
  networkAccessMode: "restricted",
  portMappings: [],
};

afterEach(cleanup);

/**
 * Drive the real create dialog to submission and return what the flow sent:
 * the launch half of the agent settings goes with the create (ui-performance
 * 2006, FB-6), and the interaction mode follows in one agent-settings call. So
 * the durable launch intent is asserted end to end rather than only through
 * the pure helpers.
 */
async function submitCreateFlow(
  options: { turnOffLaunchAgent?: boolean; intent?: "Task" | "Interactive" } = {},
) {
  const created = { id: "env-created" } as Environment;
  const startEnvironment = mock(async () => {});
  const createEnvironment = mock(async (..._args: unknown[]) => created);
  renderInAppCommandScope(
    <CreateEnvironmentFlowDialog
      open
      onOpenChange={() => {}}
      projectId="project-1"
      createEnvironment={createEnvironment}
      updateEnvironment={() => {}}
      startEnvironment={startEnvironment}
    />,
  );

  if (options.turnOffLaunchAgent) {
    fireEvent.click(screen.getByLabelText("Launch agent"));
  }
  if (options.intent) {
    fireEvent.click(screen.getByRole("button", { name: options.intent }));
  }
  fireEvent.click(screen.getByRole("button", { name: "Create environment" }));

  await waitFor(() => expect(updateEnvironmentAgentSettingsMock).toHaveBeenCalled());
  await waitFor(() => expect(startEnvironment).toHaveBeenCalled());
  const update = updateEnvironmentAgentSettingsMock.mock.calls[0]!;
  // Agent defaults are saved with the create. Launch waits for the mode and attachments.
  expect(update[1]).toBeUndefined();
  return {
    environmentId: update[0],
    launch: createEnvironment.mock.calls[0]![10] as CreateEnvironmentLaunch,
    pendingAgentLaunch: update[2],
    initialAgentModel: update[3],
    initialReasoningEffort: update[4],
    interactionMode: update[7],
  };
}

describe("CreateEnvironmentFlowDialog", () => {
  beforeEach(() => {
    localStorage.clear();
    resetEnvironmentCreateStoreForTests();
    useAppDialogStore.setState({ request: null });
    updateEnvironmentAgentSettingsMock.mockClear();
    createFeatureBuildMock.mockClear();
    createFeatureBuildMock.mockResolvedValue({
      taskId: "task-1",
      pipelineId: "pipeline-1",
      environmentId: "env-feature",
    });
    getEnvironmentMock.mockClear();
    getContainerGitHubCredentialStatusMock.mockClear();
    getContainerGitHubCredentialStatusMock.mockResolvedValue({
      source: "host-cli",
      available: true,
    });
    appCommandStore(claudeOptionsStore).setState({ options: {} });
    appCommandStore(agentModelCatalogStore).setState({ claudeModels: [] });
    appCommandStore(buildPipelineStore).setState({
      pipelines: new Map(),
      buildEnvironmentIds: new Set(),
    });
    appCommandStore(environmentStore).setState({ environments: [] });
    appCommandStore(configStore).setState({
      config: structuredClone(appCommandStore(configStore).getInitialState().config),
      isLoading: false,
      error: null,
    });
    appCommandStore(projectStore).setState({
      projects: [
        {
          id: "project-1",
          name: "Project One",
          gitUrl: "https://example.test/project-one.git",
          localPath: "/work/project-one",
          addedAt: "2026-08-11T00:00:00.000Z",
          order: 0,
        },
      ],
    });
    appCommandStore(uiStore).setState({
      selectedProjectId: "project-previous",
      selectedEnvironmentId: "env-previous",
      collapsedProjects: ["project-1"],
    });
  });

  test("preserves a container default and reports a refused submit during the first Docker check", () => {
    const createEnvironment = mock(async () => ({ id: "env-new" }) as Environment);
    const flow = (ready: boolean) => (
      <DockerAvailabilityProvider available={ready} ready={ready}>
        <CreateEnvironmentFlowDialog
          open
          onOpenChange={() => {}}
          projectId="project-1"
          createEnvironment={createEnvironment}
          updateEnvironment={() => {}}
          startEnvironment={async () => {}}
        />
      </DockerAvailabilityProvider>
    );
    mockToastWarning.mockClear();
    const view = renderInAppCommandScope(flow(false));
    const container = () => screen.getByRole("button", { name: /Containerized/ });
    expect(container().getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByText("Docker is still being checked")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Create environment" }));
    expect(mockToastWarning).toHaveBeenCalledWith(
      "Docker is still being checked",
      expect.anything(),
    );
    expect(createEnvironment).not.toHaveBeenCalled();

    view.rerender(flow(true));
    expect(container().getAttribute("aria-pressed")).toBe("true");
    expect(screen.queryByText("Docker is still being checked") === null).toBe(true);
  });

  test("does not submit a forced local fallback for a remote-only project", async () => {
    appCommandStore(projectStore).setState({
      projects: [
        {
          id: "project-1",
          name: "Remote Only",
          gitUrl: "https://example.test/remote-only.git",
          localPath: null,
          addedAt: "2026-08-11T00:00:00.000Z",
          order: 0,
        },
      ],
    });
    const createEnvironment = mock(async () => ({ id: "env-impossible-local" }) as Environment);

    renderInAppCommandScope(
      <DockerAvailabilityProvider available={false}>
        <CreateEnvironmentFlowDialog
          open
          onOpenChange={() => {}}
          projectId="project-1"
          createEnvironment={createEnvironment}
          updateEnvironment={() => {}}
          startEnvironment={async () => {}}
        />
      </DockerAvailabilityProvider>,
    );

    expect(
      (screen.getByRole("button", { name: /Containerized/ }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect((screen.getByRole("button", { name: /Local/ }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    const submit = screen.getByRole("button", { name: "Create environment" });
    expect((submit as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(submit);
    expect(createEnvironment).not.toHaveBeenCalled();
  });

  /**
   * A plain container create no longer holds the form for the credential
   * check (ui-performance 2006, FB-6): the check runs beside the create, and
   * what it would have warned about is shown on the new environment's row.
   */
  test.each([
    {
      source: "host-cli" as const,
      title: "No GitHub CLI credentials found",
      description: /sign in to GitHub/i,
    },
    {
      source: "none" as const,
      title: "This container will have no GitHub access",
      description: /Containers get no GitHub credential unless you choose one/,
    },
    {
      source: "pat" as const,
      title: "No GitHub token configured",
      description: /no token is stored/i,
    },
  ])(
    "creates a container without $source access and warns on its row",
    async ({ source, title, description }) => {
      getContainerGitHubCredentialStatusMock.mockResolvedValueOnce({ source, available: false });
      const createEnvironment = mock(async () => ({ id: `env-no-${source}` }) as Environment);
      const onOpenChange = mock(() => {});

      renderInAppCommandScope(
        <CreateEnvironmentFlowDialog
          open
          onOpenChange={onOpenChange}
          projectId="project-1"
          createEnvironment={createEnvironment}
          updateEnvironment={() => {}}
          startEnvironment={async () => {}}
        />,
      );

      fireEvent.click(screen.getByRole("button", { name: "Create environment" }));

      await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
      await waitFor(() =>
        expect(useEnvironmentCreateStore.getState().notices.get(`env-no-${source}`)).toBeTruthy(),
      );
      const notice = useEnvironmentCreateStore.getState().notices.get(`env-no-${source}`)!;
      expect(notice.title).toBe(title);
      expect(notice.description).toMatch(description);
      expect(createEnvironment).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole("button", { name: "Create anyway" }) === null).toBe(true);
    },
  );

  test("warns on the row when credential status cannot be checked", async () => {
    getContainerGitHubCredentialStatusMock.mockRejectedValueOnce(
      new Error("credential service unavailable"),
    );
    const startEnvironment = mock(async () => {});
    renderInAppCommandScope(
      <CreateEnvironmentFlowDialog
        open
        onOpenChange={() => {}}
        projectId="project-1"
        createEnvironment={mock(async () => ({ id: "env-status-error" }) as Environment)}
        updateEnvironment={() => {}}
        startEnvironment={startEnvironment}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Create environment" }));

    await waitFor(() =>
      expect(useEnvironmentCreateStore.getState().notices.get("env-status-error")?.title).toBe(
        "GitHub credentials could not be verified",
      ),
    );
    expect(startEnvironment).toHaveBeenCalledTimes(1);
  });

  test("leaves no notice when the container has GitHub access", async () => {
    const startEnvironment = mock(async () => {});
    renderInAppCommandScope(
      <CreateEnvironmentFlowDialog
        open
        onOpenChange={() => {}}
        projectId="project-1"
        createEnvironment={mock(async () => ({ id: "env-with-access" }) as Environment)}
        updateEnvironment={() => {}}
        startEnvironment={startEnvironment}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Create environment" }));

    await waitFor(() => expect(startEnvironment).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(getContainerGitHubCredentialStatusMock).toHaveBeenCalledTimes(1));
    await act(async () => {
      await Promise.resolve();
    });
    expect(useEnvironmentCreateStore.getState().notices.size).toBe(0);
  });

  test("closes on submit and shows a Creating… row until the environment exists (FB-6)", async () => {
    let resolveCreate!: (environment: Environment) => void;
    const createEnvironment = mock(
      (..._args: unknown[]) =>
        new Promise<Environment>((resolve) => {
          resolveCreate = resolve;
        }),
    );
    const startEnvironment = mock(async (..._args: unknown[]) => {});
    const onOpenChange = mock(() => {});
    renderInAppCommandScope(
      <CreateEnvironmentFlowDialog
        open
        onOpenChange={onOpenChange}
        projectId="project-1"
        createEnvironment={createEnvironment}
        updateEnvironment={() => {}}
        startEnvironment={startEnvironment}
      />,
    );
    fireEvent.change(screen.getByLabelText(/Environment name/i), {
      target: { value: "dark-mode" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create environment" }));

    // The form is gone and the row is there before the backend answers.
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(createEnvironment).toHaveBeenCalledTimes(1);
    const [pending] = useEnvironmentCreateStore.getState().pending;
    expect(pending).toMatchObject({
      projectId: "project-1",
      name: "dark-mode",
      environmentType: "containerized",
    });
    expect(isPendingEnvironmentId(pending!.id)).toBe(true);
    expect(appCommandStore(uiStore).getState().collapsedProjects).not.toContain("project-1");
    const rows = render(
      <PendingEnvironmentRows targets={[{ nodeId: pending!.nodeId, projectId: "project-1" }]} />,
    );
    const row = rows.getByRole("status", { name: "Creating dark-mode" });
    expect(row.textContent).toContain("Creating…");
    // Not selectable: nothing in it can be clicked, focused or chosen.
    expect(row.querySelector("button, [role='button'], [tabindex]") === null).toBe(true);
    expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBe("env-previous");

    await act(async () => {
      resolveCreate({ id: "env-real" } as Environment);
    });
    await waitFor(() => expect(startEnvironment).toHaveBeenCalledTimes(1));
    expect(useEnvironmentCreateStore.getState().pending).toEqual([]);
    expect(rows.queryByRole("status") === null).toBe(true);
    expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBe("env-real");
    // The temporary id never left the window.
    const sent = JSON.stringify([
      createEnvironment.mock.calls,
      startEnvironment.mock.calls,
      updateEnvironmentAgentSettingsMock.mock.calls,
    ]);
    expect(sent).not.toContain(PENDING_ENVIRONMENT_ID_PREFIX);
    rows.unmount();
  });

  test("a failed create removes its row and reopens the form with the draft and the error (FB-6)", async () => {
    let rejectCreate!: (error: Error) => void;
    const createEnvironment = mock(
      () =>
        new Promise<Environment>((_, reject) => {
          rejectCreate = reject;
        }),
    );
    const startEnvironment = mock(async () => {});
    const props = {
      onOpenChange: () => {},
      projectId: "project-1",
      createEnvironment,
      updateEnvironment: () => {},
      startEnvironment,
    };
    const view = renderInAppCommandScope(<CreateEnvironmentFlowDialog open {...props} />);
    fireEvent.change(screen.getByLabelText(/Environment name/i), {
      target: { value: "dark-mode" },
    });
    fireEvent.change(screen.getByLabelText(/Initial prompt/i), {
      target: { value: "Add a dark mode toggle" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Interactive" }));
    fireEvent.click(screen.getByRole("button", { name: "Create environment" }));
    await waitFor(() => expect(createEnvironment).toHaveBeenCalledTimes(1));
    // The host closes the form on submit.
    view.rerender(<CreateEnvironmentFlowDialog open={false} {...props} />);
    expect(useEnvironmentCreateStore.getState().pending).toHaveLength(1);

    await act(async () => {
      rejectCreate(new Error("Docker could not create the container"));
    });

    await waitFor(() => expect(useEnvironmentCreateStore.getState().pending).toEqual([]));
    const request = useAppDialogStore.getState().request;
    expect(request).toMatchObject({ kind: "create-environment", projectId: "project-1" });
    expect(useEnvironmentCreateStore.getState().failed).toHaveLength(1);
    expect(startEnvironment).not.toHaveBeenCalled();
    expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBe("env-previous");

    // The host opens the form again on the same node and project.
    view.rerender(<CreateEnvironmentFlowDialog open {...props} />);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Docker could not create the container");
    expect((screen.getByLabelText(/Environment name/i) as HTMLInputElement).value).toBe(
      "dark-mode",
    );
    expect((screen.getByLabelText(/Initial prompt/i) as HTMLTextAreaElement).value).toBe(
      "Add a dark mode toggle",
    );
    expect(screen.getByRole("button", { name: "Interactive" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(useEnvironmentCreateStore.getState().failed).toEqual([]);
  });

  test("does not take the user away when they moved on during the create (FB-6)", async () => {
    let resolveCreate!: (environment: Environment) => void;
    const startEnvironment = mock(async () => {});
    renderInAppCommandScope(
      <CreateEnvironmentFlowDialog
        open
        onOpenChange={() => {}}
        projectId="project-1"
        createEnvironment={() =>
          new Promise<Environment>((resolve) => {
            resolveCreate = resolve;
          })
        }
        updateEnvironment={() => {}}
        startEnvironment={startEnvironment}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Create environment" }));
    await waitFor(() => expect(useEnvironmentCreateStore.getState().pending).toHaveLength(1));

    act(() => {
      appCommandStore(uiStore).getState().selectProjectAndEnvironment("project-1", "env-other");
    });
    await act(async () => {
      resolveCreate({ id: "env-late" } as Environment);
    });

    await waitFor(() => expect(startEnvironment).toHaveBeenCalledTimes(1));
    expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBe("env-other");
  });

  // The preflight below still guards a feature build, whose one request
  // writes the ticket and the pipeline as well as the environment.
  test("cancels a delayed credential preflight when the dialog closes", async () => {
    let resolveStatus: ((status: GitHubCredentialStatus) => void) | undefined;
    getContainerGitHubCredentialStatusMock.mockImplementationOnce(
      () =>
        new Promise<GitHubCredentialStatus>((resolve) => {
          resolveStatus = resolve;
        }),
    );
    const props = {
      onOpenChange: () => {},
      projectId: "project-1",
      createEnvironment: mock(async () => ({ id: "env-too-late" }) as Environment),
      updateEnvironment: () => {},
      startEnvironment: async () => {},
    };
    const view = renderInAppCommandScope(<CreateEnvironmentFlowDialog open {...props} />);

    startFeatureBuild("Dark mode toggle");
    await waitFor(() => expect(getContainerGitHubCredentialStatusMock).toHaveBeenCalledTimes(1));

    view.rerender(<CreateEnvironmentFlowDialog open={false} {...props} />);
    await act(async () => {
      resolveStatus?.({ source: "host-cli", available: false });
      await Promise.resolve();
    });

    expect(createFeatureBuildMock).not.toHaveBeenCalled();
    expect(screen.queryByText("No GitHub CLI credentials found") === null).toBe(true);
  });

  test("ignores a delayed credential result after switching projects", async () => {
    let resolveStatus: ((status: GitHubCredentialStatus) => void) | undefined;
    getContainerGitHubCredentialStatusMock.mockImplementationOnce(
      () =>
        new Promise<GitHubCredentialStatus>((resolve) => {
          resolveStatus = resolve;
        }),
    );
    const sharedProps = {
      open: true,
      onOpenChange: () => {},
      createEnvironment: mock(async () => ({ id: "env-project-2" }) as Environment),
      updateEnvironment: () => {},
      startEnvironment: async () => {},
    };
    const view = renderInAppCommandScope(
      <CreateEnvironmentFlowDialog projectId="project-1" {...sharedProps} />,
    );

    startFeatureBuild("Dark mode toggle");
    await waitFor(() => expect(getContainerGitHubCredentialStatusMock).toHaveBeenCalledTimes(1));

    view.rerender(<CreateEnvironmentFlowDialog projectId="project-2" {...sharedProps} />);
    await act(async () => {
      resolveStatus?.({ source: "host-cli", available: false });
      await Promise.resolve();
    });

    expect(screen.queryByText("No GitHub CLI credentials found") === null).toBe(true);
    expect(createFeatureBuildMock).not.toHaveBeenCalled();
    const pipeline = screen.getByRole("button", { name: "Pipeline" });
    if (pipeline.getAttribute("aria-pressed") !== "true") fireEvent.click(pipeline);
    fireEvent.change(screen.getByLabelText(/Feature name/i), {
      target: { value: "Dark mode toggle" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create environment" }));
    await waitFor(() => expect(createFeatureBuildMock).toHaveBeenCalledTimes(1));
    expect((createFeatureBuildMock.mock.calls[0]![0] as Record<string, unknown>).projectId).toBe(
      "project-2",
    );
  });

  test("settles a delayed credential preflight when unmounted", async () => {
    let resolveStatus: ((status: GitHubCredentialStatus) => void) | undefined;
    getContainerGitHubCredentialStatusMock.mockImplementationOnce(
      () =>
        new Promise<GitHubCredentialStatus>((resolve) => {
          resolveStatus = resolve;
        }),
    );
    const view = renderInAppCommandScope(
      <CreateEnvironmentFlowDialog
        open
        onOpenChange={() => {}}
        projectId="project-1"
        createEnvironment={mock(async () => ({ id: "env-unmounted" }) as Environment)}
        updateEnvironment={() => {}}
        startEnvironment={async () => {}}
      />,
    );

    startFeatureBuild("Dark mode toggle");
    await waitFor(() => expect(getContainerGitHubCredentialStatusMock).toHaveBeenCalledTimes(1));
    view.unmount();

    await act(async () => {
      resolveStatus?.({ source: "host-cli", available: true });
      await Promise.resolve();
    });
    expect(createFeatureBuildMock).not.toHaveBeenCalled();
  });

  test("cancels a delayed container credential preflight when Docker stops", async () => {
    let resolveStatus: ((status: GitHubCredentialStatus) => void) | undefined;
    getContainerGitHubCredentialStatusMock.mockImplementationOnce(
      () =>
        new Promise<GitHubCredentialStatus>((resolve) => {
          resolveStatus = resolve;
        }),
    );
    const props = {
      open: true,
      onOpenChange: () => {},
      projectId: "project-1",
      createEnvironment: mock(async () => ({ id: "env-after-outage" }) as Environment),
      updateEnvironment: () => {},
      startEnvironment: async () => {},
    };
    const view = renderInAppCommandScope(
      <DockerAvailabilityProvider available>
        <CreateEnvironmentFlowDialog {...props} />
      </DockerAvailabilityProvider>,
    );

    startFeatureBuild("Dark mode toggle");
    await waitFor(() => expect(getContainerGitHubCredentialStatusMock).toHaveBeenCalledTimes(1));

    view.rerender(
      <DockerAvailabilityProvider available={false}>
        <CreateEnvironmentFlowDialog {...props} />
      </DockerAvailabilityProvider>,
    );
    await act(async () => {
      resolveStatus?.({ source: "host-cli", available: true });
      await Promise.resolve();
    });

    expect(createFeatureBuildMock).not.toHaveBeenCalled();
  });

  test("does not create from an open credential warning after Docker stops", async () => {
    getContainerGitHubCredentialStatusMock.mockResolvedValueOnce({
      source: "host-cli",
      available: false,
    });
    const props = {
      open: true,
      onOpenChange: () => {},
      projectId: "project-1",
      createEnvironment: mock(async () => ({ id: "env-after-warning-outage" }) as Environment),
      updateEnvironment: () => {},
      startEnvironment: async () => {},
    };
    const view = renderInAppCommandScope(
      <DockerAvailabilityProvider available>
        <CreateEnvironmentFlowDialog {...props} />
      </DockerAvailabilityProvider>,
    );

    startFeatureBuild("Dark mode toggle");
    expect(await screen.findByText("No GitHub CLI credentials found")).toBeTruthy();

    view.rerender(
      <DockerAvailabilityProvider available={false}>
        <CreateEnvironmentFlowDialog {...props} />
      </DockerAvailabilityProvider>,
    );
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Create anyway" }) === null).toBe(true);
    });
    expect(createFeatureBuildMock).not.toHaveBeenCalled();
  });

  test("cleans up the warning when create-anyway fails", async () => {
    getContainerGitHubCredentialStatusMock.mockResolvedValueOnce({
      source: "host-cli",
      available: false,
    });
    createFeatureBuildMock.mockRejectedValueOnce(new Error("container creation failed"));

    renderInAppCommandScope(
      <CreateEnvironmentFlowDialog
        open
        onOpenChange={() => {}}
        projectId="project-1"
        createEnvironment={mock(async () => ({ id: "env-retry" }) as Environment)}
        updateEnvironment={() => {}}
        startEnvironment={async () => {}}
      />,
    );

    startFeatureBuild("Dark mode toggle");
    expect(await screen.findByText("No GitHub CLI credentials found")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Create anyway" }));

    await waitFor(() => expect(createFeatureBuildMock).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.queryByText("No GitHub CLI credentials found") === null).toBe(true),
    );
  });

  /**
   * A feature build clones the repository exactly like a plain container
   * create, so it has to go behind the same credential warning rather than
   * around it — the ticket and the pipeline are written by the same request
   * that provisions, so a failed clone is not something the user can undo.
   */
  function startFeatureBuild(name: string) {
    fireEvent.click(screen.getByRole("button", { name: "Pipeline" }));
    fireEvent.change(screen.getByLabelText(/Feature name/i), { target: { value: name } });
    fireEvent.click(screen.getByRole("button", { name: "Create environment" }));
  }

  function startFeatureBuildFromDescription(description: string) {
    fireEvent.click(screen.getByRole("button", { name: "Pipeline" }));
    fireEvent.change(screen.getByLabelText(/^Description$/i), { target: { value: description } });
    fireEvent.click(screen.getByRole("button", { name: "Create environment" }));
  }

  test("warns before a containerized feature build when credentials are unavailable", async () => {
    getContainerGitHubCredentialStatusMock.mockResolvedValueOnce({
      source: "host-cli",
      available: false,
    });
    const createEnvironment = mock(async () => ({ id: "env-feature" }) as Environment);

    renderInAppCommandScope(
      <CreateEnvironmentFlowDialog
        open
        onOpenChange={() => {}}
        projectId="project-1"
        createEnvironment={createEnvironment}
        updateEnvironment={() => {}}
        startEnvironment={async () => {}}
      />,
    );

    startFeatureBuild("Dark mode toggle");

    expect(await screen.findByText("No GitHub CLI credentials found")).toBeTruthy();
    expect(createFeatureBuildMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Create anyway" }));

    await waitFor(() => expect(createFeatureBuildMock).toHaveBeenCalledTimes(1));
    // The one request owns the ticket, the environment and the pipeline, so
    // the plain create path must not also run.
    expect(createEnvironment).not.toHaveBeenCalled();
    const request = createFeatureBuildMock.mock.calls[0]![0] as Record<string, unknown>;
    expect(request.title).toBe("Dark mode toggle");
    expect(request.environmentType).toBe("containerized");
  });

  test("starts a description-only feature build through the production wrapper", async () => {
    const createEnvironment = mock(async () => ({ id: "env-feature" }) as Environment);

    renderInAppCommandScope(
      <CreateEnvironmentFlowDialog
        open
        onOpenChange={() => {}}
        projectId="project-1"
        createEnvironment={createEnvironment}
        updateEnvironment={() => {}}
        startEnvironment={async () => {}}
      />,
    );

    startFeatureBuildFromDescription("Add sign in with passkeys.");

    await waitFor(() => expect(createFeatureBuildMock).toHaveBeenCalledTimes(1));
    expect(createEnvironment).not.toHaveBeenCalled();
    const request = createFeatureBuildMock.mock.calls[0]![0] as Record<string, unknown>;
    expect(request.title).toBe("");
    expect(request.description).toBe("Add sign in with passkeys.");
    expect(request.environmentType).toBe("containerized");
  });

  test("activates the feature environment so its setup surface mounts", async () => {
    renderInAppCommandScope(
      <CreateEnvironmentFlowDialog
        open
        onOpenChange={() => {}}
        projectId="project-1"
        createEnvironment={mock(async () => ({ id: "unused" }) as Environment)}
        updateEnvironment={() => {}}
        startEnvironment={async () => {}}
      />,
    );

    startFeatureBuild("Dark mode toggle");

    await waitFor(() => {
      expect(appCommandStore(uiStore).getState()).toMatchObject({
        selectedProjectId: "project-1",
        selectedEnvironmentId: "env-feature",
      });
    });
    await waitFor(() =>
      expect(
        appCommandStore(environmentStore).getState().getEnvironmentById("env-feature"),
      ).toMatchObject({
        id: "env-feature",
        projectId: "project-1",
      }),
    );
    expect(getEnvironmentMock).toHaveBeenCalledWith("env-feature");
    expect(appCommandStore(uiStore).getState().collapsedProjects).not.toContain("project-1");
  });

  test("leaves null targeted hydration recoverable by resource synchronization", async () => {
    getEnvironmentMock.mockResolvedValueOnce(null);
    const logs = captureLogs();
    try {
      renderInAppCommandScope(
        <CreateEnvironmentFlowDialog
          open
          onOpenChange={() => {}}
          projectId="project-1"
          createEnvironment={mock(async () => ({ id: "unused" }) as Environment)}
          updateEnvironment={() => {}}
          startEnvironment={async () => {}}
        />,
      );

      startFeatureBuild("Dark mode toggle");

      await waitFor(() =>
        expect(logs.records()).toContainEqual(
          expect.objectContaining({
            level: "warn",
            area: "web.build-pipeline",
            event: "environment.not-found",
            fields: expect.objectContaining({ environmentId: "env-feature" }),
          }),
        ),
      );
      expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBe("env-feature");
      expect(
        appCommandStore(environmentStore).getState().getEnvironmentById("env-feature"),
      ).toBeUndefined();

      act(() => {
        appCommandStore(environmentStore)
          .getState()
          .addEnvironment({
            id: "env-feature",
            projectId: "project-1",
          } as Environment);
      });
      expect(
        appCommandStore(environmentStore).getState().getEnvironmentById("env-feature"),
      ).toBeTruthy();
    } finally {
      logs.restore();
    }
  });

  test("ignores a targeted environment from another project without blocking recovery", async () => {
    getEnvironmentMock.mockResolvedValueOnce({
      id: "env-feature",
      projectId: "project-other",
    } as Environment);
    const logs = captureLogs();
    try {
      renderInAppCommandScope(
        <CreateEnvironmentFlowDialog
          open
          onOpenChange={() => {}}
          projectId="project-1"
          createEnvironment={mock(async () => ({ id: "unused" }) as Environment)}
          updateEnvironment={() => {}}
          startEnvironment={async () => {}}
        />,
      );

      startFeatureBuild("Dark mode toggle");

      await waitFor(() =>
        expect(logs.records()).toContainEqual(
          expect.objectContaining({
            level: "warn",
            area: "web.build-pipeline",
            event: "environment.project-mismatch",
            fields: expect.objectContaining({
              environmentId: "env-feature",
              projectId: "project-1",
              actualProjectId: "project-other",
            }),
          }),
        ),
      );
      expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBe("env-feature");
      expect(
        appCommandStore(environmentStore).getState().getEnvironmentById("env-feature"),
      ).toBeUndefined();

      act(() => {
        appCommandStore(environmentStore)
          .getState()
          .addEnvironment({
            id: "env-feature",
            projectId: "project-1",
          } as Environment);
      });
      expect(
        appCommandStore(environmentStore).getState().getEnvironmentById("env-feature"),
      ).toMatchObject({
        projectId: "project-1",
      });
    } finally {
      logs.restore();
    }
  });

  test("contains a rejected targeted read without blocking resource recovery", async () => {
    const hydrationError = new Error("environment read unavailable");
    getEnvironmentMock.mockRejectedValueOnce(hydrationError);
    const logs = captureLogs();
    try {
      renderInAppCommandScope(
        <CreateEnvironmentFlowDialog
          open
          onOpenChange={() => {}}
          projectId="project-1"
          createEnvironment={mock(async () => ({ id: "unused" }) as Environment)}
          updateEnvironment={() => {}}
          startEnvironment={async () => {}}
        />,
      );

      startFeatureBuild("Dark mode toggle");

      await waitFor(() =>
        expect(logs.records()).toContainEqual(
          expect.objectContaining({
            level: "warn",
            area: "web.build-pipeline",
            event: "environment.hydrate-failed",
            fields: expect.objectContaining({
              environmentId: "env-feature",
              error: expect.objectContaining({ message: hydrationError.message }),
            }),
          }),
        ),
      );
      expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBe("env-feature");
      expect(
        appCommandStore(environmentStore).getState().getEnvironmentById("env-feature"),
      ).toBeUndefined();

      act(() => {
        appCommandStore(environmentStore)
          .getState()
          .addEnvironment({
            id: "env-feature",
            projectId: "project-1",
          } as Environment);
      });
      expect(
        appCommandStore(environmentStore).getState().getEnvironmentById("env-feature"),
      ).toBeTruthy();
    } finally {
      logs.restore();
    }
  });

  test("activates when an admitted feature pipeline publishes its environment later", async () => {
    createFeatureBuildMock.mockResolvedValueOnce({
      taskId: "task-1",
      pipelineId: "pipeline-pending",
    });
    const onOpenChange = mock(() => {});
    const { unmount } = renderInAppCommandScope(
      <CreateEnvironmentFlowDialog
        open
        onOpenChange={onOpenChange}
        projectId="project-1"
        createEnvironment={mock(async () => ({ id: "unused" }) as Environment)}
        updateEnvironment={() => {}}
        startEnvironment={async () => {}}
      />,
    );

    startFeatureBuild("Dark mode toggle");
    await waitFor(() => expect(createFeatureBuildMock).toHaveBeenCalledTimes(1));
    expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBe("env-previous");

    // The create dialog normally closes and unmounts after returning true. The
    // activation intent must remain alive in the app-level resource cache.
    unmount();
    act(() => {
      appCommandStore(buildPipelineStore)
        .getState()
        .replacePipeline(
          buildPipelineFixture({
            id: "pipeline-pending",
            projectId: "project-1",
            environmentId: "env-eventual",
            phase: "starting-environment",
          }),
        );
    });

    expect(appCommandStore(uiStore).getState()).toMatchObject({
      selectedProjectId: "project-1",
      selectedEnvironmentId: "env-eventual",
    });
    await waitFor(() =>
      expect(
        appCommandStore(environmentStore).getState().getEnvironmentById("env-eventual"),
      ).toMatchObject({
        id: "env-eventual",
        projectId: "project-1",
      }),
    );
    expect(appCommandStore(uiStore).getState().collapsedProjects).not.toContain("project-1");
  });

  test("abandons a feature build when the credential warning is dismissed", async () => {
    getContainerGitHubCredentialStatusMock.mockResolvedValueOnce({
      source: "host-cli",
      available: false,
    });

    renderInAppCommandScope(
      <CreateEnvironmentFlowDialog
        open
        onOpenChange={() => {}}
        projectId="project-1"
        createEnvironment={mock(async () => ({ id: "env-feature" }) as Environment)}
        updateEnvironment={() => {}}
        startEnvironment={async () => {}}
      />,
    );

    startFeatureBuild("Dark mode toggle");
    expect(await screen.findByText("No GitHub CLI credentials found")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Go back" }));

    expect(createFeatureBuildMock).not.toHaveBeenCalled();
    // The dialog stays open on the same ticket, so the user can fix the
    // credential and try again without retyping it.
    expect(screen.queryByText("No GitHub CLI credentials found") === null).toBe(true);
    expect((screen.getByLabelText(/Feature name/i) as HTMLInputElement).value).toBe(
      "Dark mode toggle",
    );
  });

  test("reports a failed feature build without closing the dialog", async () => {
    createFeatureBuildMock.mockRejectedValueOnce(new Error("Docker is not running"));
    const onOpenChange = mock(() => {});

    renderInAppCommandScope(
      <CreateEnvironmentFlowDialog
        open
        onOpenChange={onOpenChange}
        projectId="project-1"
        createEnvironment={mock(async () => ({ id: "env-feature" }) as Environment)}
        updateEnvironment={() => {}}
        startEnvironment={async () => {}}
      />,
    );

    startFeatureBuild("Dark mode toggle");

    await waitFor(() => expect(createFeatureBuildMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mockToastError).toHaveBeenCalled());
    expect(mockToastError.mock.calls[0]![0]).toBe("Could not start the build");
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
  });

  test("skips the credential check for a local feature build", async () => {
    renderInAppCommandScope(
      <CreateEnvironmentFlowDialog
        open
        onOpenChange={() => {}}
        projectId="project-1"
        createEnvironment={mock(async () => ({ id: "env-feature-local" }) as Environment)}
        updateEnvironment={() => {}}
        startEnvironment={async () => {}}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Local/ }));
    startFeatureBuild("Dark mode toggle");

    await waitFor(() => expect(createFeatureBuildMock).toHaveBeenCalledTimes(1));
    // A local worktree reuses the host checkout instead of cloning.
    expect(getContainerGitHubCredentialStatusMock).not.toHaveBeenCalled();
    const request = createFeatureBuildMock.mock.calls[0]![0] as Record<string, unknown>;
    expect(request.environmentType).toBe("local");
  });

  test("does not check container GitHub credentials for a local worktree", async () => {
    const createEnvironment = mock(async () => ({ id: "env-local" }) as Environment);

    renderInAppCommandScope(
      <CreateEnvironmentFlowDialog
        open
        onOpenChange={() => {}}
        projectId="project-1"
        createEnvironment={createEnvironment}
        updateEnvironment={() => {}}
        startEnvironment={async () => {}}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Local/ }));
    fireEvent.click(screen.getByRole("button", { name: "Create environment" }));

    await waitFor(() => expect(createEnvironment).toHaveBeenCalledTimes(1));
    expect(getContainerGitHubCredentialStatusMock).not.toHaveBeenCalled();
  });

  test("passes the displayed base through the flow to create and starts the resulting environment", async () => {
    const commit = "c".repeat(40);
    const read = spyOn(realBackend, "getProjectBaseBranchTip").mockResolvedValue({
      branch: "main",
      ref: "origin/main",
      commit,
      launchEligible: true,
      fetched: true,
    });
    const create = mock(async (..._args: unknown[]) => ({ id: "env-pinned" }) as Environment);
    const start = mock(async (..._args: unknown[]) => {});
    try {
      renderInAppCommandScope(
        <CreateEnvironmentFlowDialog
          open
          onOpenChange={() => {}}
          projectId="project-1"
          createEnvironment={create}
          updateEnvironment={() => {}}
          startEnvironment={start}
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: /Local/ }));
      await screen.findByText(commit);
      fireEvent.click(screen.getByRole("button", { name: "Create environment" }));
      await waitFor(() => expect(start).toHaveBeenCalledTimes(1));
      expect(create.mock.calls[0]).toHaveLength(11);
      expect(create.mock.calls[0]?.[9]).toEqual({ branch: "main", commit });
      expect(start.mock.calls[0]?.[0]).toBe("env-pinned");
    } finally {
      read.mockRestore();
    }
  });

  test("persists the durable launch intent when the agent will be launched", async () => {
    const call = await submitCreateFlow();
    expect(call.environmentId).toBe("env-created");
    expect(call.launch.agentSettings).toBeTruthy();
    expect(call.launch.pendingAgentLaunch).toBe(false);
    expect(call.pendingAgentLaunch).toBe(true);
    expect(call.initialAgentModel).toBe("sonnet");
    expect(call.initialReasoningEffort).toBeUndefined();
  });

  test("saves a prompt environment as a task by default", async () => {
    const call = await submitCreateFlow();
    expect(call.interactionMode).toBe("task");
  });

  test("saves the interactive mode the user chose", async () => {
    const call = await submitCreateFlow({ intent: "Interactive" });
    expect(call.interactionMode).toBe("interactive");
  });

  test("keeps the interaction mode when the agent is not launched now", async () => {
    const call = await submitCreateFlow({ turnOffLaunchAgent: true, intent: "Interactive" });
    expect(call.launch.pendingAgentLaunch).toBe(false);
    expect(call.interactionMode).toBe("interactive");
  });

  test("arms the creating Electron window for the post-setup agent handoff", async () => {
    const config = structuredClone(appCommandStore(configStore).getState().config);
    config.global.agentSettings = {
      ...config.global.agentSettings,
      defaultAgent: "codex",
    };
    appCommandStore(configStore).setState({ config });

    const descriptor = Object.getOwnPropertyDescriptor(window, "orkestrator");
    Object.defineProperty(window, "orkestrator", {
      configurable: true,
      value: { isolatedViewState: true },
    });
    try {
      await submitCreateFlow();

      expect(consumeWindowStartupAgentActivation("env-created")).toBe(true);
    } finally {
      if (descriptor) Object.defineProperty(window, "orkestrator", descriptor);
      else delete window.orkestrator;
    }
  });

  test("does not arm the native-tab handoff for a terminal agent launch", async () => {
    const config = structuredClone(appCommandStore(configStore).getState().config);
    config.global.agentSettings = {
      ...config.global.agentSettings,
      defaultAgent: "claude",
      platforms: {
        ...config.global.agentSettings?.platforms,
        claude: {
          ...config.global.agentSettings?.platforms?.claude,
          mode: "terminal",
        },
      },
    };
    appCommandStore(configStore).setState({ config });

    const descriptor = Object.getOwnPropertyDescriptor(window, "orkestrator");
    Object.defineProperty(window, "orkestrator", {
      configurable: true,
      value: { isolatedViewState: true },
    });
    try {
      await submitCreateFlow();

      expect(consumeWindowStartupAgentActivation("env-created")).toBe(false);
    } finally {
      if (descriptor) Object.defineProperty(window, "orkestrator", descriptor);
      else delete window.orkestrator;
    }
  });

  test("starts a newly created environment as a backend-owned background task", async () => {
    const startEnvironment = mock(async () => {});
    renderInAppCommandScope(
      <CreateEnvironmentFlowDialog
        open
        onOpenChange={() => {}}
        projectId="project-1"
        createEnvironment={mock(async () => ({ id: "env-background" }) as Environment)}
        updateEnvironment={() => {}}
        startEnvironment={startEnvironment}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Create environment" }));

    await waitFor(() => {
      expect(startEnvironment).toHaveBeenCalledWith("env-background", "", {
        background: true,
        silent: true,
      });
    });
  });

  test("closes without awaiting background provisioning", async () => {
    const startEnvironment = mock(
      () =>
        new Promise<void>(() => {
          // Backend admission intentionally never settles in this test.
        }),
    );
    const onOpenChange = mock(() => {});
    renderInAppCommandScope(
      <CreateEnvironmentFlowDialog
        open
        onOpenChange={onOpenChange}
        projectId="project-1"
        createEnvironment={mock(async () => ({ id: "env-pending-start" }) as Environment)}
        updateEnvironment={() => {}}
        startEnvironment={startEnvironment}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Create environment" }));

    await waitFor(() => {
      expect(startEnvironment).toHaveBeenCalledWith("env-pending-start", "", {
        background: true,
        silent: true,
      });
      expect(onOpenChange).toHaveBeenCalledWith(false);
    });
  });

  test("closes after creation and contains a rejected background-start admission", async () => {
    const startError = new Error("background admission rejected");
    const startEnvironment = mock(async () => {
      throw startError;
    });
    const onOpenChange = mock(() => {});
    const logs = captureLogs();

    try {
      renderInAppCommandScope(
        <CreateEnvironmentFlowDialog
          open
          onOpenChange={onOpenChange}
          projectId="project-1"
          createEnvironment={mock(async () => ({ id: "env-rejected" }) as Environment)}
          updateEnvironment={() => {}}
          startEnvironment={startEnvironment}
        />,
      );

      fireEvent.click(screen.getByRole("button", { name: "Create environment" }));

      await waitFor(() => {
        expect(onOpenChange).toHaveBeenCalledWith(false);
        expect(logs.records()).toContainEqual(
          expect.objectContaining({
            level: "error",
            area: "web.environment",
            event: "auto-start.failed",
            fields: expect.objectContaining({
              environmentId: "env-rejected",
              error: expect.objectContaining({ message: "background admission rejected" }),
            }),
          }),
        );
      });
    } finally {
      logs.restore();
    }
  });

  test.each(["Task", "Interactive"])(
    "stops before launch when the node drops %s",
    async (intent) => {
      const startEnvironment = mock(async () => {});
      const onOpenChange = mock(() => {});
      updateEnvironmentAgentSettingsMock.mockResolvedValueOnce({ id: "env-older" } as Environment);
      renderInAppCommandScope(
        <CreateEnvironmentFlowDialog
          open
          onOpenChange={onOpenChange}
          projectId="project-1"
          createEnvironment={async () => ({ id: "env-older" }) as Environment}
          updateEnvironment={() => {}}
          startEnvironment={startEnvironment}
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: intent }));
      fireEvent.click(screen.getByRole("button", { name: "Create environment" }));
      await waitFor(() =>
        expect(mockToastError).toHaveBeenCalledWith("The environment was created but not set up", {
          description: expect.stringContaining(
            "This node could not save the selected interaction mode",
          ),
        }),
      );
      expect(startEnvironment).not.toHaveBeenCalled();
      // The environment exists, so the form is not reopened to create a second one.
      expect(useEnvironmentCreateStore.getState().failed).toEqual([]);
      expect(useAppDialogStore.getState().request).toBeNull();
    },
  );

  test("surfaces an agent-settings persistence failure and does not start", async () => {
    const createEnvironment = mock(async () => ({ id: "env-settings-failed" }) as Environment);
    const startEnvironment = mock(async () => {});
    const onOpenChange = mock(() => {});
    updateEnvironmentAgentSettingsMock.mockRejectedValueOnce(
      new Error("Initial prompt attachments exceed the 32 MB limit"),
    );

    renderInAppCommandScope(
      <CreateEnvironmentFlowDialog
        open
        onOpenChange={onOpenChange}
        projectId="project-1"
        createEnvironment={createEnvironment}
        updateEnvironment={() => {}}
        startEnvironment={startEnvironment}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Create environment" }));

    await waitFor(() =>
      expect(mockToastError).toHaveBeenCalledWith("The environment was created but not set up", {
        description: "Initial prompt attachments exceed the 32 MB limit",
      }),
    );
    expect(createEnvironment).toHaveBeenCalledTimes(1);
    expect(startEnvironment).not.toHaveBeenCalled();
    expect(useAppDialogStore.getState().request).toBeNull();
  });

  test("persists a cleared launch intent when the user turns the agent off", async () => {
    const call = await submitCreateFlow({ turnOffLaunchAgent: true });
    // Recording `false` explicitly is what stops an environment created with the
    // agent off from ever being treated as awaiting a launch.
    expect(call.launch.pendingAgentLaunch).toBe(false);
    expect(call.launch.initialAgentModel).toBeUndefined();
    expect(call.launch.initialReasoningEffort).toBeUndefined();
  });

  test("keeps the selected model and effort as one-shot launch state without changing defaults", async () => {
    const created = { id: "env-selected-options" } as Environment;
    const createEnvironment = mock(async (..._args: unknown[]) => created);
    renderInAppCommandScope(
      <CreateEnvironmentFlowDialog
        open
        onOpenChange={() => {}}
        projectId="project-1"
        createEnvironment={createEnvironment}
        updateEnvironment={() => {}}
        startEnvironment={async () => {}}
      />,
    );

    const picker = screen.getByRole("combobox", { name: "Agent, model and reasoning" });
    fireEvent.pointerDown(picker, { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByRole("button", { name: "codex models" }));
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await waitFor(() => expect(picker.getAttribute("aria-expanded")).toBe("false"));

    fireEvent.pointerDown(picker, { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByRole("button", { name: "codex models" }));
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /GPT-6-Luna/ }));
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    fireEvent.pointerDown(picker, { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByRole("menuitemradio", { name: "High" }));
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "Create environment" }));

    await waitFor(() => expect(updateEnvironmentAgentSettingsMock).toHaveBeenCalled());
    const launch = createEnvironment.mock.calls[0]![10] as CreateEnvironmentLaunch;
    expect(launch.pendingAgentLaunch).toBe(false);
    const launchWrite = updateEnvironmentAgentSettingsMock.mock.calls[0]!;
    expect(launchWrite.slice(2, 5)).toEqual([true, "gpt-6-luna", "high"]);
    expect(
      appCommandStore(claudeOptionsStore).getState().getOptions("env-selected-options"),
    ).toEqual(
      expect.objectContaining({
        agentType: "codex",
        model: "gpt-6-luna",
        reasoningEffort: "high",
      }),
    );
    // The durable half of the claim: a per-create choice reaches the launched
    // tab and nothing else. Creating must not write repository-scoped state
    // that would then outrank the configured default for the next create.
    expect(
      appCommandStore(configStore).getState().config.repositories["project-1"]
        ?.lastEnvironmentAgentSelection,
    ).toBeUndefined();
  });

  test("uses configured defaults instead of a legacy last-agent selection when reopened", async () => {
    function Harness() {
      const [open, setOpen] = useState(true);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            Reopen creator
          </button>
          <CreateEnvironmentFlowDialog
            open={open}
            onOpenChange={setOpen}
            projectId="project-1"
            createEnvironment={mock(async () => ({ id: "env-reopen" }) as Environment)}
            updateEnvironment={() => {}}
            startEnvironment={async () => {}}
          />
        </>
      );
    }

    renderInAppCommandScope(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog") === null).toBe(true);
    act(() => {
      const config = structuredClone(appCommandStore(configStore).getState().config);
      config.global.enabledAgentPlatforms = ["claude", "codex", "pi"];
      config.global.agentSettings = {
        ...config.global.agentSettings,
        actionDefaults: {
          ...config.global.agentSettings?.actionDefaults,
          newProject: { platform: "codex", model: "gpt-6.1-sol", reasoningEffort: "high" },
        },
      };
      config.repositories["project-1"] = {
        defaultBranch: "main",
        prBaseBranch: "main",
        lastEnvironmentAgentSelection: {
          platform: "pi",
          mode: "native",
        },
      };
      appCommandStore(configStore).getState().setConfig(config);
    });
    fireEvent.click(screen.getByRole("button", { name: "Reopen creator" }));
    const picker = await screen.findByRole("combobox", { name: "Agent, model and reasoning" });
    expect(picker.textContent).toContain("GPT-6.1-Sol");
    expect(picker.textContent).toContain("High");
    fireEvent.pointerDown(picker, { button: 0, ctrlKey: false });
    expect(
      screen.getByRole("button", { name: "Favorite models" }).getAttribute("aria-pressed"),
    ).toBe("false");
    expect(screen.getByRole("button", { name: "codex models" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
  });

  test("does not let a late catalog refresh replace a user-touched agent selection", async () => {
    renderInAppCommandScope(
      <CreateEnvironmentFlowDialog
        open
        onOpenChange={() => {}}
        projectId="project-1"
        createEnvironment={mock(async () => ({ id: "env-late-catalog" }) as Environment)}
        updateEnvironment={() => {}}
        startEnvironment={async () => {}}
      />,
    );

    const picker = screen.getByRole("combobox", { name: "Agent, model and reasoning" });
    fireEvent.pointerDown(picker, { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByRole("button", { name: "codex models" }));
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });

    act(() => {
      appCommandStore(agentModelCatalogStore).setState({
        claudeModels: [
          {
            id: "late-claude",
            name: "Late Claude",
            supportsEffort: false,
          },
        ],
      });
    });

    fireEvent.pointerDown(picker, { button: 0, ctrlKey: false });
    fireEvent.click(screen.getByRole("button", { name: "codex models" }));
    expect(screen.getByRole("button", { name: "codex models" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(screen.queryByRole("menuitemradio", { name: /Late Claude/ }) === null).toBe(true);
  });

  // An untouched dialog keeps resolving its configured default while model
  // catalogues load asynchronously.
  test("applies a configured default once a late catalog makes it resolvable", async () => {
    act(() => {
      const config = structuredClone(appCommandStore(configStore).getState().config);
      config.repositories["project-1"] = {
        defaultBranch: "main",
        prBaseBranch: "main",
        lastEnvironmentAgentSelection: {
          platform: "claude",
          mode: "native",
        },
      };
      config.global.agentSettings = {
        ...config.global.agentSettings,
        actionDefaults: {
          ...config.global.agentSettings?.actionDefaults,
          newProject: { platform: "claude", model: "late-claude" },
        },
      };
      appCommandStore(configStore).getState().setConfig(config);
    });

    renderInAppCommandScope(
      <CreateEnvironmentFlowDialog
        open
        onOpenChange={() => {}}
        projectId="project-1"
        createEnvironment={mock(async () => ({ id: "env-late-remembered" }) as Environment)}
        updateEnvironment={() => {}}
        startEnvironment={async () => {}}
      />,
    );

    // The configured model is not in the fallback catalogue, so the dialog shows
    // a safe current-catalogue choice rather than pinning a model that is not
    // offered yet.
    expect(
      screen.getByRole("combobox", { name: "Agent, model and reasoning" }).textContent,
    ).not.toContain("Late Claude");

    // The late catalogue keeps `default` on offer, so the pre-existing
    // "selected model vanished" effect stays quiet. Only the re-apply effect can
    // move the dialog onto the newly resolvable configured model.
    act(() => {
      appCommandStore(agentModelCatalogStore).setState({
        claudeModels: [
          { id: "default", name: "Default (recommended)", supportsEffort: false },
          { id: "late-claude", name: "Late Claude", supportsEffort: false },
        ],
      });
    });

    await waitFor(() => {
      expect(
        screen.getByRole("combobox", { name: "Agent, model and reasoning" }).textContent,
      ).toContain("Late Claude");
    });
  });

  test("forwards non-empty launch attachments only while launch is enabled", () => {
    const attachments = [
      {
        id: "image-1",
        name: "diagram.png",
        previewUrl: "data:image/png;base64,cHJldmlldw==",
        base64Data: "cGl4ZWxz",
      },
    ];

    expect(
      resolveEnvironmentAgentLaunchSettings({
        ...baseOptions,
        initialPromptAttachments: attachments,
      }),
    ).toEqual({
      pendingAgentLaunch: true,
      initialAgentModel: "default",
      initialReasoningEffort: undefined,
      initialFastMode: undefined,
      initialPromptAttachments: attachments,
      interactionMode: undefined,
    });
    expect(
      resolveEnvironmentAgentLaunchSettings({
        ...baseOptions,
        launchAgent: false,
        initialPromptAttachments: attachments,
      }),
    ).toEqual({
      pendingAgentLaunch: false,
      initialAgentModel: undefined,
      initialReasoningEffort: undefined,
      initialFastMode: undefined,
      initialPromptAttachments: undefined,
      interactionMode: undefined,
    });
  });

  test("keeps the transient options store free of a model when the agent is off", async () => {
    // The transient store must mirror the backend write: a one-shot model only
    // means anything for a launch, and leaving one here would hand the next
    // reader a model the user never asked to run.
    const created = { id: "env-agent-off" } as Environment;
    renderInAppCommandScope(
      <CreateEnvironmentFlowDialog
        open
        onOpenChange={() => {}}
        projectId="project-1"
        createEnvironment={mock(async () => created)}
        updateEnvironment={() => {}}
        startEnvironment={async () => {}}
      />,
    );

    fireEvent.click(screen.getByRole("checkbox", { name: /Launch agent/i }));
    fireEvent.click(screen.getByRole("button", { name: "Create environment" }));

    await waitFor(() => expect(updateEnvironmentAgentSettingsMock).toHaveBeenCalled());
    const stored = appCommandStore(claudeOptionsStore).getState().getOptions("env-agent-off");
    expect(stored?.launchAgent).toBe(false);
    expect(stored?.model).toBeUndefined();
    expect(stored?.reasoningEffort).toBeUndefined();
  });

  test("falls back to no project name when the id matches no known project", () => {
    appCommandStore(projectStore).setState({ projects: [] });
    const operations = {
      createEnvironment: mock(async () => ({ id: "unused" }) as Environment),
      updateEnvironment: () => {},
      startEnvironment: async () => {},
    };

    renderInAppCommandScope(
      <CreateEnvironmentFlowDialog
        open
        onOpenChange={() => {}}
        projectId="project-missing"
        {...operations}
      />,
    );

    // The title renders bare rather than with a stray separator or "undefined".
    expect(screen.getByText("Create Ork (environment)")).toBeTruthy();
  });

  test("uses the stored project name unless an explicit name is provided", () => {
    appCommandStore(projectStore).setState({
      projects: [
        {
          id: "project-1",
          name: "Stored Project",
          gitUrl: "https://example.invalid/stored.git",
          localPath: null,
          addedAt: "2026-01-01T00:00:00.000Z",
          order: 0,
        },
      ],
    });
    const operations = {
      createEnvironment: mock(async () => ({ id: "unused" }) as Environment),
      updateEnvironment: () => {},
      startEnvironment: async () => {},
    };
    const { rerender } = renderInAppCommandScope(
      <CreateEnvironmentFlowDialog
        open
        onOpenChange={() => {}}
        projectId="project-1"
        {...operations}
      />,
    );
    expect(
      screen.getByRole("heading", {
        name: "Create Ork (environment) - Stored Project",
      }),
    ).toBeTruthy();

    rerender(
      <CreateEnvironmentFlowDialog
        open
        onOpenChange={() => {}}
        projectId="project-1"
        projectName="Explicit Project"
        {...operations}
      />,
    );
    expect(
      screen.getByRole("heading", {
        name: "Create Ork (environment) - Explicit Project",
      }),
    ).toBeTruthy();
  });

  test("does not submit without a selected project", () => {
    const createEnvironment = mock(async () => {
      throw new Error("must not be called");
    });
    renderInAppCommandScope(
      <CreateEnvironmentFlowDialog
        open
        onOpenChange={() => {}}
        projectId={null}
        createEnvironment={createEnvironment}
        updateEnvironment={() => {}}
        startEnvironment={async () => {}}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Create environment" }));

    expect(createEnvironment).not.toHaveBeenCalled();
    expect(screen.getByText("Create Ork (environment)")).toBeTruthy();
  });

  test("maps optional create fields and derives naming intent only for unnamed environments", () => {
    expect(
      resolveEnvironmentCreateRequest({
        ...baseOptions,
        initialPrompt: "  repair stale sessions  ",
      }),
    ).toEqual({
      name: undefined,
      networkAccessMode: "restricted",
      initialPrompt: "  repair stale sessions  ",
      portMappings: undefined,
      environmentType: "containerized",
      namingPrompt: "repair stale sessions",
      worktreeBaseDir: undefined,
      launchBase: undefined,
    });

    expect(
      resolveEnvironmentCreateRequest({
        ...baseOptions,
        environmentName: "Manual Name",
        initialPrompt: "Do not use this for naming",
        portMappings: [{ containerPort: 8080, hostPort: 48080, protocol: "tcp" }],
      }),
    ).toEqual(
      expect.objectContaining({
        name: "Manual Name",
        namingPrompt: undefined,
        portMappings: [{ containerPort: 8080, hostPort: 48080, protocol: "tcp" }],
      }),
    );
  });

  test("pins only the launching agent's own column", () => {
    // The other platforms are left unset so they keep inheriting. Writing all
    // three would freeze this environment against later repository or app
    // changes it never opted out of.
    expect(resolveEnvironmentAgentSettings(baseOptions)).toEqual({
      defaultAgent: "claude",
      platforms: { claude: { mode: "terminal" } },
    });
    expect(
      resolveEnvironmentAgentSettings({
        ...baseOptions,
        agentType: "opencode",
        opencodeMode: "native",
      }),
    ).toEqual({ defaultAgent: "opencode", platforms: { opencode: { mode: "native" } } });
    expect(
      resolveEnvironmentAgentSettings({
        ...baseOptions,
        agentType: "codex",
        codexMode: "terminal",
      }),
    ).toEqual({ defaultAgent: "codex", platforms: { codex: { mode: "terminal" } } });
    expect(
      resolveEnvironmentAgentSettings({
        ...baseOptions,
        agentType: "cursor",
      }),
    ).toEqual({ defaultAgent: "cursor", platforms: { cursor: { mode: "native" } } });
    expect(
      resolveEnvironmentAgentSettings({
        ...baseOptions,
        agentType: "grok",
        grokMode: "native",
      }),
    ).toEqual({ defaultAgent: "grok", platforms: { grok: { mode: "native" } } });
  });
});
