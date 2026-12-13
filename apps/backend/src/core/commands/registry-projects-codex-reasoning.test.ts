/**
 * The native catalogue's Codex reasoning menu: `reasoningEfforts` is the list
 * a model advertises and `reasoningOptions` only labels some of it.
 */
import { describe, expect, test } from "bun:test";
import type { CodexModelCatalogEntry } from "../models.js";
import { codexReasoningChoices } from "@orkestrator/protocol/codex-model-catalog";
import { cachedLaunchModels } from "../control-shared-actions.js";
import { normalizedCodexModels } from "./registry-projects.js";

const astra = (
  reasoningOptions: CodexModelCatalogEntry["reasoningOptions"],
): CodexModelCatalogEntry => ({
  id: "astra",
  name: "Astra",
  reasoningEfforts: ["high", "persistent"],
  ...(reasoningOptions ? { reasoningOptions } : {}),
  defaultReasoningEffort: "high",
});

describe("Codex native reasoning choices", () => {
  test("a label for only Persistent keeps High available and the default", () => {
    const [model] = normalizedCodexModels([
      astra([{ effort: "persistent", label: "Persistent", description: "Keep working" }]),
    ]);
    expect(model?.reasoning).toEqual([
      { id: "high", label: "High" },
      { id: "persistent", label: "Persistent" },
    ]);
    expect(model?.defaultReasoningId).toBe("high");
  });

  test("a label for only High still offers Persistent", () => {
    const [model] = normalizedCodexModels([astra([{ effort: "high", label: "High effort" }])]);
    expect(model?.reasoning).toEqual([
      { id: "high", label: "High effort" },
      { id: "persistent", label: "Persistent" },
    ]);
    expect(model?.defaultReasoningId).toBe("high");
  });

  test("options supply the list only when the model advertises no efforts", () => {
    expect(
      codexReasoningChoices({
        reasoningOptions: [
          { effort: "low", label: "Light" },
          { effort: "high", label: "Deep" },
        ],
      }),
    ).toEqual([
      { id: "low", label: "Light" },
      { id: "high", label: "Deep" },
    ]);
    expect(codexReasoningChoices({})).toEqual([
      { id: "medium", label: "Medium" },
      { id: "high", label: "High" },
    ]);
  });

  test("an explicit empty efforts list offers no reasoning, even with labelled options", () => {
    // Filtering every unfamiliar effort leaves `[]`: that is the model's
    // answer, not a missing field, so neither the options nor the legacy
    // Medium/High pair may fill it back in.
    expect(codexReasoningChoices({ reasoningEfforts: [] })).toEqual([]);
    expect(
      codexReasoningChoices({
        reasoningEfforts: [],
        reasoningOptions: [{ effort: "high", label: "Deep" }],
      }),
    ).toEqual([]);

    const [model] = normalizedCodexModels([{ id: "nova", name: "Nova", reasoningEfforts: [] }]);
    expect(model?.reasoning).toEqual([]);
    expect(model?.defaultReasoningId).toBeUndefined();
  });

  test("an explicit empty options list without efforts offers no reasoning", () => {
    expect(codexReasoningChoices({ reasoningOptions: [] })).toEqual([]);

    const [model] = normalizedCodexModels([{ id: "nova", name: "Nova", reasoningOptions: [] }]);
    expect(model?.reasoning).toEqual([]);
    expect(model?.defaultReasoningId).toBeUndefined();
  });

  test("cached launches and native choices agree even with stale labels and defaults", async () => {
    const models = [
      astra([{ effort: "high", label: "High" }]),
      {
        id: "empty",
        name: "Empty",
        reasoningEfforts: [],
        reasoningOptions: [{ effort: "persistent", label: "Persistent" }],
        defaultReasoningEffort: "persistent",
      },
      { id: "empty-options", name: "Empty options", reasoningOptions: [] },
    ] satisfies CodexModelCatalogEntry[];
    const cached = await cachedLaunchModels(async <T>() => ({ codex: { models } }) as T, "project");
    const native = normalizedCodexModels(models);
    expect(cached).toEqual(native);
    expect(cached[0]?.reasoning?.map(({ id }) => id)).toEqual(["high", "persistent"]);
    for (const model of cached.slice(1)) {
      expect(model.reasoning).toEqual([]);
      expect(model.defaultReasoningId).toBeUndefined();
    }
  });

  test("a model without Persistent never offers it", () => {
    const [model] = normalizedCodexModels([
      { id: "sol", name: "Sol", reasoningEfforts: ["low", "high"], defaultReasoningEffort: "high" },
    ]);
    expect(model?.reasoning?.map((option) => option.id)).toEqual(["low", "high"]);
  });
});
