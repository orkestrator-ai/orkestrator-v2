import { useContext } from "react";
import { LazyLoadBoundary, LazyLoadInlineErrorFallback } from "@/components/LazyLoadBoundary";
import { WORKSPACE_TOOLBAR_CLASS } from "@/components/pane-layout/TabShell";
import { Skeleton } from "@/components/ui/skeleton";
import { useUIStore } from "@/stores/uiStore";
import { LoadedActionBar, useWorkspaceShellLoaded } from "./LazyWorkspaceShell";
import { MobileToolsOpenContext } from "./mobile-tools-context";

interface ActionBarProps {
  presentation?: "bar" | "grid";
}

function ActionBarPlaceholder({ presentation }: Required<ActionBarProps>) {
  if (presentation === "bar") {
    return (
      <div role="status" aria-label="Loading tools" className={WORKSPACE_TOOLBAR_CLASS}>
        <Skeleton className="ml-2 h-6 w-48" />
      </div>
    );
  }
  return (
    <div
      role="status"
      aria-label="Loading tools"
      className="grid grid-cols-2 gap-2 rounded-xl border border-border/80 bg-chrome p-2 shadow-2xl shadow-black/50"
    >
      <Skeleton className="h-11" />
      <Skeleton className="h-11" />
      <Skeleton className="h-11" />
      <Skeleton className="h-11" />
    </div>
  );
}

/**
 * The toolbar, whose code loads on demand. While a phone's tools are closed and
 * nothing is selected it has nothing to act on, so it does not ask for the code
 * itself; it mounts as soon as something else has loaded it.
 */
export function ActionBar({ presentation = "bar" }: ActionBarProps) {
  const toolsOpen = useContext(MobileToolsOpenContext);
  const hasSelection = useUIStore(
    (state) => state.selectedEnvironmentId !== null || state.selectedProjectId !== null,
  );
  const loaded = useWorkspaceShellLoaded();
  const placeholder = <ActionBarPlaceholder presentation={presentation} />;
  if (!toolsOpen && !hasSelection && !loaded) return placeholder;
  return (
    <LazyLoadBoundary
      loadingFallback={placeholder}
      renderError={(details) => <LazyLoadInlineErrorFallback {...details} inFlow />}
    >
      <LoadedActionBar presentation={presentation} />
    </LazyLoadBoundary>
  );
}
