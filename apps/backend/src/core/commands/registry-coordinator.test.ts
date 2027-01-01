import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createCommandRegistry } from "./registry.js";
import type { CommandContext } from "./context.js";
import { ProjectGitService } from "../project-git-service.js";
import { CoordinatorService } from "../coordinator/service.js";
import { createEnvironment, createProject, StorageService } from "../storage/service.js";
import { missingEnvironmentMessage } from "../missing-environment.js";
import { runCommand } from "../shell.js";
import {
  COORDINATOR_REQUEST_ID_REUSED_ERROR,
  coordinatorMainConversation,
  coordinatorRuntimeId,
  type CoordinatorWorkspace,
} from "@orkestrator/protocol/coordinator";
import { nativeAgentSessionStorageKey } from "../native-agent/service.js";
import { PANE_LAYOUT_VERSION } from "@orkestrator/protocol/pane-layout";
import {
  COORDINATOR_DELEGATION_FRAME_OPEN,
  COORDINATOR_WORKER_NO_PR_INSTRUCTION,
  COORDINATOR_DELEGATION_PRESENTATION,
  coordinatorDelegationFromMail,
  parseCoordinatorDelegatedPrompt,
} from "@orkestrator/protocol/review-evidence-frames";
import { parseBackendId } from "@orkestrator/protocol/federation";
import { NodeCoordinatorRemote } from "../nodes/node-coordinator-remote.js";
import { BackendRuntime } from "../backend-runtime.js";
import { seedStore } from "../storage/test-support.js";
import { multiReviewInputWithDefaults } from "../coordinator/launch-defaults.js";
import type { AgentModel } from "@orkestrator/protocol/native-agent";

function coordinatorMainConversationOf(workspace: CoordinatorWorkspace) {
  return coordinatorMainConversation(workspace)!;
}

describe("coordinator command registry", () => {
  let root: string;
  let checkout: string;
  let storage: StorageService;
  let coordinator: CoordinatorService;
  let context: CommandContext;
  let commands: ReturnType<typeof createCommandRegistry>;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "ork-coordinator-commands-"));
    checkout = path.join(root, "checkout");
    await fs.mkdir(checkout);
    await runCommand("git", ["init", "-b", "main"], { cwd: checkout });
    await runCommand("git", ["config", "user.email", "test@example.invalid"], { cwd: checkout });
    await runCommand("git", ["config", "user.name", "Coordinator Test"], { cwd: checkout });
    await fs.writeFile(path.join(checkout, "README.md"), "initial\n");
    await runCommand("git", ["add", "README.md"], { cwd: checkout });
    await runCommand("git", ["commit", "-m", "initial"], { cwd: checkout });
    storage = new StorageService(path.join(root, "data"));
    await storage.init();
    const config = await storage.loadConfig();
    await storage.updateGlobalConfig({
      ...config.global,
      agentSettings: { ...config.global.agentSettings, defaultAgent: "codex" },
    });
    coordinator = new CoordinatorService(storage, () => ({
      enabled: true,
      running: true,
      error: null,
    }));
    commands = createCommandRegistry();
    context = {
      storage,
      coordinators: coordinator,
      appRoot: root,
      resourceRoot: root,
      emit: () => undefined,
      environmentLifecycleTasks: {} as CommandContext["environmentLifecycleTasks"],
      runtime: new BackendRuntime({ emit: () => undefined }),
    };
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  test.each([undefined, "", "  ", " release/next "])(
    "resolves the configured launch base branch %p with a main fallback",
    async (defaultBranch) => {
      const project = await storage.addProject(createProject("remote", checkout));
      const branch = defaultBranch?.trim() || "main";
      if (branch !== "main") await runCommand("git", ["branch", branch], { cwd: checkout });
      if (defaultBranch !== undefined)
        await storage.updateRepositoryConfig(project.id, {
          ...(await storage.getRepositoryConfig(project.id)),
          defaultBranch,
        });
      context.projectGit = new ProjectGitService(storage);
      const head = (
        await runCommand("git", ["rev-parse", "HEAD"], { cwd: checkout })
      ).stdout.trim();
      expect(
        await commands.get("get_project_base_branch_tip")!({ projectId: project.id }, context),
      ).toMatchObject({
        branch,
        commit: head,
        ref: branch,
        fetched: false,
      });
    },
  );

  test("create_coordinator_conversation passes only string conversation ids to close", async () => {
    const project = await storage.addProject(createProject("remote", checkout));
    const create = mock(coordinator.createConversation.bind(coordinator));
    coordinator.createConversation = create;
    const run = commands.get("create_coordinator_conversation")!;
    await run({ projectId: project.id }, context);
    await run({ projectId: project.id, closeUnused: ["side-1", 7, "", null, "side-2"] }, context);
    await run({ projectId: project.id, closeUnused: "side-1" }, context);
    expect(create.mock.calls.map((call) => call[2])).toEqual([
      { closeUnused: [] },
      { closeUnused: ["side-1", "side-2"] },
      { closeUnused: [] },
    ]);
  });

  test("watch_coordinator_pull_request watches the project's own pull requests once it has a coordinator", async () => {
    const project = await storage.addProject(
      createProject("https://github.com/acme/app.git", checkout),
    );
    const run = commands.get("watch_coordinator_pull_request")!;
    const args = {
      projectId: project.id,
      owner: "acme",
      repo: "app",
      number: 12,
      source: "rendered",
    };
    expect(await run(args, context)).toEqual({ watched: false, reason: "no-coordinator" });
    await coordinator.ensure(project.id);
    expect(await run(args, context)).toEqual({ watched: true, added: true });
    expect(await run({ ...args, repo: "other" }, context)).toEqual({
      watched: false,
      reason: "other-repository",
    });
    await expect(run({ ...args, source: "typed" }, context)).rejects.toThrow("Expected source");
    await expect(run({ ...args, owner: ".." }, context)).rejects.toThrow("Expected owner");
    // A defined command drops an unknown key (tolerant reader), so the call is the plain watch.
    expect(await run({ ...args, extra: true }, context)).toMatchObject({ watched: true });
    expect(
      storage.watchedPullRequests.listWatchedPullRequests(project.id).map((entry) => entry.key),
    ).toEqual(["acme/app#12"]);
  });

  test("removes a project even when the coordinator store schema is unsupported", async () => {
    const project = await storage.addProject(createProject("remote", checkout));
    await fs.writeFile(
      path.join(storage.getDataDir(), "coordinators.json"),
      JSON.stringify({ version: 999, revision: 1, workspaces: {}, workflows: [] }),
    );

    await expect(
      commands.get("remove_project")!({ projectId: project.id }, context),
    ).resolves.toBeUndefined();
    expect(await storage.getProject(project.id)).toBeNull();
  });

  describe("a removed project's coordinator artifacts", () => {
    const setup = async (deletion: () => Promise<void>) => {
      const project = await storage.addProject(createProject("remote", checkout));
      const { workspace } = await coordinator.ensure(project.id);
      const steps: string[] = [];
      const removeProject = coordinator.removeProject.bind(coordinator);
      coordinator.removeProject = async (id) => {
        steps.push("workspace");
        await removeProject(id);
      };
      context.transcriptArtifacts = {
        fenceCoordinator: (id: string) => steps.push(`fence ${id}`),
        unfenceCoordinator: (id: string) => steps.push(`unfence ${id}`),
        deleteCoordinator: async (id: string) => {
          steps.push(`delete ${id}`);
          await deletion();
        },
      } as unknown as CommandContext["transcriptArtifacts"];
      const remove = () => commands.get("remove_project")!({ projectId: project.id }, context);
      return { project, id: workspace.id, steps, remove };
    };

    test("are fenced before the workspace goes, and a failure reaches the caller", async () => {
      let failing = true;
      const { project, id, steps, remove } = await setup(async () => {
        if (failing)
          throw new Error("Artifacts of 1 coordinator conversation could not be removed");
      });
      await expect(remove()).rejects.toThrow("Project removal failed");
      expect(steps).toEqual([`fence ${id}`, "workspace", `delete ${id}`]);
      expect(await storage.coordinators.getCoordinatorWorkspace(project.id)).toBeNull();
      // The project is still listed, and removing it again completes.
      expect(await storage.getProject(project.id)).not.toBeNull();
      failing = false;
      await remove();
      expect(await storage.getProject(project.id)).toBeNull();
    });

    test("stay usable when the workspace could not be removed", async () => {
      const { project, id, steps, remove } = await setup(async () => undefined);
      coordinator.removeProject = async () => {
        throw new Error("workspace is busy");
      };
      await expect(remove()).rejects.toThrow("Project removal failed");
      expect(steps).toEqual([`fence ${id}`, `unfence ${id}`]);
      expect(await storage.coordinators.getCoordinatorWorkspace(project.id)).not.toBeNull();
    });
  });

  test("launches once with an attested prompt and rejects request reuse", async () => {
    const project = await storage.addProject(createProject("remote", checkout));
    const snapshot = await coordinator.ensure(project.id);
    const conversation = snapshot.workspace.conversations[0]!;
    const head = (await runCommand("git", ["rev-parse", "HEAD"], { cwd: checkout })).stdout.trim();
    const create = mock(async (args: Record<string, unknown>) => {
      const environment = createEnvironment(project.id, {
        name: "worker",
        environmentType: "local",
        initialPrompt: String(args.initialPrompt),
      });
      environment.id = "worker-1";
      environment.status = "creating";
      environment.pendingAgentLaunch = true;
      environment.delegationBaseBranch = "main";
      environment.delegationBaseCommit = head;
      environment.controlRequestId = String(args.controlRequestId);
      await storage.addEnvironment(environment);
      return environment;
    });
    commands.set("create_environment", create);
    const launch = commands.get("launch_coordinator_environment")!;
    const args = {
      scope: {
        projectId: project.id,
        coordinatorId: snapshot.workspace.id,
        conversationId: conversation.id,
      },
      requestId: "launch-1",
      input: {
        projectId: project.id,
        environmentType: "local",
        delegationBaseBranch: "main",
        delegationBaseCommit: head,
        initialPrompt: "Implement it",
      },
    };
    await expect(launch(args, context)).resolves.toMatchObject({ environment: { id: "worker-1" } });
    expect(create).toHaveBeenCalledTimes(1);
    expect(
      (await storage.coordinators.listOpenCoordinatorDelegations())[0]?.delegation?.request,
    ).toMatchObject({ summary: "Implement it", source: "default" });
    expect(String(create.mock.calls[0]![0]!.initialPrompt)).toContain(
      COORDINATOR_DELEGATION_FRAME_OPEN,
    );
    expect(String(create.mock.calls[0]![0]!.initialPrompt)).toContain(
      COORDINATOR_WORKER_NO_PR_INSTRUCTION,
    );
    expect(await storage.getEnvironment("worker-1")).toMatchObject({
      initialPromptPresentation: {
        kind: COORDINATOR_DELEGATION_PRESENTATION,
        frame: expect.stringContaining(COORDINATOR_DELEGATION_FRAME_OPEN),
      },
    });
    // The same request again replays, and says so.
    const replay = (await launch(args, context)) as Record<string, unknown>;
    expect(replay).toMatchObject({ environment: { id: "worker-1" }, replayed: true });
    expect(create).toHaveBeenCalledTimes(1);
    // Launch intent alone is delivery evidence, even before a session/mailbox exists.
    await storage.updateEnvironment("worker-1", { initialPrompt: undefined, status: "running" });
    const requestState = commands.get("get_worker_request_state")!;
    expect(
      await requestState({ environmentId: "worker-1", tabId: "startup-agent" }, context),
    ).toEqual({
      requestPending: true,
      backgroundWorkPending: false,
    });
    expect(
      await requestState({ environmentId: "worker-1", tabId: "other" }, context),
    ).toMatchObject({
      requestPending: false,
    });
    const remote = new NodeCoordinatorRemote({
      invokeOnNode: async ({ command, args: remoteArgs }) => ({
        outcome: "ok",
        result:
          command === "get_agent_registry"
            ? { entries: [{ environmentId: "worker-1", tabId: "startup-agent", state: "idle" }] }
            : await commands.get(command)!(remoteArgs, context),
      }),
      summaries: async () => ({ selfId: parseBackendId("bk_command"), nodes: [] }),
    });
    expect(await remote.workerState("bk_leaf", "worker-1", "startup-agent")).toMatchObject({
      tab: "idle",
      requestPending: true,
    });
    await coordinator.reconcileWorkerDelegations();
    expect(await storage.coordinators.listOpenCoordinatorDelegations()).toHaveLength(1);
    await storage.updateEnvironment("worker-1", { pendingAgentLaunch: false });
    expect(await remote.workerState("bk_leaf", "worker-1", "startup-agent")).toMatchObject({
      requestPending: false,
    });
    await expect(
      launch(
        {
          ...args,
          input: { ...args.input, initialPrompt: "Different payload" },
        },
        context,
      ),
    ).rejects.toThrow(COORDINATOR_REQUEST_ID_REUSED_ERROR);
  });

  test("a launch's frame says when the turn arose from agent mail", async () => {
    const project = await storage.addProject(createProject("remote", checkout));
    const snapshot = await coordinator.ensure(project.id);
    const conversation = snapshot.workspace.conversations[0]!;
    const head = (await runCommand("git", ["rev-parse", "HEAD"], { cwd: checkout })).stdout.trim();
    const setOrigin = (origin: "user" | "mail") =>
      storage.coordinators.mutateCoordinatorWorkspace(project.id, (workspace) => ({
        ...workspace!,
        conversations: workspace!.conversations.map((item) =>
          item.id === conversation.id ? { ...item, lastTurnOrigin: origin } : item,
        ),
      }));
    const create = mock(async (args: Record<string, unknown>) => {
      const environment = createEnvironment(project.id, {
        name: "worker",
        environmentType: "local",
        initialPrompt: String(args.initialPrompt),
      });
      environment.status = "creating";
      environment.delegationBaseBranch = "main";
      environment.delegationBaseCommit = head;
      await storage.addEnvironment(environment);
      return environment;
    });
    commands.set("create_environment", create);
    const launch = (requestId: string, turnOrigin?: "user" | "mail") =>
      commands.get("launch_coordinator_environment")!(
        {
          scope: {
            projectId: project.id,
            coordinatorId: snapshot.workspace.id,
            conversationId: conversation.id,
            ...(turnOrigin ? { turnOrigin } : {}),
          },
          requestId,
          input: {
            projectId: project.id,
            environmentType: "local",
            delegationBaseBranch: "main",
            delegationBaseCommit: head,
            initialPrompt: "Implement it",
          },
        },
        context,
      );
    const fromMail = async () => {
      const prompt = String(create.mock.calls.at(-1)![0]!.initialPrompt);
      const parsed = parseCoordinatorDelegatedPrompt(prompt);
      expect(parsed?.source).toBe("Implement it");
      return coordinatorDelegationFromMail(parsed!.frame);
    };
    await setOrigin("mail");
    await launch("from-mail");
    expect(await fromMail()).toBe(true);
    await setOrigin("user");
    await launch("from-user");
    expect(await fromMail()).toBe(false);
    // A scheduled fire carries the origin of the turn that set it.
    await launch("scheduled-from-mail", "mail");
    expect(await fromMail()).toBe(true);
    await setOrigin("mail");
    await launch("scheduled-from-user", "user");
    expect(await fromMail()).toBe(false);
  });

  test("a defaulted agent replays after the default agent changes", async () => {
    const project = await storage.addProject(createProject("remote", checkout));
    const snapshot = await coordinator.ensure(project.id);
    const conversation = snapshot.workspace.conversations[0]!;
    const head = (await runCommand("git", ["rev-parse", "HEAD"], { cwd: checkout })).stdout.trim();
    const create = mock(async (args: Record<string, unknown>) => {
      const environment = createEnvironment(project.id, {
        name: "worker",
        environmentType: "local",
        initialPrompt: String(args.initialPrompt),
      });
      environment.id = "worker-default";
      environment.status = "creating";
      await storage.addEnvironment(environment);
      return environment;
    });
    commands.set("create_environment", create);
    const launch = commands.get("launch_coordinator_environment")!;
    const args = (agent: string, agentDefaulted?: true) => ({
      scope: {
        projectId: project.id,
        coordinatorId: snapshot.workspace.id,
        conversationId: conversation.id,
      },
      requestId: "launch-default-agent",
      input: {
        projectId: project.id,
        environmentType: "local",
        delegationBaseBranch: "main",
        delegationBaseCommit: head,
        initialPrompt: "Implement it",
        agentSettings: { defaultAgent: agent, platforms: { [agent]: { mode: "native" } } },
      },
      ...(agentDefaulted ? { agentDefaulted } : {}),
    });
    await launch(args("codex", true), context);
    // The user switched their default to Claude before the retry arrived.
    await expect(launch(args("claude", true), context)).resolves.toMatchObject({
      environment: { id: "worker-default" },
      replayed: true,
    });
    expect(create).toHaveBeenCalledTimes(1);
    // Naming an agent is a different request from "the default".
    await expect(launch(args("claude"), context)).rejects.toThrow(
      COORDINATOR_REQUEST_ID_REUSED_ERROR,
    );
  });

  test.each([false, true])(
    "resolves persisted Pi defaults with no bridge (marked: %p)",
    async (marked) => {
      const project = await storage.addProject(createProject("remote", checkout));
      const snapshot = await coordinator.ensure(project.id);
      const conversation = snapshot.workspace.conversations[0]!;
      const environmentId = coordinatorRuntimeId(snapshot.workspace.id, conversation.id);
      await storage.updateGlobalConfig({
        ...(await storage.loadConfig()).global,
        enabledAgentPlatforms: ["pi"],
      });
      seedStore(path.join(root, "data"), "agent-model-catalog.json", {
        schemaVersion: 1,
        pi: {
          updatedAt: new Date(0).toISOString(),
          models: [
            { platform: "pi", id: "openai/gpt-4", label: "Refused first model" },
            {
              platform: "pi",
              id: "openai/gpt-6.1-sol",
              label: "Saved default",
              ...(marked ? { sessionDefault: true } : {}),
            },
          ],
        },
      });
      const catalog = (await commands.get("get_native_agent_model_catalog")!(
        { environmentId },
        context,
      )) as AgentModel[];
      // The durable cache is served either way; only the row resolution
      // differs. An unmarked (pre-upgrade) cache leaves the model to Pi.
      expect(catalog.filter((model) => model.platform === "pi")).toHaveLength(2);
      const rows = await multiReviewInputWithDefaults(
        {},
        {
          tiers: { global: { defaultAgent: "pi" } },
          global: { defaultAgent: "pi" },
          enabledAgentPlatforms: ["pi"],
        },
        async () => catalog,
      );
      const expected = { agent: "pi", model: marked ? "openai/gpt-6.1-sol" : "default" };
      expect(rows.reviewers).toEqual([expected, expected]);
      expect(rows.reviewModel).toEqual(expected);
      expect(rows.addressFindingsModel).toEqual(expected);
    },
  );

  test("returns the Codex catalogue for a live coordinator conversation", async () => {
    const project = await storage.addProject(createProject("remote", checkout));
    const snapshot = await coordinator.ensure(project.id);
    const conversation = snapshot.workspace.conversations[0]!;
    const environmentId = coordinatorRuntimeId(snapshot.workspace.id, conversation.id);

    await expect(
      commands.get("get_native_agent_model_catalog")!({ environmentId }, context),
    ).resolves.toEqual([]);

    await storage.cacheAgentModelCatalog("codex", [
      {
        id: "gpt-coordinator",
        name: "GPT Coordinator",
        reasoningEfforts: ["medium", "high"],
        defaultReasoningEffort: "high",
      },
    ]);

    const models = await commands.get("get_native_agent_model_catalog")!(
      {
        environmentId,
      },
      context,
    );

    expect(models).toEqual([
      expect.objectContaining({
        platform: "codex",
        id: "gpt-coordinator",
        label: "GPT Coordinator",
        defaultReasoningId: "high",
      }),
    ]);
    // The cached read goes through the same normaliser, so it offers no
    // reasoning-summary parameter either.
    expect((models as AgentModel[])[0]).not.toHaveProperty("parameters");

    await coordinator.closeConversation(project.id, conversation.id);
    await expect(
      commands.get("get_native_agent_model_catalog")!(
        {
          environmentId: coordinatorRuntimeId(snapshot.workspace.id, conversation.id),
        },
        context,
      ),
    ).rejects.toThrow("coordinator conversation is unavailable");
  });

  test("seeds a project-scoped OpenCode catalogue for an unassigned coordinator", async () => {
    const project = await storage.addProject(createProject("remote", checkout));
    const config = await storage.loadConfig();
    await storage.updateGlobalConfig({
      ...config.global,
      enabledAgentPlatforms: ["opencode"],
      coordinatorProviderTiers: "provider-configured",
      openCodeModelProviders: ["openai"],
    });
    const snapshot = await coordinator.ensure(project.id);
    const conversation = snapshot.workspace.conversations[0]!;
    const environmentId = coordinatorRuntimeId(snapshot.workspace.id, conversation.id);
    const refresh = mock(async (_context: CommandContext, agent: string) => {
      expect(agent).toBe("opencode");
      return {
        agent: "opencode" as const,
        models: [
          {
            platform: "opencode" as const,
            id: "openai/gpt-5.4",
            label: "GPT-5.4",
            providerLabel: "OpenAI",
          },
        ],
      };
    });
    commands = createCommandRegistry({ modelCatalogRefresh: refresh as never });

    const result = (await commands.get("get_native_agent_model_catalog")!(
      { environmentId, ensureAgent: "opencode" },
      context,
    )) as { models: { id: string; platform: string }[]; status: string };

    expect(refresh).toHaveBeenCalledTimes(1);
    expect(
      (await storage.getOpenCodeModelCatalog(project.id))?.models.map((model) => model.id),
    ).toEqual(["openai/gpt-5.4"]);
    expect(result).toMatchObject({ status: "ready" });
    expect(result.models).toContainEqual(
      expect.objectContaining({ id: "openai/gpt-5.4", platform: "opencode" }),
    );
  });

  test("rejects invalid coordinator model-catalogue states", async () => {
    const project = await storage.addProject(createProject("remote", checkout));
    const snapshot = await coordinator.ensure(project.id);
    const conversation = snapshot.workspace.conversations[0]!;
    const environmentId = coordinatorRuntimeId(snapshot.workspace.id, conversation.id);
    const catalogue = commands.get("get_native_agent_model_catalog")!;

    // An unassigned conversation is exactly when the composer asks for this
    // catalogue, so it must answer rather than refuse.
    await expect(catalogue({ environmentId }, context)).resolves.toBeDefined();
    await expect(
      catalogue({ environmentId: coordinatorRuntimeId(snapshot.workspace.id) }, context),
    ).rejects.toThrow("coordinator conversation is unavailable");

    await storage.coordinators.mutateCoordinatorWorkspace(project.id, (workspace) => ({
      ...workspace!,
      lifecycleState: "paused",
    }));
    await expect(catalogue({ environmentId }, context)).rejects.toThrow("not ready");

    await storage.coordinators.mutateCoordinatorWorkspace(project.id, (workspace) => ({
      ...workspace!,
      lifecycleState: "ready",
      conversations: workspace!.conversations.map((item) => ({
        ...item,
        agent: "claude",
      })),
    }));
    await storage.saveConfig({
      ...(await storage.loadConfig()),
      global: {
        ...(await storage.loadConfig()).global,
        enabledAgentPlatforms: ["codex"],
      },
    });
    await expect(catalogue({ environmentId }, context)).rejects.toThrow("not qualified");

    await storage.coordinators.mutateCoordinatorWorkspace(project.id, (workspace) => ({
      ...workspace!,
      conversations: workspace!.conversations.map((item) => ({
        ...item,
        agent: "codex",
      })),
    }));
    await storage.updateProject(project.id, { localPath: null });
    await expect(catalogue({ environmentId }, context)).rejects.toThrow(
      "coordinator checkout is unavailable",
    );
  });

  test("rejects unpublished container commits before reserving or creating work", async () => {
    const project = await storage.addProject(createProject("remote", checkout));
    const snapshot = await coordinator.ensure(project.id);
    const conversation = snapshot.workspace.conversations[0]!;
    const head = (await runCommand("git", ["rev-parse", "HEAD"], { cwd: checkout })).stdout.trim();
    const create = mock(async () => ({}));
    commands.set("create_environment", create);
    await expect(
      commands.get("launch_coordinator_environment")!(
        {
          scope: {
            projectId: project.id,
            coordinatorId: snapshot.workspace.id,
            conversationId: conversation.id,
          },
          requestId: "container-launch",
          input: {
            projectId: project.id,
            environmentType: "containerized",
            delegationBaseBranch: "main",
            delegationBaseCommit: head,
            initialPrompt: "Implement it",
          },
        },
        context,
      ),
    ).rejects.toThrow("published to a remote branch");
    expect(create).not.toHaveBeenCalled();
    expect(await storage.coordinators.listCoordinatorWorkflowAssociations(project.id)).toEqual([]);
  });

  test("requires a matching worker commit before a build", async () => {
    const project = await storage.addProject(createProject("remote", checkout));
    const snapshot = await coordinator.ensure(project.id);
    const conversation = snapshot.workspace.conversations[0]!;
    const head = (await runCommand("git", ["rev-parse", "HEAD"], { cwd: checkout })).stdout.trim();
    const environment = createEnvironment(project.id, { name: "worker", environmentType: "local" });
    environment.id = "worker-1";
    environment.createdFromCommit = "b".repeat(40);
    await storage.addEnvironment(environment);
    context.buildPipelines = {
      start: mock(async () => ({})),
    } as unknown as CommandContext["buildPipelines"];
    const scope = {
      projectId: project.id,
      coordinatorId: snapshot.workspace.id,
      conversationId: conversation.id,
    };
    const buildInput = {
      taskId: (await storage.kanban.addKanbanTask(project.id, "Task", "")).id,
      projectId: project.id,
      taskTitle: "Task",
      taskSnapshot: {
        title: "Task",
        description: "",
        acceptanceCriteria: "",
        comments: [],
        images: [],
      },
      environmentType: "local",
      agentType: "codex",
      existingEnvironmentId: environment.id,
      delegationBaseBranch: "main",
      delegationBaseCommit: head,
    };
    await expect(
      commands.get("start_coordinator_build_pipeline")!(
        { scope, requestId: "build-1", input: buildInput },
        context,
      ),
    ).rejects.toThrow("was not created from the requested delegation commit");
  });

  test("deduplicates concurrent build starts", async () => {
    const project = await storage.addProject(createProject("remote", checkout));
    const snapshot = await coordinator.ensure(project.id);
    const conversation = snapshot.workspace.conversations[0]!;
    const head = (await runCommand("git", ["rev-parse", "HEAD"], { cwd: checkout })).stdout.trim();
    const scope = {
      projectId: project.id,
      coordinatorId: snapshot.workspace.id,
      conversationId: conversation.id,
    };
    const buildInput = {
      taskId: (await storage.kanban.addKanbanTask(project.id, "Task", "")).id,
      projectId: project.id,
      taskTitle: "Task",
      taskSnapshot: {
        title: "Task",
        description: "",
        acceptanceCriteria: "",
        comments: [],
        images: [],
      },
      environmentType: "local",
      agentType: "codex",
      delegationBaseBranch: "main",
      delegationBaseCommit: head,
    };
    let releaseBuild!: () => void;
    const buildBarrier = new Promise<void>((resolve) => {
      releaseBuild = resolve;
    });
    const startBuild = mock(async (_input: unknown, coordinatorLaunchId?: string) => {
      await buildBarrier;
      return {
        id: "pipeline-1",
        projectId: project.id,
        environmentId: "pipeline-environment",
        coordinatorLaunchId,
      };
    });
    context.buildPipelines = { start: startBuild } as unknown as CommandContext["buildPipelines"];
    const build = commands.get("start_coordinator_build_pipeline")!;
    const first = build({ scope, requestId: "build-deduped", input: buildInput }, context);
    const second = build({ scope, requestId: "build-deduped", input: buildInput }, context);
    const contenders = Array.from({ length: 20 }, () =>
      build({ scope, requestId: "build-deduped", input: buildInput }, context),
    );
    const deadline = Date.now() + 2_000;
    while (startBuild.mock.calls.length === 0 && Date.now() < deadline) await Bun.sleep(5);
    expect(startBuild).toHaveBeenCalledTimes(1);
    releaseBuild();
    expect(await first).toEqual(await second);
    for (const result of await Promise.all(contenders)) expect(result).toEqual(await first);
    expect(
      await storage.coordinators.listCoordinatorWorkflowAssociations(project.id),
    ).toContainEqual(
      expect.objectContaining({
        kind: "build-pipeline",
        resourceId: "pipeline-1",
        pending: false,
        createdEnvironmentId: "pipeline-environment",
      }),
    );
  });

  test("links a build to its ticket and refuses a taskId that is not a ticket here", async () => {
    const project = await storage.addProject(createProject("remote", checkout));
    const other = await storage.addProject(createProject("other", checkout));
    const snapshot = await coordinator.ensure(project.id);
    const head = (await runCommand("git", ["rev-parse", "HEAD"], { cwd: checkout })).stdout.trim();
    const scope = {
      projectId: project.id,
      coordinatorId: snapshot.workspace.id,
      conversationId: snapshot.workspace.conversations[0]!.id,
    };
    const ticket = await storage.kanban.addKanbanTask(project.id, "Task", "");
    const elsewhere = await storage.kanban.addKanbanTask(other.id, "Elsewhere", "");
    const startBuild = mock(async (_input: unknown, coordinatorLaunchId?: string) => ({
      id: "pipeline-linked",
      projectId: project.id,
      coordinatorLaunchId,
    }));
    context.buildPipelines = { start: startBuild } as unknown as CommandContext["buildPipelines"];
    const input = (taskId: string) => ({
      taskId,
      projectId: project.id,
      taskTitle: "Task",
      taskSnapshot: {
        title: "Task",
        description: "",
        acceptanceCriteria: "",
        comments: [],
        images: [],
      },
      environmentType: "local",
      agentType: "codex",
      delegationBaseBranch: "main",
      delegationBaseCommit: head,
    });
    const build = commands.get("start_coordinator_build_pipeline")!;

    for (const [requestId, taskId] of [
      ["build-missing", "no-such-ticket"],
      ["build-elsewhere", elsewhere.id],
    ]) {
      await expect(build({ scope, requestId, input: input(taskId!) }, context)).rejects.toThrow(
        "Create the ticket with create_ticket first",
      );
    }
    expect(startBuild).not.toHaveBeenCalled();
    expect(await storage.coordinators.listCoordinatorWorkflowAssociations(project.id)).toEqual([]);

    await build({ scope, requestId: "build-linked", input: input(ticket.id) }, context);
    expect(startBuild).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: ticket.id,
        source: { type: "kanban", taskId: ticket.id },
      }),
      expect.any(String),
    );
  });

  test("a replay after the build linked its ticket returns the build instead of a stale refusal", async () => {
    const project = await storage.addProject(createProject("remote", checkout));
    const snapshot = await coordinator.ensure(project.id);
    const head = (await runCommand("git", ["rev-parse", "HEAD"], { cwd: checkout })).stdout.trim();
    const scope = {
      projectId: project.id,
      coordinatorId: snapshot.workspace.id,
      conversationId: snapshot.workspace.conversations[0]!.id,
    };
    const ticket = await storage.kanban.addKanbanTask(project.id, "Task", "");
    const started = { id: "pipeline-replayed", projectId: project.id, environmentId: "env-r" };
    const startBuild = mock(async (_input: unknown, coordinatorLaunchId?: string) => ({
      ...started,
      coordinatorLaunchId,
    }));
    context.buildPipelines = { start: startBuild } as unknown as CommandContext["buildPipelines"];
    const input = {
      taskId: ticket.id,
      expectedRevision: ticket.updatedAt ?? ticket.createdAt,
      projectId: project.id,
      taskTitle: "Task",
      taskSnapshot: {
        title: "Task",
        description: "",
        acceptanceCriteria: "",
        comments: [],
        images: [],
      },
      environmentType: "local",
      agentType: "codex",
      delegationBaseBranch: "main",
      delegationBaseCommit: head,
    };
    const build = commands.get("start_coordinator_build_pipeline")!;
    await build({ scope, requestId: "build-replay", input }, context);
    // Linking the pipeline advances the ticket past the revision the request named.
    await storage.kanban.updateKanbanTask(ticket.id, { buildPipelineId: started.id });
    const read = storage.getBuildPipeline.bind(storage);
    const stored = spyOn(storage, "getBuildPipeline").mockImplementation(async (id) =>
      id === started.id
        ? ({ snapshot: { ...started, taskId: ticket.id } } as Awaited<ReturnType<typeof read>>)
        : read(id),
    );
    try {
      expect(await build({ scope, requestId: "build-replay", input }, context)).toMatchObject({
        id: started.id,
        replayed: true,
      });
      await expect(
        build(
          { scope, requestId: "build-replay", input: { ...input, taskTitle: "Other" } },
          context,
        ),
      ).rejects.toThrow(COORDINATOR_REQUEST_ID_REUSED_ERROR);
    } finally {
      stored.mockRestore();
    }
    expect(startBuild).toHaveBeenCalledTimes(1);
    // A new request still has to name the ticket's current revision.
    await expect(build({ scope, requestId: "build-fresh", input }, context)).rejects.toThrow(
      "Ticket changed",
    );
  });

  test("omitted build choices run the saved defaults", async () => {
    const project = await storage.addProject(createProject("remote", checkout));
    const snapshot = await coordinator.ensure(project.id);
    const conversation = snapshot.workspace.conversations[0]!;
    const head = (await runCommand("git", ["rev-parse", "HEAD"], { cwd: checkout })).stdout.trim();
    const config = await storage.loadConfig();
    await storage.updateGlobalConfig({
      ...config.global,
      enabledAgentPlatforms: ["claude", "codex"],
      agentSettings: {
        defaultAgent: "codex",
        actionDefaults: {
          review: { platform: "claude", model: "opus", reasoningEffort: "high" },
          review2: { platform: "codex", model: "gpt-5.6" },
          addressFindings: { platform: "codex", model: "gpt-5.6", reasoningEffort: "medium" },
        },
        multiReview: { autoFix: true, reviewerCount: 2 },
      },
    });
    const scope = {
      projectId: project.id,
      coordinatorId: snapshot.workspace.id,
      conversationId: conversation.id,
    };
    const startBuild = mock(async (_input: unknown, coordinatorLaunchId?: string) => ({
      id: "pipeline-defaults",
      projectId: project.id,
      coordinatorLaunchId,
    }));
    context.buildPipelines = { start: startBuild } as unknown as CommandContext["buildPipelines"];
    await commands.get("start_coordinator_build_pipeline")!(
      {
        scope,
        requestId: "build-defaults",
        input: {
          taskId: (await storage.kanban.addKanbanTask(project.id, "Task", "")).id,
          projectId: project.id,
          taskTitle: "Task",
          taskSnapshot: {
            title: "Task",
            description: "",
            acceptanceCriteria: "",
            comments: [],
            images: [],
          },
          environmentType: "local",
          delegationBaseBranch: "main",
          delegationBaseCommit: head,
        },
      },
      context,
    );
    const opus = { agent: "claude", model: "opus", reasoningEffort: "high" };
    const fix = { agent: "codex", model: "gpt-5.6", reasoningEffort: "medium" };
    expect(startBuild).toHaveBeenCalledWith(
      expect.objectContaining({
        agentType: "codex",
        reviewers: [opus, { agent: "codex", model: "gpt-5.6" }],
        reviewPreparation: opus,
        steps: expect.objectContaining({ review: opus, "address-findings": fix, verify: fix }),
      }),
      expect.any(String),
    );

    // An explicit step replaces only that step; explicit reviewers replace the
    // saved rows; the rest keeps its defaults.
    await commands.get("start_coordinator_build_pipeline")!(
      {
        scope,
        requestId: "build-overrides",
        input: {
          taskId: (await storage.kanban.addKanbanTask(project.id, "Task 2", "")).id,
          projectId: project.id,
          taskTitle: "Task",
          taskSnapshot: {
            title: "Task",
            description: "",
            acceptanceCriteria: "",
            comments: [],
            images: [],
          },
          environmentType: "local",
          delegationBaseBranch: "main",
          delegationBaseCommit: head,
          steps: { build: { agent: "claude" }, verify: { agent: "claude", model: "sonnet" } },
          reviewers: [{ agent: "codex", model: "gpt-5.6" }],
        },
      },
      context,
    );
    expect(startBuild).toHaveBeenLastCalledWith(
      expect.objectContaining({
        agentType: "claude",
        reviewers: undefined,
        reviewPreparation: undefined,
        steps: expect.objectContaining({
          build: { agent: "claude" },
          review: { agent: "codex", model: "gpt-5.6" },
          "address-findings": fix,
          verify: { agent: "claude", model: "sonnet" },
        }),
      }),
      expect.any(String),
    );
  });

  test("returns worker start errors and rejects cross-project coordinator mail", async () => {
    const project = await storage.addProject(createProject("remote", checkout));
    const otherProject = await storage.addProject(createProject("other", checkout));
    const snapshot = await coordinator.ensure(project.id);
    const conversation = snapshot.workspace.conversations[0]!;
    const head = (await runCommand("git", ["rev-parse", "HEAD"], { cwd: checkout })).stdout.trim();
    const worker = createEnvironment(project.id, { name: "worker", environmentType: "local" });
    worker.id = "worker-stopped";
    worker.status = "stopped";
    const create = mock(async () => {
      await storage.addEnvironment(worker);
      return worker;
    });
    commands.set("create_environment", create);
    commands.set(
      "start_environment_background",
      mock(async () => Promise.reject(new Error("boot failed"))),
    );
    const scope = {
      projectId: project.id,
      coordinatorId: snapshot.workspace.id,
      conversationId: conversation.id,
    };
    await expect(
      commands.get("launch_coordinator_environment")!(
        {
          scope,
          requestId: "launch-error",
          input: {
            projectId: project.id,
            environmentType: "local",
            delegationBaseBranch: "main",
            delegationBaseCommit: head,
            initialPrompt: "Implement it",
          },
        },
        context,
      ),
    ).resolves.toMatchObject({
      environment: { id: worker.id },
      startError: "boot failed",
      coordinatorDelegationOpened: false,
    });
    expect(await storage.coordinators.listOpenCoordinatorDelegations()).toEqual([]);

    const foreign = createEnvironment(otherProject.id, {
      name: "foreign",
      environmentType: "local",
    });
    await storage.addEnvironment(foreign);
    // Another project's environment and one that is gone get the same answer.
    for (const toEnvironmentId of [foreign.id, "deleted-environment"])
      await expect(
        commands.get("send_coordinator_agent_mail")!(
          {
            ...scope,
            requestId: `mail-${toEnvironmentId}`,
            toEnvironmentId,
            toTabId: "tab-1",
            body: "Cross the boundary",
          },
          context,
        ),
      ).rejects.toThrow(missingEnvironmentMessage(toEnvironmentId));
  });

  test("opens delegations only for scheduled mail; a follow-up joins the open one", async () => {
    const project = await storage.addProject(createProject("remote", checkout));
    await storage.patchRepositorySettings(project.id, { coordinatorOtherEnvironments: true });
    const snapshot = await coordinator.ensure(project.id);
    const conversation = snapshot.workspace.conversations[0]!;
    await coordinator.assignConversationAgent(project.id, conversation.id, "codex");
    const worker = createEnvironment(project.id, { name: "worker", environmentType: "local" });
    worker.status = "running";
    worker.setupPhase = "ready";
    worker.setupScriptsComplete = true;
    await storage.addEnvironment(worker);
    const scope = {
      projectId: project.id,
      coordinatorId: snapshot.workspace.id,
      conversationId: conversation.id,
    };
    const send = commands.get("send_coordinator_agent_mail")!;

    await storage.savePaneLayout(
      worker.id,
      {
        version: PANE_LAYOUT_VERSION,
        containerId: null,
        activePaneId: "pane",
        root: {
          kind: "leaf",
          id: "pane",
          tabs: [{ id: "plain", type: "codex" }],
          activeTabId: "plain",
        },
      },
      0,
    );
    await storage.synchronizeAgentMailboxes();
    const stored = await send(
      {
        ...scope,
        requestId: "stored-request",
        toEnvironmentId: worker.id,
        toTabId: "plain",
        body: "This tab cannot receive an agent turn.",
      },
      context,
    );
    expect(stored).toMatchObject({
      placement: "stored",
      coordinatorDelegationOpened: false,
    });
    expect(await storage.coordinators.listOpenCoordinatorDelegations()).toEqual([]);

    await storage.savePaneLayout(
      worker.id,
      {
        version: PANE_LAYOUT_VERSION,
        containerId: null,
        activePaneId: "pane",
        root: {
          kind: "leaf",
          id: "pane",
          tabs: [
            {
              id: "agent",
              type: "agent-native",
              nativeAgentData: { environmentId: worker.id, platform: "codex" },
            },
          ],
          activeTabId: "agent",
        },
      },
      1,
    );
    await storage.synchronizeAgentMailboxes();
    await expect(
      send(
        {
          ...scope,
          requestId: "first-request",
          toEnvironmentId: worker.id,
          toTabId: "agent",
          body: "First request.",
        },
        context,
      ),
    ).resolves.toMatchObject({
      placement: "pending-inject",
      coordinatorDelegationOpened: true,
    });
    // Let the first request reach the worker, then pause the follow-up after
    // joining has been read. Completion must wait for durable publication.
    const mailbox = (await storage.getAgentMailMailbox(worker.id, "agent")).descriptor;
    const initial = (await storage.listPendingAgentMailInjects())[0]!.message;
    await storage.beginAgentMailInject(mailbox.mailboxId, initial.id, mailbox.incarnationId);
    await storage.finishAgentMailInject(mailbox.mailboxId, initial.id, { outcome: "accepted" });
    let entered!: () => void;
    let release!: () => void;
    const enteredPromise = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const originalSend = storage.sendAgentMail.bind(storage);
    storage.sendAgentMail = async (...args) => {
      entered();
      await released;
      return originalSend(...args);
    };
    const followUp = send(
      {
        ...scope,
        requestId: "racing-follow-up",
        toEnvironmentId: worker.id,
        body: "Finish this too.",
      },
      context,
    );
    await enteredPromise;
    const completion = coordinator.settleWorkerDelegations({
      environmentId: worker.id,
      tabId: "agent",
      state: "completed",
    });
    release();
    await followUp;
    storage.sendAgentMail = originalSend;
    await completion;
    expect(await storage.coordinators.listOpenCoordinatorDelegations()).toHaveLength(1);
    // A follow-up while the worker is still on the first request joins that
    // delegation: delivered, and one wake for both — never a second delegation.
    await expect(
      send(
        {
          ...scope,
          requestId: "overlapping-request",
          toEnvironmentId: worker.id,
          body: "Second request.",
        },
        context,
      ),
    ).resolves.toMatchObject({
      placement: "pending-inject",
      toTabId: "agent",
      coordinatorDelegationOpened: true,
    });
    expect(await storage.coordinators.listOpenCoordinatorDelegations()).toHaveLength(1);
    for (const item of await storage.listPendingAgentMailInjects()) {
      await storage.beginAgentMailInject(
        item.mailbox.mailboxId,
        item.message.id,
        item.mailbox.incarnationId,
      );
      await storage.finishAgentMailInject(item.mailbox.mailboxId, item.message.id, {
        outcome: "accepted",
      });
    }
    await coordinator.settleWorkerDelegations({
      environmentId: worker.id,
      tabId: "agent",
      state: "completed",
    });
    await coordinator.settleWorkerDelegations({
      environmentId: worker.id,
      tabId: "agent",
      state: "completed",
    });
    expect(await storage.coordinators.listOpenCoordinatorDelegations()).toHaveLength(0);
    expect(await storage.listPendingAgentMailInjects()).toHaveLength(1);
  });

  test("converting the main preserves the binding and retires only its main authority", async () => {
    const project = await storage.addProject(createProject("remote", checkout));
    const snapshot = await coordinator.ensure(project.id);
    const conversation = snapshot.workspace.conversations[0]!;
    await coordinator.assignConversationAgent(project.id, conversation.id, "codex");
    const runtimeId = coordinatorRuntimeId(snapshot.workspace.id, conversation.id);
    const sessionKey = nativeAgentSessionStorageKey(
      runtimeId,
      "codex",
      conversation.logicalSessionKey,
    );
    await storage.adoptNativeAgentSession({
      key: sessionKey,
      environmentId: runtimeId,
      agent: "codex",
      logicalSessionKey: conversation.logicalSessionKey,
      providerSessionId: "thread-1",
      origin: "coordinator",
      executionPolicy: "coordinator-read-only",
      owner: {
        kind: "coordinator",
        projectId: project.id,
        coordinatorId: snapshot.workspace.id,
      },
    });

    await coordinator.createConversation(project.id);
    const revoke = mock(() => undefined);
    const stopBridge = mock(async () => undefined);
    context.controlMcp = {
      revokeCoordinatorCredentials: revoke,
    } as unknown as CommandContext["controlMcp"];
    commands.set("stop_local_codex_server_cmd", stopBridge);
    const convert = () =>
      commands.get("convert_coordinator_to_side_agent")!(
        { projectId: project.id, conversationId: conversation.id },
        context,
      );
    context.nativeAgents = {
      hasObservedLiveWork: async () => true,
    } as unknown as CommandContext["nativeAgents"];
    await expect(convert()).rejects.toThrow("Wait for");
    expect(revoke).not.toHaveBeenCalled();
    context.nativeAgents = undefined;
    await convert();
    const workspace = (await coordinator.get(project.id))!.workspace;
    const main = workspace.conversations.filter((item) => item.role === "main");
    expect(main).toHaveLength(1);
    expect(main[0]!.agent).toBeUndefined();
    expect(workspace.selectedConversationId).toBe(main[0]!.id);
    expect(workspace.conversations.find((item) => item.id === conversation.id)).toMatchObject({
      role: "side",
      sideOrdinal: 2,
      agent: "codex",
      tabId: conversation.tabId,
      logicalSessionKey: conversation.logicalSessionKey,
    });
    expect((await storage.getNativeAgentSession(sessionKey))?.providerSessionId).toBe("thread-1");
    expect(revoke).toHaveBeenCalledWith(workspace.id, conversation.id);
    expect(stopBridge).toHaveBeenCalledWith({ environmentId: runtimeId }, context);
    await expect(convert()).rejects.toThrow("no longer available");
    expect(stopBridge).toHaveBeenCalledTimes(1);
  });

  /** An assigned main ready to convert, with the command's collaborators mocked. */
  async function convertibleMain() {
    const project = await storage.addProject(createProject("remote", checkout));
    const snapshot = await coordinator.ensure(project.id);
    const conversation = snapshot.workspace.conversations[0]!;
    await coordinator.assignConversationAgent(project.id, conversation.id, "codex");
    const runtimeId = coordinatorRuntimeId(snapshot.workspace.id, conversation.id);
    const revoke = mock(() => undefined);
    const stopBridge = mock(async () => undefined);
    context.controlMcp = {
      revokeCoordinatorCredentials: revoke,
    } as unknown as CommandContext["controlMcp"];
    commands.set("stop_local_codex_server_cmd", stopBridge);
    const convert = (closeUnused?: unknown) =>
      commands.get("convert_coordinator_to_side_agent")!(
        { projectId: project.id, conversationId: conversation.id, closeUnused },
        context,
      );
    const role = async () =>
      (await storage.coordinators.getCoordinatorWorkspace(project.id))!.conversations.find(
        (item) => item.id === conversation.id,
      )!.role;
    return { project, conversation, runtimeId, revoke, stopBridge, convert, role };
  }

  test("conversion refuses prompts until the old bridge is retired, and waits for a submission", async () => {
    const { runtimeId, stopBridge, convert, role } = await convertibleMain();
    const fence = context.runtime.environments.fence;
    // A submission still being acknowledged refuses conversion outright.
    const releaseSubmission = fence.beginAgentWork(runtimeId);
    await expect(convert()).rejects.toThrow("submission is in progress");
    expect(await role()).toBe("main");
    releaseSubmission();

    // Dispatch is refused from the live-work check through the bridge stop.
    const refusals: string[] = [];
    const checkDispatch = () => {
      try {
        fence.assertAcceptsAgentWork(runtimeId);
        refusals.push("admitted");
      } catch (error) {
        refusals.push((error as Error).message);
      }
    };
    context.nativeAgents = {
      hasObservedLiveWork: async () => {
        checkDispatch();
        return false;
      },
    } as unknown as CommandContext["nativeAgents"];
    stopBridge.mockImplementation(async () => {
      checkDispatch();
      return undefined;
    });
    await convert();
    expect(refusals).toHaveLength(3);
    for (const refusal of refusals) expect(refusal).toContain("changing agent");
    expect(stopBridge).toHaveBeenCalledTimes(1);
    expect(() => fence.assertAcceptsAgentWork(runtimeId)).not.toThrow();
    expect(await role()).toBe("side");
  });

  test("work that appears after the check is never killed; the bridge is replaced when idle", async () => {
    const { conversation, revoke, stopBridge, convert, role } = await convertibleMain();
    let checks = 0;
    context.nativeAgents = {
      // Idle at the first check, busy (a background task) by the bridge stop.
      hasObservedLiveWork: async () => ++checks > 1,
    } as unknown as CommandContext["nativeAgents"];
    await convert();
    expect(await role()).toBe("side");
    expect(revoke).toHaveBeenCalledWith(expect.any(String), conversation.id);
    expect(stopBridge).not.toHaveBeenCalled();
  });

  test("retirement happens once the role is written, whatever fails after it", async () => {
    const { revoke, stopBridge, convert, role } = await convertibleMain();
    // A failed stop is recorded, not swallowed into a failed command: the role
    // is already side, and the stale launch is replaced at its next start.
    stopBridge.mockImplementation(async () => {
      throw new Error("stop failed");
    });
    await expect(convert()).resolves.toBeTruthy();
    expect(await role()).toBe("side");
    expect(revoke).toHaveBeenCalledTimes(1);
  });

  test("a snapshot read failing after the role change still retires the old main", async () => {
    const { revoke, stopBridge, convert, role } = await convertibleMain();
    const coordinators = storage.coordinators as unknown as {
      getCoordinatorWorkflowStoreState: () => Promise<unknown>;
    };
    const original = coordinators.getCoordinatorWorkflowStoreState;
    coordinators.getCoordinatorWorkflowStoreState = async () => {
      throw new Error("workflow store unreadable");
    };
    try {
      await expect(convert()).rejects.toThrow("workflow store unreadable");
    } finally {
      coordinators.getCoordinatorWorkflowStoreState = original;
    }
    expect(await role()).toBe("side");
    expect(revoke).toHaveBeenCalledTimes(1);
    expect(stopBridge).toHaveBeenCalledTimes(1);
  });

  test("conversion closes unused side composers before the conversation limit", async () => {
    const { project, conversation, convert, role } = await convertibleMain();
    // The main plus fifteen sides is the limit, so conversion has no room.
    let workspace = (await coordinator.get(project.id))!.workspace;
    for (let index = 0; index < 15; index += 1) {
      workspace = (await coordinator.createConversation(project.id)).workspace;
    }
    const sides = workspace.conversations.filter((item) => item.role === "side");
    expect(sides).toHaveLength(15);
    await expect(convert()).rejects.toThrow("conversation limit");
    expect(await role()).toBe("main");
    // A non-string entry is ignored, as for create_coordinator_conversation.
    const converted = (await convert([sides[0]!.id, 7])) as { workspace: typeof workspace };
    const closed = converted.workspace.conversations.find((item) => item.id === sides[0]!.id);
    expect(closed?.closedAt).toBeDefined();
    expect(
      converted.workspace.conversations.find((item) => item.id === conversation.id),
    ).toMatchObject({ role: "side", sideOrdinal: 1 });
    expect(converted.workspace.conversations.filter((item) => !item.closedAt)).toHaveLength(16);
  });

  test("conversion refuses a conversation that is not the assigned main", async () => {
    const { project, conversation, convert } = await convertibleMain();
    const side = (await coordinator.createConversation(project.id)).workspace.conversations.find(
      (item) => item.role === "side",
    )!;
    // The service validates against the record it writes: a stale id, a side
    // and an already converted main are all refused.
    await expect(coordinator.convertToSideAgent(project.id, side.id)).rejects.toThrow(
      "Only the current main conversation",
    );
    await convert();
    await expect(coordinator.convertToSideAgent(project.id, conversation.id)).rejects.toThrow(
      "Only the current main conversation",
    );
    const fresh = coordinatorMainConversationOf(
      (await storage.coordinators.getCoordinatorWorkspace(project.id))!,
    );
    // An unassigned main has no session to keep.
    await expect(coordinator.convertToSideAgent(project.id, fresh.id)).rejects.toThrow(
      "Only the current main conversation",
    );
  });

  test("retires session, credential, bridge, and mailbox before closing a conversation", async () => {
    const project = await storage.addProject(createProject("remote", checkout));
    const snapshot = await coordinator.ensure(project.id);
    const conversation = snapshot.workspace.conversations[0]!;
    await coordinator.assignConversationAgent(project.id, conversation.id, "codex");
    const runtimeId = coordinatorRuntimeId(snapshot.workspace.id, conversation.id);
    const sessionKey = nativeAgentSessionStorageKey(
      runtimeId,
      "codex",
      conversation.logicalSessionKey,
    );
    await storage.adoptNativeAgentSession({
      key: sessionKey,
      environmentId: runtimeId,
      agent: "codex",
      logicalSessionKey: conversation.logicalSessionKey,
      providerSessionId: "thread-1",
      origin: "coordinator",
      executionPolicy: "coordinator-read-only",
      owner: {
        kind: "coordinator",
        projectId: project.id,
        coordinatorId: snapshot.workspace.id,
      },
    });
    const terminateCommands = mock(async () => undefined);
    const clearPrompts = mock(() => undefined);
    context.userCommands = {
      terminateForEnvironment: terminateCommands,
    } as unknown as CommandContext["userCommands"];
    context.humanPrompts = {
      clearEnvironment: clearPrompts,
    } as unknown as CommandContext["humanPrompts"];
    const stopProjection = mock(async () => undefined);
    const revoke = mock(() => undefined);
    const stopBridge = mock(async () => undefined);
    context.nativeAgents = {
      stopProjectionSession: stopProjection,
    } as unknown as CommandContext["nativeAgents"];
    context.controlMcp = {
      revokeCoordinatorCredentials: revoke,
    } as unknown as CommandContext["controlMcp"];
    commands.set("stop_local_codex_server_cmd", stopBridge);

    const closed = await commands.get("close_coordinator_conversation")!(
      { projectId: project.id, conversationId: conversation.id },
      context,
    );
    expect(terminateCommands).toHaveBeenCalledWith(runtimeId);
    expect(clearPrompts).toHaveBeenCalledWith(runtimeId);
    expect(stopProjection).toHaveBeenCalledWith({
      environmentId: runtimeId,
      agent: "codex",
      logicalSessionKey: conversation.logicalSessionKey,
    });
    expect(revoke).toHaveBeenCalledWith(snapshot.workspace.id, conversation.id);
    expect(stopBridge).toHaveBeenCalledWith({ environmentId: runtimeId }, context);
    expect(closed).toMatchObject({ workspace: { selectedConversationId: null } });
    expect(await storage.getNativeAgentSession(sessionKey)).toBeNull();
  });

  test("retires whichever platform's bridge the conversation actually belongs to", async () => {
    // Teardown named the Codex stop command literally, so a conversation on any
    // other platform left its bridge, its transcript and its scoped MCP
    // credential running after the tab closed.
    const project = await storage.addProject(createProject("remote", checkout));
    const snapshot = await coordinator.ensure(project.id);
    const conversation = snapshot.workspace.conversations[0]!;
    await coordinator.assignConversationAgent(project.id, conversation.id, "claude");
    const runtimeId = coordinatorRuntimeId(snapshot.workspace.id, conversation.id);
    const sessionKey = nativeAgentSessionStorageKey(
      runtimeId,
      "claude",
      conversation.logicalSessionKey,
    );
    await storage.adoptNativeAgentSession({
      key: sessionKey,
      environmentId: runtimeId,
      agent: "claude",
      logicalSessionKey: conversation.logicalSessionKey,
      providerSessionId: "sdk-session-1",
      origin: "coordinator",
      executionPolicy: "coordinator-read-only",
      owner: {
        kind: "coordinator",
        projectId: project.id,
        coordinatorId: snapshot.workspace.id,
      },
    });
    const stopProjection = mock(async () => undefined);
    const stopClaude = mock(async () => undefined);
    const stopCodex = mock(async () => undefined);
    context.nativeAgents = {
      stopProjectionSession: stopProjection,
    } as unknown as CommandContext["nativeAgents"];
    context.controlMcp = {
      revokeCoordinatorCredentials: mock(() => undefined),
    } as unknown as CommandContext["controlMcp"];
    commands.set("stop_local_claude_server_cmd", stopClaude);
    commands.set("stop_local_codex_server_cmd", stopCodex);

    await commands.get("close_coordinator_conversation")!(
      { projectId: project.id, conversationId: conversation.id },
      context,
    );
    expect(stopClaude).toHaveBeenCalledWith({ environmentId: runtimeId }, context);
    expect(stopCodex).not.toHaveBeenCalled();
    expect(stopProjection).toHaveBeenCalledWith({
      environmentId: runtimeId,
      agent: "claude",
      logicalSessionKey: conversation.logicalSessionKey,
    });
    expect(await storage.getNativeAgentSession(sessionKey)).toBeNull();
  });

  test("closing an unassigned conversation revokes its credential and stops no bridge", async () => {
    const project = await storage.addProject(createProject("remote", checkout));
    const snapshot = await coordinator.ensure(project.id);
    const conversation = snapshot.workspace.conversations[0]!;
    expect(conversation.agent).toBeUndefined();
    const revoke = mock(() => undefined);
    const stopProjection = mock(async () => undefined);
    const stopCodex = mock(async () => undefined);
    context.nativeAgents = {
      stopProjectionSession: stopProjection,
    } as unknown as CommandContext["nativeAgents"];
    context.controlMcp = {
      revokeCoordinatorCredentials: revoke,
    } as unknown as CommandContext["controlMcp"];
    commands.set("stop_local_codex_server_cmd", stopCodex);

    await commands.get("close_coordinator_conversation")!(
      { projectId: project.id, conversationId: conversation.id },
      context,
    );
    // Nothing reached a provider, so there is no session, bridge or rollout —
    // but the credential is issued up front and must still be revoked.
    expect(stopProjection).not.toHaveBeenCalled();
    expect(stopCodex).not.toHaveBeenCalled();
    expect(revoke).toHaveBeenCalledWith(snapshot.workspace.id, conversation.id);
  });

  test("workflow bookkeeping announces only real changes", async () => {
    const project = await storage.addProject(createProject("remote", checkout));
    const snapshot = await coordinator.ensure(project.id);
    const mine = await storage.coordinators.followCoordinatorPullRequest({
      projectId: project.id,
      coordinatorId: snapshot.workspace.id,
      environmentId: "gone-env",
      requestId: "mine",
      source: "create-pr",
      prUrl: "https://github.com/o/r/pull/1",
    });
    const announced: string[] = [];
    storage.addResourceChangeListener((change) => {
      if (change.resource === "coordinator") announced.push(change.id);
    });

    await storage.coordinators.markCoordinatorWorkflowNotified(mine.id, 1);
    expect(announced).toEqual([project.id]);
    await storage.coordinators.markCoordinatorWorkflowNotified(mine.id, 1);
    expect(announced).toEqual([project.id]);
    await storage.coordinators.updateCoordinatorWorkflowAssociation(mine.id, (current) => {
      current.pullRequest!.final = {
        prUrl: current.pullRequest!.prUrl!,
        prState: "merged",
        at: new Date().toISOString(),
      };
      return true;
    });
    expect(announced).toEqual([project.id, project.id]);
  });
});
