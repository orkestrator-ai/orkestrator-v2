import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { useState } from "react";
import { AgentPlatformPane } from "./AgentPlatformPane";
import type { AgentModelCatalog } from "@/lib/agent-launch";
import type { AgentSettingsTier } from "@orkestrator/protocol/agent-settings";

function setDesktopViewport(): void {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => true,
    }),
  });
}

beforeEach(() => {
  cleanup();
  setDesktopViewport();
});
afterEach(cleanup);

const catalog = { claude: [], codex: [], opencode: [] };

describe("AgentPlatformPane model refresh", () => {
  test("offers an environment-free refresh action", () => {
    const onRefreshModels = mock(() => undefined);
    renderInAppCommandScope(
      <AgentPlatformPane
        platform="opencode"
        tier={{}}
        onChange={() => undefined}
        tiers={{ global: {} }}
        canInherit={false}
        catalog={catalog}
        onRefreshModels={onRefreshModels}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Refresh OpenCode models" }));

    expect(onRefreshModels).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/without starting an environment/i)).toBeTruthy();
  });

  test("disables the action while a catalogue refresh is running", () => {
    renderInAppCommandScope(
      <AgentPlatformPane
        platform="opencode"
        tier={{}}
        onChange={() => undefined}
        tiers={{ global: {} }}
        canInherit={false}
        catalog={catalog}
        onRefreshModels={() => undefined}
        refreshingModels
      />,
    );

    expect(
      screen.getByRole("button", { name: "Refresh OpenCode models" }).hasAttribute("disabled"),
    ).toBe(true);
  });

  test("explains repository scope and disables refresh when no scope exists", () => {
    renderInAppCommandScope(
      <AgentPlatformPane
        platform="opencode"
        tier={{}}
        onChange={() => undefined}
        tiers={{ global: {} }}
        canInherit={false}
        catalog={catalog}
        onRefreshModels={() => undefined}
        refreshModelsDisabled
        modelCatalogScopeDescription="Add a repository to load and refresh OpenCode models."
      />,
    );

    expect(screen.getByText("Add a repository to load and refresh OpenCode models.")).toBeTruthy();
    const refresh = screen.getByRole("button", { name: "Refresh OpenCode models" });
    expect(refresh.hasAttribute("disabled")).toBe(true);
    expect(refresh.getAttribute("title")).toBe("Add or select a repository to refresh models");
  });

  test("keeps the environment guidance when no refresh action is available", () => {
    renderInAppCommandScope(
      <AgentPlatformPane
        platform="opencode"
        tier={{}}
        onChange={() => undefined}
        tiers={{ global: {} }}
        canInherit={false}
        catalog={catalog}
      />,
    );

    expect(screen.queryByRole("button", { name: "Refresh OpenCode models" }) === null).toBe(true);
    expect(
      screen.getByText(/start an environment to load available opencode models/i),
    ).toBeTruthy();
  });
});

const cursorCatalog: AgentModelCatalog = {
  claude: [],
  codex: [],
  opencode: [],
  cursor: [
    {
      id: "grok-4.6",
      name: "Cursor Grok 4.6",
      reasoningEfforts: ["low", "high"],
      supportsSpeed: true,
    },
    { id: "default", name: "Auto", reasoningEfforts: [] },
  ],
};

function ClaudeSettingsHarness({ onChange }: { onChange: (tier: AgentSettingsTier) => void }) {
  const [tier, setTier] = useState<AgentSettingsTier>({});
  return (
    <AgentPlatformPane
      platform="claude"
      tier={tier}
      onChange={(next) => {
        setTier(next);
        onChange(next);
      }}
      tiers={{ global: tier }}
      canInherit={false}
      catalog={catalog}
    />
  );
}

function InheritedClaudeSettingsHarness({
  onChange,
}: {
  onChange: (tier: AgentSettingsTier) => void;
}) {
  const global: AgentSettingsTier = {
    platforms: {
      claude: { claudeThinkingMode: "budget-16384", claudeContext1m: true },
    },
  };
  const [tier, setTier] = useState<AgentSettingsTier>({
    platforms: {
      claude: { claudeThinkingMode: "disabled", claudeContext1m: false },
    },
  });
  return (
    <AgentPlatformPane
      platform="claude"
      tier={tier}
      onChange={(next) => {
        setTier(next);
        onChange(next);
      }}
      tiers={{ global, repository: tier }}
      canInherit
      catalog={catalog}
    />
  );
}

describe("AgentPlatformPane Claude SDK defaults", () => {
  test("resolves a stored superseded model without showing an as-is warning", () => {
    const upgradedCatalog: AgentModelCatalog = {
      ...catalog,
      claude: [
        {
          id: "claude-fable-5-1[1m]",
          name: "Fable 5.1",
          reasoningEfforts: ["xhigh"],
        },
      ],
    };
    renderInAppCommandScope(
      <AgentPlatformPane
        platform="claude"
        tier={{
          platforms: {
            claude: { model: "claude-fable-5[1m]", reasoningEffort: "xhigh" },
          },
        }}
        onChange={() => undefined}
        tiers={{
          global: {
            platforms: {
              claude: { model: "claude-fable-5[1m]", reasoningEffort: "xhigh" },
            },
          },
        }}
        canInherit={false}
        catalog={upgradedCatalog}
      />,
    );

    expect(
      screen.getByRole("combobox", { name: "Claude Code default model" }).textContent,
    ).toContain("Fable 5.1");
    expect(screen.queryByText(/will be sent as-is/i) === null).toBe(true);
  });

  test("stores thinking and 1M context choices in Claude settings", () => {
    const onChange = mock((_tier: AgentSettingsTier) => undefined);
    renderInAppCommandScope(<ClaudeSettingsHarness onChange={onChange} />);

    const thinking = screen.getByRole("combobox", { name: "Thinking" });
    fireEvent.keyDown(thinking, { key: "Enter" });
    fireEvent.click(screen.getByRole("option", { name: "16K budget" }));
    expect(onChange.mock.calls.at(-1)?.[0].platforms?.claude?.claudeThinkingMode).toBe(
      "budget-16384",
    );

    fireEvent.click(
      within(screen.getByRole("radiogroup", { name: "Claude 1M context beta" })).getByRole(
        "radio",
        { name: "On" },
      ),
    );
    expect(onChange.mock.calls.at(-1)?.[0].platforms?.claude).toMatchObject({
      claudeThinkingMode: "budget-16384",
      claudeContext1m: true,
    });
  });

  test("stores and inherits the Claude in Chrome choice", () => {
    const onChange = mock((_tier: AgentSettingsTier) => undefined);
    renderInAppCommandScope(<ClaudeSettingsHarness onChange={onChange} />);

    const chrome = screen.getByRole("radiogroup", { name: "Claude in Chrome" });
    fireEvent.click(within(chrome).getByRole("radio", { name: "On" }));
    expect(onChange.mock.calls.at(-1)?.[0].platforms?.claude?.claudeChrome).toBe(true);

    fireEvent.click(within(chrome).getByRole("radio", { name: "Provider default — Off" }));
    expect(onChange.mock.calls.at(-1)?.[0].platforms?.claude?.claudeChrome).toBeUndefined();
  });

  test("labels and restores inherited Claude SDK defaults", () => {
    const onChange = mock((_tier: AgentSettingsTier) => undefined);
    renderInAppCommandScope(<InheritedClaudeSettingsHarness onChange={onChange} />);

    const thinking = screen.getByRole("combobox", { name: "Thinking" });
    fireEvent.keyDown(thinking, { key: "Enter" });
    fireEvent.click(
      screen.getByRole("option", {
        name: "Inherit — 16K budget (from app settings)",
      }),
    );
    expect(onChange.mock.calls.at(-1)?.[0].platforms?.claude).toMatchObject({
      claudeContext1m: false,
    });
    expect(onChange.mock.calls.at(-1)?.[0].platforms?.claude?.claudeThinkingMode).toBeUndefined();

    fireEvent.click(
      within(screen.getByRole("radiogroup", { name: "Claude 1M context beta" })).getByRole(
        "radio",
        { name: "Inherit — On (from app settings)" },
      ),
    );
    expect(onChange.mock.calls.at(-1)?.[0].platforms?.claude).toBeUndefined();
  });
});

function CursorSettingsHarness({
  onChange,
  initialFastMode,
}: {
  onChange: (tier: AgentSettingsTier) => void;
  initialFastMode?: boolean;
}) {
  const [tier, setTier] = useState<AgentSettingsTier>({
    platforms: { cursor: { model: "grok-4.6", fastMode: initialFastMode } },
  });
  return (
    <AgentPlatformPane
      platform="cursor"
      tier={tier}
      onChange={(next) => {
        setTier(next);
        onChange(next);
      }}
      tiers={{ global: tier }}
      canInherit={false}
      catalog={cursorCatalog}
    />
  );
}

describe("AgentPlatformPane Cursor speed", () => {
  test("offers Fast/Normal for a Cursor model that supports speed", () => {
    const onChange = mock((_tier: AgentSettingsTier) => undefined);
    renderInAppCommandScope(<CursorSettingsHarness onChange={onChange} />);

    fireEvent.pointerDown(screen.getByRole("combobox", { name: "Cursor Agent default model" }));
    const speedGroup = screen.getByRole("group", { name: "Speed mode" });
    expect(
      within(speedGroup).getByRole("menuitemradio", { name: /Provider default/ }),
    ).toBeTruthy();

    fireEvent.click(within(speedGroup).getByRole("menuitemradio", { name: /^Fast/ }));

    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({
        platforms: expect.objectContaining({
          cursor: expect.objectContaining({ model: "grok-4.6", fastMode: true }),
        }),
      }),
    );
  });

  test("uses the first catalog model for speed capability when no model is pinned", () => {
    renderInAppCommandScope(
      <AgentPlatformPane
        platform="cursor"
        tier={{}}
        onChange={() => undefined}
        tiers={{ global: {} }}
        canInherit={false}
        catalog={cursorCatalog}
      />,
    );

    fireEvent.pointerDown(screen.getByRole("combobox", { name: "Cursor Agent default model" }));
    const speedGroup = screen.getByRole("group", { name: "Speed mode" });
    expect(
      within(speedGroup)
        .getByRole("menuitemradio", { name: /^Fast/ })
        .hasAttribute("data-disabled"),
    ).toBe(false);
    expect(
      within(speedGroup)
        .getByRole("menuitemradio", { name: /^Normal/ })
        .hasAttribute("data-disabled"),
    ).toBe(false);
  });

  test("clears a stored speed choice through the inherit row", () => {
    const onChange = mock((_tier: AgentSettingsTier) => undefined);
    renderInAppCommandScope(<CursorSettingsHarness onChange={onChange} initialFastMode />);

    fireEvent.pointerDown(screen.getByRole("combobox", { name: "Cursor Agent default model" }));
    const speedGroup = screen.getByRole("group", { name: "Speed mode" });
    fireEvent.click(within(speedGroup).getByRole("menuitemradio", { name: /Provider default/ }));

    expect(onChange.mock.calls.at(-1)?.[0].platforms?.cursor?.fastMode).toBeUndefined();
  });

  test("clears a stored speed choice when the selected model does not support it", () => {
    const onChange = mock((_tier: AgentSettingsTier) => undefined);
    renderInAppCommandScope(<CursorSettingsHarness onChange={onChange} initialFastMode />);

    fireEvent.pointerDown(screen.getByRole("combobox", { name: "Cursor Agent default model" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: /Auto Cursor/ }));

    expect(onChange.mock.calls.at(-1)?.[0].platforms?.cursor).toMatchObject({ model: "default" });
    expect(onChange.mock.calls.at(-1)?.[0].platforms?.cursor?.fastMode).toBeUndefined();
  });

  test("does not offer speed on OpenCode", () => {
    renderInAppCommandScope(
      <AgentPlatformPane
        platform="opencode"
        tier={{ platforms: { opencode: { model: "provider/model-a" } } }}
        onChange={() => undefined}
        tiers={{ global: { platforms: { opencode: { model: "provider/model-a" } } } }}
        canInherit={false}
        catalog={{
          claude: [],
          codex: [],
          opencode: [{ id: "provider/model-a", name: "Model A", reasoningEfforts: ["fast"] }],
        }}
      />,
    );

    fireEvent.pointerDown(screen.getByRole("combobox", { name: "OpenCode default model" }));
    expect(screen.queryByRole("group", { name: "Speed mode" }) === null).toBe(true);
  });
});

function setNarrowViewport(): void {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (query: string) => ({
      matches: query === "(max-width: 767px)",
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => true,
    }),
  });
}

function codexCatalog(astraEfforts: string[]): AgentModelCatalog {
  return {
    claude: [],
    opencode: [],
    codex: [
      { id: "astra", name: "Astra", reasoningEfforts: astraEfforts, supportsSpeed: true },
      { id: "nova", name: "Nova", reasoningEfforts: ["high", "persistent"], supportsSpeed: true },
      { id: "sol", name: "Sol", reasoningEfforts: ["high"], supportsSpeed: true },
    ],
  };
}

const savedPersistent: AgentSettingsTier = {
  platforms: { codex: { model: "astra", reasoningEffort: "persistent" } },
};

function reasoningLabels(): (string | undefined)[] {
  return Array.from(
    screen.getByRole("group", { name: "Reasoning" }).querySelectorAll('[role="menuitemradio"]'),
  ).map((item) => item.textContent?.trim());
}

describe("AgentPlatformPane Codex Persistent", () => {
  test("a refresh that drops Persistent stops offering it without rewriting the saved choice", () => {
    const onChange = mock((_tier: AgentSettingsTier) => undefined);
    const pane = (catalog: AgentModelCatalog) => (
      <AgentPlatformPane
        platform="codex"
        tier={savedPersistent}
        onChange={onChange}
        tiers={{ global: savedPersistent }}
        canInherit={false}
        catalog={catalog}
      />
    );
    const view = renderInAppCommandScope(pane(codexCatalog(["high"])));
    const trigger = screen.getByRole("combobox", { name: "Codex default model" });
    expect(trigger.textContent).toContain("Persistent (not offered)");
    expect(document.querySelector('[data-reasoning-unavailable="persistent"]')).toBeTruthy();
    fireEvent.pointerDown(trigger);
    expect(reasoningLabels()).toEqual(["Provider default", "High"]);
    expect(onChange).not.toHaveBeenCalled();
    cleanup();

    // Support restored by a later refresh: the saved level is selected again.
    view.unmount();
    renderInAppCommandScope(pane(codexCatalog(["high", "persistent"])));
    expect(document.querySelector("[data-reasoning-unavailable]") === null).toBe(true);
    fireEvent.pointerDown(screen.getByRole("combobox", { name: "Codex default model" }));
    expect(reasoningLabels()).toEqual(["Provider default", "High", "Persistent"]);
    expect(
      screen.getByRole("menuitemradio", { name: "Persistent" }).getAttribute("aria-checked"),
    ).toBe("true");
    expect(onChange).not.toHaveBeenCalled();
  });

  test("the narrow drill-in does not list a Persistent the model stopped advertising", async () => {
    setNarrowViewport();
    renderInAppCommandScope(
      <AgentPlatformPane
        platform="codex"
        tier={savedPersistent}
        onChange={() => undefined}
        tiers={{ global: savedPersistent }}
        canInherit={false}
        catalog={codexCatalog(["high"])}
      />,
    );
    fireEvent.pointerDown(screen.getByRole("combobox", { name: "Codex default model" }));
    fireEvent.click(document.querySelector<HTMLElement>("[data-native-mobile-reasoning-trigger]")!);
    const choices = await screen.findByRole("group", { name: "Reasoning choices" });
    expect(
      Array.from(choices.querySelectorAll('[role="menuitemradio"]')).map((item) =>
        item.textContent?.trim(),
      ),
    ).toEqual(["Provider default", "High"]);
  });

  test("a model pick goes through withPlatformModel: kept on Nova, cleared on Sol", () => {
    const onChange = mock((_tier: AgentSettingsTier) => undefined);
    renderInAppCommandScope(
      <AgentPlatformPane
        platform="codex"
        tier={savedPersistent}
        onChange={onChange}
        tiers={{ global: savedPersistent }}
        canInherit={false}
        catalog={codexCatalog(["high", "persistent"])}
      />,
    );
    fireEvent.pointerDown(screen.getByRole("combobox", { name: "Codex default model" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: /^Nova/ }));
    expect(onChange.mock.calls.at(-1)?.[0].platforms?.codex).toEqual({
      model: "nova",
      reasoningEffort: "persistent",
    });

    // Picking a model may leave the menu open; reopen it only if it closed.
    if (!screen.queryByRole("menuitemradio", { name: /^Sol/ })) {
      fireEvent.pointerDown(screen.getByRole("combobox", { name: "Codex default model" }));
    }
    fireEvent.click(screen.getByRole("menuitemradio", { name: /^Sol/ }));
    expect(onChange.mock.calls.at(-1)?.[0].platforms?.codex).toEqual({ model: "sol" });
  });
});

describe("AgentPlatformPane default model missing from the catalog", () => {
  const renderPane = (missingModelSignIn?: { providerLabel: string; onShow: () => void }) =>
    renderInAppCommandScope(
      <AgentPlatformPane
        platform="opencode"
        tier={{ platforms: { opencode: { model: "opencode-go/beam" } } }}
        onChange={() => undefined}
        tiers={{ global: {} }}
        canInherit={false}
        catalog={catalog}
        missingModelSignIn={missingModelSignIn}
      />,
    );

  test("names the provider to sign in to and leads to it", () => {
    const onShow = mock(() => undefined);
    renderPane({ providerLabel: "OpenCode Go", onShow });
    const link = screen.getByRole("button", { name: "Sign in to OpenCode Go" });
    expect(link.closest("p")?.textContent).toContain(
      "opencode-go/beam is not in the current catalog, and OpenCode is not signed in to its provider.",
    );
    fireEvent.click(link);
    expect(onShow).toHaveBeenCalledTimes(1);
  });

  test("keeps the plain warning when signing in is not the reason", () => {
    renderPane();
    expect(screen.getByText(/is not in the current catalog\. It is still saved/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Sign in to/ }) === null).toBe(true);
  });
});
