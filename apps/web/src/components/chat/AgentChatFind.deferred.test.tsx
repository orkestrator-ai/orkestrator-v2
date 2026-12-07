import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { useRef, type ChangeEvent } from "react";
import { act, cleanup, fireEvent, renderHook } from "@testing-library/react";
import type { IdleDeadlineLike } from "@/lib/idle-scheduling";
import { findAgentChatMatches, useAgentChatFind, type AgentChatFindMatch } from "./AgentChatFind";
import { AgentChatSearchIndex } from "./agent-chat-search-index";

interface Row {
  id: string;
  parts: Array<{ type: string; content: string }>;
}

function rows(count: number): Row[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `row-${index}`,
    parts: [{ type: "text", content: `needle ${index} haystack` }],
  }));
}

const textOf = (item: Row) => item.parts[0]!.content;

type IdleScope = typeof globalThis & {
  requestIdleCallback?: (callback: (deadline: IdleDeadlineLike) => void) => number;
  cancelIdleCallback?: (handle: number) => void;
};

// Idle callbacks run only when a test says so.
let idleQueue = new Map<number, (deadline: IdleDeadlineLike) => void>();
let nextIdleHandle = 1;
const scope = globalThis as IdleScope;
const originalRequestIdleCallback = scope.requestIdleCallback;
const originalCancelIdleCallback = scope.cancelIdleCallback;

function runIdle(timeRemaining = 50): number {
  let slices = 0;
  while (idleQueue.size > 0) {
    const [handle, callback] = idleQueue.entries().next().value!;
    idleQueue.delete(handle);
    slices += 1;
    callback({ didTimeout: false, timeRemaining: () => timeRemaining });
  }
  return slices;
}

beforeEach(() => {
  idleQueue = new Map();
  scope.requestIdleCallback = (callback) => {
    const handle = nextIdleHandle++;
    idleQueue.set(handle, callback);
    return handle;
  };
  scope.cancelIdleCallback = (handle) => {
    idleQueue.delete(handle);
  };
});

afterEach(() => {
  cleanup();
  scope.requestIdleCallback = originalRequestIdleCallback;
  scope.cancelIdleCallback = originalCancelIdleCallback;
});

type RenderRecord = {
  query: string;
  searchQuery: string;
  matches: AgentChatFindMatch[];
  textsReadSoFar: number;
};

function setup(items: Row[]) {
  const getSearchText = mock(textOf);
  const renders: RenderRecord[] = [];
  const hook = renderHook(() => {
    const ownerRef = useRef<HTMLElement | null>(null);
    const find = useAgentChatFind({
      items,
      getSearchText,
      isActive: true,
      ownerRef,
      onNavigate: () => {},
    });
    renders.push({
      query: find.query,
      searchQuery: find.searchQuery,
      matches: find.matches,
      textsReadSoFar: getSearchText.mock.calls.length,
    });
    return find;
  });
  const type = (value: string) =>
    act(() => {
      hook.result.current.onQueryChange({ target: { value } } as ChangeEvent<HTMLInputElement>);
    });
  const openFind = () => fireEvent.keyDown(document, { key: "f", metaKey: true });
  return { ...hook, getSearchText, renders, type, openFind };
}

describe("useAgentChatFind: when matches are computed", () => {
  test("the first character renders the input before any row is read", () => {
    const items = rows(200);
    const { renders, result, type, openFind } = setup(items);
    openFind();
    renders.length = 0;

    type("n");

    const first = renders.find((render) => render.query === "n")!;
    expect(first.searchQuery).toBe("");
    expect(first.matches).toEqual([]);
    expect(first.textsReadSoFar).toBe(0);

    expect(result.current.searchQuery).toBe("n");
    expect(result.current.matches).toEqual(findAgentChatMatches(items.map(textOf), "n"));
    expect(result.current.matches).toHaveLength(200);
  });

  test("opening the bar reads the rows in idle time, and typing then reads none", () => {
    const items = rows(300);
    const { getSearchText, result, type, openFind } = setup(items);
    openFind();
    expect(getSearchText).toHaveBeenCalledTimes(0);

    act(() => {
      runIdle();
    });
    expect(getSearchText).toHaveBeenCalledTimes(300);

    type("needle 12");
    expect(getSearchText).toHaveBeenCalledTimes(300);
    expect(result.current.matches).toEqual(findAgentChatMatches(items.map(textOf), "needle 12"));
    expect(result.current.matches.map((match) => match.itemIndex)).toEqual([
      12, 120, 121, 122, 123, 124, 125, 126, 127, 128, 129,
    ]);
  });

  test("closing the bar before idle time stops the warm-up", () => {
    const { getSearchText, result, openFind } = setup(rows(50));
    openFind();
    expect(idleQueue.size).toBe(1);
    act(() => result.current.onClose());
    expect(idleQueue.size).toBe(0);
    expect(getSearchText).toHaveBeenCalledTimes(0);
  });
});

describe("AgentChatSearchIndex.prepare", () => {
  test("yields where it is told to and resumes there", () => {
    const index = new AgentChatSearchIndex<Row>();
    const items = rows(10);
    const getSearchText = mock(textOf);
    let budget = 4;
    const shouldYield = () => budget-- <= 0;

    expect(index.prepare(items, getSearchText, 0, shouldYield)).toBe(5);
    expect(getSearchText).toHaveBeenCalledTimes(5);
    budget = 100;
    expect(index.prepare(items, getSearchText, 5, shouldYield)).toBeNull();
    expect(getSearchText).toHaveBeenCalledTimes(10);

    // What it read is what `texts` would have read.
    expect(index.texts(items, getSearchText, 0)).toEqual(items.map(textOf));
    expect(getSearchText).toHaveBeenCalledTimes(10);
  });

  test("leaves rows with an artifact part to texts, which tracks their bodies", () => {
    const index = new AgentChatSearchIndex<Row>();
    const items: Row[] = [
      { id: "a", parts: [{ type: "text", content: "plain" }] },
      { id: "b", parts: [{ type: "artifact", content: "card" }] },
    ];
    const getSearchText = mock(textOf);
    expect(index.prepare(items, getSearchText, 0, () => false)).toBeNull();
    expect(getSearchText.mock.calls.map(([item]) => item.id)).toEqual(["a"]);
    expect(index.texts(items, getSearchText, 0)).toEqual(["plain", "card"]);
    expect(getSearchText.mock.calls.map(([item]) => item.id)).toEqual(["a", "b"]);
  });
});
