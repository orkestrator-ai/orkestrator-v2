import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import type { AutomationNotice } from "@orkestrator/protocol/automation-events";
import { RESOURCE_CHANGED_EVENT } from "@orkestrator/protocol/resource-events";
import { summarizeScheduledJob } from "@orkestrator/protocol/scheduled-jobs";
import { kilnJob } from "@/components/automations/automations-test-support";
import { AlertsView } from "@/components/files-panel/AlertsView";
import { useAutomationNoticeStore } from "@/lib/automation-alerts";
import { environmentsNeedingUser } from "@/lib/attention-list";
import { listen } from "@/lib/native/events";
import { useAlertsFilterStore } from "@/stores/alertsFilterStore";
import { useAlertsStore } from "@/stores/alertsStore";
import { configStore } from "@/stores/configStore";
import { environmentStore } from "@/stores/environmentStore";
import { projectStore } from "@/stores/projectStore";
import { uiStore } from "@/stores/uiStore";
import { appCommandStore } from "@/test/app-command-store";
import { clientEnvironmentFixture } from "@/test/environments-results";
import {
  connectionList,
  installDesktopFake,
  uninstallDesktopFake,
} from "@/test/federation-desktop-fake";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import type { Environment, Project } from "@/types";
import { AlertObserver } from "./AlertObserver";

const notice = (id: string, changes: Partial<AutomationNotice> = {}): AutomationNotice => ({
  id,
  at: "2026-12-20T11:00:00.000Z",
  kind: "result",
  title: "Kiln watch",
  body: "Unload it\nNorth kiln finished\nThe tab that loaded it was closed. Nothing was started.",
  channel: "alerts",
  projectId: "project-1",
  environmentId: "env-1",
  ...changes,
});

let notices: AutomationNotice[] = [];
let failing = false;
const commands: Array<{ command: string; args: unknown }> = [];
const alerts = useAlertsStore.getState;

function setAutomations(enabled: boolean) {
  const store = appCommandStore(configStore);
  const { config } = store.getState();
  act(() =>
    store.setState({
      hasLoaded: true,
      config: { ...config, global: { ...config.global, experimentalScheduling: enabled } },
    }),
  );
}

beforeEach(() => {
  notices = [notice("n1"), notice("n2", { channel: "owner" })];
  failing = false;
  commands.length = 0;
  (listen as ReturnType<typeof mock>).mockClear();
  appCommandStore(projectStore)
    .getState()
    .setProjects([{ id: "project-1", name: "Pottery" } as Project]);
  appCommandStore(environmentStore)
    .getState()
    .setEnvironments(
      [clientEnvironmentFixture({ status: "running" }) as Environment],
      ["project-1"],
    );
  installDesktopFake({
    list: connectionList([]),
    datasets: {},
    respondPortal: (command, args) => {
      if (command === "list_scheduled_jobs" || command === "get_scheduled_job") {
        commands.push({ command, args });
        if (failing) return Promise.reject(new Error("unreadable"));
        const job = kilnJob({ events: [{ event: "kiln.fired" }] }, { watch: { notices } });
        return command === "get_scheduled_job" ? job : { schedules: [summarizeScheduledJob(job)] };
      }
      if (command === "dismiss_automation_notice") {
        commands.push({ command, args });
        notices = notices.filter((item) => item.id !== (args as { noticeId: string }).noticeId);
        return kilnJob({ events: [{ event: "kiln.fired" }] }, { watch: { notices } });
      }
      return undefined;
    },
  });
  setAutomations(true);
});

afterEach(() => {
  cleanup();
  uninstallDesktopFake();
  setAutomations(false);
  useAutomationNoticeStore.getState().close();
  useAlertsStore.setState(useAlertsStore.getInitialState(), true);
  useAlertsStore.persist.clearStorage();
  useAlertsFilterStore.setState(useAlertsFilterStore.getInitialState(), true);
  useAlertsFilterStore.persist.clearStorage();
});

const show = () =>
  renderInAppCommandScope(
    <>
      <AlertObserver />
      <AlertsView />
    </>,
  );
/** The backend says an automation changed, as its live event stream does. */
const changed = () =>
  act(async () => {
    for (const [event, listener] of (listen as ReturnType<typeof mock>).mock.calls)
      if (event === RESOURCE_CHANGED_EVENT)
        listener({ payload: { resource: "scheduled-job", id: "sch_kiln", revision: 2 } });
  });

test("a result nobody could be told is an alert that opens what it said and its environment", async () => {
  show();
  const row = await screen.findByText("Kiln watch");
  expect(screen.getByText("Automation · Pottery")).toBeTruthy();
  // Only what is meant for the pane: the other one goes to the agent that made it.
  expect(alerts().rows).toHaveLength(1);
  expect(alerts().counts).toMatchObject({ "needs-you": 1, automations: 1 });
  // No environment waits, so the app icon's count of environments is unchanged.
  expect(environmentsNeedingUser(alerts().rows, "bk_self" as never)).toEqual([]);

  fireEvent.click(row);
  const dialog = await screen.findByRole("dialog");
  expect(await within(dialog).findByText(/Nothing was started/)).toBeTruthy();
  expect(alerts().counts["needs-you"]).toBe(0);
  fireEvent.click(within(dialog).getByRole("button", { name: "Open environment" }));
  expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBe("env-1");
  await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
});

test("an environment that is gone is not offered, and dismissing settles it at its owner", async () => {
  notices = [notice("n1", { environmentId: "env-gone" })];
  show();
  fireEvent.click(await screen.findByText("Kiln watch"));
  const dialog = await screen.findByRole("dialog");
  await within(dialog).findByText(/Nothing was started/);
  expect(within(dialog).queryByRole("button", { name: "Open environment" }) === null).toBe(true);
  fireEvent.click(within(dialog).getByRole("button", { name: "Dismiss" }));
  await waitFor(() => expect(screen.queryByText("Kiln watch") === null).toBe(true));
  expect(commands.at(-1)).toMatchObject({
    command: "dismiss_automation_notice",
    args: { scheduleId: "sch_kiln", noticeId: "n1" },
  });
});

test("a new report is a new alert, and one dismissed elsewhere stops asking", async () => {
  show();
  await screen.findByText("Kiln watch");
  notices = [notice("n3", { kind: "paused", title: "“Kiln watch” was paused" })];
  await changed();
  await screen.findByText("“Kiln watch” was paused");
  expect(alerts().counts.automations).toBe(1);
  expect(alerts().rows.find((row) => row.title === "Kiln watch")).toMatchObject({ active: false });
});

test("automations that cannot be read are named, and turned off they say nothing", async () => {
  failing = true;
  show();
  expect(await screen.findByText("Could not read automations on this machine.")).toBeTruthy();
  failing = false;
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await screen.findByText("Kiln watch");
  const reads = commands.length;
  setAutomations(false);
  await waitFor(() => expect(alerts().counts.automations).toBe(0));
  await changed();
  expect(commands).toHaveLength(reads);
});
