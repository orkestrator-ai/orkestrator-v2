import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createRef, useState, type RefObject } from "react";
import type { VirtuosoHandle } from "react-virtuoso";
import { findPreviousNativeMessage } from "@/lib/chat/native-message-adapters";
import type { NativeMessage } from "@/lib/chat/native-message-types";
import { MAX_TRANSCRIPT_ANNOTATIONS } from "@/lib/chat/transcript-annotations";

// Capture the props passed to Virtuoso so we can assert on them
let lastVirtuosoProps: Record<string, any> = {};
let renderedItemIndexes: Set<number> | null = null;

mock.module("react-virtuoso", () => ({
  Virtuoso: (props: any) => {
    lastVirtuosoProps = props;
    const { data, itemContent, components, context } = props;
    // Like Virtuoso, rendered indices include `firstItemIndex`.
    const base: number = props.firstItemIndex ?? 0;

    // Render EmptyPlaceholder when data is empty
    if (data.length === 0 && components?.EmptyPlaceholder) {
      const Empty = components.EmptyPlaceholder;
      return (
        <div data-testid="virtuoso-mock">
          <Empty context={context} />
        </div>
      );
    }

    // Render items + footer
    return (
      <div data-testid="virtuoso-mock">
        {data.map((item: any, index: number) =>
          !renderedItemIndexes || renderedItemIndexes.has(index) ? (
            <div key={index} data-testid={`virtuoso-item-${index}`}>
              {itemContent(base + index, item)}
            </div>
          ) : null,
        )}
        {components?.Footer && (
          <div data-testid="virtuoso-footer">
            {(() => {
              const Footer = components.Footer;
              return <Footer context={context} />;
            })()}
          </div>
        )}
      </div>
    );
  },
}));

// The module memoizes Virtuoso at import time, so install its mock first.
const { VirtualizedMessageList } = await import("@/components/chat/VirtualizedMessageList");

interface TestMessage {
  id: string;
  text: string;
}

class TestHighlight {
  readonly ranges: Range[];

  constructor(...ranges: Range[]) {
    this.ranges = ranges;
  }
}

const originalHighlight = globalThis.Highlight;
const originalCSS = globalThis.CSS;
const originalRequestAnimationFrame = globalThis.requestAnimationFrame;
const originalCancelAnimationFrame = globalThis.cancelAnimationFrame;
const cssHighlights = new Map<string, TestHighlight>();

function installHighlightApi() {
  cssHighlights.clear();
  Object.defineProperty(globalThis, "CSS", {
    configurable: true,
    value: { highlights: cssHighlights },
  });
  Object.defineProperty(globalThis, "Highlight", {
    configurable: true,
    value: TestHighlight,
    writable: true,
  });
  globalThis.requestAnimationFrame = ((callback: FrameRequestCallback) => {
    callback(0);
    return 1;
  }) as typeof requestAnimationFrame;
  globalThis.cancelAnimationFrame = (() => {}) as typeof cancelAnimationFrame;
}

function makeScrollProps() {
  return {
    followOutput: (_atBottom: boolean) => "auto" as const,
    atBottomStateChange: () => {},
    atBottomThreshold: 50,
    restoreStateFrom: undefined,
  };
}

function selectText(
  textNode: Node,
  endOffset: number,
  getRect: () => DOMRect = () => new DOMRect(120, 180, 64, 20),
): Range {
  const range = document.createRange();
  range.setStart(textNode, 0);
  range.setEnd(textNode, endOffset);
  Object.defineProperty(range, "getBoundingClientRect", {
    configurable: true,
    value: getRect,
  });
  const selection = window.getSelection()!;
  act(() => {
    selection.removeAllRanges();
    selection.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
  });
  return range;
}

describe("VirtualizedMessageList", () => {
  beforeEach(() => {
    cleanup();
    lastVirtuosoProps = {};
    renderedItemIndexes = null;
    installHighlightApi();
  });

  afterEach(() => {
    cleanup();
    Object.defineProperty(globalThis, "CSS", {
      configurable: true,
      value: originalCSS,
      writable: true,
    });
    Object.defineProperty(globalThis, "Highlight", {
      configurable: true,
      value: originalHighlight,
      writable: true,
    });
    globalThis.requestAnimationFrame = originalRequestAnimationFrame;
    globalThis.cancelAnimationFrame = originalCancelAnimationFrame;
  });

  test("renders messages via itemContent", () => {
    const messages: TestMessage[] = [
      { id: "1", text: "Hello" },
      { id: "2", text: "World" },
    ];

    render(
      <VirtualizedMessageList
        messages={messages}
        computeItemKey={(_i, msg) => msg.id}
        renderMessage={(_i, msg, _prev) => <span>{msg.text}</span>}
        scrollProps={makeScrollProps()}
        virtuosoRef={createRef<VirtuosoHandle>()}
      />,
    );

    expect(screen.getByText("Hello")).toBeTruthy();
    expect(screen.getByText("World")).toBeTruthy();
  });

  test("offers selected transcript text as an annotation and opens its comment editor", () => {
    const added: string[] = [];
    function AnnotationHarness() {
      const [annotations, setAnnotations] = useState<
        Array<{ id: string; text: string; comment: string }>
      >([]);
      return (
        <VirtualizedMessageList
          messages={[{ id: "1", text: "Removed the coloured rail" }]}
          computeItemKey={(_i, message) => message.id}
          renderMessage={(_i, message) => <span>{message.text}</span>}
          annotation={{
            enabled: true,
            annotations,
            onAdd: (text) => {
              added.push(text);
              const annotation = { id: "annotation-1", text, comment: "" };
              setAnnotations([annotation]);
              return annotation;
            },
            onUpdateComment: (id, comment) =>
              setAnnotations((current) =>
                current.map((annotation) =>
                  annotation.id === id ? { ...annotation, comment } : annotation,
                ),
              ),
          }}
          scrollProps={makeScrollProps()}
          virtuosoRef={createRef<VirtuosoHandle>()}
        />
      );
    }

    render(<AnnotationHarness />);
    const textNode = screen.getByText("Removed the coloured rail").firstChild!;
    selectText(textNode, "Removed".length);

    const addButton = screen.getByRole("button", { name: "Add to chat" });
    fireEvent.click(addButton);
    fireEvent.click(addButton);

    expect(added).toEqual(["Removed"]);
    expect(screen.getByRole("dialog", { name: "Comment on transcript annotation 1" })).toBeTruthy();
    const comment = screen.getByRole("textbox", { name: "Optional comment for annotation 1" });
    fireEvent.change(comment, { target: { value: "Keep this change" } });
    expect((comment as HTMLTextAreaElement).value).toBe("Keep this change");
  });

  test("delegates a full annotation list to the controller for visible cap feedback", () => {
    const added: string[] = [];
    render(
      <VirtualizedMessageList
        messages={[{ id: "1", text: "One more reference" }]}
        computeItemKey={(_i, message) => message.id}
        renderMessage={(_i, message) => <span>{message.text}</span>}
        annotation={{
          enabled: true,
          annotations: Array.from({ length: MAX_TRANSCRIPT_ANNOTATIONS }, (_, index) => ({
            id: String(index),
            text: `reference-${index}`,
            comment: "",
          })),
          onAdd: (text) => {
            added.push(text);
            return null;
          },
          onUpdateComment: () => {},
        }}
        scrollProps={makeScrollProps()}
        virtuosoRef={createRef<VirtuosoHandle>()}
      />,
    );

    selectText(screen.getByText("One more reference").firstChild!, "One more".length);
    fireEvent.click(screen.getByRole("button", { name: "Add to chat" }));

    expect(added).toEqual(["One more"]);
    expect(screen.queryByRole("button", { name: "Add to chat" }) === null).toBe(true);
  });

  test("rejects selections outside transcript rows and ignored subtrees", () => {
    render(
      <VirtualizedMessageList
        messages={[{ id: "1", text: "Ignored text" }]}
        computeItemKey={(_i, message) => message.id}
        renderMessage={(_i, message) => (
          <span data-transcript-selection-ignore>{message.text}</span>
        )}
        annotation={{
          enabled: true,
          annotations: [],
          onAdd: () => null,
          onUpdateComment: () => {},
        }}
        scrollProps={makeScrollProps()}
        virtuosoRef={createRef<VirtuosoHandle>()}
      />,
    );

    const outside = document.createElement("span");
    outside.textContent = "Outside text";
    document.body.append(outside);
    selectText(outside.firstChild!, "Outside".length);
    expect(screen.queryByRole("button", { name: "Add to chat" }) === null).toBe(true);

    selectText(screen.getByText("Ignored text").firstChild!, "Ignored".length);
    expect(screen.queryByRole("button", { name: "Add to chat" }) === null).toBe(true);
    outside.remove();
  });

  test("clears pending and active anchors when annotation interaction is disabled", () => {
    const annotation = { id: "annotation-1", text: "Selected text", comment: "" };
    const renderList = (enabled: boolean) => (
      <VirtualizedMessageList
        messages={[{ id: "1", text: "Selected text" }]}
        computeItemKey={(_i, message) => message.id}
        renderMessage={(_i, message) => <span>{message.text}</span>}
        annotation={{
          enabled,
          annotations: [annotation],
          onAdd: () => annotation,
          onUpdateComment: () => {},
        }}
        scrollProps={makeScrollProps()}
        virtuosoRef={createRef<VirtuosoHandle>()}
      />
    );
    const view = render(renderList(true));
    const textNode = screen.getByText("Selected text").firstChild!;

    selectText(textNode, "Selected".length);
    expect(screen.getByRole("button", { name: "Add to chat" })).toBeTruthy();
    view.rerender(renderList(false));
    expect(screen.queryByRole("button", { name: "Add to chat" }) === null).toBe(true);

    view.rerender(renderList(true));
    selectText(screen.getByText("Selected text").firstChild!, "Selected".length);
    fireEvent.click(screen.getByRole("button", { name: "Add to chat" }));
    expect(screen.getByRole("dialog", { name: "Comment on transcript annotation 1" })).toBeTruthy();
    view.rerender(renderList(false));
    expect(
      screen.queryByRole("dialog", { name: "Comment on transcript annotation 1" }) === null,
    ).toBe(true);
    expect(cssHighlights.size).toBe(0);
  });

  test("keeps the pending Add to chat action anchored while scrolling", () => {
    render(
      <VirtualizedMessageList
        messages={[{ id: "1", text: "Track this selection" }]}
        computeItemKey={(_i, message) => message.id}
        renderMessage={(_i, message) => <span>{message.text}</span>}
        annotation={{
          enabled: true,
          annotations: [],
          onAdd: () => null,
          onUpdateComment: () => {},
        }}
        scrollProps={makeScrollProps()}
        virtuosoRef={createRef<VirtuosoHandle>()}
      />,
    );
    let top = 180;
    const rangePrototype = Object.getPrototypeOf(document.createRange()) as Range;
    const originalGetBoundingClientRect = rangePrototype.getBoundingClientRect;
    rangePrototype.getBoundingClientRect = () => new DOMRect(120, top, 64, 20);
    try {
      selectText(
        screen.getByText("Track this selection").firstChild!,
        "Track".length,
        () => new DOMRect(120, top, 64, 20),
      );
      expect(screen.getByRole("button", { name: "Add to chat" }).style.top).toBe("172px");

      top = 260;
      fireEvent.scroll(screen.getByTestId("virtuoso-mock"));
      expect(screen.getByRole("button", { name: "Add to chat" }).style.top).toBe("252px");
    } finally {
      rangePrototype.getBoundingClientRect = originalGetBoundingClientRect;
    }
  });

  test("passes previous message to renderMessage", () => {
    const messages: TestMessage[] = [
      { id: "1", text: "First" },
      { id: "2", text: "Second" },
    ];
    const prevMessages: (TestMessage | null)[] = [];

    render(
      <VirtualizedMessageList
        messages={messages}
        computeItemKey={(_i, msg) => msg.id}
        renderMessage={(_i, msg, prev) => {
          prevMessages.push(prev);
          return <span>{msg.text}</span>;
        }}
        scrollProps={makeScrollProps()}
        virtuosoRef={createRef<VirtuosoHandle>()}
      />,
    );

    expect(prevMessages[0]).toBeNull();
    expect(prevMessages[1]).toEqual({ id: "1", text: "First" });
  });

  test("hands renderMessage the resolver's predecessor instead of the raw neighbor", () => {
    const makeMessage = (
      id: string,
      role: "user" | "assistant",
      content: string,
    ): NativeMessage => ({
      id,
      role,
      content,
      createdAt: "2026-03-21T10:00:00.000Z",
      parts: role === "assistant" && content ? [{ type: "text", content }] : [],
    });
    const messages = [
      makeMessage("user-1", "user", "Question"),
      makeMessage("assistant-empty", "assistant", ""),
      makeMessage("assistant-content", "assistant", "Answer"),
    ];
    const prevMessages: (NativeMessage | null)[] = [];

    render(
      <VirtualizedMessageList
        messages={messages}
        computeItemKey={(_i, msg) => msg.id}
        resolvePreviousMessage={findPreviousNativeMessage}
        renderMessage={(_i, msg, prev) => {
          prevMessages.push(prev);
          return <span>{msg.id}</span>;
        }}
        scrollProps={makeScrollProps()}
        virtuosoRef={createRef<VirtuosoHandle>()}
      />,
    );

    // The empty placeholder is skipped: content still anchors on the user.
    expect(prevMessages[0]).toBeNull();
    expect(prevMessages[1]).toBe(messages[0]);
    expect(prevMessages[2]).toBe(messages[0]);
  });

  test("calls the resolver with the full list and the item index", () => {
    const messages: TestMessage[] = [
      { id: "1", text: "First" },
      { id: "2", text: "Second" },
    ];
    const resolve = mock((_messages: readonly TestMessage[], _index: number) => null);

    render(
      <VirtualizedMessageList
        messages={messages}
        computeItemKey={(_i, msg) => msg.id}
        resolvePreviousMessage={resolve}
        renderMessage={(_i, msg) => <span>{msg.text}</span>}
        scrollProps={makeScrollProps()}
        virtuosoRef={createRef<VirtuosoHandle>()}
      />,
    );

    expect(resolve).toHaveBeenCalledTimes(2);
    expect(resolve.mock.calls[0]).toEqual([messages, 0]);
    expect(resolve.mock.calls[1]).toEqual([messages, 1]);
  });

  test("honours a resolver that returns null past the first item", () => {
    const messages: TestMessage[] = [
      { id: "1", text: "First" },
      { id: "2", text: "Second" },
    ];
    const prevMessages: (TestMessage | null)[] = [];

    render(
      <VirtualizedMessageList
        messages={messages}
        computeItemKey={(_i, msg) => msg.id}
        resolvePreviousMessage={() => null}
        renderMessage={(_i, msg, prev) => {
          prevMessages.push(prev);
          return <span>{msg.text}</span>;
        }}
        scrollProps={makeScrollProps()}
        virtuosoRef={createRef<VirtuosoHandle>()}
      />,
    );

    // The default would have handed index 1 its neighbour; the resolver wins.
    expect(prevMessages).toEqual([null, null]);
  });

  test("renders EmptyPlaceholder when messages array is empty", () => {
    render(
      <VirtualizedMessageList
        messages={[]}
        computeItemKey={(_i, msg) => (msg as any).id}
        renderMessage={() => <span>should not render</span>}
        emptyState={<p>No messages yet</p>}
        scrollProps={makeScrollProps()}
        virtuosoRef={createRef<VirtuosoHandle>()}
      />,
    );

    expect(screen.getByText("No messages yet")).toBeTruthy();
    expect(screen.queryByText("should not render") === null).toBe(true);
  });

  test("does not render EmptyPlaceholder when messages exist", () => {
    const messages: TestMessage[] = [{ id: "1", text: "Hi" }];

    render(
      <VirtualizedMessageList
        messages={messages}
        computeItemKey={(_i, msg) => msg.id}
        renderMessage={(_i, msg) => <span>{msg.text}</span>}
        emptyState={<p>No messages yet</p>}
        scrollProps={makeScrollProps()}
        virtuosoRef={createRef<VirtuosoHandle>()}
      />,
    );

    expect(screen.queryByText("No messages yet") === null).toBe(true);
    expect(screen.getByText("Hi")).toBeTruthy();
  });

  test("renders footer content", () => {
    const messages: TestMessage[] = [{ id: "1", text: "Hi" }];

    render(
      <VirtualizedMessageList
        messages={messages}
        computeItemKey={(_i, msg) => msg.id}
        renderMessage={(_i, msg) => <span>{msg.text}</span>}
        footer={<div>Loading...</div>}
        scrollProps={makeScrollProps()}
        virtuosoRef={createRef<VirtuosoHandle>()}
      />,
    );

    expect(screen.getByText("Loading...")).toBeTruthy();
  });

  test("does not render footer when not provided", () => {
    const messages: TestMessage[] = [{ id: "1", text: "Hi" }];

    render(
      <VirtualizedMessageList
        messages={messages}
        computeItemKey={(_i, msg) => msg.id}
        renderMessage={(_i, msg) => <span>{msg.text}</span>}
        scrollProps={makeScrollProps()}
        virtuosoRef={createRef<VirtuosoHandle>()}
      />,
    );

    expect(screen.queryByTestId("virtuoso-footer") === null).toBe(true);
  });

  test("passes scroll props through to Virtuoso", () => {
    const followOutput = (atBottom: boolean) => (atBottom ? ("auto" as const) : false);
    const atBottomStateChange = () => {};
    const totalListHeightChanged = () => {};
    const restoreState = { ranges: [], scrollTop: 100 } as any;

    render(
      <VirtualizedMessageList
        messages={[]}
        computeItemKey={(_i, msg) => (msg as any).id}
        renderMessage={() => null}
        scrollProps={{
          followOutput,
          atBottomStateChange,
          atBottomThreshold: 75,
          totalListHeightChanged,
          restoreStateFrom: restoreState,
        }}
        virtuosoRef={createRef<VirtuosoHandle>()}
      />,
    );

    expect(lastVirtuosoProps.followOutput).toBe(followOutput);
    expect(lastVirtuosoProps.atBottomStateChange).toBe(atBottomStateChange);
    expect(lastVirtuosoProps.atBottomThreshold).toBe(75);
    expect(lastVirtuosoProps.totalListHeightChanged).toBe(totalListHeightChanged);
    expect(lastVirtuosoProps.restoreStateFrom).toBe(restoreState);
  });

  test("passes scrollerRef through to Virtuoso", () => {
    // The only scroll prop the pass-through test above omits; the scroll
    // container is what the find feature and the jump-to-bottom control need.
    const received: unknown[] = [];
    const scrollerRef = (element: unknown) => received.push(element);

    render(
      <VirtualizedMessageList
        messages={[]}
        computeItemKey={(_i, msg) => (msg as any).id}
        renderMessage={() => null}
        scrollProps={{ ...makeScrollProps(), scrollerRef }}
        virtuosoRef={createRef<VirtuosoHandle>()}
      />,
    );

    // Forwarded, after naming the element as the transcript's own scroller.
    const element = document.createElement("div");
    lastVirtuosoProps.scrollerRef(element);
    expect(received).toEqual([element]);
    expect(element.getAttribute("data-transcript-scroller")).toBe("true");
  });

  test("passes computeItemKey through to Virtuoso", () => {
    const computeItemKey = (_i: number, msg: TestMessage) => msg.id;

    render(
      <VirtualizedMessageList
        messages={[{ id: "1", text: "Hi" }]}
        computeItemKey={computeItemKey}
        renderMessage={(_i, msg) => <span>{msg.text}</span>}
        scrollProps={makeScrollProps()}
        virtuosoRef={createRef<VirtuosoHandle>()}
      />,
    );

    // Virtuoso passes absolute indices (offset by firstItemIndex); the list
    // hands callers the local index.
    const seen: number[] = [];
    const key = lastVirtuosoProps.computeItemKey as (index: number, msg: TestMessage) => string;
    expect(typeof lastVirtuosoProps.firstItemIndex).toBe("number");
    expect(key(lastVirtuosoProps.firstItemIndex, { id: "1", text: "Hi" })).toBe("1");
    const spy = (index: number, msg: TestMessage) => {
      seen.push(index);
      return computeItemKey(index, msg);
    };
    cleanup();
    render(
      <VirtualizedMessageList
        messages={[{ id: "1", text: "Hi" }]}
        computeItemKey={spy}
        renderMessage={(_i, msg) => <span>{msg.text}</span>}
        scrollProps={makeScrollProps()}
        virtuosoRef={createRef<VirtuosoHandle>()}
      />,
    );
    expect(seen.every((index) => index === 0)).toBe(true);
  });

  test("sets the transcript estimate and overscan", () => {
    render(
      <VirtualizedMessageList
        messages={[]}
        computeItemKey={(_i, msg) => (msg as any).id}
        renderMessage={() => null}
        scrollProps={makeScrollProps()}
        virtuosoRef={createRef<VirtuosoHandle>()}
      />,
    );

    expect(lastVirtuosoProps.defaultItemHeight).toBe(320);
    expect(lastVirtuosoProps.increaseViewportBy).toEqual({
      top: 400,
      bottom: 200,
    });
  });

  test("components identity stays stable when footer content changes", () => {
    const ref = createRef<VirtuosoHandle>();
    const { rerender } = render(
      <VirtualizedMessageList
        messages={[{ id: "1", text: "Hi" }]}
        computeItemKey={(_i, msg) => (msg as any).id}
        renderMessage={(_i, msg) => <span>{(msg as any).text}</span>}
        footer={<div>Footer v1</div>}
        scrollProps={makeScrollProps()}
        virtuosoRef={ref}
      />,
    );

    const firstComponents = lastVirtuosoProps.components;

    rerender(
      <VirtualizedMessageList
        messages={[{ id: "1", text: "Hi" }]}
        computeItemKey={(_i, msg) => (msg as any).id}
        renderMessage={(_i, msg) => <span>{(msg as any).text}</span>}
        footer={<div>Footer v2</div>}
        scrollProps={makeScrollProps()}
        virtuosoRef={ref}
      />,
    );

    // Components object identity must not change when only footer content changes,
    // because a new identity causes Virtuoso to unmount/remount children.
    expect(lastVirtuosoProps.components).toBe(firstComponents);
    // But context should update so the new content renders
    expect(lastVirtuosoProps.context.footer).toBeTruthy();
  });

  test("components identity changes when footer presence toggles", () => {
    const ref = createRef<VirtuosoHandle>();
    const { rerender } = render(
      <VirtualizedMessageList
        messages={[{ id: "1", text: "Hi" }]}
        computeItemKey={(_i, msg) => (msg as any).id}
        renderMessage={(_i, msg) => <span>{(msg as any).text}</span>}
        footer={<div>Footer</div>}
        scrollProps={makeScrollProps()}
        virtuosoRef={ref}
      />,
    );

    const firstComponents = lastVirtuosoProps.components;
    expect(firstComponents.Footer).toBeDefined();

    rerender(
      <VirtualizedMessageList
        messages={[{ id: "1", text: "Hi" }]}
        computeItemKey={(_i, msg) => (msg as any).id}
        renderMessage={(_i, msg) => <span>{(msg as any).text}</span>}
        scrollProps={makeScrollProps()}
        virtuosoRef={ref}
      />,
    );

    // Components object should change because footer presence toggled
    expect(lastVirtuosoProps.components).not.toBe(firstComponents);
    expect(lastVirtuosoProps.components.Footer).toBeUndefined();
  });

  test("context updates when footer or emptyState content changes", () => {
    const ref = createRef<VirtuosoHandle>();
    const { rerender } = render(
      <VirtualizedMessageList
        messages={[{ id: "1", text: "Hi" }]}
        computeItemKey={(_i, msg) => (msg as any).id}
        renderMessage={(_i, msg) => <span>{(msg as any).text}</span>}
        footer={<div>Footer v1</div>}
        emptyState={<p>Empty v1</p>}
        scrollProps={makeScrollProps()}
        virtuosoRef={ref}
      />,
    );

    const firstContext = lastVirtuosoProps.context;

    rerender(
      <VirtualizedMessageList
        messages={[{ id: "1", text: "Hi" }]}
        computeItemKey={(_i, msg) => (msg as any).id}
        renderMessage={(_i, msg) => <span>{(msg as any).text}</span>}
        footer={<div>Footer v2</div>}
        emptyState={<p>Empty v1</p>}
        scrollProps={makeScrollProps()}
        virtuosoRef={ref}
      />,
    );

    // Context should update so Virtuoso renders new footer content
    expect(lastVirtuosoProps.context).not.toBe(firstContext);
  });

  test("footer renders nothing when context has no footer", () => {
    // Render with no footer and no emptyState — the components object
    // should not include Footer or EmptyPlaceholder at all.
    render(
      <VirtualizedMessageList
        messages={[{ id: "1", text: "Hi" }]}
        computeItemKey={(_i, msg) => (msg as any).id}
        renderMessage={(_i, msg) => <span>{(msg as any).text}</span>}
        scrollProps={makeScrollProps()}
        virtuosoRef={createRef<VirtuosoHandle>()}
      />,
    );

    expect(lastVirtuosoProps.components.Footer).toBeUndefined();
    expect(lastVirtuosoProps.components.EmptyPlaceholder).toBeUndefined();
    expect(screen.queryByTestId("virtuoso-footer") === null).toBe(true);
  });

  test("opens find, counts the full list, and centers the current row", () => {
    const scrollToIndex = mock(() => {});
    const virtuosoRef = {
      current: { scrollToIndex },
    } as unknown as RefObject<VirtuosoHandle>;
    const messages = [
      { id: "1", text: "first needle" },
      { id: "2", text: "second needle" },
    ];

    render(
      <VirtualizedMessageList
        messages={messages}
        computeItemKey={(_index, message) => message.id}
        renderMessage={(_index, message) => (
          <span data-agent-chat-search-content="true">{message.text}</span>
        )}
        scrollProps={makeScrollProps()}
        virtuosoRef={virtuosoRef}
        find={{ isActive: true, getSearchText: (message) => message.text }}
      />,
    );

    fireEvent.keyDown(document, { key: "f", metaKey: true });
    fireEvent.change(screen.getByRole("textbox", { name: "Find in chat" }), {
      target: { value: "needle" },
    });

    expect(screen.getByText("1 of 2")).toBeTruthy();
    expect(scrollToIndex).toHaveBeenLastCalledWith({
      index: 0,
      align: "center",
      behavior: "auto",
    });
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Find in chat" }), {
      key: "Enter",
    });
    expect(scrollToIndex).toHaveBeenLastCalledWith({
      index: 1,
      align: "center",
      behavior: "auto",
    });
    expect(
      screen.getByText("second needle").closest("[data-chat-message-index]")?.className,
    ).toContain("outline");
  });

  test("highlights only searchable content and spans fragmented text nodes", () => {
    render(
      <VirtualizedMessageList
        messages={[{ id: "1", text: "Can you help?" }]}
        computeItemKey={(_index, message) => message.id}
        renderMessage={() => (
          <div>
            <span className="sr-only">You</span>
            <div data-agent-chat-search-content="true">
              <strong>Can</strong>
              {" you help?"}
            </div>
          </div>
        )}
        scrollProps={makeScrollProps()}
        virtuosoRef={createRef<VirtuosoHandle>()}
        find={{ isActive: true, getSearchText: (message) => message.text }}
      />,
    );

    fireEvent.keyDown(document, { key: "f", ctrlKey: true });
    const input = screen.getByRole("textbox", { name: "Find in chat" });
    fireEvent.change(input, { target: { value: "you" } });

    const current = Array.from(cssHighlights.entries()).find(([name]) =>
      name.includes("agent-chat-find-current"),
    )?.[1];
    expect(current?.ranges).toHaveLength(1);
    expect(current?.ranges[0]?.toString()).toBe("you");

    fireEvent.change(input, { target: { value: "Can you" } });
    const fragmented = Array.from(cssHighlights.entries()).find(([name]) =>
      name.includes("agent-chat-find-current"),
    )?.[1];
    expect(fragmented?.ranges[0]?.toString()).toBe("Can you");
  });

  test("uses Unicode-safe DOM offsets", () => {
    render(
      <VirtualizedMessageList
        messages={[{ id: "1", text: "İx" }]}
        computeItemKey={(_index, message) => message.id}
        renderMessage={(index, message) => (
          <span data-agent-chat-search-content={index}>{message.text}</span>
        )}
        scrollProps={makeScrollProps()}
        virtuosoRef={createRef<VirtuosoHandle>()}
        find={{ isActive: true, getSearchText: (message) => message.text }}
      />,
    );

    fireEvent.keyDown(document, { key: "f", metaKey: true });
    fireEvent.change(screen.getByRole("textbox", { name: "Find in chat" }), {
      target: { value: "x" },
    });

    const current = Array.from(cssHighlights.entries()).find(([name]) =>
      name.includes("agent-chat-find-current"),
    )?.[1];
    expect(current?.ranges[0]?.toString()).toBe("x");
  });

  test("keeps each mounted list's highlight registry entries isolated", () => {
    const activeMessages = [{ id: "active", text: "needle" }];
    const firstInactiveMessages = [{ id: "inactive", text: "background" }];
    const secondInactiveMessages = [{ id: "inactive", text: "background update" }];
    const renderLists = (inactiveMessages: TestMessage[]) => (
      <>
        <VirtualizedMessageList
          messages={activeMessages}
          computeItemKey={(_index, message) => message.id}
          renderMessage={(_index, message) => (
            <span data-agent-chat-search-content="true">{message.text}</span>
          )}
          scrollProps={makeScrollProps()}
          virtuosoRef={createRef<VirtuosoHandle>()}
          find={{ isActive: true, getSearchText: (message) => message.text }}
        />
        <VirtualizedMessageList
          messages={inactiveMessages}
          computeItemKey={(_index, message) => message.id}
          renderMessage={(_index, message) => (
            <span data-agent-chat-search-content="true">{message.text}</span>
          )}
          scrollProps={makeScrollProps()}
          virtuosoRef={createRef<VirtuosoHandle>()}
          find={{ isActive: false, getSearchText: (message) => message.text }}
        />
      </>
    );
    const view = render(renderLists(firstInactiveMessages));

    fireEvent.keyDown(document, { key: "f", metaKey: true });
    fireEvent.change(screen.getByRole("textbox", { name: "Find in chat" }), {
      target: { value: "needle" },
    });
    const activeKeys = Array.from(cssHighlights.keys());
    expect(activeKeys).toHaveLength(2);

    view.rerender(renderLists(secondInactiveMessages));
    expect(Array.from(cssHighlights.keys())).toEqual(activeKeys);

    fireEvent.keyDown(document, { key: "Escape" });
    expect(cssHighlights.size).toBe(0);
  });

  test("cleans up only its own highlights on deactivation and unmount", () => {
    const messages = [{ id: "1", text: "needle" }];
    const renderList = (isActive: boolean) => (
      <VirtualizedMessageList
        messages={messages}
        computeItemKey={(_index, message) => message.id}
        renderMessage={(_index, message) => (
          <span data-agent-chat-search-content="true">{message.text}</span>
        )}
        scrollProps={makeScrollProps()}
        virtuosoRef={createRef<VirtuosoHandle>()}
        find={{ isActive, getSearchText: (message) => message.text }}
      />
    );
    const view = render(renderList(true));

    fireEvent.keyDown(document, { key: "f", metaKey: true });
    fireEvent.change(screen.getByRole("textbox", { name: "Find in chat" }), {
      target: { value: "needle" },
    });
    expect(cssHighlights.size).toBe(2);

    view.rerender(renderList(false));
    expect(cssHighlights.size).toBe(0);
    view.rerender(renderList(true));
    expect(cssHighlights.size).toBe(2);

    view.unmount();
    expect(cssHighlights.size).toBe(0);
  });

  test("retains count and navigation when CSS Highlights are unsupported", () => {
    Object.defineProperty(globalThis, "CSS", {
      configurable: true,
      value: {},
    });
    globalThis.Highlight = undefined as unknown as typeof Highlight;
    const scrollToIndex = mock(() => {});

    render(
      <VirtualizedMessageList
        messages={[{ id: "1", text: "needle" }]}
        computeItemKey={(_index, message) => message.id}
        renderMessage={(_index, message) => <span>{message.text}</span>}
        scrollProps={makeScrollProps()}
        virtuosoRef={
          {
            current: { scrollToIndex },
          } as unknown as RefObject<VirtuosoHandle>
        }
        find={{ isActive: true, getSearchText: (message) => message.text }}
      />,
    );

    fireEvent.keyDown(document, { key: "f", ctrlKey: true });
    fireEvent.change(screen.getByRole("textbox", { name: "Find in chat" }), {
      target: { value: "needle" },
    });
    expect(screen.getByText("1 of 1")).toBeTruthy();
    expect(scrollToIndex).toHaveBeenCalled();
  });

  test("cycles matches in both directions and wraps at each end", () => {
    // Only the forward control was exercised; `onPrevious` wraps from the first
    // match to the last, which is the branch a stale index would break.
    render(
      <VirtualizedMessageList
        messages={[
          { id: "1", text: "needle one" },
          { id: "2", text: "needle two" },
        ]}
        computeItemKey={(_index, message) => message.id}
        renderMessage={(_index, message) => <span>{message.text}</span>}
        scrollProps={makeScrollProps()}
        virtuosoRef={
          {
            current: { scrollToIndex: mock(() => {}) },
          } as unknown as RefObject<VirtuosoHandle>
        }
        find={{ isActive: true, getSearchText: (message) => message.text }}
      />,
    );

    fireEvent.keyDown(document, { key: "f", metaKey: true });
    fireEvent.change(screen.getByRole("textbox", { name: "Find in chat" }), {
      target: { value: "needle" },
    });
    expect(screen.getByText("1 of 2")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Next match" }));
    expect(screen.getByText("2 of 2")).toBeTruthy();

    // Forward from the last match wraps to the first.
    fireEvent.click(screen.getByRole("button", { name: "Next match" }));
    expect(screen.getByText("1 of 2")).toBeTruthy();

    // Backward from the first match wraps to the last.
    fireEvent.click(screen.getByRole("button", { name: "Previous match" }));
    expect(screen.getByText("2 of 2")).toBeTruthy();
  });

  test("bounds materialization retries when the current row is still unmounted", () => {
    renderedItemIndexes = new Set([0]);
    const paintFrames: FrameRequestCallback[] = [];
    const runHighlightFrame = (callback: FrameRequestCallback) => {
      highlightFrames += 1;
      callback(highlightFrames);
      return highlightFrames;
    };
    let highlightFrames = 0;

    render(
      <VirtualizedMessageList
        messages={[
          { id: "1", text: "first" },
          { id: "2", text: "needle" },
        ]}
        computeItemKey={(_index, message) => message.id}
        renderMessage={(_index, message) => (
          <span data-agent-chat-search-content="true">{message.text}</span>
        )}
        scrollProps={makeScrollProps()}
        virtuosoRef={
          {
            current: { scrollToIndex: mock(() => {}) },
          } as unknown as RefObject<VirtuosoHandle>
        }
        find={{ isActive: true, getSearchText: (message) => message.text }}
      />,
    );

    fireEvent.keyDown(document, { key: "f", metaKey: true });
    globalThis.requestAnimationFrame = (callback) => paintFrames.push(callback);
    fireEvent.change(screen.getByRole("textbox", { name: "Find in chat" }), {
      target: { value: "needle" },
    });
    expect(paintFrames).toHaveLength(1);
    act(() => paintFrames.shift()!(0));
    expect(paintFrames).toHaveLength(1);

    // The next frame releases the search. Count only its highlight work.
    globalThis.requestAnimationFrame = runHighlightFrame;
    act(() => paintFrames.shift()!(0));
    expect(highlightFrames).toBeGreaterThan(0);
    expect(highlightFrames).toBeLessThanOrEqual(6);
  });
});
