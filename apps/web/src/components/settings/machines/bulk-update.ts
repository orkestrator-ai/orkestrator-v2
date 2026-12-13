import { toast } from "sonner";
import { incompatibility } from "@orkestrator/protocol/contract/errors";
import { useEffect, useRef, useState } from "react";
import type { FleetSnapshot, FleetTarget } from "@orkestrator/protocol/contract/domains/system";
import { systemApi } from "@/lib/node-scope/domains/system";
import { commandScopeBackendClient } from "@/lib/portal/command-scope";
import type { BulkUpdateChoice } from "./BulkUpdateDialog";
import type { MachineEntry } from "./machine-list";

export type BulkUpdateOutcome = FleetTarget;
export const descriptions = {
  queued: "Waiting to check",
  checking: "Checking for the newest release…",
  submitting: "Confirming the update request…",
  accepted: "Update accepted · waiting for completion",
  current: "Already on the newest release",
  succeeded: "Update completed",
  busy: "An update was already in progress",
  unsupported: "This machine cannot update from here",
  offline: "Machine offline",
  timeout: "Update check timed out",
  unknown: "Update unconfirmed · check this machine before retrying",
  failed: "Update failed",
  cancelled: "Update cancelled",
  postponed: "Restart postponed",
} satisfies Record<FleetTarget["state"], string>;

export function summarizeBulkUpdate(targets: readonly FleetTarget[]) {
  const counts = new Map<string, number>();
  for (const { state } of targets) {
    const label = {
      queued: "queued",
      checking: "checking",
      submitting: "awaiting confirmation",
      accepted: "accepted",
      current: "already current",
      succeeded: "completed",
      busy: "already updating",
      unsupported: "unsupported",
      offline: "offline",
      timeout: "timed out",
      unknown: "unconfirmed",
      failed: "failed",
      cancelled: "cancelled",
      postponed: "postponed",
    }[state];
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return Array.from(counts, ([label, count]) => count + " " + label).join(" · ");
}

/** Only observe the command node. A read racing a submission loses its
 * subscription, and a lost start reply triggers a lookup, never a resend. */
export function useFleetUpdate(owner: string | undefined) {
  const [snapshot, setSnapshot] = useState<FleetSnapshot | null>(null);
  const [error, setError] = useState("");
  const [request, setRequest] = useState<string>();
  const [submitting, setSubmitting] = useState(false);
  const sending = useRef(false);
  useEffect(() => {
    if (!owner || submitting) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      let delay = 5000;
      try {
        const api = systemApi(commandScopeBackendClient);
        let value = await api.get_fleet_update(request ? { requestId: request } : {});
        if (disposed) return;
        if (request && !value.operation) {
          value = await api.get_fleet_update({});
          if (disposed) return;
          toast.warning(
            "Could not confirm this request. Check machine status before trying again.",
          );
        }
        setError("");
        if (value.installationId !== owner) throw new Error("Machine identity changed");
        setSnapshot((previous) =>
          previous?.installationId === owner &&
          previous.operation &&
          previous.operation.operationId === value.operation?.operationId &&
          previous.operation.revision > value.operation.revision
            ? previous
            : value,
        );
        if (request) {
          sending.current = false;
          setRequest(undefined);
          return;
        }
        if (value.operation?.actions.includes("refresh")) delay = 1500;
      } catch (cause) {
        if (!disposed && incompatibility(cause, "get_fleet_update")) {
          setError("Update the command node to use fleet updates.");
          return;
        }
        if (!disposed) setError("Fleet updates unavailable. Reconnecting to the command node…");
      }
      if (!disposed) timer = setTimeout(read, delay);
    }
    void read();
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [owner, request, submitting]);

  const current = snapshot?.installationId === owner ? snapshot : null;
  const operation = current?.operation;
  const running = submitting || !!request || !!operation?.actions.includes("refresh");
  const locked = !current || running || !!error;
  const start = (machines: readonly MachineEntry[], choice: BulkUpdateChoice) => {
    if (
      !current ||
      locked ||
      sending.current ||
      machines.some((entry) => !entry.nodeId || !entry.maintenance)
    )
      return;
    const requestId = crypto.randomUUID();
    sending.current = true;
    setSubmitting(true);
    void systemApi(commandScopeBackendClient)
      .start_fleet_update({
        installationId: current.installationId,
        namespace: current.namespace,
        requestId,
        nodeIds: machines.map((entry) => entry.nodeId!),
        drain: choice.whenIdle ? "when-idle" : "now",
        maxWaitSeconds: choice.maxWaitSeconds,
      })
      .catch(() => undefined)
      .then(() => {
        setRequest(requestId);
        setSubmitting(false);
      });
  };
  return { start, locked, running, operation, error, loading: !current && !error };
}
