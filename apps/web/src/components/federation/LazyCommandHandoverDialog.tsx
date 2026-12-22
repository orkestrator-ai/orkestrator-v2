import { useEffect, useState } from "react";
import { lazyWithPreload } from "@/components/lazy-with-preload";
import { LazyDialogSlot } from "@/components/LazyDialogSlot";
import { onCommandHandoverRequest, type HandoverTarget } from "@/lib/command-handover";

const CommandHandoverDialog = lazyWithPreload(
  async () => (await import("@/components/layout/shell-features")).CommandHandoverDialog,
);

/**
 * The command handover dialog, loaded on its first request with the other
 * on-demand shell features (`shell-features.ts`). It hears the request here,
 * so one made before the code arrives is kept; each request gets a fresh dialog.
 */
export function LazyCommandHandoverDialog() {
  const [request, setRequest] = useState<{ id: number; target: HandoverTarget } | null>(null);
  useEffect(() => {
    let id = 0;
    return onCommandHandoverRequest((target) => setRequest({ id: ++id, target }));
  }, []);
  // A dialog that settles late must not close the request that replaced it.
  const close = () => setRequest((current) => (current === request ? null : current));
  return (
    <LazyDialogSlot
      isLoading={CommandHandoverDialog.isLoading}
      onCancel={close}
      open={request !== null}
      label="Loading the command node change…"
    >
      {request && (
        <CommandHandoverDialog key={request.id} target={request.target} onClose={close} />
      )}
    </LazyDialogSlot>
  );
}
