/**
 * ui-performance 3002 (IN-6d): the resume picker's rows re-render only when
 * their own session or busy state changes. A chat tab re-renders the dialog on
 * every streamed chunk with fresh inline handlers; that re-renders no row.
 * Rows are counted through a wrapper that uses the real row's comparison.
 */
import { afterAll, afterEach, expect, mock, setSystemTime, spyOn, test } from "bun:test";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { memo, type ComponentProps } from "react";
import * as realRow from "./NativeResumeSessionRow";
import "../../../../../tests/mocks/sonner";

const realRowSnapshot = { ...realRow };
const RealRow = realRow.ResumeSessionRow;
const renders = new Map<string, number>();

mock.module("./NativeResumeSessionRow", () => ({
  ...realRowSnapshot,
  ResumeSessionRow: memo(
    function CountedRow(props: ComponentProps<typeof RealRow>) {
      renders.set(props.session.id, (renders.get(props.session.id) ?? 0) + 1);
      return <RealRow {...props} />;
    },
    (RealRow as unknown as { compare: (a: object, b: object) => boolean }).compare,
  ),
}));

afterAll(() => {
  mock.module("./NativeResumeSessionRow", () => realRowSnapshot);
});

const { NativeResumeSessionDialog } = await import("./NativeResumeSessionDialog");

const sessions = ["one", "two", "three", "four"].map((title, index) => ({
  id: `session-${index}`,
  title: `Session ${title}`,
  activityAt: `2026-12-0${index + 1}T00:00:00.000Z`,
}));

afterEach(() => {
  cleanup();
  setSystemTime();
  renders.clear();
});

function dialog(
  onArchive?: (id: string, archived: boolean) => Promise<void>,
  onResume: (id: string) => void = () => {},
  entries: realRow.ResumableSession[] = sessions,
) {
  return (
    <NativeResumeSessionDialog
      open
      onOpenChange={() => {}}
      agentLabel="Test"
      // Inline, as a streaming chat tab passes them.
      fetchSessions={() => Promise.resolve(entries.map((session) => ({ ...session })))}
      onResume={(id) => onResume(id)}
      onArchive={onArchive ? (id, archived) => onArchive(id, archived) : undefined}
    />
  );
}

test("a parent re-render with fresh handlers re-renders no row", async () => {
  const onArchive = mock(async () => undefined);
  const view = render(dialog(onArchive));
  expect(await screen.findByText("Session four")).toBeTruthy();
  renders.clear();

  view.rerender(dialog(onArchive));
  view.rerender(dialog(onArchive));

  expect(renders.size).toBe(0);
});

test("a row that skipped rendering still calls the latest resume handler", async () => {
  const first = mock((_id: string) => {});
  const latest = mock((_id: string) => {});
  const view = render(dialog(undefined, first));
  expect(await screen.findByText("Session four")).toBeTruthy();
  renders.clear();

  view.rerender(dialog(undefined, latest));
  expect(renders.size).toBe(0);
  fireEvent.click(screen.getByRole("button", { name: /Session four/ }));
  expect(latest).toHaveBeenCalledWith("session-3");
  expect(first).not.toHaveBeenCalled();
});

const NOW = Date.parse("2026-12-08T10:00:35Z");

test("the age advances while the open dialog's row body stays memoised", async () => {
  setSystemTime(NOW);
  const intervals = spyOn(globalThis, "setInterval");
  try {
    await act(async () => {
      render(dialog(undefined, undefined, [{ id: "recent", activityAt: NOW - 5_000 }]));
    });
    expect(screen.getByText("just now")).toBeTruthy();
    renders.clear();

    const tick = intervals.mock.calls.find(([, delay]) => delay === 60_000)?.[0];
    if (typeof tick !== "function") throw new Error("The dialog did not subscribe to the clock");
    act(() => {
      setSystemTime(NOW + 60_000);
      tick();
    });

    expect(screen.getByText("1m ago")).toBeTruthy();
    expect(renders.size).toBe(0);
  } finally {
    intervals.mockRestore();
  }
});

test("the same row updates its age when only the Date timestamp changes", () => {
  setSystemTime(NOW);
  const onChoose = () => {};
  const item = (activityAt: Date) => (
    <RealRow
      session={{ id: "same-session", activityAt }}
      busy={false}
      archivable={false}
      onChoose={onChoose}
      onToggleArchived={onChoose}
    />
  );
  const view = render(item(new Date(NOW)));
  expect(screen.getByText("just now")).toBeTruthy();

  view.rerender(item(new Date(NOW - 3 * 60_000)));

  expect(screen.getByText("3m ago")).toBeTruthy();
});

test("archiving one session re-renders only its row", async () => {
  let finish!: () => void;
  const onArchive = mock(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  render(dialog(onArchive));
  expect(await screen.findByText("Session two")).toBeTruthy();
  renders.clear();

  const removeButtons = screen.getAllByRole("button", { name: "Remove from list" });
  // Rows are newest first: "Session two" is the third.
  act(() => {
    fireEvent.click(removeButtons[2]!);
  });
  expect(Object.fromEntries(renders)).toEqual({ "session-1": 1 });

  renders.clear();
  await act(async () => finish());
  await waitFor(() => expect(screen.queryByText("Session two") === null).toBe(true));
  expect(renders.size).toBe(0);
});
