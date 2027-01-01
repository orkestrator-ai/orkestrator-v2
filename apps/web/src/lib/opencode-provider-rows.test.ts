import { describe, expect, test } from "bun:test";
import type { OpenCodeProviderAuthEntry } from "@orkestrator/protocol/opencode-provider-auth";
import { openCodeProviderNeedingSignIn } from "./opencode-provider-rows";
import { includeMissingOpenCodeModels } from "./review-launch-options";

const entry = (
  id: string,
  overrides: Partial<OpenCodeProviderAuthEntry> = {},
): OpenCodeProviderAuthEntry => ({
  id,
  label: id,
  connected: false,
  storedLogin: false,
  allowed: false,
  methods: [{ index: 0, type: "api", label: "API key", prompts: [] }],
  ...overrides,
});
const needed = (
  providers: OpenCodeProviderAuthEntry[],
  model: string | undefined,
  catalog: Array<{ id: string; connected?: boolean }> = [],
) => openCodeProviderNeedingSignIn({ providers }, model, catalog)?.id;

describe("openCodeProviderNeedingSignIn", () => {
  test("is the default model's provider while it is not signed in", () => {
    const providers = [entry("opencode"), entry("opencode-go")];
    expect(needed(providers, "opencode-go/beam")).toBe("opencode-go");
    // A catalog read before a sign-out may still hold the model.
    expect(needed(providers, "opencode-go/beam", [{ id: "opencode-go/beam" }])).toBe("opencode-go");
  });

  test("is nothing without a model, a report of the provider or a way to sign in", () => {
    expect(openCodeProviderNeedingSignIn(null, "opencode-go/beam", [])).toBeUndefined();
    expect(needed([entry("opencode-go")], undefined)).toBeUndefined();
    expect(needed([entry("opencode-go")], "default")).toBeUndefined();
    expect(needed([entry("opencode")], "opencode-go/beam")).toBeUndefined();
    expect(needed([entry("opencode-go", { connected: true })], "opencode-go/beam")).toBeUndefined();
    expect(needed([entry("opencode-go", { methods: [] })], "opencode-go/beam")).toBeUndefined();
  });

  test("leaves OpenCode's free models alone, which need no login", () => {
    const catalog = [{ id: "opencode/free" }, { id: "opencode/paid", connected: false }];
    expect(needed([entry("opencode")], "opencode/free", catalog)).toBeUndefined();
    expect(needed([entry("opencode")], "opencode/paid", catalog)).toBe("opencode");
    expect(needed([entry("opencode")], "opencode/other", catalog)).toBe("opencode");
  });

  test("a favourite the catalog does not list says nothing about being free", () => {
    const catalog = includeMissingOpenCodeModels(
      [{ id: "opencode/free", name: "Free", reasoningEfforts: [] }],
      ["opencode/paid", "opencode/free"],
      ["opencode"],
    );
    expect(catalog.map((model) => model.id)).toEqual(["opencode/free", "opencode/paid"]);
    expect(needed([entry("opencode")], "opencode/paid", catalog)).toBe("opencode");
    expect(needed([entry("opencode")], "opencode/free", catalog)).toBeUndefined();
  });

  test("claims nothing about OpenCode's own models before any have been read", () => {
    const placeholder = [{ id: "default", name: "Default", reasoningEfforts: [] }];
    const favouriteOnly = includeMissingOpenCodeModels(
      placeholder,
      ["opencode/free"],
      ["opencode"],
    );
    for (const catalog of [[], placeholder, favouriteOnly]) {
      expect(needed([entry("opencode")], "opencode/free", catalog)).toBeUndefined();
    }
    // Every other provider needs its login whatever the catalog holds.
    expect(needed([entry("opencode-go")], "opencode-go/beam", placeholder)).toBe("opencode-go");
  });
});
