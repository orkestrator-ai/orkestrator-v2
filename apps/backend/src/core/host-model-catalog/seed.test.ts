import { beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import type { CommandContext } from "../commands/context.js";
import { hostAgentVersion } from "../host-agent-version.js";
import { HOST_CATALOG_SEED_FAILURE_COOLDOWN_MS, HostCatalogSeeds } from "./seeds.js";
import {
  resetHostModelCatalogSeedCooldown,
  seedEnabledHostModelCatalogs,
  seedHostModelCatalogIfMissing,
} from "./seed.js";

function fakeContext(
  initial: { claude?: unknown[]; codex?: unknown[] } = {},
  enabledAgentPlatforms: string[] = ["claude", "codex"],
) {
  const cache: Record<string, { updatedAt: string; models: unknown[] }> = {};
  for (const [agent, models] of Object.entries(initial)) {
    cache[agent] = { updatedAt: "2026-01-01T00:00:00.000Z", models: models ?? [] };
  }
  const cacheAgentModelCatalog = mock(async (agent: string, models: unknown[]) => {
    cache[agent] = { updatedAt: "2026-01-01T00:00:00.000Z", models };
    return cache;
  });
  // A fresh backend's seed state per context, as each backend has its own.
  const context = {
    runtime: { localServers: { catalogSeeds: new HostCatalogSeeds() } },
    storage: {
      getAgentModelCatalogCache: async () => cache,
      cacheAgentModelCatalog,
      loadConfig: async () => ({ global: { enabledAgentPlatforms } }),
      getOpenCodeModelCatalog: async (scope: string) => cache[scope] ?? null,
      cacheHostOpenCodeModels: async (
        models: unknown[],
        { hostScope, projectId }: { hostScope: string; projectId?: string },
      ) => {
        cache[projectId ?? hostScope] = { updatedAt: "t", models };
        return true;
      },
      listOpenCodeModelCatalogScopes: async () => [],
      confirmHostModelCatalog: async () => undefined,
      announceModelCatalogChanged: () => undefined,
    },
  } as unknown as CommandContext;
  return { context, cacheAgentModelCatalog };
}

const claudeModel = { id: "sonnet", name: "Sonnet", resolvedModel: "sonnet" };

describe("seedHostModelCatalogIfMissing", () => {
  beforeEach(() => {
    mock.restore();
  });

  test("downloads and caches a missing Claude catalogue", async () => {
    const { context, cacheAgentModelCatalog } = fakeContext();
    const refresh = mock(async () => ({ agent: "claude" as const, models: [claudeModel] }));
    expect(await seedHostModelCatalogIfMissing(context, "claude", refresh as never)).toBe(true);
    expect(cacheAgentModelCatalog).toHaveBeenCalledWith("claude", [claudeModel], {
      hostVersion: hostAgentVersion("claude"),
    });
  });

  test("leaves an existing catalogue alone", async () => {
    const { context } = fakeContext({ claude: [claudeModel] });
    const refresh = mock(async () => ({ agent: "claude" as const, models: [] }));
    expect(await seedHostModelCatalogIfMissing(context, "claude", refresh as never)).toBe(true);
    expect(refresh).not.toHaveBeenCalled();
  });

  test("reports failure without throwing and cools down until a sign-in", async () => {
    const { context } = fakeContext();
    const refresh = mock(async () => {
      throw new Error("not signed in");
    });
    let now = 1_000;
    const clock = () => now;
    expect(
      await seedHostModelCatalogIfMissing(context, "codex", refresh as never, { now: clock }),
    ).toBe(false);
    now += 1_000;
    expect(
      await seedHostModelCatalogIfMissing(context, "codex", refresh as never, { now: clock }),
    ).toBe(false);
    expect(refresh).toHaveBeenCalledTimes(1);
    resetHostModelCatalogSeedCooldown(context, "codex");
    await seedHostModelCatalogIfMissing(context, "codex", refresh as never, { now: clock });
    expect(refresh).toHaveBeenCalledTimes(2);
    now += HOST_CATALOG_SEED_FAILURE_COOLDOWN_MS;
    await seedHostModelCatalogIfMissing(context, "codex", refresh as never, { now: clock });
    expect(refresh).toHaveBeenCalledTimes(3);
  });

  test("cools down well beyond a realm reopen, so a failing seed is not retried every boot", async () => {
    expect(HOST_CATALOG_SEED_FAILURE_COOLDOWN_MS).toBeGreaterThanOrEqual(10 * 60_000);
    const { context } = fakeContext();
    const refresh = mock(async () => {
      throw new Error("not signed in");
    });
    let now = 1_000;
    const clock = () => now;
    for (const agent of ["claude", "codex"] as const) {
      await seedHostModelCatalogIfMissing(context, agent, refresh as never, { now: clock });
    }
    expect(refresh).toHaveBeenCalledTimes(2); // claude and codex, once each
    // Boots a minute apart, as reopening an evicted realm did before realms retired.
    for (let boot = 0; boot < 5; boot += 1) {
      now += 60_000;
      for (const agent of ["claude", "codex"] as const) {
        await seedHostModelCatalogIfMissing(context, agent, refresh as never, { now: clock });
      }
    }
    expect(refresh).toHaveBeenCalledTimes(2);
    // Past the cooldown the next boot tries again.
    now += HOST_CATALOG_SEED_FAILURE_COOLDOWN_MS;
    await seedHostModelCatalogIfMissing(context, "codex", refresh as never, { now: clock });
    expect(refresh).toHaveBeenCalledTimes(3);
  });

  test("counts an empty catalogue as a failure: nothing cached, and it cools down", async () => {
    const { context, cacheAgentModelCatalog } = fakeContext({}, ["grok"]);
    const refresh = mock(async () => ({ agent: "grok" as const, models: [] }));
    let now = 5_000;
    const clock = () => now;
    expect(
      await seedHostModelCatalogIfMissing(context, "grok", refresh as never, { now: clock }),
    ).toBe(false);
    expect(cacheAgentModelCatalog).not.toHaveBeenCalled();
    now += 60_000;
    expect(
      await seedHostModelCatalogIfMissing(context, "grok", refresh as never, { now: clock }),
    ).toBe(false);
    expect(refresh).toHaveBeenCalledTimes(1);
    // A sign-in clears the cooldown.
    resetHostModelCatalogSeedCooldown(context, "grok");
    await seedHostModelCatalogIfMissing(context, "grok", refresh as never, { now: clock });
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  test("a failing platform does not stop the next platform from seeding", async () => {
    const { context, cacheAgentModelCatalog } = fakeContext({}, ["grok", "claude"]);
    const refresh = mock(async (_context: unknown, agent: string) => {
      if (agent === "grok") return { agent: "grok" as const, models: [] };
      return { agent: "claude" as const, models: [claudeModel] };
    });
    await seedEnabledHostModelCatalogs(context, refresh as never);
    expect(cacheAgentModelCatalog).toHaveBeenCalledTimes(1);
    expect(cacheAgentModelCatalog).toHaveBeenCalledWith("claude", [claudeModel], {
      hostVersion: hostAgentVersion("claude"),
    });
  });

  test("reports a durable-cache read failure without rejecting", async () => {
    const { context } = fakeContext();
    context.storage.getAgentModelCatalogCache = mock(async () => {
      throw new Error("cache read failed");
    });
    const refresh = mock(async () => ({ agent: "claude" as const, models: [claudeModel] }));
    const warn = spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await expect(
        seedHostModelCatalogIfMissing(context, "claude", refresh as never),
      ).resolves.toBe(false);
      expect(refresh).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  test("queues a fresh seed when sign-in resets an older in-flight attempt", async () => {
    const { context, cacheAgentModelCatalog } = fakeContext();
    let rejectOld!: (error: Error) => void;
    let oldStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      oldStarted = resolve;
    });
    let attempts = 0;
    const refresh = mock(async () => {
      attempts += 1;
      if (attempts === 1) {
        oldStarted();
        return await new Promise<never>((_resolve, reject) => {
          rejectOld = reject;
        });
      }
      return { agent: "claude" as const, models: [claudeModel] };
    });

    const staleSeed = seedHostModelCatalogIfMissing(context, "claude", refresh as never);
    await started;
    resetHostModelCatalogSeedCooldown(context, "claude");
    const authenticatedSeed = seedHostModelCatalogIfMissing(context, "claude", refresh as never);
    rejectOld(new Error("old credentials"));

    await expect(staleSeed).resolves.toBe(false);
    await expect(authenticatedSeed).resolves.toBe(true);
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(cacheAgentModelCatalog).toHaveBeenCalledWith("claude", [claudeModel], {
      hostVersion: hostAgentVersion("claude"),
    });
  });

  test("seeds every enabled platform that has no catalogue and skips the rest", async () => {
    const { context, cacheAgentModelCatalog } = fakeContext({ codex: [{ id: "gpt" }] }, [
      "claude",
      "codex",
      "pi",
    ]);
    const refresh = mock(async (_context: unknown, agent: string) =>
      agent === "claude"
        ? { agent: "claude" as const, models: [claudeModel] }
        : { agent: "pi" as const, models: [{ id: "pi/x" }] },
    );
    await seedEnabledHostModelCatalogs(context, refresh as never);
    expect(refresh.mock.calls.map((call) => call[1])).toEqual(["claude", "pi"]);
    expect(cacheAgentModelCatalog).toHaveBeenCalledTimes(2);
  });

  test("seeds OpenCode into a host scope without a project", async () => {
    const { context } = fakeContext({}, ["opencode"]);
    const refresh = mock(async () => ({
      agent: "opencode" as const,
      models: [{ id: "anthropic/sonnet", label: "Sonnet", platform: "opencode" }],
    }));
    await seedEnabledHostModelCatalogs(context, refresh as never);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(await context.storage.getOpenCodeModelCatalog("host:opencode")).toMatchObject({
      models: [{ id: "anthropic/sonnet" }],
    });
  });
});
