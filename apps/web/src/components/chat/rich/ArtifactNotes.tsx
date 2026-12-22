import type { ReactNode } from "react";
import { ExternalLink, RefreshCw, X } from "lucide-react";
import { openInBrowser } from "@/lib/backend";

/** One-line notes above a published HTML document: its state, and a link it asked to open. */

export function ArtifactStatusNote({
  children,
  onRetry,
  action,
}: {
  children: ReactNode;
  onRetry?: () => void;
  action?: ReactNode;
}) {
  return (
    <p
      role="status"
      data-artifact-static-note="true"
      className="mb-2 flex flex-wrap items-center gap-2 text-xs text-muted-foreground"
    >
      <span>{children}</span>
      {onRetry ? (
        <button
          type="button"
          onClick={onRetry}
          className="inline-flex items-center gap-1 underline"
        >
          <RefreshCw aria-hidden="true" className="size-3" /> Retry
        </button>
      ) : null}
      {action}
    </p>
  );
}

export function ArtifactLinkRequest({
  what,
  link,
  onDismiss,
}: {
  /** What asked, as the reader would call it. */
  what: "report" | "page";
  link: { href: string; hostname: string; label: string };
  onDismiss: () => void;
}) {
  return (
    <p
      data-artifact-link-request="true"
      className="mb-2 flex flex-wrap items-center gap-2 text-xs text-muted-foreground"
    >
      <span>This {what} asks to open a link.</span>
      <button
        type="button"
        className="inline-flex items-center gap-1 underline"
        title={`${link.label ? `${link.label} — ` : ""}${link.href}`}
        onClick={() => {
          onDismiss();
          void openInBrowser(link.href).catch(() => {});
        }}
      >
        <ExternalLink aria-hidden="true" className="size-3" />
        Open {link.hostname}
      </button>
      <button type="button" aria-label="Dismiss link request" onClick={onDismiss}>
        <X aria-hidden="true" className="size-3" />
      </button>
    </p>
  );
}
