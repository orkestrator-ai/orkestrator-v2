import { describe, expect, test } from "bun:test";
import {
  isRootAssistantRecord,
  normalizeBackendModelId,
  reportsSessionDefault,
  resolveCatalogModelId,
  sessionDefaultModel,
} from "@orkestrator/protocol/model-id";

test("the model helpers are available through the package export", async () => {
  const exported = await import("@orkestrator/protocol/model-id");
  expect(exported.normalizeBackendModelId).toBe(normalizeBackendModelId);
  expect(exported.isRootAssistantRecord).toBe(isRootAssistantRecord);
});

describe("normalizeBackendModelId", () => {
  test("trims real model ids", () => {
    expect(normalizeBackendModelId("  claude-opus-5  ")).toBe("claude-opus-5");
  });

  test("rejects blanks, non-strings, and angle-bracket sentinels", () => {
    expect(normalizeBackendModelId("  ")).toBeUndefined();
    expect(normalizeBackendModelId("<synthetic>")).toBeUndefined();
    expect(normalizeBackendModelId(" <generated> ")).toBeUndefined();
    expect(normalizeBackendModelId(42)).toBeUndefined();
  });
});

describe("isRootAssistantRecord", () => {
  test("accepts only absent or blank parent ids on the main chain", () => {
    expect(isRootAssistantRecord(undefined)).toBe(true);
    expect(isRootAssistantRecord(null)).toBe(true);
    expect(isRootAssistantRecord("  ")).toBe(true);
    expect(isRootAssistantRecord(null, false)).toBe(true);
    expect(isRootAssistantRecord("tool-1")).toBe(false);
    expect(isRootAssistantRecord(null, true)).toBe(false);
  });

  test("fails closed for malformed parent and sidechain metadata", () => {
    expect(isRootAssistantRecord(42)).toBe(false);
    expect(isRootAssistantRecord({})).toBe(false);
    expect(isRootAssistantRecord([])).toBe(false);
    expect(isRootAssistantRecord(null, "true")).toBe(false);
    expect(isRootAssistantRecord(null, null)).toBe(false);
    expect(isRootAssistantRecord(null, 0)).toBe(false);
  });
});

describe("sessionDefaultModel", () => {
  test("prefers the marked session default over the first entry", () => {
    const models = [{ id: "first" }, { id: "saved", sessionDefault: true }];
    expect(sessionDefaultModel(models)?.id).toBe("saved");
  });

  test("falls back to the first entry, and to nothing for an empty list", () => {
    const unmarked: { id: string; sessionDefault?: boolean }[] = [
      { id: "first" },
      { id: "second" },
    ];
    expect(sessionDefaultModel(unmarked)?.id).toBe("first");
    expect(sessionDefaultModel([])).toBeUndefined();
  });
});

test("only Pi reports its session default, so only Pi treats an unmarked catalogue as unknown", () => {
  expect(reportsSessionDefault("pi")).toBe(true);
  expect(reportsSessionDefault("claude")).toBe(false);
  expect(reportsSessionDefault("codex")).toBe(false);
});

describe("Claude model upgrades", () => {
  test("an account still on 5.5 selects Sonnet instead of falling through to default Opus", () => {
    const models = [{ id: "default" }, { id: "sonnet", resolvedModel: "claude-sonnet-5-5" }];
    expect(resolveCatalogModelId("claude", models, "claude-sonnet-5-6")).toBe("sonnet");
    expect(resolveCatalogModelId("cursor", models, "claude-sonnet-5-6")).toBeUndefined();
  });
  test("only follows a saved preference when the exact release is gone", () => {
    const models = [{ id: "sonnet", resolvedModel: "claude-sonnet-5-6" }];
    const saved = "claude-sonnet-5-5";
    expect(resolveCatalogModelId("claude", [...models, { id: saved }], saved)).toBe(saved);
    expect(resolveCatalogModelId("claude", models, saved)).toBe("sonnet");
  });
  test("keeps a Fable chosen from the fallback on a catalogue that still reports Fable 5.1", () => {
    const older = [
      { id: "default", resolvedModel: "claude-opus-5-5" },
      { id: "fable[1m]", resolvedModel: "claude-fable-5-1" },
    ];
    expect(resolveCatalogModelId("claude", older, "fable")).toBe("fable[1m]");
    expect(resolveCatalogModelId("claude", older, "claude-fable-5-2")).toBe("fable[1m]");
    // An exact current row still wins over the older one.
    const both = [...older, { id: "fable", resolvedModel: "claude-fable-5-2" }];
    expect(resolveCatalogModelId("claude", both, "fable")).toBe("fable");
    // The backward pass is Claude's, and never crosses into another family.
    expect(resolveCatalogModelId("cursor", older, "fable")).toBeUndefined();
    expect(resolveCatalogModelId("claude", older, "sonnet")).toBeUndefined();
  });
  test("prefers the nearest older release when walking back", () => {
    const older = [
      { id: "claude-opus-5[1m]" },
      { id: "opus[1m]", resolvedModel: "claude-opus-5-5[1m]" },
    ];
    expect(resolveCatalogModelId("claude", older, "opus")).toBe("opus[1m]");
    expect(resolveCatalogModelId("claude", [older[0]!], "opus")).toBe("claude-opus-5[1m]");
  });
});
