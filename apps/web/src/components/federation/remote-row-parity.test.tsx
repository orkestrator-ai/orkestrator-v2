import { toNodeEnvironmentSummary } from "@orkestrator/protocol/node-summaries";
/**
 * What another machine's rows and repository headings show now that they share
 * this window's components: agent-mail badges, the project home's activity,
 * and the activity list's controls bar. The facts-level parity of a row is
 * pinned by `environment-row-model.parity.test.ts`.
 */
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import type { ReactNode } from "react";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import {
  environmentKey,
  environmentRef,
  projectKey,
  projectRef,
  type BackendId,
} from "@orkestrator/protocol/federation";
import type { MachineView } from "@/lib/federation/aggregate";
import type { FederatedEnvironment } from "@/lib/federation/summaries";
import { EnvironmentRow } from "@/components/environments/EnvironmentRow";
import { nodeEnvironmentRowFacts } from "@/components/environments/environment-row-facts";
import { useHoverTooltip } from "@/components/ui/hover-tooltip";
import { portalStore } from "@/lib/portal/portal-store";
import { useMachineViewStore } from "@/stores/machineViewStore";
import { useRemoteWorkspaceStore } from "@/stores/remoteWorkspaceStore";
import { configStore } from "@/stores/configStore";
import { uiStore } from "@/stores/uiStore";
import {
  connectionList,
  installDesktopFake,
  remoteConnection,
  sharedIdDataset,
  uninstallDesktopFake,
} from "@/test/federation-desktop-fake";
import { mockWriteText } from "../../../../../tests/mocks/clipboard";
import { FederatedActivityList } from "./FederatedSidebarSections";
import { FederationProvider } from "./FederationProvider";
import { NO_BOUND_ROWS } from "./federation-ui-test-fixture";
import { RemoteEnvironmentItem } from "./RemoteMachineTree";
import { RepositoryEnvironmentList } from "./RepositoryEnvironmentList";
import { appCommandStore } from "@/test/app-command-store";

const initialUI = appCommandStore(uiStore).getState();
const initialRemote = useRemoteWorkspaceStore.getState();
const initialMachines = useMachineViewStore.getState();

beforeEach(() => {
  sessionStorage.clear();
  useMachineViewStore.setState(initialMachines, true);
  useRemoteWorkspaceStore.setState(initialRemote, true);
});

/** Holds the clock still, so a row's elapsed seconds do not depend on how fast it renders. */
let frozenClock: { mockRestore(): void } | null = null;
function freezeClock(): number {
  const now = Date.parse("2026-11-06T12:00:00.000Z");
  frozenClock = spyOn(Date, "now").mockReturnValue(now);
  return now;
}

afterEach(() => {
  frozenClock?.mockRestore();
  frozenClock = null;
  cleanup();
  uninstallDesktopFake();
  appCommandStore(uiStore).setState(initialUI, true);
  useRemoteWorkspaceStore.setState(initialRemote, true);
  useMachineViewStore.setState(initialMachines, true);
});

const backendId = "bk_a" as BackendId;

function environment(
  id: string,
  overrides: Partial<FederatedEnvironment> = {},
): FederatedEnvironment {
  const ref = environmentRef(backendId, id);
  return {
    ref,
    key: environmentKey(ref),
    projectId: "project-1",
    name: id,
    order: 0,
    status: "running",
    activity: "idle",
    hasUnreadWork: false,
    deleting: false,
    deleteFailure: null,
    deletingSince: null,
    isProjectHome: false,
    ...overrides,
  };
}

function machineView(environments: FederatedEnvironment[]): MachineView {
  const ref = projectRef(backendId, "project-1");
  return {
    connectionId: "a",
    backendId,
    name: "Machine A",
    colorToken: "teal",
    bound: false,
    freshness: "current",
    transport: "connected",
    projects: [{ ref, key: projectKey(ref), name: "app", order: 0 }],
    environmentsByProject: new Map([["project-1", environments]]),
    truncated: false,
    loadedAt: 1,
  };
}

function renderWithFederation(node: ReactNode) {
  installDesktopFake({
    list: connectionList([remoteConnection("a", "Machine A", "teal")]),
    datasets: { a: sharedIdDataset("working") },
  });
  return renderInAppCommandScope(<FederationProvider>{node}</FederationProvider>);
}

test("a row whose delete failed says why and offers a retry instead of spinning", () => {
  const row = environment("feature", {
    deleting: true,
    deleteFailure: "Terminal process trees are running",
  });
  const { container } = renderInAppCommandScope(
    <RemoteEnvironmentItem machine={machineView([row])} environment={row} />,
  );
  expect(screen.getByText("Delete failed: Terminal process trees are running")).toBeTruthy();
  expect(container.querySelector(".animate-spin") === null).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(screen.getByRole("alertdialog")).toBeTruthy();
});

test("a delete past two minutes says how long it has been running", () => {
  const now = freezeClock();
  const started = new Date(now - 345_000).toISOString();
  const slow = environment("slow", { deleting: true, deletingSince: started });
  const { container } = renderInAppCommandScope(
    <RemoteEnvironmentItem machine={machineView([slow])} environment={slow} />,
  );
  expect(screen.getByText("Still deleting after 5m 45s")).toBeTruthy();
  expect(container.querySelector(".animate-spin")).toBeTruthy();
  cleanup();

  const fresh = environment("fresh", {
    deleting: true,
    deletingSince: new Date(now).toISOString(),
  });
  renderInAppCommandScope(
    <RemoteEnvironmentItem machine={machineView([fresh])} environment={fresh} />,
  );
  expect(screen.queryByText(/Still deleting/) === null).toBe(true);
});

test("a delete past an hour says how long in hours and minutes", () => {
  const now = freezeClock();
  const slow = environment("slow", {
    deleting: true,
    deletingSince: new Date(now - 70 * 60_000).toISOString(),
  });
  renderInAppCommandScope(
    <RemoteEnvironmentItem machine={machineView([slow])} environment={slow} />,
  );
  expect(screen.getByText("Still deleting after 1h 10m")).toBeTruthy();
});

test("a slow delete says which step it is on, when its machine reports one this client knows", () => {
  const now = freezeClock();
  const started = new Date(now - 345_000).toISOString();
  const slow = environment("slow", {
    deleting: true,
    deletingSince: started,
    deletingStep: "worktree",
  });
  renderInAppCommandScope(
    <RemoteEnvironmentItem machine={machineView([slow])} environment={slow} />,
  );
  expect(screen.getByText("Still deleting after 5m 45s: removing the worktree")).toBeTruthy();
  cleanup();

  // A step a newer machine added is left out rather than shown raw.
  const newer = environment("newer", {
    deleting: true,
    deletingSince: started,
    deletingStep: "defragmenting" as never,
  });
  renderInAppCommandScope(
    <RemoteEnvironmentItem machine={machineView([newer])} environment={newer} />,
  );
  expect(screen.getByText("Still deleting after 5m 45s")).toBeTruthy();
  cleanup();

  // A failed delete shows its failure, not a step.
  const failed = environment("failed", {
    deleting: true,
    deletingSince: started,
    deletingStep: "worktree",
    deleteFailure: "Deletion failed. Retry on the owning machine.",
  });
  renderInAppCommandScope(
    <RemoteEnvironmentItem machine={machineView([failed])} environment={failed} />,
  );
  expect(screen.queryByText(/Still deleting/) === null).toBe(true);
});

test("another machine's row shows no agent mail count or failed-delivery dot", () => {
  const row = environment("feature", { agentMailUnread: 120, agentMailFailed: true });
  renderInAppCommandScope(<RemoteEnvironmentItem machine={machineView([row])} environment={row} />);
  // Mail is read inline in the transcript.
  expect(screen.queryByLabelText("120 unread agent messages") === null).toBe(true);
  expect(screen.queryByLabelText("Agent message delivery failed") === null).toBe(true);
});

test("a remote waiting row sends the named interaction to the owning workspace", async () => {
  const row = environment("feature", { activity: "working", hasWaitingNativeTab: true });
  installDesktopFake({
    list: connectionList([remoteConnection("a", "Machine A", "teal")]),
    datasets: { a: sharedIdDataset("working") },
    respondPortal: (command, args) =>
      command === "watch_node_events"
        ? { watchId: args.watchId, renewed: true, expiresAt: 90_000 }
        : undefined,
    respond: ({ command, args }) =>
      command === "get_agent_registry" && args.includePending === true
        ? {
            entries: [
              {
                environmentId: row.ref.environmentId,
                tabId: "blocked-tab",
                tabOrdinal: 1,
                ownerKind: "environment",
                kind: "native",
                state: "waiting",
                pending: {
                  interactionId: "request-1",
                  kind: "question",
                  label: "Question",
                  detail: "Choose region",
                  since: Date.now(),
                  count: 2,
                },
              },
            ],
            environments: [],
          }
        : undefined,
  });
  renderInAppCommandScope(
    <FederationProvider>
      <RemoteEnvironmentItem machine={machineView([row])} environment={row} />
    </FederationProvider>,
  );
  await waitFor(() => expect(portalStore.getState().loaded).toBe(true));
  fireEvent.click(await screen.findByRole("button", { name: /Choose region.*2 waiting/ }));
  expect(useRemoteWorkspaceStore.getState().requests.a?.request).toMatchObject({
    projectId: "project-1",
    environmentId: "feature",
    workTarget: { type: "worker-tab", tabId: "blocked-tab", interactionId: "request-1" },
  });
});

test("a remote finished row asks its owning workspace to open the unread result", async () => {
  const row = environment("feature", { hasUnreadWork: true, unreadReason: "agent_finished" });
  renderWithFederation(<RemoteEnvironmentItem machine={machineView([row])} environment={row} />);
  await waitFor(() => expect(portalStore.getState().loaded).toBe(true));
  fireEvent.click(screen.getByLabelText("New completed activity"));
  expect(useRemoteWorkspaceStore.getState().requests.a?.request).toMatchObject({
    projectId: "project-1",
    environmentId: "feature",
    workTarget: { type: "unread-result", environmentId: "feature" },
  });
});

test("a remote failure opens from its line, its row and its bell, with the failed tab named", async () => {
  const at = "2026-12-22T10:00:00Z";
  const row = environment("feature", {
    hasUnreadWork: true,
    unreadReason: "agent_failed",
    lastActivityAt: at,
    alertTabs: [{ tabId: "broken", reason: "agent_failed", activityAt: at }],
  });
  renderWithFederation(<RemoteEnvironmentItem machine={machineView([row])} environment={row} />);
  await waitFor(() => expect(portalStore.getState().loaded).toBe(true));
  const line = screen.getByTestId("environment-attention-line");
  expect(line.textContent).toBe("Agent failed");
  for (const target of [line, screen.getByLabelText("Agent failed"), screen.getByText("feature")]) {
    useRemoteWorkspaceStore.setState({ requests: {} });
    fireEvent.click(target);
    expect(useRemoteWorkspaceStore.getState().requests.a?.request.workTarget).toEqual({
      type: "failure",
      projectId: "project-1",
      environmentId: "feature",
      failures: [{ tabId: "broken", at }],
      seenAt: at,
    });
  }
});

test("marking another machine's row as read clears there what the row showed, and only that", async () => {
  const seen = "2026-12-22T10:00:00.000Z";
  const later = "2026-12-22T11:00:00.000Z";
  const entry = (tabId: string, activityAt: string) => ({
    sessionKey: `env-feature:${tabId}`,
    reason: "agent_failed",
    activityAt,
  });
  const row = environment("feature", {
    hasUnreadWork: true,
    unreadReason: "agent_failed",
    lastActivityAt: seen,
    alertTabs: [{ tabId: "broken", reason: "agent_failed", activityAt: seen }],
  });
  // The machine has a later failure that this row does not show yet.
  const record = {
    id: "feature",
    projectId: "project-1",
    hasUnreadWork: true,
    unreadReason: "agent_failed",
    lastActivityAt: later,
    unreadSessionEntries: [entry("broken", seen), entry("newer", later)],
  };
  const desktop = installDesktopFake({
    list: connectionList([
      remoteConnection("a", "Machine A", "teal"),
      remoteConnection("b", "Machine B", "teal"),
    ]),
    datasets: { a: sharedIdDataset("working"), b: sharedIdDataset("working") },
    respond: ({ command }) =>
      command === "get_environment"
        ? record
        : command === "set_environment_unread"
          ? { ...record, unreadSessionEntries: [entry("newer", later)] }
          : undefined,
  });
  renderInAppCommandScope(
    <FederationProvider>
      <RemoteEnvironmentItem machine={machineView([row])} environment={row} />
    </FederationProvider>,
  );
  await waitFor(() => expect(portalStore.getState().loaded).toBe(true));
  fireEvent.contextMenu(screen.getByText("feature"));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Mark as read" }));
  const clears = () => desktop.calls.filter(({ command }) => command === "set_environment_unread");
  await waitFor(() => expect(clears()).toHaveLength(1));
  expect(clears()[0]).toMatchObject({
    connectionId: "a",
    args: {
      environmentId: "feature",
      unread: false,
      expectedLastActivityAt: later,
      sessionKeys: ["env-feature:broken"],
    },
  });
});

test("an unreachable machine's failed row is last known, and opens the environment alone", async () => {
  const row = environment("feature", { hasUnreadWork: true, unreadReason: "agent_failed" });
  const machine = { ...machineView([row]), transport: "reconnecting" as const };
  renderWithFederation(<RemoteEnvironmentItem machine={machine} environment={row} />);
  await waitFor(() => expect(portalStore.getState().loaded).toBe(true));
  const line = screen.getByTestId("environment-attention-line");
  expect(line.textContent).toBe("Failed · last known");
  expect(line.className).not.toContain("text-failure");
  fireEvent.click(line);
  expect(useRemoteWorkspaceStore.getState().requests.a?.request.workTarget).toBeUndefined();
  fireEvent.contextMenu(screen.getByText("feature"));
  expect(
    (await screen.findByRole("menuitem", { name: "Mark as read" })).getAttribute("aria-disabled"),
  ).toBe("true");
});

test("another machine's repository heading shows its home's activity and no mail count", async () => {
  const home = environment("home", {
    isProjectHome: true,
    name: "project-home",
    activity: "waiting",
    agentMailUnread: 1,
  });
  const worker = environment("feature", { agentMailUnread: 2, agentMailFailed: true });
  const machine = machineView([home, worker]);
  renderWithFederation(
    <RepositoryEnvironmentList
      machines={[machine]}
      shownIds={new Set([machine.connectionId])}
      ordering="machine"
      bound={NO_BOUND_ROWS}
    />,
  );
  await waitFor(() => expect(portalStore.getState().loaded).toBe(true));
  const header = screen.getByRole("button", { name: "New environment in app" }).parentElement!;
  expect(within(header).queryByLabelText("3 unread agent messages") === null).toBe(true);
  expect(within(header).queryByLabelText("Agent message delivery failed") === null).toBe(true);

  const homeActivity = within(header).getByRole("button", { name: "app home needs attention" });
  const bell = homeActivity.querySelector("svg");
  expect(bell?.classList.contains("fill-amber-400/20")).toBe(true);
  expect(bell?.classList.contains("text-amber-400")).toBe(true);
  fireEvent.click(homeActivity);
  await waitFor(() =>
    expect(useRemoteWorkspaceStore.getState().requests.a?.request).toMatchObject({
      projectId: "project-1",
      environmentId: "home",
      boardTab: "home",
    }),
  );
});

test("a failed tombstoned remote home cannot be selected", async () => {
  const home = toNodeEnvironmentSummary("a" as BackendId, {
    id: "home",
    projectId: "project-1",
    name: "project-home",
    projectHome: true,
    agentActivityState: "waiting",
    deletionRequestedAt: "2026-11-05",
    deletionError: "private failure",
  })!;
  const machine = machineView([home]);
  renderWithFederation(
    <RepositoryEnvironmentList
      machines={[machine]}
      shownIds={new Set([machine.connectionId])}
      ordering="machine"
      bound={NO_BOUND_ROWS}
    />,
  );
  await waitFor(() => expect(portalStore.getState().loaded).toBe(true));
  expect(screen.queryByRole("button", { name: /home (working|needs attention)/i }) === null).toBe(
    true,
  );
});

test("a quiet home shows nothing in its repository heading", async () => {
  const home = environment("home", { isProjectHome: true, name: "project-home" });
  const machine = machineView([home]);
  renderWithFederation(
    <RepositoryEnvironmentList
      machines={[machine]}
      shownIds={new Set([machine.connectionId])}
      ordering="machine"
      bound={NO_BOUND_ROWS}
    />,
  );
  await waitFor(() => expect(portalStore.getState().loaded).toBe(true));
  expect(screen.queryByRole("button", { name: /home (working|needs attention)/i }) === null).toBe(
    true,
  );
});

test("the cross-machine activity list has the controls bar and home rows this window's has", async () => {
  const machine = machineView([
    environment("home", { isProjectHome: true, name: "project-home", buildActive: true }),
    environment("feature", { hasUnreadWork: true }),
    environment("other", { buildActive: true }),
  ]);
  renderWithFederation(<FederatedActivityList machines={[machine]} renderBoundRow={() => null} />);
  await waitFor(() => expect(portalStore.getState().loaded).toBe(true));
  const list = screen.getByTestId("federated-activity-list");
  expect(within(list).getByTestId("activity-controls-bar")).toBeTruthy();
  // Said in words, as text; the ratio is for the eye only.
  const spoken = within(list).getByText("1 of 2 environments active");
  expect(spoken.closest("[aria-hidden]") === null).toBe(true);
  expect(within(list).getByText("1/2").getAttribute("aria-hidden")).toBe("true");
  expect(within(list).getByLabelText("1 waiting environment")).toBeTruthy();
  // A working build pipeline on the home reads as working, as on its own machine.
  expect(within(list).getByRole("button", { name: "app home working" })).toBeTruthy();
  expect(within(list).getAllByTestId("federated-environment-row")).toHaveLength(2);
});

for (const scope of ["remote", "bound", "mixed"] as const) {
  test(`waiting count includes only ${scope} machines`, async () => {
    const remote = machineView([environment("waiting", { hasUnreadWork: true })]);
    const bound = { ...machineView([]), connectionId: "self", bound: true };
    renderWithFederation(
      <FederatedActivityList
        machines={scope === "remote" ? [remote] : scope === "bound" ? [bound] : [bound, remote]}
        boundWaitingCount={3}
        renderBoundRow={() => null}
      />,
    );
    await waitFor(() => expect(portalStore.getState().loaded).toBe(true));
    const count = scope === "remote" ? 1 : scope === "bound" ? 3 : 4;
    expect(
      screen.getByLabelText(`${count} waiting environment${count === 1 ? "" : "s"}`),
    ).toBeTruthy();
  });
}

test("the row's computed description retains work, PR and activity subtitle", () => {
  const row = environment("feature", {
    hasUnreadWork: true,
    agentMailUnread: 2,
    agentMailFailed: true,
    prState: "open",
  });
  renderInAppCommandScope(
    <RemoteEnvironmentItem
      machine={machineView([row])}
      environment={row}
      subtitle="app activity"
    />,
  );
  const button = screen.getByRole("button", { name: "feature, on Machine A, Idle" });
  const description = button
    .getAttribute("aria-describedby")!
    .split(" ")
    .map((id) => document.getElementById(id)!.textContent)
    .join(" ");
  for (const state of ["New completed activity", "Pull request open", "app activity"]) {
    expect(description).toContain(state);
  }
  expect(description).not.toContain("agent message");
});

test("deleting without hovering reads remote details and warns about the open PR", async () => {
  const calls: string[] = [];
  installDesktopFake({
    list: connectionList([remoteConnection("a", "Machine A", "teal")]),
    datasets: { a: sharedIdDataset("working") },
    respond: (call) => {
      calls.push(call.command);
      if (call.command === "get_environment")
        return {
          id: "feature",
          name: "feature",
          prUrl: "https://github.com/o/r/pull/1",
        };
    },
  });
  const row = environment("feature");
  renderInAppCommandScope(
    <FederationProvider>
      <RemoteEnvironmentItem machine={machineView([row])} environment={row} />
    </FederationProvider>,
  );
  await waitFor(() => expect(portalStore.getState().loaded).toBe(true));
  expect(calls).not.toContain("get_environment");
  fireEvent.contextMenu(screen.getByRole("button", { name: "feature, on Machine A, Idle" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: /Delete/ }));
  await screen.findByRole("alertdialog");
  await waitFor(() => expect(calls).toContain("get_environment"));
  await screen.findByText("This environment has an associated PR that will remain open.");
});

test("another machine's row copies the environment's ID, not its machine-qualified key", async () => {
  mockWriteText.mockReset();
  mockWriteText.mockResolvedValue(undefined);
  const row = environment("feature");
  renderInAppCommandScope(<RemoteEnvironmentItem machine={machineView([row])} environment={row} />);
  fireEvent.contextMenu(screen.getByRole("button", { name: "feature, on Machine A, Idle" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Copy environment ID" }));
  expect(mockWriteText).toHaveBeenCalledWith("feature");
});

test("a machine-qualified row describes change counts along with unread work and PR state", () => {
  function Row() {
    const tooltip = useHoverTooltip();
    const row = environment("feature", {
      hasUnreadWork: true,
      agentMailUnread: 2,
      prState: "open",
    });
    return (
      <EnvironmentRow
        facts={nodeEnvironmentRowFacts(
          machineView([row]),
          row,
          { busy: false, writable: true },
          true,
        )}
        selected={false}
        subtitle="app activity"
        onActivate={() => {}}
        actions={{
          markRead: () => {},
          openSettings: () => {},
          fork: () => {},
          start: () => {},
          stop: () => {},
          restart: () => {},
          confirmDelete: () => {},
        }}
        tooltip={tooltip}
        tooltipDetails={{}}
        agentSummary={null}
        attentionSource={null}
        onOpenAttention={() => {}}
        changes={{
          kind: "legacy",
          stats: { additions: 7, deletions: 3, filesChanged: 2, truncated: false },
          freshness: null,
        }}
      />
    );
  }
  renderInAppCommandScope(<Row />);
  expect(
    screen.getByRole("button", {
      name: "feature, on Machine A, Idle",
      description: /New completed activity.*Pull request open.*app activity.*\+7.*-3/,
    }),
  ).toBeTruthy();
});

for (const state of ["current", "stale", "blocked"] as const) {
  test(`remote row reacts to the checks setting with an unchanged ${state} PR summary`, () => {
    const initialConfig = appCommandStore(configStore).getState().config;
    const row = environment("feature", {
      environmentType: "local",
      prState: "open",
      prHasMergeConflicts: false,
      prMergeability: state === "blocked" ? "blocked" : "unstable",
      prMonitorConfirmed: true,
      prCheckSummary: { passed: 13, total: 14, pending: 0 },
    });
    const machine = machineView([row]);
    if (state === "stale") machine.freshness = "stale";
    try {
      appCommandStore(configStore).getState().updateGlobalConfig({ autoMergeRequireChecks: true });
      renderInAppCommandScope(<RemoteEnvironmentItem machine={machine} environment={row} />);
      const button = screen.getByRole("button", { name: "feature, on Machine A, Idle" });
      // No rerender or summary replacement: only the live config changes.
      for (const requireChecks of [true, false, true]) {
        act(() =>
          appCommandStore(configStore)
            .getState()
            .updateGlobalConfig({ autoMergeRequireChecks: requireChecks }),
        );
        expect(button.querySelector("[data-merge-ready]") !== null).toBe(
          state === "current" && !requireChecks,
        );
      }
    } finally {
      cleanup();
      appCommandStore(configStore).setState({ config: initialConfig });
    }
  });
}

test("a remote row disarms when focus leaves the shell for a child frame", () => {
  const row = environment("frame-target");
  renderInAppCommandScope(<RemoteEnvironmentItem machine={machineView([row])} environment={row} />);
  fireEvent.click(screen.getByRole("button", { name: /frame-target/ }));
  const frameDocument = document.implementation.createHTMLDocument("Child document");
  try {
    // A separate document has its own event path; shell blur revokes the arm.
    fireEvent.blur(window);
    const field = frameDocument.createElement("textarea");
    frameDocument.body.append(field);
    field.focus();
    expect(
      field.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Backspace",
          metaKey: true,
          bubbles: true,
          cancelable: true,
        }),
      ),
    ).toBe(true);
    expect(screen.queryByRole("alertdialog") === null).toBe(true);
    // Returning to the shell must not revive the stale row intent.
    expect(fireEvent.keyDown(window, { key: "Backspace", metaKey: true })).toBe(true);
    expect(screen.queryByRole("alertdialog") === null).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: /frame-target/ }));
    fireEvent.keyDown(window, { key: "Backspace", metaKey: true });
    expect(screen.getByRole("alertdialog", { name: "Delete environment" })).toBeTruthy();
  } finally {
    frameDocument.body.replaceChildren();
  }
});
