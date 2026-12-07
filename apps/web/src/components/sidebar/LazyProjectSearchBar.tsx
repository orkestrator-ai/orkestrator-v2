import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
} from "react";
import { LazyDialogLoadingFallback, LazyLoadBoundary } from "@/components/LazyLoadBoundary";
import { lazyWithPreload } from "@/components/lazy-with-preload";
import { intentPreloadHandlers } from "@/lib/idle-preload";
import { onAppShortcut } from "@/lib/app-shortcuts";
import { MOBILE_SHELL_MEDIA_QUERY } from "@/lib/mobile-shell";
import { useUIChromeStore } from "@/stores/uiChromeStore";
import type { ProjectSearchBar as ProjectSearchBarType } from "./ProjectSearchBar";
import { ProjectSearchTrigger, projectSearchBarClassName } from "./ProjectSearchTrigger";

const ProjectSearchBar = lazyWithPreload(
  async () => (await import("./ProjectSearchBar")).ProjectSearchBar,
);

/**
 * Fetches the command palette's code ahead of its first open (plan item
 * 1001): from the idle list after first paint, since ⌘K gives no warning,
 * and when the pointer or focus reaches the trigger.
 */
export function preloadProjectSearch(): Promise<unknown> {
  return ProjectSearchBar.preload();
}

const triggerIntent = intentPreloadHandlers(preloadProjectSearch);

/** What typing does to the query the palette will open with. */
function applyTypeAhead(query: string, key: string): string {
  return key === "Backspace" ? query.slice(0, -1) : query + key;
}

type ProjectSearchBarProps = Omit<
  ComponentProps<typeof ProjectSearchBarType>,
  "defaultOpen" | "restoreFocusTo"
>;

/** Reports once the content of its Suspense boundary has committed. */
function Committed({ onCommit }: { onCommit: () => void }) {
  useLayoutEffect(onCommit, [onCommit]);
  return null;
}

/**
 * The sidebar's search, as the shell loads it (plan item 2003): the trigger
 * and the ⌘K shortcut, with the command palette's code fetched on the first
 * click or shortcut. The palette then mounts already open and owns both from
 * there on, exactly as when it was imported with the shell.
 */
export function LazyProjectSearchBar(props: ProjectSearchBarProps) {
  const iconOnly = props.iconOnly ?? false;
  /**
   * Where focus was at the first activation; the palette returns it there on
   * dismiss. This trigger unmounts once the palette (with its own trigger)
   * has loaded, so focus on it is handed over as `"trigger"`.
   */
  const [activation, setActivation] = useState<{
    restoreFocusTo: HTMLElement | "trigger" | null;
  } | null>(null);
  const [loaded, setLoaded] = useState(false);
  /** Keys typed while the palette's code loads; it opens with them in its field. */
  const [typedAhead, setTypedAhead] = useState("");
  const triggerRef = useRef<HTMLButtonElement>(null);
  const activate = useCallback(() => {
    const active = document.activeElement;
    const restoreFocusTo =
      active !== null && active === triggerRef.current
        ? "trigger"
        : active instanceof HTMLElement
          ? active
          : null;
    setActivation((current) => current ?? { restoreFocusTo });
  }, []);
  const markLoaded = useCallback(() => setLoaded(true), []);
  const getReturnFocus = () =>
    activation?.restoreFocusTo === "trigger"
      ? triggerRef.current
      : (activation?.restoreFocusTo ?? null);
  const dismiss = () => {
    setActivation(null);
    setTypedAhead("");
  };
  const cancel = () => {
    const target = getReturnFocus();
    dismiss();
    if (target?.isConnected) target.focus();
  };

  const toggle = useEffectEvent(() => {
    if (activation) {
      cancel();
      return;
    }
    const chrome = useUIChromeStore.getState();
    if (!window.matchMedia(MOBILE_SHELL_MEDIA_QUERY).matches && !chrome.sidebarOpen) {
      chrome.toggleSidebar();
    }
    activate();
  });
  useEffect(() => {
    if (loaded) return;
    return onAppShortcut("search-projects", () => toggle());
  }, [loaded]);

  return (
    <>
      {!loaded && (
        <div data-testid="project-search-bar" className={projectSearchBarClassName(iconOnly)}>
          <ProjectSearchTrigger
            ref={triggerRef}
            iconOnly={iconOnly}
            onClick={activate}
            {...triggerIntent}
          />
        </div>
      )}
      {activation && (
        <LazyLoadBoundary
          loadingFallback={
            <LazyDialogLoadingFallback
              label="Loading search…"
              onCancel={dismiss}
              getReturnFocus={getReturnFocus}
              onTypeAhead={(key) => setTypedAhead((query) => applyTypeAhead(query, key))}
            />
          }
        >
          <ProjectSearchBar
            {...props}
            defaultOpen
            initialQuery={typedAhead}
            restoreFocusTo={activation.restoreFocusTo}
          />
          <Committed onCommit={markLoaded} />
        </LazyLoadBoundary>
      )}
    </>
  );
}
