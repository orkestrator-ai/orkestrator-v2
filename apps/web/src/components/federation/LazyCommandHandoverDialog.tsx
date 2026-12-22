import { useEffect, useState } from "react";
import { lazyWithPreload } from "@/components/lazy-with-preload";
import { LazyDialogSlot } from "@/components/LazyDialogSlot";
import { onCommandHandoverRequest, type HandoverTarget } from "@/lib/command-handover";

const CommandHandoverDialog = lazyWithPreload(
  async () => (await import("@/components/layout/shell-features")).CommandHandoverDialog,
);

/**
 * The command handover dialog, loaded on its first request rather than with
 * the shell. This wrapper listens for the request, so one made before the
 * dialog's code arrives is kept. The code is in the shell features' chunk,
 * which the idle list already warms. Each request gets a fresh dialog.
 */
export function LazyCommandHandoverDialog() {
  const [request, setRequest] = useState<{ id: number; target: HandoverTarget | null }>({
    id: 0,
    target: null,
  });
  useEffect(
    () => onCommandHandoverRequest((target) => setRequest(({ id }) => ({ id: id + 1, target }))),
    [],
  );
  const { id, target } = request;
  // A dialog replaced by a newer request must not close that one.
  const close = () =>
    setRequest((current) => (current.id === id ? { ...current, target: null } : current));
  return (
    <LazyDialogSlot
      nested
      isLoading={CommandHandoverDialog.isLoading}
      onCancel={close}
      open={target !== null}
      label="Loading the command node change…"
    >
      {target ? <CommandHandoverDialog key={id} target={target} onClose={close} /> : null}
    </LazyDialogSlot>
  );
}
