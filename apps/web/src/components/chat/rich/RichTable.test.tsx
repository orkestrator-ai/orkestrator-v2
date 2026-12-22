import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { toCsv } from "@orkestrator/protocol/tabular-export";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { searchRootText } from "@/lib/chat/rich-markdown/find-reveal";
import { clearMarkdownSearchCache } from "@/lib/chat/rich-markdown/markdown-search";
import type { NativeMessage as NativeMessageType } from "@/lib/chat/native-message-types";
import { useRichContentViewStore } from "@/stores/richContentViewStore";
import { mockWriteText } from "../../../../../../tests/mocks/clipboard";
import { MessageMarkdown } from "../MessageMarkdown";
import { NativeMessage } from "../NativeMessage";
import { TextPart } from "../NativeMessage.file-parts";
import { getNativeMessageSearchText } from "../native-message-search";
import { richMarkdownComponents } from "./RichMarkdownBlocks";

const TABLE = [
  "| Model | Cost | [Docs](https://example.com) | Tier |",
  "| --- | --- | --- | :---: |",
  "| Opus | $15.62 | one | 1 |",
  "| Astra | $9.10 | two | 2 |",
  "| Neon | n/a | three | 3 |",
  "| Sol | $1,100 | four | 4 |",
].join("\n");

function firstColumn(root: ParentNode = document): Array<string | null> {
  return Array.from(root.querySelectorAll("tbody tr td:first-child"), (cell) => cell.textContent);
}

function ariaSorts(): Array<string | null> {
  return screen.getAllByRole("columnheader").map((header) => header.getAttribute("aria-sort"));
}

beforeEach(() => {
  clearMarkdownSearchCache();
  useRichContentViewStore.getState().reset();
  mockWriteText.mockReset();
  mockWriteText.mockImplementation(async () => {});
});

afterEach(cleanup);

describe("sorting a table", () => {
  const SOURCE = ["Opus", "Astra", "Neon", "Sol"];

  test("a header cycles ascending, descending and source order, with n/a last", () => {
    renderInAppCommandScope(<TextPart content={TABLE} expansionKey="table" />);
    const cost = screen.getByRole("button", { name: "Cost" });
    expect(ariaSorts()).toEqual(["none", "none", "none", "none"]);
    fireEvent.click(cost);
    expect(firstColumn()).toEqual(["Astra", "Opus", "Sol", "Neon"]);
    expect(ariaSorts()).toEqual(["none", "ascending", "none", "none"]);
    fireEvent.click(cost);
    expect(firstColumn()).toEqual(["Sol", "Opus", "Astra", "Neon"]);
    expect(ariaSorts()[1]).toBe("descending");
    fireEvent.click(cost);
    expect(firstColumn()).toEqual(SOURCE);
    expect(ariaSorts()[1]).toBe("none");
  });

  test("the choice survives a remount and applies to the expanded table", () => {
    const view = <TextPart content={TABLE} expansionKey="table" />;
    const { unmount } = renderInAppCommandScope(view);
    fireEvent.click(screen.getByRole("button", { name: "Model" }));
    unmount();
    renderInAppCommandScope(view);
    expect(firstColumn()).toEqual(["Astra", "Neon", "Opus", "Sol"]);
    fireEvent.click(screen.getByRole("button", { name: "Expand table" }));
    const dialog = screen.getByRole("dialog");
    expect(firstColumn(dialog)).toEqual(["Astra", "Neon", "Opus", "Sol"]);
    expect(dialog.textContent).toContain("sorted by Model");
  });

  test("a header with a link keeps the link and sorts from a button beside it", () => {
    renderInAppCommandScope(<TextPart content={TABLE} expansionKey="table" />);
    const header = screen.getAllByRole("columnheader")[2]!;
    expect(header.querySelector("button a, a button") === null).toBe(true);
    expect(within(header).getByText("Docs")).toBeTruthy();
    fireEvent.click(within(header).getByRole("button", { name: "Sort by Docs" }));
    expect(firstColumn()).toEqual(["Sol", "Opus", "Neon", "Astra"]);
  });

  test("copies keep source order", async () => {
    renderInAppCommandScope(<TextPart content={TABLE} expansionKey="table" />);
    fireEvent.click(screen.getByRole("button", { name: "Model" }));
    fireEvent.click(screen.getByRole("button", { name: "Copy as Markdown" }));
    await waitFor(() => expect(mockWriteText).toHaveBeenCalledWith(TABLE));
    const write = spyOn(navigator.clipboard, "write").mockResolvedValue(undefined);
    try {
      fireEvent.click(screen.getByRole("button", { name: "Copy as CSV" }));
      await waitFor(() => expect(write).toHaveBeenCalledTimes(1));
      const [item] = write.mock.calls[0]![0];
      expect(await (await item!.getType("text/plain")).text()).toBe(
        toCsv(
          ["Model", "Cost", "Docs", "Tier"],
          [
            ["Opus", "$15.62", "one", "1"],
            ["Astra", "$9.10", "two", "2"],
            ["Neon", "n/a", "three", "3"],
            ["Sol", "$1,100", "four", "4"],
          ],
        ),
      );
    } finally {
      write.mockRestore();
    }
  });

  test("number columns sit right unless the author aligned them", () => {
    renderInAppCommandScope(<TextPart content={TABLE} expansionKey="table" />);
    const cells = Array.from(document.querySelectorAll<HTMLElement>("tbody tr:first-child td"));
    expect(cells.map((cell) => cell.style.textAlign)).toEqual(["", "right", "", "center"]);
    const headers = screen.getAllByRole("columnheader");
    expect(headers.map((header) => header.style.textAlign)).toEqual(["", "right", "", "center"]);
  });

  test("a clipped, streaming or one-row table is not sortable", () => {
    const rows = Array.from(
      { length: 2_000 },
      (_, index) => `| row ${index} | ${"x".repeat(10)} |`,
    );
    const clipped = ["| A | B |", "| --- | --- |", ...rows].join("\n");
    renderInAppCommandScope(<TextPart content={clipped} expansionKey="partial" />);
    expect(screen.getByText(/Partial ·/)).toBeTruthy();
    expect(ariaSorts()).toEqual([null, null]);
    cleanup();
    renderInAppCommandScope(
      <MessageMarkdown content={TABLE} components={richMarkdownComponents} richPartId="p" live />,
    );
    expect(ariaSorts()).toEqual([null, null, null, null]);
    cleanup();
    renderInAppCommandScope(
      <TextPart content={"| A | B |\n| --- | --- |\n| 1 | 2 |"} expansionKey="one" />,
    );
    expect(ariaSorts()).toEqual([null, null]);
  });

  test("find still reads a sorted table in source order", () => {
    const message: NativeMessageType = {
      id: "sorted-find",
      role: "assistant",
      content: "",
      createdAt: "2026-10-20T10:00:00.000Z",
      parts: [{ type: "text", content: `Before.\n\n${TABLE}\n\nAfter.` }],
    };
    const { container } = renderInAppCommandScope(<NativeMessage message={message} />);
    fireEvent.click(screen.getByRole("button", { name: "Cost" }));
    expect(firstColumn()).toEqual(["Astra", "Opus", "Sol", "Neon"]);
    const rendered = Array.from(
      container.querySelectorAll<HTMLElement>("[data-agent-chat-search-content]"),
      searchRootText,
    ).join("\n\n");
    expect(rendered).toBe(getNativeMessageSearchText(message));
    expect(rendered).toContain("After.");
  });
});
