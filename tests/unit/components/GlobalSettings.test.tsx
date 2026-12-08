import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { captureLogs } from "@orkestrator/protocol/testing/log-capture";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { configStore } from "@/stores/configStore";
import { projectStore } from "@/stores/projectStore";
import { uiStore } from "@/stores/uiStore";
import { PLATFORM_ICON_CLASS } from "@/components/icons/AgentIcons";
import { AGENT_PLATFORMS } from "@orkestrator/protocol/agent-platforms";
import { mockWriteText } from "../../mocks/clipboard";
import {
  REVIEW_INSTRUCTION_MAX_LENGTH,
  REVIEW_INSTRUCTION_RECOMMENDED_LENGTH,
} from "../../../packages/protocol/src/review-prompt";
import { MAX_OPENCODE_MODEL_PROVIDERS } from "../../../packages/protocol/src/native-agent";
import { mockToastError, mockToastSuccess } from "../../mocks/sonner";
import { BUNDLED_APP_VERSION } from "@/lib/app-version";
import { installControlledTimeout } from "../../helpers/controlled-timeout";
import type { AgentAccountsSnapshot } from "../../../packages/protocol/src/agent-accounts";
import type { PlanUsageSnapshot } from "../../../packages/protocol/src/plan-usage";
import type {
  DomainTestResult,
  GatewayTokenSettings,
  GlobalConfig,
  WebClientStatus,
} from "@/types";
import { appCommandStore } from "../../../apps/web/src/test/app-command-store";

// What a save with nothing to clear sends beside its patch; toHaveBeenCalledWith
// ignores the undefined `machine`, and any cleared key or machine would fail it.
const SAVE_OPTIONS = { unset: [], machine: undefined };

// As the backend does, merge the changed keys onto the current settings.
const mockPatchGlobalConfig = mock(
  async (patch: Record<string, unknown>, options?: { unset?: string[] }) => {
    const global = { ...appCommandStore(configStore).getState().config.global, ...patch } as Record<
      string,
      unknown
    >;
    for (const key of options?.unset ?? []) delete global[key];
    return { version: "1.0", global, repositories: {} };
  },
);

const mockSetGitHubToken = mock(async (token: string | null) => ({
  version: "1.0",
  global: {
    ...appCommandStore(configStore).getState().config.global,
    githubTokenConfigured: token !== null,
  },
  repositories: {},
}));
const mockSetCursorApiKey = mock(async (apiKey: string | null) => ({
  version: "1.0",
  global: {
    ...appCommandStore(configStore).getState().config.global,
    cursorApiKeyConfigured: apiKey !== null,
  },
  repositories: {},
}));
const mockSetAnthropicApiKey = mock(async (apiKey: string | null) => ({
  version: "1.0",
  global: {
    ...appCommandStore(configStore).getState().config.global,
    anthropicApiKeyConfigured: apiKey !== null,
  },
  repositories: {},
}));
const mockSetOpenCodeZenApiKey = mock(async (apiKey: string | null) => ({
  version: "1.0",
  global: {
    ...appCommandStore(configStore).getState().config.global,
    openCodeZenApiKeyConfigured: apiKey !== null,
  },
  repositories: {},
}));
const mockGetPlanUsage = mock(async (platform: string, _options?: { force?: boolean }) => ({
  platform,
  status: "unavailable" as const,
  windows: [],
  message: "Add an OpenCode Zen API key below to see your plan usage.",
  fetchedAt: "2026-09-11T18:32:00.000Z",
}));
const mockListAgentAccounts = mock(async (): Promise<AgentAccountsSnapshot> => ({
  active: { claude: "default", codex: "default" },
  accounts: (["claude", "codex"] as const).map((platform) => ({
    id: "default",
    platform,
    label: "Host login",
    isDefault: true,
    isActive: true,
    signedIn: true,
    identity: {},
  })),
}));
const mockGetAgentAccountUsage = mock(
  async (
    platform: "claude" | "codex",
    _accountId: string,
    _options?: { force?: boolean },
    _machine?: string | null,
  ): Promise<PlanUsageSnapshot> => ({
    platform,
    status: "ok",
    windows: [{ window: "five_hour", label: "5-hour limit", usedPercent: 40 }],
    fetchedAt: "2026-09-30T10:00:00.000Z",
  }),
);
const mockGetAgentSignInStatus = mock(
  async (
    _platform: string,
  ): Promise<import("@orkestrator/protocol/native-agent").NativeAgentAuthStatus> => ({
    state: "signed-in",
  }),
);
const mockSetActiveAgentAccount = mock(
  async (_platform: string, _id: string): Promise<AgentAccountsSnapshot> => mockListAgentAccounts(),
);
const mockRenameAgentAccount = mock(
  async (_platform: string, _id: string, _label: string): Promise<AgentAccountsSnapshot> =>
    mockListAgentAccounts(),
);
const mockRemoveAgentAccount = mock(
  async (_platform: string, _id: string): Promise<AgentAccountsSnapshot> => mockListAgentAccounts(),
);
const mockCursorSdkLoginStatus = mock(async () => ({
  state: "idle" as const,
  auth: { authenticated: false, source: "none" as const },
}));
const mockGetAgentAccountLogin = mock(async () => ({ state: "idle" as const }));
const mockGetLogDirectory = mock(async (): Promise<string | null> => null);
const mockGetLogStorageStats = mock(async () => ({ totalBytes: 1536, fileCount: 2 }));
const mockCleanupLogs = mock(async () => ({ totalBytes: 0, fileCount: 0 }));
const mockGetAppVersion = mock(async () => "2.15.1");
const mockPropagateGithubCredentialsToContainers = mock(
  async (): Promise<{ updated: string[]; failed: [string, string][] }> => ({
    updated: [],
    failed: [],
  }),
);
const mockGetWebClientStatus = mock(async (): Promise<WebClientStatus> => ({
  enabled: true,
  running: true,
  url: "http://100.88.12.3:34121/",
  error: null,
  resetAvailable: false,
}));
const mockSetWebClientEnabled = mock(async (enabled: boolean): Promise<WebClientStatus> => ({
  enabled,
  running: enabled,
  url: enabled ? "http://100.88.12.3:34121/" : null,
  error: null,
  resetAvailable: false,
}));
const mockResetWebClientServe = mock(async (): Promise<WebClientStatus> => ({
  enabled: true,
  running: true,
  url: "https://workstation.example.ts.net/",
  error: null,
  resetAvailable: false,
}));
const mockGetGatewayTokenSettings = mock(async (): Promise<GatewayTokenSettings> => ({
  token: "gateway-token-123456",
  editable: true,
  source: "file",
}));
const mockSetGatewayToken = mock(async (token: string): Promise<GatewayTokenSettings> => ({
  token: token.trim(),
  editable: true,
  source: "file",
}));
const mockOpenInBrowser = mock(async () => undefined);
const mockTestDomainResolution = mock(
  async (_domains: string[]): Promise<DomainTestResult[]> => [],
);
const mockRevealInFileManager = mock(async (_path: string) => {});
const mockGetCachedOpenCodeModelCatalog = mock(async (_projectId: string) => null);
const mockRefreshHostAgentModelCatalog = mock(async (agent: string, _projectId?: string) => ({
  agent,
  modelCount: 2,
}));
const mockGetAgentModelCatalogCache = mock(async () => ({}));
const actualBackend = await import("../../../apps/web/src/lib/backend");

mock.module("@/lib/backend", () => ({
  ...actualBackend,
  patchGlobalConfig: mockPatchGlobalConfig,
  setGitHubToken: mockSetGitHubToken,
  setCursorApiKey: mockSetCursorApiKey,
  setAnthropicApiKey: mockSetAnthropicApiKey,
  setOpenCodeZenApiKey: mockSetOpenCodeZenApiKey,
  getPlanUsage: mockGetPlanUsage,
  listAgentAccounts: mockListAgentAccounts,
  getAgentSignInStatus: mockGetAgentSignInStatus,
  setActiveAgentAccount: mockSetActiveAgentAccount,
  renameAgentAccount: mockRenameAgentAccount,
  removeAgentAccount: mockRemoveAgentAccount,
  cursorSdkLoginStatus: mockCursorSdkLoginStatus,
  getAgentAccountUsage: mockGetAgentAccountUsage,
  getAgentAccountLogin: mockGetAgentAccountLogin,
  getLogDirectory: mockGetLogDirectory,
  getLogStorageStats: mockGetLogStorageStats,
  cleanupLogs: mockCleanupLogs,
  getAppVersion: mockGetAppVersion,
  propagateGithubCredentialsToContainers: mockPropagateGithubCredentialsToContainers,
  getWebClientStatus: mockGetWebClientStatus,
  setWebClientEnabled: mockSetWebClientEnabled,
  resetWebClientServe: mockResetWebClientServe,
  getGatewayTokenSettings: mockGetGatewayTokenSettings,
  setGatewayToken: mockSetGatewayToken,
  openInBrowser: mockOpenInBrowser,
  testDomainResolution: mockTestDomainResolution,
  revealInFileManager: mockRevealInFileManager,
  getCachedOpenCodeModelCatalog: mockGetCachedOpenCodeModelCatalog,
  refreshHostAgentModelCatalog: mockRefreshHostAgentModelCatalog,
  getAgentModelCatalogCache: mockGetAgentModelCatalogCache,
}));

const { GlobalSettings } = await import("../../../apps/web/src/components/settings/GlobalSettings");

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((promiseResolve, promiseReject) => {
    resolve = promiseResolve;
    reject = promiseReject;
  });
  return { promise, resolve, reject };
}

let autoSaveClock: ReturnType<typeof installControlledTimeout>;

async function chooseContainerCredential(name: string) {
  const select = screen.getByRole("combobox", { name: "GitHub access for containers" });
  fireEvent.keyDown(select, { key: "ArrowDown" });
  await screen.findByRole("listbox");
  const option = screen.getByRole("option", { name });
  fireEvent.pointerDown(option, { pointerType: "mouse" });
  fireEvent.pointerUp(option, { pointerType: "mouse" });
  await waitFor(() => expect(select.textContent).toContain(name));
}

async function flushAutoSave() {
  await act(async () => {
    await Promise.resolve();
    autoSaveClock.advance();
    await Promise.resolve();
  });
}

describe("GlobalSettings", () => {
  const setSavedCodexMaxConcurrentThreads = (value: number) => {
    appCommandStore(configStore).setState((state) => ({
      ...state,
      config: {
        ...state.config,
        global: {
          ...state.config.global,
          codexMaxConcurrentThreads: value,
        },
      },
    }));
  };

  beforeEach(() => {
    autoSaveClock = installControlledTimeout(400, { label: "GlobalSettings auto-save debounce" });
    cleanup();
    mockPatchGlobalConfig.mockClear();
    mockSetGitHubToken.mockClear();
    mockSetCursorApiKey.mockClear();
    mockSetAnthropicApiKey.mockClear();
    mockSetOpenCodeZenApiKey.mockClear();
    mockGetPlanUsage.mockClear();
    mockListAgentAccounts.mockReset();
    mockListAgentAccounts.mockImplementation(async () => ({
      active: { claude: "default", codex: "default" },
      accounts: (["claude", "codex"] as const).map((platform) => ({
        id: "default",
        platform,
        label: "Host login",
        isDefault: true,
        isActive: true,
        signedIn: true,
        identity: {},
      })),
    }));
    mockGetAgentSignInStatus.mockReset();
    mockGetAgentSignInStatus.mockResolvedValue({ state: "signed-in" });
    mockSetActiveAgentAccount.mockReset();
    mockRenameAgentAccount.mockReset();
    mockRemoveAgentAccount.mockReset();
    mockCursorSdkLoginStatus.mockClear();
    mockGetAgentAccountUsage.mockClear();
    mockGetAgentAccountUsage.mockImplementation(async (platform) => ({
      platform,
      status: "ok",
      windows: [{ window: "five_hour", label: "5-hour limit", usedPercent: 40 }],
      fetchedAt: "2026-09-30T10:00:00.000Z",
    }));
    mockGetAppVersion.mockClear();
    mockGetAppVersion.mockImplementation(async () => "2.15.1");
    mockGetLogDirectory.mockClear();
    mockGetLogDirectory.mockImplementation(async () => null);
    mockGetLogStorageStats.mockClear();
    mockGetLogStorageStats.mockImplementation(async () => ({ totalBytes: 1536, fileCount: 2 }));
    mockCleanupLogs.mockClear();
    mockCleanupLogs.mockImplementation(async () => ({ totalBytes: 0, fileCount: 0 }));
    mockPropagateGithubCredentialsToContainers.mockClear();
    mockPropagateGithubCredentialsToContainers.mockImplementation(async () => ({
      updated: [],
      failed: [],
    }));
    mockGetWebClientStatus.mockClear();
    mockSetWebClientEnabled.mockClear();
    mockResetWebClientServe.mockClear();
    mockGetGatewayTokenSettings.mockClear();
    mockSetGatewayToken.mockClear();
    mockOpenInBrowser.mockClear();
    mockTestDomainResolution.mockClear();
    mockRevealInFileManager.mockClear();
    mockGetCachedOpenCodeModelCatalog.mockClear();
    mockGetCachedOpenCodeModelCatalog.mockImplementation(async () => null);
    mockRefreshHostAgentModelCatalog.mockClear();
    mockRefreshHostAgentModelCatalog.mockImplementation(async (agent: string) => ({
      agent,
      modelCount: 2,
    }));
    mockGetAgentModelCatalogCache.mockClear();
    mockGetAgentModelCatalogCache.mockImplementation(async () => ({}));
    mockToastSuccess.mockClear();
    mockToastError.mockClear();
    mockWriteText.mockReset();
    mockWriteText.mockImplementation(async () => {});
    mockGetWebClientStatus.mockImplementation(async () => ({
      enabled: true,
      running: true,
      url: "http://100.88.12.3:34121/",
      error: null,
      resetAvailable: false,
    }));
    mockSetWebClientEnabled.mockImplementation(async (enabled: boolean) => ({
      enabled,
      running: enabled,
      url: enabled ? "http://100.88.12.3:34121/" : null,
      error: null,
      resetAvailable: false,
    }));
    mockResetWebClientServe.mockImplementation(async () => ({
      enabled: true,
      running: true,
      url: "https://workstation.example.ts.net/",
      error: null,
      resetAvailable: false,
    }));
    mockGetGatewayTokenSettings.mockImplementation(async () => ({
      token: "gateway-token-123456",
      editable: true,
      source: "file" as const,
    }));
    mockSetGatewayToken.mockImplementation(async (token: string) => ({
      token: token.trim(),
      editable: true,
      source: "file" as const,
    }));
    window.orkestratorGateway = { enabled: true };
    appCommandStore(projectStore).setState({ projects: [], isLoading: false, error: null });
    appCommandStore(uiStore).setState({ selectedProjectId: null });

    appCommandStore(configStore).setState({
      config: {
        version: "1.0",
        global: {
          containerResources: { cpuCores: 2, memoryGb: 4 },
          envFilePatterns: [],
          allowedDomains: [],
          agentSettings: {
            defaultAgent: "claude",
            platforms: {
              opencode: { model: "opencode/grok-code", mode: "terminal" },
              claude: { model: "claude-sonnet-4-6", mode: "terminal" },
              codex: { model: "gpt-5.3-codex", reasoningEffort: "medium", mode: "native" },
            },
          },
          terminalAppearance: {
            fontFamily: "Fira Code",
            fontSize: 14,
            backgroundColor: "#000000",
          },
          terminalScrollback: 5000,
          debugLogging: false,
          debugLogRetentionDays: 7,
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

  test("Cursor sign-in controls remain available when Cursor is disabled", async () => {
    appCommandStore(configStore).setState((state) => ({
      config: {
        ...state.config,
        global: { ...state.config.global, enabledAgentPlatforms: ["claude"] },
      },
    }));
    renderInAppCommandScope(<GlobalSettings activeSection="cursor" />);
    expect(await screen.findByRole("button", { name: "Sign in with Cursor" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Cursor Agent sign-in" }) === null).toBe(true);
  });

  test("switching to a signed-out Claude account refreshes the adjacent sign-in card", async () => {
    let snapshot: AgentAccountsSnapshot = {
      active: { claude: "default", codex: "default" },
      accounts: [
        {
          id: "default",
          platform: "claude",
          label: "Host login",
          isDefault: true,
          isActive: true,
          signedIn: true,
          identity: {},
        },
        {
          id: "11111111-2222-4333-8444-555555555555",
          platform: "claude",
          label: "Work account",
          isDefault: false,
          isActive: false,
          signedIn: false,
          identity: {},
        },
      ],
    };
    mockListAgentAccounts.mockImplementation(async () => snapshot);
    mockGetAgentSignInStatus.mockImplementation(async () => ({
      state: snapshot.active.claude === "default" ? "signed-in" : "signed-out",
      signIn: { kind: "terminal" },
    }));
    mockSetActiveAgentAccount.mockImplementation(async (_platform, id) => {
      snapshot = {
        ...snapshot,
        active: { ...snapshot.active, claude: id },
        accounts: snapshot.accounts.map((a) => ({ ...a, isActive: a.id === id })),
      };
      return snapshot;
    });
    renderInAppCommandScope(<GlobalSettings activeSection="claude" />);
    const card = screen.getByRole("region", { name: "Claude Code sign-in" });
    expect(await within(card).findByText("Signed in")).toBeTruthy();
    const added = await screen.findByRole("listitem", { name: "Work account" });
    fireEvent.click(within(added).getByRole("button", { name: "Use" }));
    expect(await within(card).findByText("Signed out")).toBeTruthy();
    expect(within(card).getByRole("button", { name: "Sign in to Claude" })).toBeTruthy();
  });

  test("saves codexMode changes", async () => {
    renderInAppCommandScope(<GlobalSettings activeSection="codex" />);

    // Each platform pane labels its own mode group, so the query cannot pick up
    // another platform's control.
    const codexMode = screen.getByRole("radiogroup", { name: "Codex mode" });
    fireEvent.click(within(codexMode).getByRole("radio", { name: /^Terminal/ }));
    await flushAutoSave();

    await waitFor(() => {
      expect(mockPatchGlobalConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          agentSettings: expect.objectContaining({
            platforms: expect.objectContaining({
              codex: expect.objectContaining({ mode: "terminal" }),
            }),
          }),
        }),
        SAVE_OPTIONS,
      );
    });
  });

  test("refetches plan usage after saving an OpenCode Zen API key", async () => {
    renderInAppCommandScope(<GlobalSettings activeSection="opencode" />);
    await waitFor(() => expect(mockGetPlanUsage).toHaveBeenCalledTimes(1));

    const zenKey = screen.getByLabelText("OpenCode Zen API key");
    fireEvent.change(zenKey, {
      target: { value: "zen-key" },
    });
    fireEvent.blur(zenKey);

    await waitFor(() =>
      expect(mockSetOpenCodeZenApiKey).toHaveBeenCalledWith("zen-key", undefined),
    );
    // The card must remount and re-read rather than keep the pre-save snapshot
    // for the rest of the backend's cache TTL.
    await waitFor(() => expect(mockGetPlanUsage).toHaveBeenCalledTimes(2));
    expect(mockGetPlanUsage).toHaveBeenLastCalledWith("opencode", { force: true }, undefined);
  });

  test.each(["claude", "codex"] as const)(
    "shows account usage without a separate plan card for %s",
    async (platform) => {
      renderInAppCommandScope(<GlobalSettings activeSection={platform} />);
      await screen.findByText("5-hour limit");
      expect(
        screen.getByRole("region", {
          name: platform === "claude" ? "Claude Code accounts" : "Codex accounts",
        }),
      ).toBeTruthy();
      expect(screen.queryByRole("region", { name: "Plan usage" }) === null).toBe(true);
      expect(mockGetPlanUsage).not.toHaveBeenCalled();
      expect(mockGetAgentAccountUsage).toHaveBeenCalledWith(
        platform,
        "default",
        { force: false },
        // This window's own accounts: rendered outside Settings' machine picker.
        undefined,
      );
    },
  );

  test.each(["cursor", "opencode"] as const)(
    "retains the platform plan card and forced refresh for %s",
    async (platform) => {
      renderInAppCommandScope(<GlobalSettings activeSection={platform} />);
      const card = screen.getByRole("region", { name: "Plan usage" });
      await waitFor(() =>
        expect(mockGetPlanUsage).toHaveBeenCalledWith(platform, { force: false }, undefined),
      );
      await waitFor(() =>
        expect(
          within(card).getByRole("button", { name: "Refresh plan usage" }).hasAttribute("disabled"),
        ).toBe(false),
      );
      fireEvent.click(within(card).getByRole("button", { name: "Refresh plan usage" }));
      await waitFor(() =>
        expect(mockGetPlanUsage).toHaveBeenLastCalledWith(platform, { force: true }, undefined),
      );
      expect(mockGetAgentAccountUsage).not.toHaveBeenCalled();
    },
  );

  test("forces Claude account usage past the cache on return after disabling host credentials", async () => {
    const view = renderInAppCommandScope(<GlobalSettings activeSection="claude" />);
    await screen.findByText("5-hour limit");
    view.rerender(<GlobalSettings activeSection="general" />);
    mockGetAgentAccountUsage.mockImplementation(async (platform) => ({
      platform,
      status: "unavailable",
      windows: [],
      message: "Host Claude credentials are disabled.",
      fetchedAt: "2026-09-30T10:01:00.000Z",
    }));
    fireEvent.click(screen.getByRole("switch", { name: "Use host Claude Code credentials" }));
    await flushAutoSave();
    await waitFor(() =>
      expect(mockPatchGlobalConfig).toHaveBeenCalledWith(
        expect.objectContaining({ useHostClaudeCredentials: false }),
        SAVE_OPTIONS,
      ),
    );
    view.rerender(<GlobalSettings activeSection="claude" />);
    await screen.findByText("Host Claude credentials are disabled.");
    expect(mockGetAgentAccountUsage).toHaveBeenLastCalledWith(
      "claude",
      "default",
      { force: true },
      undefined,
    );
    expect(screen.queryByText("5-hour limit") === null).toBe(true);
  });

  test("forces mounted Claude account usage after saving an Anthropic API key", async () => {
    renderInAppCommandScope(<GlobalSettings activeSection="claude" />);
    await screen.findByText("5-hour limit");
    const key = screen.getByPlaceholderText("sk-ant-...");
    fireEvent.change(key, { target: { value: "test-anthropic-key" } });
    fireEvent.blur(key);
    await waitFor(() =>
      expect(mockSetAnthropicApiKey).toHaveBeenCalledWith("test-anthropic-key", undefined),
    );
    await waitFor(() =>
      expect(mockGetAgentAccountUsage).toHaveBeenLastCalledWith(
        "claude",
        "default",
        { force: true },
        undefined,
      ),
    );
  });

  test("shows the default Codex subagent limit and saves changes", async () => {
    renderInAppCommandScope(<GlobalSettings activeSection="codex" />);

    const input = screen.getByLabelText("Concurrent subagent limit") as HTMLInputElement;
    expect(input.value).toBe("5");

    fireEvent.change(input, { target: { value: "8" } });
    await flushAutoSave();

    await waitFor(() => {
      expect(mockPatchGlobalConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          codexMaxConcurrentThreads: 8,
        }),
        SAVE_OPTIONS,
      );
    });
  });

  test("initializes the Codex subagent limit from a persisted non-default value", async () => {
    setSavedCodexMaxConcurrentThreads(9);
    renderInAppCommandScope(<GlobalSettings activeSection="codex" />);

    expect((screen.getByLabelText("Concurrent subagent limit") as HTMLInputElement).value).toBe(
      "9",
    );
    await flushAutoSave();
    expect(mockPatchGlobalConfig).not.toHaveBeenCalled();
  });

  for (const [description, invalidValue] of [
    ["an empty value", ""],
    ["zero", "0"],
    ["a negative value", "-1"],
    ["a fractional value", "1.5"],
    ["a non-numeric value", "not-a-number"],
    ["a value that leaves no safe root slot", String(Number.MAX_SAFE_INTEGER)],
  ] as const) {
    test(`rejects ${description} without corrupting the saved Codex subagent limit`, async () => {
      setSavedCodexMaxConcurrentThreads(7);
      renderInAppCommandScope(<GlobalSettings activeSection="codex" />);

      const input = screen.getByLabelText("Concurrent subagent limit") as HTMLInputElement;

      fireEvent.change(input, { target: { value: invalidValue } });

      expect(input.value).toBe("7");
      await flushAutoSave();
      expect(appCommandStore(configStore).getState().config.global.codexMaxConcurrentThreads).toBe(
        7,
      );
      expect(mockPatchGlobalConfig).not.toHaveBeenCalled();
    });
  }

  test("resynchronizes the Codex subagent limit when the config store changes", async () => {
    setSavedCodexMaxConcurrentThreads(4);
    renderInAppCommandScope(<GlobalSettings activeSection="codex" />);

    const input = screen.getByLabelText("Concurrent subagent limit") as HTMLInputElement;
    expect(input.value).toBe("4");

    fireEvent.change(input, { target: { value: "8" } });

    act(() => setSavedCodexMaxConcurrentThreads(11));

    await waitFor(() => expect(input.value).toBe("11"));
  });

  test("keeps a Codex subagent limit draft after an unconfirmed save", async () => {
    setSavedCodexMaxConcurrentThreads(6);
    mockPatchGlobalConfig.mockRejectedValueOnce(new Error("disk full"));
    renderInAppCommandScope(<GlobalSettings activeSection="codex" />);

    const input = screen.getByLabelText("Concurrent subagent limit") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "10" } });
    await flushAutoSave();

    await waitFor(() => {
      expect(mockToastError).toHaveBeenCalledWith("Failed to save settings", {
        description: "disk full",
      });
    });
    expect(input.value).toBe("10");

    // A later edit remains local while the previous mutation's outcome is unknown.
    fireEvent.change(input, { target: { value: "11" } });
    await flushAutoSave();
    expect(input.value).toBe("11");
    expect(mockPatchGlobalConfig).toHaveBeenCalledTimes(1);
  });

  test("shows the shared backend status and credentials in Electron", async () => {
    window.orkestratorGateway = undefined;
    renderInAppCommandScope(<GlobalSettings activeSection="web-client" />);

    expect(screen.getByText("Web client")).toBeTruthy();
    expect(screen.getByText(/Connect from orkestrator.dev/)).toBeTruthy();
    expect(screen.getByRole("switch", { name: "Allow web access" })).toBeTruthy();
    expect(await screen.findByLabelText("Gateway token")).toBeTruthy();
    expect(mockGetWebClientStatus).toHaveBeenCalledTimes(1);
    expect(mockGetGatewayTokenSettings).toHaveBeenCalledTimes(1);
  });

  test("persists and applies Electron web access changes", async () => {
    window.orkestratorGateway = undefined;
    renderInAppCommandScope(<GlobalSettings activeSection="web-client" />);
    await screen.findByText("Running");

    fireEvent.click(screen.getByRole("switch", { name: "Allow web access" }));
    expect(screen.getByText("Applying web access change…")).toBeTruthy();
    await flushAutoSave();

    await waitFor(() => {
      expect(mockPatchGlobalConfig).toHaveBeenCalledWith(
        expect.objectContaining({ webClientEnabled: false }),
        SAVE_OPTIONS,
      );
      expect(mockSetWebClientEnabled).toHaveBeenCalledWith(false);
    });
  });

  test("copies the current web client URL", async () => {
    renderInAppCommandScope(<GlobalSettings activeSection="web-client" />);
    await screen.findByText("Running");

    fireEvent.click(screen.getByRole("button", { name: "Copy web client URL" }));

    await waitFor(() => {
      expect(mockWriteText).toHaveBeenCalledWith("http://100.88.12.3:34121/");
    });
    expect(await screen.findByRole("button", { name: "Web client URL copied" })).toBeTruthy();
  });

  test("confirms and resets a conflicting Tailscale Serve listener", async () => {
    window.orkestratorGateway = undefined;
    mockGetWebClientStatus.mockResolvedValueOnce({
      enabled: true,
      running: false,
      url: null,
      error: "Refusing to replace the existing Tailscale Serve configuration on HTTPS port 443",
      resetAvailable: true,
    });
    renderInAppCommandScope(<GlobalSettings activeSection="web-client" />);

    expect(await screen.findByText(/Refusing to replace/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Reset Tailscale Serve" }));

    const dialog = await screen.findByRole("alertdialog");
    expect(
      within(dialog).getByText(/removes the existing HTTPS listener on port 443/),
    ).toBeTruthy();
    // The load-bearing property is that the component default is *gone*: if
    // tailwind-merge ever stopped collapsing them, `z-50 … z-[80]` would still
    // satisfy a `toContain` check while the rendered layer became dependent on
    // stylesheet order.
    const overlay = document.querySelector('[data-slot="alert-dialog-overlay"]');
    expect(dialog.className).toContain("z-[80]");
    expect(dialog.className).not.toContain("z-50");
    expect(overlay?.className).toContain("z-[80]");
    expect(overlay?.className).not.toContain("z-50");
    fireEvent.click(within(dialog).getByRole("button", { name: "Reset Tailscale Serve" }));

    await waitFor(() => expect(mockResetWebClientServe).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByText("Running")).toBeTruthy());
    expect(mockToastSuccess).toHaveBeenCalledWith("Tailscale Serve reset");
  });

  test("cancels a Tailscale Serve reset without invoking the destructive command", async () => {
    window.orkestratorGateway = undefined;
    mockGetWebClientStatus.mockResolvedValueOnce({
      enabled: true,
      running: false,
      url: null,
      error: "Existing HTTPS listener",
      resetAvailable: true,
    });
    renderInAppCommandScope(<GlobalSettings activeSection="web-client" />);

    fireEvent.click(await screen.findByRole("button", { name: "Reset Tailscale Serve" }));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));

    await waitFor(() => expect(screen.queryByRole("alertdialog") === null).toBe(true));
    expect(mockResetWebClientServe).not.toHaveBeenCalled();
  });

  test("keeps a resettable Serve conflict retryable after a transient reset failure", async () => {
    window.orkestratorGateway = undefined;
    mockGetWebClientStatus.mockResolvedValueOnce({
      enabled: true,
      running: false,
      url: null,
      error: "Refusing to replace the existing Tailscale Serve configuration on HTTPS port 443",
      resetAvailable: true,
    });
    mockResetWebClientServe
      .mockResolvedValueOnce({
        enabled: true,
        running: false,
        url: null,
        error: "Tailscale daemon unavailable",
        resetAvailable: true,
      })
      .mockResolvedValueOnce({
        enabled: true,
        running: true,
        url: "https://workstation.example.ts.net/",
        error: null,
        resetAvailable: false,
      });
    renderInAppCommandScope(<GlobalSettings activeSection="web-client" />);

    const confirmReset = async () => {
      fireEvent.click(await screen.findByRole("button", { name: "Reset Tailscale Serve" }));
      const dialog = await screen.findByRole("alertdialog");
      await act(async () => {
        fireEvent.click(within(dialog).getByRole("button", { name: "Reset Tailscale Serve" }));
      });
    };

    await confirmReset();
    await waitFor(() =>
      expect(mockToastError).toHaveBeenCalledWith("Failed to reset Tailscale Serve", {
        description: "Tailscale daemon unavailable",
      }),
    );
    expect(screen.getByRole("button", { name: "Reset Tailscale Serve" })).toBeTruthy();

    await confirmReset();
    await waitFor(() => expect(mockResetWebClientServe).toHaveBeenCalledTimes(2));
    expect(await screen.findByText("Running")).toBeTruthy();
  });

  test("keeps a failed Electron web access transition retryable after config persistence", async () => {
    window.orkestratorGateway = undefined;
    mockSetWebClientEnabled.mockRejectedValueOnce(new Error("control request failed"));
    renderInAppCommandScope(<GlobalSettings activeSection="web-client" />);
    await screen.findByText("Running");

    fireEvent.click(screen.getByRole("switch", { name: "Allow web access" }));
    await flushAutoSave();

    await waitFor(() =>
      expect(mockToastError).toHaveBeenCalledWith("Failed to save settings", {
        description: "control request failed",
      }),
    );
    expect(screen.getByText("control request failed")).toBeTruthy();

    // The failed transition is applied on the next change rather than being
    // silently dropped.
    fireEvent.click(screen.getByRole("switch", { name: "Allow web access" }));
    await flushAutoSave();
    await waitFor(() => expect(mockSetWebClientEnabled).toHaveBeenCalledTimes(2));
    expect(mockSetWebClientEnabled).toHaveBeenLastCalledWith(true);
  });

  test("renders the authoritative disabled status as Off", async () => {
    appCommandStore(configStore).setState((state) => ({
      config: {
        ...state.config,
        global: { ...state.config.global, webClientEnabled: false },
      },
    }));
    mockGetWebClientStatus.mockResolvedValueOnce({
      enabled: false,
      running: false,
      url: null,
      error: null,
    });

    renderInAppCommandScope(<GlobalSettings activeSection="web-client" />);
    expect(await screen.findByText("Off")).toBeTruthy();
    expect(screen.queryByRole("link") === null).toBe(true);
  });

  test("displays, reveals, edits, and saves the gateway token", async () => {
    renderInAppCommandScope(<GlobalSettings activeSection="web-client" />);
    const input = (await screen.findByLabelText("Gateway token")) as HTMLInputElement;

    expect(input.type).toBe("password");
    expect(input.value).toBe("gateway-token-123456");
    fireEvent.click(screen.getByRole("button", { name: "Show gateway token" }));
    expect(input.type).toBe("text");

    fireEvent.change(input, { target: { value: "replacement-token-123456" } });
    expect(screen.getByText("This token is saved when you leave the field.")).toBeTruthy();
    fireEvent.blur(input);

    await waitFor(() =>
      expect(mockSetGatewayToken).toHaveBeenCalledWith("replacement-token-123456"),
    );
  });

  test("copies the gateway token", async () => {
    renderInAppCommandScope(<GlobalSettings activeSection="web-client" />);
    await screen.findByDisplayValue("gateway-token-123456");

    fireEvent.click(screen.getByRole("button", { name: "Copy gateway token" }));

    await waitFor(() => {
      expect(mockWriteText).toHaveBeenCalledWith("gateway-token-123456");
    });
    expect(screen.getByRole("button", { name: "Gateway token copied" })).toBeTruthy();
  });

  test("reports clipboard failures for the web URL and gateway token", async () => {
    const logs = captureLogs();
    mockWriteText.mockRejectedValue(new Error("clipboard denied"));
    try {
      renderInAppCommandScope(<GlobalSettings activeSection="web-client" />);
      await screen.findByText("Running");
      await screen.findByDisplayValue("gateway-token-123456");

      fireEvent.click(screen.getByRole("button", { name: "Copy web client URL" }));
      await waitFor(() =>
        expect(mockToastError).toHaveBeenCalledWith("Failed to copy web client URL"),
      );

      fireEvent.click(screen.getByRole("button", { name: "Copy gateway token" }));
      await waitFor(() =>
        expect(mockToastError).toHaveBeenCalledWith("Failed to copy gateway token"),
      );
      expect(mockWriteText).toHaveBeenCalledTimes(2);
      expect(logs.records()).toContainEqual(
        expect.objectContaining({
          level: "error",
          area: "web.settings",
          event: "web-client-url.copy-failed",
        }),
      );
      expect(logs.records()).toContainEqual(
        expect.objectContaining({
          level: "error",
          area: "web.settings",
          event: "gateway-token.copy-failed",
        }),
      );
      expect(logs.lines.join("\n")).not.toContain("gateway-token-123456");
    } finally {
      logs.restore();
    }
  });

  test("shows an environment-managed gateway token as read-only", async () => {
    mockGetGatewayTokenSettings.mockResolvedValueOnce({
      token: "environment-token-123456",
      editable: false,
      source: "environment",
    });
    renderInAppCommandScope(<GlobalSettings activeSection="web-client" />);

    const input = (await screen.findByLabelText("Gateway token")) as HTMLInputElement;
    await waitFor(() => expect(input.value).toBe("environment-token-123456"));
    expect(input.disabled).toBe(true);
    expect(screen.getByText(/ORKESTRATOR_GATEWAY_TOKEN/)).toBeTruthy();
  });

  test("validates gateway token character and encoded-cookie boundaries", async () => {
    renderInAppCommandScope(<GlobalSettings activeSection="web-client" />);
    const input = (await screen.findByLabelText("Gateway token")) as HTMLInputElement;

    fireEvent.change(input, { target: { value: "short" } });
    expect(screen.getByText("Gateway token must be at least 16 characters.")).toBeTruthy();
    fireEvent.blur(input);
    expect(mockSetGatewayToken).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: "😀".repeat(512) } });
    expect(
      screen.getByText("Gateway token is too large to store in a browser cookie."),
    ).toBeTruthy();
    fireEvent.blur(input);
    expect(mockSetGatewayToken).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: "valid-token-value-123456" } });
    expect(screen.queryByText(/Gateway token must|too large to store/) === null).toBe(true);
    fireEvent.blur(input);
    await waitFor(() =>
      expect(mockSetGatewayToken).toHaveBeenCalledWith("valid-token-value-123456"),
    );
  });

  test("shows gateway token load failures without enabling an empty input", async () => {
    mockGetGatewayTokenSettings.mockRejectedValueOnce(new Error("token settings unavailable"));
    renderInAppCommandScope(<GlobalSettings activeSection="web-client" />);

    expect(await screen.findByText("token settings unavailable")).toBeTruthy();
    expect((screen.getByLabelText("Gateway token") as HTMLInputElement).disabled).toBe(true);
  });

  test("reports gateway token persistence failures and keeps the edit retryable", async () => {
    const logs = captureLogs();
    mockSetGatewayToken.mockRejectedValueOnce(new Error("credential write failed"));
    renderInAppCommandScope(<GlobalSettings activeSection="web-client" />);
    const input = (await screen.findByLabelText("Gateway token")) as HTMLInputElement;

    fireEvent.change(input, { target: { value: "replacement-token-123456" } });
    fireEvent.blur(input);

    await waitFor(() =>
      expect(mockToastError).toHaveBeenCalledWith("Failed to save gateway token", {
        description: "credential write failed",
      }),
    );
    expect(input.value).toBe("replacement-token-123456");

    // The edit stays in the field, so leaving it again retries the write.
    fireEvent.focus(input);
    fireEvent.blur(input);
    await waitFor(() => expect(mockSetGatewayToken).toHaveBeenCalledTimes(2));
    expect(logs.records()).toContainEqual(
      expect.objectContaining({
        level: "error",
        area: "web.settings",
        event: "gateway-token.save-failed",
      }),
    );
    expect(logs.lines.join("\n")).not.toContain("replacement-token-123456");
    logs.restore();
  });

  test("does not let a remote client change the desktop web access lifecycle", async () => {
    renderInAppCommandScope(<GlobalSettings activeSection="web-client" />);
    const input = (await screen.findByLabelText("Gateway token")) as HTMLInputElement;

    fireEvent.change(input, { target: { value: "replacement-token-123456" } });
    fireEvent.blur(input);

    await waitFor(() => {
      expect(mockSetGatewayToken).toHaveBeenCalledWith("replacement-token-123456");
      expect(mockSetWebClientEnabled).not.toHaveBeenCalled();
    });
  });

  test("does not refetch gateway credentials for unrelated configuration changes", async () => {
    renderInAppCommandScope(<GlobalSettings activeSection="web-client" />);
    await screen.findByLabelText("Gateway token");

    act(() => {
      appCommandStore(configStore).setState((state) => ({
        config: {
          ...state.config,
          global: { ...state.config.global, webClientEnabled: false },
        },
      }));
    });
    expect(mockGetGatewayTokenSettings).toHaveBeenCalledTimes(1);
  });

  test("ignores stale status and token loads after switching away and back", async () => {
    const firstStatus = deferred<{
      enabled: boolean;
      running: boolean;
      url: string | null;
      error: string | null;
      resetAvailable: boolean;
    }>();
    const secondStatus = deferred<{
      enabled: boolean;
      running: boolean;
      url: string | null;
      error: string | null;
      resetAvailable: boolean;
    }>();
    const firstToken = deferred<{ token: string; editable: boolean; source: "file" }>();
    const secondToken = deferred<{ token: string; editable: boolean; source: "file" }>();
    mockGetWebClientStatus
      .mockImplementationOnce(() => firstStatus.promise)
      .mockImplementationOnce(() => secondStatus.promise);
    mockGetGatewayTokenSettings
      .mockImplementationOnce(() => firstToken.promise)
      .mockImplementationOnce(() => secondToken.promise);

    const view = renderInAppCommandScope(<GlobalSettings activeSection="web-client" />);
    view.rerender(<GlobalSettings activeSection="general" />);
    view.rerender(<GlobalSettings activeSection="web-client" />);

    await act(async () => {
      secondStatus.resolve({
        enabled: true,
        running: true,
        url: "https://new.example.ts.net/",
        error: null,
        resetAvailable: false,
      });
      secondToken.resolve({ token: "new-gateway-token-123456", editable: true, source: "file" });
      await Promise.resolve();
    });
    expect(await screen.findByDisplayValue("new-gateway-token-123456")).toBeTruthy();
    expect(screen.getByText("Running")).toBeTruthy();

    await act(async () => {
      firstStatus.resolve({
        enabled: true,
        running: false,
        url: null,
        error: "stale status",
        resetAvailable: false,
      });
      firstToken.resolve({ token: "stale-gateway-token", editable: true, source: "file" });
      await Promise.resolve();
    });
    expect(screen.queryByText("stale status") === null).toBe(true);
    expect(screen.queryByDisplayValue("stale-gateway-token") === null).toBe(true);
    expect(screen.getByDisplayValue("new-gateway-token-123456")).toBeTruthy();
  });

  test("discards pending web client results after unmount", async () => {
    const status = deferred<{
      enabled: boolean;
      running: boolean;
      url: string | null;
      error: string | null;
      resetAvailable: boolean;
    }>();
    const token = deferred<{ token: string; editable: boolean; source: "file" }>();
    mockGetWebClientStatus.mockImplementationOnce(() => status.promise);
    mockGetGatewayTokenSettings.mockImplementationOnce(() => token.promise);
    const view = renderInAppCommandScope(<GlobalSettings activeSection="web-client" />);
    view.unmount();

    await act(async () => {
      status.resolve({
        enabled: true,
        running: true,
        url: null,
        error: null,
        resetAvailable: false,
      });
      token.resolve({ token: "late-gateway-token", editable: true, source: "file" });
      await Promise.resolve();
    });
    expect(screen.queryByDisplayValue("late-gateway-token") === null).toBe(true);
  });

  test("shows unavailable and status-fetch errors", async () => {
    mockGetWebClientStatus.mockResolvedValueOnce({
      enabled: true,
      running: false,
      url: null,
      error: "No Tailscale connection was found",
    });
    const { unmount } = renderInAppCommandScope(<GlobalSettings activeSection="web-client" />);

    expect(await screen.findByText("Unavailable")).toBeTruthy();
    expect(screen.getByText("No Tailscale connection was found")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Reset Tailscale Serve" }) === null).toBe(true);
    unmount();

    mockGetWebClientStatus.mockRejectedValueOnce(new Error("IPC unavailable"));
    renderInAppCommandScope(<GlobalSettings activeSection="web-client" />);
    expect(await screen.findByText("IPC unavailable")).toBeTruthy();
  });

  test("shows a disabled lifecycle toggle in a remote browser", async () => {
    renderInAppCommandScope(<GlobalSettings activeSection="web-client" />);
    await screen.findByText("Running");

    expect(screen.getByLabelText("Gateway token")).toBeTruthy();
    expect(
      (screen.getByRole("switch", { name: "Allow web access" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(mockSetWebClientEnabled).not.toHaveBeenCalled();
  });

  test("uses a normal browser link for the active remote gateway", async () => {
    renderInAppCommandScope(<GlobalSettings activeSection="web-client" />);
    const link = (await screen.findByRole("link", { name: /100\.88\.12\.3/ })) as HTMLAnchorElement;

    expect(link.href).toBe("http://100.88.12.3:34121/");
    expect(link.target).toBe("_blank");
    expect(mockOpenInBrowser).not.toHaveBeenCalled();
  });

  test("opens the managed HTTPS address in the system browser from Electron", async () => {
    window.orkestratorGateway = undefined;
    renderInAppCommandScope(<GlobalSettings activeSection="web-client" />);
    const link = await screen.findByRole("link", { name: /100\.88\.12\.3/ });

    fireEvent.click(link);
    expect(mockOpenInBrowser).toHaveBeenCalledWith("http://100.88.12.3:34121/");
  });

  describe("OpenCode model providers", () => {
    const providerItems = () =>
      screen
        .getAllByRole("button", { name: /^Remove .* provider$/ })
        .map((button) => button.closest("li")?.querySelector("span")?.textContent ?? "");

    test("names and refreshes the fallback repository when none is selected", async () => {
      appCommandStore(projectStore).setState({
        projects: [
          {
            id: "project-2",
            name: "Fallback Repository",
            gitUrl: "https://github.com/acme/fallback.git",
            localPath: null,
            addedAt: "2026-08-27T00:00:00.000Z",
            order: 0,
          },
          {
            id: "project-1",
            name: "Other Repository",
            gitUrl: "https://github.com/acme/other.git",
            localPath: null,
            addedAt: "2026-08-27T00:00:00.000Z",
            order: 1,
          },
        ],
      });

      renderInAppCommandScope(<GlobalSettings activeSection="opencode" />);

      expect(
        screen.getByText("No repository is selected; models are loaded from Fallback Repository."),
      ).toBeTruthy();
      await waitFor(() => {
        expect(mockGetCachedOpenCodeModelCatalog).toHaveBeenCalledWith("project-2");
      });

      fireEvent.click(screen.getByRole("button", { name: "Refresh OpenCode models" }));

      await waitFor(() => {
        expect(mockRefreshHostAgentModelCatalog).toHaveBeenCalledWith("opencode", "project-2");
        expect(mockToastSuccess).toHaveBeenCalledWith(
          "OpenCode models refreshed for Fallback Repository (2)",
        );
      });
    });

    test("defaults to the two managed provider catalogues", () => {
      renderInAppCommandScope(<GlobalSettings activeSection="opencode" />);

      expect(providerItems()).toEqual(["opencode", "opencode-go"]);
      // Nothing is dirty yet, so the section must not offer a reset.
      expect(screen.queryByRole("button", { name: "Reset to defaults" }) === null).toBe(true);
    });

    test("adds a provider and saves the widened list", async () => {
      renderInAppCommandScope(<GlobalSettings activeSection="opencode" />);

      fireEvent.change(screen.getByLabelText("Add a provider"), {
        target: { value: "OpenRouter" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Add" }));

      // Ids are stored lowercased so a stray capital cannot select nothing.
      expect(providerItems()).toEqual(["opencode", "opencode-go", "openrouter"]);
      await flushAutoSave();

      await waitFor(() => {
        expect(mockPatchGlobalConfig).toHaveBeenCalledWith(
          expect.objectContaining({
            openCodeModelProviders: ["opencode", "opencode-go", "openrouter"],
          }),
          SAVE_OPTIONS,
        );
      });
    });

    test("removes a provider and saves the narrowed list", async () => {
      renderInAppCommandScope(<GlobalSettings activeSection="opencode" />);

      fireEvent.click(screen.getByRole("button", { name: "Remove opencode-go provider" }));
      expect(providerItems()).toEqual(["opencode"]);
      await flushAutoSave();

      await waitFor(() => {
        expect(mockPatchGlobalConfig).toHaveBeenCalledWith(
          expect.objectContaining({ openCodeModelProviders: ["opencode"] }),
          SAVE_OPTIONS,
        );
      });
    });

    test("rejects a duplicate, a blank, and a pasted model id", () => {
      renderInAppCommandScope(<GlobalSettings activeSection="opencode" />);
      const input = screen.getByLabelText("Add a provider");
      const addButton = () => screen.getByRole("button", { name: "Add" }) as HTMLButtonElement;

      expect(addButton().disabled).toBe(true);

      fireEvent.change(input, { target: { value: "opencode" } });
      expect(screen.getByText("That provider is already in the list.")).toBeTruthy();
      expect(addButton().disabled).toBe(true);

      // A whole model id would silently match no provider.
      fireEvent.change(input, { target: { value: "opencode/claude-sonnet-5" } });
      expect(screen.getByText(/Use the provider id/)).toBeTruthy();
      expect(addButton().disabled).toBe(true);

      fireEvent.change(input, { target: { value: "   " } });
      expect(addButton().disabled).toBe(true);
    });

    test("warns that clearing every provider offers the whole catalogue", async () => {
      renderInAppCommandScope(<GlobalSettings activeSection="opencode" />);

      for (const provider of ["opencode", "opencode-go"]) {
        fireEvent.click(screen.getByRole("button", { name: `Remove ${provider} provider` }));
      }

      expect(screen.getByText(/every provider OpenCode advertises/)).toBeTruthy();
      await flushAutoSave();

      await waitFor(() => {
        expect(mockPatchGlobalConfig).toHaveBeenCalledWith(
          expect.objectContaining({ openCodeModelProviders: [] }),
          SAVE_OPTIONS,
        );
      });
    });

    test("restores the managed defaults after an edit", () => {
      renderInAppCommandScope(<GlobalSettings activeSection="opencode" />);

      fireEvent.click(screen.getByRole("button", { name: "Remove opencode provider" }));
      fireEvent.click(screen.getByRole("button", { name: "Reset to defaults" }));

      expect(providerItems()).toEqual(["opencode", "opencode-go"]);
    });

    test("refuses to add past the stored provider cap", () => {
      appCommandStore(configStore).setState((state) => ({
        config: {
          ...state.config,
          global: {
            ...state.config.global,
            openCodeModelProviders: Array.from(
              { length: MAX_OPENCODE_MODEL_PROVIDERS },
              (_unused, index) => `provider-${index}`,
            ),
          },
        },
      }));
      renderInAppCommandScope(<GlobalSettings activeSection="opencode" />);

      expect(providerItems()).toHaveLength(MAX_OPENCODE_MODEL_PROVIDERS);
      fireEvent.change(screen.getByLabelText("Add a provider"), {
        target: { value: "openrouter" },
      });

      // The backend truncates a longer list, so an add that would be silently
      // dropped has to be refused here instead.
      expect(screen.getByText(`At most ${MAX_OPENCODE_MODEL_PROVIDERS} providers.`)).toBeTruthy();
      expect((screen.getByRole("button", { name: "Add" }) as HTMLButtonElement).disabled).toBe(
        true,
      );

      // Removing one frees a slot without needing a re-render of the list.
      fireEvent.click(screen.getByRole("button", { name: "Remove provider-0 provider" }));
      expect((screen.getByRole("button", { name: "Add" }) as HTMLButtonElement).disabled).toBe(
        false,
      );
    });
  });

  test("renders every settings section", () => {
    const { rerender } = renderInAppCommandScope(<GlobalSettings activeSection="general" />);
    expect(screen.getByText("Preferred editor")).toBeTruthy();
    rerender(<GlobalSettings activeSection="version-control" />);
    expect(screen.getByText("GitHub authentication")).toBeTruthy();
    expect(screen.getByText("Auto-merge")).toBeTruthy();
    rerender(<GlobalSettings activeSection="review" />);
    expect(screen.getByText("Code review instruction")).toBeTruthy();
    rerender(<GlobalSettings activeSection="claude" />);
    expect(screen.getByText(/How Claude Code runs in environments/)).toBeTruthy();
    rerender(<GlobalSettings activeSection="opencode" />);
    expect(screen.getByText(/How OpenCode runs in environments/)).toBeTruthy();
    rerender(<GlobalSettings activeSection="codex" />);
    expect(screen.getByText(/How Codex runs in environments/)).toBeTruthy();
    rerender(<GlobalSettings activeSection="terminal" />);
    expect(screen.getByText("Font family")).toBeTruthy();
    rerender(<GlobalSettings activeSection="network" />);
    expect(screen.getByText("Network whitelist")).toBeTruthy();
    rerender(<GlobalSettings activeSection="container" />);
    expect(screen.getByText("Limit resources of new containers")).toBeTruthy();
    rerender(<GlobalSettings activeSection="experimental" />);
    expect(screen.getByRole("switch", { name: "Enable scheduling" })).toBeTruthy();
    expect(screen.queryByText("Codex Raw Event Logging") === null).toBe(true);
    rerender(<GlobalSettings activeSection="debug" />);
    expect(screen.getByText("App version")).toBeTruthy();
    expect(screen.getByText("Save logs to disk")).toBeTruthy();
    expect(screen.getByText("Log detail")).toBeTruthy();
  });

  test("saves one shared custom review instruction", async () => {
    renderInAppCommandScope(<GlobalSettings activeSection="review" />);

    const instruction = screen.getByLabelText("Review instruction") as HTMLTextAreaElement;
    expect(instruction.value).toContain("{{targetBranch}}");
    expect(instruction.className).toContain("focus-hairline");
    expect(
      screen.getByText(/Applied to normal, Multi Review, and build-pipeline native reviews/),
    ).toBeTruthy();
    expect(screen.getByText(/cannot remove or override the fixed safety rules/)).toBeTruthy();

    fireEvent.change(instruction, {
      target: { value: "Review origin/{{targetBranch}}...HEAD for regressions." },
    });
    expect(screen.getByText("Custom")).toBeTruthy();
    await flushAutoSave();

    await waitFor(() => {
      expect(mockPatchGlobalConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          reviewInstruction: "Review origin/{{targetBranch}}...HEAD for regressions.",
        }),
        SAVE_OPTIONS,
      );
    });
  });

  test("does not allow an empty review instruction to be saved", async () => {
    renderInAppCommandScope(<GlobalSettings activeSection="review" />);
    await waitFor(() => expect(mockGetLogDirectory).toHaveBeenCalled());

    fireEvent.change(screen.getByLabelText("Review instruction"), {
      target: { value: "   " },
    });

    expect(
      screen.getByText(
        "Review instruction cannot be empty. Enter an instruction or reset to the default.",
      ),
    ).toBeTruthy();
    await flushAutoSave();
    expect(mockPatchGlobalConfig).not.toHaveBeenCalled();
  });

  test("falls back to the built-in instruction for malformed persisted values", () => {
    appCommandStore(configStore).setState((state) => ({
      config: {
        ...state.config,
        global: { ...state.config.global, reviewInstruction: 123 as never },
      },
    }));

    renderInAppCommandScope(<GlobalSettings activeSection="review" />);

    const instruction = screen.getByLabelText("Review instruction") as HTMLTextAreaElement;
    expect(instruction.value).toContain("correctness, regressions, security");
    expect(instruction.getAttribute("aria-invalid")).toBeNull();
    expect(screen.getByText("Default")).toBeTruthy();
  });

  test("enforces the review instruction length boundary", async () => {
    renderInAppCommandScope(<GlobalSettings activeSection="review" />);
    await waitFor(() => expect(mockGetLogDirectory).toHaveBeenCalled());
    const instruction = screen.getByLabelText("Review instruction") as HTMLTextAreaElement;

    expect(instruction.maxLength).toBe(REVIEW_INSTRUCTION_MAX_LENGTH);
    fireEvent.change(instruction, {
      target: { value: "x".repeat(REVIEW_INSTRUCTION_MAX_LENGTH + 1) },
    });

    expect(
      screen.getByText("Review instruction must be 100,000 characters or fewer."),
    ).toBeTruthy();
    expect(
      screen.queryByText(/Long review instructions are repeated across review passes/) === null,
    ).toBe(true);
    expect(instruction.getAttribute("aria-describedby")).not.toContain(
      "review-instruction-warning",
    );
    expect(instruction.getAttribute("aria-invalid")).toBe("true");
    await flushAutoSave();
    expect(mockPatchGlobalConfig).not.toHaveBeenCalled();
  });

  test("does not warn at the inclusive recommended-length boundary", async () => {
    renderInAppCommandScope(<GlobalSettings activeSection="review" />);
    await waitFor(() => expect(mockGetLogDirectory).toHaveBeenCalled());
    const instruction = screen.getByLabelText("Review instruction") as HTMLTextAreaElement;

    fireEvent.change(instruction, {
      target: { value: "x".repeat(REVIEW_INSTRUCTION_RECOMMENDED_LENGTH) },
    });

    expect(
      screen.queryByText(/Long review instructions are repeated across review passes/) === null,
    ).toBe(true);
    expect(instruction.getAttribute("aria-describedby")).toBe(
      "review-instruction-description review-instruction-status",
    );
  });

  test("keeps every described-by target present in the document", async () => {
    // Asserting only that the warning id appears would let a regression drop
    // the description and status ids, leaving the field partly unannounced.
    renderInAppCommandScope(<GlobalSettings activeSection="review" />);
    await waitFor(() => expect(mockGetLogDirectory).toHaveBeenCalled());
    const instruction = screen.getByLabelText("Review instruction") as HTMLTextAreaElement;

    for (const value of [
      "Short review instruction.",
      "x".repeat(REVIEW_INSTRUCTION_RECOMMENDED_LENGTH + 1),
    ]) {
      fireEvent.change(instruction, { target: { value } });
      const ids = instruction.getAttribute("aria-describedby")!.split(" ");
      expect(ids).toContain("review-instruction-description");
      expect(ids).toContain("review-instruction-status");
      expect(new Set(ids).size).toBe(ids.length);
      for (const id of ids) {
        expect(document.getElementById(id)).toBeTruthy();
      }
    }
  });

  test("warns about long review instructions without blocking legacy values", async () => {
    renderInAppCommandScope(<GlobalSettings activeSection="review" />);
    await waitFor(() => expect(mockGetLogDirectory).toHaveBeenCalled());
    const instruction = screen.getByLabelText("Review instruction") as HTMLTextAreaElement;

    fireEvent.change(instruction, {
      target: { value: "x".repeat(REVIEW_INSTRUCTION_RECOMMENDED_LENGTH + 1) },
    });

    const warning = screen.getByText(/Long review instructions are repeated across review passes/);
    expect(warning.textContent).toContain(
      `${REVIEW_INSTRUCTION_RECOMMENDED_LENGTH.toLocaleString()} characters or fewer`,
    );
    expect(instruction.getAttribute("aria-describedby")).toBe(
      "review-instruction-description review-instruction-status review-instruction-warning",
    );
    expect(warning.id).toBe("review-instruction-warning");
    expect(instruction.getAttribute("aria-invalid")).toBeNull();

    // A long-but-valid instruction is not a blocker; it saves after the debounce.
    await flushAutoSave();
    expect(mockPatchGlobalConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        reviewInstruction: "x".repeat(REVIEW_INSTRUCTION_RECOMMENDED_LENGTH + 1),
      }),
      SAVE_OPTIONS,
    );

    fireEvent.change(instruction, { target: { value: "Short review instruction." } });
    expect(
      screen.queryByText(/Long review instructions are repeated across review passes/) === null,
    ).toBe(true);
    expect(instruction.getAttribute("aria-describedby")).not.toContain(
      "review-instruction-warning",
    );
  });

  test("reports custom instructions that do not use the target branch token", async () => {
    renderInAppCommandScope(<GlobalSettings activeSection="review" />);
    await waitFor(() => expect(mockGetLogDirectory).toHaveBeenCalled());
    const instruction = screen.getByLabelText("Review instruction") as HTMLTextAreaElement;

    fireEvent.change(instruction, { target: { value: "Review the current diff." } });

    expect(screen.getByText("No dynamic target branch token")).toBeTruthy();
    expect(
      screen.getByText(
        `24 / ${REVIEW_INSTRUCTION_MAX_LENGTH.toLocaleString()} characters · ~6 tokens`,
      ),
    ).toBeTruthy();
  });

  test("saves a non-default editor selection", async () => {
    renderInAppCommandScope(<GlobalSettings activeSection="general" />);

    fireEvent.click(screen.getByRole("button", { name: "Cursor" }));
    await flushAutoSave();

    await waitFor(() =>
      expect(mockPatchGlobalConfig).toHaveBeenCalledWith(
        expect.objectContaining({ preferredEditor: "cursor" }),
        SAVE_OPTIONS,
      ),
    );
  });

  test("saves the default agent from the Defaults page", async () => {
    // Default Agent sits beside the defaults it governs rather than on General,
    // and the same control appears at the repository and environment tiers.
    renderInAppCommandScope(<GlobalSettings activeSection="defaults" />);

    const agents = screen.getByRole("radiogroup", { name: "Default agent" });
    expect(
      within(agents)
        .getAllByRole("radio")
        .map((radio) => radio.textContent?.trim()),
    ).toEqual(["Claude Code", "Codex", "OpenCode"]);

    fireEvent.click(within(agents).getByRole("radio", { name: "Codex" }));
    expect(autoSaveClock.pendingCount()).toBe(0);

    await waitFor(() =>
      expect(mockPatchGlobalConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          agentSettings: expect.objectContaining({ defaultAgent: "codex" }),
        }),
        SAVE_OPTIONS,
      ),
    );
  });

  test("shows all platforms and persists visibility choices", async () => {
    appCommandStore(configStore).setState((state) => ({
      ...state,
      config: {
        ...state.config,
        global: {
          ...state.config.global,
          enabledAgentPlatforms: ["claude", "codex", "cursor", "grok", "opencode"],
        },
      },
    }));
    renderInAppCommandScope(<GlobalSettings activeSection="platforms" />);

    for (const name of ["Claude Code", "Codex", "Cursor Agent", "Grok Build", "OpenCode"]) {
      expect(screen.getByRole("switch", { name })).toBeTruthy();
    }
    fireEvent.click(screen.getByRole("switch", { name: "Claude Code" }));
    await flushAutoSave();

    await waitFor(() =>
      expect(mockPatchGlobalConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          enabledAgentPlatforms: ["codex", "cursor", "grok", "opencode"],
          // Disabling the default agent retargets it at the first platform that
          // is still enabled, rather than leaving a launch surface that is gone.
          agentSettings: expect.objectContaining({ defaultAgent: "codex" }),
        }),
        SAVE_OPTIONS,
      ),
    );
  });

  test("rehydrates coordinator research controls and saves mode and server edits", async () => {
    const servers = [{ name: "docs", url: "https://docs.example/mcp" }];
    appCommandStore(configStore).setState((state) => ({
      config: {
        ...state.config,
        global: {
          ...state.config.global,
          coordinatorWebResearch: "search",
          coordinatorResearchMcpServers: servers,
        },
      },
    }));
    renderInAppCommandScope(<GlobalSettings activeSection="coordinator" />);
    const choices = screen.getByRole("radiogroup", { name: "Coordinator web research" });
    expect(
      (within(choices).getByRole("radio", { name: /Web search only/ }) as HTMLInputElement).checked,
    ).toBe(true);
    fireEvent.click(
      within(choices).getByRole("radio", { name: /Web search and research servers/ }),
    );
    expect(screen.getByRole("list", { name: "Research servers" }).textContent).toContain(
      "https://docs.example/mcp",
    );
    await waitFor(() =>
      expect(mockPatchGlobalConfig).toHaveBeenCalledWith(
        { coordinatorWebResearch: "search-and-mcp" },
        SAVE_OPTIONS,
      ),
    );
    fireEvent.change(screen.getByRole("textbox", { name: "Research server name" }), {
      target: { value: "guides" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: "Research server URL" }), {
      target: { value: "https://guides.example/mcp" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Add/ }));
    await flushAutoSave();
    await waitFor(() =>
      expect(mockPatchGlobalConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          coordinatorResearchMcpServers: [
            ...servers,
            { name: "guides", url: "https://guides.example/mcp" },
          ],
        }),
        SAVE_OPTIONS,
      ),
    );
    fireEvent.click(within(choices).getByRole("radio", { name: /Off/ }));
    await flushAutoSave();
    await waitFor(() =>
      // The servers saved above are not sent again: only the mode changed.
      expect(mockPatchGlobalConfig).toHaveBeenLastCalledWith(
        { coordinatorWebResearch: "off" },
        SAVE_OPTIONS,
      ),
    );
    expect(
      appCommandStore(configStore).getState().config.global.coordinatorResearchMcpServers,
    ).toEqual([...servers, { name: "guides", url: "https://guides.example/mcp" }]);
  });

  test("persists a coordinator safety level change on its own", async () => {
    renderInAppCommandScope(<GlobalSettings activeSection="coordinator" />);

    const tiers = screen.getByRole("radiogroup", { name: "Coordinator safety level" });
    const providerConfigured = within(tiers).getByRole("radio", {
      name: /Also allow provider-configured/,
    }) as HTMLInputElement;
    const enforced = within(tiers).getByRole("radio", {
      name: /Enforced only/,
    }) as HTMLInputElement;

    expect(providerConfigured.checked).toBe(true);
    fireEvent.click(enforced);
    await flushAutoSave();

    await waitFor(() =>
      expect(mockPatchGlobalConfig).toHaveBeenCalledWith(
        expect.objectContaining({ coordinatorProviderTiers: "enforced" }),
        SAVE_OPTIONS,
      ),
    );
  });

  test("rehydrates coordinator safety changes without losing an edit to favourites", async () => {
    appCommandStore(configStore).setState((state) => ({
      config: {
        ...state.config,
        global: { ...state.config.global, coordinatorProviderTiers: "enforced" },
      },
    }));
    renderInAppCommandScope(<GlobalSettings activeSection="coordinator" />);

    const tiers = screen.getByRole("radiogroup", { name: "Coordinator safety level" });
    const providerConfigured = within(tiers).getByRole("radio", {
      name: /Also allow provider-configured/,
    }) as HTMLInputElement;
    const advisory = within(tiers).getByRole("radio", {
      name: /Also allow advisory/,
    }) as HTMLInputElement;

    act(() => {
      appCommandStore(configStore).getState().updateGlobalConfig({
        coordinatorProviderTiers: "provider-configured",
      });
    });
    await waitFor(() => expect(providerConfigured.checked).toBe(true));

    fireEvent.click(advisory);
    act(() => {
      appCommandStore(configStore)
        .getState()
        .updateGlobalConfig({
          favoriteModels: [{ platform: "codex", modelId: "gpt-5.4" }],
        });
    });

    // A store write that does not touch a field this form owns must not discard
    // the pending coordinator edit.
    expect(advisory.checked).toBe(true);
    await flushAutoSave();
    await waitFor(() =>
      expect(mockPatchGlobalConfig).toHaveBeenCalledWith(
        expect.objectContaining({ coordinatorProviderTiers: "advisory" }),
        SAVE_OPTIONS,
      ),
    );
  });

  test("draws each platform toggle in its shared accent colour, enabled or not", () => {
    appCommandStore(configStore).setState((state) => ({
      ...state,
      config: {
        ...state.config,
        global: { ...state.config.global, enabledAgentPlatforms: ["claude"] },
      },
    }));
    renderInAppCommandScope(<GlobalSettings activeSection="platforms" />);

    for (const platform of AGENT_PLATFORMS) {
      const label = document.querySelector(`label[for="platform-${platform}"]`);
      expect(label).not.toBeNull();
      const icon = label!.querySelector("svg");

      // Every row shows its brand accent whether or not the platform is on,
      // matching the tab strip and the model picker. Only Claude is enabled
      // here, so a colour that tracked the switch would differ across rows.
      expect(icon).not.toBeNull();
      expect(icon!.getAttribute("class")).toContain(PLATFORM_ICON_CLASS[platform]);
    }
  });

  test("signals a disabled platform on the tile rather than on the mark inside it", () => {
    appCommandStore(configStore).setState((state) => ({
      ...state,
      config: {
        ...state.config,
        global: { ...state.config.global, enabledAgentPlatforms: ["claude"] },
      },
    }));
    renderInAppCommandScope(<GlobalSettings activeSection="platforms" />);

    const tileFor = (platform: string) =>
      document.querySelector(`label[for="platform-${platform}"] > span`)!;

    // The tile's border and background carry the state. A text colour here
    // would be dead styling, because the mark paints its own accent.
    expect(tileFor("claude").getAttribute("class")).toContain("border-cyan-400/30");
    expect(tileFor("codex").getAttribute("class")).toContain("border-zinc-800");
    for (const platform of AGENT_PLATFORMS) {
      expect(tileFor(platform).getAttribute("class")).not.toContain("text-");
    }
  });

  test("container limits default to the built-in budget; custom and none are explicit", async () => {
    const { invoke } = await import("../../../apps/web/src/lib/native/backend");
    const invokeMock = invoke as unknown as ReturnType<typeof mock>;
    invokeMock.mockClear();
    let saved = appCommandStore(configStore).getState().config;
    invokeMock.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === "get_config") return saved;
      if (command === "set_container_resource_limits") {
        saved = { ...saved, global: { ...saved.global } };
        const limits = args?.limits as GlobalConfig["containerResourceLimits"];
        if (limits) saved.global.containerResourceLimits = limits;
        else delete saved.global.containerResourceLimits;
        return { limits: limits ?? null };
      }
      if (command === "get_docker_capacity")
        return {
          scope: "docker-daemon",
          cpus: 8,
          memoryBytes: 8 * 1024 ** 3,
          builtInDefault: {
            limits: { cpus: null, memoryMiB: 6144, pids: 4096 },
            unenforced: [],
          },
        };
      return undefined;
    });
    renderInAppCommandScope(<GlobalSettings activeSection="container" />);
    const cpu = screen.getByLabelText("CPU cores") as HTMLInputElement;
    // Nothing stored: the built-in default, fields disabled.
    expect(cpu.disabled).toBe(true);
    await screen.findByText(/On this Docker: 6 GB memory · 4096 processes · no CPU limit/);
    fireEvent.click(screen.getByRole("button", { name: "Custom" }));
    fireEvent.change(screen.getByLabelText("CPU cores"), { target: { value: "2" } });
    fireEvent.change(screen.getByLabelText("Memory (GB)"), { target: { value: "4" } });
    fireEvent.click(screen.getByRole("button", { name: "Save limits" }));
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith("set_container_resource_limits", {
        limits: { cpus: 2, memoryMiB: 4096, pids: null },
      }),
    );
    await waitFor(() =>
      expect(appCommandStore(configStore).getState().config.global.containerResourceLimits).toEqual(
        {
          cpus: 2,
          memoryMiB: 4096,
          pids: null,
        },
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "No limits" }));
    fireEvent.click(screen.getByRole("button", { name: "Save limits" }));
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith("set_container_resource_limits", {
        limits: { cpus: null, memoryMiB: null, pids: null },
      }),
    );
    await waitFor(() =>
      expect(appCommandStore(configStore).getState().config.global.containerResourceLimits).toEqual(
        {
          cpus: null,
          memoryMiB: null,
          pids: null,
        },
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "Built-in default" }));
    fireEvent.click(screen.getByRole("button", { name: "Save limits" }));
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith("set_container_resource_limits", { limits: null }),
    );
    await waitFor(() =>
      expect(
        appCommandStore(configStore).getState().config.global.containerResourceLimits,
      ).toBeUndefined(),
    );
    invokeMock.mockImplementation(() => Promise.resolve());
  });

  test("preserves the selected terminal font family while saving a size change", async () => {
    appCommandStore(configStore).setState((state) => ({
      config: {
        ...state.config,
        global: {
          ...state.config.global,
          terminalAppearance: {
            ...state.config.global.terminalAppearance,
            fontFamily: "JetBrains Mono",
          },
        },
      },
    }));
    renderInAppCommandScope(<GlobalSettings activeSection="terminal" />);

    expect(screen.getByRole("combobox").textContent).toContain("JetBrains Mono");
    fireEvent.keyDown(screen.getAllByRole("slider")[0]!, { key: "ArrowRight" });
    await flushAutoSave();

    await waitFor(() =>
      expect(mockPatchGlobalConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          terminalAppearance: expect.objectContaining({
            fontFamily: "JetBrains Mono",
            fontSize: 15,
          }),
        }),
        SAVE_OPTIONS,
      ),
    );
  });

  test("reveals and saves API credentials on blur", async () => {
    const { rerender } = renderInAppCommandScope(<GlobalSettings activeSection="claude" />);
    const anthropicInput = screen.getByPlaceholderText("sk-ant-...") as HTMLInputElement;
    expect(anthropicInput.type).toBe("password");
    fireEvent.click(anthropicInput.parentElement!.querySelector("button")!);
    expect(anthropicInput.type).toBe("text");
    fireEvent.change(anthropicInput, { target: { value: "test-anthropic-key" } });
    fireEvent.blur(anthropicInput);
    await waitFor(() =>
      expect(mockSetAnthropicApiKey).toHaveBeenCalledWith("test-anthropic-key", undefined),
    );

    rerender(<GlobalSettings activeSection="cursor" />);
    const cursorInput = screen.getByLabelText("Cursor API key") as HTMLInputElement;
    expect(cursorInput.type).toBe("password");
    fireEvent.click(screen.getByRole("button", { name: "Show Cursor API key" }));
    expect(cursorInput.type).toBe("text");
    fireEvent.change(cursorInput, { target: { value: "test-cursor-key" } });
    fireEvent.blur(cursorInput);
    await waitFor(() =>
      expect(mockSetCursorApiKey).toHaveBeenCalledWith("test-cursor-key", undefined),
    );

    rerender(<GlobalSettings activeSection="version-control" />);
    fireEvent.click(screen.getByRole("switch", { name: "Use host GitHub CLI credentials" }));
    const githubInput = screen.getByLabelText("GitHub token") as HTMLInputElement;
    expect(githubInput.type).toBe("password");
    fireEvent.click(githubInput.parentElement!.querySelector("button")!);
    expect(githubInput.type).toBe("text");
    fireEvent.change(githubInput, { target: { value: "test-github-token" } });
    fireEvent.blur(githubInput);

    await waitFor(() => {
      expect(mockSetGitHubToken).toHaveBeenCalledWith("test-github-token", undefined);
    });

    // Credentials travel through their own write commands, never the shared
    // non-secret config write.
    await flushAutoSave();
    expect(mockPatchGlobalConfig.mock.calls[0]?.[0]).not.toHaveProperty("anthropicApiKey");
    expect(mockPatchGlobalConfig.mock.calls[0]?.[0]).not.toHaveProperty("cursorApiKey");
    expect(mockPatchGlobalConfig.mock.calls[0]?.[0]).not.toHaveProperty("githubToken");
  });

  test("treats a configured Cursor API key as write-only and clears it explicitly", async () => {
    appCommandStore(configStore).setState((state) => ({
      config: {
        ...state.config,
        global: {
          ...state.config.global,
          cursorApiKeyConfigured: true,
        },
      },
    }));
    renderInAppCommandScope(<GlobalSettings activeSection="cursor" />);

    const input = screen.getByLabelText("Cursor API key") as HTMLInputElement;
    expect(input.value).toBe("");
    expect(input.placeholder).toBe("API key configured — enter a replacement");

    fireEvent.click(screen.getByRole("button", { name: "Clear stored Cursor API key" }));
    expect(mockSetCursorApiKey).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: "Clear" }));

    await waitFor(() => expect(mockSetCursorApiKey).toHaveBeenCalledWith(null, undefined));
    expect(mockPatchGlobalConfig).not.toHaveBeenCalled();
  });

  test("treats a configured Anthropic API key as write-only and clears it explicitly", async () => {
    appCommandStore(configStore).setState((state) => ({
      config: {
        ...state.config,
        global: {
          ...state.config.global,
          anthropicApiKeyConfigured: true,
          anthropicApiKeySource: "config",
        },
      },
    }));
    renderInAppCommandScope(<GlobalSettings activeSection="claude" />);

    const input = screen.getByPlaceholderText(
      "API key configured — enter a replacement",
    ) as HTMLInputElement;
    expect(input.value).toBe("");

    fireEvent.click(screen.getByRole("button", { name: "Clear stored Anthropic API key" }));
    expect(mockSetAnthropicApiKey).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: "Clear" }));

    await waitFor(() => expect(mockSetAnthropicApiKey).toHaveBeenCalledWith(null, undefined));
    expect(mockPatchGlobalConfig).not.toHaveBeenCalled();
  });

  test("warns that a Cursor key inherited from the host environment cannot be cleared here", async () => {
    appCommandStore(configStore).setState((state) => ({
      config: {
        ...state.config,
        global: {
          ...state.config.global,
          cursorApiKeyConfigured: false,
          cursorApiKeySource: "host-env" as const,
        },
      },
    }));
    renderInAppCommandScope(<GlobalSettings activeSection="cursor" />);

    // Nothing is stored, so there is no clear button and the field is empty —
    // without this notice the pane implies no key reaches new containers.
    expect(screen.queryByRole("button", { name: "Clear stored Cursor API key" }) === null).toBe(
      true,
    );
    expect((screen.getByLabelText("Cursor API key") as HTMLInputElement).placeholder).toBe(
      "Cursor API key",
    );
    expect(screen.getByText(/inherited CURSOR_API_KEY from its own environment/)).toBeTruthy();
  });

  test("shows no host-environment warning when the stored key is the one in use", async () => {
    appCommandStore(configStore).setState((state) => ({
      config: {
        ...state.config,
        global: {
          ...state.config.global,
          cursorApiKeyConfigured: true,
          cursorApiKeySource: "config" as const,
        },
      },
    }));
    renderInAppCommandScope(<GlobalSettings activeSection="cursor" />);

    expect(screen.queryByText(/inherited CURSOR_API_KEY from its own environment/) === null).toBe(
      true,
    );
    expect(screen.getByRole("button", { name: "Clear stored Cursor API key" })).toBeTruthy();
  });

  test("treats a configured GitHub token as write-only and replaces it explicitly", async () => {
    appCommandStore(configStore).setState((state) => ({
      config: {
        ...state.config,
        global: {
          ...state.config.global,
          githubTokenConfigured: true,
        },
      },
    }));
    renderInAppCommandScope(<GlobalSettings activeSection="version-control" />);

    fireEvent.click(screen.getByRole("switch", { name: "Use host GitHub CLI credentials" }));
    const githubInput = screen.getByLabelText("GitHub token") as HTMLInputElement;
    expect(githubInput.value).toBe("");
    expect(githubInput.placeholder).toBe("Token configured — enter a replacement");

    fireEvent.change(githubInput, { target: { value: "replacement-token" } });
    fireEvent.blur(githubInput);

    await waitFor(() => {
      expect(mockSetGitHubToken).toHaveBeenCalledWith("replacement-token", undefined);
    });
    await flushAutoSave();
    expect(mockPatchGlobalConfig.mock.calls[0]?.[0]).not.toHaveProperty("githubToken");
    expect(mockPropagateGithubCredentialsToContainers).toHaveBeenCalledWith(undefined);
  });

  test("clears a configured GitHub token through the write-only command", async () => {
    appCommandStore(configStore).setState((state) => ({
      config: {
        ...state.config,
        global: {
          ...state.config.global,
          githubTokenConfigured: true,
        },
      },
    }));
    renderInAppCommandScope(<GlobalSettings activeSection="version-control" />);

    fireEvent.click(screen.getByRole("switch", { name: "Use host GitHub CLI credentials" }));
    fireEvent.click(screen.getByRole("button", { name: "Clear stored token" }));
    expect(mockSetGitHubToken).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: "Clear" }));

    await waitFor(() => {
      expect(mockSetGitHubToken).toHaveBeenCalledWith(null, undefined);
    });
    expect(mockPropagateGithubCredentialsToContainers).toHaveBeenCalledWith(undefined);
  });

  test("switches from host credentials to PAT mode without writing an empty token", async () => {
    renderInAppCommandScope(<GlobalSettings activeSection="version-control" />);

    const hostCredentials = screen.getByRole("switch", {
      name: "Use host GitHub CLI credentials",
    });
    expect(hostCredentials.getAttribute("data-state")).toBe("checked");
    expect(screen.queryByLabelText("GitHub token") === null).toBe(true);

    fireEvent.click(hostCredentials);
    expect(screen.getByLabelText("GitHub token")).toBeTruthy();
    await flushAutoSave();

    await waitFor(() =>
      expect(mockPatchGlobalConfig).toHaveBeenCalledWith(
        expect.objectContaining({ useHostGitHubCredentials: false }),
        SAVE_OPTIONS,
      ),
    );
    expect(mockSetGitHubToken).not.toHaveBeenCalled();
    // The backend's source does not change what containers hold.
    expect(mockPropagateGithubCredentialsToContainers).not.toHaveBeenCalled();
  });

  test("keeps persisted settings and the PAT edit retryable when token storage fails", async () => {
    const logs = captureLogs();
    mockSetGitHubToken.mockRejectedValueOnce(new Error("keychain unavailable"));
    try {
      const { rerender } = renderInAppCommandScope(
        <GlobalSettings activeSection="version-control" />,
      );
      fireEvent.click(screen.getByRole("switch", { name: "Use host GitHub CLI credentials" }));
      await waitFor(() =>
        expect(appCommandStore(configStore).getState().config.global.useHostGitHubCredentials).toBe(
          false,
        ),
      );
      rerender(<GlobalSettings activeSection="general" />);
      fireEvent.change(screen.getByPlaceholderText(".env, .env.local"), {
        target: { value: ".env.local" },
      });
      await flushAutoSave();

      expect(appCommandStore(configStore).getState().config.global.envFilePatterns).toEqual([
        ".env.local",
      ]);
      expect(appCommandStore(configStore).getState().config.global.useHostGitHubCredentials).toBe(
        false,
      );

      rerender(<GlobalSettings activeSection="version-control" />);
      const token = screen.getByLabelText("GitHub token") as HTMLInputElement;
      fireEvent.change(token, { target: { value: "replacement-token" } });
      fireEvent.blur(token);

      await waitFor(() =>
        expect(mockToastError).toHaveBeenCalledWith("Failed to save settings", {
          description: "keychain unavailable",
        }),
      );
      // The rejected edit stays in the field so leaving it again retries it.
      expect(token.value).toBe("replacement-token");
      fireEvent.focus(token);
      fireEvent.blur(token);
      await waitFor(() => expect(mockSetGitHubToken).toHaveBeenCalledTimes(2));
      expect(logs.records()).toContainEqual(
        expect.objectContaining({
          level: "error",
          area: "web.settings",
          event: "credential.save-failed",
        }),
      );
      expect(logs.lines.join("\n")).not.toContain("replacement-token");
    } finally {
      logs.restore();
    }
  });

  test("warns about the host token's reach only while containers share it", async () => {
    renderInAppCommandScope(<GlobalSettings activeSection="version-control" />);
    expect(
      screen.getByRole("combobox", { name: "GitHub access for containers" }).textContent,
    ).toContain("No GitHub access");
    expect(screen.queryByRole("note") === null).toBe(true);

    await chooseContainerCredential("Share host GitHub CLI token");
    expect(screen.getByRole("note").textContent).toContain("read this token in every container");
    await flushAutoSave();

    await waitFor(() =>
      expect(mockPatchGlobalConfig).toHaveBeenCalledWith(
        { containerGitHubCredential: "host-cli" },
        expect.anything(),
      ),
    );
    expect(mockPropagateGithubCredentialsToContainers).toHaveBeenCalledWith(undefined);

    await chooseContainerCredential("No GitHub access");
    expect(screen.queryByRole("note") === null).toBe(true);
  });

  test("offers the token field for containers while the backend keeps the host login", async () => {
    renderInAppCommandScope(<GlobalSettings activeSection="version-control" />);
    expect(screen.queryByLabelText("GitHub token") === null).toBe(true);

    await chooseContainerCredential("Personal access token");

    expect(screen.getByLabelText("GitHub token")).toBeTruthy();
    expect(
      screen
        .getByRole("switch", { name: "Use host GitHub CLI credentials" })
        .getAttribute("data-state"),
    ).toBe("checked");
  });

  test("switches from a configured PAT to host credentials without replacing the PAT", async () => {
    appCommandStore(configStore).setState((state) => ({
      config: {
        ...state.config,
        global: {
          ...state.config.global,
          useHostGitHubCredentials: false,
          githubTokenConfigured: true,
        },
      },
    }));
    renderInAppCommandScope(<GlobalSettings activeSection="version-control" />);

    const hostCredentials = screen.getByRole("switch", {
      name: "Use host GitHub CLI credentials",
    });
    expect(hostCredentials.getAttribute("data-state")).toBe("unchecked");
    fireEvent.click(hostCredentials);
    await flushAutoSave();

    await waitFor(() =>
      expect(mockPatchGlobalConfig).toHaveBeenCalledWith(
        expect.objectContaining({ useHostGitHubCredentials: true }),
        SAVE_OPTIONS,
      ),
    );
    expect(mockSetGitHubToken).not.toHaveBeenCalled();
    // The backend's source does not change what containers hold.
    expect(mockPropagateGithubCredentialsToContainers).not.toHaveBeenCalled();
  });

  test("shows the client and backend versions on the debug tab", async () => {
    mockGetAppVersion.mockResolvedValue("9.8.7-test");
    renderInAppCommandScope(<GlobalSettings activeSection="debug" />);

    expect(await screen.findByText("App version")).toBeTruthy();
    expect(await screen.findByText("9.8.7-test")).toBeTruthy();
    expect(screen.getByText(BUNDLED_APP_VERSION)).toBeTruthy();
    // The backend is newer, so the note names both versions and how to catch up.
    expect(screen.getByText(/runs 9\.8\.7-test/)).toBeTruthy();
    expect(mockGetAppVersion).toHaveBeenCalled();
  });

  test("does not flag matching client and backend versions", async () => {
    mockGetAppVersion.mockResolvedValue(BUNDLED_APP_VERSION);
    renderInAppCommandScope(<GlobalSettings activeSection="debug" />);

    await waitFor(() => expect(screen.getAllByText(BUNDLED_APP_VERSION)).toHaveLength(2));
    expect(screen.queryByText(/runs /) === null).toBe(true);
  });

  test("shows the remote backend gateway hostname and port", async () => {
    window.orkestratorGateway = {
      enabled: true,
      baseUrl: "https://workstation.example.ts.net:34121/",
    };
    renderInAppCommandScope(<GlobalSettings activeSection="debug" />);

    expect(await screen.findByText("2.15.1")).toBeTruthy();
    expect(screen.getByText("workstation.example.ts.net:34121")).toBeTruthy();
    expect(screen.getAllByText("this machine")).toHaveLength(1);
  });

  test("uses a generic remote backend label when its gateway URL is invalid", async () => {
    window.orkestratorGateway = {
      enabled: true,
      desktop: true,
      baseUrl: "invalid gateway URL",
    };
    renderInAppCommandScope(<GlobalSettings activeSection="debug" />);

    expect(await screen.findByText("2.15.1")).toBeTruthy();
    expect(screen.getByText("remote backend")).toBeTruthy();
    expect(screen.getAllByText("this machine")).toHaveLength(1);
  });

  test("marks the backend as unreachable when it does not answer", async () => {
    // Without the marker an unreachable backend is indistinguishable from a
    // healthy one, on the single tab whose job is to say what is running.
    const logs = captureLogs();
    mockGetAppVersion.mockRejectedValue(new Error("backend offline"));
    renderInAppCommandScope(<GlobalSettings activeSection="debug" />);

    expect(await screen.findByText("Unreachable")).toBeTruthy();
    expect(screen.getByText(BUNDLED_APP_VERSION)).toBeTruthy();
    await waitFor(() =>
      expect(logs.records()).toContainEqual(
        expect.objectContaining({
          level: "error",
          area: "web.settings",
          event: "backend-version.read-failed",
        }),
      ),
    );
    logs.restore();
  });

  test("never shows the client version as the backend's when it reports the unset placeholder", async () => {
    mockGetAppVersion.mockResolvedValue("0.0.0");
    renderInAppCommandScope(<GlobalSettings activeSection="debug" />);

    expect(await screen.findByText("Did not report a version")).toBeTruthy();
    expect(screen.getAllByText(BUNDLED_APP_VERSION)).toHaveLength(1);
  });

  test("reads the app version only while the debug tab is active", async () => {
    // The probe is a backend round trip on every settings open unless the
    // section gate holds, so assert the gate rather than the fetch alone.
    mockGetAppVersion.mockResolvedValue("3.2.1-active");
    const { rerender } = renderInAppCommandScope(<GlobalSettings activeSection="general" />);
    expect(screen.getByText("Preferred editor")).toBeTruthy();
    expect(mockGetAppVersion).not.toHaveBeenCalled();

    rerender(<GlobalSettings activeSection="debug" />);
    expect(await screen.findByText("3.2.1-active")).toBeTruthy();
    expect(mockGetAppVersion).toHaveBeenCalledTimes(1);
  });

  test("says saving and detail apply live, and saves a level on its own", async () => {
    renderInAppCommandScope(<GlobalSettings activeSection="debug" />);
    expect(await screen.findByText(/apply straight away/)).toBeTruthy();
    expect(screen.queryByText(/restart to take effect/) === null).toBe(true);
    fireEvent.click(screen.getByRole("combobox", { name: "Default log level" }));
    fireEvent.click(await screen.findByRole("option", { name: "Debug" }));
    await flushAutoSave();
    await waitFor(() =>
      expect(mockPatchGlobalConfig).toHaveBeenCalledWith(
        expect.objectContaining({ logDetail: { level: "debug", areaLevels: {} } }),
        SAVE_OPTIONS,
      ),
    );
    const patch = mockPatchGlobalConfig.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(patch).not.toHaveProperty("debugLogging");
  });

  test("saves debug logging retention, reports storage, and cleans up its log directory", async () => {
    mockGetLogDirectory.mockResolvedValue("/tmp/orkestrator-logs");
    renderInAppCommandScope(<GlobalSettings activeSection="debug" />);

    expect(await screen.findByText("1.5 KB across 2 files")).toBeTruthy();
    fireEvent.click(screen.getByRole("switch", { name: "Save logs to disk", checked: false }));
    await waitFor(() =>
      expect(mockPatchGlobalConfig).toHaveBeenCalledWith({ debugLogging: true }, SAVE_OPTIONS),
    );
    fireEvent.change(screen.getByLabelText("Log retention days"), { target: { value: "30" } });
    const logDirectory = await screen.findByRole("button", { name: "/tmp/orkestrator-logs" });
    fireEvent.click(logDirectory);
    await flushAutoSave();

    expect(mockRevealInFileManager).toHaveBeenCalledWith("/tmp/orkestrator-logs");
    await waitFor(() =>
      expect(mockPatchGlobalConfig).toHaveBeenCalledWith(
        { debugLogRetentionDays: 30 },
        SAVE_OPTIONS,
      ),
    );

    fireEvent.click(screen.getByRole("button", { name: "Clean up logs" }));
    fireEvent.click(await screen.findByRole("button", { name: "Delete logs" }));
    await waitFor(() => expect(mockCleanupLogs).toHaveBeenCalled());
    expect(await screen.findByText("0 B across 0 files")).toBeTruthy();
  });

  test("keeps the recursive log-storage walk off sections that do not show it", async () => {
    const { rerender } = renderInAppCommandScope(<GlobalSettings activeSection="general" />);
    await waitFor(() => expect(mockGetLogDirectory).toHaveBeenCalled());
    expect(mockGetLogStorageStats).not.toHaveBeenCalled();

    rerender(<GlobalSettings activeSection="debug" />);
    await waitFor(() => expect(mockGetLogStorageStats).toHaveBeenCalled());
  });

  test("still reports the log directory when the storage walk fails", async () => {
    mockGetLogDirectory.mockResolvedValue("/tmp/orkestrator-logs");
    mockGetLogStorageStats.mockRejectedValue(new Error("too many entries"));
    renderInAppCommandScope(<GlobalSettings activeSection="debug" />);

    expect(await screen.findByText("Storage usage unavailable")).toBeTruthy();
    expect(await screen.findByRole("button", { name: "/tmp/orkestrator-logs" })).toBeTruthy();
  });

  test("surfaces a cleanup failure without claiming the logs were removed", async () => {
    mockCleanupLogs.mockRejectedValue(new Error("permission denied"));
    renderInAppCommandScope(<GlobalSettings activeSection="debug" />);

    expect(await screen.findByText("1.5 KB across 2 files")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Clean up logs" }));
    fireEvent.click(await screen.findByRole("button", { name: "Delete logs" }));

    await waitFor(() => expect(mockCleanupLogs).toHaveBeenCalled());
    expect(await screen.findByText("1.5 KB across 2 files")).toBeTruthy();
  });

  test("keeps later log-storage results when an earlier walk finishes last", async () => {
    const first = deferred<{ totalBytes: number; fileCount: number }>();
    const second = deferred<{ totalBytes: number; fileCount: number }>();
    let statsCalls = 0;
    mockGetLogDirectory.mockResolvedValue("/tmp/orkestrator-logs");
    mockGetLogStorageStats.mockImplementation(() => {
      statsCalls += 1;
      return statsCalls === 1 ? first.promise : second.promise;
    });

    const { rerender } = renderInAppCommandScope(<GlobalSettings activeSection="debug" />);
    await waitFor(() => expect(mockGetLogStorageStats).toHaveBeenCalledTimes(1));

    rerender(<GlobalSettings activeSection="general" />);
    rerender(<GlobalSettings activeSection="debug" />);
    await waitFor(() => expect(mockGetLogStorageStats).toHaveBeenCalledTimes(2));
    expect(screen.getByText("Calculating storage used…")).toBeTruthy();

    await act(async () => {
      first.resolve({ totalBytes: 1536, fileCount: 2 });
      await first.promise;
    });
    expect(screen.getByText("Calculating storage used…")).toBeTruthy();
    expect(screen.queryByText("1.5 KB across 2 files") === null).toBe(true);

    await act(async () => {
      second.resolve({ totalBytes: 2048, fileCount: 4 });
      await second.promise;
    });
    expect(await screen.findByText("2 KB across 4 files")).toBeTruthy();
  });

  test("does not let a stale storage walk overwrite a cleanup", async () => {
    const first = deferred<{ totalBytes: number; fileCount: number }>();
    const second = deferred<{ totalBytes: number; fileCount: number }>();
    let statsCalls = 0;
    mockGetLogDirectory.mockResolvedValue("/tmp/orkestrator-logs");
    mockGetLogStorageStats.mockImplementation(() => {
      statsCalls += 1;
      return statsCalls === 1 ? first.promise : second.promise;
    });

    const { rerender } = renderInAppCommandScope(<GlobalSettings activeSection="debug" />);
    await waitFor(() => expect(mockGetLogStorageStats).toHaveBeenCalledTimes(1));

    rerender(<GlobalSettings activeSection="general" />);
    rerender(<GlobalSettings activeSection="debug" />);
    await waitFor(() => expect(mockGetLogStorageStats).toHaveBeenCalledTimes(2));

    await act(async () => {
      second.resolve({ totalBytes: 1536, fileCount: 2 });
      await second.promise;
    });
    expect(await screen.findByText("1.5 KB across 2 files")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Clean up logs" }));
    fireEvent.click(await screen.findByRole("button", { name: "Delete logs" }));
    await waitFor(() => expect(mockCleanupLogs).toHaveBeenCalled());
    expect(await screen.findByText("0 B across 0 files")).toBeTruthy();

    await act(async () => {
      first.resolve({ totalBytes: 4096, fileCount: 8 });
      await first.promise;
    });
    expect(screen.getByText("0 B across 0 files")).toBeTruthy();
    expect(screen.queryByText("4 KB across 8 files") === null).toBe(true);
  });

  test("blocks auto-save for an invalid debug retention until it is fixed", async () => {
    renderInAppCommandScope(<GlobalSettings activeSection="debug" />);
    const retention = await screen.findByLabelText("Log retention days");

    // Clearing the field is the ordinary way into the invalid state.
    fireEvent.change(retention, { target: { value: "" } });
    await flushAutoSave();
    expect(mockPatchGlobalConfig).not.toHaveBeenCalled();

    fireEvent.change(retention, { target: { value: "30" } });
    await flushAutoSave();
    await waitFor(() =>
      expect(mockPatchGlobalConfig).toHaveBeenCalledWith(
        expect.objectContaining({ debugLogRetentionDays: 30 }),
        SAVE_OPTIONS,
      ),
    );
  });

  test("uses the default terminal scrollback when legacy config omits it", () => {
    appCommandStore(configStore).setState((state) => {
      // A legacy stored config predates the field, so it is genuinely absent.
      const legacyGlobal: Partial<GlobalConfig> = {
        ...state.config.global,
        terminalScrollback: undefined,
      };
      return { config: { ...state.config, global: legacyGlobal as GlobalConfig } };
    });
    const { container } = renderInAppCommandScope(<GlobalSettings activeSection="terminal" />);
    expect(screen.getByText("1,000 lines")).toBeTruthy();

    const colorTextInput = container.querySelector(
      'input[type="text"][value="#000000"]',
    ) as HTMLInputElement;
    fireEvent.change(colorTextInput, { target: { value: "invalid" } });
    expect(screen.getByText("Invalid hex color format. Use #RGB or #RRGGBB.")).toBeTruthy();

    fireEvent.change(colorTextInput, { target: { value: "#123456" } });

    expect(screen.getByText("1,000 lines")).toBeTruthy();
    expect(screen.queryByText("Invalid hex color format. Use #RGB or #RRGGBB.") === null).toBe(
      true,
    );
  });

  test("saves terminal font and scrollback selections", async () => {
    renderInAppCommandScope(<GlobalSettings activeSection="terminal" />);

    const font = screen.getByRole("combobox");
    fireEvent.keyDown(font, { key: "ArrowDown" });
    const listbox = await screen.findByRole("listbox");
    const option = screen.getByRole("option", { name: "JetBrains Mono" });
    fireEvent.pointerDown(option, { pointerType: "mouse" });
    fireEvent.pointerUp(option, { pointerType: "mouse" });
    await waitFor(() => expect(font.textContent).toContain("JetBrains Mono"));
    fireEvent.animationEnd(listbox);
    await waitFor(() => expect(screen.queryByRole("listbox") === null).toBe(true));
    expect(autoSaveClock.pendingCount()).toBe(0);
    await waitFor(() =>
      expect(mockPatchGlobalConfig).toHaveBeenCalledWith(
        { terminalAppearance: expect.objectContaining({ fontFamily: "JetBrains Mono" }) },
        SAVE_OPTIONS,
      ),
    );
    const scrollback = screen.getAllByRole("slider")[1]!;
    fireEvent.keyDown(scrollback, { key: "ArrowRight" });
    await flushAutoSave();

    await waitFor(() =>
      expect(mockPatchGlobalConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          terminalScrollback: 5100,
        }),
        SAVE_OPTIONS,
      ),
    );
  });

  test("saves the terminal link default and describes the alternative gesture", async () => {
    renderInAppCommandScope(<GlobalSettings activeSection="previews" />);

    const target = screen.getByRole("combobox", { name: "Open terminal links in" });
    expect(target.textContent).toContain("External browser");
    expect(screen.getByText(/opens it in a preview tab\./)).toBeTruthy();

    fireEvent.keyDown(target, { key: "ArrowDown" });
    await screen.findByRole("listbox");
    const option = screen.getByRole("option", { name: "Preview tab" });
    fireEvent.pointerDown(option, { pointerType: "mouse" });
    fireEvent.pointerUp(option, { pointerType: "mouse" });
    await waitFor(() => expect(target.textContent).toContain("Preview tab"));
    expect(screen.getByText(/opens it in your external browser\./)).toBeTruthy();
    await flushAutoSave();

    await waitFor(() =>
      expect(mockPatchGlobalConfig).toHaveBeenCalledWith(
        expect.objectContaining({ terminalLinkDefaultTarget: "browser-tab" }),
        SAVE_OPTIONS,
      ),
    );
  });

  test("blocks auto-save for invalid domains and terminal colors", async () => {
    const { rerender } = renderInAppCommandScope(<GlobalSettings activeSection="network" />);
    fireEvent.change(screen.getByPlaceholderText(/github\.com/), {
      target: { value: "not a domain" },
    });
    expect(screen.getByText("Invalid domain or port: not a domain")).toBeTruthy();

    rerender(<GlobalSettings activeSection="terminal" />);
    fireEvent.change(screen.getByPlaceholderText("#0e1014"), { target: { value: "invalid" } });
    expect(screen.getByText("Invalid hex color format. Use #RGB or #RRGGBB.")).toBeTruthy();

    await flushAutoSave();
    expect(mockPatchGlobalConfig).not.toHaveBeenCalled();
  });

  test("treats a missing legacy Claude mode as native and saves explicit terminal", async () => {
    appCommandStore(configStore).setState((state) => {
      // A config that never set a Claude mode: the pane must show the shipped
      // native default rather than an empty selection.
      const global = { ...state.config.global };
      global.agentSettings = {
        ...global.agentSettings,
        platforms: { ...global.agentSettings?.platforms, claude: {} },
      };
      return {
        config: {
          ...state.config,
          global,
        },
      };
    });
    renderInAppCommandScope(<GlobalSettings activeSection="claude" />);

    const section = screen.getByRole("radiogroup", { name: "Claude Code mode" });
    const nativeButton = within(section).getByRole("radio", { name: /^Native/ });
    const terminalButton = within(section).getByRole("radio", { name: /^Terminal/ });

    // Nothing is stored, so nothing is selected; the pane says the shipped
    // default is Native beneath the group instead of faking a selection.
    expect(nativeButton.getAttribute("aria-checked")).toBe("false");
    expect(terminalButton.getAttribute("aria-checked")).toBe("false");

    fireEvent.click(terminalButton);
    await flushAutoSave();

    await waitFor(() =>
      expect(mockPatchGlobalConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          agentSettings: expect.objectContaining({
            platforms: expect.objectContaining({
              claude: expect.objectContaining({ mode: "terminal" }),
            }),
          }),
        }),
        SAVE_OPTIONS,
      ),
    );
  });

  test("hides the Claude native backend choice while experimental tmux mode is off", () => {
    renderInAppCommandScope(<GlobalSettings activeSection="claude" />);

    expect(screen.queryByRole("radiogroup", { name: "Claude native backend" }) === null).toBe(true);
  });

  test("saves the Claude native backend selection", async () => {
    appCommandStore(configStore)
      .getState()
      .setConfig({
        ...appCommandStore(configStore).getState().config,
        global: {
          ...appCommandStore(configStore).getState().config.global,
          experimentalTmux: true,
        },
      });
    renderInAppCommandScope(<GlobalSettings activeSection="claude" />);

    fireEvent.click(
      within(screen.getByRole("radiogroup", { name: "Claude native backend" })).getByRole("radio", {
        name: /^Tmux/,
      }),
    );
    await flushAutoSave();

    await waitFor(() =>
      expect(mockPatchGlobalConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          agentSettings: expect.objectContaining({
            platforms: expect.objectContaining({
              claude: expect.objectContaining({ claudeNativeBackend: "tmux" }),
            }),
          }),
        }),
        SAVE_OPTIONS,
      ),
    );
  });

  test("trims and deduplicates environment patterns and allowed domains", async () => {
    const view = renderInAppCommandScope(<GlobalSettings activeSection="general" />);
    // Env patterns are filenames, so `.ENV` is a different pattern from `.env`
    // and must survive; domains are DNS names, so case is irrelevant there.
    fireEvent.change(screen.getByPlaceholderText(".env, .env.local"), {
      target: { value: " .env , .env.local, .env, .ENV,  " },
    });
    view.rerender(<GlobalSettings activeSection="network" />);
    fireEvent.change(screen.getByPlaceholderText(/github\.com/), {
      target: { value: " Example.com\napi.example.com\nexample.com\nEXAMPLE.COM\n " },
    });
    await flushAutoSave();

    await waitFor(() =>
      expect(mockPatchGlobalConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          envFilePatterns: [".env", ".env.local", ".ENV"],
          // First spelling typed wins, in first-occurrence order.
          allowedDomains: ["Example.com", "api.example.com"],
        }),
        SAVE_OPTIONS,
      ),
    );
  });

  test("preserves the tmux Claude model preference when saving unrelated settings", async () => {
    appCommandStore(configStore).setState((state) => ({
      ...state,
      config: {
        ...state.config,
        global: {
          ...state.config.global,
          agentSettings: { platforms: { claude: { model: "default" } } },
        },
      },
    }));

    renderInAppCommandScope(<GlobalSettings activeSection="codex" />);

    // Each platform pane labels its own mode group, so the query cannot pick up
    // another platform's control.
    const codexMode = screen.getByRole("radiogroup", { name: "Codex mode" });
    fireEvent.click(within(codexMode).getByRole("radio", { name: /^Terminal/ }));
    await flushAutoSave();

    await waitFor(() => {
      expect(mockPatchGlobalConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          agentSettings: {
            platforms: { claude: { model: "default" }, codex: { mode: "terminal" } },
          },
        }),
        SAVE_OPTIONS,
      );
    });
  });

  test("preserves max and ultra Codex preferences when saving unrelated settings", async () => {
    for (const effort of ["max", "ultra"] as const) {
      appCommandStore(configStore).setState((state) => ({
        ...state,
        config: {
          ...state.config,
          global: {
            ...state.config.global,
            agentSettings: {
              platforms: { codex: { model: "gpt-5.6-sol", reasoningEffort: effort } },
            },
          },
        },
      }));
      const { unmount } = renderInAppCommandScope(<GlobalSettings activeSection="codex" />);

      fireEvent.click(
        within(screen.getByRole("radiogroup", { name: "Codex mode" })).getByRole("radio", {
          name: /^Terminal/,
        }),
      );
      await flushAutoSave();

      await waitFor(() => {
        expect(mockPatchGlobalConfig).toHaveBeenLastCalledWith(
          expect.objectContaining({
            agentSettings: expect.objectContaining({
              platforms: expect.objectContaining({
                codex: expect.objectContaining({ model: "gpt-5.6-sol", reasoningEffort: effort }),
              }),
            }),
          }),
          SAVE_OPTIONS,
        );
      });
      unmount();
      mockPatchGlobalConfig.mockClear();
    }
  });

  test("validates domains locally, tests valid domains, and clears invalid input", async () => {
    mockTestDomainResolution.mockResolvedValueOnce([
      { domain: "example.com", valid: true, resolvable: true, ips: [], error: null },
    ]);
    renderInAppCommandScope(<GlobalSettings activeSection="network" />);
    const domains = screen.getByPlaceholderText(/github\.com/) as HTMLTextAreaElement;

    fireEvent.change(domains, { target: { value: "not a domain" } });
    expect(screen.getByText("Invalid domain or port: not a domain")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Test DNS" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    await flushAutoSave();
    expect(mockPatchGlobalConfig).not.toHaveBeenCalled();

    fireEvent.change(domains, { target: { value: "example.com" } });
    fireEvent.click(screen.getByRole("button", { name: "Test DNS" }));
    await waitFor(() =>
      expect(mockTestDomainResolution).toHaveBeenCalledWith(["example.com"], undefined),
    );

    fireEvent.change(domains, { target: { value: "" } });
    expect(domains.value).toBe("");
    expect(screen.queryByText(/Invalid domain or port/) === null).toBe(true);
  });

  test("renders every DNS result state and recovers from a test failure", async () => {
    const logs = captureLogs();
    mockTestDomainResolution
      .mockResolvedValueOnce([
        { domain: "resolved.example", valid: true, resolvable: true, ips: [], error: null },
        { domain: "missing.example", valid: true, resolvable: false, ips: [], error: "Not found" },
        {
          domain: "invalid.example",
          valid: false,
          resolvable: false,
          ips: [],
          error: "Invalid response",
        },
      ])
      .mockRejectedValueOnce(new Error("resolver offline"));
    try {
      renderInAppCommandScope(<GlobalSettings activeSection="network" />);
      const domains = screen.getByPlaceholderText(/github\.com/);
      fireEvent.change(domains, {
        target: { value: "resolved.example\nmissing.example\ninvalid.example" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Test DNS" }));

      expect(await screen.findByText("resolved.example")).toBeTruthy();
      expect(screen.getByText("Not found")).toBeTruthy();
      expect(screen.getByText("Invalid response")).toBeTruthy();

      fireEvent.click(screen.getByRole("button", { name: "Test DNS" }));
      await waitFor(() => expect(mockTestDomainResolution).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(screen.getByRole("button", { name: "Test DNS" })).toBeTruthy());
      expect(logs.records()).toContainEqual(
        expect.objectContaining({
          level: "error",
          area: "web.settings",
          event: "domains.test-failed",
          fields: { error: expect.objectContaining({ message: "resolver offline" }) },
        }),
      );
      expect(logs.lines.join("\n")).not.toContain("resolved.example");
    } finally {
      logs.restore();
    }
  });

  test("propagates changed GitHub credentials without failing a saved config", async () => {
    mockPropagateGithubCredentialsToContainers.mockResolvedValueOnce({
      updated: ["container-1"],
      failed: [],
    });
    renderInAppCommandScope(<GlobalSettings activeSection="version-control" />);

    await chooseContainerCredential("Personal access token");
    const token = screen.getByLabelText("GitHub token");
    fireEvent.change(token, { target: { value: "new-token" } });
    fireEvent.blur(token);

    await waitFor(() =>
      expect(mockPropagateGithubCredentialsToContainers).toHaveBeenCalledWith(undefined),
    );
    await waitFor(() =>
      expect(mockToastSuccess).toHaveBeenCalledWith("Updated GitHub credentials in 1 container(s)"),
    );
  });

  test("keeps the config saved and offers a retry when credential propagation throws", async () => {
    mockPropagateGithubCredentialsToContainers.mockRejectedValueOnce(
      new Error("container unavailable"),
    );
    renderInAppCommandScope(<GlobalSettings activeSection="version-control" />);

    await chooseContainerCredential("Personal access token");
    await flushAutoSave();

    await waitFor(() =>
      expect(mockPropagateGithubCredentialsToContainers).toHaveBeenCalledTimes(1),
    );
    expect(mockToastError).toHaveBeenCalledWith("Settings saved, but containers were not updated", {
      description: "container unavailable",
    });
    expect(appCommandStore(configStore).getState().config.global.containerGitHubCredential).toBe(
      "pat",
    );
  });

  test("reports partial GitHub credential propagation failures with affected containers", async () => {
    mockPropagateGithubCredentialsToContainers.mockResolvedValueOnce({
      updated: ["environment-1"],
      failed: [["environment-2", "container unavailable"]],
    });
    renderInAppCommandScope(<GlobalSettings activeSection="version-control" />);

    await chooseContainerCredential("Personal access token");
    await flushAutoSave();

    await waitFor(() =>
      expect(mockToastError).toHaveBeenCalledWith(
        "Settings saved, but some containers were not updated",
        {
          description: "Updated 1 container(s). Failed: environment-2: container unavailable.",
        },
      ),
    );
  });

  test("truncates long GitHub credential propagation failure details", async () => {
    mockPropagateGithubCredentialsToContainers.mockResolvedValueOnce({
      updated: [],
      failed: [
        ["environment-1", "failed one"],
        ["environment-2", "failed two"],
        ["environment-3", "failed three"],
        ["environment-4", "failed four"],
        ["environment-5", "failed five"],
      ],
    });
    renderInAppCommandScope(<GlobalSettings activeSection="version-control" />);
    await chooseContainerCredential("Personal access token");
    await flushAutoSave();

    await waitFor(() =>
      expect(mockToastError).toHaveBeenCalledWith(
        "Settings saved, but some containers were not updated",
        {
          description:
            "Failed: environment-1: failed one; environment-2: failed two; environment-3: failed three; and 2 more.",
        },
      ),
    );
  });

  test("reports complete GitHub credential propagation failures and retries automatically", async () => {
    mockPropagateGithubCredentialsToContainers.mockResolvedValueOnce({
      updated: [],
      failed: [
        ["environment-1", "container unavailable"],
        ["environment-2", "permission denied"],
      ],
    });
    mockPropagateGithubCredentialsToContainers.mockResolvedValueOnce({
      updated: ["environment-1", "environment-2"],
      failed: [],
    });
    renderInAppCommandScope(<GlobalSettings activeSection="version-control" />);

    await chooseContainerCredential("Personal access token");
    await flushAutoSave();

    await waitFor(() =>
      expect(mockToastError).toHaveBeenCalledWith(
        "Settings saved, but some containers were not updated",
        {
          description:
            "Failed: environment-1: container unavailable; environment-2: permission denied.",
        },
      ),
    );

    // A partial propagation failure stays pending, so the next auto-save retries
    // it without another edit.
    await flushAutoSave();
    await waitFor(() =>
      expect(mockPropagateGithubCredentialsToContainers).toHaveBeenCalledTimes(2),
    );
    expect(mockToastSuccess).toHaveBeenCalledWith("Updated GitHub credentials in 2 container(s)");
  });

  test("reports persistence failures from auto-save", async () => {
    mockPatchGlobalConfig.mockRejectedValueOnce(new Error("disk full"));
    renderInAppCommandScope(<GlobalSettings activeSection="codex" />);

    const mode = screen.getByRole("radiogroup", { name: "Codex mode" });
    fireEvent.click(within(mode).getByRole("radio", { name: /^Terminal/ }));
    await flushAutoSave();

    await waitFor(() =>
      expect(mockToastError).toHaveBeenCalledWith("Failed to save settings", {
        description: "disk full",
      }),
    );
    expect(mockPatchGlobalConfig).toHaveBeenCalledTimes(1);
  });

  test("saves the experimental scheduling switch, off by default", async () => {
    renderInAppCommandScope(<GlobalSettings activeSection="experimental" />);

    const toggle = screen.getByRole("switch", { name: "Enable scheduling" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(toggle);
    await flushAutoSave();

    await waitFor(() => {
      expect(mockPatchGlobalConfig).toHaveBeenCalledWith(
        expect.objectContaining({ experimentalScheduling: true }),
        SAVE_OPTIONS,
      );
    });
  });

  test("saves the experimental self-improvement switch, off by default", async () => {
    renderInAppCommandScope(<GlobalSettings activeSection="experimental" />);

    const toggle = screen.getByRole("switch", { name: "Enable self-improvement" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(toggle);
    await flushAutoSave();

    await waitFor(() => {
      expect(mockPatchGlobalConfig).toHaveBeenCalledWith(
        expect.objectContaining({ experimentalSelfImprovement: true }),
        SAVE_OPTIONS,
      );
    });
  });

  test("offers the direct transport only in a local desktop window, on by default", async () => {
    const name = "Use the direct transport for new windows";
    const original = window.orkestrator;
    const originalGateway = window.orkestratorGateway;
    try {
      window.orkestrator = undefined;
      const browser = renderInAppCommandScope(<GlobalSettings activeSection="experimental" />);
      expect(screen.queryByRole("switch", { name }) === null).toBe(true);
      browser.unmount();

      window.orkestrator = { ...original, isolatedViewState: true } as NonNullable<typeof original>;
      window.orkestratorGateway = { enabled: true, desktop: true, baseUrl: "https://desk.example" };
      const remote = renderInAppCommandScope(<GlobalSettings activeSection="experimental" />);
      expect(screen.queryByRole("switch", { name }) === null).toBe(true);
      remote.unmount();

      window.orkestratorGateway = undefined;
      renderInAppCommandScope(<GlobalSettings activeSection="experimental" />);
      const toggle = screen.getByRole("switch", { name });
      // Unset is on (to-do 4501 task 2); turning it off stores an explicit `false`.
      expect(toggle.getAttribute("aria-checked")).toBe("true");
      fireEvent.click(toggle);
      await flushAutoSave();
      await waitFor(() => {
        expect(mockPatchGlobalConfig).toHaveBeenCalledWith(
          expect.objectContaining({ localWindowGatewayTransport: false }),
          SAVE_OPTIONS,
        );
      });
    } finally {
      window.orkestrator = original;
      window.orkestratorGateway = originalGateway;
    }
  });

  test("keeps a stored explicit false off for the direct transport", async () => {
    const original = window.orkestrator;
    const originalGateway = window.orkestratorGateway;
    try {
      window.orkestrator = { ...original, isolatedViewState: true } as NonNullable<typeof original>;
      window.orkestratorGateway = undefined;
      appCommandStore(configStore).setState((state) => ({
        config: {
          ...state.config,
          global: { ...state.config.global, localWindowGatewayTransport: false },
        },
      }));
      renderInAppCommandScope(<GlobalSettings activeSection="experimental" />);
      const toggle = screen.getByRole("switch", {
        name: "Use the direct transport for new windows",
      });
      expect(toggle.getAttribute("aria-checked")).toBe("false");
    } finally {
      window.orkestrator = original;
      window.orkestratorGateway = originalGateway;
    }
  });

  test("saves the experimental graphs switch, off by default", async () => {
    renderInAppCommandScope(<GlobalSettings activeSection="experimental" />);

    const toggle = screen.getByRole("switch", { name: "Enable graphs" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(toggle);
    await flushAutoSave();

    await waitFor(() => {
      expect(mockPatchGlobalConfig).toHaveBeenCalledWith(
        expect.objectContaining({ experimentalGraphs: true }),
        SAVE_OPTIONS,
      );
    });
  });

  test("saves the experimental tmux mode switch, off by default", async () => {
    renderInAppCommandScope(<GlobalSettings activeSection="experimental" />);

    const toggle = screen.getByRole("switch", { name: "Enable tmux mode" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(toggle);
    await flushAutoSave();

    await waitFor(() => {
      expect(mockPatchGlobalConfig).toHaveBeenCalledWith(
        expect.objectContaining({ experimentalTmux: true }),
        SAVE_OPTIONS,
      );
    });
  });

  test("saves false when graphs are switched off and restores it when settings reopen", async () => {
    appCommandStore(configStore)
      .getState()
      .setConfig({
        ...appCommandStore(configStore).getState().config,
        global: {
          ...appCommandStore(configStore).getState().config.global,
          experimentalGraphs: true,
        },
      });
    const { unmount } = renderInAppCommandScope(<GlobalSettings activeSection="experimental" />);
    const toggle = screen.getByRole("switch", { name: "Enable graphs" });
    expect(toggle.getAttribute("aria-checked")).toBe("true");

    fireEvent.click(toggle);
    await flushAutoSave();
    await waitFor(() => {
      expect(mockPatchGlobalConfig).toHaveBeenCalledWith(
        expect.objectContaining({ experimentalGraphs: false }),
        SAVE_OPTIONS,
      );
      expect(appCommandStore(configStore).getState().config.global.experimentalGraphs).toBe(false);
    });
    unmount();

    renderInAppCommandScope(<GlobalSettings activeSection="experimental" />);
    expect(screen.getByRole("switch", { name: "Enable graphs" }).getAttribute("aria-checked")).toBe(
      "false",
    );
    expect(mockPatchGlobalConfig).toHaveBeenCalledTimes(1);
  });

  test("flushes a pending debounced edit when the form unmounts", async () => {
    const { unmount } = renderInAppCommandScope(<GlobalSettings activeSection="general" />);

    fireEvent.change(screen.getByPlaceholderText(".env, .env.local"), {
      target: { value: ".env" },
    });
    unmount();

    await waitFor(() => expect(mockPatchGlobalConfig).toHaveBeenCalledTimes(1));
    await flushAutoSave();
    expect(mockPatchGlobalConfig).toHaveBeenCalledTimes(1);
    expect(mockPatchGlobalConfig.mock.calls[0]?.[0]).toMatchObject({
      envFilePatterns: [".env"],
    });
  });

  test("does not save a valid edit before its debounce callback runs", async () => {
    renderInAppCommandScope(<GlobalSettings activeSection="general" />);
    fireEvent.change(screen.getByPlaceholderText(".env, .env.local"), {
      target: { value: ".env" },
    });

    expect(autoSaveClock.pendingCount()).toBe(1);
    expect(mockPatchGlobalConfig).not.toHaveBeenCalled();
    await flushAutoSave();
    expect(mockPatchGlobalConfig).toHaveBeenCalledTimes(1);
  });

  test("writes once with the final value after a sustained edit burst", async () => {
    renderInAppCommandScope(<GlobalSettings activeSection="general" />);
    const env = screen.getByPlaceholderText(".env, .env.local");

    fireEvent.change(env, { target: { value: ".env" } });
    await act(async () => {
      await Promise.resolve();
    });
    fireEvent.change(env, { target: { value: ".env.local" } });
    await act(async () => {
      await Promise.resolve();
    });
    fireEvent.change(env, { target: { value: ".env.local, .env.production" } });
    await flushAutoSave();

    await waitFor(() => expect(mockPatchGlobalConfig).toHaveBeenCalledTimes(1));
    expect(mockPatchGlobalConfig.mock.calls[0]?.[0]).toMatchObject({
      envFilePatterns: [".env.local", ".env.production"],
    });
  });

  test("does not re-save a value that normalizes to the stored config", async () => {
    appCommandStore(configStore).setState((state) => ({
      config: {
        ...state.config,
        global: { ...state.config.global, envFilePatterns: [".env"] },
      },
    }));
    renderInAppCommandScope(<GlobalSettings activeSection="general" />);

    fireEvent.change(screen.getByPlaceholderText(".env, .env.local"), {
      target: { value: ".env " },
    });
    await flushAutoSave();
    await flushAutoSave();

    expect(mockPatchGlobalConfig).not.toHaveBeenCalled();
  });

  test("settles after saving a value that normalizes to the same config", async () => {
    renderInAppCommandScope(<GlobalSettings activeSection="general" />);

    fireEvent.change(screen.getByPlaceholderText(".env, .env.local"), {
      target: { value: ".env, .env" },
    });
    await flushAutoSave();
    await flushAutoSave();

    expect(mockPatchGlobalConfig).toHaveBeenCalledTimes(1);
    expect(mockPatchGlobalConfig.mock.calls[0]?.[0]).toMatchObject({
      envFilePatterns: [".env"],
    });
  });

  test("keeps an edit made while an auto-save is in flight", async () => {
    const firstSave = deferred<any>();
    mockPatchGlobalConfig.mockImplementationOnce(() => firstSave.promise);
    renderInAppCommandScope(<GlobalSettings activeSection="general" />);
    const env = screen.getByPlaceholderText(".env, .env.local") as HTMLInputElement;

    fireEvent.change(env, { target: { value: ".env" } });
    await flushAutoSave();
    expect(mockPatchGlobalConfig).toHaveBeenCalledTimes(1);

    fireEvent.change(env, { target: { value: ".env.local" } });
    expect(env.value).toBe(".env.local");

    await act(async () => {
      firstSave.resolve({
        version: "1.0",
        global: {
          ...appCommandStore(configStore).getState().config.global,
          envFilePatterns: [".env"],
        },
        repositories: {},
      });
      await firstSave.promise;
    });
    await flushAutoSave();

    expect(env.value).toBe(".env.local");
    await waitFor(() => expect(mockPatchGlobalConfig).toHaveBeenCalledTimes(2));
    expect(mockPatchGlobalConfig.mock.calls[1]?.[0]).toMatchObject({
      envFilePatterns: [".env.local"],
    });
  });

  test("shows why a blocked form is not saving", async () => {
    renderInAppCommandScope(<GlobalSettings activeSection="network" />);

    fireEvent.change(screen.getByPlaceholderText(/github\.com/), {
      target: { value: "not a domain" },
    });

    expect(await screen.findByText(/Not saved —/)).toBeTruthy();
    expect(screen.getByText(/Fix the allowed-domain errors in Network/)).toBeTruthy();
  });

  test("an invalid gateway token does not block saving an unrelated section", async () => {
    const view = renderInAppCommandScope(<GlobalSettings activeSection="web-client" />);
    const gatewayToken = (await screen.findByDisplayValue(
      "gateway-token-123456",
    )) as HTMLInputElement;
    fireEvent.change(gatewayToken, { target: { value: "short" } });

    view.rerender(<GlobalSettings activeSection="general" />);
    fireEvent.change(screen.getByPlaceholderText(".env, .env.local"), {
      target: { value: ".env" },
    });
    await flushAutoSave();

    await waitFor(() =>
      expect(mockPatchGlobalConfig).toHaveBeenCalledWith(
        expect.objectContaining({ envFilePatterns: [".env"] }),
        SAVE_OPTIONS,
      ),
    );
  });

  test("stops retrying a persistently failing GitHub credential propagation", async () => {
    mockPropagateGithubCredentialsToContainers.mockResolvedValue({
      updated: [],
      failed: [["environment-1", "container unavailable"]],
    });
    renderInAppCommandScope(<GlobalSettings activeSection="version-control" />);
    await chooseContainerCredential("Personal access token");

    // The source change is a select, so it is saved and propagated at once
    // (ui-performance 2006, FB-10a); each failure keeps the form dirty and
    // re-arms the debounce until the bounded retries are spent.
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      if (attempt > 1) {
        await waitFor(() => expect(autoSaveClock.pendingCount()).toBe(1));
        await flushAutoSave();
      }
      await waitFor(() =>
        expect(mockPropagateGithubCredentialsToContainers).toHaveBeenCalledTimes(attempt),
      );
      await screen.findByText(attempt < 3 ? "Unsaved changes" : "All changes saved.");
    }

    // The final save left nothing to retry: no debounce is armed, so no later
    // save can run without a new edit.
    expect(autoSaveClock.pendingCount()).toBe(0);
    expect(mockPatchGlobalConfig).toHaveBeenCalledTimes(3);
    const failureToasts = mockToastError.mock.calls.filter(([message]) =>
      String(message).includes("containers were not updated"),
    );
    expect(failureToasts).toHaveLength(1);
  });

  test("keeps a rejected credential edit across an unrelated store write", async () => {
    const logs = captureLogs();
    mockSetGitHubToken.mockRejectedValueOnce(new Error("keychain unavailable"));
    try {
      renderInAppCommandScope(<GlobalSettings activeSection="version-control" />);
      fireEvent.click(screen.getByRole("switch", { name: "Use host GitHub CLI credentials" }));
      await flushAutoSave();

      const token = screen.getByLabelText("GitHub token") as HTMLInputElement;
      fireEvent.change(token, { target: { value: "replacement-token" } });
      fireEvent.blur(token);
      await waitFor(() =>
        expect(mockToastError).toHaveBeenCalledWith("Failed to save settings", {
          description: "keychain unavailable",
        }),
      );

      act(() => {
        appCommandStore(configStore).setState((state) => ({
          config: {
            ...state.config,
            global: { ...state.config.global, allowedDomains: ["example.com"] },
          },
        }));
      });

      expect(token.value).toBe("replacement-token");
    } finally {
      logs.restore();
    }
  });
});
