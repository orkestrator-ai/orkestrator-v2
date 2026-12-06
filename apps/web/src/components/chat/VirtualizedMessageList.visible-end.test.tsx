/**
 * The coordinator's visible end comes from Virtuoso's range report, not from
 * measuring rows (efficiency plan item 2004, U-5): a streamed token mutates the
 * DOM without moving the range, and must cost no layout read.
 */
import { afterAll, afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { act, cleanup, render } from "@testing-library/react";
import { createRef, useEffect, type ReactNode } from "react";
import * as realVirtuoso from "react-virtuoso";
import type { ListRange } from "react-virtuoso";

/** The rows on screen, as local indices; the stand-in reports them absolutely. */
let visible: ListRange = { startIndex: 0, endIndex: 4 };
const realVirtuosoSnapshot = { ...realVirtuoso };

function FakeVirtuoso({
  data,
  itemContent,
  firstItemIndex = 0,
  computeItemKey,
  rangeChanged,
}: {
  data: unknown[];
  firstItemIndex?: number;
  itemContent: (index: number, item: unknown) => ReactNode;
  computeItemKey: (index: number, item: unknown) => string;
  rangeChanged?: (range: ListRange) => void;
}) {
  const start = visible.startIndex;
  const end = Math.min(data.length - 1, visible.endIndex);
  useEffect(() => {
    rangeChanged?.({ startIndex: firstItemIndex + start, endIndex: firstItemIndex + end });
  }, [firstItemIndex, start, end, rangeChanged]);
  const rows: ReactNode[] = [];
  for (let index = start; index <= end; index++) {
    rows.push(
      <div key={computeItemKey(firstItemIndex + index, data[index])}>
        {itemContent(firstItemIndex + index, data[index])}
      </div>,
    );
  }
  return <div data-virtuoso-scroller="true">{rows}</div>;
}

mock.module("react-virtuoso", () => ({ ...realVirtuosoSnapshot, Virtuoso: FakeVirtuoso }));

const { VirtualizedMessageList } = await import("./VirtualizedMessageList");

afterAll(() => {
  mock.module("react-virtuoso", () => realVirtuosoSnapshot);
});

interface Row {
  id: string;
  text: string;
}

function rows(count: number, from = 0): Row[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `m-${from + index}`,
    text: `Message ${from + index}`,
  }));
}

const followOutput = (atBottom: boolean) => (atBottom ? ("auto" as const) : false);

function list(messages: Row[], onVisibleEnd: (index: number) => void) {
  return (
    <VirtualizedMessageList
      messages={messages}
      computeItemKey={(_index, row) => row.id}
      renderMessage={(_index, row) => <p>{row.text}</p>}
      scrollProps={{
        followOutput,
        atBottomStateChange: () => {},
        atBottomThreshold: 0,
        restoreStateFrom: undefined,
      }}
      virtuosoRef={createRef()}
      onVisibleEnd={onVisibleEnd}
    />
  );
}

let rectReads: ReturnType<typeof spyOn>;

beforeEach(() => {
  visible = { startIndex: 0, endIndex: 4 };
  rectReads = spyOn(HTMLElement.prototype, "getBoundingClientRect");
});

afterEach(() => {
  rectReads.mockRestore();
  cleanup();
});

test("the visible end is the end of the range Virtuoso reports", () => {
  const ends: number[] = [];
  render(list(rows(20), (end) => ends.push(end)));
  expect(ends.at(-1)).toBe(4);
});

test("a DOM mutation that leaves the range alone reads no row geometry", async () => {
  const ends: number[] = [];
  // Stable, as the shell's state setter is.
  const report = (end: number) => ends.push(end);
  const messages = rows(20);
  const view = render(list(messages, report));
  rectReads.mockClear();
  const reported = ends.length;

  // A streamed token: one row's text grows, nothing scrolls.
  for (let batch = 1; batch <= 5; batch++) {
    const next = messages.slice();
    next[2] = { id: "m-2", text: `Message 2${" token".repeat(batch)}` };
    view.rerender(list(next, report));
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
    });
  }

  expect(rectReads).toHaveBeenCalledTimes(0);
  expect(ends.length).toBe(reported);
});

test("a scroll that moves the range reports the new end", () => {
  const ends: number[] = [];
  const messages = rows(20);
  const view = render(list(messages, (end) => ends.push(end)));
  visible = { startIndex: 5, endIndex: 9 };
  view.rerender(list(messages.slice(), (end) => ends.push(end)));
  expect(ends.at(-1)).toBe(9);
});

test("earlier history paged in front keeps the end on the same row", () => {
  const ends: number[] = [];
  const messages = rows(20, 10);
  const view = render(list(messages, (end) => ends.push(end)));
  expect(ends.at(-1)).toBe(4);
  // Ten earlier rows arrive in front; the reader still sees the same rows.
  visible = { startIndex: 10, endIndex: 14 };
  view.rerender(list([...rows(10), ...messages], (end) => ends.push(end)));
  expect(ends.at(-1)).toBe(14);
});
