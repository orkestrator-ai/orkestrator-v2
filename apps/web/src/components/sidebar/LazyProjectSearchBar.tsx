import { lazy, useCallback, useEffect, useRef, useState, type ComponentProps } from "react";
import { LazyDialogLoadingFallback, LazyLoadBoundary } from "@/components/LazyLoadBoundary";
import { onAppShortcut } from "@/lib/app-shortcuts";
import { MOBILE_SHELL_MEDIA_QUERY } from "@/lib/mobile-shell";
import { useUIChromeStore } from "@/stores/uiChromeStore";
import type { ProjectSearchBar as ProjectSearchBarType } from "./ProjectSearchBar";
import { ProjectSearchTrigger, projectSearchBarClassName } from "./ProjectSearchTrigger";

const ProjectSearchBar = lazy(async () => ({
  default: (await import("./ProjectSearchBar")).ProjectSearchBar,
}));

type ProjectSearchBarProps = Omit<
  ComponentProps<typeof ProjectSearchBarType>,
  "defaultOpen" | "restoreFocusTo"
>;

/** Reports once the content of its Suspense boundary has committed. */
function Committed({ onCommit }: { onCommit: () => void }) {
  useEffect(onCommit, [onCommit]);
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

  // Until the palette has mounted (and registered its own handler), the
  // shortcut activates it. A second press while it loads is absorbed: the
  // palette opens once, as asked.
  useEffect(() => {
    if (loaded) return;
    return onAppShortcut("search-projects", () => {
      const chrome = useUIChromeStore.getState();
      if (!window.matchMedia(MOBILE_SHELL_MEDIA_QUERY).matches && !chrome.sidebarOpen) {
        chrome.toggleSidebar();
      }
      activate();
    });
  }, [activate, loaded]);

  const trigger = (
    <div data-testid="project-search-bar" className={projectSearchBarClassName(iconOnly)}>
      <ProjectSearchTrigger ref={triggerRef} iconOnly={iconOnly} onClick={activate} />
    </div>
  );
  if (!activation) return trigger;
  return (
    <LazyLoadBoundary
      loadingFallback={
        <>
          {trigger}
          <LazyDialogLoadingFallback label="Loading search…" />
        </>
      }
    >
      <ProjectSearchBar {...props} defaultOpen restoreFocusTo={activation.restoreFocusTo} />
      <Committed onCommit={markLoaded} />
    </LazyLoadBoundary>
  );
}
