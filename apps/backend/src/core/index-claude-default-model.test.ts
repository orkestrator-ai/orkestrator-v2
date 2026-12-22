import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ClaudeDefaultModelResolver } from "./claude-default-model.js";
import type { GraphAgentProviders } from "./graph/agent-providers.js";
import { OrkestratorBackend } from "./index.js";
import type { StorageService } from "./storage/service.js";

type Owner = { claudeDefaultModel?: ClaudeDefaultModelResolver };

const list = (resolvedModel: string) => [{ id: "default", name: "Default", resolvedModel }];

/**
 * Every owner of Claude sessions must be given the resolver: one that is not
 * silently starts Default on whatever Claude Code picks.
 */
test("every provider owner names the environment's Default model", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "ork-claude-default-"));
  const backend = new OrkestratorBackend({
    dataDir,
    toolchainBinDir: "",
    appRoot: "",
    resourceRoot: "",
    emit: () => undefined,
  });
  const bodies: Array<{ model?: string }> = [];
  const bridge = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (request) => {
      if (request.method === "POST") bodies.push((await request.json()) as { model?: string });
      return Response.json({ status: "processing" }, { status: 202 });
    },
  });
  try {
    const { storage } = (backend as unknown as { context: { storage: StorageService } }).context;
    await storage.init();
    const environment = (id: string, environmentType: "local" | "containerized") => ({
      id,
      name: id,
      projectId: "project",
      branch: "main",
      status: "running" as const,
      createdAt: new Date(0).toISOString(),
      environmentType,
      containerId: environmentType === "local" ? null : "container-1",
      prUrl: null,
      prState: null,
      hasMergeConflicts: null,
      networkAccessMode: "restricted" as const,
      order: 0,
    });
    const local = await storage.addEnvironment(environment("local-env", "local"));
    await storage.addEnvironment(environment("container-env", "containerized"));
    const container = await storage.updateEnvironment("container-env", {
      claudeModelCatalog: {
        environmentId: "container-env",
        models: list("claude-opus-5-5"),
        source: "sdk",
        fetchedAt: new Date(0).toISOString(),
        stale: false,
      },
    });
    await storage.cacheAgentModelCatalog("claude", list("claude-opus-5-6"));

    // The private wiring is the subject: these fields are what each owner builds providers from.
    const owners = backend as unknown as {
      nativeAgents: { options: Owner };
      featurePlanning: { options: Owner };
      buildPipelines: { context: { options: { providerDependencies: Owner } } };
      multiReviews: { options: { providerDependencies: Owner } };
      graphAgents: { providers: GraphAgentProviders };
      graphDescribeProviders: GraphAgentProviders;
      goalVerifierProviders: GraphAgentProviders;
      suborkProviders: GraphAgentProviders;
    };
    for (const [name, owner] of Object.entries({
      native: owners.nativeAgents.options,
      planning: owners.featurePlanning.options,
      build: owners.buildPipelines.context.options.providerDependencies,
      review: owners.multiReviews.options.providerDependencies,
    })) {
      expect([name, await owner.claudeDefaultModel?.("container-env")]).toEqual([
        name,
        "claude-opus-5-5",
      ]);
      expect([name, await owner.claudeDefaultModel?.("local-env")]).toEqual([
        name,
        "claude-opus-5-6",
      ]);
    }

    // These share one provider class, so drive them as far as the prompt body.
    for (const [name, providers] of Object.entries({
      graph: owners.graphAgents.providers,
      describe: owners.graphDescribeProviders,
      goalVerifier: owners.goalVerifierProviders,
      subork: owners.suborkProviders,
    })) {
      (
        providers as unknown as { options: { connection: () => Promise<unknown> } }
      ).options.connection = async () => ({
        agent: "claude",
        baseUrl: `http://127.0.0.1:${bridge.port}`,
        authToken: "fixture",
      });
      for (const [target, expected] of [
        [container, "claude-opus-5-5"],
        [local, "claude-opus-5-6"],
      ] as const) {
        const provider = await providers.get(target, "claude", "test");
        // An unpinned branch names no model.
        await provider.send("s1", "hi", { requestId: crypto.randomUUID() });
        expect([name, bodies.at(-1)?.model]).toEqual([name, expected]);
        providers.release(target.id, "claude", "test");
      }
    }
  } finally {
    await bridge.stop(true);
    await backend.shutdown();
    await rm(dataDir, { recursive: true, force: true });
  }
});
