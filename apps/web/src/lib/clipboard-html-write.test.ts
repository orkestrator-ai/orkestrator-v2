import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { toCsv, toHtmlTable } from "@orkestrator/protocol/tabular-export";
import { mockWriteText } from "../../../../tests/mocks/clipboard";
import { writeTextWithHtml } from "./clipboard-html-write";

const TEXT = 'Claim,Section\r\n"Leaderboard (MRR, users)",Showcase\r\n';
const HTML = "<table><tr><td>Leaderboard (MRR, users)</td><td>Showcase</td></tr></table>";

class FakeClipboardItem {
  constructor(readonly items: Record<string, Blob>) {}
}

describe("clipboard text and HTML writes", () => {
  let saved: {
    orkestrator: typeof window.orkestrator;
    gateway: typeof window.orkestratorGateway;
    clipboard: PropertyDescriptor | undefined;
    item: unknown;
  };
  beforeEach(() => {
    saved = {
      orkestrator: window.orkestrator,
      gateway: window.orkestratorGateway,
      clipboard: Object.getOwnPropertyDescriptor(navigator, "clipboard"),
      item: (globalThis as { ClipboardItem?: unknown }).ClipboardItem,
    };
    mockWriteText.mockClear();
    mockWriteText.mockImplementation(async () => {});
  });
  afterEach(() => {
    window.orkestrator = saved.orkestrator;
    window.orkestratorGateway = saved.gateway;
    if (saved.clipboard) Object.defineProperty(navigator, "clipboard", saved.clipboard);
    else delete (navigator as { clipboard?: unknown }).clipboard;
    (globalThis as { ClipboardItem?: unknown }).ClipboardItem = saved.item;
    mockWriteText.mockClear();
  });

  function desktop(withHtml = true) {
    const writeHtml = mock(async (_html: string, _text: string) => undefined);
    window.orkestrator = {
      clipboard: {
        writeImage: mock(async () => undefined),
        ...(withHtml ? { writeHtml } : {}),
      },
    } as unknown as typeof window.orkestrator;
    window.orkestratorGateway = undefined;
    return writeHtml;
  }
  function browser(write = mock(async (_items: FakeClipboardItem[]) => undefined)) {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { write } });
    (globalThis as { ClipboardItem?: unknown }).ClipboardItem = FakeClipboardItem;
    return write;
  }

  test("the desktop app writes both flavors in one preload call", async () => {
    const writeHtml = desktop();
    await writeTextWithHtml(TEXT, HTML);
    expect(writeHtml).toHaveBeenCalledWith(HTML, TEXT);
    expect(mockWriteText).not.toHaveBeenCalled();
  });

  test("a desktop preload without the HTML route still copies the text", async () => {
    desktop(false);
    await expect(writeTextWithHtml(TEXT, HTML)).resolves.toBe(true);
    expect(mockWriteText).toHaveBeenCalledWith(TEXT, expect.any(Function));
  });

  test("desktop rich-write errors fall back to the complete plain text", async () => {
    const writeHtml = desktop();
    writeHtml.mockRejectedValueOnce(new Error("Clipboard is unavailable"));
    await expect(writeTextWithHtml(TEXT, HTML)).resolves.toBe(true);
    expect(mockWriteText).toHaveBeenCalledWith(TEXT, expect.any(Function));
  });

  test("a wide sparse table falls back to CSV when its HTML exceeds the desktop cap", async () => {
    const writeHtml = desktop();
    const header = Array.from({ length: 1_400 }, (_, index) => String(index));
    const paddedRow = Array<string | null>(header.length).fill(null);
    paddedRow[0] = "Old  Town, UK";
    const rows = Array.from({ length: 1_300 }, () => paddedRow);
    const csv = toCsv(header, rows);
    const html = toHtmlTable(header, rows);
    const desktopLimit = 16 * 1024 * 1024;
    expect(csv.length).toBeLessThan(desktopLimit);
    expect(csv.length + html.length).toBeGreaterThan(desktopLimit);
    writeHtml.mockRejectedValueOnce(new Error("Clipboard text is too large to copy"));

    await expect(writeTextWithHtml(csv, html)).resolves.toBe(true);
    expect(mockWriteText).toHaveBeenCalledTimes(1);
    expect(mockWriteText).toHaveBeenCalledWith(csv, expect.any(Function));
  });

  test("a browser gateway client writes one ClipboardItem with HTML first", async () => {
    const gatewayWriteHtml = desktop();
    window.orkestratorGateway = { enabled: true };
    const write = browser();
    // Synchronous: the write must start inside the click.
    const copied = writeTextWithHtml(TEXT, HTML);
    expect(write).toHaveBeenCalledTimes(1);
    await expect(copied).resolves.toBe(true);
    const [item] = write.mock.calls[0]![0];
    expect(Object.keys(item!.items)).toEqual(["text/html", "text/plain"]);
    expect(await item!.items["text/plain"]!.text()).toBe(TEXT);
    expect(await item!.items["text/html"]!.text()).toBe(HTML);
    expect(gatewayWriteHtml).not.toHaveBeenCalled();
    expect(mockWriteText).not.toHaveBeenCalled();
  });

  test("a browser that refuses the HTML entry falls back to plain text", async () => {
    window.orkestrator = undefined;
    browser(
      mock(async (_items: FakeClipboardItem[]) => {
        throw new Error("NotAllowedError");
      }),
    );
    await writeTextWithHtml(TEXT, HTML);
    expect(mockWriteText).toHaveBeenCalledWith(TEXT, expect.any(Function));
  });

  test("a browser without ClipboardItem copies the text", async () => {
    window.orkestrator = undefined;
    browser();
    (globalThis as { ClipboardItem?: unknown }).ClipboardItem = undefined;
    await writeTextWithHtml(TEXT, HTML);
    expect(mockWriteText).toHaveBeenCalledWith(TEXT, expect.any(Function));
  });

  test("a failed text fallback is reported to the caller", async () => {
    window.orkestrator = undefined;
    (globalThis as { ClipboardItem?: unknown }).ClipboardItem = undefined;
    mockWriteText.mockImplementation(async () => {
      throw new Error("clipboard unavailable");
    });
    await expect(writeTextWithHtml(TEXT, HTML)).rejects.toThrow("clipboard unavailable");
  });
});
