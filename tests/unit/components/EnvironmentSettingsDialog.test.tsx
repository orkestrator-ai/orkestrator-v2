import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { captureLogs } from "@orkestrator/protocol/testing/log-capture";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { configStore } from "@/stores/configStore";
import { DockerAvailabilityProvider } from "@/contexts/DockerAvailabilityContext";
import type { AgentExtensionCatalog, AgentSkillProvider } from "@/lib/backend";
import {
  listEnvironmentSkills,
  readEnvironmentSkill,
} from "@/components/environments/environment-skill-loaders";
import type { Environment } from "@/types";
import { mockToastError, mockToastSuccess } from "../../mocks/sonner";
import { appCommandStore } from "../../../apps/web/src/test/app-command-store";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolveFn, rejectFn) => {
    resolve = resolveFn;
    reject = rejectFn;
  });
  return { promise, resolve, reject };
}

function clickAgentTab(name: string) {
  const tab = screen.getByRole("tab", { name });
  fireEvent.mouseDown(tab);
  fireEvent.focus(tab);
}

function defaultExtensionCatalogs(): AgentExtensionCatalog[] {
  return [
    {
      agent: "claude",
      mcpServers: [{ name: "claude-docs", status: "connected" }],
      plugins: [{ name: "claude-review", status: "configured", source: "user" }],
    },
    {
      agent: "codex",
      mcpServers: [{ name: "codex-github", status: "configured" }],
      plugins: [{ name: "codex-browser", status: "configured", source: "bundled" }],
    },
    {
      agent: "cursor",
      mcpServers: [{ name: "cursor-linear", status: "configured" }],
      plugins: [{ name: "cursor-review", status: "configured", source: "user" }],
    },
    {
      agent: "grok",
      mcpServers: [{ name: "grok-filesystem", status: "configured" }],
      plugins: [{ name: "grok-superpowers", status: "configured" }],
    },
    {
      agent: "opencode",
      mcpServers: [{ name: "opencode-linear", status: "disabled" }],
      plugins: [{ name: "@team/opencode-review", status: "configured" }],
    },
    {
      agent: "pi",
      mcpServers: [],
      plugins: [{ name: "pi-project-extension", status: "configured", source: "project" }],
    },
  ];
}

/** Swapped per test so each one controls timing and failure of the load. */
let extensionHandler: (
  environmentId: string,
  options?: { refresh?: boolean },
) => Promise<AgentExtensionCatalog[]> = async () => defaultExtensionCatalogs();

let mockSection = "defaults";
const mockUpdateEnvironmentAgentSettings = mock(
  async (environmentId: string, agentSettings: unknown) => ({
    ...makeEnvironment(),
    id: environmentId,
    agentSettings: agentSettings as Environment["agentSettings"],
  }),
);
const mockGetEnvironmentExtensions = mock(
  (environmentId: string, options?: { refresh?: boolean }) =>
    extensionHandler(environmentId, options),
);
const mockListEnvironmentAgentSkills = mock(
  async (environmentId: string, provider: AgentSkillProvider) => ({
    provider,
    roots: [
      {
        path: `/workspace/.${provider}/skills`,
        label: `./.${provider}/skills`,
        scope: "project" as const,
        exists: true,
        skillCount: 1,
      },
    ],
    skills: [`${provider}-skill`, `${provider}-second`].map((name) => ({
      id: `/workspace/.${provider}/skills/${name}/SKILL.md`,
      name,
      description: `${provider} environment skill`,
      filePath: `/workspace/.${provider}/skills/${name}/SKILL.md`,
      location: `./.${provider}/skills/${name}`,
      scope: "project" as const,
      shadowed: false,
    })),
    errors: [],
    environmentId,
  }),
);
const mockReadEnvironmentAgentSkill = mock(
  async (_environmentId: string, provider: AgentSkillProvider, filePath: string) => ({
    path: filePath,
    content: `---\nname: ${provider}-skill\n---\n\n# ${provider} skill`,
    truncated: false,
  }),
);
const mockUpdateAllowedDomains = mock(async (_id: string, _domains: string[]) => makeEnvironment());
const mockUpdatePortMappings = mock(async () => makeEnvironment());
const mockSyncEnvironmentStatus = mock(async () => makeEnvironment());
const receipt = {
  installationId: "node",
  namespace: "ns",
  operation: {
    operationId: "op",
    revision: 2,
    state: "succeeded" as const,
    stage: "saved",
    actions: [],
  },
};
const readSettings = mock(
  async (_target: {
    targetId: string;
    requestId?: string;
  }): Promise<import("@orkestrator/protocol/contract/domains/projects").SettingsSaveSnapshot> =>
    receipt,
);
const saveSettings = mock(
  async ({ changes }: { changes: { field: string; before: unknown; after: unknown }[] }) => {
    return { ...receipt, updated: Object.fromEntries(changes.map((c) => [c.field, c.after])) };
  },
);
const actualBackend = await import("../../../apps/web/src/lib/backend");

mock.module("@/lib/backend", () => ({
  ...actualBackend,
  getSettingsSave: readSettings,
  saveWorkspaceSettings: saveSettings,
  getEnvironment: async () => ({
    ...makeEnvironment(),
    ...Object.fromEntries(
      (saveSettings.mock.calls.at(-1)?.[0].changes ?? []).map((c) => [c.field, c.after]),
    ),
  }),
  getEnvironmentExtensions: mockGetEnvironmentExtensions,
  listEnvironmentAgentSkills: mockListEnvironmentAgentSkills,
  readEnvironmentAgentSkill: mockReadEnvironmentAgentSkill,
  updateEnvironmentAgentSettings: mockUpdateEnvironmentAgentSettings,
  renameEnvironment: mock(async (_id: string, name: string) => ({ ...makeEnvironment(), name })),
  updateEnvironmentAllowedDomains: mockUpdateAllowedDomains,
  updatePortMappings: mockUpdatePortMappings,
  syncEnvironmentStatus: mockSyncEnvironmentStatus,
  testDomainResolution: mock(async () => []),
}));

let capturedMenuItems: Array<{ id: string }> = [];
let capturedDefaultSection: string | undefined;

mock.module("@/components/settings/FullscreenSettingsLayout", () => ({
  FullscreenSettingsLayout: ({
    open,
    children,
    headerActions,
    menuItems,
    defaultSection,
  }: {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    title: string;
    menuItems: unknown[];
    children: (section: string) => React.ReactNode;
    headerActions?: React.ReactNode;
    defaultSection?: string;
  }) => {
    capturedMenuItems = menuItems as Array<{ id: string }>;
    capturedDefaultSection = defaultSection;
    if (!open) return null;
    return (
      <div data-testid="settings-layout">
        <div data-testid="settings-content">{children(mockSection)}</div>
        {headerActions && <div data-testid="settings-header-actions">{headerActions}</div>}
      </div>
    );
  },
}));

const { EnvironmentSettingsDialog } =
  await import("../../../apps/web/src/components/environments/EnvironmentSettingsDialog");

function makeEnvironment(overrides: Partial<Environment> = {}): Environment {
  return {
    id: "env-1",
    projectId: "project-1",
    name: "test-env",
    branch: "main",
    containerId: "container-1",
    status: "stopped",
    prUrl: null,
    prState: null,
    hasMergeConflicts: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    networkAccessMode: "full",
    order: 0,
    environmentType: "containerized",
    ...overrides,
  };
}

test("environment skill loaders reject Antigravity without calling the backend", async () => {
  const backend = {
    listEnvironmentAgentSkills: mockListEnvironmentAgentSkills,
    readEnvironmentAgentSkill: mockReadEnvironmentAgentSkill,
  };
  const message = "Antigravity's environment skills are not discovered";
  await expect(listEnvironmentSkills(backend, "env-1", "antigravity")).rejects.toThrow(message);
  await expect(
    readEnvironmentSkill(backend, "env-1", "antigravity", "/workspace/skill/SKILL.md"),
  ).rejects.toThrow(message);
  expect(mockListEnvironmentAgentSkills).not.toHaveBeenCalled();
  expect(mockReadEnvironmentAgentSkill).not.toHaveBeenCalled();
});

describe("EnvironmentSettingsDialog", () => {
  beforeEach(() => {
    cleanup();
    mockSection = "defaults";
    readSettings.mockReset();
    readSettings.mockResolvedValue(receipt);
    saveSettings.mockClear();
    mockUpdateEnvironmentAgentSettings.mockClear();
    mockGetEnvironmentExtensions.mockClear();
    mockListEnvironmentAgentSkills.mockClear();
    mockReadEnvironmentAgentSkill.mockClear();
    mockUpdatePortMappings.mockClear();
    mockUpdateAllowedDomains.mockClear();
    mockSyncEnvironmentStatus.mockClear();
    extensionHandler = async () => defaultExtensionCatalogs();
    capturedMenuItems = [];
    mockToastSuccess.mockClear();
    mockToastError.mockClear();

    appCommandStore(configStore).setState({
      config: {
        version: "1.0",
        global: {
          containerResources: { cpuCores: 2, memoryGb: 4 },
          envFilePatterns: [],
          allowedDomains: [],
          enabledAgentPlatforms: ["claude", "codex", "opencode"],
          agentSettings: {
            defaultAgent: "claude",
            platforms: {
              claude: { mode: "terminal", claudeNativeBackend: "sdk" },
              codex: { mode: "native", model: "gpt-5.3-codex", reasoningEffort: "medium" },
              opencode: { mode: "terminal", model: "opencode/grok-code" },
            },
          },
          terminalAppearance: {
            fontFamily: "Fira Code",
            fontSize: 14,
            backgroundColor: "#000000",
          },
          terminalScrollback: 5000,
        },
        repositories: {},
      },
      isLoading: false,
      error: null,
    });
  });

  afterEach(() => {
    cleanup();
  });

  test("network settings accept TCP and UDP entries, reject invalid ports and save entries intact", async () => {
    mockSection = "network";
    renderInAppCommandScope(
      <EnvironmentSettingsDialog
        open={true}
        onOpenChange={() => {}}
        environment={makeEnvironment({
          networkAccessMode: "restricted",
          allowedDomains: ["initial.example"],
        })}
        onUpdate={() => {}}
      />,
    );
    const editor = screen.getByRole("textbox");
    for (const invalid of ["service.example:0", "service.example:65536"]) {
      fireEvent.change(editor, { target: { value: invalid } });
      expect(screen.getByText(`Invalid domain or port: ${invalid}`)).toBeTruthy();
      expect(
        (screen.getByRole("button", { name: "Save changes" }) as HTMLButtonElement).disabled,
      ).toBe(true);
      expect(
        (screen.getByRole("button", { name: "Test DNS resolution" }) as HTMLButtonElement).disabled,
      ).toBe(true);
    }
    fireEvent.change(editor, {
      target: { value: "service.example:5432\nservice.example:443/udp" },
    });
    expect(screen.queryByText(/Invalid domain or port/) === null).toBe(true);
    expect(
      (screen.getByRole("button", { name: "Test DNS resolution" }) as HTMLButtonElement).disabled,
    ).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() =>
      expect(saveSettings.mock.calls[0]?.[0].changes).toEqual([
        expect.objectContaining({
          field: "allowedDomains",
          after: ["service.example:5432", "service.example:443/udp"],
        }),
      ]),
    );
  });

  test("switching to global defaults clears the environment allowed domains", async () => {
    mockSection = "network";
    renderInAppCommandScope(
      <EnvironmentSettingsDialog
        open
        onOpenChange={() => {}}
        environment={makeEnvironment({
          networkAccessMode: "restricted",
          allowedDomains: ["initial.example"],
        })}
        onUpdate={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole("switch"));
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() =>
      expect(saveSettings.mock.calls[0]?.[0].changes).toEqual([
        { field: "allowedDomains", before: ["initial.example"], after: [] },
      ]),
    );
  });

  test("lost reply discovers the exact request and does not issue a second write", async () => {
    mockSection = "general";
    const close = mock(() => {});
    saveSettings.mockRejectedValueOnce(new Error("reply lost"));
    renderInAppCommandScope(
      <EnvironmentSettingsDialog
        open
        environment={makeEnvironment()}
        onUpdate={() => {}}
        onOpenChange={close}
      />,
    );
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "new-name" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(close).toHaveBeenCalledWith(false));
    expect(saveSettings).toHaveBeenCalledTimes(1);
    const request = saveSettings.mock.calls[0]![0] as { requestId?: string };
    expect(request.requestId).toBeString();
    expect(readSettings).toHaveBeenCalledWith({
      kind: "environment",
      targetId: "env-1",
      requestId: request.requestId,
    });
  });

  test("switching away during a save and reopening restores the partial outcome and its retry", async () => {
    mockSection = "general";
    const close = mock(() => {});
    const view = (id: string) => (
      <EnvironmentSettingsDialog
        open
        environment={makeEnvironment({ id })}
        onUpdate={() => {}}
        onOpenChange={close}
      />
    );
    const pending = deferred<Awaited<ReturnType<typeof saveSettings>>>();
    saveSettings.mockImplementationOnce(() => pending.promise);
    const first = renderInAppCommandScope(view("env-1"));
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "new-name" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(saveSettings).toHaveBeenCalledTimes(1));
    first.rerender(view("env-2"));
    await act(async () => pending.resolve({ ...receipt, updated: {} }));
    expect(close).not.toHaveBeenCalled();
    first.unmount();
    readSettings.mockResolvedValue({
      ...receipt,
      operation: {
        ...receipt.operation,
        state: "partial",
        network: "failed",
        actions: ["retry-network", "review"],
      },
    });
    renderInAppCommandScope(view("env-1"));
    fireEvent.click(await screen.findByRole("button", { name: "Retry network update" }));
    await waitFor(() =>
      expect(saveSettings.mock.calls[1]?.[0]).toMatchObject({
        targetId: "env-1",
        changes: [],
        retryNetwork: "op",
      }),
    );
  });

  test("a delayed save cannot close a newer edit or reset it on a resource refresh", async () => {
    mockSection = "general";
    const close = mock(() => {});
    const view = (name: string) => (
      <EnvironmentSettingsDialog
        open
        onOpenChange={close}
        environment={makeEnvironment({ name })}
        onUpdate={() => {}}
      />
    );
    const pending = deferred<Awaited<ReturnType<typeof saveSettings>>>();
    saveSettings.mockImplementationOnce(() => pending.promise);
    const rendered = renderInAppCommandScope(view("old"));
    const input = screen.getByLabelText("Name") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "submitted" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(saveSettings).toHaveBeenCalledTimes(1));
    fireEvent.change(input, { target: { value: "newer" } });
    rendered.rerender(view("submitted"));
    await act(async () => pending.resolve({ ...receipt, updated: { name: "submitted" } }));
    expect(input.value).toBe("newer");
    expect(close).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() =>
      expect(saveSettings.mock.calls[1]?.[0].changes).toEqual([
        { field: "name", before: "submitted", after: "newer" },
      ]),
    );
  });

  test("a rename issues no allowed-domains write (ui-performance 2006, FB-10g)", async () => {
    mockSection = "general";
    const onOpenChange = mock(() => {});
    renderInAppCommandScope(
      <EnvironmentSettingsDialog
        open={true}
        onOpenChange={onOpenChange}
        environment={makeEnvironment({
          networkAccessMode: "restricted",
          allowedDomains: ["initial.example"],
        })}
        onUpdate={() => {}}
      />,
    );
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "renamed-env" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(saveSettings.mock.calls[0]?.[0].changes).toEqual([
      expect.objectContaining({ field: "name", after: "renamed-env" }),
    ]);
    expect(mockUpdateAllowedDomains).not.toHaveBeenCalled();
  });

  test("saves a Codex mode override from the Codex tab", async () => {
    mockSection = "codex";
    const onUpdate = mock(() => {});

    renderInAppCommandScope(
      <EnvironmentSettingsDialog
        open={true}
        onOpenChange={() => {}}
        environment={makeEnvironment()}
        onUpdate={onUpdate}
      />,
    );

    // Each platform has its own tab now, so choosing a mode for Codex cannot
    // move Claude or OpenCode the way the old shared control did.
    fireEvent.click(screen.getByRole("radio", { name: /^Terminal/ }));
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));

    await waitFor(() => {
      expect(saveSettings.mock.calls[0]?.[0].changes).toEqual([
        expect.objectContaining({
          field: "agentSettings",
          after: { platforms: { codex: { mode: "terminal" } } },
        }),
      ]);
    });
    expect(mockUpdateEnvironmentAgentSettings).not.toHaveBeenCalled();
    expect(onUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        agentSettings: { platforms: { codex: { mode: "terminal" } } },
      }),
    );
  });

  test("opens on the section it was asked for", () => {
    const dialog = (initialSection?: string) => (
      <EnvironmentSettingsDialog
        open={true}
        onOpenChange={() => undefined}
        environment={makeEnvironment({ status: "running", containerId: "container-1" })}
        onUpdate={() => undefined}
        initialSection={initialSection}
      />
    );
    const { rerender } = renderInAppCommandScope(dialog("container"));
    expect(capturedDefaultSection).toBe("container");
    rerender(dialog());
    expect(capturedDefaultSection).toBeUndefined();
  });

  test("offers a tab per enabled platform, in platform order", () => {
    extensionHandler = () => new Promise(() => undefined);
    renderInAppCommandScope(
      <EnvironmentSettingsDialog
        open={true}
        onOpenChange={() => {}}
        environment={makeEnvironment()}
        onUpdate={() => {}}
      />,
    );

    // The section list is the tab strip. Every enabled platform gets one, in
    // the order `AGENT_PLATFORMS` declares, so the three dialogs agree.
    // Every enabled platform gets a tab, in the order `AGENT_PLATFORMS`
    // declares, so all three settings dialogs list them identically.
    expect(capturedMenuItems.map((item) => item.id)).toEqual([
      "general",
      "defaults",
      "policy",
      "claude",
      "codex",
      "opencode",
      "network",
      "ports",
      "container",
      "previews",
      "extensions",
    ]);
  });

  test("uses top agent tabs and shows MCP servers, plugins, and skills for each agent", async () => {
    mockSection = "extensions";

    renderInAppCommandScope(
      <EnvironmentSettingsDialog
        open={true}
        onOpenChange={() => {}}
        environment={makeEnvironment()}
        onUpdate={() => {}}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("claude-docs")).toBeTruthy();
    });

    // Scoped to this tablist: a document-wide role query also matched tabs left
    // in the shared happy-dom document by whichever file shared this worker.
    const tabList = screen.getByRole("tablist", { name: "Agent extensions" });
    const tabs = within(tabList).getAllByRole("tab");
    expect(tabs.map((tab) => tab.textContent?.trim())).toEqual([
      "Claude",
      "Codex",
      "Cursor",
      "Grok",
      "OpenCode",
      "Pi",
    ]);
    // Six tabs do not fit one row at a narrow width. happy-dom does not lay
    // out, so the class contract stands in for the measurement: a fixed row
    // height with no wrapping is what clipped the two agents added last.
    expect(tabList.classList.contains("flex-wrap")).toBe(true);
    expect(tabList.className).not.toMatch(/(?:^|\s|:)!?(?:h|size)-(?!auto\b|fit\b|min\b|max\b)\S+/);
    expect(screen.getByText("claude-review")).toBeTruthy();
    await waitFor(() => expect(screen.getAllByText("claude-skill").length).toBeGreaterThan(0));
    expect(screen.getByText("Project")).toBeTruthy();

    clickAgentTab("Codex");
    await waitFor(() => expect(screen.getByText("codex-github")).toBeTruthy());
    expect(screen.getByText("codex-browser")).toBeTruthy();
    await waitFor(() => expect(screen.getAllByText("codex-skill").length).toBeGreaterThan(0));

    clickAgentTab("Cursor");
    await waitFor(() => expect(screen.getByText("cursor-linear")).toBeTruthy());
    expect(screen.getByText("cursor-review")).toBeTruthy();
    await waitFor(() => expect(screen.getAllByText("cursor-skill").length).toBeGreaterThan(0));

    clickAgentTab("Grok");
    await waitFor(() => expect(screen.getByText("grok-filesystem")).toBeTruthy());
    expect(screen.getByText("grok-superpowers")).toBeTruthy();
    await waitFor(() => expect(screen.getAllByText("grok-skill").length).toBeGreaterThan(0));

    clickAgentTab("OpenCode");
    await waitFor(() => expect(screen.getByText("opencode-linear")).toBeTruthy());
    expect(screen.getByText("@team/opencode-review")).toBeTruthy();
    await waitFor(() => expect(screen.getAllByText("opencode-skill").length).toBeGreaterThan(0));

    clickAgentTab("Pi");
    await waitFor(() => expect(screen.getByText("pi-project-extension")).toBeTruthy());
    expect(
      screen.getByText(
        "~/.pi/agent/mcp.json (native Pi sessions; containers also read .pi/mcp.json)",
      ),
    ).toBeTruthy();
    await waitFor(() => expect(screen.getAllByText("pi-skill").length).toBeGreaterThan(0));

    const skillCalls = mockListEnvironmentAgentSkills.mock.calls.map((call) => call.slice(0, 2));
    expect(skillCalls.every(([environmentId]) => environmentId === "env-1")).toBe(true);
    expect(new Set(skillCalls.map(([, provider]) => provider))).toEqual(
      new Set(["claude", "codex", "cursor", "grok", "opencode", "pi"]),
    );
    await waitFor(() => {
      const readCalls = mockReadEnvironmentAgentSkill.mock.calls;
      expect(readCalls.every(([environmentId]) => environmentId === "env-1")).toBe(true);
      expect(new Set(readCalls.map(([, provider]) => provider))).toEqual(
        new Set(["claude", "codex", "cursor", "grok", "opencode", "pi"]),
      );
    });
    expect(screen.queryByRole("button", { name: "Reveal skill in file manager" }) === null).toBe(
      true,
    );
    expect(mockGetEnvironmentExtensions).toHaveBeenCalledWith("env-1", {});
  });

  test("keeps each agent's scanned skills and selection when the tab is revisited", async () => {
    mockSection = "extensions";

    renderInAppCommandScope(
      <EnvironmentSettingsDialog
        open={true}
        onOpenChange={() => {}}
        environment={makeEnvironment()}
        onUpdate={() => {}}
      />,
    );

    await waitFor(() => expect(screen.getByRole("button", { name: /claude-second/ })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /claude-second/ }));
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: /claude-second/ }).getAttribute("aria-current"),
      ).toBe("true"),
    );

    clickAgentTab("Codex");
    await waitFor(() => expect(screen.getByRole("button", { name: /codex-skill/ })).toBeTruthy());
    clickAgentTab("Claude");

    // Scanning a skill tree inside an environment runs a process in the
    // container, so returning to a tab must reuse what it already has rather
    // than re-running the scan and dropping the user back to the first skill.
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: /claude-second/ }).getAttribute("aria-current"),
      ).toBe("true"),
    );
    expect(mockListEnvironmentAgentSkills.mock.calls.map(([, provider]) => provider)).toEqual([
      "claude",
      "codex",
    ]);
  });

  test("rescans an agent's skills on demand", async () => {
    mockSection = "extensions";

    renderInAppCommandScope(
      <EnvironmentSettingsDialog
        open={true}
        onOpenChange={() => {}}
        environment={makeEnvironment()}
        onUpdate={() => {}}
      />,
    );

    await waitFor(() => expect(screen.getAllByText("claude-skill").length).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole("button", { name: "Rescan skill directories" }));

    // Reusing a completed scan is what makes the Rescan button the only way to
    // pick up a skill written since the pane opened.
    await waitFor(() =>
      expect(mockListEnvironmentAgentSkills.mock.calls.map(([, provider]) => provider)).toEqual([
        "claude",
        "claude",
      ]),
    );
  });

  test("labels each item with its source, falling back to its status", async () => {
    mockSection = "extensions";
    extensionHandler = async () => [
      {
        agent: "claude",
        mcpServers: [
          { name: "with-source", status: "connected", source: "project" },
          { name: "without-source", status: "pending" },
        ],
        plugins: [],
      },
      { agent: "codex", mcpServers: [], plugins: [] },
      { agent: "opencode", mcpServers: [], plugins: [] },
    ];

    renderInAppCommandScope(
      <EnvironmentSettingsDialog
        open={true}
        onOpenChange={() => {}}
        environment={makeEnvironment()}
        onUpdate={() => {}}
      />,
    );

    await waitFor(() => expect(screen.getByText("with-source")).toBeTruthy());
    expect(screen.getByText("project")).toBeTruthy();
    // No source to show, so the status stands in for it.
    expect(screen.getByText("pending")).toBeTruthy();
  });

  test("summarises the configured extension count per agent", async () => {
    mockSection = "extensions";
    extensionHandler = async () => [
      {
        agent: "claude",
        mcpServers: [{ name: "only-one", status: "connected" }],
        plugins: [],
      },
      { agent: "codex", mcpServers: [], plugins: [] },
      { agent: "opencode", mcpServers: [], plugins: [] },
    ];

    renderInAppCommandScope(
      <EnvironmentSettingsDialog
        open={true}
        onOpenChange={() => {}}
        environment={makeEnvironment()}
        onUpdate={() => {}}
      />,
    );

    await waitFor(() => expect(screen.getByText("only-one")).toBeTruthy());
    expect(screen.getByText("1 configured extension")).toBeTruthy();
    expect(screen.getByText("No plugins configured")).toBeTruthy();

    clickAgentTab("Codex");
    await waitFor(() => expect(screen.getByText("No configured extensions found")).toBeTruthy());
    expect(screen.getByText("No MCP servers configured")).toBeTruthy();
    expect(screen.getByText("No plugins configured")).toBeTruthy();
  });

  test("does not describe Cursor's unavailable extension catalogue as empty", async () => {
    mockSection = "extensions";
    extensionHandler = async () => [
      {
        agent: "cursor",
        mcpServers: [],
        plugins: [],
        mcpError: "Cursor's SDK bridge does not expose an MCP server list.",
        pluginError: "Cursor's SDK bridge does not expose a plugin list.",
      },
    ];

    renderInAppCommandScope(
      <EnvironmentSettingsDialog
        open={true}
        onOpenChange={() => {}}
        environment={makeEnvironment()}
        onUpdate={() => {}}
      />,
    );

    clickAgentTab("Cursor");
    await waitFor(() => expect(screen.getByText("Extension discovery unavailable")).toBeTruthy());
    expect(
      screen.getByText("Cursor's SDK bridge does not expose an MCP server list."),
    ).toBeTruthy();
    expect(screen.getByText("Cursor's SDK bridge does not expose a plugin list.")).toBeTruthy();
    expect(screen.queryByText("No configured extensions found") === null).toBe(true);
  });

  test("shows an error banner and no stale data when the load fails", async () => {
    mockSection = "extensions";
    const logs = captureLogs();
    extensionHandler = async () => {
      throw new Error("backend unavailable");
    };

    try {
      renderInAppCommandScope(
        <EnvironmentSettingsDialog
          open={true}
          onOpenChange={() => {}}
          environment={makeEnvironment()}
          onUpdate={() => {}}
        />,
      );

      await waitFor(() => {
        expect(screen.getByText(/Extension settings could not be loaded/)).toBeTruthy();
      });
      expect(screen.queryByText("claude-docs") === null).toBe(true);
      // The agent navigation and empty selected section remain available.
      expect(screen.getByRole("tab", { name: "Claude" })).toBeTruthy();
      expect(screen.getByRole("region", { name: "Claude extensions" })).toBeTruthy();
      expect(logs.records()).toContainEqual(
        expect.objectContaining({
          level: "error",
          area: "web.environment",
          event: "settings.extensions-load-failed",
          fields: expect.objectContaining({
            error: expect.objectContaining({ message: "backend unavailable" }),
          }),
        }),
      );
    } finally {
      logs.restore();
    }
  });

  test("does not surface backend error text to the user", async () => {
    mockSection = "extensions";
    const logs = captureLogs();
    extensionHandler = async () => {
      throw new Error("spawn /usr/local/bin/claude --token sk-secret failed");
    };

    try {
      renderInAppCommandScope(
        <EnvironmentSettingsDialog
          open={true}
          onOpenChange={() => {}}
          environment={makeEnvironment()}
          onUpdate={() => {}}
        />,
      );

      await waitFor(() => {
        expect(screen.getByText(/Extension settings could not be loaded/)).toBeTruthy();
      });
      expect(document.body.textContent).not.toContain("sk-secret");
    } finally {
      logs.restore();
    }
  });

  test("renders per-collection errors reported by the backend", async () => {
    mockSection = "extensions";
    extensionHandler = async () => [
      {
        agent: "claude",
        mcpServers: [],
        plugins: [{ name: "claude-review", status: "configured" }],
        mcpError: "Could not read Claude MCP servers.",
      },
      { agent: "codex", mcpServers: [], plugins: [] },
      { agent: "opencode", mcpServers: [], plugins: [] },
    ];

    renderInAppCommandScope(
      <EnvironmentSettingsDialog
        open={true}
        onOpenChange={() => {}}
        environment={makeEnvironment()}
        onUpdate={() => {}}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Could not read Claude MCP servers.")).toBeTruthy();
    });
    // The healthy half of the same agent still renders.
    expect(screen.getByText("claude-review")).toBeTruthy();
  });

  test("fills in agents the backend omitted rather than dropping their sections", async () => {
    mockSection = "extensions";
    extensionHandler = async () => [
      {
        agent: "claude",
        mcpServers: [{ name: "claude-docs", status: "connected" }],
        plugins: [],
      },
    ];

    renderInAppCommandScope(
      <EnvironmentSettingsDialog
        open={true}
        onOpenChange={() => {}}
        environment={makeEnvironment()}
        onUpdate={() => {}}
      />,
    );

    await waitFor(() => expect(screen.getByText("claude-docs")).toBeTruthy());
    for (const label of ["Claude", "Codex", "Cursor", "Grok", "OpenCode"]) {
      expect(screen.getByRole("tab", { name: label })).toBeTruthy();
    }
    clickAgentTab("Codex");
    expect(screen.getByText("Could not read Codex MCP servers.")).toBeTruthy();
    expect(screen.getByText("Could not read Codex plugins.")).toBeTruthy();
    clickAgentTab("Cursor");
    expect(screen.getByText("Could not read Cursor MCP servers.")).toBeTruthy();
    expect(screen.getByText("Could not read Cursor plugins.")).toBeTruthy();
    clickAgentTab("Grok");
    expect(screen.getByText("Could not read Grok MCP servers.")).toBeTruthy();
    expect(screen.getByText("Could not read Grok plugins.")).toBeTruthy();
    clickAgentTab("OpenCode");
    expect(screen.getByText("Could not read OpenCode MCP servers.")).toBeTruthy();
    expect(screen.getByText("Could not read OpenCode plugins.")).toBeTruthy();
  });

  test("shows a loading placeholder until the first load resolves", async () => {
    mockSection = "extensions";
    const gate = deferred<AgentExtensionCatalog[]>();
    extensionHandler = () => gate.promise;

    renderInAppCommandScope(
      <EnvironmentSettingsDialog
        open={true}
        onOpenChange={() => {}}
        environment={makeEnvironment()}
        onUpdate={() => {}}
      />,
    );

    expect(screen.getByText(/Reading each agent's configuration/)).toBeTruthy();
    expect(screen.getByRole("button", { name: /Refresh/ }).hasAttribute("disabled")).toBe(true);

    await act(async () => {
      gate.resolve(defaultExtensionCatalogs());
    });

    await waitFor(() => expect(screen.getByText("claude-docs")).toBeTruthy());
    expect(screen.queryByText(/Reading each agent's configuration/) === null).toBe(true);
    expect(screen.getByRole("button", { name: /Refresh/ }).hasAttribute("disabled")).toBe(false);
  });

  test("refresh asks the backend to bypass its cache", async () => {
    mockSection = "extensions";

    renderInAppCommandScope(
      <EnvironmentSettingsDialog
        open={true}
        onOpenChange={() => {}}
        environment={makeEnvironment()}
        onUpdate={() => {}}
      />,
    );

    await waitFor(() => expect(screen.getByText("claude-docs")).toBeTruthy());
    expect(mockGetEnvironmentExtensions).toHaveBeenCalledWith("env-1", {});

    fireEvent.click(screen.getByRole("button", { name: /Refresh/ }));

    await waitFor(() => {
      expect(mockGetEnvironmentExtensions).toHaveBeenCalledWith("env-1", { refresh: true });
    });
  });

  test("keeps the previous catalog visible while refreshing", async () => {
    mockSection = "extensions";
    const refreshGate = deferred<AgentExtensionCatalog[]>();

    renderInAppCommandScope(
      <EnvironmentSettingsDialog
        open={true}
        onOpenChange={() => {}}
        environment={makeEnvironment()}
        onUpdate={() => {}}
      />,
    );
    await waitFor(() => expect(screen.getByText("claude-docs")).toBeTruthy());

    extensionHandler = () => refreshGate.promise;
    fireEvent.click(screen.getByRole("button", { name: /Refresh/ }));

    // Mid-refresh the panel keeps showing what it already had.
    expect(screen.getByText("claude-docs")).toBeTruthy();
    expect(screen.queryByText(/Reading each agent's configuration/) === null).toBe(true);

    await act(async () => {
      refreshGate.resolve([
        {
          agent: "claude",
          mcpServers: [{ name: "refreshed-server", status: "connected" }],
          plugins: [],
        },
        { agent: "codex", mcpServers: [], plugins: [] },
        { agent: "opencode", mcpServers: [], plugins: [] },
      ]);
    });

    await waitFor(() => expect(screen.getByText("refreshed-server")).toBeTruthy());
    expect(screen.queryByText("claude-docs") === null).toBe(true);
  });

  test("discards a load that resolves after the dialog closed", async () => {
    mockSection = "extensions";
    const staleGate = deferred<AgentExtensionCatalog[]>();
    extensionHandler = () => staleGate.promise;

    const { rerender } = renderInAppCommandScope(
      <EnvironmentSettingsDialog
        open={true}
        onOpenChange={() => {}}
        environment={makeEnvironment()}
        onUpdate={() => {}}
      />,
    );

    rerender(
      <EnvironmentSettingsDialog
        open={false}
        onOpenChange={() => {}}
        environment={makeEnvironment()}
        onUpdate={() => {}}
      />,
    );

    // The first environment's response lands after the dialog was closed.
    await act(async () => {
      staleGate.resolve([
        {
          agent: "claude",
          mcpServers: [{ name: "env-1-only-server", status: "connected" }],
          plugins: [],
        },
        { agent: "codex", mcpServers: [], plugins: [] },
        { agent: "opencode", mcpServers: [], plugins: [] },
      ]);
    });

    // Reopening for a different environment must not show the first one's data.
    const nextGate = deferred<AgentExtensionCatalog[]>();
    extensionHandler = () => nextGate.promise;
    rerender(
      <EnvironmentSettingsDialog
        open={true}
        onOpenChange={() => {}}
        environment={makeEnvironment({ id: "env-2" })}
        onUpdate={() => {}}
      />,
    );

    expect(screen.queryByText("env-1-only-server") === null).toBe(true);
    expect(screen.getByText(/Reading each agent's configuration/)).toBeTruthy();

    await act(async () => {
      nextGate.resolve([
        {
          agent: "claude",
          mcpServers: [{ name: "env-2-server", status: "connected" }],
          plugins: [],
        },
        { agent: "codex", mcpServers: [], plugins: [] },
        { agent: "opencode", mcpServers: [], plugins: [] },
      ]);
    });

    await waitFor(() => expect(screen.getByText("env-2-server")).toBeTruthy());
    expect(screen.queryByText("env-1-only-server") === null).toBe(true);
  });

  test("discards a failed load that resolves after the dialog closed", async () => {
    mockSection = "extensions";
    const logs = captureLogs();
    const failing = deferred<AgentExtensionCatalog[]>();
    extensionHandler = () => failing.promise;

    try {
      const { rerender } = renderInAppCommandScope(
        <EnvironmentSettingsDialog
          open={true}
          onOpenChange={() => {}}
          environment={makeEnvironment()}
          onUpdate={() => {}}
        />,
      );

      rerender(
        <EnvironmentSettingsDialog
          open={false}
          onOpenChange={() => {}}
          environment={makeEnvironment()}
          onUpdate={() => {}}
        />,
      );

      await act(async () => {
        failing.reject(new Error("backend unavailable"));
      });

      const nextGate = deferred<AgentExtensionCatalog[]>();
      extensionHandler = () => nextGate.promise;
      rerender(
        <EnvironmentSettingsDialog
          open={true}
          onOpenChange={() => {}}
          environment={makeEnvironment({ id: "env-2" })}
          onUpdate={() => {}}
        />,
      );

      // The abandoned failure must not paint an error over the new load.
      expect(screen.queryByText(/Extension settings could not be loaded/) === null).toBe(true);
      expect(screen.getByText(/Reading each agent's configuration/)).toBeTruthy();
    } finally {
      logs.restore();
    }
  });

  test("reloads when the dialog is reopened for a different environment", async () => {
    mockSection = "extensions";

    const { rerender } = renderInAppCommandScope(
      <EnvironmentSettingsDialog
        open={true}
        onOpenChange={() => {}}
        environment={makeEnvironment()}
        onUpdate={() => {}}
      />,
    );
    await waitFor(() => expect(screen.getByText("claude-docs")).toBeTruthy());

    rerender(
      <EnvironmentSettingsDialog
        open={true}
        onOpenChange={() => {}}
        environment={makeEnvironment({ id: "env-2" })}
        onUpdate={() => {}}
      />,
    );

    await waitFor(() => {
      expect(mockGetEnvironmentExtensions).toHaveBeenCalledWith("env-2", {});
    });
  });

  test("offers the extensions section for local and containerized environments", async () => {
    mockSection = "extensions";

    renderInAppCommandScope(
      <EnvironmentSettingsDialog
        open={true}
        onOpenChange={() => {}}
        environment={makeEnvironment()}
        onUpdate={() => {}}
      />,
    );
    await waitFor(() => expect(screen.getByText("claude-docs")).toBeTruthy());
    expect(capturedMenuItems.map((item) => item.id)).toContain("extensions");
    cleanup();

    renderInAppCommandScope(
      <EnvironmentSettingsDialog
        open={true}
        onOpenChange={() => {}}
        environment={makeEnvironment({
          id: "env-local",
          environmentType: "local",
          containerId: null,
        })}
        onUpdate={() => {}}
      />,
    );
    await waitFor(() => expect(screen.getByText("claude-docs")).toBeTruthy());
    const localMenu = capturedMenuItems.map((item) => item.id);
    expect(localMenu).toContain("extensions");
    // Local environments have no container network or port settings.
    expect(localMenu).not.toContain("ports");
  });

  function addHostPort(hostPort: string) {
    fireEvent.click(screen.getByRole("button", { name: "Add port" }));
    fireEvent.change(screen.getByPlaceholderText("Host"), {
      target: { value: hostPort },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
  }

  test("saves port changes on a running container without recreating it", async () => {
    mockSection = "ports";
    const onRestart = mock(async () => undefined);
    const onUpdate = mock(() => undefined);
    const onOpenChange = mock(() => undefined);
    renderInAppCommandScope(
      <DockerAvailabilityProvider available={true}>
        <EnvironmentSettingsDialog
          open={true}
          onOpenChange={onOpenChange}
          environment={makeEnvironment({ status: "running" })}
          onUpdate={onUpdate}
          onRestart={onRestart}
        />
      </DockerAvailabilityProvider>,
    );

    addHostPort("3001");
    // The deferred-application notice replaces the old preservation promise.
    expect(
      screen.getByText(/Saved port changes apply when this container is rebuilt/),
    ).toBeTruthy();
    expect(screen.queryByText(/will be preserved/) === null).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));

    await waitFor(() =>
      expect(saveSettings.mock.calls[0]?.[0].changes).toEqual([
        expect.objectContaining({ field: "portMappings" }),
      ]),
    );
    // Saving is not a request to replace the container, implicitly or otherwise.
    expect(onRestart).not.toHaveBeenCalled();
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(mockToastSuccess).toHaveBeenCalledWith(
      "Environment settings saved",
      expect.objectContaining({
        description:
          "Port changes are saved and apply when this container is rebuilt. The current container keeps its ports and files.",
      }),
    );
  });

  test("saves port changes while Docker is unavailable", async () => {
    mockSection = "ports";
    const onRestart = mock(async () => undefined);
    const onOpenChange = mock(() => undefined);
    const dialog = () => (
      <DockerAvailabilityProvider available={false}>
        <EnvironmentSettingsDialog
          open={true}
          onOpenChange={onOpenChange}
          environment={makeEnvironment({ status: "running" })}
          onUpdate={() => undefined}
          onRestart={onRestart}
        />
      </DockerAvailabilityProvider>
    );
    const { rerender } = renderInAppCommandScope(dialog());

    addHostPort("3001");
    mockSection = "container";
    rerender(dialog());
    const reset = screen.getByRole("button", { name: "Reset container…" }) as HTMLButtonElement;
    expect(reset.disabled).toBe(true);
    expect(reset.getAttribute("title")).toBe("Start Docker to reset this container");
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));

    await waitFor(() =>
      expect(saveSettings.mock.calls[0]?.[0].changes).toEqual([
        expect.objectContaining({ field: "portMappings" }),
      ]),
    );
    expect(onRestart).not.toHaveBeenCalled();
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  test("resets only after acknowledgement, bound to the reviewed container", async () => {
    mockSection = "ports";
    const onRestart = mock(async () => undefined);
    const environment = makeEnvironment({ status: "running", containerId: "container-reviewed" });
    const dialog = () => (
      <DockerAvailabilityProvider available={true}>
        <EnvironmentSettingsDialog
          open={true}
          onOpenChange={() => undefined}
          environment={environment}
          onUpdate={() => undefined}
          onRestart={onRestart}
        />
      </DockerAvailabilityProvider>
    );
    const { rerender } = renderInAppCommandScope(dialog());

    addHostPort("3001");
    // The reset lives in the Container section; an unsaved port edit made in
    // Ports is still applied by it.
    mockSection = "container";
    rerender(dialog());
    fireEvent.click(screen.getByRole("button", { name: "Reset container…" }));
    // Keeping a recovery copy is the default; opting out is the destructive path.
    fireEvent.click(
      await screen.findByRole("checkbox", {
        name: "Keep the current container and files as a recovery copy.",
      }),
    );
    const confirm = (await screen.findByRole("button", {
      name: "Delete files and reset",
    })) as HTMLButtonElement;
    expect(screen.getByText(/unpushed commits/)).toBeTruthy();
    expect(confirm.disabled).toBe(true);
    fireEvent.click(confirm);
    expect(onRestart).not.toHaveBeenCalled();

    fireEvent.click(
      screen.getByRole("checkbox", {
        name: "I understand this permanently deletes the container's local files.",
      }),
    );
    expect(confirm.disabled).toBe(false);
    fireEvent.click(confirm);

    await waitFor(() => expect(onRestart).toHaveBeenCalledTimes(1));
    expect(saveSettings.mock.calls[0]?.[0].changes).toEqual([
      expect.objectContaining({ field: "portMappings" }),
    ]);
    expect(mockUpdatePortMappings).not.toHaveBeenCalled();
    expect(onRestart).toHaveBeenCalledWith("env-1", {
      intent: "discard",
      expectedContainerId: "container-reviewed",
    });
  });

  test("a reset keeps a recovery copy by default without the destructive acknowledgement", async () => {
    mockSection = "container";
    const onRestart = mock(async () => undefined);
    renderInAppCommandScope(
      <DockerAvailabilityProvider available={true}>
        <EnvironmentSettingsDialog
          open={true}
          onOpenChange={() => undefined}
          environment={makeEnvironment({ status: "running", containerId: "container-reviewed" })}
          onUpdate={() => undefined}
          onRestart={onRestart}
        />
      </DockerAvailabilityProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Reset container…" }));
    const confirm = (await screen.findByRole("button", {
      name: "Reset and keep a copy",
    })) as HTMLButtonElement;
    expect(confirm.disabled).toBe(false);
    fireEvent.click(confirm);
    await waitFor(() => expect(onRestart).toHaveBeenCalledTimes(1));
    expect(onRestart).toHaveBeenCalledWith("env-1", {
      intent: "discard",
      expectedContainerId: "container-reviewed",
      keepRecoveryCopy: true,
    });
  });

  test("reports a container that changed before the reset", async () => {
    mockSection = "container";
    const onRestart = mock(async () => {
      throw new Error(
        "ContainerLifecycleError:runtime-changed: The container changed after it was reviewed.",
      );
    });
    renderInAppCommandScope(
      <DockerAvailabilityProvider available={true}>
        <EnvironmentSettingsDialog
          open={true}
          onOpenChange={() => undefined}
          environment={makeEnvironment({ status: "running" })}
          onUpdate={() => undefined}
          onRestart={onRestart}
        />
      </DockerAvailabilityProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Reset container…" }));
    fireEvent.click(
      await screen.findByRole("checkbox", {
        name: "Keep the current container and files as a recovery copy.",
      }),
    );
    fireEvent.click(
      await screen.findByRole("checkbox", {
        name: "I understand this permanently deletes the container's local files.",
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Delete files and reset" }));

    await waitFor(() =>
      expect(mockToastError).toHaveBeenCalledWith("Container changed before the reset", {
        description: "The container changed after it was reviewed.",
      }),
    );
    expect(mockSyncEnvironmentStatus).toHaveBeenCalled();
  });

  test("a lost reply followed by a running receipt advances the baseline once it settles", async () => {
    mockSection = "general";
    const close = mock(() => {});
    saveSettings.mockRejectedValueOnce(new Error("reply lost"));
    let lookups = 0;
    readSettings.mockImplementation(async ({ requestId }) =>
      requestId && lookups++ === 0
        ? {
            ...receipt,
            operation: { ...receipt.operation, state: "running", actions: ["refresh"] },
          }
        : receipt,
    );
    renderInAppCommandScope(
      <EnvironmentSettingsDialog
        open
        environment={makeEnvironment({ name: "old" })}
        onUpdate={() => {}}
        onOpenChange={close}
      />,
    );
    const input = screen.getByLabelText("Name") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "submitted" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(lookups).toBe(1));
    // Edited while the recovered save is still running.
    fireEvent.change(input, { target: { value: "newer" } });
    await waitFor(() => expect(lookups).toBeGreaterThan(1));
    await waitFor(() =>
      expect(
        (screen.getByRole("button", { name: "Save changes" }) as HTMLButtonElement).disabled,
      ).toBe(false),
    );
    expect(close).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() =>
      expect(saveSettings.mock.calls[1]?.[0].changes).toEqual([
        { field: "name", before: "submitted", after: "newer" },
      ]),
    );
  });

  test("a renamed environment is compared against the stored slug on the next save", async () => {
    mockSection = "general";
    const partial = {
      ...receipt,
      operation: {
        ...receipt.operation,
        state: "partial" as const,
        branch: "unconfirmed",
        actions: ["retry-branch", "review"] as ("retry-branch" | "review")[],
      },
    };
    saveSettings.mockResolvedValueOnce({ ...partial, updated: {} } as never);
    readSettings.mockImplementation(async ({ requestId }) => (requestId ? partial : receipt));
    const close = mock(() => {});
    renderInAppCommandScope(
      <EnvironmentSettingsDialog
        open
        environment={makeEnvironment({ name: "old" })}
        onUpdate={() => {}}
        onOpenChange={close}
      />,
    );
    const input = screen.getByLabelText("Name") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "My New Name" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() =>
      expect(saveSettings.mock.calls[0]?.[0].changes).toEqual([
        { field: "name", before: "old", after: "my-new-name" },
      ]),
    );
    // A partial outcome keeps the dialog open.
    await screen.findByText(/Git branch rename unconfirmed/);
    expect(close).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: "Another Name" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() =>
      expect(saveSettings.mock.calls[1]?.[0].changes).toEqual([
        { field: "name", before: "my-new-name", after: "another-name" },
      ]),
    );
  });

  test("a port save with an unrelated pending effect still allows the deliberate rebuild", async () => {
    mockSection = "ports";
    const onRestart = mock(async () => undefined);
    const pending = {
      ...receipt,
      operation: {
        ...receipt.operation,
        state: "partial" as const,
        branch: "review",
        ports: "rebuild-required",
        actions: ["review"] as "review"[],
      },
    };
    saveSettings.mockResolvedValueOnce({ ...pending, updated: {} } as never);
    const environment = makeEnvironment({ status: "running", containerId: "container-reviewed" });
    const dialog = () => (
      <DockerAvailabilityProvider available={true}>
        <EnvironmentSettingsDialog
          open={true}
          onOpenChange={() => undefined}
          environment={environment}
          onUpdate={() => undefined}
          onRestart={onRestart}
        />
      </DockerAvailabilityProvider>
    );
    const { rerender } = renderInAppCommandScope(dialog());
    addHostPort("3001");
    mockSection = "container";
    rerender(dialog());
    fireEvent.click(screen.getByRole("button", { name: "Reset container…" }));
    fireEvent.click(await screen.findByRole("button", { name: "Reset and keep a copy" }));
    await waitFor(() => expect(onRestart).toHaveBeenCalledTimes(1));
    expect(saveSettings).toHaveBeenCalledTimes(1);
    expect(saveSettings.mock.calls[0]?.[0].changes).toEqual([
      expect.objectContaining({ field: "portMappings" }),
    ]);
  });

  test("a definitive rejection frees the form for a corrected save", async () => {
    mockSection = "general";
    const close = mock(() => {});
    saveSettings.mockRejectedValueOnce(
      Object.assign(new Error("Invalid settings change to name: the value is not allowed"), {
        code: "settings-save-rejected",
        details: { reason: "invalid", field: "name" },
      }),
    );
    renderInAppCommandScope(
      <EnvironmentSettingsDialog
        open
        environment={makeEnvironment({ name: "old" })}
        onUpdate={() => {}}
        onOpenChange={close}
      />,
    );
    const input = screen.getByLabelText("Name") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "rejected" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await screen.findByText(/Not saved\. Invalid settings change to name/);
    // Nothing was admitted, so there is no request to look up.
    expect(readSettings.mock.calls.some(([target]) => target.requestId)).toBe(false);
    fireEvent.change(input, { target: { value: "corrected" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(close).toHaveBeenCalledWith(false));
    const [first, second] = saveSettings.mock.calls.map(
      ([request]) => request as { requestId: string; changes: unknown },
    );
    expect(second!.changes).toEqual([{ field: "name", before: "old", after: "corrected" }]);
    expect(second!.requestId).not.toBe(first!.requestId);
    expect(screen.queryByText(/Cannot confirm save status/) === null).toBe(true);
  });

  test("a transport failure keeps the original request key for the retry", async () => {
    mockSection = "general";
    saveSettings.mockRejectedValueOnce(new Error("socket closed"));
    readSettings.mockImplementation(async ({ requestId }) =>
      requestId ? { ...receipt, operation: null } : receipt,
    );
    renderInAppCommandScope(
      <EnvironmentSettingsDialog
        open
        environment={makeEnvironment({ name: "old" })}
        onUpdate={() => {}}
        onOpenChange={() => {}}
      />,
    );
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "next" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(saveSettings).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(
        (screen.getByRole("button", { name: "Save changes" }) as HTMLButtonElement).disabled,
      ).toBe(false),
    );
    readSettings.mockResolvedValue(receipt);
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(saveSettings).toHaveBeenCalledTimes(2));
    const [first, second] = saveSettings.mock.calls.map(
      ([request]) => request as unknown as { requestId: string },
    );
    expect(second!.requestId).toBe(first!.requestId);
  });
});
