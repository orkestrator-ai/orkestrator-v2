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
import { beginClipboardWrite } from "./clipboard-write-request";

function browserCanWriteHtml(): boolean {
  return (
    typeof ClipboardItem !== "undefined" &&
    typeof navigator !== "undefined" &&
    typeof navigator.clipboard?.write === "function"
  );
}

/**
 * Puts `text` and `html` on the clipboard as one entry, with a plain-text
 * fallback. Returns false if a newer copy superseded this one. Call it
 * directly from the user's click to retain browser user activation.
 */
export async function writeTextWithHtml(text: string, html: string): Promise<boolean> {
  const isCurrent = beginClipboardWrite();
  const desktop = desktopClipboard();
  try {
    if (typeof desktop?.writeHtml === "function") {
      await desktop.writeHtml(html, text);
      return isCurrent();
    }
    if (!desktop && browserCanWriteHtml()) {
      await navigator.clipboard.write([
        new ClipboardItem({
          "text/html": new Blob([html], { type: "text/html" }),
          "text/plain": new Blob([text], { type: "text/plain" }),
        }),
      ]);
      return isCurrent();
    }
  } catch {
    // A clipboard that refuses the HTML entry may still accept plain text.
  }
  if (!isCurrent()) return false;
  try {
    await writeText(text, isCurrent);
    return isCurrent();
  } catch (error) {
    if (!isCurrent()) return false;
    throw error;
  }
}
