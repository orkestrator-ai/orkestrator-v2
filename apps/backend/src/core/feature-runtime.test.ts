import { describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { coordinatorRuntimeId } from "@orkestrator/protocol/coordinator";
import type { AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import { StorageService } from "./storage/service.js";
import {
  featureRuntime,
  featureRuntimeId,
  isFeatureRuntime,
  planningAgentQualifications,
  resolvePlanningAgent,
} from "./feature-runtime.js";
import { localRuntimeEnvironment, startLocalServerUnlocked } from "./commands/servers.js";
import type { CommandContext } from "./commands/context.js";

async function withPlanning(
  run: (context: {
    storage: StorageService;
    dataDir: string;
    featureId: string;
    enable: (platforms: AgentPlatform[]) => Promise<void>;
    link: (agent: AgentPlatform) => Promise<string>;
  }) => Promise<void>,
) {
  const dataDir = await fs.mkdtemp(path.join(tmpdir(), "ork-feature-runtime-"));
  const storage = new StorageService(dataDir);
  await storage.init();
  try {
    const plan = await storage.kanban.createFeaturePlan("project-1");
    await run({
      storage,
      dataDir,
      featureId: plan.id,
      enable: async (platforms) => {
        const config = await storage.loadConfig();
        await storage.saveConfig({
          ...config,
          global: { ...config.global, enabledAgentPlatforms: platforms },
        });
      },
      link: async (agent) => {
        const id = featureRuntimeId(plan.id, agent);
        await storage.kanban.updateFeaturePlan(plan.id, { agent, codexEnvironmentId: id });
        return id;
      },
    });
  } finally {
    storage.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
}

async function addProject(storage: StorageService, localPath?: string) {
  await storage.addProject({
    id: "project-1",
    name: "acme",
    gitUrl: "https://example.invalid/acme.git",
    ...(localPath ? { localPath } : {}),
    addedAt: new Date().toISOString(),
    order: 0,
  } as never);
}

describe("feature planning runtime", () => {
  test("runtime ids are scoped to one feature and one agent", () => {
    const id = featureRuntimeId("feature-1", "codex");
    expect(isFeatureRuntime(id)).toBe(true);
    expect(isFeatureRuntime(coordinatorRuntimeId("coordinator-1", "codex"))).toBe(false);
    expect(() => featureRuntimeId("../escape", "codex")).toThrow("Invalid feature id");
  });

  test("synthesizes a local, read-only environment on the project checkout", async () => {
    await withPlanning(async ({ storage, dataDir, link }) => {
      await addProject(storage, dataDir);
      const id = await link("codex");
      const { environment, agent } = await featureRuntime(storage, id);
      expect(agent).toBe("codex");
      expect(environment).toMatchObject({
        id,
        projectId: "project-1",
        environmentType: "local",
        status: "running",
        containerId: null,
        worktreePath: await fs.realpath(dataDir),
      });
    });
  });

  test("refuses an id that is not a planning runtime of this feature", async () => {
    await withPlanning(async ({ storage, dataDir, featureId }) => {
      await addProject(storage, dataDir);
      await expect(
        featureRuntime(storage, coordinatorRuntimeId("coordinator-1", "codex")),
      ).rejects.toThrow("Invalid planning runtime");
      await expect(
        featureRuntime(storage, coordinatorRuntimeId(`feature-${featureId}`, "nonsense")),
      ).rejects.toThrow("Invalid planning runtime");
    });
  });

  test("refuses a runtime whose agent is not the plan's, or no longer eligible", async () => {
    await withPlanning(async ({ storage, dataDir, featureId, enable, link }) => {
      await addProject(storage, dataDir);
      await link("codex");
      await expect(featureRuntime(storage, featureRuntimeId(featureId, "claude"))).rejects.toThrow(
        "Choose an available coordinator agent",
      );
      await enable(["claude"]);
      await expect(featureRuntime(storage, featureRuntimeId(featureId, "codex"))).rejects.toThrow(
        "Choose an available coordinator agent",
      );
    });
  });

  test("refuses a project without a local checkout", async () => {
    await withPlanning(async ({ storage, link }) => {
      await addProject(storage);
      const id = await link("codex");
      await expect(featureRuntime(storage, id)).rejects.toThrow(
        "Feature planning requires a local project checkout.",
      );
    });
  });

  test("a planning bridge is started only for the agent its runtime names", async () => {
    await withPlanning(async ({ storage, featureId }) => {
      const context = {
        storage,
        runtime: { environments: { fence: { assertNotMoving: () => undefined } } },
      } as unknown as CommandContext;
      await expect(
        startLocalServerUnlocked(featureRuntimeId(featureId, "codex"), context, "claude"),
      ).rejects.toThrow("Wrong planning provider");
    });
  });

  test("the local server path sees the synthesized environment and its bridge", async () => {
    await withPlanning(async ({ storage, dataDir, link }) => {
      await addProject(storage, dataDir);
      const id = await link("codex");
      let child: { pid: number } | undefined;
      const context = {
        storage,
        runtime: {
          localServers: { process: (key: string) => (key === `codex:${id}` ? child : undefined) },
        },
      } as unknown as CommandContext;
      const idle = await localRuntimeEnvironment(id, context);
      expect(idle).toMatchObject({ id, environmentType: "local" });
      expect(idle?.worktreePath).toBe(await fs.realpath(dataDir));
      // Not a stored environment: nothing is registered for planning.
      expect(await storage.getEnvironment(id)).toBeNull();

      child = { pid: 4242 };
      const running = await localRuntimeEnvironment(id, context);
      expect(running).toMatchObject({ id, environmentType: "local" });
    });
  });
});

describe("planning agent selection", () => {
  test("lists eligible agents with their tier", async () => {
    await withPlanning(async ({ storage, enable }) => {
      await enable(["claude", "codex"]);
      const agents = await planningAgentQualifications(storage);
      expect(agents.map((entry) => entry.agent).sort()).toEqual(["claude", "codex"]);
      expect(agents.every((entry) => typeof entry.tier === "string")).toBe(true);
    });
  });

  test("prefers the plan's agent, then Codex, then the first eligible agent", async () => {
    await withPlanning(async ({ storage, enable }) => {
      await enable(["claude", "codex"]);
      expect(await resolvePlanningAgent(storage, "claude")).toBe("claude");
      expect(await resolvePlanningAgent(storage)).toBe("codex");
      await enable(["claude"]);
      expect(await resolvePlanningAgent(storage, "codex")).toBe("claude");
    });
  });

  test("refuses when no agent is eligible", async () => {
    // A saved empty list falls back to the defaults, so read one directly.
    const storage = {
      loadConfig: async () => ({ global: { enabledAgentPlatforms: [] } }),
    } as unknown as StorageService;
    expect(await planningAgentQualifications(storage)).toEqual([]);
    await expect(resolvePlanningAgent(storage)).rejects.toThrow(
      "No agent is eligible for read-only planning",
    );
  });
});
