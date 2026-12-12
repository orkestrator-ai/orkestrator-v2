import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, screen } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { useState } from "react";
import * as realAgentModelPicker from "@/components/chat/AgentModelPicker";
import type { AgentModelCatalog } from "@/lib/agent-launch";
import type { AgentSettingsTier } from "@orkestrator/protocol/agent-settings";

const realAgentModelPickerSnapshot = { ...realAgentModelPicker };

mock.module("@/components/chat/AgentModelPicker", () => ({
  AgentModelPicker: (props: React.ComponentProps<typeof realAgentModelPicker.AgentModelPicker>) => (
    <div data-testid={`picker-${props.id}`}>
      <span data-testid={`${props.id} platform`}>{props.selectedPlatform}</span>
      <span data-testid={`${props.id} speed-value`}>{String(props.fastModeEnabled)}</span>
      <span data-testid={`${props.id} speed-available`}>{String(props.fastModeAvailable)}</span>
      <span data-testid={`${props.id} speed-inherit-selected`}>
        {String(props.speedInherit?.selected)}
      </span>
      <span data-testid={`${props.id} speed-inherit-label`}>{props.speedInherit?.label}</span>
      <button
        type="button"
        aria-label={`${props.id} choose Normal`}
        onClick={() => props.onFastModeChange?.(false)}
      >
        Choose Normal
      </button>
      <button
        type="button"
        aria-label={`${props.id} choose Fast`}
        onClick={() => props.onFastModeChange?.(true)}
      >
        Choose Fast
      </button>
      <button
        type="button"
        aria-label={`${props.id} inherit speed`}
        onClick={() => props.onFastModeInherit?.()}
      >
        Inherit speed
      </button>
      <button
        type="button"
        aria-label={`${props.id} choose Codex`}
        onClick={() => props.onPlatformChange?.("codex")}
      >
        Choose Codex
      </button>
      {(["codex-nova", "codex-sol", "claude-fast"] as const).map((id) => (
        <button
          key={id}
          type="button"
          aria-label={`${props.id} pick ${id}`}
          onClick={() =>
            props.onModelSelect?.({
              platform: id.startsWith("claude") ? "claude" : "codex",
              id,
              label: id,
            })
          }
        >
          Pick {id}
        </button>
      ))}
      <span data-testid={`${props.id} reasoning-ids`}>
        {props.reasoningOptions.map((option) => option.id).join(",")}
      </span>
      <span data-testid={`${props.id} reasoning-label`}>{props.selectedReasoningLabel}</span>
    </div>
  ),
}));

const { MultiReviewDefaultsEditor } = await import("./MultiReviewDefaultsEditor");

afterEach(cleanup);
afterAll(() => {
  mock.module("@/components/chat/AgentModelPicker", () => realAgentModelPickerSnapshot);
});

const catalog: AgentModelCatalog = {
  claude: [
    {
      id: "claude-fast",
      name: "Claude Fast",
      reasoningEfforts: [],
      supportsSpeed: true,
    },
  ],
  codex: [
    {
      id: "codex-fast",
      name: "Codex Fast",
      reasoningEfforts: [],
      supportsSpeed: true,
    },
  ],
  opencode: [],
};

function SettingsHarness({
  canInherit,
  onChange,
}: {
  canInherit: boolean;
  onChange: (tier: AgentSettingsTier) => void;
}) {
  const [tier, setTier] = useState<AgentSettingsTier>({});
  const global: AgentSettingsTier = {
    defaultAgent: "claude",
    platforms: {
      claude: { model: "claude-fast", fastMode: true },
      codex: { model: "codex-fast", fastMode: false },
    },
  };

  return (
    <MultiReviewDefaultsEditor
      tier={tier}
      onChange={(next) => {
        setTier(next);
        onChange(next);
      }}
      tiers={canInherit ? { global, repository: tier } : { global: tier }}
      canInherit={canInherit}
      enabledPlatforms={["claude", "codex"]}
      catalog={catalog}
    />
  );
}

describe("MultiReviewDefaultsEditor Fast defaults", () => {
  test("toggles auto-fix and retains it when changing the reviewer count", () => {
    const onChange = mock((_tier: AgentSettingsTier) => undefined);
    renderInAppCommandScope(<SettingsHarness canInherit={false} onChange={onChange} />);
    const checkbox = screen.getByRole("checkbox", { name: "Auto-address findings" });
    expect(checkbox.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(checkbox);
    expect(onChange.mock.calls.at(-1)?.[0].multiReview?.autoFix).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Use one more reviewer" }));
    expect(onChange.mock.calls.at(-1)?.[0].multiReview).toEqual({
      autoFix: true,
      reviewerCount: 3,
    });
    fireEvent.click(screen.getByRole("button", { name: "Use one fewer reviewer" }));
    expect(onChange.mock.calls.at(-1)?.[0].multiReview).toEqual({ autoFix: true });
    fireEvent.click(checkbox);
    expect(onChange.mock.calls.at(-1)?.[0].multiReview?.autoFix).toBe(false);
  });

  test("toggles auto-PR and retains it when changing the reviewer count", () => {
    const onChange = mock((_tier: AgentSettingsTier) => undefined);
    renderInAppCommandScope(<SettingsHarness canInherit={false} onChange={onChange} />);
    const checkbox = screen.getByRole("checkbox", { name: "Auto-PR" });
    expect(checkbox.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(checkbox);
    expect(onChange.mock.calls.at(-1)?.[0].multiReview?.autoPr).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Use one more reviewer" }));
    expect(onChange.mock.calls.at(-1)?.[0].multiReview).toEqual({
      autoPr: true,
      reviewerCount: 3,
    });
    fireEvent.click(checkbox);
    expect(onChange.mock.calls.at(-1)?.[0].multiReview?.autoPr).toBe(false);
  });

  test("shows the edited tier instead of an inherited auto-fix value", () => {
    const onChange = mock((_tier: AgentSettingsTier) => undefined);
    renderInAppCommandScope(
      <MultiReviewDefaultsEditor
        tier={{}}
        onChange={onChange}
        tiers={{ global: { multiReview: { autoFix: true } }, repository: {} }}
        canInherit
        enabledPlatforms={["claude", "codex"]}
        catalog={catalog}
      />,
    );

    const checkbox = screen.getByRole("checkbox", { name: "Auto-address findings" });
    expect(checkbox.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(checkbox);
    expect(onChange.mock.calls.at(-1)?.[0].multiReview?.autoFix).toBe(true);
  });

  test("says build pipelines use the same reviewer count", () => {
    const onChange = mock((_tier: AgentSettingsTier) => undefined);
    renderInAppCommandScope(<SettingsHarness canInherit={false} onChange={onChange} />);

    expect(
      screen.getByText(
        "Choose how many independent reviewers a Multi Review click or a build pipeline starts, the model each one uses and its focus. Reviewer 1 and Reviewer 2 are shared with the Defaults page.",
      ),
    ).toBeTruthy();
  });

  test("labels and clears a repository override as inheritance while retaining parent Fast", () => {
    const onChange = mock((_tier: AgentSettingsTier) => undefined);
    renderInAppCommandScope(<SettingsHarness canInherit onChange={onChange} />);

    expect(screen.getByTestId("multi-review-default-0 speed-inherit-label").textContent).toBe(
      "Inherit",
    );
    expect(screen.getByTestId("multi-review-default-0 speed-inherit-selected").textContent).toBe(
      "true",
    );
    expect(screen.getByTestId("multi-review-default-0 speed-value").textContent).toBe("true");

    fireEvent.click(
      screen.getByRole("button", {
        name: "multi-review-default-0 choose Normal",
      }),
    );
    expect(onChange.mock.calls.at(-1)?.[0].actionDefaults?.review).toEqual({
      platform: "claude",
      fastMode: false,
    });
    expect(onChange.mock.calls.at(-1)?.[0].platforms?.claude?.fastMode).toBeUndefined();
    expect(screen.getByTestId("multi-review-default-0 speed-value").textContent).toBe("false");

    fireEvent.click(
      screen.getByRole("button", {
        name: "multi-review-default-0 inherit speed",
      }),
    );
    expect(onChange.mock.calls.at(-1)?.[0].actionDefaults?.review).toEqual({
      platform: "claude",
    });
    expect(onChange.mock.calls.at(-1)?.[0].platforms?.claude?.fastMode).toBeUndefined();
    expect(screen.getByTestId("multi-review-default-0 speed-value").textContent).toBe("true");
  });

  test("writes Fast onto the selected reviewer only", () => {
    const onChange = mock((_tier: AgentSettingsTier) => undefined);
    renderInAppCommandScope(<SettingsHarness canInherit onChange={onChange} />);

    fireEvent.click(
      screen.getByRole("button", {
        name: "multi-review-default-0 choose Codex",
      }),
    );
    expect(screen.getByTestId("multi-review-default-0 platform").textContent).toBe("codex");
    expect(screen.getByTestId("multi-review-default-0 speed-value").textContent).toBe("false");

    fireEvent.click(
      screen.getByRole("button", {
        name: "multi-review-default-0 choose Fast",
      }),
    );
    expect(onChange.mock.calls.at(-1)?.[0]).toMatchObject({
      actionDefaults: { review: { platform: "codex", fastMode: true } },
    });
    expect(onChange.mock.calls.at(-1)?.[0].platforms?.codex?.fastMode).toBeUndefined();

    fireEvent.click(
      screen.getByRole("button", {
        name: "multi-review-default-1 choose Normal",
      }),
    );
    expect(onChange.mock.calls.at(-1)?.[0].actionDefaults).toEqual({
      review: { platform: "codex", fastMode: true },
      review2: { platform: "codex", fastMode: false },
    });
    expect(screen.getByTestId("multi-review-default-0 speed-value").textContent).toBe("true");
    expect(screen.getByTestId("multi-review-default-1 speed-value").textContent).toBe("false");
  });

  test("keeps the model a reviewer was following when it pins Fast", () => {
    const onChange = mock((_tier: AgentSettingsTier) => undefined);

    function Harness() {
      const [tier, setTier] = useState<AgentSettingsTier>({
        defaultAgent: "claude",
        actionDefaults: {
          review: {
            platform: "claude",
            model: "claude-fast",
            reasoningEffort: "high",
          },
        },
      });
      return (
        <MultiReviewDefaultsEditor
          tier={tier}
          onChange={(next) => {
            setTier(next);
            onChange(next);
          }}
          tiers={{ global: tier }}
          canInherit={false}
          enabledPlatforms={["claude", "codex"]}
          catalog={catalog}
        />
      );
    }

    renderInAppCommandScope(<Harness />);
    // Reviewer 2 follows Review until it stores something of its own. Writing a
    // speed there must not drop the model and reasoning level it was showing.
    fireEvent.click(
      screen.getByRole("button", {
        name: "multi-review-default-1 choose Fast",
      }),
    );

    expect(onChange.mock.calls.at(-1)?.[0].actionDefaults?.review2).toEqual({
      platform: "claude",
      model: "claude-fast",
      reasoningEffort: "high",
      fastMode: true,
    });
    expect(onChange.mock.calls.at(-1)?.[0].actionDefaults?.review).toEqual({
      platform: "claude",
      model: "claude-fast",
      reasoningEffort: "high",
    });
  });

  test("labels the root-tier reset as the provider default", () => {
    renderInAppCommandScope(<SettingsHarness canInherit={false} onChange={() => {}} />);

    expect(screen.getByTestId("multi-review-default-0 speed-inherit-label").textContent).toBe(
      "Provider default",
    );
  });
});

describe("MultiReviewDefaultsEditor focus", () => {
  test("saves a focus per reviewer position, including additional reviewers, as copied text", () => {
    const onChange = mock((_tier: AgentSettingsTier) => undefined);
    const presets = [{ id: "mine", label: "Migrations", instruction: "Check both directions." }];

    function Harness() {
      const [tier, setTier] = useState<AgentSettingsTier>({ multiReview: { reviewerCount: 3 } });
      return (
        <MultiReviewDefaultsEditor
          tier={tier}
          onChange={(next) => {
            setTier(next);
            onChange(next);
          }}
          tiers={{ global: tier }}
          canInherit={false}
          enabledPlatforms={["claude", "codex"]}
          catalog={catalog}
          lensPresets={presets}
        />
      );
    }

    renderInAppCommandScope(<Harness />);
    fireEvent.change(screen.getByRole("combobox", { name: "Reviewer 3 focus" }), {
      target: { value: "preset:mine" },
    });
    expect(onChange.mock.calls.at(-1)?.[0].multiReview?.reviewerLenses).toEqual([
      null,
      null,
      { label: "Migrations", instruction: "Check both directions." },
    ]);
    fireEvent.change(screen.getByRole("combobox", { name: "Reviewer 1 focus" }), {
      target: { value: "custom:" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: "Reviewer 1 focus label" }), {
      target: { value: "Security" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: "Reviewer 1 focus instruction" }), {
      target: { value: "Trace untrusted input." },
    });
    expect(onChange.mock.calls.at(-1)?.[0].multiReview?.reviewerLenses?.[0]).toEqual({
      label: "Security",
      instruction: "Trace untrusted input.",
    });
    // Fewer reviewers drop the positions that no longer exist.
    fireEvent.click(screen.getByRole("button", { name: "Use one fewer reviewer" }));
    expect(onChange.mock.calls.at(-1)?.[0].multiReview).toEqual({
      reviewerLenses: [{ label: "Security", instruction: "Trace untrusted input." }],
    });
    fireEvent.change(screen.getByRole("combobox", { name: "Reviewer 1 focus" }), {
      target: { value: "" },
    });
    expect(onChange.mock.calls.at(-1)?.[0].multiReview?.reviewerLenses).toBeUndefined();
  });
});

describe("MultiReviewDefaultsEditor Codex Persistent", () => {
  const persistentCatalog = (astraEfforts: string[]): AgentModelCatalog => ({
    ...catalog,
    codex: [
      { id: "codex-astra", name: "Codex Astra", reasoningEfforts: astraEfforts },
      { id: "codex-nova", name: "Codex Nova", reasoningEfforts: ["high", "persistent"] },
      { id: "codex-sol", name: "Codex Sol", reasoningEfforts: ["high"] },
    ],
  });
  const persistentReviewer: AgentSettingsTier = {
    defaultAgent: "codex",
    platforms: { codex: { reasoningEffort: "high" } },
    actionDefaults: {
      review: { platform: "codex", model: "codex-astra", reasoningEffort: "persistent" },
    },
  };

  function Harness({
    astraEfforts,
    onChange,
  }: {
    astraEfforts: string[];
    onChange: (tier: AgentSettingsTier) => void;
  }) {
    const [tier, setTier] = useState<AgentSettingsTier>(persistentReviewer);
    return (
      <MultiReviewDefaultsEditor
        tier={tier}
        onChange={(next) => {
          setTier(next);
          onChange(next);
        }}
        tiers={{ global: tier }}
        canInherit={false}
        enabledPlatforms={["claude", "codex"]}
        catalog={persistentCatalog(astraEfforts)}
      />
    );
  }

  test("a reviewer keeps Persistent on a supporting switch and drops it otherwise", () => {
    const onChange = mock((_tier: AgentSettingsTier) => undefined);
    renderInAppCommandScope(<Harness astraEfforts={["high", "persistent"]} onChange={onChange} />);

    fireEvent.click(screen.getByRole("button", { name: "multi-review-default-0 pick codex-nova" }));
    expect(onChange.mock.calls.at(-1)?.[0].actionDefaults?.review).toEqual({
      platform: "codex",
      model: "codex-nova",
      reasoningEffort: "persistent",
    });

    fireEvent.click(screen.getByRole("button", { name: "multi-review-default-0 pick codex-sol" }));
    expect(onChange.mock.calls.at(-1)?.[0].actionDefaults?.review).toEqual({
      platform: "codex",
      model: "codex-sol",
    });
  });

  test("a reviewer drops Persistent when it moves to another provider", () => {
    const onChange = mock((_tier: AgentSettingsTier) => undefined);
    renderInAppCommandScope(<Harness astraEfforts={["high", "persistent"]} onChange={onChange} />);
    fireEvent.click(
      screen.getByRole("button", { name: "multi-review-default-0 pick claude-fast" }),
    );
    expect(onChange.mock.calls.at(-1)?.[0].actionDefaults?.review).toEqual({
      platform: "claude",
      model: "claude-fast",
    });
  });

  test("a reviewer whose model stopped advertising Persistent reports it instead of offering it", () => {
    const onChange = mock((_tier: AgentSettingsTier) => undefined);
    renderInAppCommandScope(<Harness astraEfforts={["high"]} onChange={onChange} />);
    expect(screen.getByTestId("multi-review-default-0 reasoning-ids").textContent).toBe(
      "__inherit__,high",
    );
    expect(screen.getByTestId("multi-review-default-0 reasoning-label").textContent).toBe(
      "Persistent (not offered)",
    );
    expect(document.querySelector('[data-reasoning-unavailable="persistent"]')).toBeTruthy();
    expect(onChange).not.toHaveBeenCalled();
  });
});
