import { afterEach, describe, expect, test } from "bun:test";
import { act } from "@testing-library/react";
import { configStore } from "@/stores/configStore";
import { environmentStore } from "@/stores/environmentStore";
import type { Environment } from "@/types";
import { cleanupNodeScopes, renderHookInAppCommandScope } from "@/test/render-in-node-scope";
import { useContainerLoginScope } from "./useContainerLoginScope";

afterEach(() => cleanupNodeScopes());

function renderScope(
  platform: string,
  { sharesClaude = true, revoked = [] }: { sharesClaude?: boolean; revoked?: string[] } = {},
) {
  const view = renderHookInAppCommandScope(() => useContainerLoginScope("container-1", platform));
  act(() => {
    view.scope.store(environmentStore).setState({
      environments: [
        { id: "env-1", containerId: "container-1", revokedInputProviders: revoked } as Environment,
      ],
    });
    const config = view.scope.store(configStore).getState().config;
    view.scope.store(configStore).setState({
      config: { ...config, global: { ...config.global, useHostClaudeCredentials: sharesClaude } },
    });
  });
  return view;
}

describe("useContainerLoginScope", () => {
  test("a container shares the machine login unless the provider is revoked", () => {
    expect(renderScope("codex").result.current).toBe("shared");
    expect(renderScope("codex", { revoked: ["codex"] }).result.current).toBe("isolated");
  });

  test("Claude is isolated when the machine does not hand its login to containers", () => {
    expect(renderScope("claude").result.current).toBe("shared");
    // Nothing lists Claude as revoked, but each container signs in on its own.
    expect(renderScope("claude", { sharesClaude: false }).result.current).toBe("isolated");
    // The setting is Claude's alone.
    expect(renderScope("codex", { sharesClaude: false }).result.current).toBe("shared");
    // Leave the shared command scope's setting as the next test expects it.
    renderScope("claude");
  });

  test("an unknown container or platform has no scope", () => {
    const view = renderHookInAppCommandScope(() => useContainerLoginScope("container-1", "claude"));
    // The app's command scope outlives a test: start from no environments.
    act(() => view.scope.store(environmentStore).setState({ environments: [] }));
    expect(view.result.current).toBeUndefined();
    const other = renderHookInAppCommandScope(() => useContainerLoginScope(undefined, "claude"));
    expect(other.result.current).toBeUndefined();
  });
});
