import { afterAll, afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { act, cleanup, render } from "@testing-library/react";
import { createRef, useEffect, useRef, type ReactNode } from "react";
import * as realVirtuoso from "react-virtuoso";
import type { ListRange } from "react-virtuoso";

/** Mounted rows include overscan. Report only changed absolute ranges. */
let rendered: ListRange = { startIndex: 0, endIndex: 6 };
let rangeReports: number;
let reportIntersections: (entries: IntersectionObserverEntry[]) => void;
const realObserver = globalThis.IntersectionObserver;

class FakeObserver {
  constructor(callback: (entries: IntersectionObserverEntry[]) => void) {
    reportIntersections = callback;
  }
  observe() {}
  unobserve() {}
  disconnect() {}
}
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
  const start = rendered.startIndex;
  const end = Math.min(data.length - 1, rendered.endIndex);
  const last = useRef<ListRange | null>(null);
  useEffect(() => {
    const absolute = { startIndex: firstItemIndex + start, endIndex: firstItemIndex + end };
    if (
      last.current?.startIndex === absolute.startIndex &&
      last.current.endIndex === absolute.endIndex
    )
      return;
    last.current = absolute;
    rangeReports++;
    rangeChanged?.(absolute);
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

function list(messages: Row[], onVisibleEnd: (index: number) => void, inertRows = false) {
  return (
    <VirtualizedMessageList
      messages={messages}
      inertRows={inertRows}
      computeItemKey={(_index, row) => row.id}
      renderMessage={(_index, row) => (
        <p>
          {row.text}
          <button type="button">Copy {row.id}</button>
        </p>
      )}
      find={{ isActive: false, getSearchText: (row) => row.text }}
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
  rendered = { startIndex: 0, endIndex: 6 };
  rangeReports = 0;
  globalThis.IntersectionObserver = FakeObserver as unknown as typeof IntersectionObserver;
  rectReads = spyOn(HTMLElement.prototype, "getBoundingClientRect");
});

afterEach(() => {
  rectReads.mockRestore();
  cleanup();
  globalThis.IntersectionObserver = realObserver;
});

function intersect(container: HTMLElement, id: string, height: number) {
  const target = container.querySelector(`[data-chat-message-key="${id}"]`)!;
  expect(target).toBeTruthy();
  act(() =>
    reportIntersections([
      {
        target,
        isIntersecting: height >= 0,
        intersectionRect: new DOMRect(0, 0, 1, Math.max(0, height)),
      } as IntersectionObserverEntry,
    ]),
  );
}

test("saved rows stay mounted while their controls unlock, leaving the scroller usable", () => {
  const messages = rows(2);
  const { container, rerender, getByText } = render(list(messages, () => {}, true));
  const scroller = container.querySelector("[data-virtuoso-scroller]")!;
  expect(scroller.closest("[inert]") === null).toBe(true);
  const visible = { ignore: ".sr-only, script, style" };
  const row = getByText("Message 1", visible);
  expect(row.closest("[inert]")).toBeTruthy();
  rerender(list(messages, () => {}));
  expect(getByText("Message 1", visible)).toBe(row);
  expect(row.closest("[inert]") === null).toBe(true);
});

test("an inert saved row keeps its text for screen readers and locks only its controls", () => {
  const messages = rows(2);
  const { container, rerender, getAllByText, getByRole } = render(list(messages, () => {}, true));
  // The visible copy is inert, so assistive technology reads the sr-only copy,
  // which sits in the row outside the locked subtree.
  const copies = getAllByText("Message 1");
  expect(copies).toHaveLength(2);
  const readable = copies.find((copy) => copy.classList.contains("sr-only"))!;
  expect(readable.closest("[inert]") === null).toBe(true);
  expect(readable.closest("[data-chat-message-key]")?.getAttribute("data-chat-message-key")).toBe(
    "m-1",
  );
  const button = container.querySelector<HTMLButtonElement>("button")!;
  expect(button.closest("[inert]")).toBeTruthy();
  // Once the rows unlock, the text is exposed once and the controls return.
  rerender(list(messages, () => {}));
  expect(getAllByText("Message 1")).toHaveLength(1);
  expect(container.querySelector(".sr-only") === null).toBe(true);
  expect(getByRole("button", { name: "Copy m-1" }).closest("[inert]") === null).toBe(true);
});

test("the viewport cutoff changes while Virtuoso's expanded range stays still", () => {
  const ends: number[] = [];
  const { container } = render(list(rows(20), (end) => ends.push(end)));
  intersect(container, "m-4", 1);
  intersect(container, "m-5", 0);
  expect(ends.at(-1)).toBe(4);
  intersect(container, "m-5", 1);
  expect(ends.at(-1)).toBe(5);
  intersect(container, "m-5", 0);
  expect(ends.at(-1)).toBe(4);
  expect(rangeReports).toBe(1);
});

test("a DOM mutation that leaves the range alone reads no row geometry", async () => {
  const ends: number[] = [];
  // Stable, as the shell's state setter is.
  const report = (end: number) => ends.push(end);
  const messages = rows(20);
  const view = render(list(messages, report));
  intersect(view.container, "m-4", 1);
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

test("a prepend updates the cutoff without a new absolute range or intersection report", () => {
  const ends: number[] = [];
  const report = (end: number) => ends.push(end);
  const messages = rows(20, 10);
  const view = render(list(messages, report));
  intersect(view.container, "m-14", 1);
  expect(ends.at(-1)).toBe(4);

  rendered = { startIndex: 10, endIndex: 16 };
  view.rerender(list([...rows(10), ...messages], report));
  expect(rangeReports).toBe(1);
  expect(ends.at(-1)).toBe(14);
});

test("a same-length reorder updates the cutoff without a new intersection", async () => {
  const ends: number[] = [];
  const report = (end: number) => ends.push(end);
  const messages = rows(20);
  const view = render(list(messages, report));
  intersect(view.container, "m-4", 1);
  const target = view.container.querySelector('[data-chat-message-key="m-4"]');

  const reordered = messages.slice();
  reordered.splice(5, 0, reordered.shift()!);
  rectReads.mockClear();
  await act(async () => view.rerender(list(reordered, report)));

  expect(view.container.querySelector('[data-chat-message-key="m-4"]')).toBe(target);
  expect(ends.at(-1)).toBe(3);
  expect(rangeReports).toBe(1);
  expect(rectReads).toHaveBeenCalledTimes(0);
});

test("an empty intersection set leaves the cutoff alone on mount and during a row swap", async () => {
  const ends: number[] = [];
  const report = (end: number) => ends.push(end);
  const view = render(list(rows(20), report));
  expect(ends).toEqual([]);
  intersect(view.container, "m-4", 1);

  await act(async () => view.rerender(list(rows(20, 20), report)));
  expect(ends).toEqual([4]);
  intersect(view.container, "m-25", 1);
  expect(ends).toEqual([4, 5]);
});
