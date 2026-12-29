import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { unknownBackendCommandMessage } from "@orkestrator/protocol/unknown-command";
import { RESOURCE_CHANGED_EVENT } from "@orkestrator/protocol/resource-events";
import { toast } from "sonner";
import { AlertsView } from "@/components/files-panel/AlertsView";
import type { UnfinishedDeletion } from "@/lib/backend";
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

const GIB = 1024 ** 3;
const unfinished = (changes: Partial<UnfinishedDeletion> = {}): UnfinishedDeletion => ({
  environmentId: "env-gone",
  name: "Glaze tests",
  projectId: "project-1",
  projectName: "Pottery",
  reason: "Permission denied",
  bytesLeft: 2 * GIB,
  bytesLeftPartial: false,
  failedAt: "2026-12-20T11:00:00.000Z",
  ...changes,
});

let deletions: UnfinishedDeletion[] = [];
let failure: Error | null = null;
const alerts = useAlertsStore.getState;
const originalMessage = toast.message;
const message = mock((..._args: unknown[]) => "toast");

beforeEach(() => {
  deletions = [unfinished()];
  failure = null;
  message.mockClear();
  toast.message = message as unknown as typeof toast.message;
  (listen as ReturnType<typeof mock>).mockClear();
  installDesktopFake({
    list: connectionList([]),
    datasets: {},
    respondPortal: (command) => {
      if (command !== "list_unfinished_deletions") return undefined;
      return failure ? Promise.reject(failure) : deletions;
    },
  });
});

afterEach(() => {
  cleanup();
  toast.message = originalMessage;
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
/** The backend says a deletion's cleanup changed, as its live event stream does. */
const changed = () =>
  act(async () => {
    for (const [event, listener] of (listen as ReturnType<typeof mock>).mock.calls)
      if (event === RESOURCE_CHANGED_EVENT)
        listener({ payload: { resource: "unfinished-deletion", id: "env-gone", revision: 2 } });
  });

test("an environment that was not fully deleted is a failure that says which, why and how much", async () => {
  show();
  const row = await screen.findByText("Not fully deleted: Permission denied");
  expect(screen.getByText("Glaze tests · Pottery · 2 GB left")).toBeTruthy();
  expect(alerts().counts).toMatchObject({ "needs-you": 1, failures: 1 });

  fireEvent.click(row);
  expect(message.mock.calls[0]![0]).toBe("Not fully deleted: Permission denied");
  expect(message.mock.calls[0]![1]).toHaveProperty(
    "description",
    "Glaze tests · Pottery · 2 GB left\nOrkestrator tries again after its next update.",
  );
  expect(alerts().counts["needs-you"]).toBe(0);
});

test("what is not known is left out, and a size that could only be read in part says so", async () => {
  deletions = [
    unfinished({ projectId: null, projectName: null, bytesLeft: null }),
    unfinished({ environmentId: "env-2", name: "Kiln", bytesLeft: 4096, bytesLeftPartial: true }),
  ];
  show();
  expect(await screen.findByText("Glaze tests")).toBeTruthy();
  expect(screen.getByText(/^Kiln · Pottery · at least 4.* left$/)).toBeTruthy();
});

test("one dismissed stays dismissed until it fails again, and one that finishes stops asking", async () => {
  show();
  fireEvent.contextMenu(await screen.findByText("Not fully deleted: Permission denied"));
  await changed();
  expect(alerts().counts.failures).toBe(0);

  // The next version tried again and failed too.
  deletions = [unfinished({ failedAt: "2026-12-27T11:00:00.000Z", reason: "Still in use" })];
  await changed();
  await screen.findByText("Not fully deleted: Still in use");
  expect(alerts().counts.failures).toBe(1);

  deletions = [];
  await changed();
  await waitFor(() => expect(alerts().counts.failures).toBe(0));
});

test("a failed read is named and can be retried, and an older machine has none to read", async () => {
  failure = new Error("unreadable");
  show();
  const doubt = "Could not check for unfinished deletions on this machine.";
  expect(await screen.findByText(doubt)).toBeTruthy();
  failure = new Error(unknownBackendCommandMessage("list_unfinished_deletions"));
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(screen.queryByText(doubt) === null).toBe(true));
  expect(alerts().rows).toEqual([]);
});
