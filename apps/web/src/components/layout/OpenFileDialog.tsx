import { useEffect, useRef, useState } from "react";
import { LazyDialogSlot } from "@/components/LazyDialogSlot";
import { lazyWithPreload } from "@/components/lazy-with-preload";
import { isModalDialogOpen } from "@/lib/app-shortcuts";

const OpenFileSearchDialog = lazyWithPreload(
  async () => (await import("./OpenFileSearchDialog")).OpenFileSearchDialog,
);

export const preloadOpenFileDialog = OpenFileSearchDialog.preload;

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }

  if (target.isContentEditable) {
    return true;
  }

  const tagName = target.tagName.toLowerCase();
  return tagName === "input" || tagName === "textarea" || tagName === "select";
}

/**
 * `enabled` false leaves ⌘⇧P to another instance: the window's own while a
 * node shown in its tree (`InTreeWorkspace`) has one for that node.
 */
export function OpenFileDialog({ enabled = true }: { enabled?: boolean } = {}) {
  const [pendingQuery, setPendingQuery] = useState<string | null>(null);
  const open = pendingQuery !== null;
  const opener = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || (!enabled && !open)) {
        return;
      }

      if (
        event.metaKey &&
        event.shiftKey &&
        !event.ctrlKey &&
        !event.altKey &&
        event.key.toLowerCase() === "p"
      ) {
        event.preventDefault();
        if (!open && !isModalDialogOpen()) {
          const active = document.activeElement;
          opener.current = active instanceof HTMLElement ? active : null;
          setPendingQuery("");
        }
        return;
      }

      if (!open || event.key !== "Escape") {
        return;
      }

      if (isTypingTarget(event.target)) {
        return;
      }

      event.preventDefault();
      setPendingQuery(null);
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [enabled, open]);

  const close = () => setPendingQuery(null);
  return (
    <LazyDialogSlot
      open={open}
      isLoading={OpenFileSearchDialog.isLoading}
      label="Loading file search…"
      onTypeAhead={setPendingQuery}
      onCancel={close}
    >
      <OpenFileSearchDialog
        open={open}
        onClose={close}
        initialQuery={pendingQuery ?? ""}
        opener={opener}
      />
    </LazyDialogSlot>
  );
}
