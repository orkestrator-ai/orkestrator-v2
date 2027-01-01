import { toast } from "sonner";

/** A failure list can name every environment, so it scrolls inside the message. */
export const LONG_DESCRIPTION = "whitespace-pre-line max-h-[40dvh] overflow-y-auto";

/**
 * One message that follows a deletion from start to end. A screen reader hears
 * its title and its result; the steps in between change without being read out
 * again and again. Dismissed early, it returns only with the result.
 */
export function deletionToast() {
  let id: string | number | undefined;
  let shown = "";
  let dismissed = false;
  return {
    progress(title: string, description = "") {
      const text = `${title}\n${description}`;
      if (dismissed || text === shown) return;
      shown = text;
      id = toast.loading(title, {
        ...(id === undefined ? {} : { id }),
        descriptionClassName: LONG_DESCRIPTION,
        description: description ? <span aria-live="off">{description}</span> : undefined,
        onDismiss: () => {
          dismissed = true;
        },
      });
    },
    /** A plain success closes by itself; anything else says what is left to do and stays. */
    end(show: typeof toast.success, title: string, description?: string) {
      show(title, {
        ...(id === undefined ? {} : { id }),
        onDismiss: undefined,
        description,
        ...(description === undefined
          ? {}
          : { descriptionClassName: LONG_DESCRIPTION, duration: Infinity }),
      });
    },
    close() {
      if (id !== undefined) toast.dismiss(id);
    },
  };
}
