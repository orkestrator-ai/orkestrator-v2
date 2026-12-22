import { describe, expect, test } from "bun:test";
import { HttpBridgeProvider } from "./http-bridge/index.js";
import { claudeConnection, codexConnection } from "./agent-provider-test-support.js";
import { readClaudeDefaultModel } from "./claude-default-model.js";
import type { BridgeConnection } from "./agent-provider-contract.js";
import type { AgentModelCatalogCache } from "./models.js";

const catalogue = (resolvedModel?: string) =>
  ({
    schemaVersion: 1,
    claude: {
      updatedAt: "2026-12-21T00:00:00.000Z",
      models: [{ id: "default", name: "Default (recommended)", resolvedModel }],
    },
  }) as AgentModelCatalogCache;

describe("readClaudeDefaultModel", () => {
  test("answers the model the saved catalogue lists for Default", async () => {
    const storage = { getAgentModelCatalogCache: async () => catalogue("claude-opus-5-6") };
    expect(await readClaudeDefaultModel(storage)).toBe("claude-opus-5-6");
  });

  test("answers nothing when no catalogue says or it cannot be read", async () => {
    for (const read of [
      async () => ({ schemaVersion: 1 }) as AgentModelCatalogCache,
      async () => catalogue(),
      async () => Promise.reject(new Error("locked")),
    ]) {
      expect(await readClaudeDefaultModel({ getAgentModelCatalogCache: read })).toBeUndefined();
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
