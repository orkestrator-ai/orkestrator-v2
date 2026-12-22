import { describe, expect, mock, setSystemTime, afterEach, test } from "bun:test";
import type { ResourceChange } from "@orkestrator/protocol/resource-events";
import { agentAccountLoginKey } from "../agent-accounts/store.js";
import type { CommandContext } from "../commands/context.js";
import { hostAgentVersion } from "../host-agent-version.js";
import type { StorageService } from "../storage/service.js";
import { readStoredValue, seedStore, withTemporaryStorage } from "../storage/test-support.js";
import {
  checkHostModelCatalogs,
  checkHostModelCatalogsInBackground,
  refreshHostModelCatalogAfterSignIn,
} from "./policy.js";
import { persistHostCatalog, seedHostModelCatalogIfMissing } from "./seed.js";
import { HOST_CATALOG_SEED_FAILURE_COOLDOWN_MS, HostCatalogSeeds } from "./seeds.js";

const HOUR = 60 * 60_000;
const START = Date.parse("2026-12-22T12:00:00.000Z");

const MODELS = {
  claude: { id: "opus", name: "Opus" },
  codex: { id: "gpt", name: "GPT" },
  cursor: { platform: "cursor", id: "auto", label: "Auto" },
  grok: { platform: "grok", id: "grok", label: "Grok" },
  opencode: { platform: "opencode", id: "zen/big", label: "Big" },
} as const;
type Agent = keyof typeof MODELS;

type Harness = {
  context: CommandContext;
  storage: StorageService;
  dataDir: string;
  /** The agents downloaded so far, in order. */
  downloads: string[];
  changes: string[];
  refresh: never;
  /** What the next downloads answer; an error fails them. */
  answer: Partial<Record<Agent, unknown[] | Error>>;
  check(): Promise<void>;
};

async function harness(enabled: Agent[], run: (h: Harness) => Promise<void>): Promise<void> {
  setSystemTime(START);
  await withTemporaryStorage(async (storage, dataDir) => {
    const config = await storage.loadConfig();
    const context = {
      runtime: {
        localServers: { catalogSeeds: new HostCatalogSeeds() },
        accounts: { withMutation: (mutate: () => Promise<unknown>) => mutate() },
      },
      storage: new Proxy(storage, {
        get(target, key) {
          if (key === "loadConfig")
            return async () => ({
              ...config,
              global: { ...config.global, enabledAgentPlatforms: enabled },
            });
          const value = Reflect.get(target, key, target) as unknown;
          return typeof value === "function" ? value.bind(target) : value;
        },
      }),
    } as unknown as CommandContext;
    const downloads: string[] = [];
    const changes: string[] = [];
    storage.addResourceChangeListener((change: ResourceChange) => {
      if (change.resource === "model-catalog") changes.push(change.id);
    });
    const answer: Harness["answer"] = {};
    const refresh = mock(async (_context: unknown, agent: Agent) => {
      downloads.push(agent);
      const models = answer[agent] ?? [MODELS[agent]];
      if (models instanceof Error) throw models;
      return { agent, models, accountLoginKey: agentAccountLoginKey() };
    }) as never;
    await run({
      context,
      storage,
      dataDir,
      downloads,
      changes,
      refresh,
      answer,
      check: () => checkHostModelCatalogs(context, refresh),
    });
  });
}

/** Save every agent's list now, as this host's current version would. */
async function saveNow({ context }: Harness, agents: Agent[]): Promise<void> {
  for (const agent of agents) {
    await persistHostCatalog(context, {
      agent,
      models: [MODELS[agent]],
      accountLoginKey: agentAccountLoginKey(),
    } as never);
  }
}

const ALL: Agent[] = ["claude", "codex", "opencode", "cursor", "grok"];
const at = (elapsed: number) => setSystemTime(START + elapsed);

afterEach(() => {
  setSystemTime();
});

describe("when a saved model list is downloaded again", () => {
  test("a start refreshes every enabled agent's list once it is over an hour old", async () => {
    await harness(ALL, async (h) => {
      await saveNow(h, ALL);
      at(HOUR - 1_000);
      await h.check();
      expect(h.downloads).toEqual([]);

      at(HOUR + 1_000);
      h.context.runtime.localServers.catalogSeeds.requestRestartCheck();
      await h.check();
      expect(h.downloads.toSorted()).toEqual(ALL.toSorted());
    });
  });

  test("the first check of a backend's life counts as a start", async () => {
    await harness(["claude"], async (h) => {
      await saveNow(h, ["claude"]);
      at(2 * HOUR);
      await h.check();
      expect(h.downloads).toEqual(["claude"]);
    });
  });

  test("while the app stays open a list is refreshed after six hours", async () => {
    await harness(ALL, async (h) => {
      await saveNow(h, ALL);
      await h.check(); // the start
      at(6 * HOUR - 1_000);
      await h.check();
      expect(h.downloads).toEqual([]);

      at(6 * HOUR + 1_000);
      await h.check();
      expect(h.downloads.toSorted()).toEqual(ALL.toSorted());

      // An unchanged list was confirmed, OpenCode's included, so it is fresh again.
      await h.check();
      expect(h.downloads).toHaveLength(ALL.length);
    });
  });

  test("a list another agent version confirmed is refreshed however new it is", async () => {
    await harness(["claude", "opencode"], async (h) => {
      await saveNow(h, ["claude", "opencode"]);
      const stored = readStoredValue(h.dataDir, "agent-model-catalog.json") as {
        hostChecks: Record<string, { version: string }>;
      };
      expect(stored.hostChecks.claude!.version).toBe(hostAgentVersion("claude"));
      stored.hostChecks.claude!.version = "2.0.0";
      stored.hostChecks.opencode!.version = "2.0.0";
      seedStore(h.dataDir, "agent-model-catalog.json", stored);

      await h.check();
      expect(h.downloads.toSorted()).toEqual(["claude", "opencode"]);
      await h.check();
      expect(h.downloads).toHaveLength(2);
    });
  });

  test("a list saved before versions were recorded is refreshed once", async () => {
    await harness(["claude"], async (h) => {
      seedStore(h.dataDir, "agent-model-catalog.json", {
        schemaVersion: 1,
        claude: { updatedAt: new Date(START).toISOString(), models: [MODELS.claude] },
      });
      await h.check();
      await h.check();
      expect(h.downloads).toEqual(["claude"]);
    });
  });

  test("a sign-in refreshes that agent alone, whatever its age", async () => {
    await harness(["claude", "codex"], async (h) => {
      await saveNow(h, ["claude", "codex"]);
      await h.check();
      refreshHostModelCatalogAfterSignIn(h.context, "codex", h.refresh);
      await h.check();
      expect(h.downloads).toEqual(["codex"]);
    });
  });

  test("a sign-in during a download starts another with the new login", async () => {
    await harness(["claude"], async (h) => {
      const old = Promise.withResolvers<void>();
      const started = Promise.withResolvers<void>();
      let calls = 0;
      const refresh = (async () => {
        calls += 1;
        if (calls === 1) {
          started.resolve();
          await old.promise;
        }
        return { agent: "claude", models: [{ id: `login-${calls}`, name: "Model" }] };
      }) as never;
      await saveNow(h, ["claude"]);
      at(2 * HOUR);
      const first = checkHostModelCatalogs(h.context, refresh);
      await started.promise;
      refreshHostModelCatalogAfterSignIn(h.context, "claude", refresh);
      old.resolve();
      await first;
      await checkHostModelCatalogs(h.context, refresh);
      expect(calls).toBe(2);
      expect((await h.storage.getAgentModelCatalogCache()).claude?.models[0]?.id).toBe("login-2");
    });
  });

  test("a platform that is off, or has no list yet, is left alone", async () => {
    await harness(["claude", "grok"], async (h) => {
      await saveNow(h, ["claude", "codex"]);
      at(24 * HOUR);
      await h.check();
      expect(h.downloads).toEqual(["claude"]);
    });
  });
});

describe("how a refresh runs", () => {
  test("a failure keeps the saved list and waits out the cooldown", async () => {
    await harness(["claude"], async (h) => {
      await saveNow(h, ["claude"]);
      h.answer.claude = new Error("offline");
      at(7 * HOUR);
      await h.check();
      await h.check();
      expect(h.downloads).toHaveLength(1);
      expect((await h.storage.getAgentModelCatalogCache()).claude?.models).toEqual([MODELS.claude]);

      at(7 * HOUR + HOST_CATALOG_SEED_FAILURE_COOLDOWN_MS);
      await h.check();
      expect(h.downloads).toHaveLength(2);
    });
  });

  test("a refresh at a start that fails is tried again after the cooldown", async () => {
    await harness(["claude", "opencode"], async (h) => {
      await saveNow(h, ["claude", "opencode"]);
      h.answer.claude = new Error("offline");
      h.answer.opencode = new Error("offline");
      at(2 * HOUR);
      await h.check();
      expect(h.downloads.toSorted()).toEqual(["claude", "opencode"]);

      // Still under the six-hour limit an open app holds lists to.
      at(2 * HOUR + HOST_CATALOG_SEED_FAILURE_COOLDOWN_MS);
      delete h.answer.claude;
      delete h.answer.opencode;
      await h.check();
      expect(h.downloads).toHaveLength(4);
      await h.check();
      expect(h.downloads).toHaveLength(4);
    });
  });

  test("a refresh after a sign-in that fails is tried again after the cooldown", async () => {
    await harness(["claude"], async (h) => {
      await saveNow(h, ["claude"]);
      h.answer.claude = new Error("offline");
      refreshHostModelCatalogAfterSignIn(h.context, "claude", h.refresh);
      await h.check();
      expect(h.downloads).toHaveLength(1);
      delete h.answer.claude;
      at(HOST_CATALOG_SEED_FAILURE_COOLDOWN_MS);
      await h.check();
      expect(h.downloads).toHaveLength(2);
    });
  });

  test("downloads run one at a time, and reads made meanwhile share one more check", async () => {
    await harness(["claude", "codex", "grok"], async (h) => {
      await saveNow(h, ["claude", "codex", "grok"]);
      at(7 * HOUR);
      let running = 0;
      let most = 0;
      const refresh = mock(async (_context: unknown, agent: Agent) => {
        most = Math.max(most, ++running);
        await Bun.sleep(1);
        running -= 1;
        return { agent, models: [MODELS[agent]], accountLoginKey: agentAccountLoginKey() };
      });
      const checks = Array.from({ length: 20 }, () =>
        checkHostModelCatalogs(h.context, refresh as never),
      );
      expect(new Set(checks).size).toBeLessThanOrEqual(2);
      await Promise.all(checks);
      expect(most).toBe(1);
      expect(refresh).toHaveBeenCalledTimes(3);
    });
  });

  test("the background form never throws, even without a runtime", () => {
    expect(() =>
      checkHostModelCatalogsInBackground({} as never, (() => {}) as never),
    ).not.toThrow();
    expect(() =>
      refreshHostModelCatalogAfterSignIn({} as never, "claude", (() => {}) as never),
    ).not.toThrow();
  });

  test("clients hear only of a list that changed", async () => {
    await harness(["claude", "opencode"], async (h) => {
      await saveNow(h, ["claude", "opencode"]);
      h.changes.length = 0;
      at(7 * HOUR);
      await h.check();
      expect(h.changes).toEqual([]);

      h.answer.claude = [MODELS.claude, { id: "new", name: "New" }];
      h.answer.opencode = [MODELS.opencode, { platform: "opencode", id: "zen/new", label: "New" }];
      at(14 * HOUR);
      await h.check();
      expect(h.changes.toSorted()).toEqual(["claude", "opencode"]);
    });
  });

  test("one OpenCode download updates every project's saved list", async () => {
    await harness(["opencode"], async (h) => {
      await saveNow(h, ["opencode"]);
      const own = { id: "repo/own", name: "Own", provider: "repo" };
      await h.storage.cacheOpenCodeModelCatalog("p1", [own]);
      at(7 * HOUR);
      await h.check();
      expect(h.downloads).toEqual(["opencode"]);
      const ids = (await h.storage.getOpenCodeModelCatalog("p1"))?.models.map((model) => model.id);
      expect(ids).toEqual(["repo/own", "zen/big"]);
    });
  });

  test("a model the provider dropped goes everywhere, and repository-only models stay", async () => {
    await harness(["opencode"], async (h) => {
      const dropped = { platform: "opencode", id: "zen/dropped", label: "Dropped" };
      const live = (id: string) => ({ id, name: id, provider: id.split("/")[0]! });
      // One project was seeded by a host download, the other by its own server.
      h.answer.opencode = [dropped, MODELS.opencode];
      await seedHostModelCatalogIfMissing(h.context, "opencode", h.refresh, { projectId: "p1" });
      await persistHostCatalog(h.context, {
        agent: "opencode",
        models: h.answer.opencode,
      } as never);
      for (const project of ["p1", "p2"]) {
        await h.storage.cacheOpenCodeModelCatalog(
          project,
          ["repo/own", "zen/big", "zen/dropped"].map(live),
        );
      }
      h.changes.length = 0;
      h.answer.opencode = [MODELS.opencode];
      at(7 * HOUR);
      await h.check();
      const ids = async (scope: string) =>
        (await h.storage.getOpenCodeModelCatalog(scope))?.models.map((model) => model.id);
      expect(await ids("host:opencode")).toEqual(["zen/big"]);
      expect(await ids("p1")).toEqual(["repo/own", "zen/big"]);
      expect(await ids("p2")).toEqual(["repo/own", "zen/big"]);
      // A removal alone is a change.
      expect(h.changes).toEqual(["opencode"]);
    });
  });

  test("a list a running server saves during a host save survives it", async () => {
    await harness(["opencode"], async (h) => {
      const own = (id: string) => ({ id, name: id, provider: "repo" });
      await h.storage.cacheOpenCodeModelCatalog("p1", [own("repo/old")]);
      const saveHost = () =>
        persistHostCatalog(h.context, { agent: "opencode", models: [MODELS.opencode] } as never);
      const saveLive = () => h.storage.cacheOpenCodeModelCatalog("p1", [own("repo/new")]);
      await Promise.all([saveHost(), saveLive()]);
      await saveHost();
      const ids = (await h.storage.getOpenCodeModelCatalog("p1"))?.models.map((model) => model.id);
      expect(ids).toEqual(["repo/new", "zen/big"]);
      await Promise.all([saveLive(), saveHost()]);
      expect(
        (await h.storage.getOpenCodeModelCatalog("p1"))?.models.map((model) => model.id),
      ).toEqual(["repo/new", "zen/big"]);
    });
  });

  test("a first-use download for one project does not vouch for the others", async () => {
    await harness(["opencode"], async (h) => {
      await seedHostModelCatalogIfMissing(h.context, "opencode", h.refresh, { projectId: "p1" });
      expect(await h.storage.getHostModelCatalogChecks()).toEqual({});
    });
  });
});
