import { hostTimeZone } from "@orkestrator/protocol/schedule-time";
import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import type { AppConfig } from "@/types";
import type { BackendId } from "@orkestrator/protocol/federation";
import { portalStore } from "@/lib/portal/portal-store";
import { UNATTENDED_AGENT_INTERACTION_POLICY } from "@orkestrator/protocol/agent-interactions";
import type { PlanUsageSnapshot } from "@orkestrator/protocol/plan-usage";
import { unknownBackendCommandMessage } from "@orkestrator/protocol/unknown-command";

const invokeMock = mock<(...args: unknown[]) => Promise<unknown>>(() => Promise.resolve());

mock.module("@/lib/native/backend", () => ({
  invoke: invokeMock,
}));

afterAll(() => {
  mock.module("@/lib/native/backend", () => ({
    invoke: mock(() => Promise.resolve()),
  }));
});

const wrapperModulePath = "./backend.ts?wrapper-test";
const originalOrkestrator = window.orkestrator;
const originalGateway = window.orkestratorGateway;
const originalWindowOpen = window.open;
const backendWrappers = (await import(wrapperModulePath)) as typeof import("./backend");
const {
  connectLinear,
  createEnvironment,
  forkEnvironment,
  createLocalTerminalSession,
  createTerminalSession,
  bootstrapTerminalSession,
  disconnectLinear,
  deletePaneLayout,
  getEnvironmentSnapshots,
  awaitEnvironmentSetupSession,
  getClaudeModelCatalog,
  getCachedOpenCodeModelCatalog,
  getPaneLayout,
  getLinearConnection,
  getLinearIssue,
  getLinearIssues,
  getGitHubIssues,
  getGitHubIssue,
  getContainerGitHubCredentialStatus,
  getTerminalOutputSnapshot,
  updateGitHubIssue,
  updateGitHubIssueStatus,
  closeGitHubIssue,
  addGitHubIssueComment,
  updateGitHubIssueComment,
  getAgentModelCatalogCache,
  ensureHostPiModelCatalog,
  refreshHostAgentModelCatalog,
  getNativeAgentModelCatalog,
  getGatewayTokenSettings,
  getWebClientStatus,
  openInBrowser,
  propagateGithubCredentialsToContainers,
  runEnvironmentSetup,
  resetWebClientServe,
  savePaneLayout,
  setWebClientEnabled,
  setGatewayToken,
  setGitHubToken,
  setAnthropicApiKey,
  setCursorApiKey,
  setOpenCodeZenApiKey,
  getPlanUsage,
  setEnvironmentUnread,
  appendFeaturePlanMessage,
  appendFeatureStoryMessage,
  cancelFeaturePlanning,
  createFeaturePlan,
  createProjectFromScratch,
  getFeaturePlans,
  retryFeaturePlanning,
  startFeaturePlanning,
  updateFeaturePlan,
  updateEnvironmentAgentSettings,
  prepareEnvironmentAgentLaunch,
  writeInitialPromptAttachments,
  applyPaneLayoutIntent,
  listAgentPlugins,
  listAgentSkills,
  readAgentSkill,
} = backendWrappers;

afterEach(() => {
  window.orkestrator = originalOrkestrator;
  window.orkestratorGateway = originalGateway;
  window.open = originalWindowOpen;
});

describe("backend setup wrappers", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    invokeMock.mockResolvedValue(undefined);
  });

  test("sends the required model-catalogue scope and omits it for global providers", async () => {
    invokeMock.mockResolvedValue({ agent: "opencode", modelCount: 2 });

    await expect(refreshHostAgentModelCatalog("opencode", "project-1")).resolves.toEqual({
      agent: "opencode",
      modelCount: 2,
    });
    await refreshHostAgentModelCatalog("codex");

    expect(invokeMock.mock.calls).toEqual([
      ["refresh_host_agent_model_catalog", { agent: "opencode", projectId: "project-1" }],
      ["refresh_host_agent_model_catalog", { agent: "codex" }],
    ]);
  });

  test("forwards agent skill list and read payloads and propagates their results", async () => {
    const scan = {
      provider: "codex" as const,
      roots: [],
      skills: [],
      errors: [],
    };
    invokeMock.mockResolvedValueOnce(scan);

    await expect(listAgentSkills("codex")).resolves.toBe(scan);
    expect(invokeMock).toHaveBeenLastCalledWith("list_agent_skills", { provider: "codex" });

    const file = { path: "/skills/example/SKILL.md", content: "# Example", truncated: false };
    invokeMock.mockResolvedValueOnce(file);

    await expect(readAgentSkill("claude", file.path)).resolves.toBe(file);
    expect(invokeMock).toHaveBeenLastCalledWith("read_agent_skill", {
      provider: "claude",
      filePath: file.path,
    });

    const failure = new Error("skill read failed");
    invokeMock.mockRejectedValueOnce(failure);
    await expect(readAgentSkill("opencode", file.path)).rejects.toBe(failure);

    // The Skills pane renders the scan rejection, so swallowing it here would
    // show an empty directory list instead of the reason it is empty.
    const scanFailure = new Error("skill scan failed");
    invokeMock.mockRejectedValueOnce(scanFailure);
    await expect(listAgentSkills("claude")).rejects.toBe(scanFailure);

    const catalog = { agent: "codex" as const, plugins: [] };
    invokeMock.mockResolvedValueOnce(catalog);
    await expect(listAgentPlugins("codex")).resolves.toBe(catalog);
    expect(invokeMock).toHaveBeenLastCalledWith("list_agent_plugins", { provider: "codex" });
  });

  test("forwards backend-owned native job launches without reshaping their intent", async () => {
    const input = {
      requestId: "resolve-request-1",
      environmentId: "env-1",
      agent: "codex" as const,
      prompt: "Resolve the merge conflicts.",
      title: "Resolve",
      modelId: "gpt-5.6-sol",
      reasoningId: "high",
      conversationMode: "build" as const,
      completionAction: "refresh-pr-after-agent-completion" as const,
      activateTab: true,
    };
    const result = {
      jobId: "job-1",
      environmentId: "env-1",
      tabId: "agent-job-job-1",
      agent: "codex" as const,
      logicalSessionKey: "env-env-1:agent-job-job-1",
      status: "accepted" as const,
    };
    invokeMock.mockResolvedValueOnce(result);

    await expect(backendWrappers.launchNativeAgentJob(input)).resolves.toBe(result);
    expect(invokeMock).toHaveBeenCalledWith("launch_native_agent_job", input);
  });

  test("forwards backend-owned terminal jobs with their exact launch bytes", async () => {
    const input = {
      requestId: "run-command-1",
      environmentId: "env-1",
      tabType: "plain" as const,
      data: "bun test && bun run build\n",
      title: "Run Commands",
      activateTab: true,
    };
    const result = {
      jobId: "terminal-job-1",
      environmentId: "env-1",
      tabId: "terminal-job-terminal-job-1",
      tabType: "plain",
      sessionId: "terminal-session-1",
      status: "started" as const,
    };
    invokeMock.mockResolvedValueOnce(result);

    await expect(backendWrappers.launchTerminalJob(input)).resolves.toBe(result);
    expect(invokeMock).toHaveBeenCalledWith("launch_terminal_job", input);
  });

  test("passes a scratch project target path to the backend", async () => {
    invokeMock.mockResolvedValue({ id: "project-1" });

    await createProjectFromScratch("/Users/dev/Projects/new-app");

    expect(invokeMock).toHaveBeenCalledWith("create_project_from_scratch", {
      localPath: "/Users/dev/Projects/new-app",
    });
  });

  test("configures an environment and its durable launch intent together", async () => {
    await updateEnvironmentAgentSettings(
      "env-1",
      { defaultAgent: "codex" },
      true,
      "gpt-5.6-sol",
      "high",
    );

    expect(invokeMock.mock.calls).toEqual([
      [
        "update_environment_agent_settings",
        {
          environmentId: "env-1",
          agentSettings: { defaultAgent: "codex" },
          pendingAgentLaunch: true,
          initialAgentModel: "gpt-5.6-sol",
          initialReasoningEffort: "high",
        },
      ],
    ]);
  });

  test("prepares an exact backend-owned restart launch atomically", async () => {
    const attachments = [
      { id: "image-1", name: "screen.png", base64Data: "cG5n", type: "image" as const },
    ];
    await prepareEnvironmentAgentLaunch("env-1", {
      agent: "codex",
      initialPrompt: "Fix the restart",
      model: "gpt-5.6-sol",
      reasoningEffort: "high",
      conversationMode: "build",
      attachments,
    });

    expect(invokeMock.mock.calls).toEqual([
      [
        "update_environment_agent_settings",
        {
          environmentId: "env-1",
          pendingAgentLaunch: true,
          initialAgentPlatform: "codex",
          initialPrompt: "Fix the restart",
          initialAgentModel: "gpt-5.6-sol",
          initialReasoningEffort: "high",
          initialConversationMode: "build",
          initialPromptAttachments: attachments,
        },
      ],
    ]);
  });

  test("sends the one-shot speed choice, including an explicit Normal", async () => {
    await updateEnvironmentAgentSettings(
      "env-1",
      { defaultAgent: "codex" },
      true,
      "gpt-5.6-sol",
      "high",
      undefined,
      false,
    );

    // `false` is a Normal the launcher chose, not an unset option, so the
    // falsy-omission rule the other keys follow must not apply to it.
    expect(invokeMock.mock.calls[0]![1]).toMatchObject({ initialFastMode: false });
  });

  test("carries the one-shot speed through an atomic restart launch", async () => {
    await prepareEnvironmentAgentLaunch("env-1", {
      agent: "codex",
      model: "gpt-5.6-sol",
      fastMode: true,
    });

    expect(invokeMock.mock.calls[0]![1]).toMatchObject({ initialFastMode: true });
  });

  test("omits the one-shot option keys when they are absent or blank", async () => {
    // Key absence is meaningful on the backend: `update_environment_agent_settings`
    // leaves a stored option alone when its key is missing, so an unset option
    // must not be sent as `undefined`/`""` and quietly overwrite one.
    await updateEnvironmentAgentSettings("env-1", { defaultAgent: "codex" }, true, undefined, "");

    const payload = invokeMock.mock.calls[0]![1] as Record<string, unknown>;
    expect(payload).not.toHaveProperty("initialAgentModel");
    expect(payload).not.toHaveProperty("initialReasoningEffort");
    expect(payload).not.toHaveProperty("initialFastMode");
    expect(payload.pendingAgentLaunch).toBe(true);
  });

  test("omits the launch intent key entirely when no launch is being configured", async () => {
    await updateEnvironmentAgentSettings("env-1", {
      defaultAgent: "codex",
      platforms: { codex: { mode: "native" } },
    });

    // Omission is load-bearing: the settings dialog and FeaturesView both call
    // this while an environment may still be awaiting its launch, and sending
    // `false` would clear it.
    const [[command, args]] = invokeMock.mock.calls as [[string, Record<string, unknown>]];
    expect(command).toBe("update_environment_agent_settings");
    expect(args).not.toHaveProperty("pendingAgentLaunch");
  });

  test("records a cleared launch intent when one is explicitly configured off", async () => {
    await updateEnvironmentAgentSettings("env-1", { defaultAgent: "claude" }, false);

    expect(invokeMock.mock.calls).toEqual([
      [
        "update_environment_agent_settings",
        {
          environmentId: "env-1",
          agentSettings: { defaultAgent: "claude" },
          pendingAgentLaunch: false,
        },
      ],
    ]);
  });

  test("forwards initial prompt attachments through durable launch settings", async () => {
    const attachments = [
      {
        id: "image-1",
        name: "diagram.png",
        previewUrl: "data:image/png;base64,cHJldmlldw==",
        base64Data: "cGl4ZWxz",
      },
    ];

    await updateEnvironmentAgentSettings(
      "env-1",
      { defaultAgent: "codex" },
      true,
      "gpt-5.6-sol",
      "high",
      attachments,
    );

    expect(invokeMock.mock.calls).toEqual([
      [
        "update_environment_agent_settings",
        expect.objectContaining({
          environmentId: "env-1",
          initialPromptAttachments: attachments,
        }),
      ],
    ]);
  });

  test("calls the run-environment-setup Electron command with the environment id", async () => {
    await runEnvironmentSetup("env-1");

    expect(invokeMock.mock.calls).toEqual([["run_environment_setup", { environmentId: "env-1" }]]);
  });

  test("forwards terminal bootstrap and setup wait payloads exactly", async () => {
    invokeMock
      .mockResolvedValueOnce({ bootstrapped: true, delivered: true, duplicate: false })
      .mockResolvedValueOnce(null);

    await expect(bootstrapTerminalSession("pty-1", "bun run dev\n")).resolves.toEqual({
      bootstrapped: true,
      delivered: true,
      duplicate: false,
    });
    await expect(awaitEnvironmentSetupSession("env-1", 2_500)).resolves.toBeNull();
    expect(invokeMock.mock.calls).toEqual([
      ["bootstrap_terminal_session", { sessionId: "pty-1", data: "bun run dev\n" }],
      ["await_environment_setup_session", { environmentId: "env-1", timeoutMs: 2_500 }],
    ]);
  });

  test("forwards initial attachments and pane-layout intents exactly", async () => {
    const attachments = [{ id: "image-1", name: "diagram.png", base64Data: "cGl4ZWxz" }];
    invokeMock
      .mockResolvedValueOnce([{ name: "diagram.png", path: "/workspace/diagram.png" }])
      .mockResolvedValueOnce({ revision: 2 });
    const layout = {
      version: 2,
      containerId: "container-1",
      root: { kind: "leaf" as const, id: "default", tabs: [], activeTabId: "" },
      activePaneId: "default",
    };
    const selectionIntent = { activePaneId: "default", activeTabIds: { default: "tab-1" } };

    await writeInitialPromptAttachments("env-1", attachments);
    await applyPaneLayoutIntent("env-1", layout, layout, selectionIntent);

    expect(invokeMock.mock.calls).toEqual([
      ["write_initial_prompt_attachments", { environmentId: "env-1", attachments }],
      [
        "apply_pane_layout_intent",
        {
          environmentId: "env-1",
          baseLayout: layout,
          desiredLayout: layout,
          selectionIntent,
        },
      ],
    ]);
  });

  test("requests an environment-scoped Claude model catalog refresh", async () => {
    const snapshot = {
      environmentId: "env-1",
      models: [{ id: "claude-opus-5", name: "Claude Opus 5" }],
      source: "sdk" as const,
      fetchedAt: "2026-07-25T12:00:00.000Z",
      stale: false,
    };
    invokeMock.mockResolvedValue(snapshot);

    await expect(getClaudeModelCatalog("env-1", true)).resolves.toEqual(snapshot);
    expect(invokeMock).toHaveBeenCalledWith("get_claude_model_catalog", {
      environmentId: "env-1",
      forceRefresh: true,
    });
  });

  test("loads the durable OpenCode model catalogue", async () => {
    const snapshot = {
      schemaVersion: 2 as const,
      projectId: "project-1",
      catalogVersion: "catalog-v1",
      updatedAt: "2026-07-27T12:00:00.000Z",
      models: [
        {
          id: "openrouter/anthropic/claude-sonnet",
          name: "Claude Sonnet",
          provider: "openrouter",
        },
      ],
    };
    invokeMock.mockResolvedValue(snapshot);

    await expect(getCachedOpenCodeModelCatalog("project-1")).resolves.toEqual(snapshot);
    expect(invokeMock.mock.calls).toEqual([
      ["get_opencode_model_catalog_cache", { projectId: "project-1" }],
    ]);
  });

  test("loads the host-wide agent model catalogue", async () => {
    const cache = {
      schemaVersion: 1 as const,
      claude: {
        updatedAt: "2026-07-30T10:00:00.000Z",
        models: [{ id: "claude-opus-5", name: "Claude Opus 5" }],
      },
    };
    invokeMock.mockResolvedValue(cache);

    await expect(getAgentModelCatalogCache()).resolves.toEqual(cache);

    expect(invokeMock.mock.calls).toEqual([["get_agent_model_catalog_cache"]]);
  });

  test("seeds the workspace catalogue when requested", async () => {
    const cache = { schemaVersion: 1 as const };
    invokeMock.mockResolvedValue(cache);

    await expect(getAgentModelCatalogCache(undefined, { seed: true })).resolves.toEqual(cache);
    expect(invokeMock).toHaveBeenCalledWith("get_agent_model_catalog_cache", { seed: true });
  });

  test("asks for the stored cache only, without a seed, for startup's first read", async () => {
    const cache = { schemaVersion: 1 as const };
    invokeMock.mockResolvedValue(cache);

    await expect(getAgentModelCatalogCache(undefined, { seed: false })).resolves.toEqual(cache);
    expect(invokeMock).toHaveBeenCalledWith("get_agent_model_catalog_cache", { seed: false });
  });

  test("reads and seeds the selected machine's catalogue", async () => {
    const cache = { schemaVersion: 1 as const };
    const machine = "catalogue-node" as BackendId;
    const remote = spyOn(portalStore, "invokeOnNode").mockResolvedValue(cache);
    try {
      await expect(getAgentModelCatalogCache(machine)).resolves.toEqual(cache);
      await expect(getAgentModelCatalogCache(machine, { seed: true })).resolves.toEqual(cache);
      expect(remote.mock.calls).toEqual([
        [machine, "get_agent_model_catalog_cache", {}],
        [machine, "get_agent_model_catalog_cache", { seed: true }],
      ]);
      expect(invokeMock).not.toHaveBeenCalled();
    } finally {
      remote.mockRestore();
    }
  });

  test("distinguishes successful, empty, and failed ensured catalogue outcomes", async () => {
    const piModels = [
      {
        platform: "pi" as const,
        id: "openai-codex/gpt-5.4",
        label: "GPT-5.4",
        supportsSpeed: false,
        supportsMode: false,
      },
    ];
    invokeMock.mockResolvedValueOnce(piModels);
    await expect(ensureHostPiModelCatalog()).resolves.toEqual(piModels);

    invokeMock.mockResolvedValueOnce({ models: piModels, status: "ready" });
    await expect(getNativeAgentModelCatalog("env-1", "pi")).resolves.toEqual(piModels);

    invokeMock.mockResolvedValueOnce({ models: [], status: "empty" });
    await expect(getNativeAgentModelCatalog("env-1", "pi")).resolves.toEqual([]);

    invokeMock.mockResolvedValueOnce({ models: [], status: "failed" });
    await expect(getNativeAgentModelCatalog("env-1", "pi")).rejects.toThrow(
      /temporarily unavailable/,
    );

    expect(invokeMock.mock.calls).toEqual([
      ["ensure_host_pi_model_catalog"],
      ["get_native_agent_model_catalog", { environmentId: "env-1", ensureAgent: "pi" }],
      ["get_native_agent_model_catalog", { environmentId: "env-1", ensureAgent: "pi" }],
      ["get_native_agent_model_catalog", { environmentId: "env-1", ensureAgent: "pi" }],
    ]);
  });

  test("calls the create-environment Electron command with naming prompt", async () => {
    await createEnvironment(
      "project-1",
      undefined,
      "restricted",
      undefined,
      [{ hostPort: 5173, containerPort: 5173, protocol: "tcp" }],
      "containerized",
      "Build task\n\nShip the feature",
    );

    expect(invokeMock.mock.calls).toEqual([
      [
        "create_environment",
        {
          projectId: "project-1",
          name: undefined,
          networkAccessMode: "restricted",
          initialPrompt: undefined,
          portMappings: [{ hostPort: 5173, containerPort: 5173, protocol: "tcp" }],
          environmentType: "containerized",
          namingPrompt: "Build task\n\nShip the feature",
        },
      ],
    ]);
  });

  test("persists a build pipeline association when creating an environment", async () => {
    await createEnvironment(
      "project-1",
      undefined,
      "full",
      undefined,
      undefined,
      "local",
      undefined,
      "pipeline-42",
    );

    expect(invokeMock.mock.calls).toEqual([
      [
        "create_environment",
        {
          projectId: "project-1",
          name: undefined,
          networkAccessMode: "full",
          initialPrompt: undefined,
          portMappings: undefined,
          environmentType: "local",
          namingPrompt: undefined,
          buildPipelineId: "pipeline-42",
        },
      ],
    ]);
  });

  test("an explicit stopped create is recorded by the owner, never by the legacy create", async () => {
    invokeMock
      .mockResolvedValueOnce({ namespace: "n", installationId: "owner", operation: null })
      .mockResolvedValueOnce({ id: "stopped", ownerManagedLaunch: true });
    const launch = {
      start: false,
      agentSettings: {
        defaultAgent: "codex" as const,
        platforms: { codex: { mode: "native" as const } },
      },
      interactionMode: "task" as const,
    };
    await createEnvironment(
      "project-1",
      undefined,
      "restricted",
      undefined,
      undefined,
      "local",
      undefined,
      undefined,
      undefined,
      undefined,
      launch,
    );
    expect(invokeMock.mock.calls.map(([command]) => command)).toEqual([
      "get_environment_work",
      "launch_environment",
    ]);
    expect(invokeMock).toHaveBeenLastCalledWith(
      "launch_environment",
      expect.objectContaining({
        start: false,
        source: expect.objectContaining({ kind: "create" }),
      }),
    );
    // A deferred opening agent cannot ride on a stopped create.
    invokeMock.mockClear();
    await expect(
      createEnvironment(
        "project-1",
        undefined,
        "restricted",
        undefined,
        undefined,
        "local",
        undefined,
        undefined,
        undefined,
        undefined,
        { ...launch, pendingAgentLaunch: true },
      ),
    ).rejects.toThrow("requires starting");
    expect(invokeMock).not.toHaveBeenCalled();
  });

  test("a recovered launch keeps the selection guard, so selecting it never starts it", async () => {
    const { startsOnSelection } = await import("@/lib/environment-auto-start");
    invokeMock
      .mockResolvedValueOnce({ namespace: "n", installationId: "owner", operation: null })
      .mockRejectedValueOnce(new Error("lost reply"))
      .mockResolvedValueOnce({
        namespace: "n",
        installationId: "owner",
        operation: {
          operationId: "op",
          revision: 3,
          stage: "setup",
          state: "running",
          kind: "fork",
          targetId: "env-source",
          environmentId: "fork",
          actions: ["refresh"],
        },
      })
      .mockResolvedValueOnce({ id: "fork", environmentType: "local", status: "stopped" });
    const recovered = await forkEnvironment("env-source", "local");
    expect(recovered).toMatchObject({ id: "fork", ownerManagedLaunch: true });
    expect(startsOnSelection(recovered)).toBe(false);
  });

  test("calls the fork-environment Electron command", async () => {
    invokeMock
      .mockResolvedValueOnce({ namespace: "n", installationId: "owner", operation: null })
      .mockResolvedValueOnce({ id: "fork" });
    await forkEnvironment("env-source", "local");
    expect(invokeMock).toHaveBeenLastCalledWith(
      "launch_environment",
      expect.objectContaining({
        start: true,
        source: { kind: "fork", environmentId: "env-source" },
        environmentType: "local",
      }),
    );
  });

  test("calls the read-only environment snapshot command", async () => {
    invokeMock.mockResolvedValue([]);

    await expect(getEnvironmentSnapshots("project-1")).resolves.toEqual([]);
    expect(invokeMock.mock.calls).toEqual([
      ["get_environment_snapshots", { projectId: "project-1", omitSettledInitialPrompt: true }],
    ]);
  });

  test("guards unread clears with the activity token observed by the client", async () => {
    await setEnvironmentUnread("env-1", false, "2026-07-23T11:12:14.000Z");

    expect(invokeMock.mock.calls).toEqual([
      [
        "set_environment_unread",
        {
          environmentId: "env-1",
          unread: false,
          expectedLastActivityAt: "2026-07-23T11:12:14.000Z",
        },
      ],
    ]);

    invokeMock.mockClear();
    await setEnvironmentUnread("env-legacy", false, null);
    expect(invokeMock).toHaveBeenCalledWith("set_environment_unread", {
      environmentId: "env-legacy",
      unread: false,
      expectedLastActivityAt: null,
    });
  });

  test("exposes build-pipeline reads and backend-owned deletion", async () => {
    await backendWrappers.getBuildPipeline("pipeline-1");
    await backendWrappers.getBuildPipelineSessionProjection({
      pipelineId: "pipeline-1",
      sessionKey: "session-key",
      refreshUsage: true,
    });
    await backendWrappers.listBuildPipelines("project-1");
    await backendWrappers.deleteBuildPipeline("pipeline-1");

    expect(invokeMock.mock.calls).toEqual([
      ["get_build_pipeline", { pipelineId: "pipeline-1" }],
      [
        "get_build_pipeline_session_projection",
        { pipelineId: "pipeline-1", sessionKey: "session-key", refreshUsage: true },
      ],
      ["list_build_pipelines", { projectId: "project-1" }],
      ["delete_build_pipeline", { pipelineId: "pipeline-1" }],
    ]);
  });

  test("forwards only explicit backend-owned pipeline controls", async () => {
    const input = {
      taskId: "task-1",
      projectId: "project-1",
      environmentType: "local" as const,
      agentType: "codex" as const,
      taskTitle: "Backend pipeline",
      taskSnapshot: {
        title: "Backend pipeline",
        description: "",
        acceptanceCriteria: "",
        comments: [],
        images: [],
      },
      featurePlanId: "feature-1",
    };

    await backendWrappers.startBuildPipeline(input);
    await backendWrappers.pauseBuildPipeline("pipeline-1");
    await backendWrappers.resumeBuildPipeline("pipeline-1");
    await backendWrappers.cancelBuildPipeline("pipeline-1");
    await backendWrappers.retryBuildPipelineCompletionComment("pipeline-1");
    await backendWrappers.sendBuildPipelineMessage("pipeline-1", "ship it");
    await backendWrappers.steerBuildPipeline("pipeline-1", "use the helper");
    await backendWrappers.steerQueuedBuildPipelineMessage("pipeline-1", "message-1");
    await backendWrappers.removeQueuedBuildPipelineMessage("pipeline-1", "message-2");
    await backendWrappers.retryBuildPipelineStage("pipeline-1");
    await backendWrappers.restartBuildPipelineStep("pipeline-1", "review-session");
    await backendWrappers.skipBuildPipelineStep("pipeline-1", "verify-session");
    await backendWrappers.acceptBuildPipelineTest(
      "pipeline-1",
      "t1",
      "The site is down.",
      "result-1",
    );
    await backendWrappers.previewBuildPipelineCodeRewind("pipeline-1", "build-session");
    await backendWrappers.rewindBuildPipelineCode("pipeline-1", "build-session", "c".repeat(40));
    await backendWrappers.retryBuildPipelineReviewer("pipeline-1", "reviewer-2");
    await backendWrappers.restartBuildPipelineReviewer("pipeline-1", "reviewer-2");
    await backendWrappers.stopBuildPipelineReviewer("pipeline-1", "reviewer-2");
    await backendWrappers.restartBuildPipelineCurrentStep("pipeline-1");
    await backendWrappers.retryBuildPipelineInteractionFailure("pipeline-1");

    expect(invokeMock.mock.calls).toEqual([
      ["start_build_pipeline", input],
      ["pause_build_pipeline", { pipelineId: "pipeline-1" }],
      ["resume_build_pipeline", { pipelineId: "pipeline-1" }],
      ["cancel_build_pipeline", { pipelineId: "pipeline-1" }],
      [
        "retry_build_pipeline_completion_comment",
        {
          pipelineId: "pipeline-1",
        },
      ],
      [
        "send_build_pipeline_message",
        {
          pipelineId: "pipeline-1",
          text: "ship it",
        },
      ],
      ["steer_build_pipeline", { pipelineId: "pipeline-1", text: "use the helper" }],
      ["steer_queued_build_pipeline_message", { pipelineId: "pipeline-1", messageId: "message-1" }],
      [
        "remove_queued_build_pipeline_message",
        { pipelineId: "pipeline-1", messageId: "message-2" },
      ],
      ["retry_build_pipeline_stage", { pipelineId: "pipeline-1" }],
      ["restart_build_pipeline_step", { pipelineId: "pipeline-1", stageId: "review-session" }],
      ["skip_build_pipeline_step", { pipelineId: "pipeline-1", stageId: "verify-session" }],
      [
        "accept_build_pipeline_test",
        {
          pipelineId: "pipeline-1",
          itemId: "t1",
          reason: "The site is down.",
          resultKey: "result-1",
        },
      ],
      [
        "preview_build_pipeline_code_rewind",
        { pipelineId: "pipeline-1", stageId: "build-session" },
      ],
      [
        "rewind_build_pipeline_code",
        { pipelineId: "pipeline-1", stageId: "build-session", expectedHead: "c".repeat(40) },
      ],
      ["retry_build_pipeline_reviewer", { pipelineId: "pipeline-1", reviewerId: "reviewer-2" }],
      ["restart_build_pipeline_reviewer", { pipelineId: "pipeline-1", reviewerId: "reviewer-2" }],
      ["stop_build_pipeline_reviewer", { pipelineId: "pipeline-1", reviewerId: "reviewer-2" }],
      ["restart_build_pipeline_current_step", { pipelineId: "pipeline-1" }],
      [
        "retry_build_pipeline_interaction_failure",
        {
          pipelineId: "pipeline-1",
        },
      ],
    ]);
  });

  test("forwards authoritative PR-monitor and completion-refresh commands exactly", async () => {
    await backendWrappers.getPrMonitorState();
    await backendWrappers.prMonitorWatch("env-1", "merge-pending");
    await backendWrappers.armPrRefreshAfterAgentCompletion("env-1");
    await backendWrappers.disarmPrRefreshAfterAgentCompletion("env-1", "armed-at-1");

    expect(invokeMock.mock.calls).toEqual([
      ["get_pr_monitor_state"],
      [
        "pr_monitor_watch",
        {
          environmentId: "env-1",
          mode: "merge-pending",
        },
      ],
      ["arm_pr_refresh_after_agent_completion", { environmentId: "env-1" }],
      [
        "disarm_pr_refresh_after_agent_completion",
        {
          environmentId: "env-1",
          armedAt: "armed-at-1",
        },
      ],
    ]);
  });

  test("sends a known revision only for conditional view snapshot reads", async () => {
    const known = { generation: "gen-1", revision: 7 };
    await backendWrappers.getPrMonitorState(known);
    await backendWrappers.getEnvironmentDiffStats(known);
    await backendWrappers.getEnvironmentDiffStats(undefined);

    expect(invokeMock.mock.calls).toEqual([
      ["get_pr_monitor_state", { knownGeneration: "gen-1", knownRevision: 7 }],
      ["get_environment_diff_stats", { knownGeneration: "gen-1", knownRevision: 7 }],
      ["get_environment_diff_stats"],
    ]);
  });

  test("forwards backend-owned prompt-queue mutations exactly", async () => {
    const message = { id: "message-1", text: "Ship it" };

    await backendWrappers.getPromptQueue("codex\u0000env-1:tab-1");
    await backendWrappers.listPromptQueues("env-1");
    await backendWrappers.enqueuePromptQueueMessage("codex\u0000env-1:tab-1", "env-1", message);
    await backendWrappers.movePromptQueueMessage(
      "codex\u0000env-1:tab-1",
      "env-1",
      "message-1",
      "up",
    );
    await backendWrappers.removePromptQueueMessage("codex\u0000env-1:tab-1", "env-1", "message-1");
    await backendWrappers.retryPromptQueueDispatch("codex\u0000env-1:tab-1");

    expect(invokeMock.mock.calls).toEqual([
      ["get_prompt_queue", { queueKey: "codex\u0000env-1:tab-1" }],
      ["list_prompt_queues", { environmentId: "env-1" }],
      [
        "enqueue_prompt_queue_message",
        {
          queueKey: "codex\u0000env-1:tab-1",
          environmentId: "env-1",
          message,
        },
      ],
      [
        "move_prompt_queue_message",
        {
          queueKey: "codex\u0000env-1:tab-1",
          environmentId: "env-1",
          messageId: "message-1",
          direction: "up",
        },
      ],
      [
        "remove_prompt_queue_message",
        {
          queueKey: "codex\u0000env-1:tab-1",
          environmentId: "env-1",
          messageId: "message-1",
        },
      ],
      [
        "retry_prompt_queue_dispatch",
        {
          queueKey: "codex\u0000env-1:tab-1",
        },
      ],
    ]);
  });

  test("forwards draft compare-and-swap revisions exactly", async () => {
    await backendWrappers.saveComposeDraft(
      "compose:env-1:tab",
      "environment",
      "env-1",
      { text: "draft" },
      3,
    );
    await backendWrappers.deleteComposeDraft("compose:env-1:tab", 4);
    await backendWrappers.saveFileDraft(
      "file:env-1:index",
      "env-1",
      "src/index.ts",
      "edited",
      "disk",
      7,
    );
    await backendWrappers.deleteFileDraft("file:env-1:index", 8);

    expect(invokeMock.mock.calls).toEqual([
      [
        "save_compose_draft",
        {
          draftKey: "compose:env-1:tab",
          ownerType: "environment",
          ownerId: "env-1",
          value: { text: "draft" },
          expectedRevision: 3,
          // Revision and time only (network-bytes 1001).
          answer: "revision",
        },
      ],
      [
        "delete_compose_draft",
        {
          draftKey: "compose:env-1:tab",
          expectedRevision: 4,
        },
      ],
      [
        "save_file_draft",
        {
          draftKey: "file:env-1:index",
          environmentId: "env-1",
          filePath: "src/index.ts",
          content: "edited",
          originalContent: "disk",
          expectedRevision: 7,
        },
      ],
      [
        "delete_file_draft",
        {
          draftKey: "file:env-1:index",
          expectedRevision: 8,
        },
      ],
    ]);
  });

  test("creates environment-tracked local and container terminal sessions", async () => {
    const localResult = { sessionId: "local-session", created: true, bootstrapped: false };
    invokeMock.mockResolvedValueOnce(localResult);
    await expect(
      createLocalTerminalSession("env-local", 100, 30, true, "tab-local"),
    ).resolves.toEqual(localResult);

    const containerResult = { sessionId: "container-session", created: false, bootstrapped: true };
    invokeMock.mockResolvedValueOnce(containerResult);
    await expect(
      createTerminalSession(
        "container-1",
        120,
        40,
        undefined,
        true,
        "env-container",
        "tab-container",
      ),
    ).resolves.toEqual(containerResult);

    expect(invokeMock.mock.calls).toEqual([
      [
        "create_local_terminal_session",
        {
          environmentId: "env-local",
          cols: 100,
          rows: 30,
          trackEnvironmentActivity: true,
          terminalKey: "tab-local",
        },
      ],
      [
        "create_terminal_session",
        {
          containerId: "container-1",
          cols: 120,
          rows: 40,
          user: undefined,
          trackEnvironmentActivity: true,
          environmentId: "env-container",
          terminalKey: "tab-container",
        },
      ],
    ]);
  });

  test("rejects malformed terminal creation results at the native boundary", async () => {
    for (const malformed of [
      undefined,
      {},
      { sessionId: "", created: true },
      { sessionId: "terminal-1", created: "yes" },
    ]) {
      invokeMock.mockResolvedValueOnce(malformed);
      await expect(createTerminalSession("container-1", 80, 24)).rejects.toThrow(
        "invalid terminal session result",
      );
    }

    invokeMock.mockResolvedValueOnce({ sessionId: 42, created: false });
    await expect(createLocalTerminalSession("env-1", 80, 24)).rejects.toThrow(
      "invalid terminal session result",
    );
  });

  test("returns the revisioned terminal output snapshot with its generation", async () => {
    const snapshot = {
      output: "ready\r\n",
      revision: 7,
      generation: 3,
      truncated: false,
    };
    invokeMock.mockResolvedValueOnce(snapshot);

    await expect(getTerminalOutputSnapshot("terminal-1")).resolves.toEqual(snapshot);
    expect(invokeMock.mock.calls).toEqual([
      ["get_terminal_output_snapshot", { sessionId: "terminal-1" }],
    ]);
  });

  test("normalizes legacy snapshots and rejects malformed snapshot cursors", async () => {
    invokeMock.mockResolvedValueOnce({
      output: "legacy",
      revision: 1,
      generation: 2,
    });
    await expect(getTerminalOutputSnapshot("terminal-1")).resolves.toEqual({
      output: "legacy",
      revision: 1,
      generation: 2,
      truncated: false,
    });

    for (const malformed of [
      null,
      { output: 1, revision: 1, generation: 1 },
      { output: "", revision: -1, generation: 1 },
      { output: "", revision: 1.5, generation: 1 },
      { output: "", revision: 1, generation: Number.NaN },
      { output: "", revision: 1, generation: 1, truncated: "yes" },
    ]) {
      invokeMock.mockResolvedValueOnce(malformed);
      await expect(getTerminalOutputSnapshot("terminal-1")).rejects.toThrow(
        "invalid terminal output snapshot",
      );
    }
  });

  test("calls Linear Electron commands with expected payloads", async () => {
    await getLinearConnection();
    await connectLinear("lin_api_secret");
    await getLinearIssues();
    await getLinearIssue("ENG-123");
    await disconnectLinear();

    expect(invokeMock.mock.calls).toEqual([
      ["get_linear_connection"],
      ["connect_linear", { apiKey: "lin_api_secret" }],
      ["get_linear_issues"],
      ["get_linear_issue", { issueId: "ENG-123" }],
      ["disconnect_linear"],
    ]);
  });

  test("calls GitHub issue Electron commands with project-scoped payloads", async () => {
    await getGitHubIssues("project-1");
    await getGitHubIssue("project-1", 42);
    await updateGitHubIssue("project-1", 42, { title: "Title", body: "Body" });
    await updateGitHubIssueStatus("project-1", 42, "inprogress");
    await addGitHubIssueComment("project-1", 42, "Comment");
    await updateGitHubIssueComment("project-1", 42, 9001, "Edited");
    await closeGitHubIssue("project-1", 42);

    expect(invokeMock.mock.calls).toEqual([
      ["get_github_issues", { projectId: "project-1" }],
      ["get_github_issue", { projectId: "project-1", issueNumber: 42 }],
      [
        "update_github_issue",
        {
          projectId: "project-1",
          issueNumber: 42,
          title: "Title",
          body: "Body",
        },
      ],
      [
        "update_github_issue_status",
        {
          projectId: "project-1",
          issueNumber: 42,
          status: "inprogress",
        },
      ],
      [
        "add_github_issue_comment",
        {
          projectId: "project-1",
          issueNumber: 42,
          body: "Comment",
        },
      ],
      [
        "update_github_issue_comment",
        {
          projectId: "project-1",
          issueNumber: 42,
          commentId: 9001,
          body: "Edited",
        },
      ],
      ["close_github_issue", { projectId: "project-1", issueNumber: 42 }],
    ]);
  });

  test("uses the write-only GitHub token command for replacement and clearing", async () => {
    const configured = {
      version: "1.0",
      global: { githubTokenConfigured: true },
      repositories: {},
    } as AppConfig;
    const cleared = {
      version: "1.0",
      global: { githubTokenConfigured: false },
      repositories: {},
    } as AppConfig;
    invokeMock.mockResolvedValueOnce(configured).mockResolvedValueOnce(cleared);

    await expect(setGitHubToken("ghp_replacement")).resolves.toBe(configured);
    await expect(setGitHubToken(null)).resolves.toBe(cleared);

    expect(invokeMock.mock.calls).toEqual([
      ["set_github_token", { token: "ghp_replacement" }],
      ["set_github_token", { token: null }],
    ]);
  });

  test("uses the write-only Cursor API key command for replacement and clearing", async () => {
    const configured = {
      version: "1.0",
      global: { cursorApiKeyConfigured: true },
      repositories: {},
    } as AppConfig;
    const cleared = {
      version: "1.0",
      global: { cursorApiKeyConfigured: false },
      repositories: {},
    } as AppConfig;
    invokeMock.mockResolvedValueOnce(configured).mockResolvedValueOnce(cleared);

    await expect(setCursorApiKey("cursor_replacement")).resolves.toBe(configured);
    await expect(setCursorApiKey(null)).resolves.toBe(cleared);

    expect(invokeMock.mock.calls).toEqual([
      ["set_cursor_api_key", { apiKey: "cursor_replacement" }],
      ["set_cursor_api_key", { apiKey: null }],
    ]);
  });

  test("uses the write-only Anthropic API key command for replacement and clearing", async () => {
    const configured = {
      version: "1.0",
      global: { anthropicApiKeyConfigured: true },
      repositories: {},
    } as AppConfig;
    const cleared = {
      version: "1.0",
      global: { anthropicApiKeyConfigured: false },
      repositories: {},
    } as AppConfig;
    invokeMock.mockResolvedValueOnce(configured).mockResolvedValueOnce(cleared);

    await expect(setAnthropicApiKey("anthropic_replacement")).resolves.toBe(configured);
    await expect(setAnthropicApiKey(null)).resolves.toBe(cleared);

    expect(invokeMock.mock.calls).toEqual([
      ["set_anthropic_api_key", { apiKey: "anthropic_replacement" }],
      ["set_anthropic_api_key", { apiKey: null }],
    ]);
  });

  test("uses the write-only OpenCode Zen API key command for replacement and clearing", async () => {
    const configured = {
      version: "1.0",
      global: { openCodeZenApiKeyConfigured: true },
      repositories: {},
    } as AppConfig;
    const cleared = {
      version: "1.0",
      global: { openCodeZenApiKeyConfigured: false },
      repositories: {},
    } as AppConfig;
    invokeMock.mockResolvedValueOnce(configured).mockResolvedValueOnce(cleared);

    await expect(setOpenCodeZenApiKey("zen_replacement")).resolves.toBe(configured);
    await expect(setOpenCodeZenApiKey(null)).resolves.toBe(cleared);

    expect(invokeMock.mock.calls).toEqual([
      ["set_opencode_zen_api_key", { apiKey: "zen_replacement" }],
      ["set_opencode_zen_api_key", { apiKey: null }],
    ]);
  });

  test("reads plan usage and forwards an explicit force flag only when refreshed", async () => {
    const snapshot: PlanUsageSnapshot = {
      platform: "opencode",
      status: "ok",
      windows: [],
      fetchedAt: "2026-09-11T18:32:00.000Z",
    };
    invokeMock.mockResolvedValueOnce(snapshot).mockResolvedValueOnce(snapshot);

    await expect(getPlanUsage("opencode")).resolves.toBe(snapshot);
    await expect(getPlanUsage("opencode", { force: true })).resolves.toBe(snapshot);

    expect(invokeMock.mock.calls).toEqual([
      ["get_plan_usage", { platform: "opencode" }],
      ["get_plan_usage", { platform: "opencode", force: true }],
    ]);
  });

  test("refreshes running containers from the backend-selected GitHub credential source", async () => {
    const result = { updated: ["env-1"], failed: [] };
    invokeMock.mockResolvedValueOnce(result);

    // Decoded with the command's result schema (plan item 7003): equal, not the same object.
    await expect(propagateGithubCredentialsToContainers()).resolves.toEqual(result);
    expect(invokeMock.mock.calls).toEqual([["propagate_github_token_to_containers", {}]]);
  });

  test("reports the backend-selected GitHub credential source and availability", async () => {
    const status = { source: "host-cli" as const, available: true };
    invokeMock.mockResolvedValueOnce(status);

    await expect(getContainerGitHubCredentialStatus()).resolves.toBe(status);
    expect(invokeMock.mock.calls).toEqual([["get_container_github_credential_status"]]);
  });

  test("forwards exact pane layout command payloads and results", async () => {
    const layout = {
      version: 1,
      environmentId: "env-1",
      containerId: "container-1",
      activePaneId: "pane-1",
      root: { kind: "leaf" as const, id: "pane-1", tabs: [], activeTabId: null },
      updatedAt: "2026-07-16T00:00:00.000Z",
      revision: 2,
    };
    invokeMock.mockResolvedValueOnce(layout);
    await expect(getPaneLayout("env-1")).resolves.toEqual(layout);

    invokeMock.mockResolvedValueOnce(layout);
    await expect(
      savePaneLayout(
        "env-1",
        {
          version: layout.version,
          containerId: layout.containerId,
          activePaneId: layout.activePaneId,
          root: layout.root,
        },
        1,
      ),
    ).resolves.toEqual(layout);
    await expect(deletePaneLayout("env-1")).resolves.toBeUndefined();
    await expect(deletePaneLayout("env-1", 2)).resolves.toBeUndefined();

    expect(invokeMock.mock.calls).toEqual([
      ["get_pane_layout", { environmentId: "env-1" }],
      [
        "save_pane_layout",
        {
          environmentId: "env-1",
          layout: {
            version: 1,
            containerId: "container-1",
            activePaneId: "pane-1",
            root: layout.root,
          },
          expectedRevision: 1,
        },
      ],
      ["delete_pane_layout", { environmentId: "env-1" }],
      ["delete_pane_layout", { environmentId: "env-1", expectedRevision: 2 }],
    ]);
  });
});

describe("backend web client wrappers", () => {
  test("uses the Electron preload API for status and transitions", async () => {
    const status = { enabled: true, running: true, url: "http://100.88.12.3:34121/", error: null };
    const getStatus = mock(async () => status);
    const setEnabled = mock(async (enabled: boolean) => ({
      ...status,
      enabled,
      running: enabled,
      url: enabled ? status.url : null,
    }));
    const resetServe = mock(async () => status);
    const tokenSettings = { token: "test-token-123456", editable: true, source: "file" as const };
    const getTokenSettings = mock(async () => tokenSettings);
    const setToken = mock(async (token: string) => ({ ...tokenSettings, token }));
    window.orkestrator = {
      ...originalOrkestrator!,
      webClient: { getStatus, setEnabled, resetServe, getTokenSettings, setToken },
    };

    await expect(getWebClientStatus()).resolves.toEqual(status);
    await expect(setWebClientEnabled(false)).resolves.toMatchObject({
      enabled: false,
      running: false,
    });
    await expect(resetWebClientServe()).resolves.toEqual(status);
    await expect(getGatewayTokenSettings()).resolves.toEqual(tokenSettings);
    await expect(setGatewayToken("replacement-token-123456")).resolves.toMatchObject({
      token: "replacement-token-123456",
    });
    expect(getStatus).toHaveBeenCalledTimes(1);
    expect(setEnabled).toHaveBeenCalledWith(false);
    expect(resetServe).toHaveBeenCalledTimes(1);
    expect(setToken).toHaveBeenCalledWith("replacement-token-123456");
  });

  test("reports the current browser origin as running in authenticated gateway mode", async () => {
    window.orkestrator = undefined;
    window.orkestratorGateway = { enabled: true };

    await expect(getWebClientStatus()).resolves.toEqual({
      enabled: true,
      running: true,
      url: `${window.location.origin}/`,
      error: null,
    });
  });

  test("reports the configured direct backend origin in public-client mode", async () => {
    window.orkestrator = undefined;
    window.orkestratorGateway = {
      enabled: true,
      baseUrl: "https://workstation.tailnet.ts.net/",
    };

    await expect(getWebClientStatus()).resolves.toEqual({
      enabled: true,
      running: true,
      url: "https://workstation.tailnet.ts.net/",
      error: null,
    });
  });

  test("rejects status and mutations outside Electron or gateway mode", async () => {
    window.orkestrator = undefined;
    window.orkestratorGateway = undefined;

    await expect(getWebClientStatus()).rejects.toThrow("only available in the desktop app");
    await expect(setWebClientEnabled(true)).rejects.toThrow("only available in the desktop app");
    await expect(resetWebClientServe()).rejects.toThrow("only available for the local desktop app");
    await expect(getGatewayTokenSettings()).rejects.toThrow("unavailable");
    await expect(setGatewayToken("replacement-token-123456")).rejects.toThrow("unavailable");
  });
});

describe("backend native agent and review workflow wrappers", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    invokeMock.mockResolvedValue(undefined);
  });

  test("ensures native sessions with full and minimal payloads", async () => {
    const session = {
      version: 1 as const,
      key: "native-session-key",
      environmentId: "env-1",
      agent: "codex" as const,
      logicalSessionKey: "review-1",
      providerSessionId: "provider-1",
      origin: "interactive-native" as const,
      interactionPolicy: {
        version: 1 as const,
        mode: "interactive" as const,
        input: "await-user" as const,
        authorization: "await-user" as const,
        unknown: "deny-and-fail" as const,
      },
      createdAt: "2026-07-29T12:00:00.000Z",
      updatedAt: "2026-07-29T12:00:00.000Z",
    };
    invokeMock.mockResolvedValueOnce(session);

    const fullInput = {
      environmentId: "env-1",
      agent: "codex" as const,
      logicalSessionKey: "review-1",
      origin: "build-pipeline" as const,
      interactionPolicy: UNATTENDED_AGENT_INTERACTION_POLICY,
      title: "Review",
      model: "gpt-5.6-sol",
      reasoningEffort: "high",
      phase: "review" as const,
    };
    await expect(backendWrappers.ensureNativeAgentSession(fullInput)).resolves.toBe(session);
    expect(invokeMock).toHaveBeenLastCalledWith("ensure_native_agent_session", fullInput);

    const minimalInput = {
      environmentId: "env-2",
      agent: "opencode" as const,
      logicalSessionKey: "build-1",
    };
    await backendWrappers.ensureNativeAgentSession(minimalInput);
    expect(invokeMock).toHaveBeenLastCalledWith("ensure_native_agent_session", minimalInput);
    const minimalPayload = invokeMock.mock.calls.at(-1)?.[1] as Record<string, unknown>;
    expect(minimalPayload).not.toHaveProperty("title");
    expect(minimalPayload).not.toHaveProperty("origin");
    expect(minimalPayload).not.toHaveProperty("interactionPolicy");
    expect(minimalPayload).not.toHaveProperty("model");
    expect(minimalPayload).not.toHaveProperty("reasoningEffort");
    expect(minimalPayload).not.toHaveProperty("phase");
  });

  test("adopts native sessions with full and minimal payloads", async () => {
    const adopted = {
      version: 1 as const,
      key: "native-session-key",
      environmentId: "env-1",
      agent: "opencode" as const,
      logicalSessionKey: "fork-1",
      providerSessionId: "provider-new",
      origin: "interactive-native" as const,
      interactionPolicy: {
        version: 1 as const,
        mode: "interactive" as const,
        input: "await-user" as const,
        authorization: "await-user" as const,
        unknown: "deny-and-fail" as const,
      },
      createdAt: "2026-07-29T12:00:00.000Z",
      updatedAt: "2026-07-29T12:01:00.000Z",
    };
    invokeMock.mockResolvedValueOnce(adopted);

    const fullInput = {
      environmentId: "env-1",
      agent: "opencode" as const,
      logicalSessionKey: "fork-1",
      origin: "build-pipeline" as const,
      interactionPolicy: UNATTENDED_AGENT_INTERACTION_POLICY,
      providerSessionId: "provider-new",
      expectedProviderSessionId: "provider-old",
      controls: { modelId: "opencode-go/deepseek-v4-flash", reasoningId: "high" },
      model: "open-model",
      reasoningEffort: "medium",
      sessionMode: "build" as const,
      fastMode: true,
    };
    await expect(backendWrappers.adoptNativeAgentSession(fullInput)).resolves.toBe(adopted);
    expect(invokeMock).toHaveBeenLastCalledWith("adopt_native_agent_session", fullInput);

    const minimalInput = {
      environmentId: "env-2",
      agent: "claude" as const,
      logicalSessionKey: "resume-1",
      providerSessionId: "provider-2",
    };
    await backendWrappers.adoptNativeAgentSession(minimalInput);
    expect(invokeMock).toHaveBeenLastCalledWith("adopt_native_agent_session", minimalInput);
    const minimalPayload = invokeMock.mock.calls.at(-1)?.[1] as Record<string, unknown>;
    expect(minimalPayload).not.toHaveProperty("expectedProviderSessionId");
    expect(minimalPayload).not.toHaveProperty("origin");
    expect(minimalPayload).not.toHaveProperty("interactionPolicy");
    expect(minimalPayload).not.toHaveProperty("model");
    expect(minimalPayload).not.toHaveProperty("reasoningEffort");
    expect(minimalPayload).not.toHaveProperty("sessionMode");
    expect(minimalPayload).not.toHaveProperty("fastMode");
  });

  test("dispatches shared native-agent intents with an explicit outcome", async () => {
    invokeMock.mockResolvedValueOnce({
      outcome: "unknown",
      requestId: "request-stable",
      error: "response was lost",
    });
    const input = {
      environmentId: "env-1",
      agent: "cursor" as const,
      logicalSessionKey: "env-env-1:tab-1",
      prompt: "Continue",
      requestId: "request-stable",
      mode: "build" as const,
      fastMode: true,
    };

    await expect(backendWrappers.dispatchNativeAgentIntent(input)).resolves.toEqual({
      outcome: "unknown",
      requestId: "request-stable",
      error: "response was lost",
    });
    expect(invokeMock).toHaveBeenLastCalledWith("dispatch_native_agent_intent", {
      ...input,
      clientTimeZone: hostTimeZone(),
      userInteraction: true,
    });
  });

  test("maps every multi review command and spreads the launch intent", async () => {
    const input = {
      environmentId: "env-1",
      projectId: "project-1",
      targetBranch: "main",
      reviewInstruction: "Focus on correctness",
      reviewers: [
        { agent: "claude" as const, model: "opus" },
        { agent: "codex" as const, model: "gpt-5.6", reasoningEffort: "high" },
      ],
      addressFindingsModel: { agent: "codex" as const, model: "gpt-5.6" },
    };
    const workflow = { id: "multi-1" } as unknown as Awaited<
      ReturnType<typeof backendWrappers.startMultiReview>
    >;
    invokeMock.mockResolvedValue(workflow);

    await expect(backendWrappers.startMultiReview(input)).resolves.toBe(workflow);
    // Spread, not nested: the backend validates the launch intent at the top
    // level and rejects any key it does not recognise.
    expect(invokeMock).toHaveBeenLastCalledWith("start_multi_review", { ...input });

    const customAddressFindings = {
      workflowId: "multi-1",
      addressFindingsModel: { agent: "codex" as const, model: "gpt-5.4", reasoningEffort: "high" },
      instruction: "Fix the inactive-tab regression",
    };
    await expect(
      backendWrappers.startMultiReviewCustomAddressFindings(customAddressFindings),
    ).resolves.toBe(workflow);
    expect(invokeMock).toHaveBeenLastCalledWith(
      "start_multi_review_custom_fix",
      customAddressFindings,
    );

    const replacement = {
      environmentId: "env-1",
      tabId: "multi-review-fix:multi-1:launch-1",
      expectedProviderSessionId: "provider-fix",
      replacementProviderSessionId: "provider-replacement",
    };
    await expect(
      backendWrappers.recoverMultiReviewAddressFindingsSession(replacement),
    ).resolves.toBe(workflow);
    expect(invokeMock).toHaveBeenLastCalledWith("recover_multi_review_fix_session", replacement);

    for (const [method, command] of [
      [backendWrappers.addressMultiReviewFindings, "address_multi_review"],
      [backendWrappers.retryMultiReview, "retry_multi_review"],
      [backendWrappers.cancelMultiReview, "cancel_multi_review"],
      [backendWrappers.stopMultiReviewValidation, "stop_multi_review_validation"],
    ] as const) {
      await expect(method("multi-1")).resolves.toBe(workflow);
      expect(invokeMock).toHaveBeenLastCalledWith(command, { workflowId: "multi-1" });
    }

    await expect(backendWrappers.runMultiReviewTests("multi-1", true)).resolves.toBe(workflow);
    expect(invokeMock).toHaveBeenLastCalledWith("run_multi_review_tests", {
      workflowId: "multi-1",
      all: true,
    });

    await expect(
      backendWrappers.acceptMultiReviewTest("multi-1", "t1", "The site is down.", "result-1"),
    ).resolves.toBe(workflow);
    expect(invokeMock).toHaveBeenLastCalledWith("accept_multi_review_test", {
      workflowId: "multi-1",
      itemId: "t1",
      reason: "The site is down.",
      resultKey: "result-1",
    });

    // Stopping is reviewer-scoped: the workflow keeps running without it.
    await expect(backendWrappers.stopMultiReviewReviewer("multi-1", "reviewer-1")).resolves.toBe(
      workflow,
    );
    expect(invokeMock).toHaveBeenLastCalledWith("stop_multi_review_reviewer", {
      workflowId: "multi-1",
      reviewerId: "reviewer-1",
    });

    await expect(backendWrappers.restartMultiReviewReviewer("multi-1", "reviewer-1")).resolves.toBe(
      workflow,
    );
    expect(invokeMock).toHaveBeenLastCalledWith("restart_multi_review_reviewer", {
      workflowId: "multi-1",
      reviewerId: "reviewer-1",
    });

    await expect(backendWrappers.restartMultiReviewStep("multi-1", "consolidate")).resolves.toBe(
      workflow,
    );
    expect(invokeMock).toHaveBeenLastCalledWith("restart_multi_review_step", {
      workflowId: "multi-1",
      kind: "consolidate",
    });

    const restartModel = {
      agent: "claude" as const,
      model: "opus",
      reasoningEffort: "high",
    };
    await expect(
      backendWrappers.restartMultiReviewStep("multi-1", "consolidate", restartModel),
    ).resolves.toBe(workflow);
    expect(invokeMock).toHaveBeenLastCalledWith("restart_multi_review_step", {
      workflowId: "multi-1",
      kind: "consolidate",
      model: restartModel,
    });

    await expect(backendWrappers.pauseMultiReviewStep("multi-1", "consolidate")).resolves.toBe(
      workflow,
    );
    expect(invokeMock).toHaveBeenLastCalledWith("pause_multi_review_step", {
      workflowId: "multi-1",
      kind: "consolidate",
    });

    await expect(backendWrappers.resumeMultiReviewStep("multi-1", "consolidate")).resolves.toBe(
      workflow,
    );
    expect(invokeMock).toHaveBeenLastCalledWith("resume_multi_review_step", {
      workflowId: "multi-1",
      kind: "consolidate",
    });

    await expect(backendWrappers.unstickMultiReviewReviewer("multi-1", "reviewer-1")).resolves.toBe(
      workflow,
    );
    expect(invokeMock).toHaveBeenLastCalledWith("unstick_multi_review_reviewer", {
      workflowId: "multi-1",
      reviewerId: "reviewer-1",
    });

    await backendWrappers.getMultiReviewWorkflow("multi-1");
    expect(invokeMock).toHaveBeenLastCalledWith("get_multi_review_workflow", {
      workflowId: "multi-1",
    });
    await backendWrappers.listMultiReviewWorkflows("env-1");
    expect(invokeMock).toHaveBeenLastCalledWith("list_multi_review_workflows", {
      environmentId: "env-1",
    });
    await backendWrappers.deleteMultiReviewWorkflow("multi-1");
    expect(invokeMock).toHaveBeenLastCalledWith("delete_multi_review_workflow", {
      workflowId: "multi-1",
    });
  });
});

describe("backend command wrapper coverage", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    invokeMock.mockImplementation(async (command: unknown) => {
      // Machine-scoped wrappers reach the same boundary through the portal.
      if (command === "invoke_on_node") return { outcome: "ok", result: undefined };
      if (command === "read_file_base64") return btoa("binary");
      if (command === "await_bridge_ready") {
        return { status: "ready", port: 4321, authToken: "token" };
      }
      if (command === "get_build_pipeline") return null;
      if (
        command === "list_build_pipelines" ||
        command === "get_git_status" ||
        command === "get_file_tree" ||
        command === "get_local_git_status" ||
        command === "get_local_file_tree"
      ) {
        return [];
      }
      return undefined;
    });
    window.orkestrator = originalOrkestrator;
    window.orkestratorGateway = originalGateway;
  });

  test("opens remote-desktop links through the client Electron shell", async () => {
    const openExternal = mock(async () => undefined);
    window.orkestrator = {
      ...window.orkestrator,
      shell: { openExternal },
    } as typeof window.orkestrator;
    window.orkestratorGateway = {
      enabled: true,
      desktop: true,
      baseUrl: "https://workstation.tailnet.ts.net",
    };

    await openInBrowser("https://example.com/docs");

    expect(openExternal).toHaveBeenCalledWith("https://example.com/docs");
    expect(invokeMock).not.toHaveBeenCalled();
  });

  test("routes remote-desktop loopback links through the gateway proxy", async () => {
    const openExternal = mock(async () => undefined);
    window.orkestrator = {
      ...window.orkestrator,
      shell: { openExternal },
    } as typeof window.orkestrator;
    window.orkestratorGateway = {
      enabled: true,
      desktop: true,
      baseUrl: "https://workstation.tailnet.ts.net",
    };

    await openInBrowser("http://localhost:5173/");

    expect(openExternal).toHaveBeenCalledWith(
      "https://workstation.tailnet.ts.net/__orkestrator/proxy/loopback/5173",
    );
    expect(invokeMock).not.toHaveBeenCalled();
  });

  test("falls back to the backend opener when an older Electron preload has no shell API", async () => {
    window.orkestrator = {
      ...window.orkestrator,
      shell: undefined,
    } as typeof window.orkestrator;
    window.orkestratorGateway = {
      enabled: true,
      desktop: true,
      baseUrl: "https://workstation.tailnet.ts.net",
    };

    await openInBrowser("https://example.com/docs");

    expect(invokeMock).toHaveBeenCalledWith("open_in_browser", {
      url: "https://example.com/docs",
    });
  });

  test("submits backend-owned environment starts with the expected command payload", async () => {
    invokeMock
      .mockResolvedValueOnce({ namespace: "n", installationId: "owner", operation: null })
      .mockResolvedValueOnce([
        { environmentId: "env-background", operation: { state: "running", actions: ["refresh"] } },
      ]);
    await backendWrappers.startEnvironmentInBackground("env-background");
    expect(invokeMock).toHaveBeenLastCalledWith(
      "run_environment_lifecycle",
      expect.objectContaining({
        kind: "start",
        environmentIds: ["env-background"],
        background: true,
      }),
    );
  });

  test("opens browser-gateway links in a client-side tab", async () => {
    const windowOpen = mock(() => null);
    window.open = windowOpen as typeof window.open;
    window.orkestratorGateway = {
      enabled: true,
      baseUrl: "https://workstation.tailnet.ts.net",
    };

    await openInBrowser("https://example.com/docs");

    expect(windowOpen).toHaveBeenCalledWith(
      "https://example.com/docs",
      "_blank",
      "noopener,noreferrer",
    );
    expect(invokeMock).not.toHaveBeenCalled();
  });

  test("requests validation output by authoritative environment and step identity", async () => {
    const output = {
      resultId: "typecheck",
      status: "passed" as const,
      stdout: { contentBase64: "b2sK", totalBytes: 3, startOffset: 0 },
      stderr: null,
    };
    invokeMock.mockResolvedValueOnce(output);

    await expect(
      backendWrappers.getReviewValidationOutput("env-1", "validation-1", "typecheck"),
    ).resolves.toEqual(output);
    expect(invokeMock).toHaveBeenLastCalledWith("get_review_validation_output", {
      environmentId: "env-1",
      runId: "validation-1",
      resultId: "typecheck",
    });
  });

  test("stops one validation command by environment, run snapshot, and result identity", async () => {
    const run = {
      id: "validation-1",
      status: "running" as const,
      startedAt: "2026-09-27T10:00:00.000Z",
      plan: { headRef: "a".repeat(40), commands: [], limitations: ["none"] },
      results: [],
    };
    invokeMock.mockResolvedValueOnce(run);

    await expect(
      backendWrappers.stopReviewValidationCommand("env-1", run, "typecheck"),
    ).resolves.toEqual(run);
    expect(invokeMock).toHaveBeenLastCalledWith("stop_review_validation_command", {
      environmentId: "env-1",
      run,
      resultId: "typecheck",
    });
  });

  test("runs one queued validation command now by environment, run snapshot, and result identity", async () => {
    const run = {
      id: "validation-1",
      status: "running" as const,
      startedAt: "2026-09-27T10:00:00.000Z",
      plan: { headRef: "a".repeat(40), commands: [], limitations: ["none"] },
      results: [],
    };
    invokeMock.mockResolvedValueOnce(run);

    await expect(
      backendWrappers.runReviewValidationCommandNow("env-1", run, "typecheck"),
    ).resolves.toEqual(run);
    expect(invokeMock).toHaveBeenLastCalledWith("run_review_validation_command_now", {
      environmentId: "env-1",
      run,
      resultId: "typecheck",
    });
  });

  test("forwards backend-owned merge and cleanup intent as one command", async () => {
    const result = {
      outcome: "pending" as const,
      cleanupOutcome: "pending" as const,
    };
    invokeMock.mockResolvedValueOnce(result);

    await expect(
      backendWrappers.mergeEnvironmentPr("env-1", "rebase", true, true),
    ).resolves.toEqual(result);

    expect(invokeMock).toHaveBeenLastCalledWith("merge_environment_pr", {
      environmentId: "env-1",
      method: "rebase",
      deleteBranch: true,
      cleanupAfterMerge: true,
    });
  });

  test("forwards the auto-merge switch to the backend", async () => {
    invokeMock.mockResolvedValueOnce({ id: "env-1", autoMerge: true });
    const updated = await backendWrappers.setEnvironmentAutoMerge("env-1", true);
    expect(updated.autoMerge).toBe(true);
    expect(invokeMock).toHaveBeenLastCalledWith("set_environment_auto_merge", {
      environmentId: "env-1",
      enabled: true,
    });
  });

  test("forwards an auto-merge cleanup request to the backend", async () => {
    invokeMock.mockResolvedValueOnce({ id: "env-1", autoMerge: true, autoMergeCleanup: true });
    await backendWrappers.setEnvironmentAutoMerge("env-1", true, true);
    expect(invokeMock).toHaveBeenLastCalledWith("set_environment_auto_merge", {
      environmentId: "env-1",
      enabled: true,
      cleanupAfterMerge: true,
    });
  });

  test("every exported command wrapper reaches the native invoke boundary", async () => {
    const specialWrappers = new Set([
      "getWebClientStatus",
      "setWebClientEnabled",
      "resetWebClientServe",
      "getGatewayTokenSettings",
      "setGatewayToken",
      "createLocalTerminalSession",
      "createTerminalSession",
      "getTerminalOutputSnapshot",
      "getTerminalStateSnapshot",
      "getTerminalHistoryPage",
      "getScopedResourceRevisionManifest",
      "getScopedResourceSnapshots",
      "getNativeAgentModelCatalog",
      // Folded into native-sessions: answered without a call.
      "getNativeAgentSyncCapabilities",
      "getNativeAgentTranscriptUpdate",
      "getNativeAgentSessionStateUpdate",
      "getNativeAgentDiscoveryUpdate",
      "getNativeAgentMessagePage",
      "getMultiReviewReviewerHistoryPage",
      // Test seam for the cached change-tracking capabilities, not a command.
      "resetChangeTrackingCapabilitiesForTests",
      // Validate the machine profile they return; covered below.
      "getBackendProfile",
      "updateBackendProfile",
      // Its arguments are decoded against the command's schema; covered below.
      "setPushSubscriptions",
      // Its last argument is a launch-base object, which a string cannot stand
      // in for; covered by the create-environment tests above.
      "createEnvironment",
      // Its keys and expectations are lists, which a string cannot stand in
      // for; covered below.
      "resetGlobalSettings",
      // Returns the native-sessions domain client for workspace tab actions,
      // not a command; its client is covered in `backend/factories.test.ts`.
      "tabActions",
      // The error class the Git workflow wrappers throw on an older node, not a
      // wrapper; covered in useGitWorkflow.test.tsx.
      "GitWorkflowsUnsupportedError",
    ]);
    // `createXApi(client)` factories (plan item 3002) are covered per client in
    // `backend/factories.test.ts`; their named exports are the wrappers swept here.
    const isFactory = (name: string) => /^create[A-Z]\w*Api$/.test(name);
    const commandWrappers = Object.entries(backendWrappers).flatMap(([name, value]) =>
      typeof value === "function" && !specialWrappers.has(name) && !isFactory(name)
        ? [[name, value as (...args: unknown[]) => Promise<unknown>] as const]
        : [],
    );

    expect(commandWrappers.length).toBeGreaterThan(150);
    for (const [name, wrapper] of commandWrappers) {
      invokeMock.mockClear();
      const args = Array.from({ length: wrapper.length }, () => "value");
      // Only reaching invoke is asserted. A wrapper that takes a machine routes
      // a "value" machine through the command node and then rejects the mock's
      // empty answer, after the call.
      await wrapper(...args).catch(() => undefined);
      expect(invokeMock.mock.calls.length, `${name} must call invoke`).toBeGreaterThan(0);
    }
  });

  test("sends a push subscription set to the backend", async () => {
    const args = {
      streamId: "stream-aaaaaaaaaaaaaaaa",
      setRevision: 2,
      subscriptions: [{ topic: "native-session", key: "env-1/claude/tab-1" }],
    };
    invokeMock.mockResolvedValueOnce({ status: "refused", reason: "stream-unknown" });
    await expect(backendWrappers.setPushSubscriptions(args)).resolves.toEqual({
      status: "refused",
      reason: "stream-unknown",
    });
    expect(invokeMock.mock.calls.at(-1)?.[0]).toBe("push_set_subscriptions");
    expect(invokeMock.mock.calls.at(-1)?.[1]).toEqual(args);
  });

  test("resetGlobalSettings sends the guarded reset to the command node", async () => {
    const config = { global: {}, repositories: {} } as unknown as AppConfig;
    invokeMock.mockImplementation(async (command: unknown) =>
      command === "reset_global_settings" ? { status: "reset", conflicts: [], config } : undefined,
    );
    const expectations = [{ key: "terminalScrollback", present: true, value: 5000 }] as const;
    await expect(
      backendWrappers.resetGlobalSettings(["terminalScrollback"], expectations, null),
    ).resolves.toEqual({ status: "reset", conflicts: [], config });
    expect(invokeMock).toHaveBeenCalledWith("reset_global_settings", {
      keys: ["terminalScrollback"],
      expect: expectations,
    });
  });

  test("machine profile wrappers validate the profile the machine returns", async () => {
    const profile = { revision: 2, displayName: "Mac mini", colorToken: "violet", updatedAt: "t" };
    invokeMock.mockResolvedValueOnce(profile);
    await expect(backendWrappers.getBackendProfile()).resolves.toEqual(profile);
    expect(invokeMock).toHaveBeenLastCalledWith("get_backend_profile");
    invokeMock.mockResolvedValueOnce({ ...profile, revision: 3, colorToken: "teal" });
    await expect(
      backendWrappers.updateBackendProfile({ expectedRevision: 2, colorToken: "teal" }),
    ).resolves.toMatchObject({ revision: 3, colorToken: "teal" });
    expect(invokeMock).toHaveBeenLastCalledWith("update_backend_profile", {
      expectedRevision: 2,
      colorToken: "teal",
    });
    invokeMock.mockResolvedValueOnce({ ...profile, colorToken: "#ff0000" });
    await expect(backendWrappers.getBackendProfile()).rejects.toThrow("palette token");
  });

  test("validates and forwards scoped resource synchronization commands", async () => {
    const generation = "a".repeat(32);
    const scopedManifest = {
      generation,
      cursor: 7,
      highWater: 7,
      reset: false,
      resetResources: [],
      changes: [],
      revisions: {},
      hasMore: false,
    };
    invokeMock.mockResolvedValueOnce(scopedManifest);
    await expect(
      backendWrappers.getScopedResourceRevisionManifest(generation, 3, {}, 7),
    ).resolves.toEqual(scopedManifest);
    expect(invokeMock).toHaveBeenLastCalledWith("get_scoped_resource_revision_manifest", {
      knownGeneration: generation,
      cursor: 3,
      knownRevisions: {},
      highWater: 7,
    });

    const changes = [{ resource: "environment" as const, id: "env-1", revision: 7 }];
    const batch = {
      entries: [{ resource: "environment" as const, id: "env-1", status: "deferred" as const }],
    };
    invokeMock.mockResolvedValueOnce(batch);
    await expect(backendWrappers.getScopedResourceSnapshots(changes)).resolves.toEqual(batch);
    expect(invokeMock).toHaveBeenLastCalledWith("get_scoped_resource_snapshots", { changes });
  });

  test("answers native-agent sync capabilities itself and validates message pages", async () => {
    const calls = invokeMock.mock.calls.length;
    await expect(backendWrappers.getNativeAgentSyncCapabilities()).resolves.toMatchObject({
      historyPagingVersions: [1],
      progressiveViewVersions: [1],
    });
    expect(invokeMock.mock.calls.length).toBe(calls);

    const pageInput = {
      environmentId: "env-1",
      agent: "codex" as const,
      logicalSessionKey: "tab-1",
      syncVersion: 1 as const,
      before: "cursor-1",
    };
    const page = {
      syncVersion: 1 as const,
      messages: [],
      historyEpoch: "epoch-1",
      complete: true,
      truncated: false,
    };
    invokeMock.mockResolvedValueOnce(page);
    await expect(backendWrappers.getNativeAgentMessagePage(pageInput)).resolves.toEqual(page);
  });

  test("validates and forwards reviewer history pages", async () => {
    const page = {
      status: "page" as const,
      messages: [],
      historyEpoch: "epoch-1",
      nextCursor: "cursor-2",
      complete: false,
      truncated: true,
    };
    invokeMock.mockResolvedValueOnce(page);
    await expect(
      backendWrappers.getMultiReviewReviewerHistoryPage("workflow-1", "reviewer-1", {
        before: "cursor-1",
        limit: 50,
      }),
    ).resolves.toEqual(page);
    expect(invokeMock).toHaveBeenLastCalledWith("get_multi_review_reviewer_history_page", {
      workflowId: "workflow-1",
      reviewerId: "reviewer-1",
      before: "cursor-1",
      limit: 50,
    });

    invokeMock.mockResolvedValueOnce({ status: "expired", reason: "history-changed" });
    await expect(
      backendWrappers.getMultiReviewReviewerHistoryPage("workflow-1", "reviewer-1", {
        before: "cursor-1",
      }),
    ).resolves.toEqual({ status: "expired", reason: "history-changed" });

    invokeMock.mockResolvedValueOnce({ status: "page", messages: [] });
    await expect(
      backendWrappers.getMultiReviewReviewerHistoryPage("workflow-1", "reviewer-1", {
        before: "cursor-1",
      }),
    ).rejects.toThrow("The reviewer history page was malformed");
  });

  test("validates independent native-agent view-domain responses", async () => {
    const commonInput = {
      environmentId: "env-1",
      agent: "codex" as const,
      logicalSessionKey: "tab-1",
      viewVersion: 1 as const,
    };

    invokeMock.mockResolvedValueOnce({ viewVersion: 1, status: "missing" });
    await expect(
      backendWrappers.getNativeAgentTranscriptUpdate({
        ...commonInput,
        liveWindow: { messages: 100, targetBytes: 512 * 1024 },
      }),
    ).resolves.toEqual({ viewVersion: 1, status: "missing" });

    invokeMock.mockResolvedValueOnce({ viewVersion: 1, status: "missing" });
    await expect(backendWrappers.getNativeAgentSessionStateUpdate(commonInput)).resolves.toEqual({
      viewVersion: 1,
      status: "missing",
    });

    invokeMock.mockResolvedValueOnce({ viewVersion: 1, status: "missing" });
    await expect(
      backendWrappers.getNativeAgentDiscoveryUpdate({ ...commonInput, sections: ["models"] }),
    ).resolves.toEqual({ viewVersion: 1, status: "missing" });
  });

  test("getEnvironmentExtensions defaults to the cached backend result", async () => {
    await backendWrappers.getEnvironmentExtensions("env-1");

    expect(invokeMock).toHaveBeenCalledWith("get_environment_extensions", {
      environmentId: "env-1",
      refresh: false,
    });
  });

  test("getEnvironmentExtensions forwards an explicit refresh", async () => {
    await backendWrappers.getEnvironmentExtensions("env-1", { refresh: true });

    expect(invokeMock).toHaveBeenCalledWith("get_environment_extensions", {
      environmentId: "env-1",
      refresh: true,
    });
  });

  test("lists and reads skills through environment-scoped commands", async () => {
    await backendWrappers.listEnvironmentAgentSkills("env-1", "codex");
    expect(invokeMock).toHaveBeenLastCalledWith("list_environment_agent_skills", {
      environmentId: "env-1",
      provider: "codex",
    });

    await backendWrappers.readEnvironmentAgentSkill(
      "env-1",
      "codex",
      "/workspace/.agents/skills/review/SKILL.md",
    );
    expect(invokeMock).toHaveBeenLastCalledWith("read_environment_agent_skill", {
      environmentId: "env-1",
      provider: "codex",
      filePath: "/workspace/.agents/skills/review/SKILL.md",
    });
  });

  test("reads a stored handoff and asks the backend to create one", async () => {
    const stored = {
      id: "handoff-1",
      environmentId: "env-1",
      version: 1,
      snapshot: { messages: [{ id: "m1" }] },
      createdAt: "2026-07-27T11:00:00.000Z",
    };

    invokeMock.mockResolvedValueOnce(stored);
    await expect(backendWrappers.getAgentHandoff("handoff-1")).resolves.toEqual(stored);
    expect(invokeMock).toHaveBeenCalledWith("get_agent_handoff", {
      handoffId: "handoff-1",
    });

    const input = {
      handoffId: "handoff-1",
      environmentId: "env-1",
      sourceAgent: "claude" as const,
      logicalSessionKey: "env-env-1:tab-1",
      sourceSessionId: "session-1",
      destinationProvider: "codex" as const,
    };
    invokeMock.mockResolvedValueOnce(stored);
    await expect(backendWrappers.createAgentHandoff(input)).resolves.toEqual(stored);
    expect(invokeMock).toHaveBeenCalledWith("create_agent_handoff", input);
  });

  test("forwards feature planning lifecycle command payloads", async () => {
    await startFeaturePlanning("feature-1", "feature", "Plan search");
    expect(invokeMock).toHaveBeenLastCalledWith("start_feature_planning", {
      featureId: "feature-1",
      kind: "feature",
      userMessage: "Plan search",
    });

    await startFeaturePlanning("feature-1", "story", "Tighten criteria", "story-2");
    expect(invokeMock).toHaveBeenLastCalledWith("start_feature_planning", {
      featureId: "feature-1",
      kind: "story",
      userMessage: "Tighten criteria",
      storyId: "story-2",
    });

    await retryFeaturePlanning("feature-1");
    expect(invokeMock).toHaveBeenLastCalledWith("retry_feature_planning", {
      featureId: "feature-1",
    });

    await cancelFeaturePlanning("feature-1");
    expect(invokeMock).toHaveBeenLastCalledWith("cancel_feature_planning", {
      featureId: "feature-1",
    });
  });

  test("forwards feature plan CRUD and message command payloads", async () => {
    await getFeaturePlans("project-1");
    expect(invokeMock).toHaveBeenLastCalledWith("get_feature_plans", {
      projectId: "project-1",
    });

    await createFeaturePlan("project-1");
    expect(invokeMock).toHaveBeenLastCalledWith("create_feature_plan", {
      projectId: "project-1",
    });

    const updates = { title: "Saved search", status: "stories" as const };
    await updateFeaturePlan("feature-1", updates);
    expect(invokeMock).toHaveBeenLastCalledWith("update_feature_plan", {
      featureId: "feature-1",
      updates,
    });

    await appendFeaturePlanMessage("feature-1", "assistant", "Ready", "applied", "gpt-5.3-codex");
    expect(invokeMock).toHaveBeenLastCalledWith("append_feature_plan_message", {
      featureId: "feature-1",
      role: "assistant",
      content: "Ready",
      stateApplication: "applied",
      modelId: "gpt-5.3-codex",
    });

    await appendFeatureStoryMessage(
      "feature-1",
      "story-2",
      "user",
      "Add keyboard support",
      undefined,
      undefined,
    );
    expect(invokeMock).toHaveBeenLastCalledWith("append_feature_story_message", {
      featureId: "feature-1",
      storyId: "story-2",
      role: "user",
      content: "Add keyboard support",
      stateApplication: undefined,
      modelId: undefined,
    });
  });

  describe("commands that write only what changed", () => {
    // The backend's own wording, so a drift in it fails here.
    const unknown = (name: string) => new Error(unknownBackendCommandMessage(name));

    test("arrangeProjectsByIntent sends the gesture; any failure, an unknown command included, is the caller's", async () => {
      const intent = { kind: "sort-folder", folder: "Work" } as const;
      invokeMock.mockResolvedValueOnce([]);
      await backendWrappers.arrangeProjectsByIntent(intent);
      expect(invokeMock).toHaveBeenLastCalledWith("arrange_projects_by_intent", { intent });

      invokeMock.mockClear();
      invokeMock.mockRejectedValueOnce(unknown("arrange_projects_by_intent"));
      await expect(backendWrappers.arrangeProjectsByIntent(intent)).rejects.toThrow(
        "arrange_projects_by_intent",
      );
      expect(invokeMock).toHaveBeenCalledTimes(1);
    });

    test("patchRepositorySettings sends the edits; an unknown command is the caller's", async () => {
      invokeMock.mockResolvedValueOnce({});
      await backendWrappers.patchRepositorySettings("p", { defaultBranch: "dev" }, ["filesToCopy"]);
      expect(invokeMock).toHaveBeenLastCalledWith("patch_repository_settings", {
        projectId: "p",
        updates: { defaultBranch: "dev" },
        unset: ["filesToCopy"],
      });

      invokeMock.mockClear();
      invokeMock.mockRejectedValueOnce(unknown("patch_repository_settings"));
      await expect(
        backendWrappers.patchRepositorySettings("p", { defaultBranch: "dev" }, []),
      ).rejects.toThrow("patch_repository_settings");
      expect(invokeMock).toHaveBeenCalledTimes(1);
    });

    test("writeLocalFile and writeContainerFile carry a precondition only when given one", async () => {
      invokeMock.mockResolvedValue("/path");
      const expected = { sha256: "a".repeat(64) };
      await backendWrappers.writeLocalFile("/repo", "a.txt", "eA==", expected);
      expect(invokeMock).toHaveBeenLastCalledWith("write_local_file", {
        worktreePath: "/repo",
        filePath: "a.txt",
        base64Data: "eA==",
        expected,
      });
      await backendWrappers.writeContainerFile("c", "a.txt", "eA==");
      expect(invokeMock).toHaveBeenLastCalledWith("write_container_file", {
        containerId: "c",
        filePath: "a.txt",
        base64Data: "eA==",
      });
    });
  });
});
