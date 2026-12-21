import { createContext, useEffect, useState, type ReactNode } from "react";
import { AlertCircle } from "lucide-react";
import { clearPersistedVirtuosoState } from "@/hooks/virtuoso-persisted-state";
import { Button } from "@/components/ui/button";
import {
  LazyLoadBoundary,
  LazyLoadInlineErrorFallback,
  type LazyLoadErrorDetails,
} from "@/components/LazyLoadBoundary";

export type PreviewRow = { role: "user" | "assistant"; text: string };
type ReadPreview = () => PreviewRow[];

// One per conversation mount. Only the committed shell supplies rows, so a
// broken update never replaces the last readable transcript. No store writes,
// transcript formatting or extra renders on the streaming path.
function createRecovery() {
  let read: ReadPreview = () => [];
  let lastRetry = -Infinity;
  return {
    remember(preview: ReadPreview) {
      read = preview;
    },
    snapshot: () => read(),
    canRetry: () => performance.now() - lastRetry >= 60_000,
    recordRetry() {
      lastRetry = performance.now();
    },
  };
}

type Recovery = ReturnType<typeof createRecovery>;
export const ConversationPreviewContext = createContext<Recovery["remember"] | null>(null);

export function ConversationBoundary({
  children,
  sessionKey,
  loadingFallback,
}: {
  children: ReactNode;
  sessionKey: string;
  loadingFallback: ReactNode;
}) {
  const [recovery] = useState(createRecovery);
  return (
    <ConversationPreviewContext.Provider value={recovery.remember}>
      <LazyLoadBoundary
        // A retry should not restore a scroll snapshot that may have caused the failure.
        onError={() => clearPersistedVirtuosoState(sessionKey)}
        loadingFallback={loadingFallback}
        renderError={(details) =>
          details.isModuleLoadError ? (
            <LazyLoadInlineErrorFallback {...details} />
          ) : (
            <ConversationRecovery {...details} recovery={recovery} />
          )
        }
      >
        {children}
      </LazyLoadBoundary>
    </ConversationPreviewContext.Provider>
  );
}

function ConversationRecovery({
  recovery,
  onRetry,
  onReload,
}: LazyLoadErrorDetails & {
  recovery: Recovery;
}) {
  const [rows] = useState(recovery.snapshot);
  const [automatic] = useState(recovery.canRetry);
  // Remount the reader once. A repeat failure must leave a stable fallback,
  // even if the user retries manually or a parent refreshes its snapshot.
  useEffect(() => {
    if (!automatic) return;
    const timer = setTimeout(() => {
      recovery.recordRetry();
      onRetry();
    }, 2500);
    return () => clearTimeout(timer);
  }, [automatic, onRetry, recovery]);

  return (
    <div className="flex h-full min-h-0 flex-col justify-center p-3">
      {rows.length > 0 && (
        <div ref={showLatest} className="min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto max-w-3xl space-y-5 p-4 text-sm">
            {rows.map(({ role, text }, index) => (
              <p
                key={index}
                className={
                  role === "user"
                    ? "ml-auto w-fit max-w-[85%] rounded-xl bg-muted px-3 py-2 break-words whitespace-pre-wrap"
                    : "break-words whitespace-pre-wrap"
                }
              >
                <span className="sr-only">{role === "user" ? "You" : "Coordinator"} </span>
                {text}
              </p>
            ))}
          </div>
        </div>
      )}
      <div
        role="alert"
        className="mx-auto flex w-full max-w-3xl flex-wrap items-center gap-2 rounded-lg border bg-card p-3 text-xs"
      >
        <AlertCircle aria-hidden="true" className="size-4 text-amber-500" />
        <p className="min-w-44 flex-1">
          {automatic ? "Restoring chat…" : "Chat couldn’t be restored."}
          {rows.length > 0 && " Showing recent text only. It may be out of date."}
        </p>
        <Button
          size="sm"
          onClick={() => {
            recovery.recordRetry();
            onRetry();
          }}
        >
          Retry view
        </Button>
        {!automatic && (
          <Button size="sm" variant="outline" onClick={onReload}>
            Reload application
          </Button>
        )}
      </div>
    </div>
  );
}

function showLatest(scroller: HTMLDivElement | null) {
  if (scroller) scroller.scrollTop = scroller.scrollHeight;
}
