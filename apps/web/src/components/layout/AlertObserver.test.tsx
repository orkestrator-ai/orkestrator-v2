import { afterEach, beforeEach, expect, mock, setSystemTime, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { FederationProvider } from "@/components/federation/FederationProvider";
import { AlertsButton } from "@/components/files-panel/LazyFilesPanel";
import { AlertsView } from "@/components/files-panel/AlertsView";
import { FilesPanelHeader } from "@/components/files-panel/FilesPanelHeader";
import { listen } from "@/lib/native/events";
import { interactionFocusStore } from "@/lib/native-interaction-navigation";
import { portalStore } from "@/lib/portal/portal-store";
import { onGlobalSettingsRequest } from "@/lib/settings-navigation";
import { useAlertsFilterStore } from "@/stores/alertsFilterStore";
import { useAlertsStore } from "@/stores/alertsStore";
import { configStore } from "@/stores/configStore";
import { environmentStore } from "@/stores/environmentStore";
import { useFilesPanelChromeStore } from "@/stores/filesPanelChromeStore";
import { filesPanelStore } from "@/stores/filesPanelStore";
import { paneLayoutStore } from "@/stores/paneLayoutStore";
import { projectStore } from "@/stores/projectStore";
import { useRemoteWorkspaceStore } from "@/stores/remoteWorkspaceStore";
import { uiStore } from "@/stores/uiStore";
import { appCommandStore } from "@/test/app-command-store";
import { clientEnvironmentFixture } from "@/test/environments-results";
import {
  connectionList,
  installDesktopFake,
  remoteConnection,
  sharedIdDataset,
  uninstallDesktopFake,
} from "@/test/federation-desktop-fake";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import type { Environment, Project } from "@/types";
import { ACCOUNT_FOCUS_REFRESH_MS, AlertObserver } from "./AlertObserver";

/** A focus far enough after the last one to re-read accounts (they are throttled). */
let clock = Date.now();
/** Lets resolved reads and the effects they schedule run, without waiting on the clock. */
const flush = () =>
  act(async () => {
    for (let turn = 0; turn < 20; turn++) await Promise.resolve();
  });
async function refocus(during?: () => Promise<void>) {
  clock = Math.max(clock, Date.now()) + ACCOUNT_FOCUS_REFRESH_MS + 1;
  setSystemTime(new Date(clock));
  await act(async () => {
    fireEvent.focus(window);
    await during?.();
  });
}

const envs = appCommandStore(environmentStore);
const projectId = "project-1",
  environmentId = "env-1";
const alerts = useAlertsStore.getState;
const failed = {
  hasUnreadWork: true,
  unreadReason: "agent_failed" as const,
  unreadSessionEntries: [
    {
      sessionKey: "env-env-1:worker",
      reason: "agent_failed" as const,
      activityAt: "2026-11-14T03:00:00Z",
    },
  ],
};
function update(changes: Partial<Environment>) {
  act(() => envs.getState().updateEnvironment(environmentId, changes));
}
beforeEach(() => {
  appCommandStore(projectStore)
    .getState()
    .setProjects([{ id: projectId, name: "Local" } as Project]);
  envs
    .getState()
    .setEnvironments([clientEnvironmentFixture({ status: "running" }) as Environment], [projectId]);
  appCommandStore(configStore).setState({ hasLoaded: false });
  appCommandStore(filesPanelStore).getState().setActiveTab("changes");
  useFilesPanelChromeStore.getState().closePanel();
});
afterEach(() => {
  setSystemTime();
  clock = Date.now();
  cleanup();
  uninstallDesktopFake();
  useRemoteWorkspaceStore.getState().showLocal();
  useAlertsStore.setState(useAlertsStore.getInitialState(), true);
  useAlertsStore.persist.clearStorage();
  useAlertsFilterStore.setState(useAlertsFilterStore.getInitialState(), true);
  useAlertsFilterStore.persist.clearStorage();
});

test("the title count opens Alerts without reading, and an inactive environment resolves while the panel is closed", () => {
  renderInAppCommandScope(
    <>
      <AlertObserver />
      <AlertsButton />
      <FilesPanelHeader onRefresh={() => {}} />
    </>,
  );
  expect(screen.getByRole("button", { name: "Alerts" }).textContent).toBe("");
  update({ status: "error" });
  const trigger = screen.getByRole("button", { name: "Alerts, 1 needs you" });
  fireEvent.click(within(trigger).getByText("1"));
  expect(useFilesPanelChromeStore.getState().isOpen).toBe(true);
  expect(appCommandStore(filesPanelStore).getState().activeTab).toBe("alerts");
  for (const name of ["Changes", "All files", "Pull requests", "Alerts"]) {
    const tab = screen.getByRole("tab", { name });
    expect(tab.querySelector("svg") !== null).toBe(true);
    expect(tab.getAttribute("aria-selected")).toBe(String(name === "Alerts"));
  }
  expect(alerts().counts["needs-you"]).toBe(1);
  fireEvent.click(screen.getByRole("button", { name: "Close panel" }));
  update({ status: "running" });
  expect(alerts().rows[0]).toMatchObject({ read: true, active: false });
  expect(alerts().counts["needs-you"]).toBe(0);
  update({ status: "error" });
  expect(alerts().counts["needs-you"]).toBe(1);
});

test("a waiting tab stays unread with the bell cleared, and clicking requests interaction focus after hydration", async () => {
  installDesktopFake({
    list: connectionList([]),
    datasets: {},
    respondPortal: (command) =>
      command === "get_agent_registry"
        ? {
            generatedAt: "2026-12-18T10:00:00Z",
            environments: [],
            entries: [
              {
                environmentId,
                projectId,
                tabId: "worker",
                tabOrdinal: 1,
                agent: "codex",
                displayName: "Agent",
                kind: "native",
                ownerKind: "environment",
                state: "waiting",
                pending: {
                  interactionId: "q",
                  kind: "question",
                  label: "Question",
                  count: 1,
                  since: 1000,
                },
              },
            ],
          }
        : undefined,
  });
  renderInAppCommandScope(
    <>
      <AlertObserver />
      <AlertsView />
    </>,
  );
  update({ ...failed, agentActivityState: "working", hasWaitingNativeTab: true });
  await screen.findByText("Question awaiting an answer");
  expect(alerts().counts["needs-you"]).toBe(2);
  update({ hasUnreadWork: false });
  expect(alerts().counts["needs-you"]).toBe(1);
  const unread = screen.getByRole("region", { name: "Needs you" });
  fireEvent.click(within(unread).getByRole("button"));
  expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBe(environmentId);
  expect(appCommandStore(interactionFocusStore).getState().target).toMatchObject({
    environmentId,
    tabId: "worker",
    interactionId: "q",
  });
  const panes = appCommandStore(paneLayoutStore);
  act(() =>
    panes.getState().finishHydration(environmentId, {
      root: {
        kind: "leaf",
        id: "pane",
        activeTabId: "other",
        tabs: [
          { type: "agent-native", id: "other" },
          { type: "agent-native", id: "worker" },
        ],
      },
      activePaneId: "pane",
      containerId: null,
    }),
  );
  expect(panes.getState().findPaneWithTab("worker", environmentId)?.activeTabId).toBe("worker");
  // Opened, but not answered: it still needs the user.
  expect(alerts().rows.find((row) => row.active)).toMatchObject({ read: true });
  expect(alerts().counts["needs-you"]).toBe(1);
  expect(alerts().rows).toHaveLength(2);
  update({ hasWaitingNativeTab: false });
  expect(alerts().rows.every((row) => !row.active)).toBe(true);
});

test("a remote error opens its own tab despite identical local ids, and right-click removes the local one", async () => {
  const dataset = sharedIdDataset("idle");
  Object.assign(dataset.environments[projectId]![0]!, failed);
  installDesktopFake({
    list: connectionList([remoteConnection("leaf", "Build machine", "teal")]),
    datasets: { leaf: dataset },
  });
  renderInAppCommandScope(
    <FederationProvider>
      <AlertObserver />
      <AlertsView />
    </FederationProvider>,
  );
  update(failed);
  const remote = await screen.findByText(/Build machine · app · feature/);
  expect(alerts().counts["needs-you"]).toBe(2);
  fireEvent.contextMenu(screen.getByText("Local · environment"));
  expect(screen.getAllByText("Agent failed")).toHaveLength(1);
  fireEvent.click(remote);
  expect(useRemoteWorkspaceStore.getState().requests.bk_leaf?.request.workTarget).toMatchObject({
    environmentId,
    type: "failure",
    failures: [{ tabId: "worker" }],
  });
  expect(alerts().counts["needs-you"]).toBe(0);
});

test("signed-out named accounts link to their provider's settings and resolve on a successful read", async () => {
  let signedIn = false;
  installDesktopFake({
    list: connectionList([]),
    datasets: {},
    respondPortal: (command) =>
      command === "list_agent_accounts"
        ? {
            accounts: [
              {
                id: "work",
                platform: "claude",
                label: "Work",
                isActive: true,
                isDefault: false,
                identity: {},
                signedIn,
              },
            ],
            active: { claude: "work", codex: "default" },
          }
        : undefined,
  });
  appCommandStore(configStore).setState({ hasLoaded: true });
  const calls: unknown[] = [];
  const stop = onGlobalSettingsRequest((section, machine) => calls.push([section, machine]));
  try {
    renderInAppCommandScope(
      <>
        <AlertObserver />
        <AlertsView />
      </>,
    );
    fireEvent.click(await screen.findByText(/Claude Code · Work/));
    expect(calls).toEqual([["claude", null]]);
    expect(alerts().counts["needs-you"]).toBe(0);
    signedIn = true;
    await refocus();
    await waitFor(() => expect(alerts().rows[0]?.active).toBe(false));
    signedIn = false;
    const listener = (listen as ReturnType<typeof mock>).mock.calls.findLast(
      ([event]) => event === "agent-accounts-changed",
    );
    await act(async () => {
      listener![1]({ payload: { platform: "claude" } });
    });
    await waitFor(() => expect(alerts().counts["needs-you"]).toBe(1));
    signedIn = true;
    await refocus();
    await waitFor(() => expect(alerts().counts["needs-you"]).toBe(0));
    expect(alerts().rows).toHaveLength(2);
  } finally {
    stop();
  }
});

test("a restart settles a tab failure even when its unread marker survives until the next turn", () => {
  renderInAppCommandScope(<AlertObserver />);
  update(failed);
  expect(alerts().counts["needs-you"]).toBe(1);
  update({ status: "stopped" });
  expect(alerts().counts["needs-you"]).toBe(0);
  update({ status: "running" });
  expect(alerts().rows).toHaveLength(1);
  expect(alerts().counts["needs-you"]).toBe(0);
  update({
    unreadSessionEntries: [
      { ...failed.unreadSessionEntries[0]!, activityAt: "2026-11-15T09:00:00Z" },
    ],
  });
  expect(alerts().rows).toHaveLength(2);
  expect(alerts().counts["needs-you"]).toBe(1);
});

test("a leaf's enabled providers and account settings belong to that leaf, including after a failed read", async () => {
  let status = "expired";
  let failedReads = 0;
  installDesktopFake({
    list: connectionList([remoteConnection("leaf", "Build machine", "teal")]),
    datasets: { leaf: sharedIdDataset("idle") },
    respondPortal: (command) =>
      command === "get_config"
        ? { global: { enabledAgentPlatforms: [] }, repositories: {} }
        : undefined,
    respond: ({ command, args }) => {
      if (command === "get_config")
        return { global: { enabledAgentPlatforms: ["pi"] }, repositories: {} };
      if (command === "get_agent_sign_in_status" && args.platform === "pi") {
        if (status === "offline") {
          failedReads++;
          return new Error("offline");
        }
        return { state: status };
      }
      if (command === "list_agent_accounts") return { accounts: [] };
    },
  });
  const config = appCommandStore(configStore);
  const original = config.getState().config;
  config.setState({
    hasLoaded: true,
    config: { ...original, global: { ...original.global, enabledAgentPlatforms: [] } },
  });
  const calls: unknown[] = [];
  const stop = onGlobalSettingsRequest((section, machine) => calls.push([section, machine]));
  try {
    renderInAppCommandScope(
      <FederationProvider>
        <AlertObserver />
        <AlertsView />
      </FederationProvider>,
    );
    const row = await screen.findByText(/Build machine · Pi · Host account/);
    expect(alerts().counts["needs-you"]).toBe(1);
    status = "offline";
    await refocus(() => waitFor(() => expect(failedReads).toBe(1)));
    expect(alerts().counts["needs-you"]).toBe(1);
    fireEvent.click(row);
    expect(calls).toEqual([["pi", "bk_leaf"]]);
    status = "signed-in";
    await refocus();
    await waitFor(() => expect(alerts().rows[0]?.active).toBe(false));
  } finally {
    stop();
    act(() => config.setState({ config: original }));
  }
});

const registry = (entries: Array<{ tabId: string; interactionId?: string }>) => ({
  generatedAt: "2026-12-18T10:00:00Z",
  environments: [],
  entries: entries.map(({ tabId, interactionId }, index) => ({
    environmentId,
    projectId,
    tabId,
    tabOrdinal: index + 1,
    agent: "codex",
    displayName: "Agent",
    kind: "native",
    ownerKind: "environment",
    state: "waiting",
    ...(interactionId
      ? {
          pending: {
            interactionId,
            kind: "question",
            label: "Question",
            count: 1,
            since: 1000,
          },
        }
      : {}),
  })),
});
const unreadRows = () => alerts().rows.filter((row) => !row.read && !row.removed);
const tabOf = (row: { target: { kind: string } }) => (row.target as { tabId?: string }).tabId;

test("a tmux prompt is an alert while a sibling works, and each prompt is its own alert", async () => {
  installDesktopFake({
    list: connectionList([]),
    datasets: {},
    respondPortal: (command) => (command === "get_agent_registry" ? registry([]) : undefined),
  });
  renderInAppCommandScope(
    <>
      <AlertObserver />
      <AlertsView />
    </>,
  );
  const a = { tabId: "tmux-a", since: "2026-12-18T10:00:00Z" };
  const b = { tabId: "tmux-b", since: "2026-12-18T10:01:00Z" };
  // A sibling keeps the aggregate working; the waiting tab is still listed.
  update({ agentActivityState: "working", waitingTmuxTabs: [a] });
  await screen.findByText("Waiting for your input");
  await waitFor(() => expect(unreadRows().map(tabOf)).toEqual(["tmux-a"]));
  const first = alerts().rows[0]!.id;
  act(() => alerts().markRead(first));
  // A second prompt beside the first: the aggregate does not change.
  update({ waitingTmuxTabs: [a, b] });
  expect(alerts().rows.filter((row) => row.active)).toHaveLength(2);
  expect(unreadRows().map(tabOf)).toEqual(["tmux-b"]);
  // The sibling stops working; the first prompt stays opened and unanswered.
  update({ agentActivityState: "waiting" });
  expect(alerts().rows.find((row) => row.id === first)).toMatchObject({
    read: true,
    active: true,
  });
  // The first prompt is answered.
  update({ waitingTmuxTabs: [b] });
  expect(alerts().rows.find((row) => row.id === first)?.active).toBe(false);
  expect(unreadRows().map(tabOf)).toEqual(["tmux-b"]);
  // A new prompt on the same tab is a new request.
  update({ waitingTmuxTabs: [{ ...b, since: "2026-12-18T10:05:00Z" }] });
  expect(alerts().rows.filter((row) => row.active)).toHaveLength(1);
  expect(alerts().counts["needs-you"]).toBe(1);
  fireEvent.click(within(screen.getByRole("region", { name: "Needs you" })).getByRole("button"));
  expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBe(environmentId);
  expect(unreadRows()).toHaveLength(0);
  expect(alerts().counts["needs-you"]).toBe(1);
  update({ waitingTmuxTabs: [], agentActivityState: "idle" });
  expect(alerts().counts["needs-you"]).toBe(0);
  expect(alerts().rows.every((row) => !row.active)).toBe(true);
});

test("a wait clicked before its tab is known opens the tab the registry names, as one alert", async () => {
  let answer: (value: unknown) => void = () => undefined;
  installDesktopFake({
    list: connectionList([]),
    datasets: {},
    respondPortal: (command) =>
      command === "get_agent_registry"
        ? new Promise((resolve) => {
            answer = resolve;
          })
        : undefined,
  });
  renderInAppCommandScope(
    <>
      <AlertObserver />
      <AlertsView />
    </>,
  );
  // The bell names another tab than the one that waits.
  update({
    agentActivityState: "working",
    hasWaitingNativeTab: true,
    hasUnreadWork: true,
    unreadReason: "agent_waiting",
    unreadSessionEntries: [
      { sessionKey: "env-env-1:bell", reason: "agent_waiting", activityAt: "2026-12-18T10:00:00Z" },
    ],
  });
  act(() => appCommandStore(interactionFocusStore).setState({ target: null }));
  fireEvent.click(await screen.findByText("Waiting for your input"));
  expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBe(environmentId);
  // The guessed tab is not opened.
  expect(appCommandStore(interactionFocusStore).getState().target).toBeNull();
  await act(async () => answer(registry([{ tabId: "worker", interactionId: "q" }])));
  await waitFor(() =>
    expect(appCommandStore(interactionFocusStore).getState().target).toMatchObject({
      environmentId,
      tabId: "worker",
      interactionId: "q",
    }),
  );
  expect(alerts().rows).toHaveLength(1);
  expect(alerts().rows[0]).toMatchObject({ read: true, active: true });
});

test("failures no tab owns are told apart by the owner's time, and the environment error is separate", () => {
  renderInAppCommandScope(<AlertObserver />);
  update({
    hasUnreadWork: true,
    unreadReason: "agent_failed",
    unreadEnvironmentReason: "agent_failed",
    unreadEnvironmentFailureAt: "2026-12-18T10:00:00Z",
  });
  expect(alerts().counts["needs-you"]).toBe(1);
  act(() => alerts().remove(alerts().rows[0]!.id));
  update({ agentActivityState: "working" });
  expect(alerts().counts["needs-you"]).toBe(0);
  update({ unreadEnvironmentFailureAt: "2026-12-18T11:00:00Z" });
  expect(alerts().counts["needs-you"]).toBe(1);
  update({ lifecycleError: "private" });
  expect(alerts().counts["needs-you"]).toBe(2);
  expect(
    alerts()
      .rows.filter((row) => row.active && !row.removed)
      .map((row) => row.title)
      .sort(),
  ).toEqual(["Environment error", "Failed"]);
});

test("a machine removed from the roster retires its alerts, but an unread roster keeps them", async () => {
  const gone = {
    nodeId: "bk_gone" as never,
    machine: "Old machine",
    title: "Sign in again",
    subtitle: "Claude Code · Host",
    target: { kind: "account" as const, platform: "claude" as const, accountId: "default" },
  };
  useAlertsStore.getState().reconcile(() => false, [gone]);
  let summaryReads = 0;
  installDesktopFake({
    list: connectionList([]),
    datasets: {},
    respondPortal: (command) => {
      if (command !== "get_node_summaries") return undefined;
      summaryReads++;
      return Promise.reject(new Error("offline"));
    },
  });
  const view = renderInAppCommandScope(
    <FederationProvider>
      <AlertObserver />
    </FederationProvider>,
  );
  await waitFor(() => expect(summaryReads).toBeGreaterThan(0));
  await flush();
  expect(alerts().rows[0]).toMatchObject({ active: true, read: false });
  view.unmount();
  uninstallDesktopFake();
  installDesktopFake({ list: connectionList([]), datasets: {} });
  renderInAppCommandScope(
    <FederationProvider>
      <AlertObserver />
    </FederationProvider>,
  );
  await waitFor(() => expect(alerts().rows[0]).toMatchObject({ active: false }));
  expect(alerts().counts["needs-you"]).toBe(0);
  const saved = localStorage.getItem(useAlertsStore.persist.getOptions().name!)!;
  expect(saved).toContain('"active":false');
});

test("switching away from a signed-out host keeps its alert and its dismissal", async () => {
  let hostActive = true;
  let accountReads = 0;
  installDesktopFake({
    list: connectionList([]),
    datasets: {},
    respondPortal: (command) => {
      if (command === "list_agent_accounts") accountReads++;
      return command === "list_agent_accounts"
        ? {
            accounts: [
              {
                id: "default",
                platform: "codex",
                label: "Host login",
                isActive: hostActive,
                isDefault: true,
                identity: {},
                signedIn: false,
              },
              {
                id: "work",
                platform: "codex",
                label: "Work",
                isActive: !hostActive,
                isDefault: false,
                identity: {},
                signedIn: true,
              },
            ],
            active: { claude: "default", codex: hostActive ? "default" : "work" },
          }
        : command === "get_agent_sign_in_status"
          ? { state: "signed-out" }
          : undefined;
    },
  });
  const config = appCommandStore(configStore);
  const original = config.getState().config;
  config.setState({
    hasLoaded: true,
    config: { ...original, global: { ...original.global, enabledAgentPlatforms: ["codex"] } },
  });
  try {
    renderInAppCommandScope(<AlertObserver />);
    await waitFor(() => expect(alerts().counts["needs-you"]).toBe(1));
    await flush();
    const host = alerts().rows[0]!;
    const changed = async () => {
      const before = accountReads;
      const listener = (listen as ReturnType<typeof mock>).mock.calls.findLast(
        ([event]) => event === "agent-accounts-changed",
      );
      await act(async () => {
        listener![1]({ payload: { platform: "codex" } });
      });
      await waitFor(() => expect(accountReads).toBeGreaterThan(before));
      await flush();
    };
    hostActive = false;
    await changed();
    expect(alerts().rows.find((row) => row.id === host.id)).toMatchObject({ active: true });
    act(() => alerts().remove(host.id));
    hostActive = true;
    await changed();
    expect(alerts().rows.find((row) => row.id === host.id)).toMatchObject({
      active: true,
      removed: true,
    });
    expect(alerts().counts["needs-you"]).toBe(0);
  } finally {
    act(() => config.setState({ config: original }));
  }
});

test("focus re-reads accounts at most once a minute", async () => {
  let reads = 0;
  installDesktopFake({
    list: connectionList([]),
    datasets: {},
    respondPortal: (command) => {
      if (command !== "list_agent_accounts") return undefined;
      reads++;
      return { accounts: [], active: { claude: "default", codex: "default" } };
    },
  });
  appCommandStore(configStore).setState({ hasLoaded: true });
  renderInAppCommandScope(<AlertObserver />);
  await waitFor(() => expect(reads).toBeGreaterThan(0));
  await flush();
  const initial = reads;
  await act(async () => {
    for (let index = 0; index < 5; index++) fireEvent.focus(window);
  });
  await flush();
  expect(reads).toBe(initial);
  await refocus();
  await waitFor(() => expect(reads).toBe(initial + 1));
  await flush();
  expect(reads).toBe(initial + 1);
});

test("a failed first environment read is shown with a retry instead of loading forever", async () => {
  installDesktopFake({ list: connectionList([]), datasets: {} });
  act(() => {
    envs.getState().setEnvironments([], []);
    envs.getState().markInitialProjectReadFailed(projectId);
  });
  renderInAppCommandScope(
    <FederationProvider>
      <AlertObserver />
      <AlertsView />
    </FederationProvider>,
  );
  // Accounts are still being read here, so look at a kind that is not.
  fireEvent.click(screen.getByRole("button", { name: /^Questions/ }));
  const notice = await screen.findByRole("alert");
  expect(notice.textContent).toContain("Could not read environments for Local");
  await screen.findByText("Some alerts could not be checked");
  expect(screen.queryByText("No open questions") === null).toBe(true);
  expect(screen.queryByRole("status", { name: "Loading alerts" }) === null).toBe(true);
  expect(within(notice).getByRole("button", { name: "Retry" })).toBeDefined();
  act(() => {
    envs
      .getState()
      .setEnvironments(
        [clientEnvironmentFixture({ status: "running" }) as Environment],
        [projectId],
      );
  });
  expect(screen.queryByRole("alert") === null).toBe(true);
  expect(screen.getByText("No open questions")).toBeDefined();
});

test("finished work is listed under Finished only, opens its tab and goes once viewed", async () => {
  installDesktopFake({ list: connectionList([]), datasets: {} });
  renderInAppCommandScope(
    <>
      <AlertObserver />
      <AlertsButton />
      <AlertsView />
    </>,
  );
  update({
    hasUnreadWork: true,
    unreadReason: "agent_finished",
    unreadSessionEntries: [
      {
        sessionKey: "env-env-1:worker",
        reason: "agent_finished",
        activityAt: "2026-12-18T10:00:00Z",
      },
    ],
  });
  expect(alerts().counts).toMatchObject({ "needs-you": 0, finished: 1 });
  expect(screen.getByRole("button", { name: "Alerts" }).textContent).toBe("");
  expect(screen.queryByText("Agent finished") === null).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Finished 1" }));
  const panes = appCommandStore(paneLayoutStore);
  act(() =>
    panes.getState().finishHydration(environmentId, {
      root: {
        kind: "leaf",
        id: "pane",
        tabs: [
          { type: "agent-native", id: "other" },
          { type: "agent-native", id: "worker" },
        ],
        activeTabId: "other",
      },
      activePaneId: "pane",
      containerId: null,
    }),
  );
  fireEvent.click(screen.getByText("Agent finished"));
  expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBe(environmentId);
  expect(panes.getState().findPaneWithTab("worker", environmentId)?.activeTabId).toBe("worker");
  update({ hasUnreadWork: false, unreadReason: undefined, unreadSessionEntries: undefined });
  expect(alerts().rows).toHaveLength(0);
});

test("an unavailable machine keeps its last known alerts, still counted and marked", async () => {
  const dataset = sharedIdDataset("idle");
  Object.assign(dataset.environments[projectId]![0]!, failed);
  installDesktopFake({
    list: connectionList([remoteConnection("leaf", "Build machine", "teal")]),
    datasets: { leaf: dataset },
  });
  renderInAppCommandScope(
    <FederationProvider>
      <AlertObserver />
      <AlertsView />
    </FederationProvider>,
  );
  await screen.findByText(/Build machine · app · feature/);
  expect(screen.queryByText("Machine unavailable") === null).toBe(true);
  act(() =>
    portalStore.store.setState((state) => ({
      nodes: state.nodes.map((node) => ({
        ...node,
        available: false,
        view: { ...node.view, connection: { ...node.view.connection, state: "unavailable" } },
      })),
    })),
  );
  expect(screen.getByText("Machine unavailable")).toBeDefined();
  expect(screen.getByRole("note").textContent).toContain("Build machine is unavailable");
  expect(alerts().counts["needs-you"]).toBe(1);
});

test("a failed account read is named and retried, and never reads as no accounts", async () => {
  let fail = true;
  installDesktopFake({
    list: connectionList([]),
    datasets: {},
    respondPortal: (command) => {
      if (command === "list_agent_accounts")
        return fail ? Promise.reject(new Error("offline")) : { accounts: [], capabilities: {} };
      if (command === "get_agent_sign_in_status") return { state: "signed-in" };
      return undefined;
    },
  });
  appCommandStore(configStore).setState({ hasLoaded: true });
  renderInAppCommandScope(
    <FederationProvider>
      <AlertObserver />
      <AlertsView />
    </FederationProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: /^Accounts/ }));
  const notice = await screen.findByRole("alert");
  expect(notice.textContent).toContain("Could not check every account on this machine");
  expect(screen.queryByText("No accounts need signing in") === null).toBe(true);
  fail = false;
  fireEvent.click(within(notice).getByRole("button", { name: "Retry" }));
  await screen.findByText("No accounts need signing in");
  expect(screen.queryByRole("alert") === null).toBe(true);
});

const pendingRequests = [
  {
    id: "credential-1",
    kind: "credential" as const,
    tabId: "worker",
    since: "2026-12-18T10:00:00Z",
  },
  { id: "card-1", kind: "card" as const, tabId: "worker", since: "2026-12-18T10:01:00Z" },
  { id: "shell-1", kind: "shell" as const, tabId: "terminal", since: "2026-12-18T10:02:00Z" },
];
const openTitles = () =>
  alerts()
    .rows.filter((row) => row.active)
    .map((row) => row.title)
    .sort();

test("a request nobody's agent state shows is listed until its owner settles it", async () => {
  installDesktopFake({ list: connectionList([]), datasets: {} });
  renderInAppCommandScope(<AlertObserver />);
  // The environment is idle: nothing else says anyone waits.
  update({ agentActivityState: "idle", pendingUserRequests: pendingRequests });
  expect(openTitles()).toEqual([
    "Card awaiting your answer",
    "Command waiting for you",
    "Credential request",
  ]);
  expect(alerts().counts).toMatchObject({ "needs-you": 3, questions: 3 });
  // Opening one is not answering it.
  act(() => alerts().markRead(alerts().rows[0]!.id));
  expect(alerts().counts["needs-you"]).toBe(3);
  update({ pendingUserRequests: pendingRequests.slice(1) });
  expect(openTitles()).toEqual(["Card awaiting your answer", "Command waiting for you"]);
  update({ pendingUserRequests: undefined });
  expect(alerts().counts["needs-you"]).toBe(0);
});

test("a request and an agent's own question in one environment are both listed", async () => {
  installDesktopFake({
    list: connectionList([]),
    datasets: {},
    respondPortal: (command) =>
      command === "get_agent_registry"
        ? registry([{ tabId: "worker", interactionId: "q" }])
        : undefined,
  });
  renderInAppCommandScope(<AlertObserver />);
  update({ agentActivityState: "waiting", pendingUserRequests: pendingRequests.slice(0, 1) });
  await waitFor(() =>
    expect(openTitles()).toEqual(["Credential request", "Question awaiting an answer"]),
  );
  update({ agentActivityState: "working" });
  expect(openTitles()).toEqual(["Credential request"]);
});

test("setup approval keeps asking after its row was read, and is no failure", () => {
  installDesktopFake({ list: connectionList([]), datasets: {} });
  renderInAppCommandScope(<AlertObserver />);
  update({
    status: "running",
    setupPhase: "failed",
    setupApprovalRequired: true,
    setupCompletedAt: "2026-12-18T10:00:00Z",
  });
  expect(openTitles()).toEqual(["Setup commands need approval"]);
  expect(alerts().counts).toMatchObject({ "needs-you": 1, questions: 1, failures: 0 });
  act(() => {
    alerts().markRead(alerts().rows[0]!.id);
    alerts().remove(alerts().rows[0]!.id);
  });
  expect(alerts().counts["needs-you"]).toBe(1);
  update({ setupPhase: "ready", setupApprovalRequired: undefined });
  expect(alerts().counts["needs-you"]).toBe(0);
});

/** The pane over a command node, with everything it needs answered unless `respond` says otherwise. */
function renderPane(
  respond: (command: string, args: Record<string, unknown>) => unknown,
  machines: Parameters<typeof installDesktopFake>[0] = { list: connectionList([]), datasets: {} },
) {
  const fake = installDesktopFake({
    ...machines,
    respondPortal: (command, args) => {
      const answer = respond(command, args);
      if (answer !== undefined) return answer;
      if (command === "list_agent_accounts") return { accounts: [], capabilities: {} };
      if (command === "get_agent_sign_in_status") return { state: "signed-in" };
      return undefined;
    },
  });
  renderInAppCommandScope(
    <FederationProvider>
      <AlertObserver />
      <AlertsView />
    </FederationProvider>,
  );
  return fake;
}
const offline = () => Promise.reject(new Error("offline"));
const show = (name: string) =>
  fireEvent.click(screen.getByRole("button", { name: new RegExp(`^${name}`) }));
const retryNow = async () => {
  await act(async () => {
    fireEvent.click(within(screen.getByRole("alert")).getByRole("button", { name: "Retry" }));
  });
  await flush();
};

test("Retry reads the project list again when it was what failed, and then its environments", async () => {
  let fail = true;
  const projects = appCommandStore(projectStore);
  act(() => {
    projects.setState({ projects: [], hasLoaded: false, error: "offline", isLoading: false });
    envs.getState().setEnvironments([], []);
  });
  renderPane((command) => {
    if (command === "get_projects") return fail ? offline() : [{ id: projectId, name: "Local" }];
    return command === "get_environment_snapshots" ? [] : undefined;
  });
  show("Questions");
  await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("this machine"));
  expect(screen.queryByText("No open questions") === null).toBe(true);
  await retryNow();
  // Still failing: still said, never an empty list.
  await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("this machine"));
  fail = false;
  await retryNow();
  // No sidebar is mounted here to load the environments of a project it learns of.
  await screen.findByText("No open questions");
  expect(projects.getState().hasLoaded).toBe(true);
  expect(screen.queryByRole("alert") === null).toBe(true);
});

test("Retry reads a project's environments again when they were what failed", async () => {
  let fail = true;
  act(() => {
    envs.getState().setEnvironments([], []);
    envs.getState().markInitialProjectReadFailed(projectId);
  });
  renderPane((command) =>
    command === "get_environment_snapshots" ? (fail ? offline() : []) : undefined,
  );
  show("Questions");
  await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("for Local"));
  await retryNow();
  expect(screen.getByRole("alert").textContent).toContain("for Local");
  fail = false;
  await retryNow();
  await screen.findByText("No open questions");
  expect(screen.queryByRole("alert") === null).toBe(true);
});

test("Retry reads the machine roster again when it was what failed", async () => {
  let fail = true;
  renderPane((command) => (command === "get_node_summaries" && fail ? offline() : undefined));
  show("Questions");
  await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("other machines"));
  fail = false;
  await retryNow();
  await screen.findByText("No open questions");
  expect(screen.queryByRole("alert") === null).toBe(true);
});

test("settings that could not be read fail the account check, and Retry reads them", async () => {
  const config = appCommandStore(configStore);
  const original = config.getState().config;
  config.setState({ hasLoaded: false, error: "The settings could not be loaded" });
  try {
    renderPane((command) =>
      command === "get_config"
        ? { ...original, global: { ...original.global, enabledAgentPlatforms: [] } }
        : undefined,
    );
    show("Accounts");
    expect((await screen.findByRole("alert")).textContent).toContain(
      "Could not check every account on this machine",
    );
    expect(screen.queryByRole("status", { name: "Loading alerts" }) === null).toBe(true);
    await retryNow();
    await screen.findByText("No accounts need signing in");
    expect(config.getState().hasLoaded).toBe(true);
  } finally {
    act(() => config.setState({ config: original, error: null }));
  }
});

test("a sign-in check that could not tell is a failed check, except where a key may be anywhere", async () => {
  const config = appCommandStore(configStore);
  const original = config.getState().config;
  const enable = (...enabledAgentPlatforms: ("antigravity" | "pi" | "opencode")[]) =>
    config.setState({
      hasLoaded: true,
      error: null,
      config: { ...original, global: { ...original.global, enabledAgentPlatforms } },
    });
  enable("pi", "opencode");
  let state = "unknown";
  try {
    renderPane((command) => (command === "get_agent_sign_in_status" ? { state } : undefined));
    show("Accounts");
    await screen.findByText("No accounts need signing in");
    act(() => enable("antigravity"));
    expect((await screen.findByRole("alert")).textContent).toContain("this machine");
    expect(screen.queryByText("No accounts need signing in") === null).toBe(true);
    state = "signed-in";
    await retryNow();
    await screen.findByText("No accounts need signing in");
  } finally {
    act(() => config.setState({ config: original }));
  }
});

test("a machine that listed only some environments never reads as nothing waiting", async () => {
  renderPane(() => undefined, {
    list: connectionList([remoteConnection("leaf", "Build machine", "teal")]),
    datasets: { leaf: sharedIdDataset("idle") },
  });
  show("Questions");
  await screen.findByText("No open questions");
  act(() =>
    portalStore.store.setState((state) => ({
      nodes: state.nodes.map((node) => ({ ...node, truncated: true })),
    })),
  );
  expect(screen.queryByText("No open questions") === null).toBe(true);
  expect(screen.getByText(/Build machine has more environments/)).toBeDefined();
});

test("a machine that comes back has its accounts read again before the list may look clear", async () => {
  let hold: Promise<unknown> | null = null;
  let release: () => void = () => undefined;
  const config = appCommandStore(configStore);
  config.setState({ hasLoaded: true, error: null });
  // The leaf's settings are read over the command node's.
  const settings = { global: { enabledAgentPlatforms: [] }, repositories: {} };
  renderPane((command) => (command === "get_config" ? settings : undefined), {
    list: connectionList([remoteConnection("leaf", "Build machine", "teal")]),
    datasets: { leaf: sharedIdDataset("idle") },
    respond: ({ command }) => {
      if (command === "get_config") return settings;
      if (command === "list_agent_accounts") return hold ?? { accounts: [] };
      return undefined;
    },
  });
  show("Accounts");
  await screen.findByText("No accounts need signing in");
  const connection = (state: "connected" | "unavailable") =>
    act(() =>
      portalStore.store.setState((held) => ({
        nodes: held.nodes.map((node) => ({
          ...node,
          available: state === "connected",
          view: { ...node.view, connection: { ...node.view.connection, state } },
        })),
      })),
    );
  connection("unavailable");
  hold = new Promise((resolve) => {
    release = () => resolve({ accounts: [] });
  });
  connection("connected");
  await flush();
  // The read from before the disconnect says nothing about now.
  expect(screen.queryByText("No accounts need signing in") === null).toBe(true);
  expect(screen.getByRole("status", { name: "Loading alerts" })).toBeDefined();
  await act(async () => release());
  await screen.findByText("No accounts need signing in");
});

test("unfinished deletions are still loading until every connected machine has answered", async () => {
  let answer: (deletions: unknown[]) => void = () => undefined;
  const held = new Promise<unknown[]>((resolve) => {
    answer = resolve;
  });
  const fake = renderPane((command) => (command === "list_unfinished_deletions" ? [] : undefined), {
    list: connectionList([remoteConnection("leaf", "Build machine", "teal")]),
    datasets: { leaf: sharedIdDataset("idle") },
    respond: ({ command }) => (command === "list_unfinished_deletions" ? held : undefined),
  });
  await waitFor(() =>
    expect(fake.callsTo("leaf", "list_unfinished_deletions").length).toBeGreaterThan(0),
  );
  // This machine's own list is read by now; the other one's is not.
  await flush();
  expect(alerts().reads.deletions).toEqual({ loading: true, failed: [] });

  await act(async () =>
    answer([
      {
        environmentId: "env-gone",
        name: "Kiln",
        projectId: null,
        projectName: null,
        reason: "Permission denied",
        bytesLeft: null,
        bytesLeftPartial: false,
        failedAt: "2026-12-20T11:00:00.000Z",
      },
    ]),
  );
  await waitFor(() => expect(alerts().reads.deletions?.loading).toBe(false));
  const told = alerts().rows.filter((row) => row.target.kind === "deletion");
  expect(told.map((row) => [row.machine, row.title])).toEqual([
    ["Build machine", "Not fully deleted: Permission denied"],
  ]);
});
