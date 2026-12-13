/**
 * Startup launches that hold no provider session yet (a Codex terminal and a
 * prompt-less native preselection) check a requested Persistent themselves,
 * against the login that will run it (`launch-activity-reconciler.ts`).
 */
import { describe, expect, test } from "bun:test";
import type { AgentModel } from "@orkestrator/protocol/native-agent";
import { createProviderStub, withService } from "./service-projection-test-support.js";

const persistentRow = (id: string, supported: boolean): AgentModel => ({
  platform: "codex",
  id,
  label: id,
  reasoning: supported ? [{ id: "persistent", label: "Persistent" }] : [],
});

function startupTab(layout: { root?: unknown } | null) {
  const tabs = (layout?.root as { tabs?: Array<Record<string, unknown>> } | undefined)?.tabs;
  const tab = tabs?.find((candidate) => candidate.id === "startup-agent");
  if (!tab) throw new Error("expected a startup-agent tab");
  return tab as { initialAgentModel?: string; initialReasoningEffort?: string };
}

/** A command runner that records terminal launches and counts catalogue reads. */
function recordingInvoke(catalog: () => AgentModel[]) {
  const launches: string[] = [];
  let reads = 0;
  return {
    launches,
    reads: () => reads,
    invoke: async <T>(command: string, args?: Record<string, unknown>): Promise<T> => {
      if (command === "get_native_agent_model_catalog") {
        reads += 1;
        return catalog() as T;
      }
      if (command === "launch_terminal_job") launches.push(String(args?.data));
      return { status: "started" } as T;
    },
  };
}

describe("a startup launch with no provider session", () => {
  test.each([
    ["terminal", "unset"],
    ["terminal", "default"],
    ["native", "unset"],
    ["native", "default"],
  ] as const)(
    "drops Persistent without reading a catalogue for a %s launch whose model is %s",
    async (mode, model) => {
      const { provider } = createProviderStub("codex");
      const runner = recordingInvoke(() => [persistentRow("astra", true)]);
      await withService(
        {
          prefix: "codex-unset-model-effort-",
          environment: {
            pendingAgentLaunch: true,
            ...(model === "default" ? { initialAgentModel: "default" } : {}),
          },
          provider: async () => provider,
          invoke: runner.invoke,
        },
        async ({ storage, service }) => {
          const config = await storage.loadConfig();
          await storage.updateGlobalConfig({
            ...config.global,
            agentSettings: {
              defaultAgent: "codex",
              platforms: { codex: { mode, reasoningEffort: "persistent" } },
            },
          });
          await service.reconcileInitialLaunch("env-1");
          expect(runner.reads()).toBe(0);
          if (mode === "terminal") {
            expect(runner.launches).toHaveLength(1);
            expect(runner.launches[0]).not.toContain("model_reasoning_effort");
          } else {
            const tab = startupTab(await storage.getPaneLayout("env-1"));
            expect(tab.initialReasoningEffort).toBeUndefined();
          }
        },
      );
    },
  );

  test("a prompt-less preselection drops Persistent when the catalogue is unreachable", async () => {
    const { provider, createSession } = createProviderStub("codex");
    await withService(
      {
        prefix: "codex-preselect-offline-",
        environment: {
          pendingAgentLaunch: true,
          defaultAgent: "codex",
          codexMode: "native",
          initialAgentModel: "astra",
          initialReasoningEffort: "persistent",
        },
        provider: async () => provider,
        invoke: async <T>(command: string): Promise<T> => {
          if (command === "get_native_agent_model_catalog") throw new Error("unavailable");
          return { status: "started" } as T;
        },
      },
      async ({ storage, service }) => {
        await service.reconcileInitialLaunch("env-1");
        expect(createSession).not.toHaveBeenCalled();
        const tab = startupTab(await storage.getPaneLayout("env-1"));
        expect(tab.initialAgentModel).toBe("astra");
        expect(tab.initialReasoningEffort).toBeUndefined();
      },
    );
  });

  test.each([
    ["the host cache offers it, the container login does not", true, false],
    ["the container login offers it, the host cache does not", false, true],
  ])("a container terminal asks its own login when %s", async (_, host, login) => {
    const { provider } = createProviderStub("codex");
    provider.loginModelCatalog = async () => [persistentRow("astra", login)];
    const runner = recordingInvoke(() => [persistentRow("astra", host)]);
    await withService(
      {
        prefix: "codex-container-terminal-effort-",
        environment: {
          pendingAgentLaunch: true,
          defaultAgent: "codex",
          codexMode: "terminal",
          environmentType: "containerized",
          containerId: "container-1",
          initialAgentModel: "astra",
          initialReasoningEffort: "persistent",
        },
        provider: async () => provider,
        invoke: runner.invoke,
      },
      async ({ service }) => {
        await service.reconcileInitialLaunch("env-1");
        expect(runner.launches).toHaveLength(1);
        if (login) {
          expect(runner.launches[0]).toContain(String.raw`model_reasoning_effort=\"persistent\"`);
        } else {
          expect(runner.launches[0]).not.toContain("model_reasoning_effort");
        }
        // The container's login answered; the host cache was never consulted.
        expect(runner.reads()).toBe(0);
      },
    );
  });

  test("a container terminal whose login cannot answer drops Persistent", async () => {
    const { provider } = createProviderStub("codex");
    provider.loginModelCatalog = async () => {
      throw new Error("The container's Codex login has not reported its models");
    };
    const runner = recordingInvoke(() => [persistentRow("astra", true)]);
    await withService(
      {
        prefix: "codex-container-terminal-offline-",
        environment: {
          pendingAgentLaunch: true,
          defaultAgent: "codex",
          codexMode: "terminal",
          environmentType: "containerized",
          containerId: "container-1",
          initialAgentModel: "astra",
          initialReasoningEffort: "persistent",
        },
        provider: async () => provider,
        invoke: runner.invoke,
      },
      async ({ service }) => {
        await service.reconcileInitialLaunch("env-1");
        expect(runner.launches).toHaveLength(1);
        expect(runner.launches[0]).not.toContain("model_reasoning_effort");
        expect(runner.reads()).toBe(0);
      },
    );
  });
});
