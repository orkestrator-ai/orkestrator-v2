/**
 * #2046: a Build started from saved defaults ran its build stage on a
 * ChatGPT Codex login and then failed review with "The 'gpt-5.4' model is not
 * supported when using Codex with a ChatGPT account". The review row pinned the
 * inherited platform model, so the stage treated it as an explicit choice and
 * skipped the swap a new session gets. These tests run the whole launch path a
 * coordinator, the CLI and the Build button share (`buildPipelineInputWithDefaults`)
 * through the pipeline service.
 */
import { describe, expect, test } from "bun:test";
import type { AgentSettingsTier } from "@orkestrator/protocol/agent-settings";
import type { BuildPipeline, StartBuildPipelineInput } from "@orkestrator/protocol/build-pipeline";
import {
  buildPipelineInputWithDefaults,
  savedLaunchSettings,
} from "../coordinator/launch-defaults.js";
import { resolveCodexDefaultModel } from "../session-held-model.js";
import type { StorageService } from "../storage/service.js";
import type { BuildPipelineService } from "./service.js";
import { pipeline, startInput, withService } from "./service-test-support.js";

/** A ChatGPT login: its live list lacks the stored default. */
const answerFromChatGptLogin = async (modelId: string | undefined) =>
  resolveCodexDefaultModel(modelId, {
    source: "app-server",
    supportedModelIds: ["gpt-6.1-sol", "gpt-6-luna"],
    models: [{ id: "gpt-6.1-sol", name: "GPT-6.1-Sol" }],
  });

/** The 2026-11-08 profile's saved defaults: Codex, one reviewer, no model chosen per action. */
async function saveCodexDefaults(
  storage: StorageService,
  extra: Partial<AgentSettingsTier> = {},
): Promise<void> {
  const config = await storage.loadConfig();
  config.global.enabledAgentPlatforms = ["codex"];
  config.global.agentSettings = {
    defaultAgent: "codex",
    platforms: { codex: { mode: "native", model: "gpt-5.4", reasoningEffort: "high" } },
    multiReview: { reviewerCount: 1 },
    ...extra,
  };
  await storage.saveConfig(config);
}

/** Launches with every choice left out, as `start_build_pipeline` with no rows does. */
async function launchFromSavedDefaults(
  service: BuildPipelineService,
  storage: StorageService,
): Promise<BuildPipeline> {
  const { agentType: _omitted, ...request } = startInput();
  const config = await storage.loadConfig();
  const input = buildPipelineInputWithDefaults(
    request,
    savedLaunchSettings(config, request.projectId),
  ) as unknown as StartBuildPipelineInput;
  const started = await service.start(input);
  let current = await pipeline(storage, started.id);
  for (let pass = 0; pass < 12 && current.phase !== "complete"; pass++) {
    await service.advanceNow(started.id);
    current = await pipeline(storage, started.id);
  }
  return current;
}

describe("a Build started from saved Codex defaults on a login that does not offer them", () => {
  test.each([true, false])(
    "checks the replacement model for Persistent in every stage (supported: %s)",
    async (supported) => {
      await withService(
        async (service, storage, provider) => {
          provider.resolveDefaultModel = answerFromChatGptLogin;
          await saveCodexDefaults(storage, {
            platforms: {
              codex: { mode: "native", model: "gpt-5.4", reasoningEffort: "persistent" },
            },
          });
          const current = await launchFromSavedDefaults(service, storage);
          expect(current.phase).toBe("complete");
          for (const phase of ["build", "review", "verify", "pr"]) {
            const created = provider.created.find((row) => row.phase === phase);
            expect(created?.options?.model).toBe("gpt-6.1-sol");
            expect(created?.options?.effort).toBe(supported ? "persistent" : undefined);
          }
          expect(
            (await storage.loadConfig()).global.agentSettings?.platforms?.codex?.reasoningEffort,
          ).toBe("persistent");
        },
        {
          modelCatalog: [
            {
              platform: "codex",
              id: "gpt-6.1-sol",
              label: "Sol",
              reasoning: supported
                ? [{ id: "persistent", label: "Persistent" }]
                : [{ id: "high", label: "High" }],
            },
          ],
        },
      );
    },
  );

  test("sends Persistent with the model it was checked for after the default changes", async () => {
    const persistentRow = (id: string) => ({
      platform: "codex" as const,
      id,
      label: id,
      reasoning: [{ id: "persistent", label: "Persistent" }],
    });
    await withService(
      async (service, storage, provider) => {
        provider.resolveDefaultModel = async (modelId) => ({ modelId });
        await saveCodexDefaults(storage, {
          platforms: { codex: { mode: "native", model: "astra", reasoningEffort: "persistent" } },
        });
        const { agentType: _omitted, ...request } = startInput();
        const config = await storage.loadConfig();
        const started = await service.start(
          buildPipelineInputWithDefaults(
            request,
            savedLaunchSettings(config, request.projectId),
          ) as unknown as StartBuildPipelineInput,
        );
        let current = await pipeline(storage, started.id);
        for (let pass = 0; pass < 12 && !provider.created.some((row) => row.phase === "build");) {
          await service.advanceNow(started.id);
          pass++;
        }
        // The cached provider was set up while the default was Astra.
        const changed = await storage.loadConfig();
        changed.global.agentSettings!.platforms!.codex!.model = "sol";
        await storage.saveConfig(changed);
        for (let pass = 0; pass < 12 && current.phase !== "complete"; pass++) {
          await service.advanceNow(started.id);
          current = await pipeline(storage, started.id);
        }
        expect(current.phase).toBe("complete");
        for (const phase of ["review", "verify", "pr"]) {
          const created = provider.created.find((row) => row.phase === phase);
          expect(created?.options?.effort).toBe("persistent");
          expect(created?.options?.model).toBe("sol");
        }
      },
      { modelCatalog: [persistentRow("astra"), persistentRow("sol")] },
    );
  });

  test("checks Persistent against the harness's own login, not the host catalogue", async () => {
    await withService(
      async (service, storage, provider) => {
        provider.resolveDefaultModel = async (modelId) => ({ modelId });
        Object.assign(provider, {
          loginModelCatalog: async () => [
            { platform: "codex", id: "astra", label: "Astra", reasoning: [] },
          ],
        });
        await saveCodexDefaults(storage, {
          platforms: { codex: { mode: "native", model: "astra", reasoningEffort: "persistent" } },
        });
        const current = await launchFromSavedDefaults(service, storage);
        expect(current.phase).toBe("complete");
        for (const phase of ["build", "review", "verify", "pr"]) {
          expect(provider.created.find((row) => row.phase === phase)?.options?.effort).toBe(
            undefined,
          );
        }
      },
      {
        modelCatalog: [
          {
            platform: "codex",
            id: "astra",
            label: "Astra",
            reasoning: [{ id: "persistent", label: "Persistent" }],
          },
        ],
      },
    );
  });

  test("runs its review stage on an offered model, as its build stage does", async () => {
    await withService(async (service, storage, provider) => {
      provider.resolveDefaultModel = answerFromChatGptLogin;
      await saveCodexDefaults(storage);
      const saved = (await storage.loadConfig()).global.agentSettings;

      const current = await launchFromSavedDefaults(service, storage);

      expect(current.phase).toBe("complete");
      const byPhase = (phase: string) =>
        current.sessions.find((session) => session.phase === phase);
      for (const phase of ["build", "review", "verify", "pr"]) {
        expect(byPhase(phase)?.model).toBe("gpt-6.1-sol");
        expect(byPhase(phase)?.modelSubstitution).toEqual({
          requestedModelId: "gpt-5.4",
          modelId: "gpt-6.1-sol",
          message: "gpt-5.4 isn't available with your Codex login; using GPT-6.1-Sol.",
        });
      }
      // The saved review row is not a pin.
      expect(current.steps?.review).toEqual({ agent: "codex", reasoningEffort: "high" });
      const review = provider.created.find((created) => created.phase === "review");
      expect(review?.options?.model).toBe("gpt-6.1-sol");
      // Substituted for this pipeline only; the settings keep the user's choice.
      expect((await storage.loadConfig()).global.agentSettings).toEqual(saved);
    });
  });

  test("keeps a model the review action names itself", async () => {
    await withService(async (service, storage, provider) => {
      provider.resolveDefaultModel = answerFromChatGptLogin;
      await saveCodexDefaults(storage, {
        actionDefaults: { review: { platform: "codex", model: "gpt-5.4" } },
      });

      const current = await launchFromSavedDefaults(service, storage);

      expect(current.steps?.review).toEqual({
        agent: "codex",
        model: "gpt-5.4",
        reasoningEffort: "high",
      });
      const review = current.sessions.find((session) => session.phase === "review");
      // An explicit choice is never swapped, so a wrong one fails loudly.
      expect(review?.model).toBe("gpt-5.4");
      expect(review?.modelSubstitution).toBeUndefined();
      // The build step still had no model of its own.
      const build = current.sessions.find((session) => session.phase === "build");
      expect(build?.model).toBe("gpt-6.1-sol");
    });
  });
});

test("the former New environments selection becomes the build default and review stays independent", async () => {
  await withService(async (service, storage) => {
    const config = await storage.loadConfig();
    config.global.enabledAgentPlatforms = ["claude", "codex"];
    config.global.agentSettings = {
      defaultAgent: "claude",
      platforms: {
        claude: { model: "opus", reasoningEffort: "high" },
        codex: { mode: "native", model: "old" },
      },
      actionDefaults: {
        newProject: {
          platform: "codex",
          model: "astra",
          reasoningEffort: "medium",
          fastMode: false,
        },
        review: { platform: "claude", model: "review-model" },
      },
      multiReview: { reviewerCount: 1 },
    };
    await storage.saveConfig(config);
    const saved = (await storage.loadConfig()).global.agentSettings;
    expect(saved?.defaultAgent).toBe("codex");
    expect(saved?.platforms?.codex).toMatchObject({
      mode: "native",
      model: "astra",
      reasoningEffort: "medium",
      fastMode: false,
    });
    expect(saved?.actionDefaults).toEqual({
      review: { platform: "claude", model: "review-model" },
    });
    const current = await launchFromSavedDefaults(service, storage);
    expect(current.agentType).toBe("codex");
    expect(current.sessions.find((s) => s.phase === "build")?.model).toBe("astra");
    expect(current.sessions.find((s) => s.phase === "review")?.model).toBe("review-model");
  });
});
