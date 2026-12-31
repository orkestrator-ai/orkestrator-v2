import { toast } from "sonner";
import { openInBrowser } from "@/lib/backend";
import { writeText } from "@/lib/native/clipboard";

/** Long enough to copy the address by hand; it has a close button too. */
const ADDRESS_TOAST_MS = 60_000;

/** Tells the person which page did not open, with a way to copy its address. */
export function showPageAddress(url: string): void {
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

/**
 * Opens a page on this client, and shows its address when that fails. Never
 * rejects, so a click handler can discard the promise.
 */
export async function openPageOrShowAddress(url: string): Promise<void> {
  try {
    await openInBrowser(url);
  } catch {
    showPageAddress(url);
  }
}
