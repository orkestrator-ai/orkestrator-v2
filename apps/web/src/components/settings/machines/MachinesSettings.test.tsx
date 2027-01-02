import { mockWriteText } from "../../../../../../tests/mocks/clipboard";
import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { NodeListResult, NodeStatus, NodeView } from "@orkestrator/protocol/command-nodes";
import type { ConnectionList } from "@orkestrator/protocol/connections";
import type { HostMaintenanceSnapshot } from "@orkestrator/protocol/host-maintenance";
import { hostMaintenanceSnapshotFixture } from "@orkestrator/protocol/testing/host-maintenance-fixtures";
import { BACKEND_PROFILE_CONFLICT_CODE } from "@orkestrator/protocol/backend-profile";
import { emptyPortalLayout } from "@orkestrator/protocol/portal-layout";
import { listen } from "@/lib/native/events";
import { invoke } from "@/lib/native/backend";
import { expectDomAbsent } from "../../../../../../tests/bounded-test-diagnostics";
import {
  mockToastError,
  mockToastSuccess,
  mockToastWarning,
  resetSonnerMocks,
} from "../../../../../../tests/mocks/sonner";
import { portalLayoutStore } from "@/lib/portal/portal-layout";
import { portalStore } from "@/lib/portal/portal-store";
import {
  onGlobalSettingsCloseRequest,
  onGlobalSettingsRequest,
  requestWorkerGitHubSettings,
  requestCurrentMachineUpdates,
  takeMachineUpdatesRequest,
} from "@/lib/settings-navigation";
import { useRemoteWorkspaceStore } from "@/stores/remoteWorkspaceStore";
import { useAppDialogStore } from "@/stores/appDialogStore";
import { uiStore } from "@/stores/uiStore";
import * as commandNodes from "@/lib/backend/command-nodes";
import { MachinesSettings } from "./MachinesSettings";
import { WorkerGitHubSection } from "./WorkerGitHubSection";
import { getWindowScope } from "@/lib/node-scope/app-window-scope";
import { appCommandStore } from "@/test/app-command-store";

/** Outside a node scope provider, components act for the app's command node. */
const commandNodeId = () => getWindowScope().commandScope().nodeId;

const originalPortal = portalStore.getState();
const originalRemote = useRemoteWorkspaceStore.getState();

const invokeMock = invoke as unknown as ReturnType<typeof mock>;

afterEach(() => {
  cleanup();
  resetSonnerMocks();
  invokeMock.mockReset();
  invokeMock.mockImplementation(() => Promise.resolve());
  delete window.orkestrator;
  delete window.__orkestratorClientPlatform;
  takeMachineUpdatesRequest();
  mock.restore();
});

const commandStatus: NodeStatus = {
  nodeId: "bk_self" as never,
  mode: "command",
  registrationEnabled: true,
  controllers: [],
  detachedControllers: [],
  suspendedSubordinateCount: 0,
};

function nodeView(id: string, name: string, overrides: Partial<NodeView> = {}): NodeView {
  return {
    nodeId: `bk_${id}` as never,
    enabled: true,
    displayName: name,
    colorToken: "teal",
    fallbackName: id,
    routes: [
      {
        id: "https" as never,
        kind: "https",
        enabled: true,
        origin: `https://${id}.tailnet.ts.net`,
      },
    ],
    routeOrder: ["https" as never],
    hasCredential: true,
    attachment: { status: "attached" },
    connection: {
      state: "connected",
      epoch: 1,
      activeRouteId: "https" as never,
      activeRouteKind: "https",
    },
    addedAt: "2026-10-21T00:00:00.000Z",
    lastConnectedAt: "2026-10-21T10:00:00.000Z",
    source: "portal",
    ...overrides,
  };
}

const BUILD = nodeView("build", "Build box");
const ZED = nodeView("zed", "Zed", {
  colorToken: "rose",
  connection: {
    state: "unavailable",
    epoch: 1,
    lastError: { code: "unreachable", message: "No route" },
  },
});

const current = hostMaintenanceSnapshotFixture({ version: "2.26.0" });
const outdated = hostMaintenanceSnapshotFixture({
  version: "2.25.0",
  updater: {
    kind: "standalone",
    available: true,
    reason: null,
    latestVersion: "2.26.0",
    updateAvailable: true,
    checkedAt: "2026-10-21T10:00:00.000Z",
    checkError: null,
  },
});

type Routed = { nodeId: string; command: string; args: Record<string, unknown> };

function install(
  options: {
    status?: NodeStatus;
    nodes?: NodeView[];
    maintenance?: Record<string, HostMaintenanceSnapshot>;
    respond?: (call: Routed) => unknown;
    discoveryFails?: () => boolean;
  } = {},
) {
  const status = options.status ?? commandStatus;
  const list: NodeListResult = {
    revision: 1,
    mode: status.mode,
    suspended: false,
    nodes: options.nodes ?? [BUILD, ZED],
    pendingDetaches: [],
  };
  const maintenance = options.maintenance ?? { self: current, bk_build: outdated };
  const routed: Routed[] = [];
  const commands: Array<[string, Record<string, unknown>]> = [];
  invokeMock.mockImplementation(async (command: string, args: Record<string, unknown> = {}) => {
    commands.push([command, args]);
    if (["get_node_status", "list_nodes"].includes(command) && options.discoveryFails?.())
      throw new Error("discovery failed");
    if (command === "get_node_status") return status;
    if (command === "list_nodes") return { ...list };
    if (command === "get_backend_profile") {
      return { revision: 1, displayName: "Desk", colorToken: "violet", updatedAt: "t" };
    }
    if (command === "get_host_maintenance") return maintenance.self;
    if (command === "invoke_on_node") {
      const call: Routed = {
        nodeId: String(args.nodeId),
        command: String(args.command),
        args: (args.args as Record<string, unknown>) ?? {},
      };
      routed.push(call);
      const custom = await options.respond?.(call);
      if (custom !== undefined) return { outcome: "ok", result: custom };
      if (call.command === "get_host_maintenance") {
        const snapshot = maintenance[call.nodeId];
        if (!snapshot) throw new Error("not reachable");
        return { outcome: "ok", result: snapshot };
      }
      if (call.command === "get_backend_profile") {
        return {
          outcome: "ok",
          result: { revision: 3, displayName: "Build box", colorToken: "teal", updatedAt: "t" },
        };
      }
      return { outcome: "ok", result: { ok: true } };
    }
    if (command === "add_node") {
      return { ...BUILD, nodeId: "bk_new", displayName: "New box" };
    }
    return undefined;
  });
  return {
    list,
    routed,
    commands,
    called: (command: string) => commands.filter(([name]) => name === command),
  };
}

const desktopList: ConnectionList = {
  activeConnectionId: "local",
  credentialStorage: "secure",
  connections: [
    {
      id: "local",
      name: "Local",
      address: null,
      kind: "local",
      active: true,
      requiresToken: false,
      backendId: "bk_self" as never,
    },
    {
      id: "build",
      name: "build.tailnet.ts.net",
      address: "https://build.tailnet.ts.net",
      kind: "remote",
      active: false,
      requiresToken: false,
      backendId: "bk_build" as never,
      identity: "verified",
      transport: "disabled",
      routes: [
        {
          id: "route-1",
          kind: "https",
          label: "build.tailnet.ts.net",
          enabled: true,
          active: false,
          supported: true,
        },
      ],
    },
  ],
};

function installDesktop(list: ConnectionList = desktopList) {
  const connections = {
    list: mock(async () => list),
    probe: mock(async () => true),
    connect: mock(async (_input: Record<string, unknown>) => list),
    updateToken: mock(async (_id: string, _token: string) => list),
    use: mock(async (_id: string) => list),
    forget: mock(async (_id: string) => list),
    setFeatures: mock(async (_features: Record<string, boolean>) => list),
    openWindow: mock(async (_connectionId: string) => undefined),
  };
  window.orkestrator = {
    invoke: mock(async () => undefined),
    listen: mock(() => () => undefined),
    connections,
    process: { exit: mock(async () => undefined) },
    window: { startDragging: mock(async () => undefined) },
  } as never;
  return connections;
}

function row(name: string): HTMLElement {
  const match = screen
    .getAllByTestId("machine-row")
    .find((element) => element.textContent?.includes(name));
  if (!match) throw new Error(`No row for ${name}`);
  return match;
}

async function renderPage() {
  render(<MachinesSettings />);
  await waitFor(() => expect(screen.getAllByTestId("machine-row").length).toBeGreaterThan(1));
}

describe("Machines settings", () => {
  test("keeps the command node on top with no grip, and the others in the stored order", async () => {
    install();
    installDesktop();
    portalLayoutStore.setState({
      layout: {
        ...emptyPortalLayout(),
        revision: 5,
        machineOrder: ["bk_zed", "bk_self", "bk_build"],
      },
      loaded: true,
    });
    try {
      await renderPage();
      await waitFor(() =>
        expect(
          screen
            .getAllByTestId("machine-row")
            .map((element) => element.querySelector(".font-medium")?.textContent),
        ).toEqual(["Desk", "Zed", "Build box"]),
      );
      expect(within(row("Zed")).getByRole("button", { name: "Reorder Zed" })).toBeTruthy();
      expect(
        within(row("Build box")).getByRole("button", { name: "Reorder Build box" }),
      ).toBeTruthy();
      expectDomAbsent(screen.queryByRole("button", { name: "Reorder Desk" }));
    } finally {
      portalLayoutStore.setState({ layout: emptyPortalLayout(), loaded: false, error: null });
    }
  });

  test("a failed keyboard reorder reports the error and restores the stored order", async () => {
    install();
    installDesktop();
    const stored = {
      ...emptyPortalLayout(),
      revision: 5,
      machineOrder: ["bk_self", "bk_build", "bk_zed"],
    };
    const originalInvoke = invokeMock.getMockImplementation()!;
    let rejectSave!: (reason: Error) => void;
    invokeMock.mockImplementation((command: string, args: Record<string, unknown>) => {
      if (command === "get_portal_layout") return Promise.resolve(stored);
      if (command === "update_portal_layout")
        return new Promise((_resolve, reject) => {
          rejectSave = reject;
        });
      return originalInvoke(command, args);
    });
    portalLayoutStore.setState({ layout: stored, loaded: true, error: null });
    // Give the real keyboard sensor the row geometry a browser normally supplies.
    spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      const machineRow = this.closest('[data-testid="machine-row"]');
      const index = machineRow
        ? screen.getAllByTestId("machine-row").indexOf(machineRow as HTMLElement)
        : 0;
      return {
        x: 0,
        y: index * 60,
        top: index * 60,
        bottom: (index + 1) * 60,
        left: 0,
        right: 800,
        width: 800,
        height: 60,
        toJSON: () => ({}),
      };
    });
    try {
      await renderPage();
      const grip = screen.getByRole("button", { name: "Reorder Build box" });
      grip.focus();
      fireEvent.keyDown(grip, { code: "Space", key: " " });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      fireEvent.keyDown(document, { code: "ArrowDown", key: "ArrowDown" });
      await act(async () => {});
      fireEvent.keyDown(document, { code: "Space", key: " " });
      await waitFor(() =>
        expect(
          invokeMock.mock.calls.filter(([name]) => name === "update_portal_layout"),
        ).toHaveLength(1),
      );
      expect(portalLayoutStore.getState().layout.machineOrder).toEqual([
        "bk_self",
        "bk_zed",
        "bk_build",
      ]);
      await act(async () => rejectSave(new Error("save unavailable")));
      await waitFor(() =>
        expect(mockToastError).toHaveBeenCalledWith("Could not save the machine order", {
          description: "save unavailable",
        }),
      );
      expect(portalLayoutStore.getState().layout.machineOrder).toEqual(stored.machineOrder);
      expect(
        screen
          .getAllByTestId("machine-row")
          .map((element) => element.querySelector(".font-medium")?.textContent),
      ).toEqual(["Desk", "Build box", "Zed"]);
    } finally {
      portalLayoutStore.setState({ layout: emptyPortalLayout(), loaded: false, error: null });
    }
  });

  test("a machine controlled by another offers no reordering", async () => {
    install({
      status: {
        ...commandStatus,
        mode: "leaf",
        controllers: [{ displayName: "Boss" }] as never,
      },
    });
    installDesktop();
    await renderPage();
    expectDomAbsent(screen.queryByRole("button", { name: /^Reorder / }));
  });

  test("lists every machine once, the connected one first, with address, connection and last connection", async () => {
    install();
    installDesktop();
    await renderPage();

    const rows = screen.getAllByTestId("machine-row");
    expect(rows.map((element) => element.querySelector(".font-medium")?.textContent)).toEqual([
      "Desk",
      "Build box",
      "Zed",
    ]);
    // The saved connection to Build box is the same machine as the node.
    expect(rows).toHaveLength(3);

    const desk = within(rows[0]!);
    expect(desk.getByText("This window")).toBeTruthy();
    expect(desk.getByText("This device")).toBeTruthy();
    expect(desk.getByText("Connected now")).toBeTruthy();

    const build = within(rows[1]!);
    expect(build.getByText("build.tailnet.ts.net")).toBeTruthy();
    expect(build.getByTestId("machine-connection").textContent).toBe("Tailscale HTTPS · Connected");
    expect(build.getByText(/^Last connected /)).toBeTruthy();
    expect(build.getByTestId("machine-status-dot").dataset.connected).toBe("true");
    expect(build.getByTestId("machine-status-dot").dataset.machineColor).toBe("teal");

    const zed = within(rows[2]!);
    expect(zed.getByTestId("machine-connection").textContent).toBe("Tailscale HTTPS · Unavailable");
    expect(zed.getByTestId("machine-status-dot").dataset.connected).toBe("false");
  });

  test("a machine with anything out of date has a red Updates button", async () => {
    install();
    installDesktop();
    await renderPage();

    await waitFor(() =>
      expect(
        within(row("Build box")).getByRole("button", { name: /^Updates for Build box/ }).dataset
          .outdated,
      ).toBe("true"),
    );
    expect(
      within(row("Build box"))
        .getByRole("button", { name: /^Updates for Build box/ })
        .getAttribute("aria-label"),
    ).toBe("Updates for Build box: 1 out of date");
    expect(
      within(row("Desk")).getByRole("button", { name: "Updates for Desk" }).dataset.outdated,
    ).toBe("false");
    // An unreachable machine cannot be read, so its updates are unavailable.
    expect(
      (within(row("Zed")).getByRole("button", { name: "Updates for Zed" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });

  test("Updates opens that machine's updates and installs through the command node", async () => {
    const backend = install({
      respond: ({ command }) =>
        command === "get_host_restart_impact"
          ? {
              workingAgents: 0,
              waitingAgents: 0,
              activePipelines: 0,
              terminals: 0,
              hostServers: 0,
              measuredAt: "t",
            }
          : command === "request_host_update"
            ? { job: null, snapshot: { ...outdated, revision: 5 } }
            : undefined,
    });
    installDesktop();
    await renderPage();

    fireEvent.click(
      within(row("Build box")).getByRole("button", { name: /^Updates for Build box/ }),
    );
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Updates for Build box")).toBeTruthy();
    expect(within(dialog).getByText("Orkestrator 2.26.0 is available")).toBeTruthy();
    expect(within(dialog).getByText("Agent tools")).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "Repair agent tools" })).toBeTruthy();
    expect(within(dialog).getByText("Container image")).toBeTruthy();

    fireEvent.click(await within(dialog).findByRole("button", { name: "Install 2.26.0" }));
    fireEvent.click(await screen.findByRole("button", { name: "Install and restart" }));
    await waitFor(() =>
      expect(backend.routed.some((call) => call.command === "request_host_update")).toBe(true),
    );
    expect(backend.routed.find((call) => call.command === "request_host_update")).toEqual({
      nodeId: "bk_build",
      command: "request_host_update",
      args: { version: "2.26.0" },
    });
  });

  test("an environment on an older image opens its own rebuild on that machine", async () => {
    portalStore.store.setState({ selfId: "bk_self" as never });
    install({
      maintenance: {
        self: current,
        bk_build: {
          ...outdated,
          image: {
            name: "orkestrator-v2:latest",
            present: true,
            compatible: true,
            reason: null,
            releaseReference: "ghcr.io/orkestrator-ai/orkestrator-v2:2.25.0",
            outdatedEnvironments: [{ id: "env-old", name: "old-box", projectId: "project-1" }],
          },
        },
      },
    });
    installDesktop();
    const closeSettings = mock(() => undefined);
    const stopListening = onGlobalSettingsCloseRequest(closeSettings);
    try {
      await renderPage();
      fireEvent.click(
        within(row("Build box")).getByRole("button", { name: /^Updates for Build box/ }),
      );
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(await within(dialog).findByRole("button", { name: "Rebuild old-box" }));
      await waitFor(() => expectDomAbsent(screen.queryByText("Updates for Build box")));
      expect(closeSettings).toHaveBeenCalledTimes(1);
      expect(useRemoteWorkspaceStore.getState().active?.nodeId).toBe("bk_build");
      expect(useRemoteWorkspaceStore.getState().requests.bk_build?.request).toMatchObject({
        projectId: "project-1",
        environmentId: "env-old",
        dialog: "environment-rebuild",
      });
    } finally {
      stopListening();
      portalStore.store.setState(originalPortal, true);
      useRemoteWorkspaceStore.setState(originalRemote, true);
    }
  });

  test("the update request from a banner opens the current machine's updates", async () => {
    install();
    installDesktop();
    await renderPage();
    act(() => requestCurrentMachineUpdates());
    expect(await screen.findByText("Updates for Desk")).toBeTruthy();
  });

  test("the window button opens a saved machine in its own window", async () => {
    install();
    const connections = installDesktop();
    await renderPage();

    fireEvent.click(
      within(row("Build box")).getByRole("button", { name: "Open Build box in a new window" }),
    );
    await waitFor(() => expect(connections.openWindow).toHaveBeenCalledWith("build"));
    // Zed is not saved on this device, so there is nothing to open directly.
    const zed = within(row("Zed")).getByRole("button", { name: "Open Zed in a new window" });
    expect((zed as HTMLButtonElement).disabled).toBe(true);
    expect(zed.getAttribute("title")).toMatch(/Save this machine on this device/);
  });
});

describe("Add machine", () => {
  test("one dialog adds over Tailscale HTTPS: registered on the command node and saved on this device", async () => {
    const backend = install();
    const connections = installDesktop();
    await renderPage();

    fireEvent.click(screen.getByRole("button", { name: "Add machine" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("button", { name: /Tailscale \/ HTTPS/ })).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: /SSH/ })).toBeTruthy();

    // A bare name takes the tailnet of a machine already known.
    fireEvent.change(within(dialog).getByLabelText("Machine name or HTTPS address"), {
      target: { value: "new" },
    });
    fireEvent.change(within(dialog).getByLabelText("Gateway token of that machine"), {
      target: { value: "tok-1" },
    });
    fireEvent.change(within(dialog).getByLabelText(/^Name/), { target: { value: "New box" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Add machine" }));

    await waitFor(() => expect(backend.called("add_node")).toHaveLength(1));
    expect(backend.called("add_node")[0]![1]).toEqual({
      routes: [{ id: "https", kind: "https", enabled: true, origin: "https://new.tailnet.ts.net" }],
      token: "tok-1",
      displayName: "New box",
    });
    await waitFor(() => expect(connections.connect).toHaveBeenCalledTimes(1));
    expect(connections.connect.mock.calls[0]![0]).toEqual({
      address: "https://new.tailnet.ts.net",
      token: "tok-1",
      select: false,
    });
    await waitFor(() => expectDomAbsent(screen.queryByRole("dialog"), "add machine dialog"));
  });

  test("the same dialog adds over SSH, registered on the command node only", async () => {
    const backend = install();
    const connections = installDesktop();
    await renderPage();

    fireEvent.click(screen.getByRole("button", { name: "Add machine" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: /SSH/ }));
    fireEvent.change(within(dialog).getByLabelText("SSH destination or alias"), {
      target: { value: "build-host" },
    });
    fireEvent.change(within(dialog).getByLabelText("Gateway token of that machine"), {
      target: { value: "tok-2" },
    });
    expectDomAbsent(within(dialog).queryByLabelText("Also save on this device"), "save option");
    fireEvent.click(within(dialog).getByRole("button", { name: "Add machine" }));

    await waitFor(() => expect(backend.called("add_node")).toHaveLength(1));
    expect(backend.called("add_node")[0]![1]).toEqual({
      routes: [
        {
          id: "ssh",
          kind: "ssh",
          enabled: true,
          destination: "build-host",
          remoteGatewayPort: 34122,
        },
      ],
      token: "tok-2",
    });
    expect(connections.connect).not.toHaveBeenCalled();
  });

  test("a browser client registers the machine with the command node only", async () => {
    const backend = install();
    await renderPage();

    fireEvent.click(screen.getByRole("button", { name: "Add machine" }));
    const dialog = await screen.findByRole("dialog");
    expectDomAbsent(within(dialog).queryByLabelText("Also save on this device"), "save option");
    fireEvent.change(within(dialog).getByLabelText("Machine name or HTTPS address"), {
      target: { value: "https://new.tailnet.ts.net" },
    });
    fireEvent.change(within(dialog).getByLabelText("Gateway token of that machine"), {
      target: { value: "tok-3" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Add machine" }));
    await waitFor(() => expect(backend.called("add_node")).toHaveLength(1));
  });
});

describe("Machine settings", () => {
  async function openSettings(name: string) {
    fireEvent.click(within(row(name)).getByRole("button", { name: `Settings for ${name}` }));
    return screen.findByTestId("machine-settings");
  }

  /** Each column's section headings, in reading order. */
  const columns = () =>
    screen.getAllByTestId("machine-settings-column").map((column) =>
      within(column)
        .getAllByRole("heading", { level: 4 })
        .map((heading) => heading.textContent),
    );

  test("splits a machine's sections over two columns that fit its kind", async () => {
    install({ nodes: [{ ...BUILD, portableWorker: true }, ZED] });
    installDesktop();
    await renderPage();

    await openSettings("Build box");
    expect(columns()).toEqual([
      ["Name and color", "Status", "GitHub access", "Logs and diagnostics"],
      ["Agent accounts", "Address and connection", "On this device", "Restart"],
    ]);
    fireEvent.click(screen.getByRole("button", { name: "Close" }));

    await openSettings("Zed");
    expect(columns()).toEqual([
      ["Name and color", "Status", "Agent accounts"],
      ["Address and connection", "On this device", "Restart"],
    ]);
    fireEvent.click(screen.getByRole("button", { name: "Close" }));

    await openSettings("Desk");
    expect(columns()).toEqual([
      ["Name and color", "Status", "Command node"],
      ["Agent accounts", "On this device", "Restart"],
    ]);
  });

  test("a copy failure opens the requested worker’s GitHub controls", async () => {
    install({ nodes: [{ ...BUILD, portableWorker: true }, ZED] });
    requestWorkerGitHubSettings(BUILD.nodeId);
    await renderPage();
    const section = await screen.findByTestId("worker-github");
    const toggle = within(section).getByRole("switch", {
      name: "Trust this host with GitHub access",
    });
    await waitFor(() => expect(document.activeElement === toggle).toBe(true));
  });

  test("a portable worker offers no device sign-in: access comes only from trusting its host", async () => {
    const backend = install({ nodes: [{ ...BUILD, portableWorker: true }] });
    await renderPage();
    const settings = within(await openSettings("Build box"));
    expect(settings.getByText(/admin access to this Docker host/)).toBeTruthy();
    const toggle = settings.getByRole("switch", { name: "Trust this host with GitHub access" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expectDomAbsent(
      settings.queryByRole("button", { name: "Sign in to GitHub" }),
      "worker device sign-in",
    );
    expect(
      backend.routed.some((c) => c.nodeId === BUILD.nodeId && /github_cli/.test(c.command)),
    ).toBe(false);
    expect(backend.called("set_worker_github_access")).toHaveLength(0);
  });

  test("removing a transferred credential requires confirmation and sends no secret", async () => {
    const backend = install({
      nodes: [
        {
          ...BUILD,
          portableWorker: true,
          workerGitHub: { source: "dedicated", containers: true },
          workerGitHubSync: "synced",
        },
      ],
    });
    await renderPage();
    const settings = within(await openSettings("Build box"));
    fireEvent.click(settings.getByRole("button", { name: "Edit GitHub access" }));
    const toggle = settings.getByRole("switch", { name: "Trust this host with GitHub access" });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(toggle);
    expect(backend.called("set_worker_github_access")).toHaveLength(0);
    fireEvent.click(settings.getByRole("button", { name: "Remove GitHub access" }));
    await waitFor(() =>
      expect(backend.called("set_worker_github_access")[0]?.[1]).toEqual({
        nodeId: BUILD.nodeId,
        trusted: false,
      }),
    );
  });

  const SYNCED_WORKER: NodeView = {
    ...BUILD,
    portableWorker: true,
    workerGitHub: { source: "command", containers: true },
    workerGitHubSync: "synced",
  };
  const trustSwitch = { name: "Trust this host with GitHub access" };
  const editButton = { name: "Edit GitHub access" };

  test("working GitHub access is one line; Edit shows every option and Cancel folds it again", async () => {
    install({ nodes: [SYNCED_WORKER] });
    await renderPage();
    const section = within(within(await openSettings("Build box")).getByTestId("worker-github"));
    expect(section.getByText("On and synced").closest("p")!.textContent).toBe(
      "On and synced · Command node credential · Shared with containers",
    );
    expectDomAbsent(section.queryByRole("switch", trustSwitch), "form behind the summary");

    fireEvent.click(section.getByRole("button", editButton));
    const toggle = section.getByRole("switch", trustSwitch);
    expect(document.activeElement === toggle).toBe(true);
    expect(section.getByText(/admin access to this Docker host/)).toBeTruthy();
    expect(section.getByRole("button", { name: "Dedicated token" })).toBeTruthy();
    fireEvent.click(section.getByRole("switch", { name: "Share with containers" }));
    expect(section.getByRole("button", { name: "Save GitHub access" })).toBeTruthy();

    fireEvent.click(section.getByRole("button", { name: "Cancel" }));
    expectDomAbsent(section.queryByRole("switch", trustSwitch), "cancelled form");
    expect(document.activeElement === section.getByRole("button", editButton)).toBe(true);
    // The cancelled change is gone, not waiting in the form.
    fireEvent.click(section.getByRole("button", editButton));
    expect(
      section.getByRole("switch", { name: "Share with containers" }).getAttribute("aria-checked"),
    ).toBe("true");
  });

  for (const [sync, message] of [
    ["pending", /Waiting for this worker to sync/],
    ["failed", /Sync failed/],
    ["unavailable", /No usable GitHub credential/],
  ] as const) {
    test(`GitHub access that is ${sync} shows its state and options without expanding`, async () => {
      install({ nodes: [{ ...SYNCED_WORKER, workerGitHubSync: sync }] });
      await renderPage();
      const section = within(within(await openSettings("Build box")).getByTestId("worker-github"));
      expect(section.getByText(message)).toBeTruthy();
      expect(section.getByText(/admin access to this Docker host/)).toBeTruthy();
      expect(section.getByRole("switch", trustSwitch)).toBeTruthy();
      expectDomAbsent(section.queryByRole("button", editButton), "summary");
    });
  }

  test("a request for a worker's GitHub controls opens the form even when access works", async () => {
    install({ nodes: [SYNCED_WORKER] });
    requestWorkerGitHubSettings(BUILD.nodeId);
    await renderPage();
    const section = within(await screen.findByTestId("worker-github"));
    const toggle = section.getByRole("switch", trustSwitch);
    await waitFor(() => expect(document.activeElement === toggle).toBe(true));
  });

  test("a sync that finishes mid-edit keeps the draft, and one that fails replaces the summary", () => {
    const pending: NodeView = { ...SYNCED_WORKER, workerGitHubSync: "pending" };
    const view = render(<WorkerGitHubSection node={pending} onSaved={() => {}} />);
    fireEvent.click(screen.getByRole("switch", { name: "Share with containers" }));
    view.rerender(<WorkerGitHubSection node={SYNCED_WORKER} onSaved={() => {}} />);
    expect(screen.getByRole("button", { name: "Save GitHub access" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByRole("button", editButton)).toBeTruthy();

    view.rerender(
      <WorkerGitHubSection
        node={{ ...SYNCED_WORKER, workerGitHubSync: "failed" }}
        onSaved={() => {}}
      />,
    );
    expect(screen.getByText(/Sync failed/)).toBeTruthy();
    expectDomAbsent(screen.queryByRole("button", editButton), "summary of a failed sync");
  });

  test("saving never shows the old choice as a summary, and a synced change folds the form", async () => {
    const removed: NodeView = { ...BUILD, portableWorker: true, workerGitHubSync: "pending" };
    const save = spyOn(commandNodes, "setWorkerGithubAccess").mockResolvedValue(removed);
    const onSaved = mock(() => {});
    const view = render(<WorkerGitHubSection node={SYNCED_WORKER} onSaved={onSaved} />);
    fireEvent.click(screen.getByRole("button", editButton));
    fireEvent.click(screen.getByRole("switch", trustSwitch));
    fireEvent.click(screen.getByRole("button", { name: "Remove GitHub access" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expectDomAbsent(screen.queryByText("On and synced"), "summary of removed access");
    // The save's own answer shows before the list is read again.
    expect(screen.getByText(/Removal pending/)).toBeTruthy();
    view.rerender(<WorkerGitHubSection node={removed} onSaved={onSaved} />);
    expect(screen.getByText(/Removal pending/)).toBeTruthy();

    // A replaced token leaves the choice as it was, so the save itself folds the form.
    const dedicated: NodeView = {
      ...SYNCED_WORKER,
      workerGitHub: { source: "dedicated", containers: false },
    };
    save.mockResolvedValue(dedicated);
    view.rerender(<WorkerGitHubSection node={dedicated} onSaved={onSaved} />);
    fireEvent.click(screen.getByRole("button", editButton));
    fireEvent.change(screen.getByLabelText("GitHub personal access token"), {
      target: { value: "ghp_fixture" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save GitHub access" }));
    await waitFor(() => expect(screen.getByRole("button", editButton)).toBeTruthy());
    expect(screen.getByText("On and synced").closest("p")!.textContent).toBe(
      "On and synced · Dedicated token · Not shared with containers",
    );
  });

  const DEDICATED_WORKER: NodeView = {
    ...SYNCED_WORKER,
    workerGitHub: { source: "dedicated", containers: false },
  };

  for (const [sync, message] of [
    ["failed", /Sync failed/],
    ["pending", /Waiting for this worker to sync/],
  ] as const) {
    test(`a replaced token whose sync is ${sync} never shows the previous success`, async () => {
      spyOn(commandNodes, "setWorkerGithubAccess").mockResolvedValue({
        ...DEDICATED_WORKER,
        workerGitHubSync: sync,
      });
      const onSaved = mock(() => {});
      const view = render(<WorkerGitHubSection node={DEDICATED_WORKER} onSaved={onSaved} />);
      fireEvent.click(screen.getByRole("button", editButton));
      fireEvent.change(screen.getByLabelText("GitHub personal access token"), {
        target: { value: "ghp_fixture" },
      });
      // The list is read again mid-save and still has the old state.
      view.rerender(<WorkerGitHubSection node={{ ...DEDICATED_WORKER }} onSaved={onSaved} />);
      const save = screen.getByRole("button", { name: "Save GitHub access" });
      save.focus();
      fireEvent.click(save);
      await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));

      // The list has not answered since, so these are the save's own words.
      const status = screen.getByText(message);
      expect(document.activeElement === status).toBe(true);
      expect(screen.getByText(/admin access to this Docker host/)).toBeTruthy();
      expect(screen.getByRole("switch", trustSwitch)).toBeTruthy();
      expect(screen.getByLabelText<HTMLInputElement>("GitHub personal access token").value).toBe(
        "",
      );
      expectDomAbsent(screen.queryByText("On and synced"), "previous success");

      // A newer list replaces the save's answer, and the focus follows the fold.
      view.rerender(<WorkerGitHubSection node={{ ...DEDICATED_WORKER }} onSaved={onSaved} />);
      expect(screen.getByText("On and synced")).toBeTruthy();
      expect(document.activeElement === screen.getByRole("button", editButton)).toBe(true);
    });
  }

  for (const [sync, target] of [
    ["synced", () => screen.getByRole("button", editButton)],
    ["pending", () => screen.getByText(/Waiting for this worker to sync/)],
  ] as const) {
    test(`saving a changed choice that is ${sync} keeps the keyboard focus in the section`, async () => {
      const changed: NodeView = {
        ...SYNCED_WORKER,
        workerGitHub: { source: "command", containers: false },
        workerGitHubSync: sync,
      };
      spyOn(commandNodes, "setWorkerGithubAccess").mockResolvedValue(changed);
      const onSaved = mock(() => {});
      const view = render(<WorkerGitHubSection node={SYNCED_WORKER} onSaved={onSaved} />);
      fireEvent.click(screen.getByRole("button", editButton));
      fireEvent.click(screen.getByRole("switch", { name: "Share with containers" }));
      const save = screen.getByRole("button", { name: "Save GitHub access" });
      save.focus();
      fireEvent.click(save);
      await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
      expect(document.activeElement === target()).toBe(true);
      view.rerender(<WorkerGitHubSection node={{ ...changed }} onSaved={onSaved} />);
      expect(document.activeElement === target()).toBe(true);
    });
  }

  test("a save that finishes after the user moved on leaves their focus alone", async () => {
    const saved = Promise.withResolvers<NodeView>();
    spyOn(commandNodes, "setWorkerGithubAccess").mockReturnValue(saved.promise);
    const onSaved = mock(() => {});
    render(
      <>
        <WorkerGitHubSection node={DEDICATED_WORKER} onSaved={onSaved} />
        <input aria-label="Elsewhere" />
      </>,
    );
    fireEvent.click(screen.getByRole("button", editButton));
    fireEvent.change(screen.getByLabelText("GitHub personal access token"), {
      target: { value: "ghp_fixture" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save GitHub access" }));
    const elsewhere = screen.getByLabelText("Elsewhere");
    elsewhere.focus();
    await act(async () => saved.resolve(DEDICATED_WORKER));
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", editButton)).toBeTruthy();
    expect(document.activeElement === elsewhere).toBe(true);
  });

  test("a sync that fails mid-edit still lets the change be cancelled", () => {
    const view = render(<WorkerGitHubSection node={SYNCED_WORKER} onSaved={() => {}} />);
    const containers = () => screen.getByRole("switch", { name: "Share with containers" });
    fireEvent.click(screen.getByRole("button", editButton));
    fireEvent.click(containers());
    view.rerender(
      <WorkerGitHubSection
        node={{ ...SYNCED_WORKER, workerGitHubSync: "failed" }}
        onSaved={() => {}}
      />,
    );
    // The draft survives the failure until it is cancelled.
    expect(containers().getAttribute("aria-checked")).toBe("false");
    const cancel = screen.getByRole("button", { name: "Cancel" });
    cancel.focus();
    fireEvent.click(cancel);
    expect(containers().getAttribute("aria-checked")).toBe("true");
    expectDomAbsent(screen.queryByRole("button", { name: "Save GitHub access" }), "saved draft");
    expectDomAbsent(screen.queryByRole("button", editButton), "summary of a failed sync");
    expect(document.activeElement === screen.getByText(/Sync failed/)).toBe(true);
  });

  test("a worker's connection sections fold, keep typed values, and open for a problem", async () => {
    install({ nodes: [SYNCED_WORKER] });
    installDesktop();
    await renderPage();
    const settings = within(await openSettings("Build box"));
    const routes = within(settings.getByTestId("machine-node-routes"));
    const device = within(settings.getByTestId("machine-device-connection"));
    const heading = routes.getByRole("button", { name: "Address and connection" });
    expect(heading.getAttribute("aria-expanded")).toBe("false");
    expect(routes.getByText("https://build.tailnet.ts.net")).toBeTruthy();
    expectDomAbsent(routes.queryByLabelText("Connection token"), "folded token field");
    // Switching this window needs no unfolding.
    expect(device.getByRole("button", { name: "Connect this window" })).toBeTruthy();
    fireEvent.click(device.getByRole("button", { name: "On this device" }));
    expect(device.getByLabelText("Connection token on this device")).toBeTruthy();

    fireEvent.click(heading);
    fireEvent.change(routes.getByLabelText("Connection token"), { target: { value: "tok-9" } });
    fireEvent.click(heading);
    expect(routes.getByText("https://build.tailnet.ts.net · Unsaved changes")).toBeTruthy();
    fireEvent.click(heading);
    expect((routes.getByLabelText("Connection token") as HTMLInputElement).value).toBe("tok-9");

    // A failed save cannot be folded away.
    const originalInvoke = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation((command: string, args: Record<string, unknown>) =>
      command === "update_node"
        ? Promise.reject(new Error("Route refused"))
        : originalInvoke(command, args),
    );
    fireEvent.click(routes.getByRole("button", { name: "Save connection" }));
    expect((await routes.findByRole("alert")).textContent).toContain("Route refused");
    expectDomAbsent(
      routes.queryByRole("button", { name: "Address and connection" }),
      "fold control beside an error",
    );
  });

  test("a worker's connection sections start open when they need attention", async () => {
    install({
      nodes: [
        {
          ...SYNCED_WORKER,
          hasCredential: false,
          connection: { state: "needs-credential", epoch: 1 },
          workerGitHubSync: "pending",
        },
      ],
    });
    installDesktop({
      ...desktopList,
      connections: desktopList.connections.map((connection) =>
        connection.id === "local" ? connection : { ...connection, requiresToken: true },
      ),
    });
    await renderPage();
    const settings = within(await openSettings("Build box"));
    expect(settings.getByLabelText("Connection token")).toBeTruthy();
    expect(settings.getByLabelText("Connection token on this device")).toBeTruthy();
  });

  /** A worker's settings with this device's saved connection changed. */
  async function openWithDevice(change: Partial<ConnectionList["connections"][number]>) {
    install({ nodes: [SYNCED_WORKER] });
    installDesktop({
      ...desktopList,
      connections: desktopList.connections.map((connection) =>
        connection.id === "local" ? connection : { ...connection, ...change },
      ),
    });
    await renderPage();
    return within(within(await openSettings("Build box")).getByTestId("machine-device-connection"));
  }
  const deviceHeading = { name: "On this device" };
  const savedRoute = desktopList.connections[1]!.routes![0]!;

  for (const [problem, change] of [
    ["a blocked address", { routes: [{ ...savedRoute, blockedReason: "Host key changed" }] }],
    ["an identity conflict", { identity: "conflict" }],
    ["a rejected token", { transport: "authentication-required" }],
    ["an untrusted host", { transport: "trust-blocked" }],
    ["an incompatible version", { transport: "incompatible" }],
    ["an unreachable machine", { transport: "unreachable" }],
  ] as const) {
    test(`this device's connection stays open for ${problem}`, async () => {
      const device = await openWithDevice(change as never);
      expect(device.getByLabelText("Connection token on this device")).toBeTruthy();
      expectDomAbsent(device.queryByRole("button", deviceHeading), "fold control");
      if (problem === "a blocked address")
        expect(device.getByRole("alert").textContent).toContain("Host key changed");
    });
  }

  test("a dropped device connection says so while its section is folded", async () => {
    const detail = "Connection lost; reconnecting.";
    const device = await openWithDevice({ transport: "reconnecting", transportDetail: detail });
    expect(device.getByRole("button", deviceHeading).getAttribute("aria-expanded")).toBe("false");
    expect(device.getByText(detail)).toBeTruthy();
    expectDomAbsent(device.queryByLabelText("Connection token on this device"), "folded token");
    // Once, not twice, when unfolded.
    fireEvent.click(device.getByRole("button", deviceHeading));
    expect(device.getAllByText(detail)).toHaveLength(1);
  });

  for (const [problem, change] of [
    ...(["degraded", "unavailable", "quarantined", "needs-update", "suspended"] as const).map(
      (state) => [`a ${state} connection`, { connection: { state, epoch: 1 } }] as const,
    ),
    ["a refused attachment", { attachment: { status: "refused" } }],
  ] as const) {
    test(`a worker's addresses stay open for ${problem}`, async () => {
      install({ nodes: [{ ...SYNCED_WORKER, ...change } as NodeView] });
      await renderPage();
      const routes = within(
        within(await openSettings("Build box")).getByTestId("machine-node-routes"),
      );
      expect(routes.getByLabelText("Connection token")).toBeTruthy();
      expectDomAbsent(
        routes.queryByRole("button", { name: "Address and connection" }),
        "fold control",
      );
    });
  }

  for (const state of ["connecting", "disabled"] as const) {
    test(`a worker's addresses stay folded while its connection is ${state}`, async () => {
      install({ nodes: [{ ...SYNCED_WORKER, connection: { state, epoch: 1 } }] });
      await renderPage();
      const routes = within(
        within(await openSettings("Build box")).getByTestId("machine-node-routes"),
      );
      expect(
        routes
          .getByRole("button", { name: "Address and connection" })
          .getAttribute("aria-expanded"),
      ).toBe("false");
    });
  }

  test("only portable workers offer explicit credential transfer, off until confirmed", async () => {
    const backend = install({ nodes: [{ ...BUILD, portableWorker: true }, ZED] });
    await renderPage();
    const settings = within(await openSettings("Build box"));
    const toggle = settings.getByRole("switch", { name: "Trust this host with GitHub access" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(toggle);
    expect(
      settings.getByRole("button", { name: "Command node" }).getAttribute("aria-pressed"),
    ).toBe("true");
    fireEvent.click(settings.getByRole("button", { name: "Dedicated token" }));
    const field = settings.getByLabelText("GitHub personal access token");
    expect(field.getAttribute("type")).toBe("password");
    fireEvent.change(field, { target: { value: "ghp_fixture" } });
    fireEvent.click(settings.getByRole("switch", { name: "Share with containers" }));
    expect(backend.called("set_worker_github_access")).toHaveLength(0);
    fireEvent.click(settings.getByRole("button", { name: "Trust host and share" }));
    await waitFor(() =>
      expect(backend.called("set_worker_github_access")[0]?.[1]).toEqual({
        nodeId: BUILD.nodeId,
        trusted: true,
        source: "dedicated",
        containers: true,
        token: "ghp_fixture",
      }),
    );
    expect(backend.routed.some((call) => call.command === "set_worker_github_access")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expectDomAbsent(
      within(await openSettings("Zed")).queryByTestId("worker-github"),
      "ordinary node",
    );
  });

  test("loads and copies a connected machine snapshot on demand, and retains it after a failed refresh", async () => {
    const snapshot = {
      capturedAt: "2026-12-17T12:00:00Z",
      version: "2.42",
      buildCommit: null,
      uptimeSeconds: 12,
      freeMemoryBytes: 1024,
      freeDiskBytes: null,
      logs: ["setup [redacted]"],
      truncated: false,
      failures: [
        {
          environmentId: "env-a",
          name: "Example",
          at: "2026-12-17T11:00:00Z",
          step: "setup",
          exitCode: 1,
          message: "Failed",
          output: ["missing file"],
        },
      ],
    };
    const backend = install({
      respond: (call) => {
        if (call.command !== "get_node_diagnostics") return;
        if (call.args.filter) throw new Error("private remote error");
        return snapshot;
      },
    });
    await renderPage();
    const view = within(await openSettings("Build box"));
    expect(backend.routed.filter((call) => call.command === "get_node_diagnostics")).toHaveLength(
      0,
    );
    fireEvent.click(view.getByRole("button", { name: "View logs" }));
    expect(await view.findByText("setup [redacted]")).toBeTruthy();
    expect(backend.routed).toContainEqual({
      nodeId: "bk_build",
      command: "get_node_diagnostics",
      args: {},
    });
    fireEvent.click(view.getByText("Recent failures (1)"));
    expect(view.getByText("missing file")).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: "Copy snapshot" }));
    expect(JSON.parse(mockWriteText.mock.calls.at(-1)![0]!)).toEqual(snapshot);
    fireEvent.change(view.getByLabelText("Filter backend log"), { target: { value: "disk" } });
    fireEvent.click(view.getByRole("button", { name: "Apply" }));
    expect(await view.findByText(/previous snapshot may be out of date/)).toBeTruthy();
    expect(view.getByText("setup [redacted]")).toBeTruthy();
    expect(backend.routed).toContainEqual({
      nodeId: "bk_build",
      command: "get_node_diagnostics",
      args: { filter: "disk" },
    });
  });

  /** A machine that refuses its logs until `repair_node_link` runs with every loss accepted. */
  function installRefusing(
    ends: string[] = [],
    { node = {}, known = true }: { node?: Partial<NodeView>; known?: boolean } = {},
  ) {
    const view = (refused: boolean) =>
      nodeView("build", "Build box", {
        ...node,
        connection: { ...BUILD.connection, ...(refused ? { linkRefused: true } : {}) },
      });
    let repaired = false;
    const backend = install({
      nodes: [view(known), ZED],
      respond: (call) => {
        if (call.command !== "get_node_diagnostics") return;
        if (!repaired)
          throw Object.assign(new Error("Diagnostics require an attached command node."), {
            code: "node-diagnostics-link",
          });
        return {
          capturedAt: "2026-12-17T12:00:00Z",
          version: "2.42",
          buildCommit: null,
          uptimeSeconds: 12,
          freeMemoryBytes: 1024,
          freeDiskBytes: null,
          logs: ["a log line"],
          truncated: false,
          failures: [],
        };
      },
    });
    const base = invokeMock.getMockImplementation()!;
    const failure: { error: Error | null } = { error: null };
    const accepted: unknown[] = [];
    invokeMock.mockImplementation(async (command: string, args: Record<string, unknown> = {}) => {
      if (command !== "repair_node_link") return base(command, args);
      accepted.push(args.accepted);
      if (failure.error) throw failure.error;
      if (ends.some((loss) => !(args.accepted as string[]).includes(loss)))
        return { outcome: "confirm", ends };
      repaired = true;
      backend.list.nodes = [view(false), ZED];
      return { outcome: "repaired", ends };
    });
    return { ...backend, accepted, failure };
  }
  const repairButton = (within_: ReturnType<typeof within>) =>
    within_.findByRole("button", { name: "Repair link to Build box" });

  test("a machine that refuses its logs is repaired from its row, without a question", async () => {
    const { accepted } = installRefusing();
    await renderPage();
    const button = await repairButton(within(row("Build box")));
    expectDomAbsent(within(row("Zed")).queryByTestId("link-refused"));
    fireEvent.click(button);
    await waitFor(() => expectDomAbsent(within(row("Build box")).queryByTestId("link-refused")));
    expect(accepted).toEqual([[]]);
    expectDomAbsent(screen.queryByRole("alertdialog"));
    expect(mockToastSuccess).toHaveBeenCalledWith("The link to Build box is repaired");
  });

  // An older machine says so only once a read was refused.
  for (const known of [true, false])
    test(`the log view offers the repair and then shows the logs, when the list ${known ? "knows" : "does not know"} it refuses`, async () => {
      installRefusing([], { known });
      await renderPage();
      const view = within(await openSettings("Build box"));
      if (!known) fireEvent.click(view.getByRole("button", { name: "View logs" }));
      const button = await repairButton(view);
      expectDomAbsent(view.queryByText(/Could not read diagnostics/));
      fireEvent.click(button);
      expect(await view.findByText("a log line")).toBeTruthy();
      expectDomAbsent(view.queryByTestId("link-refused"));
    });

  for (const portableWorker of [undefined, true] as const)
    test(`a repair that ends something asks first, can be cancelled, and says what to set up again on ${portableWorker ? "a portable worker" : "a desktop"}`, async () => {
      const { accepted } = installRefusing(["remote-access-key", "ticket-changes"], {
        node: portableWorker ? { portableWorker } : {},
      });
      await renderPage();
      fireEvent.click(await repairButton(within(row("Build box"))));
      let dialog = within(await screen.findByRole("alertdialog"));
      expect(dialog.getByText(/forgets the key it trusts/)).toBeTruthy();
      expect(dialog.getByText(/could not collect are lost/)).toBeTruthy();
      fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
      await waitFor(() => expectDomAbsent(screen.queryByRole("alertdialog")));
      expect(accepted).toEqual([[]]);
      expect(within(row("Build box")).getByTestId("link-refused")).toBeTruthy();

      fireEvent.click(await repairButton(within(row("Build box"))));
      dialog = within(await screen.findByRole("alertdialog"));
      fireEvent.click(dialog.getByRole("button", { name: "Repair link" }));
      expect(
        await screen.findByText(portableWorker ? /fresh pairing code/ : /choose Trust key/),
      ).toBeTruthy();
      expect(accepted).toEqual([[], [], ["remote-access-key", "ticket-changes"]]);
      fireEvent.click(screen.getByRole("button", { name: "Done" }));
      await waitFor(() => expectDomAbsent(screen.queryByRole("alertdialog")));
      expectDomAbsent(within(row("Build box")).queryByTestId("link-refused"));
    });

  test("an older machine asks about work in transit, and what to check afterwards", async () => {
    const { accepted } = installRefusing(["work-in-transit"]);
    await renderPage();
    fireEvent.click(await repairButton(within(row("Build box"))));
    const dialog = within(await screen.findByRole("alertdialog"));
    expect(dialog.getByText(/Update Orkestrator on Build box first/)).toBeTruthy();
    fireEvent.click(dialog.getByRole("button", { name: "Repair link" }));
    expect(await screen.findByText(/check that it arrived/)).toBeTruthy();
    expect(accepted).toEqual([[], ["work-in-transit"]]);
  });

  test("a repair that failed says why and can be tried again", async () => {
    const { failure } = installRefusing();
    failure.error = new Error("Repairing the link of Build box stopped halfway.");
    await renderPage();
    fireEvent.click(await repairButton(within(row("Build box"))));
    await waitFor(() =>
      expect(mockToastError).toHaveBeenCalledWith("Could not repair the link to Build box", {
        description: "Repairing the link of Build box stopped halfway.",
      }),
    );
    const button = (await repairButton(within(row("Build box")))) as HTMLButtonElement;
    await waitFor(() => expect(button.disabled).toBe(false));
  });

  test("a repair that failed after the user agreed says what may have to be set up again", async () => {
    const { failure } = installRefusing(["remote-access-key"]);
    await renderPage();
    fireEvent.click(await repairButton(within(row("Build box"))));
    const dialog = within(await screen.findByRole("alertdialog"));
    failure.error = new Error("Stopped halfway.");
    fireEvent.click(dialog.getByRole("button", { name: "Repair link" }));
    expect(await screen.findByText("The repair of Build box did not finish")).toBeTruthy();
    expect(screen.getByText(/choose Trust key/)).toBeTruthy();
    expect(mockToastError).toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => expectDomAbsent(screen.queryByRole("alertdialog")));
    expect(within(row("Build box")).getByTestId("link-refused")).toBeTruthy();
  });

  test("refuses an oversized snapshot from the machine instead of rendering it", async () => {
    install({
      respond: (call) => {
        if (call.command !== "get_node_diagnostics") return;
        return {
          capturedAt: "2026-12-17T12:00:00Z",
          version: "2.42",
          buildCommit: null,
          uptimeSeconds: 12,
          freeMemoryBytes: 1024,
          freeDiskBytes: null,
          logs: ["oversized " + "x".repeat(70 * 1024)],
          truncated: false,
          failures: [],
        };
      },
    });
    await renderPage();
    const view = within(await openSettings("Build box"));
    fireEvent.click(view.getByRole("button", { name: "View logs" }));
    expect(await view.findByText(/Could not read diagnostics/)).toBeTruthy();
    expectDomAbsent(view.queryByText(/^oversized /));
  });

  test("renames and recolours the machine on itself, through the command node", async () => {
    const backend = install();
    installDesktop();
    await renderPage();
    const settings = within(await openSettings("Build box"));

    await waitFor(() =>
      expect((settings.getByLabelText("Name") as HTMLInputElement).disabled).toBe(false),
    );
    fireEvent.change(settings.getByLabelText("Name"), { target: { value: "Builder" } });
    fireEvent.click(settings.getByRole("button", { name: "Rename" }));
    await waitFor(() =>
      expect(backend.routed.some((call) => call.command === "update_backend_profile")).toBe(true),
    );
    expect(backend.routed.find((call) => call.command === "update_backend_profile")).toEqual({
      nodeId: "bk_build",
      command: "update_backend_profile",
      args: { expectedRevision: 3, displayName: "Builder" },
    });

    fireEvent.click(
      within(settings.getByRole("radiogroup", { name: "Dot color" })).getByRole("radio", {
        name: "Blue",
      }),
    );
    await waitFor(() =>
      expect(
        backend.routed.filter((call) => call.command === "update_backend_profile"),
      ).toHaveLength(2),
    );
  });

  test("CL-04: a profile conflict warns, shows the machine's values and is never retried", async () => {
    const backend = install({
      respond: ({ command }) => {
        if (command === "update_backend_profile") {
          throw new Error(`[${BACKEND_PROFILE_CONFLICT_CODE}] The profile changed (revision 4).`);
        }
        return undefined;
      },
    });
    installDesktop();
    await renderPage();
    const settings = within(await openSettings("Build box"));
    const green = await settings.findByRole("radio", { name: "Green" });
    await waitFor(() => expect((green as HTMLButtonElement).disabled).toBe(false));

    fireEvent.click(green);

    await waitFor(() => expect(mockToastWarning).toHaveBeenCalledTimes(1));
    expect(String(mockToastWarning.mock.calls[0]![0])).toMatch(/changed on another client/);
    expect(mockToastError).not.toHaveBeenCalled();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(backend.routed.filter((call) => call.command === "update_backend_profile")).toHaveLength(
      1,
    );
    // The colours are usable again (not stuck saving).
    await waitFor(() => expect((green as HTMLButtonElement).disabled).toBe(false));
  });

  test("shows state and pings the machine", async () => {
    install();
    installDesktop();
    await renderPage();
    const settings = within(await openSettings("Zed"));

    const status = within(settings.getByTestId("machine-status"));
    expect(status.getByText("Unavailable")).toBeTruthy();
    expect(status.getByText("No route")).toBeTruthy();
    // Zed is not connected and not saved here, so there is nothing to ping.
    expect((status.getByRole("button", { name: "Ping" }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    const build = within(await openSettings("Build box"));
    fireEvent.click(
      within(build.getByTestId("machine-status")).getByRole("button", { name: "Ping" }),
    );
    expect((await build.findByTestId("machine-ping")).textContent).toMatch(/^\d+ ms$/);
  });

  test("this device's own connected machine is never shown as never connected", async () => {
    install({ nodes: [] });
    installDesktop({
      ...desktopList,
      activeConnectionId: "build",
      connections: [
        { ...desktopList.connections[0]!, backendId: "bk_mac" as never, active: false },
        { ...desktopList.connections[1]!, active: true, transport: "connected" },
      ].map((connection) => ({ ...connection, transport: "connected" as const })),
    });
    await renderPage();

    expect(within(row("Local")).getByText("Connected now")).toBeTruthy();
    const status = within(within(await openSettings("Local")).getByTestId("machine-status"));
    expect(status.getByText("Last connected").nextElementSibling?.textContent).toBe("Now");
  });

  test("edits addresses and the token the command node uses, without showing the saved token", async () => {
    const backend = install();
    installDesktop();
    await renderPage();
    const routes = within(
      within(await openSettings("Build box")).getByTestId("machine-node-routes"),
    );

    expect(routes.getByPlaceholderText("Saved — enter a new one to replace it")).toBeTruthy();
    fireEvent.click(routes.getByRole("button", { name: "SSH" }));
    fireEvent.change(routes.getByLabelText("New SSH destination"), { target: { value: "build" } });
    fireEvent.click(routes.getByRole("button", { name: "Add" }));
    fireEvent.click(routes.getByRole("button", { name: /^Move build.* up$/ }));
    fireEvent.click(routes.getByRole("button", { name: "Save connection" }));

    await waitFor(() => expect(backend.called("update_node")).toHaveLength(1));
    const args = backend.called("update_node")[0]![1] as {
      routes: Array<{ kind: string }>;
      routeOrder: string[];
      token?: string;
    };
    expect(args.routes.map((route) => route.kind)).toEqual(["ssh", "https"]);
    expect(args.routeOrder).toHaveLength(2);
    expect(args.token).toBeUndefined();
  });

  test("removing a machine asks first and says nothing on it stops", async () => {
    const backend = install();
    installDesktop();
    await renderPage();
    within(await openSettings("Build box"));

    fireEvent.click(screen.getByRole("button", { name: "Remove Build box" }));
    const confirm = await screen.findByRole("alertdialog");
    expect(confirm.textContent).toContain("Nothing on Build box is stopped or deleted");
    fireEvent.click(within(confirm).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(backend.called("forget_node")).toHaveLength(1));
    expect(backend.called("forget_node")[0]![1]).toEqual({
      nodeId: "bk_build",
      withoutDetach: false,
    });
  });

  test("in leaf mode the page names the controller, and the current machine can detach it", async () => {
    const backend = install({
      status: {
        ...commandStatus,
        mode: "leaf",
        controllers: [
          {
            controllerId: "bk_top" as never,
            displayName: "Office desktop",
            attachedAt: "2026-10-21T00:00:00.000Z",
            lastContactAt: "2026-10-21T00:01:00.000Z",
          },
        ],
        mostRecentControllerId: "bk_top" as never,
        suspendedSubordinateCount: 1,
      },
      nodes: [],
    });
    render(<MachinesSettings />);
    await waitFor(() => expect(screen.getByTestId("leaf-mode-notice")).toBeTruthy());
    expect(screen.getByTestId("leaf-mode-notice").textContent).toContain("Office desktop");

    const settings = within(await openSettings("Desk"));
    expect(settings.getByTestId("controllers").textContent).toContain("(most recent)");
    fireEvent.click(settings.getByRole("button", { name: "Detach" }));
    await waitFor(() => expect(backend.called("detach_controller_here")).toHaveLength(1));
  });
});

test("a leaf's own window lists only its own agent logins", async () => {
  install({
    status: {
      ...commandStatus,
      mode: "leaf",
      controllers: [
        {
          controllerId: "bk_top" as never,
          displayName: "Office desktop",
          attachedAt: "2026-10-21T00:00:00.000Z",
          lastContactAt: "2026-10-21T00:01:00.000Z",
        },
      ],
      mostRecentControllerId: "bk_top" as never,
      suspendedSubordinateCount: 0,
    },
    nodes: [],
  });
  const originalInvoke = invokeMock.getMockImplementation()!;
  const snapshot = { accounts: [], active: { claude: "default", codex: "default" } };
  invokeMock.mockImplementation((command, args) =>
    command === "list_machine_agent_accounts"
      ? Promise.resolve({
          machines: [
            { nodeId: "self", name: "Desk", self: true, state: "ok", snapshot },
            // A stray peer row must not show: a leaf's machines are not its own to manage.
            { nodeId: "bk_other", name: "Other", self: false, state: "ok", snapshot },
          ],
        })
      : originalInvoke(command, args),
  );
  render(<MachinesSettings />);
  await waitFor(() => expect(screen.getAllByTestId("machine-agent-accounts-row")).toHaveLength(1));
  expect(screen.getByTestId("machine-agent-accounts-row").textContent).toContain("Desk");
  expectDomAbsent(screen.queryByRole("button", { name: "By account" }), "By account toggle");
});

// Settings is a z-[60] fullscreen surface; a default z-50 dialog renders
// behind it while Radix blocks pointer events, so the app looks frozen.
describe("machine dialogs open above fullscreen settings", () => {
  for (const button of ["Add machine", "Settings for Build box", "Updates for Build box"]) {
    test(button, async () => {
      install();
      installDesktop();
      await renderPage();
      fireEvent.click(screen.getByRole("button", { name: new RegExp(`^${button}`) }));
      const dialog = await screen.findByRole("dialog");
      const overlay = document.querySelector<HTMLElement>('[data-slot="dialog-overlay"]')!;
      expect(dialog.className).toContain("z-[80]");
      expect(dialog.className).not.toContain("z-50");
      expect(overlay.className).toContain("z-[80]");
    });
  }
});

test("a lazy Settings request opens the current machine updates after Machines mounts", async () => {
  install();
  const sections: string[] = [];
  const stop = onGlobalSettingsRequest((section) => sections.push(section));
  try {
    act(() => requestCurrentMachineUpdates());
    expect(sections).toEqual(["machines"]);
    render(<MachinesSettings />);
    expect(await screen.findByRole("dialog", { name: "Updates for Desk" })).toBeTruthy();
    expect(takeMachineUpdatesRequest()).toBe(false);
  } finally {
    stop();
  }
});

test("browser discovery failure keeps the connected machine and updates available with retry", async () => {
  let failed = true;
  install({ discoveryFails: () => failed });
  render(<MachinesSettings />);
  const updates = await screen.findByRole("button", { name: "Updates for Desk" });
  expect((updates as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(updates);
  const dialog = await screen.findByRole("dialog", { name: "Updates for Desk" });
  expect(within(dialog).getByText("Agent tools")).toBeTruthy();
  fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
  failed = false;
  fireEvent.click(screen.getByRole("button", { name: "Retry machine discovery" }));
  await screen.findByRole("button", { name: "Settings for Build box" });
  await waitFor(() =>
    expectDomAbsent(screen.queryByRole("button", { name: "Retry machine discovery" }), "retry"),
  );
});

test("This device can disable the all-machines feature", async () => {
  install();
  const connections = installDesktop({
    ...desktopList,
    features: { federation: true, sshRoutes: true, routeFallback: true },
  });
  await renderPage();
  fireEvent.click(screen.getByRole("switch", { name: "Show all machines together" }));
  await waitFor(() => expect(connections.setFeatures).toHaveBeenCalledWith({ federation: false }));
});

test("onboarding explains subordinate suspension and offers a direct device-only connection", async () => {
  const backend = install();
  const connections = installDesktop();
  await renderPage();
  fireEvent.click(screen.getByRole("button", { name: "Add machine" }));
  const dialog = within(await screen.findByRole("dialog"));
  expect(dialog.getByText(/enters leaf mode/).textContent).toContain(
    "subordinate links and command activity are suspended",
  );
  fireEvent.click(dialog.getByRole("checkbox", { name: "Save on this device only" }));
  expectDomAbsent(dialog.queryByText(/enters leaf mode/), "attachment description");
  fireEvent.change(dialog.getByLabelText("Machine name or HTTPS address"), {
    target: { value: "direct" },
  });
  fireEvent.change(dialog.getByLabelText("Gateway token of that machine"), {
    target: { value: "test-token" },
  });
  fireEvent.click(dialog.getByRole("button", { name: "Add machine" }));
  await waitFor(() => expect(connections.connect).toHaveBeenCalledTimes(1));
  expect(backend.called("add_node")).toHaveLength(0);
});

async function deviceSettings(name = "Build box") {
  fireEvent.click(within(row(name)).getByRole("button", { name: `Settings for ${name}` }));
  return within(await screen.findByTestId("machine-device-connection"));
}

test("switching an inactive Local connection uses the normal reload and hides remote settings", async () => {
  install({ status: { ...commandStatus, nodeId: "bk_build" as never } });
  const connections = installDesktop({
    ...desktopList,
    activeConnectionId: "build",
    connections: desktopList.connections.map((c) => ({ ...c, active: c.id === "build" })),
  });
  const reload = spyOn(window.location, "reload").mockImplementation(() => {});
  await renderPage();
  const settings = await deviceSettings("Local");
  expectDomAbsent(settings.queryByText("Addresses"), "remote routes");
  expectDomAbsent(settings.queryByLabelText("Name on this device"), "Local rename");
  expectDomAbsent(settings.queryByLabelText("Connection token on this device"), "remote token");
  expectDomAbsent(
    settings.queryByRole("button", { name: "Forget on this device" }),
    "forget Local",
  );
  fireEvent.click(settings.getByRole("button", { name: "Connect this window" }));
  await waitFor(() => expect(connections.use).toHaveBeenCalledWith("local"));
  expect(reload).toHaveBeenCalledTimes(1);
});

test("token failure retains the draft, reports the error and allows a successful retry", async () => {
  install();
  const connections = installDesktop();
  connections.updateToken.mockRejectedValueOnce(new Error("Token rejected"));
  await renderPage();
  const settings = await deviceSettings();
  const token = settings.getByLabelText("Connection token on this device") as HTMLInputElement;
  fireEvent.change(token, { target: { value: " test-token " } });
  fireEvent.click(settings.getByRole("button", { name: "Save token" }));
  expect(await settings.findByText("Token rejected")).toBeTruthy();
  expect(token.value).toBe(" test-token ");
  fireEvent.click(settings.getByRole("button", { name: "Save token" }));
  await waitFor(() => expect(token.value).toBe(""));
  expect(connections.updateToken).toHaveBeenLastCalledWith("build", "test-token");
});

for (const active of [false, true]) {
  test(`forgetting a ${active ? "active" : "inactive"} saved remote connection`, async () => {
    install();
    const connections = installDesktop({
      ...desktopList,
      connections: desktopList.connections.map((c) => ({
        ...c,
        active: active ? c.id === "build" : c.id === "local",
      })),
    });
    const reload = spyOn(window.location, "reload").mockImplementation(() => {});
    await renderPage();
    const settings = await deviceSettings(active ? "Desk" : "Build box");
    fireEvent.click(settings.getByRole("button", { name: "Forget on this device" }));
    const confirm = within(await screen.findByRole("alertdialog"));
    expect(connections.forget).not.toHaveBeenCalled();
    fireEvent.click(confirm.getByRole("button", { name: "Forget on this device" }));
    await waitFor(() => expect(connections.forget).toHaveBeenCalledWith("build"));
    expect(reload).toHaveBeenCalledTimes(active ? 1 : 0);
  });
}

test("native WKWebView switching lets its connection bridge navigate without reloading", async () => {
  install();
  const connections = installDesktop();
  window.__orkestratorClientPlatform = "ios-wkwebview";
  const reload = spyOn(window.location, "reload").mockImplementation(() => {});
  await renderPage();
  const settings = await deviceSettings();
  fireEvent.click(settings.getByRole("button", { name: "Connect this window" }));
  await waitFor(() => expect(connections.use).toHaveBeenCalledWith("build"));
  expect(reload).not.toHaveBeenCalled();
});

test("a machine has one name: the device section offers none of its own", async () => {
  install();
  installDesktop({
    ...desktopList,
    connections: desktopList.connections.map((c) =>
      c.id === "build" ? { ...c, name: "My builder", nickname: "My builder" } : c,
    ),
  });
  await renderPage();
  expect(row("Build box").textContent).not.toContain("My builder");
  const settings = await deviceSettings();
  expectDomAbsent(settings.queryByLabelText("Name on this device"), "device name field");
  expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("Build box");
});

test("failed connection mutations report errors and leave retry controls usable", async () => {
  install();
  const connections = installDesktop();
  connections.use.mockRejectedValueOnce(new Error("switch failed"));
  connections.forget.mockRejectedValueOnce(new Error("forget failed"));
  const reload = spyOn(window.location, "reload").mockImplementation(() => {});
  await renderPage();
  const settings = await deviceSettings();
  fireEvent.click(settings.getByRole("button", { name: "Connect this window" }));
  await waitFor(() =>
    expect(mockToastError).toHaveBeenCalledWith("Could not switch this window", {
      description: "switch failed",
    }),
  );
  expect(
    (settings.getByRole("button", { name: "Connect this window" }) as HTMLButtonElement).disabled,
  ).toBe(false);
  fireEvent.click(settings.getByRole("button", { name: "Forget on this device" }));
  const confirm = within(await screen.findByRole("alertdialog"));
  fireEvent.click(confirm.getByRole("button", { name: "Forget on this device" }));
  await waitFor(() =>
    expect(mockToastError).toHaveBeenCalledWith("Could not forget it", {
      description: "forget failed",
    }),
  );
  expect(
    (confirm.getByRole("button", { name: "Forget on this device" }) as HTMLButtonElement).disabled,
  ).toBe(false);
  expect(reload).not.toHaveBeenCalled();
});

test("the account overview follows machine additions and removals while Settings stays open", async () => {
  const callbacks = new Map<string, (event: { payload: unknown }) => void>();
  const listener = listen as ReturnType<typeof mock>;
  listener.mockImplementation(async (event, callback) => {
    callbacks.set(event, callback);
    return () => {};
  });
  const installed = install({ nodes: [BUILD] });
  const originalInvoke = invokeMock.getMockImplementation()!;
  let fleet = [
    {
      nodeId: "self",
      name: "Desk",
      self: true,
      state: "ok",
      snapshot: { accounts: [], active: { claude: "default", codex: "default" } },
    },
  ];
  invokeMock.mockImplementation((command, args) =>
    command === "list_machine_agent_accounts"
      ? Promise.resolve({ machines: fleet })
      : originalInvoke(command, args),
  );
  try {
    render(<MachinesSettings />);
    await screen.findByTestId("machine-agent-accounts-row");
    fleet = [...fleet, { ...fleet[0]!, nodeId: "bk_zed", name: "Zed", self: false }];
    installed.list.nodes = [BUILD, ZED];
    await act(async () => callbacks.get("nodes-changed")!({ payload: undefined }));
    await waitFor(() =>
      expect(screen.getAllByTestId("machine-agent-accounts-row")).toHaveLength(2),
    );
    fleet = [fleet[0]!];
    installed.list.nodes = [BUILD];
    await act(async () => callbacks.get("nodes-changed")!({ payload: undefined }));
    await waitFor(() =>
      expect(screen.getAllByTestId("machine-agent-accounts-row")).toHaveLength(1),
    );
  } finally {
    listener.mockReset();
    listener.mockImplementation(() => Promise.resolve(() => {}));
  }
});

for (const nodeId of ["bk_self", null]) {
  test(`self Rebuild opens local Container settings with nodeId ${nodeId}`, async () => {
    const originalDialogs = useAppDialogStore.getState();
    const originalUI = appCommandStore(uiStore).getState();
    portalStore.store.setState({ selfId: "bk_self" as never });
    useRemoteWorkspaceStore.setState({ active: null });
    install({
      status: { ...commandStatus, nodeId: nodeId as never },
      maintenance: {
        self: {
          ...current,
          image: {
            name: "orkestrator-v2:latest",
            present: true,
            compatible: true,
            reason: null,
            releaseReference: "ghcr.io/orkestrator-ai/orkestrator-v2:2.25.0",
            outdatedEnvironments: [{ id: "env-self", projectId: "project-1", name: "self-old" }],
          },
        },
      },
    });
    installDesktop();
    const closeSettings = mock(() => undefined);
    const stopListening = onGlobalSettingsCloseRequest(closeSettings);
    try {
      await renderPage();
      fireEvent.click(within(row("Desk")).getByRole("button", { name: /^Updates for Desk/ }));
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(await within(dialog).findByRole("button", { name: "Rebuild self-old" }));
      expect(closeSettings).toHaveBeenCalledTimes(1);
      expectDomAbsent(screen.queryByText("Updates for Desk"));
      expect(useRemoteWorkspaceStore.getState().active).toBeNull();
      expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBe("env-self");
      expect(useAppDialogStore.getState().request).toEqual({
        nodeId: commandNodeId(),
        kind: "environment-settings",
        environmentId: "env-self",
        section: "container",
      });
    } finally {
      stopListening();
      portalStore.store.setState(originalPortal, true);
      useRemoteWorkspaceStore.setState(originalRemote, true);
      useAppDialogStore.setState(originalDialogs, true);
      appCommandStore(uiStore).setState(originalUI, true);
    }
  });
}

for (const mode of ["command", "leaf"] as const) {
  test(`agent accounts use wide sizing inside the page query container in ${mode} mode`, async () => {
    install({ status: { ...commandStatus, mode }, nodes: [] });
    const originalInvoke = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation((command, args) =>
      command === "list_machine_agent_accounts"
        ? Promise.resolve({
            machines: [
              {
                nodeId: "self",
                name: "Desk",
                self: true,
                state: "ok",
                snapshot: { accounts: [], active: { claude: "default", codex: "default" } },
              },
            ],
          })
        : originalInvoke(command, args),
    );
    render(<MachinesSettings />);
    await screen.findByTestId("machine-agent-accounts-row");
    const table = screen.getByTestId("machine-agent-accounts-table");
    expect(table.classList.contains("w-max")).toBe(true);
    expect(table.classList.contains("max-w-[100cqw]")).toBe(true);
    expect(table.closest(".\\@container")).toBeTruthy();
  });
}
