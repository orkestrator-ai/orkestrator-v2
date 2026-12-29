import { useEffect } from "react";
import { incompatibility } from "@orkestrator/protocol/contract/errors";
import type { BackendId } from "@orkestrator/protocol/federation";
import { RESOURCE_CHANGED_EVENT } from "@orkestrator/protocol/resource-events";
import { formatBytes } from "@/components/docker/docker-stats-format";
import * as backend from "@/lib/backend";
import type { UnfinishedDeletion } from "@/lib/backend";
import { subscribeCommandNodeEvents, subscribeNodeEvents } from "@/lib/federation/node-events";
import { useAlertsStore, type AlertSource } from "@/stores/alertsStore";

/** null once nobody reads the machine any more. */
export type OnUnfinishedDeletionRead = (
  nodeId: BackendId | null,
  read: "read" | "failed" | null,
) => void;

/**
 * One machine's environments that were deleted but whose files could not all
 * be removed. Their records are gone, so the machine's cleanup records are the
 * source: read at the start, after a gap and whenever one changes.
 */
export function UnfinishedDeletionObserver({
  nodeId,
  machine,
  onRead,
}: {
  nodeId: BackendId | null;
  machine?: string;
  onRead: OnUnfinishedDeletionRead;
}) {
  const retry = useAlertsStore((state) => state.retryRevision);
  useEffect(() => () => onRead(nodeId, null), [nodeId, onRead]);
  useEffect(() => {
    let generation = 0;
    let stopped = false;
    const refresh = () => {
      const current = ++generation;
      const valid = () => !stopped && current === generation;
      backend.listUnfinishedDeletions(nodeId).then(
        (deletions) => {
          if (!valid()) return;
          reconcile(
            nodeId,
            // Another machine's answer: an unknown shape holds nothing to show.
            Array.isArray(deletions)
              ? deletions.map((deletion) => deletionSource(deletion, nodeId, machine))
              : [],
          );
          onRead(nodeId, "read");
        },
        (error: unknown) => {
          if (!valid()) return;
          // A machine from before this command has no such list to miss.
          const older =
            incompatibility(error, "list_unfinished_deletions")?.code === "unknown-command";
          onRead(nodeId, older ? "read" : "failed");
        },
      );
    };
    const subscriber = {
      events: [RESOURCE_CHANGED_EVENT],
      onEvent: (_event: string, payload: unknown) => {
        if ((payload as { resource?: unknown } | null)?.resource === "unfinished-deletion")
          refresh();
      },
      onResync: refresh,
    };
    const stop = nodeId
      ? subscribeNodeEvents(nodeId, subscriber)
      : subscribeCommandNodeEvents(subscriber);
    refresh();
    return () => {
      stopped = true;
      stop();
    };
  }, [nodeId, machine, onRead, retry]);
  return null;
}

function reconcile(nodeId: BackendId | null, sources: AlertSource[]) {
  useAlertsStore
    .getState()
    .reconcile((row) => row.nodeId === nodeId && row.target.kind === "deletion", sources);
}

function deletionSource(
  deletion: UnfinishedDeletion,
  nodeId: BackendId | null,
  machine: string | undefined,
): AlertSource {
  const { bytesLeft, bytesLeftPartial } = deletion;
  const left =
    bytesLeft === null
      ? null
      : `${bytesLeftPartial ? "at least " : ""}${formatBytes(bytesLeft)} left`;
  return {
    nodeId,
    machine,
    title: `Not fully deleted: ${deletion.reason}`,
    subtitle: [deletion.name, deletion.projectName, left].filter(Boolean).join(" · "),
    since: Date.parse(deletion.failedAt),
    target: {
      kind: "deletion",
      environmentId: deletion.environmentId,
      failedAt: deletion.failedAt,
    },
  };
}
