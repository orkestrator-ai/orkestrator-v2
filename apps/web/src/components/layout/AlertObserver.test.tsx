import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { FederationProvider } from "@/components/federation/FederationProvider";
import { AlertsButton } from "@/components/files-panel/LazyFilesPanel";
import { AlertsView } from "@/components/files-panel/AlertsView";
import { FilesPanelHeader } from "@/components/files-panel/FilesPanelHeader";
import { listen } from "@/lib/native/events";
import { interactionFocusStore } from "@/lib/native-interaction-navigation";
import { onGlobalSettingsRequest } from "@/lib/settings-navigation";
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
import { AlertObserver } from "./AlertObserver";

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
  cleanup();
  uninstallDesktopFake();
  useRemoteWorkspaceStore.getState().showLocal();
  useAlertsStore.setState({ rows: [], unread: 0, ready: false });
  useAlertsStore.persist.clearStorage();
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
  const trigger = screen.getByRole("button", { name: "Alerts, 1 unread" });
  fireEvent.click(within(trigger).getByText("1"));
  expect(useFilesPanelChromeStore.getState().isOpen).toBe(true);
  expect(appCommandStore(filesPanelStore).getState().activeTab).toBe("alerts");
  for (const name of ["Changes", "All files", "Pull requests", "Alerts"]) {
    const tab = screen.getByRole("tab", { name });
    expect(tab.querySelector("svg") !== null).toBe(true);
    expect(tab.getAttribute("aria-selected")).toBe(String(name === "Alerts"));
  }
  expect(alerts().unread).toBe(1);
  fireEvent.click(screen.getByRole("button", { name: "Close panel" }));
  update({ status: "running" });
  expect(alerts().rows[0]).toMatchObject({ read: true, active: false });
  expect(alerts().unread).toBe(0);
  update({ status: "error" });
  expect(alerts().unread).toBe(1);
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
  expect(alerts().unread).toBe(2);
  update({ hasUnreadWork: false });
  expect(alerts().unread).toBe(1);
  const unread = screen.getByRole("region", { name: "Unread" });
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
  expect(alerts().unread).toBe(0);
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
  expect(alerts().unread).toBe(2);
  fireEvent.contextMenu(screen.getByText("Local · environment"));
  expect(screen.getAllByText("Agent turn failed")).toHaveLength(1);
  fireEvent.click(remote);
  expect(useRemoteWorkspaceStore.getState().requests.bk_leaf?.request.workTarget).toMatchObject({
    environmentId,
    tabId: "worker",
  });
  expect(alerts().unread).toBe(0);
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
    expect(alerts().unread).toBe(0);
    signedIn = true;
    await act(async () => {
      fireEvent.focus(window);
    });
    await waitFor(() => expect(alerts().rows[0]?.active).toBe(false));
    signedIn = false;
    const listener = (listen as ReturnType<typeof mock>).mock.calls.findLast(
      ([event]) => event === "agent-accounts-changed",
    );
    await act(async () => {
      listener![1]({ payload: { platform: "claude" } });
    });
    await waitFor(() => expect(alerts().unread).toBe(1));
    signedIn = true;
    await act(async () => {
      fireEvent.focus(window);
    });
    await waitFor(() => expect(alerts().unread).toBe(0));
    expect(alerts().rows).toHaveLength(2);
  } finally {
    stop();
  }
});

test("a restart settles a tab failure even when its unread marker survives until the next turn", () => {
  renderInAppCommandScope(<AlertObserver />);
  update(failed);
  expect(alerts().unread).toBe(1);
  update({ status: "stopped" });
  expect(alerts().unread).toBe(0);
  update({ status: "running" });
  expect(alerts().rows).toHaveLength(1);
  expect(alerts().unread).toBe(0);
  update({
    unreadSessionEntries: [
      { ...failed.unreadSessionEntries[0]!, activityAt: "2026-11-15T09:00:00Z" },
    ],
  });
  expect(alerts().rows).toHaveLength(2);
  expect(alerts().unread).toBe(1);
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
    expect(alerts().unread).toBe(1);
    status = "offline";
    await act(async () => {
      fireEvent.focus(window);
      await waitFor(() => expect(failedReads).toBe(1));
    });
    expect(alerts().unread).toBe(1);
    fireEvent.click(row);
    expect(calls).toEqual([["pi", "bk_leaf"]]);
    status = "signed-in";
    await act(async () => {
      fireEvent.focus(window);
    });
    await waitFor(() => expect(alerts().rows[0]?.active).toBe(false));
  } finally {
    stop();
    config.setState({ config: original });
  }
});
