/**
 * The native catalogue's Codex reasoning menu: `reasoningEfforts` is the list
 * a model advertises and `reasoningOptions` only labels some of it.
 */
import { describe, expect, test } from "bun:test";
import type { CodexModelCatalogEntry } from "../models.js";
import { codexReasoningChoices, normalizedCodexModels } from "./registry-projects.js";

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

  test("a model without Persistent never offers it", () => {
    const [model] = normalizedCodexModels([
      { id: "sol", name: "Sol", reasoningEfforts: ["low", "high"], defaultReasoningEffort: "high" },
    ]);
    expect(model?.reasoning?.map((option) => option.id)).toEqual(["low", "high"]);
  });
});
