import { useCallback, useEffect, useState } from "react";
import { lazyWithPreload } from "@/components/lazy-with-preload";
import { LazyDialogSlot } from "@/components/LazyDialogSlot";
import { onCommandHandoverRequest, type HandoverTarget } from "@/lib/command-handover";

const CommandHandoverDialog = lazyWithPreload(
  async () => (await import("@/components/layout/shell-features")).CommandHandoverDialog,
);

/**
 * The command node handover, loaded on its first request rather than with the
 * shell. The request is held here, so one made before the code has arrived is
 * not lost; cancelling the loading overlay drops it before anything is read
 * or changed.
 */
export function LazyCommandHandoverDialog() {
  const [request, setRequest] = useState<{ id: number; target: HandoverTarget } | null>(null);
  useEffect(
    () =>
      onCommandHandoverRequest((target) =>
        setRequest((current) => ({ id: (current?.id ?? 0) + 1, target })),
      ),
    [],
  );
  // Stable for one request. A dialog that settles late must not close the
  // request that replaced it.
  const close = useCallback(
    () => setRequest((current) => (current === request ? null : current)),
    [request],
  );
  return (
    <LazyDialogSlot
      nested
      isLoading={CommandHandoverDialog.isLoading}
      onCancel={close}
      open={request !== null}
      label="Loading the command node change…"
    >
      {request ? (
        <CommandHandoverDialog key={request.id} target={request.target} onClose={close} />
      ) : null}
    </LazyDialogSlot>
  );
}
