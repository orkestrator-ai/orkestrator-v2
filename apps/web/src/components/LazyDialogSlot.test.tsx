import { afterEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, render, screen } from "@testing-library/react";
import { expectDomAbsent } from "../../../../tests/bounded-test-diagnostics";
import { LazyDialogSlot } from "./LazyDialogSlot";
import { lazyWithPreload, type PreloadableLazy } from "./lazy-with-preload";

// Plan item 2003: launch dialogs load on their first open. The slot mounts
// nothing (and fetches nothing) until then, shows the shared loading overlay
// while a slow chunk arrives, and keeps the dialog mounted after it closes.

type DialogProps = { open: boolean };

function FakeDialog({ open }: DialogProps) {
  return open ? <div role="dialog" aria-label="Configure thing" /> : <div data-testid="closed" />;
}

/** A lazy dialog whose chunk arrives when the test says so. */
function slowDialog() {
  let arrive!: () => void;
  const load = mock(
    () =>
      new Promise<typeof FakeDialog>((resolve) => {
        arrive = () => resolve(FakeDialog);
      }),
  );
  return { Dialog: lazyWithPreload(load), load, arrive: () => arrive() };
}

function Host({ open, Dialog }: { open: boolean; Dialog: PreloadableLazy<typeof FakeDialog> }) {
  return (
    <LazyDialogSlot
      isLoading={Dialog.isLoading}
      onCancel={() => undefined}
      open={open}
      label="Loading thing options…"
    >
      <Dialog open={open} />
    </LazyDialogSlot>
  );
}

afterEach(cleanup);

describe("LazyDialogSlot", () => {
  test("fetches nothing and renders nothing until first opened", () => {
    const { Dialog, load } = slowDialog();
    const view = render(<Host open={false} Dialog={Dialog} />);
    expect(view.container.innerHTML).toBe("");
    expect(load).not.toHaveBeenCalled();
  });

  test("shows the loading overlay while a slow chunk arrives, then the dialog", async () => {
    const { Dialog, load, arrive } = slowDialog();
    const view = render(<Host open={false} Dialog={Dialog} />);
    view.rerender(<Host open Dialog={Dialog} />);

    expect(load).toHaveBeenCalledTimes(1);
    // The overlay holds back for a moment (plan item 1001), then shows.
    expectDomAbsent(screen.queryByRole("status"));
    expect(await screen.findByRole("status", { name: "Loading thing options…" })).toBeTruthy();
    expectDomAbsent(screen.queryByRole("dialog"));

    await act(async () => arrive());
    expect(await screen.findByRole("dialog", { name: "Configure thing" })).toBeTruthy();
    expectDomAbsent(screen.queryByRole("status"));
  });

  test("closing while the chunk loads drops the overlay until the dialog is reopened", async () => {
    const { Dialog, arrive } = slowDialog();
    const view = render(<Host open Dialog={Dialog} />);
    expect(await screen.findByRole("status", { name: "Loading thing options…" })).toBeTruthy();

    view.rerender(<Host open={false} Dialog={Dialog} />);
    expectDomAbsent(screen.queryByRole("status"));

    await act(async () => arrive());
    expectDomAbsent(screen.queryByTestId("closed"));
    expectDomAbsent(screen.queryByRole("dialog"));
    view.rerender(<Host open Dialog={Dialog} />);
    expect(await screen.findByRole("dialog", { name: "Configure thing" })).toBeTruthy();
  });

  test("stays mounted after closing, so a reopen renders in the same commit", async () => {
    const { Dialog, load, arrive } = slowDialog();
    const view = render(<Host open Dialog={Dialog} />);
    await act(async () => arrive());
    await screen.findByRole("dialog", { name: "Configure thing" });

    view.rerender(<Host open={false} Dialog={Dialog} />);
    expect(screen.getByTestId("closed")).toBeTruthy();

    view.rerender(<Host open Dialog={Dialog} />);
    expect(screen.getByRole("dialog", { name: "Configure thing" })).toBeTruthy();
    expect(load).toHaveBeenCalledTimes(1);
  });

  test("a dialog whose chunk is already loaded opens with no fallback rendered", async () => {
    const Dialog = lazyWithPreload(async () => FakeDialog);
    await Dialog.preload();
    const view = render(<Host open={false} Dialog={Dialog} />);
    view.rerender(<Host open Dialog={Dialog} />);
    // In the same commit as the open: no overlay, not even its pending sink.
    expect(screen.getByRole("dialog", { name: "Configure thing" })).toBeTruthy();
    expectDomAbsent(screen.queryByTestId("lazy-dialog-loading"));
  });
});
