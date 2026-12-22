import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { configStore } from "@/stores/configStore";
import type { ActionDefaults } from "../../../packages/protocol/src/action-defaults";
import { installControlledTimeout } from "../../helpers/controlled-timeout";
import { appCommandStore } from "../../../apps/web/src/test/app-command-store";

// As the backend does, merge the changed keys onto the current settings.
const mockPatchGlobalConfig = mock(async (patch: Record<string, unknown>, _options?: unknown) => ({
  version: "1.0",
  global: { ...appCommandStore(configStore).getState().config.global, ...patch },
  repositories: {},
}));
const mockGetLogDirectory = mock(async () => null);
const actualBackend = await import("../../../apps/web/src/lib/backend");

mock.module("@/lib/backend", () => ({
  ...actualBackend,
  patchGlobalConfig: mockPatchGlobalConfig,
  getLogDirectory: mockGetLogDirectory,
}));

const { GlobalSettings } = await import("../../../apps/web/src/components/settings/GlobalSettings");

function savedActionDefaults(): ActionDefaults {
  const call = mockPatchGlobalConfig.mock.calls.at(-1)?.[0] as
    { agentSettings?: { actionDefaults?: ActionDefaults } } | undefined;
  return call?.agentSettings?.actionDefaults ?? {};
}

function savedAgentSettings() {
  const call = mockPatchGlobalConfig.mock.calls.at(-1)?.[0] as
    { agentSettings?: Record<string, unknown> } | undefined;
  return call?.agentSettings;
}

function openPicker(action: string) {
  fireEvent.pointerDown(
    screen.getByRole("combobox", { name: `${action} default agent, model and reasoning` }),
  );
}

let autoSaveClock: ReturnType<typeof installControlledTimeout>;

async function flushAutoSave() {
  await act(async () => {
    await Promise.resolve();
    autoSaveClock.advance();
    await Promise.resolve();
  });
}

describe("GlobalSettings defaults section", () => {
  beforeEach(() => {
    autoSaveClock = installControlledTimeout(400, { label: "GlobalSettings auto-save debounce" });
    cleanup();
    mockPatchGlobalConfig.mockClear();
    mockGetLogDirectory.mockClear();
    window.orkestratorGateway = { enabled: true };

    appCommandStore(configStore).setState({
      config: {
        version: "1.0",
        global: {
          containerResources: { cpuCores: 2, memoryGb: 4 },
          envFilePatterns: [],
          allowedDomains: [],
          enabledAgentPlatforms: ["claude", "codex"],
          agentSettings: {
            defaultAgent: "claude",
            platforms: {
              claude: { mode: "terminal", model: "claude-sonnet-5", claudeNativeBackend: "sdk" },
              codex: { mode: "native", model: "gpt-6.1-sol", reasoningEffort: "medium" },
              opencode: { mode: "terminal", model: "opencode/grok-code" },
            },
          },
          codexMaxConcurrentThreads: 5,
          terminalAppearance: {
            fontFamily: "Fira Code",
            fontSize: 14,
            backgroundColor: "#000000",
          },
          terminalScrollback: 5000,
          webClientEnabled: true,
        },
        repositories: {},
      },
      isLoading: false,
      error: null,
    });
  });

  afterEach(() => {
    cleanup();
    autoSaveClock.restore();
    window.orkestratorGateway = undefined;
  });

  test("offers a picker per action, all on the app default until configured", () => {
    renderInAppCommandScope(<GlobalSettings activeSection="defaults" />);

    expect(screen.getByText("Default build model")).toBeTruthy();
    expect(screen.queryByText("New environments") === null).toBe(true);
    for (const action of [
      "Review",
      "Review 2",
      "Address review findings",
      "PR",
      "Resolve",
      "Push",
    ]) {
      const picker = screen.getByRole("combobox", {
        name: `${action} default agent, model and reasoning`,
      });
      expect(picker.textContent).toContain("App default");
    }
  });

  test("an edit to a legacy New environments choice is saved without the legacy entry", async () => {
    // An older node can still send the former New environments entry. The
    // pane shows it as the build default; a save must consume it, or the next
    // migrated read would put Codex back over the user's edit.
    const state = appCommandStore(configStore).getState();
    appCommandStore(configStore).setState({
      config: {
        ...state.config,
        global: {
          ...state.config.global,
          agentSettings: {
            ...state.config.global.agentSettings,
            defaultAgent: "claude",
            actionDefaults: { newProject: { platform: "codex", model: "gpt-6.1-sol" } },
          },
        },
      },
    });
    renderInAppCommandScope(<GlobalSettings activeSection="defaults" />);

    const agents = screen.getByRole("radiogroup", { name: "Default agent" });
    expect(within(agents).getByRole("radio", { name: "Codex" }).getAttribute("aria-checked")).toBe(
      "true",
    );
    fireEvent.click(within(agents).getByRole("radio", { name: "Claude Code" }));

    await flushAutoSave();
    await waitFor(() => expect(mockPatchGlobalConfig).toHaveBeenCalledTimes(1));
    const saved = savedAgentSettings() as {
      defaultAgent?: string;
      actionDefaults?: ActionDefaults;
      platforms?: Record<string, { model?: string }>;
    };
    expect(saved.defaultAgent).toBe("claude");
    expect(saved.actionDefaults?.newProject).toBeUndefined();
    expect(saved.platforms?.codex?.model).toBe("gpt-6.1-sol");
  });

  test("saves the chosen platform and model for an action", async () => {
    renderInAppCommandScope(<GlobalSettings activeSection="defaults" />);

    openPicker("Review");
    fireEvent.click(screen.getByRole("menuitemradio", { name: /^Haiku/ }));
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });

    expect(
      screen.getByRole("combobox", { name: "Review default agent, model and reasoning" })
        .textContent,
    ).toContain("Haiku");

    await flushAutoSave();

    await waitFor(() => expect(mockPatchGlobalConfig).toHaveBeenCalledTimes(1));
    expect(savedActionDefaults()).toEqual({
      review: { platform: "claude", model: "haiku" },
    });
  });

  test("edits and clears the new Multi Review defaults independently", async () => {
    renderInAppCommandScope(<GlobalSettings activeSection="defaults" />);

    openPicker("Review 2");
    fireEvent.click(screen.getByRole("button", { name: "codex models" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: /^GPT-6\.1-Sol/ }));
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    openPicker("Address review findings");
    fireEvent.click(screen.getByRole("menuitemradio", { name: /^Haiku/ }));
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });

    await flushAutoSave();
    await waitFor(() =>
      expect(savedActionDefaults()).toEqual({
        review2: { platform: "codex", model: "gpt-6.1-sol" },
        addressFindings: { platform: "claude", model: "haiku" },
      }),
    );

    mockPatchGlobalConfig.mockClear();
    const review2Picker = screen.getByRole("combobox", {
      name: "Review 2 default agent, model and reasoning",
    });
    fireEvent.click(within(review2Picker.parentElement!).getByRole("button", { name: "Clear" }));
    await flushAutoSave();

    await waitFor(() =>
      expect(savedActionDefaults()).toEqual({
        addressFindings: { platform: "claude", model: "haiku" },
      }),
    );
  });

  test("switching provider on the rail drops the previous provider's model", async () => {
    renderInAppCommandScope(<GlobalSettings activeSection="defaults" />);

    openPicker("PR");
    fireEvent.click(screen.getByRole("menuitemradio", { name: /^Haiku/ }));
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    openPicker("PR");
    fireEvent.click(screen.getByRole("button", { name: "codex models" }));
    fireEvent.keyDown(document.body, { key: "Escape" });

    await flushAutoSave();

    await waitFor(() => expect(mockPatchGlobalConfig).toHaveBeenCalledTimes(1));
    // Claude's `haiku` is meaningless to Codex, so the platform switch must
    // fall back to Codex's own default model rather than carry it across.
    expect(savedActionDefaults()).toEqual({ pr: { platform: "codex" } });
  });

  test("uses unsaved platform changes when configuring defaults before one combined save", async () => {
    const view = renderInAppCommandScope(<GlobalSettings activeSection="platforms" />);

    // Platform changes live in GlobalSettings until the shared Save button is
    // pressed. The Defaults pane must consume that same draft rather than the
    // older config-store snapshot.
    fireEvent.click(screen.getByRole("switch", { name: "Claude Code" }));
    view.rerender(<GlobalSettings activeSection="defaults" />);

    openPicker("Review");
    expect(screen.queryByRole("button", { name: "claude models" }) === null).toBe(true);
    expect(screen.getByRole("button", { name: "codex models" })).toBeTruthy();
    fireEvent.click(screen.getByRole("menuitemradio", { name: /^GPT-6\.1-Sol/ }));
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });

    await flushAutoSave();

    await waitFor(() =>
      expect(mockPatchGlobalConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          enabledAgentPlatforms: ["codex"],
          agentSettings: expect.objectContaining({
            defaultAgent: "codex",
            actionDefaults: { review: { platform: "codex", model: "gpt-6.1-sol" } },
          }),
        }),
        expect.objectContaining({ unset: [] }),
      ),
    );
  });

  test("clears a configured default back to the app default", async () => {
    appCommandStore(configStore).setState((state) => ({
      ...state,
      config: {
        ...state.config,
        global: {
          ...state.config.global,
          agentSettings: {
            ...state.config.global.agentSettings,
            actionDefaults: { push: { platform: "codex", model: "gpt-6.1-sol" } },
          },
        },
      },
    }));
    renderInAppCommandScope(<GlobalSettings activeSection="defaults" />);

    const picker = screen.getByRole("combobox", {
      name: "Push default agent, model and reasoning",
    });
    expect(picker.textContent).not.toContain("App default");

    fireEvent.click(within(picker.parentElement!).getByRole("button", { name: "Clear" }));
    expect(
      screen.getByRole("combobox", { name: "Push default agent, model and reasoning" }).textContent,
    ).toContain("App default");

    await flushAutoSave();

    await waitFor(() => expect(mockPatchGlobalConfig).toHaveBeenCalledTimes(1));
    expect(savedActionDefaults()).toEqual({});
  });

  test("keeps unsaved edits when the picker's favorite star writes to the store", async () => {
    renderInAppCommandScope(<GlobalSettings activeSection="defaults" />);

    openPicker("Review");
    fireEvent.click(screen.getByRole("menuitemradio", { name: /^Haiku/ }));
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });

    // The star persists `favoriteModels` optimistically, replacing
    // `config.global` while this form is dirty. The form must not treat that
    // as a reload and reset the selection the user just made.
    openPicker("Review");
    fireEvent.click(screen.getByRole("button", { name: /^Add Haiku.* to favorites$/ }));
    fireEvent.keyDown(document.body, { key: "Escape" });

    await waitFor(() => expect(mockPatchGlobalConfig).toHaveBeenCalled());
    expect(
      screen.getByRole("combobox", { name: "Review default agent, model and reasoning" })
        .textContent,
    ).toContain("Haiku");

    await flushAutoSave();

    await waitFor(() =>
      expect(savedActionDefaults()).toEqual({
        review: { platform: "claude", model: "haiku" },
      }),
    );
  });

  test("re-syncs the form when the stored defaults actually change", async () => {
    renderInAppCommandScope(<GlobalSettings activeSection="defaults" />);

    openPicker("Review");
    fireEvent.click(screen.getByRole("menuitemradio", { name: /^Haiku/ }));
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });

    // The other half of the guard above: a write that does change a value this
    // form owns is a genuine reload and must win over the local edit, or the
    // form would keep showing state the backend has already replaced.
    appCommandStore(configStore).setState((state) => ({
      ...state,
      config: {
        ...state.config,
        global: {
          ...state.config.global,
          agentSettings: {
            ...state.config.global.agentSettings,
            actionDefaults: { review: { platform: "codex", model: "gpt-6.1-sol" } },
          },
        },
      },
    }));

    await waitFor(() =>
      expect(
        screen.getByRole("combobox", { name: "Review default agent, model and reasoning" })
          .textContent,
      ).toContain("GPT-6.1-Sol"),
    );
  });

  test("sets and clears an action's reasoning level", async () => {
    renderInAppCommandScope(<GlobalSettings activeSection="defaults" />);

    // The picker opens on the app default platform, so reach Codex's catalog
    // through the rail before choosing one of its models.
    openPicker("Resolve");
    fireEvent.click(screen.getByRole("button", { name: "codex models" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: /^GPT-6\.1-Sol/ }));
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    openPicker("Resolve");
    fireEvent.click(screen.getByRole("menuitemradio", { name: "High" }));
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });

    await flushAutoSave();
    await waitFor(() =>
      expect(savedActionDefaults()).toEqual({
        resolve: { platform: "codex", model: "gpt-6.1-sol", reasoningEffort: "high" },
      }),
    );

    // Back to "Default" means the model's own level, which is an absent value
    // rather than a stored "default" string.
    mockPatchGlobalConfig.mockClear();
    openPicker("Resolve");
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Default" }));
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await flushAutoSave();

    await waitFor(() =>
      expect(savedActionDefaults()).toEqual({
        resolve: { platform: "codex", model: "gpt-6.1-sol" },
      }),
    );
  });

  test("warns about a saved model the current catalog no longer lists", () => {
    appCommandStore(configStore).setState((state) => ({
      ...state,
      config: {
        ...state.config,
        global: {
          ...state.config.global,
          agentSettings: {
            ...state.config.global.agentSettings,
            actionDefaults: { review: { platform: "claude", model: "retired-model" } },
          },
        },
      },
    }));
    renderInAppCommandScope(<GlobalSettings activeSection="defaults" />);

    // The value is kept and sent as-is rather than quietly rewritten, so the
    // pane has to say why it is not showing a catalog entry.
    expect(screen.getByText(/retired-model is not in the current catalog/)).toBeTruthy();
  });

  test("never offers OpenCode's placeholder model as a durable default", async () => {
    appCommandStore(configStore).setState((state) => ({
      ...state,
      config: {
        ...state.config,
        global: {
          ...state.config.global,
          enabledAgentPlatforms: ["claude", "codex", "opencode"],
        },
      },
    }));
    renderInAppCommandScope(<GlobalSettings activeSection="defaults" />);

    openPicker("Push");
    fireEvent.click(screen.getByRole("button", { name: "opencode models" }));

    // With no cached OpenCode catalog the builder synthesises a single
    // `default` entry. No OpenCode server knows that id, so the pane must not
    // offer it; selecting the platform alone already means its own default.
    expect(screen.queryByRole("menuitemradio", { name: /^Default/ }) === null).toBe(true);
    fireEvent.keyDown(document.body, { key: "Escape" });

    await flushAutoSave();
    await waitFor(() =>
      expect(savedActionDefaults()).toEqual({
        push: { platform: "opencode" },
      }),
    );
  });

  test("a save from another section does not resend saved defaults", async () => {
    const stored: ActionDefaults = { review: { platform: "codex", reasoningEffort: "xhigh" } };
    appCommandStore(configStore).setState((state) => ({
      ...state,
      config: {
        ...state.config,
        global: {
          ...state.config.global,
          agentSettings: { ...state.config.global.agentSettings, actionDefaults: stored },
        },
      },
    }));
    renderInAppCommandScope(<GlobalSettings activeSection="review" />);

    // Only the changed field travels; the backend merges it onto its own
    // copy, so another window's newer defaults cannot be overwritten from here.
    fireEvent.change(screen.getByLabelText("Review instruction"), {
      target: { value: "Focus on release blockers." },
    });
    await flushAutoSave();

    await waitFor(() => expect(mockPatchGlobalConfig).toHaveBeenCalledTimes(1));
    expect(mockPatchGlobalConfig.mock.calls.at(-1)?.[0]).toEqual({
      reviewInstruction: "Focus on release blockers.",
    });
    expect(
      appCommandStore(configStore).getState().config.global.agentSettings?.actionDefaults,
    ).toEqual(stored);
  });

  test("an unrelated global save does not resend notification preferences", async () => {
    appCommandStore(configStore).setState((state) => ({
      ...state,
      config: {
        ...state.config,
        global: {
          ...state.config.global,
          notificationSounds: {
            agentStopped: false,
            prMerged: true,
            coordinatorReport: false,
            agentQuestion: false,
            questionDesktopNotification: true,
            failureDesktopNotification: true,
            finishedDesktopNotification: false,
          },
        },
      },
    }));
    renderInAppCommandScope(<GlobalSettings activeSection="review" />);

    fireEvent.change(screen.getByLabelText("Review instruction"), {
      target: { value: "Preserve unrelated preferences." },
    });
    await flushAutoSave();

    await waitFor(() => expect(mockPatchGlobalConfig).toHaveBeenCalledTimes(1));
    expect(mockPatchGlobalConfig.mock.calls.at(-1)?.[0]).toEqual({
      reviewInstruction: "Preserve unrelated preferences.",
    });
    expect(appCommandStore(configStore).getState().config.global.notificationSounds).toEqual({
      agentStopped: false,
      prMerged: true,
      coordinatorReport: false,
      agentQuestion: false,
      questionDesktopNotification: true,
      failureDesktopNotification: true,
      finishedDesktopNotification: false,
    });
  });

  test("edits a two-column variable reviewer list shared with Defaults", async () => {
    const view = renderInAppCommandScope(<GlobalSettings activeSection="review" />);

    const grid = screen.getByRole("group", { name: "Default Multi Review models" });
    expect(grid.className).toContain("sm:grid-cols-2");
    expect(grid.querySelectorAll("[data-multi-review-default-row]")).toHaveLength(2);

    fireEvent.pointerDown(
      screen.getByRole("combobox", {
        name: "Reviewer 1 default agent, model and reasoning",
      }),
    );
    fireEvent.click(screen.getByRole("menuitemradio", { name: /^Haiku/ }));
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });

    fireEvent.click(screen.getByRole("button", { name: "Use one more reviewer" }));
    expect(grid.querySelectorAll("[data-multi-review-default-row]")).toHaveLength(3);
    fireEvent.pointerDown(
      screen.getByRole("combobox", {
        name: "Reviewer 3 default agent, model and reasoning",
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "codex models" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: /^GPT-6\.1-Sol/ }));
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });

    await flushAutoSave();
    await waitFor(() => expect(mockPatchGlobalConfig).toHaveBeenCalledTimes(1));
    expect(savedAgentSettings()).toMatchObject({
      actionDefaults: { review: { platform: "claude", model: "haiku" } },
      multiReview: {
        reviewerCount: 3,
        additionalReviewers: [{ platform: "codex", model: "gpt-6.1-sol" }],
      },
    });

    view.rerender(<GlobalSettings activeSection="defaults" />);
    expect(
      screen.getByRole("combobox", { name: "Review default agent, model and reasoning" })
        .textContent,
    ).toContain("Haiku");
  });

  test("shows unset secondary reviewers as following the resolved Review default", () => {
    appCommandStore(configStore).setState((state) => ({
      ...state,
      config: {
        ...state.config,
        global: {
          ...state.config.global,
          agentSettings: {
            ...state.config.global.agentSettings,
            defaultAgent: "codex",
            actionDefaults: {
              review: { platform: "claude", model: "haiku", reasoningEffort: "high" },
            },
            multiReview: { reviewerCount: 3 },
          },
        },
      },
    }));

    renderInAppCommandScope(<GlobalSettings activeSection="review" />);

    expect(
      screen.getByRole("combobox", {
        name: "Reviewer 1 default agent, model and reasoning",
      }).textContent,
    ).toContain("Claude Code · Haiku");
    for (const reviewer of [2, 3]) {
      const label = screen.getByRole("combobox", {
        name: `Reviewer ${reviewer} default agent, model and reasoning`,
      }).textContent;
      expect(label).toContain("Follows review — Claude");
      expect(label).toContain("Haiku");
      expect(label).toContain("High");
    }
  });

  test("decreasing to two reviewers discards trailing defaults and removes multiReview", async () => {
    appCommandStore(configStore).setState((state) => ({
      ...state,
      config: {
        ...state.config,
        global: {
          ...state.config.global,
          agentSettings: {
            ...state.config.global.agentSettings,
            multiReview: {
              reviewerCount: 3,
              additionalReviewers: [{ platform: "codex", model: "gpt-6.1-sol" }],
            },
          },
        },
      },
    }));
    renderInAppCommandScope(<GlobalSettings activeSection="review" />);

    fireEvent.click(screen.getByRole("button", { name: "Use one fewer reviewer" }));
    expect(
      screen
        .getByRole("group", { name: "Default Multi Review models" })
        .querySelectorAll("[data-multi-review-default-row]"),
    ).toHaveLength(2);
    await flushAutoSave();

    await waitFor(() => expect(mockPatchGlobalConfig).toHaveBeenCalledTimes(1));
    expect(savedAgentSettings()?.multiReview).toBeUndefined();
  });

  test("resetting a middle reviewer preserves later reviewer positions", async () => {
    appCommandStore(configStore).setState((state) => ({
      ...state,
      config: {
        ...state.config,
        global: {
          ...state.config.global,
          agentSettings: {
            ...state.config.global.agentSettings,
            multiReview: {
              reviewerCount: 4,
              additionalReviewers: [
                { platform: "codex", model: "gpt-6.1-sol" },
                { platform: "claude", model: "haiku" },
              ],
            },
          },
        },
      },
    }));
    renderInAppCommandScope(<GlobalSettings activeSection="review" />);

    const rows = screen
      .getByRole("group", { name: "Default Multi Review models" })
      .querySelectorAll<HTMLElement>("[data-multi-review-default-row]");
    fireEvent.click(within(rows[2]!).getByRole("button", { name: "Reset model" }));
    await flushAutoSave();

    await waitFor(() => expect(mockPatchGlobalConfig).toHaveBeenCalledTimes(1));
    expect(savedAgentSettings()?.multiReview).toEqual({
      reviewerCount: 4,
      additionalReviewers: [null, { platform: "claude", model: "haiku" }],
    });
  });

  test("resetting the only additional reviewer trims the trailing null", async () => {
    appCommandStore(configStore).setState((state) => ({
      ...state,
      config: {
        ...state.config,
        global: {
          ...state.config.global,
          agentSettings: {
            ...state.config.global.agentSettings,
            multiReview: {
              reviewerCount: 3,
              additionalReviewers: [{ platform: "codex", model: "gpt-6.1-sol" }],
            },
          },
        },
      },
    }));
    renderInAppCommandScope(<GlobalSettings activeSection="review" />);

    const rows = screen
      .getByRole("group", { name: "Default Multi Review models" })
      .querySelectorAll<HTMLElement>("[data-multi-review-default-row]");
    fireEvent.click(within(rows[2]!).getByRole("button", { name: "Reset model" }));
    await flushAutoSave();

    await waitFor(() => expect(mockPatchGlobalConfig).toHaveBeenCalledTimes(1));
    expect(savedAgentSettings()?.multiReview).toEqual({ reviewerCount: 3 });
  });

  test("disables the reviewer-count controls at both bounds", () => {
    appCommandStore(configStore).setState((state) => ({
      ...state,
      config: {
        ...state.config,
        global: {
          ...state.config.global,
          agentSettings: {
            ...state.config.global.agentSettings,
            multiReview: { reviewerCount: 1 },
          },
        },
      },
    }));
    const view = renderInAppCommandScope(<GlobalSettings activeSection="review" />);
    expect(
      (screen.getByRole("button", { name: "Use one fewer reviewer" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);

    view.unmount();
    appCommandStore(configStore).setState((state) => ({
      ...state,
      config: {
        ...state.config,
        global: {
          ...state.config.global,
          agentSettings: {
            ...state.config.global.agentSettings,
            multiReview: { reviewerCount: 32 },
          },
        },
      },
    }));
    renderInAppCommandScope(<GlobalSettings activeSection="review" />);
    expect(
      (screen.getByRole("button", { name: "Use one more reviewer" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });
});
