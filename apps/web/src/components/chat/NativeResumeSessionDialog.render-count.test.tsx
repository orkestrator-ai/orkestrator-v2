/**
 * ui-performance 3002 (IN-6d): the resume picker's rows re-render only when
 * their own session or busy state changes. A chat tab re-renders the dialog on
 * every streamed chunk with fresh inline handlers; that re-renders no row.
 * Rows are counted through a wrapper that uses the real row's comparison.
 */
import { afterAll, afterEach, expect, mock, test } from "bun:test";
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
  renders.clear();
});

function dialog(onArchive?: (id: string, archived: boolean) => Promise<void>) {
  return (
    <NativeResumeSessionDialog
      open
      onOpenChange={() => {}}
      agentLabel="Test"
      // Inline, as a streaming chat tab passes them.
      fetchSessions={() => Promise.resolve(sessions.map((session) => ({ ...session })))}
      onResume={() => {}}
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
