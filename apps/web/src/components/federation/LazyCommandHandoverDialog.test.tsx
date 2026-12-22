import { afterEach, expect, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { requestCommandHandover } from "@/lib/command-handover";
import {
  connectionList,
  installDesktopFake,
  remoteConnection,
  sharedIdDataset,
  uninstallDesktopFake,
} from "@/test/federation-desktop-fake";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { LazyCommandHandoverDialog } from "./LazyCommandHandoverDialog";

const MACHINE_A = remoteConnection("a", "Machine A", "teal");
const MACHINE_B = remoteConnection("b", "Machine B", "rose");

afterEach(() => {
  cleanup();
  uninstallDesktopFake();
});

const dialogs = () => screen.queryAllByTestId("command-handover-dialog");
const request = (machine: typeof MACHINE_A) =>
  act(() => requestCommandHandover({ name: machine.name, connectionId: machine.id }));

test("each request opens a fresh dialog, after a cancel and in place of an open one", async () => {
  const fake = installDesktopFake({
    list: connectionList([MACHINE_A, MACHINE_B]),
    datasets: { a: sharedIdDataset("working"), b: sharedIdDataset("waiting") },
  });
  renderInAppCommandScope(<LazyCommandHandoverDialog />);
  expect(dialogs()).toHaveLength(0);

  // The first request is made before the dialog's code has loaded.
  request(MACHINE_B);
  // Await that load itself: on a busy host it can outlast the query's timeout.
  await act(async () => {
    await import("@/components/layout/shell-features");
  });
  const machineA = await screen.findByRole("checkbox", { name: "Machine A" });
  fireEvent.click(machineA);
  expect(machineA.getAttribute("aria-checked")).toBe("false");
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(dialogs()).toHaveLength(0));

  // The same machine again: the earlier choice is not carried over.
  request(MACHINE_B);
  const again = await screen.findByRole("checkbox", { name: "Machine A" });
  expect(again.getAttribute("aria-checked")).toBe("true");

  // Another request replaces the open dialog.
  request(MACHINE_A);
  await waitFor(() =>
    expect(fake.connections.previewCommandHandover).toHaveBeenLastCalledWith(MACHINE_A.id),
  );
  await screen.findByRole("button", { name: "Make command node" });
  expect(dialogs()).toHaveLength(1);
  expect(within(dialogs()[0]!).getByText("Make Machine A the command node")).toBeTruthy();
  expect(fake.connections.handOverCommand).not.toHaveBeenCalled();
});
