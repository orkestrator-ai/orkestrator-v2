import { createLogger } from "@/lib/logger";
import { Component, type ErrorInfo, type ReactNode } from "react";
import { Loader2 } from "lucide-react";
import { createLazyLoadFailureDiagnostic } from "@/components/LazyLoadBoundary";
import { NoticeToneDot } from "@/components/ui/floating-notice";
import { cn } from "@/lib/utils";

const log = createLogger("web.chat");

/**
 * The shared frame for rich transcript blocks (code, diagrams, tables,
 * charts, workflow snapshots, artifacts).
 *
 * - Toolbar actions are real buttons, excluded from document copy and find
 *   (`data-rich-chrome`, `select-none`, outside search roots).
 * - A failed renderer replaces only its own body: the body sits behind an
 *   error boundary whose fallback keeps the title, the toolbar and the
 *   caller's fallback slot (normally the exact source).
 * - Loading and final failures use a restrained polite live region; streaming
 *   tokens never announce.
 * - A failure is a neutral note whose tone is a dot, like the app's floating
 *   notices, not a tinted strip: the source below it is the content.
 */

export interface RichBlockFrameProps {
  title: ReactNode;
  subtitle?: ReactNode;
  status?: ReactNode;
  /** Toolbar buttons. Keep them hoisted/stable where possible. */
  actions?: ReactNode;
  children: ReactNode;
  /** Shown when the body throws or `error` is set: usually the exact source. */
  fallback?: ReactNode;
  loading?: boolean;
  loadingLabel?: string;
  error?: {
    title: string;
    detail?: string;
    action?: ReactNode;
    /** `warning` (default) for a renderer or host problem, `error` for a fault in the block. */
    tone?: "warning" | "error";
  } | null;
  className?: string;
  bodyClassName?: string;
  /** Stable identity for diagnostics and find-reveal targeting. */
  blockKey?: string;
  kind: string;
  /** Accessible group label when `title` is not plain text. */
  ariaLabel?: string;
  /**
   * The block is part of the reply: no border, background or caption. It keeps
   * the group's name and the error boundary; its actions are its own.
   */
  bare?: boolean;
}

export function RichBlockFrame({
  title,
  subtitle,
  status,
  actions,
  children,
  fallback,
  loading = false,
  loadingLabel = "Rendering…",
  error = null,
  className,
  bodyClassName,
  blockKey,
  kind,
  ariaLabel,
  bare = false,
}: RichBlockFrameProps) {
  return (
    <figure
      role="group"
      aria-label={ariaLabel ?? (typeof title === "string" ? title : undefined)}
      data-rich-block={kind}
      data-rich-block-key={blockKey}
      className={cn(
        "not-prose my-2 min-w-0 max-w-full text-sm",
        !bare && "overflow-hidden rounded-md border border-border bg-muted/40",
        className,
      )}
    >
      {bare ? null : (
        <figcaption
          data-rich-chrome="true"
          className="flex min-h-8 select-none flex-wrap items-center gap-x-2 gap-y-1 border-b border-border/70 px-2 py-1 text-xs"
        >
          <span className="min-w-0 truncate font-medium text-foreground">{title}</span>
          {subtitle ? (
            <span className="min-w-0 truncate text-muted-foreground">{subtitle}</span>
          ) : null}
          {status ? <span className="shrink-0 text-muted-foreground">{status}</span> : null}
          {actions ? (
            <span
              role="toolbar"
              aria-label="Block actions"
              className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-0.5"
            >
              {actions}
            </span>
          ) : null}
        </figcaption>
      )}
      <div className={cn("relative min-w-0", bodyClassName)}>
        <span aria-live="polite" data-rich-chrome="true" className="sr-only">
          {loading
            ? loadingLabel
            : error
              ? `${error.title}${error.detail ? `: ${error.detail}` : ""}`
              : ""}
        </span>
        {error ? (
          <RichBlockError error={error}>{fallback}</RichBlockError>
        ) : (
          <RichBlockErrorBoundary fallback={fallback} kind={kind}>
            {children}
          </RichBlockErrorBoundary>
        )}
        {loading && !error ? (
          <span
            data-rich-chrome="true"
            className="pointer-events-none absolute right-2 top-2 flex select-none items-center gap-1 rounded bg-background/80 px-1.5 py-0.5 text-[11px] text-muted-foreground"
          >
            <Loader2
              aria-hidden="true"
              className="size-3 animate-spin motion-reduce:animate-none"
            />
            {loadingLabel}
          </span>
        ) : null}
      </div>
    </figure>
  );
}

function RichBlockError({
  error,
  children,
}: {
  error: NonNullable<RichBlockFrameProps["error"]>;
  children?: ReactNode;
}) {
  return (
    <div>
      <div
        role="note"
        data-rich-chrome="true"
        data-rich-notice-tone={error.tone ?? "warning"}
        className="flex select-none items-start gap-2 border-b border-border/60 px-3 py-1.5 text-xs leading-5"
      >
        <NoticeToneDot tone={error.tone ?? "warning"} className="mt-1.5" />
        <div className="min-w-0 flex-1 break-words">
          <span className="font-medium text-foreground">{error.title}</span>
          {error.detail ? <span className="text-muted-foreground"> · {error.detail}</span> : null}
        </div>
        {error.action ? <div className="-my-0.5 shrink-0">{error.action}</div> : null}
      </div>
      {children}
    </div>
  );
}

interface BoundaryProps {
  fallback?: ReactNode;
  kind: string;
  children: ReactNode;
}

class RichBlockErrorBoundary extends Component<BoundaryProps, { failed: boolean }> {
  /** What the renderer error ring records as this boundary (`renderer-errors.ts`). */
  static readonly diagnosticBoundary = "rich-block";

  state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  componentDidCatch(error: unknown, info: ErrorInfo): void {
    // Content-free: kind, an allowlisted error class, a one-way fingerprint and
    // the failing component's name. Never the block's source, the error's message
    // or a component stack location, which can hold a path or URL.
    const diagnostic = createLazyLoadFailureDiagnostic(error, info);
    log.warn("rich-block.render-failed", {
      kind: this.props.kind,
      errorType: diagnostic.errorType,
      fingerprint: diagnostic.fingerprint,
      component: diagnostic.componentChain[0],
    });
  }

  render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    return (
      <RichBlockError
        error={{
          title: "This block could not be displayed",
          detail: "The source is shown instead.",
          tone: "error",
        }}
      >
        {this.props.fallback}
      </RichBlockError>
    );
  }
}

/** A compact icon button for block toolbars with an accessible name and pressed state. */
export function RichToolbarButton({
  label,
  onClick,
  pressed,
  disabled,
  children,
  title,
}: {
  label: string;
  onClick: () => void;
  pressed?: boolean;
  disabled?: boolean;
  children: ReactNode;
  title?: string;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={pressed}
      title={title ?? label}
      disabled={disabled}
      onClick={onClick}
      data-rich-chrome="true"
      className={cn(
        "inline-flex h-6 min-w-6 select-none items-center justify-center gap-1 rounded px-1 text-muted-foreground outline-none transition-colors hover:bg-elevated hover:text-foreground focus-hairline disabled:pointer-events-none disabled:opacity-40 [&_svg]:size-3.5",
        pressed && "bg-elevated text-foreground",
      )}
    >
      {children}
    </button>
  );
}
