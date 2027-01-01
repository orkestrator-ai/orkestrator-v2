import { afterEach, beforeEach, expect, jest, mock, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { unknownBackendCommandMessage } from "@orkestrator/protocol/unknown-command";
import { RESOURCE_CHANGED_EVENT } from "@orkestrator/protocol/resource-events";
import { AlertsView } from "@/components/files-panel/AlertsView";
import type { StoppedCoordinator } from "@/lib/backend";
import { listen } from "@/lib/native/events";
import { useAlertsFilterStore } from "@/stores/alertsFilterStore";
import { useAlertsStore } from "@/stores/alertsStore";
import {
  connectionList,
  installDesktopFake,
  uninstallDesktopFake,
} from "@/test/federation-desktop-fake";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { AlertObserver } from "./AlertObserver";

const TITLE = "Coordinator stopped: no new work";
const stop = (changes: Partial<StoppedCoordinator> = {}): StoppedCoordinator => ({
  projectId: "project-1",
  projectName: "Pottery",
  conversationId: "main-1",
  stoppedAt: "2027-01-01T03:00:00.000Z",
  reason: "no-new-work",
  wakes: 3,
  ...changes,
});

let stopped: StoppedCoordinator[] = [];
let failure: Error | null = null;
const alerts = useAlertsStore.getState;

beforeEach(() => {
  stopped = [stop()];
  failure = null;
  (listen as ReturnType<typeof mock>).mockClear();
  installDesktopFake({
    list: connectionList([]),
    datasets: {},
    respondPortal: (command) => {
      if (command !== "list_stopped_coordinators") return undefined;
      return failure ? Promise.reject(failure) : stopped;
    },
  });
});

afterEach(() => {
  jest.useRealTimers();
  cleanup();
  uninstallDesktopFake();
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
/** The backend says a coordinator changed, as its live event stream does. */
const changed = () =>
  act(async () => {
    for (const [event, listener] of (listen as ReturnType<typeof mock>).mock.calls)
      if (event === RESOURCE_CHANGED_EVENT)
        listener({ payload: { resource: "coordinator", id: "project-1", revision: 2 } });
  });

test("a coordinator that stopped is told once, with its project and the reason", async () => {
  show();
  await screen.findByText(TITLE);
  expect(screen.getByText("Pottery · woken 3 times")).toBeTruthy();
  expect(alerts().counts).toMatchObject({ "needs-you": 1, failures: 1 });
  // Further changes of the same coordinator are the same stop.
  await changed();
  await changed();
  expect(alerts().rows).toHaveLength(1);
});

test("one dismissed stays dismissed until it stops again, and one that goes on stops asking", async () => {
  show();
  fireEvent.contextMenu(await screen.findByText(TITLE));
  await changed();
  expect(alerts().counts.failures).toBe(0);

  stopped = [stop({ stoppedAt: "2027-01-01T09:00:00.000Z", reason: "wake-budget" })];
  await changed();
  await screen.findByText("Coordinator stopped: wake limit");
  expect(alerts().counts.failures).toBe(1);

  stopped = [];
  await changed();
  await waitFor(() => expect(alerts().counts.failures).toBe(0));
});

test("one whose instruction reaches its end time stops asking, without an event", async () => {
  jest.useFakeTimers();
  const advance = (ms: number) => act(async () => void jest.advanceTimersByTime(ms));
  /** Lets a read and what follows it finish: each needs its own turn. */
  const settle = async () => {
    for (let turn = 0; turn < 10; turn += 1) await advance(1);
  };
  const endsAt = Date.now() + 3_600_000;
  stopped = [stop({ endsAt: new Date(endsAt).toISOString() })];
  show();
  await settle();
  expect(alerts().counts.failures).toBe(1);
  await advance(3_500_000);
  expect(alerts().counts.failures).toBe(1);

  // Its machine leaves it out once the time passed, and says nothing about it.
  stopped = [];
  await advance(100_100);
  await settle();
  expect(alerts().counts.failures).toBe(0);
});

test("a reason this window does not know still shows the stop", async () => {
  stopped = [stop({ reason: "something-newer" })];
  show();
  await screen.findByText("Coordinator stopped");
  expect(screen.getByText("Pottery")).toBeTruthy();
});

test("a failed read is named and can be retried, and an older machine has none to read", async () => {
  failure = new Error("unreadable");
  show();
  const doubt = "Could not check for stopped coordinators on this machine.";
  expect(await screen.findByText(doubt)).toBeTruthy();
  failure = new Error(unknownBackendCommandMessage("list_stopped_coordinators"));
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(screen.queryByText(doubt) === null).toBe(true));
  expect(alerts().rows).toEqual([]);
});
