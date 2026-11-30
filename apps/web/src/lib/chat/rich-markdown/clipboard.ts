import { createLogger } from "@orkestrator/protocol/logger";
import { toast } from "sonner";
import { writeTextWithHtml } from "@/lib/clipboard-html-write";
import { writeText } from "@/lib/native/clipboard";

const log = createLogger("web.chat");

/**
 * Copy exact text for a rich-block action. Failure is visible and names a
 * recovery path, because a silently failed "Copy code" reads as success.
 * With `html`, the same clipboard entry also carries that HTML, which apps
 * such as spreadsheets paste in preference to the text.
 */
export async function copyRichText(
  text: string,
  what: string,
  options: { html?: string } = {},
): Promise<boolean> {
  try {
    if (options.html === undefined) await writeText(text);
    else if (!(await writeTextWithHtml(text, options.html))) return false;
    toast.success(`Copied ${what}`);
    return true;
  } catch (error) {
    // The error's class only, as this site has always logged.
    log.error("rich-block.copy-failed", {
      errorName: error instanceof Error ? error.name : "error",
    });
    toast.error(`Could not copy ${what}`, {
      description:
        "The clipboard is unavailable. Open the viewer and select the text to copy it manually.",
    });
    return false;
  }
}
