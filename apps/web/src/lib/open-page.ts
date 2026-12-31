import { toast } from "sonner";
import { openInBrowser } from "@/lib/backend";
import { createLogger, formatLogError } from "@/lib/logger";
import { writeText } from "@/lib/native/clipboard";

const log = createLogger("web.page");

/** Long enough to copy the address by hand; it has a close button too. */
const ADDRESS_TOAST_MS = 60_000;

/** Tells the person which page did not open, with a way to copy its address. */
function showPageAddress(url: string): void {
  toast.error("Could not open the page here", {
    id: `page-address:${url}`,
    description: url,
    descriptionClassName: "break-all select-all",
    duration: ADDRESS_TOAST_MS,
    closeButton: true,
    action: {
      label: "Copy link",
      onClick: () => {
        void writeText(url).catch(() =>
          toast.error("Could not copy the link. Select the address and copy it yourself."),
        );
      },
    },
  });
}

/** Records a page that did not open, for a caller with no log event of its own. */
export function logPageOpenFailure(error: unknown): void {
  log.error("open-failed", { error: formatLogError(error) });
}

/**
 * Opens a page with `open`, and shows its address when that fails. Still
 * rejects then: showing the address tells the person, not the log, so the
 * caller records the failure under its own event.
 */
export async function openPageShowingAddress(
  url: string,
  open: (url: string) => Promise<void> = openInBrowser,
): Promise<void> {
  try {
    await open(url);
  } catch (error) {
    showPageAddress(url);
    throw error;
  }
}

/**
 * Opens a page on this client, and shows its address and logs the failure when
 * it cannot. Never rejects, so a click handler can discard the promise.
 */
export async function openPageOrShowAddress(url: string): Promise<void> {
  await openPageShowingAddress(url).catch(logPageOpenFailure);
}
