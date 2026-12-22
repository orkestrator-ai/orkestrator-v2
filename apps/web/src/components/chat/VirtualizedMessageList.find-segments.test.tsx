import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { createRef, useContext, type ReactNode } from "react";
import * as realVirtuoso from "react-virtuoso";
import { setHighlightBackend } from "@/lib/chat/highlighter/client";
import {
  setMermaidRenderer,
  setMermaidSvgSanitizer,
} from "@/lib/chat/rich-markdown/mermaid-render";
import { richBlockViewKey } from "@/lib/chat/rich-identity";
import { richRenderScheduler } from "@/lib/chat/rich-render-cache";
import { withSearchProjection } from "@/lib/chat/rich-markdown/search-segments";
import type { NativeMessage as NativeMessageType } from "@/lib/chat/native-message-types";
import { useRichContentViewStore } from "@/stores/richContentViewStore";

const realVirtuosoSnapshot = { ...realVirtuoso };
mock.module("react-virtuoso", () => ({
  ...realVirtuosoSnapshot,
  Virtuoso: ({
    data,
    itemContent,
    firstItemIndex = 0,
    computeItemKey,
  }: {
    data: unknown[];
    firstItemIndex?: number;
    itemContent: (index: number, item: unknown) => ReactNode;
    computeItemKey: (index: number, item: unknown) => string;
  }) => (
    <div data-virtuoso-scroller="true">
      {data.map((item, index) => (
        <div key={computeItemKey(firstItemIndex + index, item)}>
          {itemContent(firstItemIndex + index, item)}
        </div>
      ))}
    </div>
  ),
}));

const { VirtualizedMessageList } = await import("./VirtualizedMessageList");
const { NativeMessage } = await import("./NativeMessage");
const { getNativeMessageSearchText } = await import("./native-message-search");
const { clearArtifactRequestCache, rememberArtifactSearchBody, useCachedArtifactSearchBody } =
  await import("@/lib/chat/artifact-requests");
const { StaticDocumentFindContext } = await import("./chat-find-context");

class FakeHighlight {
  readonly ranges: Range[];
  constructor(...ranges: Range[]) {
    this.ranges = ranges;
  }
}
const highlights = new Map<string, FakeHighlight>();
let originalCss: PropertyDescriptor | undefined;

beforeAll(() => {
  (globalThis as unknown as { Highlight: unknown }).Highlight = FakeHighlight;
  originalCss = Object.getOwnPropertyDescriptor(globalThis, "CSS");
  Object.defineProperty(globalThis, "CSS", {
    value: { highlights, supports: () => false, escape: (value: string) => value },
    configurable: true,
    writable: true,
  });
});

beforeEach(() => {
  setHighlightBackend(null);
  setMermaidSvgSanitizer((markup) => ({ svg: markup }));
  setMermaidRenderer(async () => ({
    ok: true,
    svg: '<svg viewBox="0 0 10 10"><text>diagram</text></svg>',
    diagramType: "flowchart",
    rendererVersion: "t",
    svgBytes: 10,
    svgElements: 2,
    edges: 0,
    renderDigest: "d",
  }));
  richRenderScheduler.clear();
});

afterEach(() => {
  cleanup();
  highlights.clear();
  useRichContentViewStore.getState().reset();
});

afterAll(() => {
  setHighlightBackend(undefined);
  setMermaidRenderer(null);
  setMermaidSvgSanitizer(null);
  mock.module("react-virtuoso", () => realVirtuosoSnapshot);
  if (originalCss) Object.defineProperty(globalThis, "CSS", originalCss);
});

function currentRange(): Range | undefined {
  return Array.from(highlights.entries()).find(([key]) => key.includes("current"))?.[1].ranges[0];
}

function scrollProps() {
  return {
    followOutput: () => false as const,
    atBottomStateChange: () => {},
    atBottomThreshold: 0,
    restoreStateFrom: undefined,
  };
}

describe("find pairs rich matches by block identity", () => {
  test("duplicate phrases in prose, a hidden disclosure and diagram source each reveal their own block", async () => {
    const content = [
      "The needle in prose.",
      "",
      "<details>",
      "<summary>Hidden</summary>",
      "",
      "Inside: needle.",
      "",
      "</details>",
      "",
      "```mermaid",
      "flowchart TD",
      "  A[needle] --> B",
      "```",
    ].join("\n");
    const message: NativeMessageType = {
      id: "assistant-segments",
      role: "assistant",
      content: "",
      createdAt: "2026-10-20T10:00:00.000Z",
      parts: [{ type: "text", content, sourcePartId: "part-1" }],
    };
    const { container } = renderInAppCommandScope(
      <VirtualizedMessageList
        messages={[message]}
        computeItemKey={(_index, item) => item.id}
        renderMessage={(_index, item) => <NativeMessage message={item} />}
        scrollProps={scrollProps()}
        virtuosoRef={createRef()}
        find={{ isActive: true, getSearchText: getNativeMessageSearchText }}
      />,
    );
    // The diagram preview is shown, so its source is only a hidden mirror.
    await waitFor(() =>
      expect(container.querySelector("[data-rich-search-exclude] svg")).toBeTruthy(),
    );
    const toggle = screen.getByRole("button", { name: /Hidden/ });
    const diagramKey = richBlockViewKey(
      null,
      message.id,
      "part-1",
      `code:${content.indexOf("```mermaid")}`,
    );
    const diagramRevealed = () =>
      useRichContentViewStore.getState().entries.get(diagramKey)?.findRevealed === true;

    fireEvent.keyDown(document, { key: "f", metaKey: true });
    fireEvent.change(await screen.findByRole("textbox", { name: "Find in chat" }), {
      target: { value: "needle" },
    });
    expect(await screen.findByText("1 of 3")).toBeTruthy();
    await waitFor(() => {
      const range = currentRange();
      expect(range?.startContainer.parentElement?.closest("[data-rich-block-key]") === null).toBe(
        true,
      );
      expect(range?.toString()).toBe("needle");
    });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(diagramRevealed()).toBe(false);

    const input = screen.getByRole("textbox", { name: "Find in chat" });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(await screen.findByText("2 of 3")).toBeTruthy();
    await waitFor(() => expect(toggle.getAttribute("aria-expanded")).toBe("true"));
    await waitFor(() => {
      const element = currentRange()?.startContainer.parentElement;
      expect(element?.closest('[data-rich-block="details"]')).toBeTruthy();
      expect(element?.closest("[data-rich-search-mirror]") === null).toBe(true);
    });
    expect(diagramRevealed()).toBe(false);

    fireEvent.keyDown(input, { key: "Enter" });
    expect(await screen.findByText("3 of 3")).toBeTruthy();
    await waitFor(() => expect(diagramRevealed()).toBe(true));
    await waitFor(() => {
      const element = currentRange()?.startContainer.parentElement;
      expect(element?.closest('[data-rich-block="mermaid"]')).toBeTruthy();
      expect(element?.closest("[data-rich-search-mirror]") === null).toBe(true);
    });
    // The disclosure's temporary reveal was undone when the match moved on.
    await waitFor(() => expect(toggle.getAttribute("aria-expanded")).toBe("false"));
  });

  test("matches in a sorted table land on the cells they were counted from", async () => {
    const content = [
      "A needle before.",
      "",
      "| Name | Cost |",
      "| --- | --- |",
      "| needle C | 3 |",
      "| needle A | 1 |",
      "| other needle B | 2 |",
      "",
      "A needle after.",
    ].join("\n");
    const message: NativeMessageType = {
      id: "assistant-sorted-table",
      role: "assistant",
      content: "",
      createdAt: "2026-10-20T10:00:00.000Z",
      parts: [{ type: "text", content, sourcePartId: "part-1" }],
    };
    renderInAppCommandScope(
      <VirtualizedMessageList
        messages={[message]}
        computeItemKey={(_index, item) => item.id}
        renderMessage={(_index, item) => <NativeMessage message={item} />}
        scrollProps={scrollProps()}
        virtuosoRef={createRef()}
        find={{ isActive: true, getSearchText: getNativeMessageSearchText }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Cost" }));
    const shown = Array.from(document.querySelectorAll("tbody td:first-child"), (cell) =>
      cell.textContent?.at(-1),
    );
    expect(shown.join("")).toBe("ABC");

    fireEvent.keyDown(document, { key: "f", metaKey: true });
    const input = await screen.findByRole("textbox", { name: "Find in chat" });
    fireEvent.change(input, { target: { value: "needle" } });
    expect(await screen.findByText("1 of 5")).toBeTruthy();
    // Source order through the block, each on its own cell; prose is unaffected.
    for (const text of ["A needle before.", "needle C", "needle A", "other needle B"]) {
      await waitFor(() => {
        expect(currentRange()?.toString()).toBe("needle");
        expect(currentRange()?.startContainer.textContent).toBe(text);
      });
      fireEvent.keyDown(input, { key: "Enter" });
    }
    await waitFor(() => expect(currentRange()?.startContainer.textContent).toBe("A needle after."));
  });

  const renderText = (content: string) => {
    const message: NativeMessageType = {
      id: "assistant-table",
      role: "assistant",
      content: "",
      createdAt: "2026-10-20T10:00:00.000Z",
      parts: [{ type: "text", content, sourcePartId: "part-1" }],
    };
    renderInAppCommandScope(
      <VirtualizedMessageList
        messages={[message]}
        computeItemKey={(_index, item) => item.id}
        renderMessage={(_index, item) => <NativeMessage message={item} />}
        scrollProps={scrollProps()}
        virtuosoRef={createRef()}
        find={{ isActive: true, getSearchText: getNativeMessageSearchText }}
      />,
    );
  };
  const find = async (query: string) => {
    fireEvent.keyDown(document, { key: "f", metaKey: true });
    const input = await screen.findByRole("textbox", { name: "Find in chat" });
    fireEvent.change(input, { target: { value: query } });
    return input;
  };

  test("sorting a table while Find is open draws its matches again", async () => {
    renderText(
      [
        "| Name | Cost |",
        "| --- | --- |",
        "| needle C | 3 |",
        "| needle A | 1 |",
        "| B | 2 |",
      ].join("\n"),
    );
    const input = await find("needle");
    expect(await screen.findByText("1 of 2")).toBeTruthy();
    await waitFor(() => expect(currentRange()?.startContainer.textContent).toBe("needle C"));
    // Ascending, descending, source order: each moves or replaces the rows.
    for (const shown of ["ABC", "CBA", "CAB"]) {
      const drawn = currentRange();
      fireEvent.click(screen.getByRole("button", { name: "Cost" }));
      expect(
        Array.from(document.querySelectorAll("tbody td:first-child"), (cell) =>
          cell.textContent?.at(-1),
        ).join(""),
      ).toBe(shown);
      await waitFor(() => expect(currentRange()).not.toBe(drawn));
      expect(currentRange()?.toString()).toBe("needle");
      expect(currentRange()?.startContainer.textContent).toBe("needle C");
      expect(currentRange()?.startContainer.isConnected).toBe(true);
    }
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(currentRange()?.startContainer.textContent).toBe("needle A"));
  });

  test("a match across two rows a sort separated is counted but covers nothing", async () => {
    // Source text "…3x | y 1…": "3y" runs from the first row into the second.
    renderText(
      ["| Name | Cost |", "| --- | --- |", "| a | 3 |", "| y | 1 |", "| 3y | 2 |"].join("\n"),
    );
    fireEvent.click(screen.getByRole("button", { name: "Cost" }));
    fireEvent.click(screen.getByRole("button", { name: "Cost" }));
    // Descending: a 3, 3y 2, y 1. The second row now sits below the third.
    expect(
      Array.from(document.querySelectorAll("tbody td:first-child"), (cell) => cell.textContent),
    ).toEqual(["a", "3y", "y"]);
    const input = await find("3y");
    expect(await screen.findByText("1 of 2")).toBeTruthy();
    await waitFor(() => expect(currentRange()).toBeTruthy());
    expect(currentRange()?.toString()).toBe("");
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(currentRange()?.toString()).toBe("3y"));
    expect(currentRange()?.startContainer.textContent).toBe("3y");
  });

  test("text inside one block that the model does not count cannot shift prose or other blocks", async () => {
    // A row whose code block shows an extra occurrence the model projection
    // does not have (e.g. a renderer label). With row ordinals, the prose
    // match would be drawn on the block's extra text instead.
    const blockKey = richBlockViewKey(null, "m-1", "part-1", "code:0");
    const tableKey = richBlockViewKey(null, "m-1", "part-1", "table:40");
    const row = { id: "m-1" };
    const getSearchText = withSearchProjection(
      () => "needle in code\nprose needle\nneedle in table",
      () => ({
        text: "needle in code\nprose needle\nneedle in table",
        segments: [
          {
            part: 0,
            blockId: "code:0",
            kind: "code" as const,
            start: 0,
            end: 14,
            sourceStart: 0,
            sourceEnd: 30,
            reveal: null,
          },
          {
            part: 0,
            blockId: "table:40",
            kind: "table" as const,
            start: 28,
            end: 43,
            sourceStart: 40,
            sourceEnd: 60,
            reveal: null,
          },
        ],
      }),
    );
    renderInAppCommandScope(
      <VirtualizedMessageList
        messages={[row]}
        computeItemKey={(_index, item) => item.id}
        renderMessage={() => (
          <div data-agent-chat-search-content="true">
            <div data-rich-block-key={blockKey}>
              <span>needle in code</span>
              <span data-testid="extra">needle extra</span>
            </div>
            <p data-testid="prose">prose needle</p>
            <div data-rich-block-key={tableKey}>
              <span data-testid="table">needle in table</span>
            </div>
          </div>
        )}
        scrollProps={scrollProps()}
        virtuosoRef={createRef()}
        find={{ isActive: true, getSearchText }}
      />,
    );
    fireEvent.keyDown(document, { key: "f", metaKey: true });
    const input = await screen.findByRole("textbox", { name: "Find in chat" });
    fireEvent.change(input, { target: { value: "needle" } });
    expect(await screen.findByText("1 of 3")).toBeTruthy();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(await screen.findByText("2 of 3")).toBeTruthy();
    await waitFor(() =>
      expect(currentRange()?.startContainer.parentElement).toBe(screen.getByTestId("prose")),
    );
    fireEvent.keyDown(input, { key: "Enter" });
    expect(await screen.findByText("3 of 3")).toBeTruthy();
    await waitFor(() =>
      expect(currentRange()?.startContainer.parentElement).toBe(screen.getByTestId("table")),
    );
    // The unmatched extra text is never highlighted.
    const all = Array.from(highlights.entries()).find(([key]) => key.includes("match"))?.[1].ranges;
    expect(all).toHaveLength(3);
    expect(
      all?.some((range) => range.startContainer.parentElement === screen.getByTestId("extra")),
    ).toBe(false);
  });

  test("a body arriving keeps the count, the DOM pairing and the selected match together", async () => {
    const reference = {
      schemaVersion: 1,
      artifactId: "art_abcdefgh1",
      revision: 2,
      publicationId: "pub_abcdefgh1",
      kind: "html-static",
      title: "Report title",
      summary: "Report summary",
      provenance: { backendId: "backend", origin: "agent" },
    };
    const message = {
      id: "with-report",
      role: "assistant",
      content: "",
      createdAt: "2026-11-05T10:00:00.000Z",
      parts: [
        { type: "text", content: "needle before", sourcePartId: "part-1" },
        {
          type: "artifact",
          content: "Report",
          artifact: reference,
          publishedAt: "2026-11-05T10:00:00.000Z",
          conversationSequence: 1,
        },
        { type: "text", content: "needle after", sourcePartId: "part-3" },
      ],
    } as unknown as NativeMessageType;

    // The roots a card renders: its mirror follows the same cache find now does.
    function Row() {
      const body = useCachedArtifactSearchBody(reference);
      const documentFind = useContext(StaticDocumentFindContext);
      return (
        <div>
          <output data-testid="document-find">{JSON.stringify(documentFind)}</output>
          <p data-agent-chat-search-content="true" data-testid="before">
            needle before
          </p>
          <p data-agent-chat-search-content="true">Report summary</p>
          {body ? (
            <div data-agent-chat-search-content="true">
              <p data-rich-search-mirror="true" data-testid="body">
                {body}
              </p>
            </div>
          ) : null}
          <p data-agent-chat-search-content="true" data-testid="after">
            needle after
          </p>
        </div>
      );
    }
    renderInAppCommandScope(
      <VirtualizedMessageList
        messages={[message]}
        computeItemKey={(_index, item) => item.id}
        renderMessage={() => <Row />}
        scrollProps={scrollProps()}
        virtuosoRef={createRef()}
        find={{ isActive: true, getSearchText: getNativeMessageSearchText }}
      />,
    );
    fireEvent.keyDown(document, { key: "f", metaKey: true });
    const input = await screen.findByRole("textbox", { name: "Find in chat" });
    fireEvent.change(input, { target: { value: "needle" } });
    expect(await screen.findByText("1 of 2")).toBeTruthy();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(await screen.findByText("2 of 2")).toBeTruthy();
    await waitFor(() =>
      expect(currentRange()?.startContainer.parentElement).toBe(screen.getByTestId("after")),
    );

    act(() =>
      rememberArtifactSearchBody(reference, "needle one and needle two", {
        backendId: "backend",
        environmentId: "env",
        logicalSessionKey: "session",
      }),
    );

    // No query edit: the count moved, and the match after the report is still the current one.
    expect(await screen.findByText("4 of 4")).toBeTruthy();
    await waitFor(() => {
      const all = Array.from(highlights.entries()).find(([key]) => key.includes("match"))?.[1]
        .ranges;
      expect(all?.map((range) => range.startContainer.parentElement?.dataset.testid)).toEqual([
        "before",
        "body",
        "body",
        "after",
      ]);
      expect(currentRange()?.startContainer.parentElement).toBe(screen.getByTestId("after"));
    });
    const documentFind = () => JSON.parse(screen.getByTestId("document-find").textContent!);
    expect(documentFind()).toEqual({
      query: "needle",
      activePublicationId: null,
      activeOccurrence: null,
    });

    // Stepping back into the report names its occurrence, counted within its body.
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(await screen.findByText("3 of 4")).toBeTruthy();
    await waitFor(() =>
      expect(documentFind()).toEqual({
        query: "needle",
        activePublicationId: "pub_abcdefgh1",
        activeOccurrence: 1,
      }),
    );
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(await screen.findByText("2 of 4")).toBeTruthy();
    await waitFor(() =>
      expect(documentFind()).toMatchObject({
        activePublicationId: "pub_abcdefgh1",
        activeOccurrence: 0,
      }),
    );

    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(documentFind()).toBeNull());
    clearArtifactRequestCache();
  });
});
