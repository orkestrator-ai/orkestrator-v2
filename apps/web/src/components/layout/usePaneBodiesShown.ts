import { startTransition, useEffect, useState } from "react";
import { getAllLeaves, usePaneLayoutStore } from "@/stores/paneLayoutStore";

/**
 * Whether the selected environment's pane bodies may mount. After a switch
 * they wait until the sidebar row and the incoming tab bars have had a frame
 * of their own, because the bodies are the expensive part (ui-performance
 * 3001, NV-8).
 *
 * The tab bars come from the pane layout, which a first visit still has to
 * read. The wait therefore starts once that layout is here, not at the click:
 * counted from the click it could run out first, and the tab bars then
 * appeared only together with the bodies. The environment selected at mount
 * does not wait.
 */
export function usePaneBodiesShown(selectedEnvironmentId: string | null): boolean {
  const [bodyEnvironmentId, setBodyEnvironmentId] = useState(selectedEnvironmentId);
  const layoutReady = usePaneLayoutStore((state) => {
    if (!selectedEnvironmentId) return false;
    if (state.hydration.get(selectedEnvironmentId) === "done") return true;
    // A build tab can be inserted, and shown, before the layout read settles.
    const root = state.environments.get(selectedEnvironmentId)?.root;
    return root !== undefined && getAllLeaves(root).some((leaf) => leaf.tabs.length > 0);
  });

  useEffect(() => {
    if (bodyEnvironmentId === selectedEnvironmentId) return;
    // Without a layout, only forget the environment that was left, so going
    // back to it waits for its tab bars too.
    const next = layoutReady ? selectedEnvironmentId : null;
    if (next === bodyEnvironmentId) return;
    let bodyFrame = 0;
    const tabFrame = requestAnimationFrame(() => {
      bodyFrame = requestAnimationFrame(() => {
        startTransition(() => setBodyEnvironmentId(next));
      });
    });
    return () => {
      cancelAnimationFrame(tabFrame);
      cancelAnimationFrame(bodyFrame);
    };
  }, [bodyEnvironmentId, layoutReady, selectedEnvironmentId]);

  return bodyEnvironmentId === selectedEnvironmentId;
}
