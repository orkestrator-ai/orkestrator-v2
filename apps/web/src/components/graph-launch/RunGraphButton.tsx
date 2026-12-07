import { intentPreloadHandlers } from "@/lib/idle-preload";
import { useState } from "react";
import { lazyWithPreload } from "@/components/lazy-with-preload";
import { GraphPlayIcon } from "@/components/icons/GraphPlayIcon";
import { Button } from "@/components/ui/button";
import { LazyDialogSlot } from "@/components/LazyDialogSlot";
import { openLaunchedGraphRun } from "./open-launched-run";
import { useScopesWithCommandFallback } from "@/lib/node-scope/providers";

// Plan item 2003: the dialog loads on first open, not with the toolbar.
const GraphLaunchDialog = lazyWithPreload(
  async () => (await import("./GraphLaunchDialog")).GraphLaunchDialog,
);

const launchIntent = intentPreloadHandlers(GraphLaunchDialog.preload);

/**
 * "Run graph…" in the environment action bar (item 214, D17): opens the
 * launch dialog with the template picker, the current environment
 * preselected, and opens the run's tab here once it launches. The dialog is
 * mounted on first use, so the toolbar does no graph work until asked.
 */
export function RunGraphButton({
  environmentId,
  projectId,
  showLabel = false,
}: {
  environmentId?: string;
  projectId?: string | null;
  showLabel?: boolean;
}) {
  // The environment's node: the launched run opens in its pane layout (plan item 4007).
  const launchScope = useScopesWithCommandFallback().scope;
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        variant="ghost"
        size="icon"
        className="h-8 w-8"
        aria-label="Run graph…"
        title="Run graph…"
        disabled={!environmentId || !projectId}
        {...launchIntent}
        onClick={() => setOpen(true)}
      >
        <GraphPlayIcon className="size-4" />
        {showLabel && <span className="truncate text-xs">Run graph…</span>}
      </Button>
      {environmentId && projectId && (
        <LazyDialogSlot
          isLoading={GraphLaunchDialog.isLoading}
          onCancel={() => setOpen(false)}
          open={open}
          label="Loading graph launch…"
        >
          <GraphLaunchDialog
            open={open}
            onOpenChange={setOpen}
            projectId={projectId}
            environmentId={environmentId}
            onLaunched={(result) =>
              openLaunchedGraphRun({ result, environmentId, scope: launchScope })
            }
          />
        </LazyDialogSlot>
      )}
    </>
  );
}
