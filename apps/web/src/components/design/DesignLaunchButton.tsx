import { intentPreloadHandlers } from "@/lib/idle-preload";
import { useState } from "react";
import { lazyWithPreload } from "@/components/lazy-with-preload";
import { Paintbrush } from "lucide-react";
import type { CreatableTabType, CreateTabOptions } from "@/contexts/TerminalContext";
import { Button } from "@/components/ui/button";
import { LazyDialogSlot } from "@/components/LazyDialogSlot";

// Plan item 2003: the dialog loads on first open, not with the toolbar.
const DesignWorkspaceDialog = lazyWithPreload(
  async () => (await import("./DesignWorkspaceDialog")).DesignWorkspaceDialog,
);

const launchIntent = intentPreloadHandlers(DesignWorkspaceDialog.preload);

/**
 * Toolbar entry for design workspaces. It stays focusable and enabled whenever
 * an environment is selected: renderer health, tab capacity and environment
 * state are explained inside the dialog instead of hiding everything behind a
 * disabled button. Readiness is only probed when the dialog opens.
 */
export function DesignLaunchButton({
  environmentId,
  createTab,
}: {
  environmentId?: string;
  /**
   * Retained for callers; tab capacity no longer disables the entry because an
   * already-open design can always be focused and the library browsed.
   */
  disabled?: boolean;
  tabCount?: number;
  createTab: ((type: CreatableTabType, options?: CreateTabOptions) => boolean) | null;
}) {
  // The slot mounts the dialog on first use so the toolbar does no design
  // work until asked, then keeps it mounted so a draft brief survives closing.
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        variant="ghost"
        size="icon"
        className="h-8 w-8"
        aria-label="New design workspace"
        title="Design workspace"
        disabled={!environmentId}
        {...launchIntent}
        onClick={() => setOpen(true)}
      >
        <Paintbrush className="size-4" />
      </Button>
      {environmentId && (
        <LazyDialogSlot
          isLoading={DesignWorkspaceDialog.isLoading}
          onCancel={() => setOpen(false)}
          open={open}
          label="Loading design workspaces…"
        >
          <DesignWorkspaceDialog
            open={open}
            onOpenChange={setOpen}
            environmentId={environmentId}
            createTab={createTab}
          />
        </LazyDialogSlot>
      )}
    </>
  );
}
