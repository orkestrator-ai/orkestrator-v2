import { describe, expect, test } from "bun:test";
import { HttpBridgeProvider } from "./http-bridge/index.js";
import { claudeConnection, codexConnection } from "./agent-provider-test-support.js";
import { readClaudeDefaultModel } from "./claude-default-model.js";
import type { BridgeConnection } from "./agent-provider-contract.js";
import type { AgentModelCatalogCache, Environment } from "./models.js";
import { createNativeAgentProvider } from "./native-agent/provider.js";

const catalogue = (resolvedModel?: string) =>
  ({
    schemaVersion: 1,
    claude: {
      updatedAt: "2026-12-21T00:00:00.000Z",
      models: [{ id: "default", name: "Default (recommended)", resolvedModel }],
    },
  }) as AgentModelCatalogCache;

/** An environment's own Claude list, reported before the host's was last confirmed. */
const ownList = (environmentType: Environment["environmentType"], resolvedModel?: string) => ({
  environmentType,
  claudeModelCatalog: {
    environmentId: "env",
    models: [{ id: "default", name: "Default (recommended)", resolvedModel }],
    source: "sdk" as const,
    fetchedAt: "2026-12-20T00:00:00.000Z",
    stale: false,
  },
});

const storage = (hostModel: string, environments: Record<string, Partial<Environment>> = {}) => ({
  getAgentModelCatalogCache: async () => catalogue(hostModel),
  getEnvironment: async (id: string) => (environments[id] ?? null) as Environment | null,
});

describe("readClaudeDefaultModel", () => {
  test("answers the model the saved catalogue lists for Default", async () => {
    expect(await readClaudeDefaultModel(storage("claude-opus-5-6"), undefined)).toBe(
      "claude-opus-5-6",
    );
  });

  test("a container's own list decides for it, and the host's for everything else", async () => {
    const stored = storage("claude-opus-5-6", {
      container: ownList("containerized", "claude-opus-5-5"),
      silent: ownList("containerized", undefined),
      fresh: { environmentType: "containerized" },
      local: ownList("local", "claude-opus-5-5"),
    });
    expect(await readClaudeDefaultModel(stored, "container")).toBe("claude-opus-5-5");
    // Its older agent does not say, so the host's newer id is not forced on it.
    expect(await readClaudeDefaultModel(stored, "silent")).toBeUndefined();
    for (const id of ["fresh", "local", "coordinator-without-a-row"]) {
      expect(await readClaudeDefaultModel(stored, id)).toBe("claude-opus-5-6");
    }
  });

  test("answers nothing when no catalogue says or it cannot be read", async () => {
    for (const read of [
      async () => ({ schemaVersion: 1 }) as AgentModelCatalogCache,
      async () => catalogue(),
      async () => Promise.reject(new Error("locked")),
    ]) {
      expect(
        await readClaudeDefaultModel(
          { getAgentModelCatalogCache: read, getEnvironment: async () => null },
          "env",
        ),
      ).toBeUndefined();
    }
  });
});

describe("the model a bridge is sent", () => {
  function bridge(connection: BridgeConnection, resolved: () => string | undefined) {
    const bodies: Record<string, unknown>[] = [];
    const provider = new HttpBridgeProvider(
      connection,
      (async (_url: string, init?: RequestInit) => {
        if (init?.body) bodies.push(JSON.parse(String(init.body)));
        return Response.json({ status: "processing" }, { status: 202 });
      }) as unknown as typeof fetch,
      undefined,
      undefined,
      undefined,
      undefined,
      async () => resolved(),
    );
    return { provider, model: () => bodies.at(-1)?.model };
  }

  test("a first turn on Default, or with no model, names the catalogue's model", async () => {
    const { provider, model } = bridge(claudeConnection, () => "claude-opus-5-6");
    await provider.send("s1", "hi", { requestId: "r1", model: "default" });
    expect(model()).toBe("claude-opus-5-6");
    await provider.send("s1", "hi", { requestId: "r2" });
    expect(model()).toBe("claude-opus-5-6");
  });

  test("a pipeline step's connection default is resolved too, and a refreshed catalogue applies", async () => {
    let resolved = "claude-opus-5-5";
    const { provider, model } = bridge({ ...claudeConnection, model: "default" }, () => resolved);
    await provider.send("s1", "hi", { requestId: "r1" });
    expect(model()).toBe("claude-opus-5-5");
    resolved = "claude-opus-5-6";
    await provider.send("s1", "hi", { requestId: "r2" });
    expect(model()).toBe("claude-opus-5-6");
  });

  test("a provider resolves Default for the environment its bridge runs in", async () => {
    const stored = storage("claude-opus-5-6", {
      container: ownList("containerized", "claude-opus-5-5"),
      local: ownList("local", "claude-opus-5-5"),
    });
    const sent = async (owner: Parameters<typeof createNativeAgentProvider>[1]) => {
      let body: { model?: string } = {};
      const provider = createNativeAgentProvider(claudeConnection, {
        ...owner,
        claudeDefaultModel: (environmentId) => readClaudeDefaultModel(stored, environmentId),
        fetch: (async (_url: string, init?: RequestInit) => {
          body = JSON.parse(String(init?.body));
          return Response.json({ status: "processing" }, { status: 202 });
        }) as unknown as typeof fetch,
      });
      await provider.send("s1", "hi", { requestId: "r1", model: "default" });
      return body.model;
    };
    // Workflows name the bridge's environment; interactive sessions pass theirs.
    expect(await sent({ bridgeEnvironmentId: "container" })).toBe("claude-opus-5-5");
    expect(await sent({ environment: { environmentId: "container" } as never })).toBe(
      "claude-opus-5-5",
    );
    expect(await sent({ bridgeEnvironmentId: "local" })).toBe("claude-opus-5-6");
  });

  test("picking Default in a live session names it as well", async () => {
    const { provider, model } = bridge(claudeConnection, () => "claude-opus-5-6");
    await provider.updateInteractiveControls("s1", { modelId: "default" });
    expect(model()).toBe("claude-opus-5-6");
  });

  test("an explicit model, a named agent's own model and other agents are left alone", async () => {
    const claude = bridge(claudeConnection, () => "claude-opus-5-6");
    await claude.provider.send("s1", "hi", { requestId: "r1", model: "fable" });
    expect(claude.model()).toBe("fable");
    await claude.provider.send("s1", "hi", { requestId: "r2", subAgent: "reviewer" });
    expect(claude.model()).toBeUndefined();
    const cursor = bridge({ ...codexConnection, agent: "cursor" }, () => "claude-opus-5-6");
    await cursor.provider.send("s1", "hi", { requestId: "r3", model: "default" });
    expect(cursor.model()).toBe("default");
  });

  test("an unknown default sends the selection unchanged", async () => {
    const { provider, model } = bridge(claudeConnection, () => undefined);
    await provider.send("s1", "hi", { requestId: "r1", model: "default" });
    expect(model()).toBe("default");
  });
});
