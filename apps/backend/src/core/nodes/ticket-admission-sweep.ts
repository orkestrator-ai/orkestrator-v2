import type { NodeMode } from "@orkestrator/protocol/command-nodes";

/**
 * The periodic ticket admission recovery pass (docs/architecture/
 * backend-operations.md, "Ticket build admission"). One pass at a time: a
 * slow owner read must not stack passes. A leaf admits nothing, so it never
 * reconciles; the mode is read on every pass, since a machine can change
 * mode while running. A failed pass is retried by the next one.
 */
export function createTicketAdmissionSweep(
  mode: () => NodeMode,
  reconcile: () => Promise<void>,
): () => boolean {
  let running = false;
  return () => {
    if (running || mode() === "leaf") return false;
    running = true;
    void Promise.resolve()
      .then(reconcile)
      .catch(() => undefined)
      .finally(() => {
        running = false;
      });
    return true;
  };
}
