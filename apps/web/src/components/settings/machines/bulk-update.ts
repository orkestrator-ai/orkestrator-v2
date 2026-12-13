import { incompatibility } from "@orkestrator/protocol/contract/errors";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  fleetSelectionProblem,
  type FleetSnapshot,
  type FleetTarget,
} from "@orkestrator/protocol/contract/domains/system";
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

/** How long the hook waits. Tests shorten these; nothing else changes them. */
export const fleetUpdateTimings = {
  /** How long the start reply is awaited before the request is looked up instead. */
  startReplyMs: 20_000,
  /** How long one progress read may take before the next one is tried. */
  readMs: 15_000,
  /** Between reads while no batch runs, and while one does. */
  idlePollMs: 5_000,
  activePollMs: 1_500,
};

/** What became of a start: admitted, refused with a reason, or not known. */
export type FleetStartResult =
  { status: "started" } | { status: "refused"; reason: string } | { status: "unconfirmed" };

const noReply = new Error("No reply from the command node");
function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(noReply), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

function reasonOf(cause: unknown): string {
  const text = cause instanceof Error ? cause.message : String(cause ?? "");
  return text.trim() || "The command node refused the update.";
}

/** Why these machines cannot be one batch, or null when they can. */
export function bulkSelectionProblem(machines: readonly MachineEntry[]): string | null {
  const missing = machines.find((entry) => !entry.nodeId || !entry.maintenance);
  if (missing) return "Connect to " + missing.name + " to update it.";
  return fleetSelectionProblem(machines.map((entry) => entry.nodeId!));
}

/** Only observe the command node. A read racing a submission loses its
 * subscription, and a lost or late start reply triggers a lookup of the same
 * request, never a resend. */
export function useFleetUpdate(owner: string | undefined) {
  const [snapshot, setSnapshot] = useState<FleetSnapshot | null>(null);
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const sending = useRef(false);
  const adopt = useCallback(
    (value: FleetSnapshot) =>
      setSnapshot((previous) =>
        previous?.installationId === value.installationId &&
        previous.operation &&
        previous.operation.operationId === value.operation?.operationId &&
        previous.operation.revision > value.operation.revision
          ? previous
          : value,
      ),
    [],
  );
  useEffect(() => {
    if (!owner || submitting) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      let delay = fleetUpdateTimings.idlePollMs;
      try {
        const value = await within(
          systemApi(commandScopeBackendClient).get_fleet_update({}),
          fleetUpdateTimings.readMs,
        );
        if (disposed) return;
        if (value.installationId !== owner) throw new Error("Machine identity changed");
        setError("");
        adopt(value);
        if (value.operation?.actions.includes("refresh")) delay = fleetUpdateTimings.activePollMs;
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
  }, [adopt, owner, submitting]);

  const current = snapshot?.installationId === owner ? snapshot : null;
  const operation = current?.operation;
  const running = submitting || !!operation?.actions.includes("refresh");
  const locked = !current || running || !!error;
  const start = async (
    machines: readonly MachineEntry[],
    choice: BulkUpdateChoice,
  ): Promise<FleetStartResult> => {
    if (error) return { status: "refused", reason: error };
    if (!current) return { status: "refused", reason: "Still reading the command node's updates." };
    if (running || sending.current)
      return { status: "refused", reason: "Another update is already running." };
    const problem = bulkSelectionProblem(machines);
    if (problem) return { status: "refused", reason: problem };
    const requestId = crypto.randomUUID();
    const api = systemApi(commandScopeBackendClient);
    sending.current = true;
    setSubmitting(true);
    try {
      let failure: unknown = null;
      try {
        await within(
          api.start_fleet_update({
            installationId: current.installationId,
            namespace: current.namespace,
            requestId,
            nodeIds: machines.map((entry) => entry.nodeId!),
            drain: choice.whenIdle ? "when-idle" : "now",
            maxWaitSeconds: choice.maxWaitSeconds,
          }),
          fleetUpdateTimings.startReplyMs,
        );
      } catch (cause) {
        failure = cause;
      }
      // Whatever the reply said, the exact request settles whether it was
      // admitted. A late reply to this request is ignored.
      let found: FleetSnapshot | null = null;
      try {
        found = await within(api.get_fleet_update({ requestId }), fleetUpdateTimings.readMs);
      } catch {
        found = null;
      }
      if (found?.operation && found.installationId === owner) {
        adopt(found);
        return { status: "started" };
      }
      if (failure === null) return { status: "started" };
      // The command node answered without admitting it: nothing was submitted.
      if (failure !== noReply && found) return { status: "refused", reason: reasonOf(failure) };
      return { status: "unconfirmed" };
    } finally {
      sending.current = false;
      setSubmitting(false);
    }
  };
  return { start, locked, running, operation, error, loading: !current && !error };
}
