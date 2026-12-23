import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createCommandRegistry } from "./registry.js";
import type { CommandContext } from "./context.js";
import { createProject, StorageService } from "../storage/service.js";
import { BackendRuntime } from "../backend-runtime.js";

/** create_environment's launch intent: everything is checked before a write. */
describe("create_environment launch intent validation", () => {
  let dataDir: string;
  let storage: StorageService;
  let projectId: string;
  let writes: string[];
  let context: CommandContext;

  beforeEach(async () => {
    dataDir = await mkdtemp(path.join(tmpdir(), "ork-create-launch-"));
    storage = new StorageService(dataDir);
    await storage.init();
    projectId = (await storage.addProject(createProject("https://example.invalid/repo.git"))).id;
    writes = [];
    const patch = storage.patchRepositoryConfig.bind(storage);
    storage.patchRepositoryConfig = async (...args) => {
      writes.push("config");
      return patch(...args);
    };
    const add = storage.addEnvironment.bind(storage);
    storage.addEnvironment = async (environment) => {
      writes.push("environment");
      return add(environment);
    };
    context = {
      storage,
      emit: () => undefined,
      environmentLifecycleTasks: {},
      runtime: new BackendRuntime({ emit: () => undefined }),
    } as unknown as CommandContext;
  });

  afterEach(async () => {
    await rm(dataDir, { recursive: true, force: true });
  });

  function create(args: Record<string, unknown>) {
    const command = createCommandRegistry().get("create_environment");
    if (!command) throw new Error("create_environment was not registered");
    return command(
      { projectId, name: "Launch intent", environmentType: "containerized", ...args },
      context,
    );
  }

  async function expectNothingWritten(): Promise<void> {
    expect(writes).toEqual([]);
    expect(await storage.getEnvironmentsByProject(projectId)).toHaveLength(0);
    expect((await storage.getRepositoryConfig(projectId)).lastEnvironmentType).toBeUndefined();
  }

  test.each([true, false])(
    "rejects promptLaunch beside a legacy pendingAgentLaunch of %p before any write",
    async (legacy) => {
      await expect(
        create({
          promptLaunch: { interactionMode: "task", pendingAgentLaunch: true },
          pendingAgentLaunch: legacy,
        }),
      ).rejects.toThrow("Specify only one launch intent");
      await expectNothingWritten();
    },
  );

  test.each([
    ["an unknown interaction mode", { interactionMode: "autopilot", pendingAgentLaunch: true }],
    ["a non-boolean launch flag", { interactionMode: "task", pendingAgentLaunch: "yes" }],
    ["a missing launch flag", { interactionMode: "interactive" }],
    ["a missing interaction mode", { pendingAgentLaunch: false }],
    ["a non-object group", "task"],
  ])("rejects promptLaunch with %s before any write", async (_label, promptLaunch) => {
    await expect(create({ promptLaunch })).rejects.toThrow();
    await expectNothingWritten();
  });

  test("rejects a Task launch in plan mode before any write; Interactive may plan", async () => {
    await expect(
      create({
        promptLaunch: { interactionMode: "task", pendingAgentLaunch: true },
        initialConversationMode: "plan",
      }),
    ).rejects.toThrow("Plan mode needs an Interactive environment");
    await expectNothingWritten();
    const created = (await create({
      promptLaunch: { interactionMode: "interactive", pendingAgentLaunch: true },
      initialConversationMode: "plan",
    })) as { id: string };
    expect(await storage.getEnvironment(created.id)).toMatchObject({
      interactionMode: "interactive",
      initialConversationMode: "plan",
    });
  });

  test("rejects promptLaunch for the pipeline's own environment before any write", async () => {
    await expect(
      create({
        buildPipelineId: "pipeline-1",
        promptLaunch: { interactionMode: "interactive", pendingAgentLaunch: true },
      }),
    ).rejects.toThrow("Pipeline environments use the pipeline interaction policy");
    await expectNothingWritten();
  });

  test("a pipeline environment still takes the legacy launch flag without a mode", async () => {
    const created = (await create({
      buildPipelineId: "pipeline-1",
      pendingAgentLaunch: true,
    })) as { id: string };
    const stored = await storage.getEnvironment(created.id);
    expect(stored).toMatchObject({ buildPipelineId: "pipeline-1", pendingAgentLaunch: true });
    expect(stored?.interactionMode).toBeUndefined();
  });

  test("stores the prompt launch's mode and flag together", async () => {
    const created = (await create({
      promptLaunch: { interactionMode: "interactive", pendingAgentLaunch: true },
    })) as { id: string };
    expect(await storage.getEnvironment(created.id)).toMatchObject({
      interactionMode: "interactive",
      pendingAgentLaunch: true,
    });
    expect(writes).toEqual(["config", "environment"]);
  });
});
