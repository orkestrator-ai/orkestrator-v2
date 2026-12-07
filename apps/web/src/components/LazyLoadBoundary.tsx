import {
  Component,
  Suspense,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type ErrorInfo,
  type ReactNode,
} from "react";
import { flushSync } from "react-dom";
import { AlertTriangle, Loader2 } from "lucide-react";
import { createLogger } from "@/lib/logger";
import { Button } from "@/components/ui/button";
import {
  createLazyLoadFailureDiagnostic,
  isModuleLoadError,
  type LazyLoadFailureDiagnostic,
} from "@/lib/failure-diagnostic";
import { cn } from "@/lib/utils";

const log = createLogger("web.react");

// Re-exported for the boundaries and tests that already import them from here.
export { createLazyLoadFailureDiagnostic, isModuleLoadError, type LazyLoadFailureDiagnostic };

export interface LazyLoadErrorDetails {
  /**
   * True when the chunk itself could not be fetched or evaluated. False when a
   * module loaded fine and then threw while rendering — the boundary catches
   * both, but only the first is fixed by reloading for a fresh copy.
   */
  isModuleLoadError: boolean;
  onReload: () => void;
  /** Retry this boundary without reloading the application. */
  onRetry: () => void;
}

function resetKeysChanged(
  previous: readonly unknown[] | undefined,
  current: readonly unknown[] | undefined,
): boolean {
  if (!previous || !current) return previous !== current;
  return (
    previous.length !== current.length ||
    current.some((value, index) => !Object.is(value, previous[index]))
  );
}

interface LazyLoadErrorBoundaryProps {
  children: ReactNode;
  renderError: (details: LazyLoadErrorDetails) => ReactNode;
  onReload: () => void;
  resetKeys?: readonly unknown[];
  /**
   * Called with the bounded diagnostic when a failure is caught. Owners use
   * this to discard module-level state (persisted scroll snapshots, caches)
   * that outlives the remount — without it, state that contributed to the
   * crash replays the identical crash on every retry, so the "Retry view"
   * affordance can never succeed.
   */
  onError?: (diagnostic: LazyLoadFailureDiagnostic) => void;
}

interface LazyLoadErrorBoundaryState {
  failed: boolean;
  isModuleLoadError: boolean;
}

class LazyLoadErrorBoundary extends Component<
  LazyLoadErrorBoundaryProps,
  LazyLoadErrorBoundaryState
> {
  /** What the renderer error ring records as this boundary (`renderer-errors.ts`). */
  static readonly diagnosticBoundary = "lazy-view";

  state: LazyLoadErrorBoundaryState = {
    failed: false,
    isModuleLoadError: false,
  };

  static getDerivedStateFromError(error: unknown): LazyLoadErrorBoundaryState {
    return { failed: true, isModuleLoadError: isModuleLoadError(error) };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    // Never log the exception itself. Loader messages and component stacks can
    // contain chunk URLs, absolute paths, transcript text, or file contents.
    // The bounded diagnostic keeps only an allowlisted type, a one-way
    // fingerprint and component names extracted without source locations.
    const diagnostic = createLazyLoadFailureDiagnostic(error, info);
    log.error("lazy-view.failed", {
      kind: diagnostic.kind,
      errorType: diagnostic.errorType,
      fingerprint: diagnostic.fingerprint,
      componentChain: diagnostic.componentChain.join(" > "),
    });
    try {
      this.props.onError?.(diagnostic);
    } catch {
      // A cleanup hook must not replace the fallback with a second crash.
    }
  }

  componentDidUpdate(previousProps: LazyLoadErrorBoundaryProps): void {
    if (this.state.failed && resetKeysChanged(previousProps.resetKeys, this.props.resetKeys)) {
      this.retry();
    }
  }

  private retry = (): void => {
    this.setState({ failed: false, isModuleLoadError: false });
  };

  render(): ReactNode {
    if (this.state.failed) {
      return this.props.renderError({
        isModuleLoadError: this.state.isModuleLoadError,
        onReload: this.props.onReload,
        onRetry: this.retry,
      });
    }

    return this.props.children;
  }
}

function errorCopy(isModuleLoad: boolean): { title: string; detail: string } {
  return isModuleLoad
    ? {
        title: "This part of the app failed to load",
        detail: "Reload the application to fetch a fresh copy.",
      }
    : {
        title: "Something went wrong in this view",
        detail: "Retry this view, or reload the application if it fails again.",
      };
}

/**
 * App-level failure surface. Use for boundaries that already own the whole
 * screen — a modal dialog, or a mount that has no visible container of its own.
 */
export function LazyLoadOverlayErrorFallback({
  isModuleLoadError: isModuleLoad,
  onReload,
  onRetry,
}: LazyLoadErrorDetails) {
  const { title, detail } = errorCopy(isModuleLoad);
  return (
    <div className="fixed inset-0 z-[100] grid place-items-center bg-background/80 p-6 backdrop-blur-sm">
      <div
        role="alert"
        className="flex max-w-md flex-col items-center gap-3 rounded-lg border border-destructive/40 bg-card p-6 text-center"
      >
        <AlertTriangle className="h-7 w-7 text-failure" />
        <div>
          <p className="font-medium">{title}</p>
          <p className="mt-1 text-sm text-muted-foreground">{detail}</p>
        </div>
        <div className="flex flex-wrap justify-center gap-2">
          {!isModuleLoad && <Button onClick={onRetry}>Retry view</Button>}
          <Button variant={isModuleLoad ? "default" : "outline"} onClick={onReload}>
            Reload application
          </Button>
        </div>
      </div>
    </div>
  );
}

/**
 * Failure surface scoped to one container. A tab that is not on screen must not
 * take the whole application with it, so this fills its positioned ancestor and
 * hides entirely when the container is not visible.
 */
export function LazyLoadInlineErrorFallback({
  isModuleLoadError: isModuleLoad,
  onReload,
  onRetry,
  isVisible = true,
}: LazyLoadErrorDetails & { isVisible?: boolean }) {
  const { title, detail } = errorCopy(isModuleLoad);
  return (
    <div
      className={cn(
        "absolute inset-0 grid place-items-center bg-background/80 p-6",
        isVisible ? "z-10 pointer-events-auto" : "hidden",
      )}
    >
      <div
        role="alert"
        className="flex max-w-md flex-col items-center gap-3 rounded-lg border border-destructive/40 bg-card p-6 text-center"
      >
        <AlertTriangle className="h-7 w-7 text-failure" />
        <div>
          <p className="font-medium">{title}</p>
          <p className="mt-1 text-sm text-muted-foreground">{detail}</p>
        </div>
        <div className="flex flex-wrap justify-center gap-2">
          {!isModuleLoad && <Button onClick={onRetry}>Retry view</Button>}
          <Button variant={isModuleLoad ? "default" : "outline"} onClick={onReload}>
            Reload application
          </Button>
        </div>
      </div>
    </div>
  );
}

interface LazyLoadBoundaryProps {
  children: ReactNode;
  loadingFallback?: ReactNode;
  /**
   * Renders the failure state. Defaults to an app-level overlay; pass a scoped
   * renderer when this boundary covers only part of the screen.
   */
  renderError?: (details: LazyLoadErrorDetails) => ReactNode;
  onReload?: () => void;
  /** Retry a failed child when any authoritative generation value changes. */
  resetKeys?: readonly unknown[];
  /** Discard state that outlives the remount; see LazyLoadErrorBoundaryProps. */
  onError?: (diagnostic: LazyLoadFailureDiagnostic) => void;
}

export function LazyLoadBoundary({
  children,
  loadingFallback = null,
  renderError = (details) => <LazyLoadOverlayErrorFallback {...details} />,
  onReload = () => window.location.reload(),
  resetKeys,
  onError,
}: LazyLoadBoundaryProps) {
  return (
    <LazyLoadErrorBoundary
      renderError={renderError}
      onReload={onReload}
      resetKeys={resetKeys}
      onError={onError}
    >
      <Suspense fallback={loadingFallback}>{children}</Suspense>
    </LazyLoadErrorBoundary>
  );
}

/**
 * How long a lazy dialog's loading overlay holds back (plan item 1001): a
 * chunk that arrives sooner, as a cached or preloaded one does, opens its
 * dialog with no overlay at all.
 */
export const LAZY_DIALOG_OVERLAY_DELAY_MS = 150;

/** A key that types a character, rather than a shortcut or a control key. */
function isTypedCharacter(event: KeyboardEvent): boolean {
  return event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey;
}

function isActivationKey(event: KeyboardEvent): boolean {
  return event.key === "Enter" || event.key === " " || event.key === "Spacebar";
}

/**
 * Stands in for a lazy dialog while its code loads. It takes focus at once,
 * so keys typed meanwhile do not land in whatever had it, but shows nothing
 * for `LAZY_DIALOG_OVERLAY_DELAY_MS`; only a slower load shows the overlay.
 *
 * With `onCancel`, Escape cancels and focus goes back where it was. Focus
 * sits on the overlay itself rather than on Cancel, so a Space or Enter
 * typed for the dialog does not cancel it; Tab moves focus to Cancel, and
 * from there those keys press it. `onTypeAhead` receives each character
 * (and Backspace) typed meanwhile, for a dialog that opens with a text field.
 */
export function LazyDialogLoadingFallback({
  label = "Loading…",
  onCancel,
  getReturnFocus,
  onTypeAhead,
  delayMs = LAZY_DIALOG_OVERLAY_DELAY_MS,
}: {
  label?: string;
  onCancel?: () => void;
  getReturnFocus?: () => HTMLElement | null;
  onTypeAhead?: (key: string) => void;
  /** Overrides the overlay's delay; tests pass 0 to see it at once. */
  delayMs?: number;
}) {
  const [visible, setVisible] = useState(delayMs <= 0);
  const focusSink = useRef<HTMLDivElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  const cancel = () => {
    // Remove the focused loading control before moving focus back. Escape
    // arrives through a native listener, where React can batch the close.
    flushSync(() => onCancel?.());
    const previous = previousFocus.current;
    if (previous?.isConnected && previous !== document.body && previous.getClientRects().length) {
      previous.focus();
    } else {
      getReturnFocus?.()?.focus();
    }
  };
  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    const stop = () => {
      event.preventDefault();
      event.stopPropagation();
    };
    if (event.key === "Escape") {
      stop();
      cancel();
      return;
    }
    if (event.key === "Tab") {
      stop();
      // The overlay's only control: Tab (either way) reaches it.
      cancelButton.current?.focus();
      return;
    }
    const onCancelButton =
      cancelButton.current !== null && document.activeElement === cancelButton.current;
    if (onCancelButton && isActivationKey(event)) return;
    if (onTypeAhead && (isTypedCharacter(event) || event.key === "Backspace")) {
      stop();
      onTypeAhead(event.key);
      return;
    }
    if (isActivationKey(event)) stop();
  });
  const cancellable = onCancel !== undefined;
  useLayoutEffect(() => {
    if (!cancellable) return;
    const active = document.activeElement;
    const ours = active === focusSink.current || active === cancelButton.current;
    // Strict Mode can run this effect again with the overlay already focused.
    if (!ours) {
      previousFocus.current = active instanceof HTMLElement ? active : null;
      focusSink.current?.focus({ preventScroll: true });
    }
    const keyDown = (event: KeyboardEvent) => onKeyDown(event);
    window.addEventListener("keydown", keyDown, true);
    return () => window.removeEventListener("keydown", keyDown, true);
  }, [cancellable]);
  useEffect(() => {
    if (visible) return;
    const timer = setTimeout(() => setVisible(true), delayMs);
    return () => clearTimeout(timer);
  }, [delayMs, visible]);

  return (
    <div
      ref={focusSink}
      tabIndex={-1}
      data-testid="lazy-dialog-loading"
      data-state={visible ? "visible" : "pending"}
      className={cn(
        "fixed inset-0 z-[100] grid place-items-center outline-none",
        visible ? "bg-background/70 backdrop-blur-sm" : "pointer-events-none",
      )}
    >
      {visible && (
        <div className="flex items-center gap-3 rounded-md border border-border bg-card px-4 py-3 text-sm text-muted-foreground">
          <div role="status" aria-label={label} className="flex items-center gap-2">
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            <span>{label}</span>
          </div>
          {cancellable && (
            <Button ref={cancelButton} type="button" variant="outline" size="sm" onClick={cancel}>
              Cancel
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
