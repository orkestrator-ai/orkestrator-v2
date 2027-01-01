import { describe, expect, test } from "bun:test";
import type { OpenCodeProviderAuthEntry } from "@orkestrator/protocol/opencode-provider-auth";
import { openCodeProviderNeedingSignIn } from "./opencode-provider-rows";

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
});
