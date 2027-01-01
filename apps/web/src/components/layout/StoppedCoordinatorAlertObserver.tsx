import { useEffect } from "react";
import { incompatibility } from "@orkestrator/protocol/contract/errors";
import {
  STANDING_WAKE_STOP_REASONS,
  type StandingWakeStopReason,
} from "@orkestrator/protocol/coordinator-standing-wake";
import type { BackendId } from "@orkestrator/protocol/federation";
import { RESOURCE_CHANGED_EVENT } from "@orkestrator/protocol/resource-events";
import * as backend from "@/lib/backend";
import type { StoppedCoordinator } from "@/lib/backend";
import { subscribeCommandNodeEvents, subscribeNodeEvents } from "@/lib/federation/node-events";
import { useAlertsStore, type AlertSource } from "@/stores/alertsStore";

/** `setTimeout` keeps a delay in 32 bits. */
const MAX_TIMER_MS = 2 ** 31 - 1;
/** How soon to ask again about an end that passed here but not yet on its machine. */
const CLOCK_SKEW_RETRY_MS = 60_000;

/**
 * How long until the first of these stops ends with its instruction, or
 * undefined when none has an end time. That end changes no record, so no event
 * tells of it.
 */
function nextEndIn(stops: readonly StoppedCoordinator[], now: number): number | undefined {
  const ends = stops.map(({ endsAt }) => Date.parse(endsAt ?? "")).filter(Number.isFinite);
  if (ends.length === 0) return undefined;
  const left = Math.min(...ends) - now;
  return left > 0 ? Math.min(left + 50, MAX_TIMER_MS) : CLOCK_SKEW_RETRY_MS;
}

/** null once nobody reads the machine any more. */
export type OnStoppedCoordinatorRead = (
  nodeId: BackendId | null,
  read: "read" | "failed" | null,
) => void;

/**
 * One machine's coordinators that were told to keep going and are no longer
 * woken. The conversation's own record is the source: read at the start, after
 * a gap, whenever a coordinator changes and when a stop's instruction reaches
 * its end time. A busy coordinator changes often, so changes during a read cost
 * one more read, not one each.
 */
export function StoppedCoordinatorObserver({
  nodeId,
  machine,
  onRead,
}: {
  nodeId: BackendId | null;
  machine?: string;
  onRead: OnStoppedCoordinatorRead;
}) {
  const retry = useAlertsStore((state) => state.retryRevision);
  useEffect(() => () => onRead(nodeId, null), [nodeId, onRead]);
  useEffect(() => {
    let stopped = false;
    let reading = false;
    let again = false;
    let endTimer: ReturnType<typeof setTimeout> | undefined;
    const refresh = async () => {
      if (reading) {
        again = true;
        return;
      }
      reading = true;
      do {
        again = false;
        try {
          const found = await backend.listStoppedCoordinators(nodeId);
          if (stopped) return;
          // Another machine's answer: an unknown shape holds nothing to show.
          const stops: readonly StoppedCoordinator[] = Array.isArray(found) ? found : [];
          reconcile(
            nodeId,
            stops.map((item) => source(item, nodeId, machine)),
          );
          clearTimeout(endTimer);
          const endsIn = nextEndIn(stops, Date.now());
          endTimer = endsIn === undefined ? undefined : setTimeout(() => void refresh(), endsIn);
          onRead(nodeId, "read");
        } catch (error) {
          if (stopped) return;
          // A machine from before this command never stops one.
          const older =
            incompatibility(error, "list_stopped_coordinators")?.code === "unknown-command";
          onRead(nodeId, older ? "read" : "failed");
        }
      } while (again);
      reading = false;
    };
    const subscriber = {
      events: [RESOURCE_CHANGED_EVENT],
      onEvent: (_event: string, payload: unknown) => {
        if ((payload as { resource?: unknown } | null)?.resource === "coordinator") void refresh();
      },
      onResync: () => void refresh(),
    };
    const stop = nodeId
      ? subscribeNodeEvents(nodeId, subscriber)
      : subscribeCommandNodeEvents(subscriber);
    void refresh();
    return () => {
      stopped = true;
      clearTimeout(endTimer);
      stop();
    };
  }, [nodeId, machine, onRead, retry]);
  return null;
}

/** Why, short enough for the title of a narrow row. The coordinator's view says it in full. */
const STOP_TITLES: Record<StandingWakeStopReason, string> = {
  "no-new-work": "Coordinator stopped: no new work",
  "wake-budget": "Coordinator stopped: wake limit",
};

function reconcile(nodeId: BackendId | null, sources: AlertSource[]) {
  useAlertsStore
    .getState()
    .reconcile((row) => row.nodeId === nodeId && row.target.kind === "coordinator", sources);
}

function source(
  { projectId, projectName, stoppedAt, reason, wakes }: StoppedCoordinator,
  nodeId: BackendId | null,
  machine: string | undefined,
): AlertSource {
  // A newer machine may stop for a reason this window does not know.
  const known = STANDING_WAKE_STOP_REASONS.find((item) => item === reason);
  return {
    nodeId,
    machine,
    title: known ? STOP_TITLES[known] : "Coordinator stopped",
    subtitle: known === "no-new-work" ? `${projectName} · woken ${wakes} times` : projectName,
    since: Date.parse(stoppedAt),
    target: { kind: "coordinator", projectId, stoppedAt },
  };
}
