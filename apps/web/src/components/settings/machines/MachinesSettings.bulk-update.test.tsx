import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { NodeListResult, NodeStatus, NodeView } from "@orkestrator/protocol/command-nodes";
import type {
  HostMaintenanceSnapshot,
  HostRestartImpact,
} from "@orkestrator/protocol/host-maintenance";
import {
  hostMaintenanceSnapshotFixture,
  hostUpdateJobFixture,
} from "@orkestrator/protocol/testing/host-maintenance-fixtures";
import { invoke } from "@/lib/native/backend";
import { expectDomAbsent } from "../../../../../../tests/bounded-test-diagnostics";
import { descriptions, fleetUpdateTimings } from "./bulk-update";
import { describeHostUpdateJob } from "../HostUpdatesPanel";
import { mockToastWarning, resetSonnerMocks } from "../../../../../../tests/mocks/sonner";
import { MachinesSettings } from "./MachinesSettings";

const invokeMock = invoke as unknown as ReturnType<typeof mock>;
const defaultTimings = { ...fleetUpdateTimings };

afterEach(() => {
  Object.assign(fleetUpdateTimings, defaultTimings);
  cleanup();
  mock.restore();
  resetSonnerMocks();
  invokeMock.mockReset();
  invokeMock.mockImplementation(() => Promise.resolve());
});

const status: NodeStatus = {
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
      { id: "https" as never, kind: "https", enabled: true, origin: `https://${id}.ts.net` },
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

const nodes = [
  nodeView("build", "Build box"),
  nodeView("zed", "Zed", {
    connection: { state: "unavailable", epoch: 1, lastError: { code: "x", message: "No route" } },
  }),
];

const impact: HostRestartImpact = {
  workingAgents: 2,
  waitingAgents: 0,
  activePipelines: 0,
  terminals: 0,
  hostServers: 0,
  measuredAt: "t",
} as HostRestartImpact;

function updater(overrides: Partial<HostMaintenanceSnapshot["updater"]>) {
  return {
    kind: "standalone" as const,
    available: true,
    reason: null,
    latestVersion: null,
    updateAvailable: null,
    checkedAt: null,
    checkError: null,
    ...overrides,
  };
}

/**
 * Desk (this window's machine) is on the newest release; Build box is one
 * behind; Zed cannot be reached. Every machine command is recorded in order.
 */
function install(
  override?: (
    machine: "self" | "bk_build",
    command: string,
    args: Record<string, unknown>,
  ) => unknown,
) {
  const calls: string[] = [];
  const submissions: Record<string, unknown>[] = [];
  const desk = hostMaintenanceSnapshotFixture({ version: "2.36.0" });
  const build = hostMaintenanceSnapshotFixture({
    version: "2.35.0",
    updater: updater({}),
  });
  const answer = (machine: "self" | "bk_build", command: string) => {
    calls.push(`${machine}:${command}`);
    const before = machine === "self" ? desk : build;
    switch (command) {
      case "get_host_maintenance":
        return before;
      case "get_host_restart_impact":
        return impact;
      default:
        return undefined;
    }
  };
  invokeMock.mockImplementation(async (command: string, args: Record<string, unknown> = {}) => {
    if (command === "start_fleet_update") submissions.push(args);
    if (command === "get_fleet_update")
      return (
        override?.("self", command, args) ?? {
          installationId: "bk_self",
          namespace: "ns",
          operation: null,
        }
      );
    if (command === "get_node_status") return status;
    if (command === "list_nodes") {
      return {
        revision: 1,
        mode: "command",
        suspended: false,
        nodes,
        pendingDetaches: [],
      } satisfies NodeListResult;
    }
    if (command === "get_backend_profile") {
      return { revision: 1, displayName: "Desk", colorToken: "violet", updatedAt: "t" };
    }
    if (command === "invoke_on_node") {
      if (args.nodeId !== "bk_build") throw new Error("not reachable");
      const inner = String(args.command);
      if (inner === "get_backend_profile") {
        return {
          outcome: "ok",
          result: { revision: 3, displayName: "Build box", colorToken: "teal", updatedAt: "t" },
        };
      }
      return {
        outcome: "ok",
        result: await (override?.(
          "bk_build",
          inner,
          (args.args as Record<string, unknown>) ?? {},
        ) ?? answer("bk_build", inner)),
      };
    }
    return override?.("self", command, args) ?? answer("self", command);
  });
  return { calls, submissions };
}

function row(name: string): HTMLElement {
  const match = screen
    .getAllByTestId("machine-row")
    .find((element) => element.textContent?.includes(name));
  if (!match) throw new Error(`No row for ${name}`);
  return match;
}

test("ticked machines update to the latest release, this window's machine last", async () => {
  const backend = install();
  render(<MachinesSettings />);
  await waitFor(() => expect(screen.getAllByTestId("machine-row")).toHaveLength(3));

  const update = screen.getByRole("button", { name: "Update app to latest" }) as HTMLButtonElement;
  expect(update.disabled).toBe(true);
  // An unreachable machine cannot be ticked.
  expect(
    within(row("Zed")).getByRole("checkbox", { name: "Select Zed" }).hasAttribute("disabled"),
  ).toBe(true);

  fireEvent.click(screen.getByRole("checkbox", { name: "Select every machine that can update" }));
  expect(screen.getByText("2 of 2 selected")).toBeTruthy();
  expect(update.disabled).toBe(false);
  fireEvent.click(update);

  const dialog = await screen.findByRole("alertdialog");
  expect(within(dialog).getByText("Update 2 machines to the latest Orkestrator?")).toBeTruthy();
  await waitFor(() => expect(within(dialog).getAllByText("2 agents working")).toHaveLength(2));
  expect(within(dialog).getByText(/This window's machine is asked last/)).toBeTruthy();
  fireEvent.click(within(dialog).getByRole("button", { name: "Update 2 machines" }));

  await waitFor(() => expect(backend.submissions).toHaveLength(1));
  expect(backend.submissions[0]).toMatchObject({
    installationId: "bk_self",
    nodeIds: ["bk_self", "bk_build"],
    drain: "now",
  });
  expect(backend.calls.some((call) => call.includes("request_host_update"))).toBe(false);
});

test("a single ticked machine names itself in the confirmation", async () => {
  install();
  render(<MachinesSettings />);
  await waitFor(() => expect(screen.getAllByTestId("machine-row")).toHaveLength(3));
  fireEvent.click(within(row("Build box")).getByRole("checkbox", { name: "Select Build box" }));
  fireEvent.click(screen.getByRole("button", { name: "Update app to latest" }));
  const dialog = await screen.findByRole("alertdialog");
  expect(within(dialog).getByText("Update Build box to the latest Orkestrator?")).toBeTruthy();
  expectDomAbsent(within(dialog).queryByText(/This window's machine/));
  fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
  await waitFor(() => expectDomAbsent(screen.queryByRole("alertdialog")));
  expect(screen.getByText("1 of 2 selected")).toBeTruthy();
});

async function confirmBuild() {
  fireEvent.click(within(row("Build box")).getByRole("checkbox", { name: "Select Build box" }));
  fireEvent.click(screen.getByRole("button", { name: "Update app to latest" }));
  const dialog = await screen.findByRole("alertdialog");
  fireEvent.click(within(dialog).getByRole("button", { name: "Update" }));
}

for (const state of [
  "checking",
  "submitting",
  "accepted",
  "failed",
  "unknown",
  "succeeded",
] as const) {
  test("a reloaded window reads " + state + " from the owner without dispatch", async () => {
    install((_machine, command) =>
      command === "get_fleet_update"
        ? {
            installationId: "bk_self",
            namespace: "ns",
            operation: {
              operationId: "op",
              revision: 3,
              stage: "observing",
              state: "running",
              actions: ["checking", "submitting", "accepted"].includes(state)
                ? ["refresh"]
                : ["review"],
              targets: [{ nodeId: "bk_build", state }],
              drain: "now",
              maxWaitSeconds: 3600,
            },
          }
        : undefined,
    );
    for (let i = 0; i < 2; i++) {
      const view = render(<MachinesSettings />);
      await waitFor(() =>
        expect(within(row("Build box")).getByTestId("machine-update-status").textContent).toBe(
          descriptions[state],
        ),
      );
      expect(within(row("Desk")).getByRole("checkbox").hasAttribute("disabled")).toBe(
        ["checking", "submitting", "accepted"].includes(state),
      );
      view.unmount();
    }
  });
}
test("a lost acknowledgement reads the exact request without resending", async () => {
  let submitted: unknown;
  let recovered = false;
  const backend = install((_machine, command, args) => {
    if (command === "start_fleet_update") {
      submitted = args.requestId;
      throw new Error("disconnected");
    }
    if (command === "get_fleet_update" && submitted && args.requestId === submitted)
      recovered = true;
  });
  render(<MachinesSettings />);
  await waitFor(() => expect(screen.getAllByTestId("machine-row")).toHaveLength(3));
  await confirmBuild();
  await waitFor(() => expect(recovered).toBe(true));
  expect(backend.submissions).toHaveLength(1);
});

test("the wait-until-idle switch and restart timeout reach the selected host", async () => {
  let request: Record<string, unknown> | undefined;
  install((machine, command, args) => {
    if (machine === "self" && command === "start_fleet_update") request = args;
  });
  render(<MachinesSettings />);
  await waitFor(() => expect(screen.getAllByTestId("machine-row")).toHaveLength(3));
  fireEvent.click(screen.getByRole("checkbox", { name: "Select Build box" }));
  fireEvent.click(screen.getByRole("button", { name: "Update app to latest" }));
  const dialog = await screen.findByRole("alertdialog");
  fireEvent.click(
    within(dialog).getByRole("switch", { name: "Wait until no agent or pipeline is running" }),
  );
  const select = within(dialog).getByRole("combobox", { name: "Restart anyway after" });
  fireEvent.keyDown(select, { key: "ArrowDown" });
  fireEvent.click(await screen.findByRole("option", { name: "30 minutes" }));
  fireEvent.click(within(dialog).getByRole("button", { name: "Update when idle" }));
  await waitFor(() =>
    expect(request).toMatchObject({
      nodeIds: ["bk_build"],
      drain: "when-idle",
      maxWaitSeconds: 1800,
    }),
  );
});

test("no fallback to renderer updates when the command node cannot return a batch", async () => {
  const backend = install((_machine, command) => {
    if (command === "get_fleet_update") throw new Error("unavailable");
  });
  render(<MachinesSettings />);
  await screen.findByText(/Fleet updates unavailable/);
  expect(within(row("Build box")).getByRole("checkbox").hasAttribute("disabled")).toBe(true);
  expect(backend.submissions).toHaveLength(0);
});

test("switching away after acceptance and returning recovers completion and controls", async () => {
  let state = "idle";
  const backend = install((_machine, command) => {
    if (command === "start_fleet_update") {
      state = "accepted";
      return "operation";
    }
    if (command === "get_fleet_update" && state !== "idle") {
      const active = state === "accepted";
      return {
        installationId: "bk_self",
        namespace: "ns",
        operation: {
          operationId: "operation",
          revision: active ? 3 : 4,
          stage: active ? "observing" : "succeeded",
          state: active ? "running" : "succeeded",
          actions: [active ? "refresh" : "review"],
          targets: [{ nodeId: "bk_build", state }],
          drain: "now",
          maxWaitSeconds: 3600,
        },
      };
    }
  });
  const view = render(<MachinesSettings />);
  await waitFor(() => expect(screen.getAllByTestId("machine-row")).toHaveLength(3));
  await confirmBuild();
  await screen.findByText(descriptions.accepted);
  view.rerender(<div>Another environment</div>);
  state = "succeeded";
  view.rerender(<MachinesSettings />);
  await screen.findByText(descriptions.succeeded);
  expect(within(row("Build box")).getByRole("checkbox").hasAttribute("disabled")).toBe(false);
  expect(backend.submissions).toHaveLength(1);
});

function fleetOperation(
  targets: Record<string, unknown>[],
  active: boolean,
  operationId = "operation",
) {
  return {
    installationId: "bk_self",
    namespace: "ns",
    operation: {
      operationId,
      revision: active ? 3 : 4,
      stage: active ? "observing" : "failed",
      state: active ? "running" : "failed",
      actions: [active ? "refresh" : "review"],
      targets,
      drain: "now",
      maxWaitSeconds: 3600,
    },
  };
}

test("a start reply that never comes is looked up by its request, not resent", async () => {
  fleetUpdateTimings.startReplyMs = 30;
  fleetUpdateTimings.activePollMs = 20;
  let requestId: unknown;
  let completed = false;
  const backend = install((_machine, command, args) => {
    if (command === "start_fleet_update") {
      requestId = args.requestId;
      return new Promise(() => {});
    }
    if (command === "get_fleet_update" && requestId !== undefined)
      return fleetOperation(
        [{ nodeId: "bk_build", state: completed ? "succeeded" : "accepted" }],
        !completed,
      );
  });
  render(<MachinesSettings />);
  await waitFor(() => expect(screen.getAllByTestId("machine-row")).toHaveLength(3));
  await confirmBuild();
  await screen.findByText(descriptions.accepted);
  await waitFor(() => expectDomAbsent(screen.queryByRole("alertdialog")));
  expect(within(row("Desk")).getByRole("checkbox").hasAttribute("disabled")).toBe(true);
  completed = true;
  await screen.findByText(descriptions.succeeded);
  await waitFor(() =>
    expect(within(row("Desk")).getByRole("checkbox").hasAttribute("disabled")).toBe(false),
  );
  expect(backend.submissions).toHaveLength(1);
  expect(mockToastWarning).not.toHaveBeenCalled();
});

test("a refused start keeps the dialog and the selection and says why", async () => {
  const backend = install((_machine, command) => {
    if (command === "start_fleet_update") throw new Error("A fleet update is in progress");
  });
  render(<MachinesSettings />);
  await waitFor(() => expect(screen.getAllByTestId("machine-row")).toHaveLength(3));
  await confirmBuild();
  const dialog = await screen.findByRole("alertdialog");
  await waitFor(() =>
    expect(within(dialog).getByRole("alert").textContent).toBe("A fleet update is in progress"),
  );
  expect(
    (within(dialog).getByRole("button", { name: "Update" }) as HTMLButtonElement).disabled,
  ).toBe(true);
  expect(backend.submissions).toHaveLength(1);
  expect(mockToastWarning).not.toHaveBeenCalled();
  fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
  await waitFor(() => expectDomAbsent(screen.queryByRole("alertdialog")));
  expect(screen.getByText("1 of 2 selected")).toBeTruthy();
});

test("a batch that starts elsewhere while confirming is refused without a request", async () => {
  fleetUpdateTimings.idlePollMs = 20;
  let elsewhere = false;
  const backend = install((_machine, command) => {
    if (command === "get_fleet_update" && elsewhere)
      return fleetOperation([{ nodeId: "bk_build", state: "checking" }], true, "other");
  });
  render(<MachinesSettings />);
  await waitFor(() => expect(screen.getAllByTestId("machine-row")).toHaveLength(3));
  fireEvent.click(within(row("Build box")).getByRole("checkbox", { name: "Select Build box" }));
  fireEvent.click(screen.getByRole("button", { name: "Update app to latest" }));
  const dialog = await screen.findByRole("alertdialog");
  elsewhere = true;
  await screen.findByText(descriptions.checking);
  fireEvent.click(within(dialog).getByRole("button", { name: "Update" }));
  await waitFor(() =>
    expect(within(dialog).getByRole("alert").textContent).toBe(
      "Another update is already running.",
    ),
  );
  expect(backend.submissions).toHaveLength(0);
  fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
  await waitFor(() => expectDomAbsent(screen.queryByRole("alertdialog")));
  expect(
    within(row("Build box"))
      .getByRole("checkbox", { name: "Select Build box" })
      .getAttribute("data-state"),
  ).toBe("checked");
});

const settledAt = "2026-11-01T12:00:00.000Z";
const before = "2026-11-01T11:00:00.000Z";
const after = "2026-11-01T13:00:00.000Z";
const oldFailure = hostUpdateJobFixture({ id: "old", state: "failed", requestedAt: before });
const laterJob = hostUpdateJobFixture({ id: "later", state: "succeeded", requestedAt: after });
for (const { name, target, build, status } of [
  {
    name: "an unrelated revision keeps the batch result over an older failed job",
    target: { state: "current", observedRevision: 2, settledAt },
    build: { revision: 9, job: oldFailure },
    status: descriptions.current,
  },
  {
    name: "the batch's own finished job says how it ended",
    target: { state: "accepted", jobId: "old" },
    build: { revision: 9, job: oldFailure },
    status: describeHostUpdateJob(oldFailure, null),
  },
  {
    name: "a job requested after the batch settled supersedes its result",
    target: { state: "failed", observedRevision: 2, settledAt },
    build: { revision: 9, job: laterJob },
    status: describeHostUpdateJob(laterJob, null),
  },
  {
    name: "a later check clears a settled failure",
    target: { state: "failed", observedRevision: 2, settledAt },
    build: { revision: 9, updater: updater({ checkedAt: after, updateAvailable: false }) },
    status: null,
  },
  {
    name: "a check timeout stays until the machine checks again",
    target: { state: "timeout", settledAt },
    build: { revision: 9, updater: updater({ checkedAt: before }) },
    status: descriptions.timeout,
  },
  {
    name: "a machine the batch found offline that answers again is no longer offline",
    target: { state: "offline", settledAt },
    build: { revision: 1 },
    status: null,
  },
]) {
  test(name, async () => {
    install((machine, command) => {
      if (command === "get_fleet_update")
        return fleetOperation([{ nodeId: "bk_build", ...target }], target.state === "accepted");
      if (machine === "bk_build" && command === "get_host_maintenance")
        return hostMaintenanceSnapshotFixture({
          version: "2.35.0",
          updater: updater({}),
          ...build,
        });
    });
    render(<MachinesSettings />);
    await waitFor(() => expect(screen.getAllByTestId("machine-row")).toHaveLength(3));
    // The fleet snapshot and Build box's reading have both arrived.
    await waitFor(() => expect(screen.getByTestId("bulk-update-bar").textContent).toMatch(/^1 /));
    await waitFor(() =>
      expect(
        within(row("Build box"))
          .getByRole("button", { name: /^Updates for/ })
          .getAttribute("title"),
      ).not.toBe("Updates"),
    );
    if (status === null) {
      await waitFor(() =>
        expectDomAbsent(within(row("Build box")).queryByTestId("machine-update-status")),
      );
    } else {
      await waitFor(() =>
        expect(within(row("Build box")).getByTestId("machine-update-status").textContent).toBe(
          status,
        ),
      );
    }
  });
}
