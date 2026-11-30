/**
 * Writes one clipboard entry with a plain-text and an HTML flavor of the same
 * content, from either client: the desktop app through its preload, a browser
 * through the async Clipboard API. Apps that read HTML (spreadsheets, word
 * processors) paste the HTML; text editors and terminals paste the text.
 * Kept apart from `@/lib/native/clipboard`, which the test setup replaces
 * wholesale.
 */
import { writeText } from "@/lib/native/clipboard";
import { desktopClipboard } from "@/lib/node-scope/window-clipboard";

function browserCanWriteHtml(): boolean {
  return (
    typeof ClipboardItem !== "undefined" &&
    typeof navigator !== "undefined" &&
    typeof navigator.clipboard?.write === "function"
  );
}

/**
 * Puts `text` and `html` on the clipboard as one entry. Where the client
 * cannot write HTML, or the HTML write is refused, only the text is written,
 * so the copy never silently does nothing. Call it straight from the user's
 * click: a browser accepts the write only during the gesture.
 */
export async function writeTextWithHtml(text: string, html: string): Promise<void> {
  const desktop = desktopClipboard();
  if (desktop) {
    if (typeof desktop.writeHtml === "function") {
      await desktop.writeHtml(html, text);
      return;
    }
    await writeText(text);
    return;
  }
  if (browserCanWriteHtml()) {
    try {
      await navigator.clipboard.write([
        new ClipboardItem({
          "text/plain": new Blob([text], { type: "text/plain" }),
          "text/html": new Blob([html], { type: "text/html" }),
        }),
      ]);
      return;
    } catch {
      // A browser that refuses the HTML flavor may still accept plain text.
    }
  }
  await writeText(text);
}
