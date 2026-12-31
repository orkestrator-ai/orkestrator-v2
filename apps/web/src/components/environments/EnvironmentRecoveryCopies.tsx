import { startCoordinatedPoll } from "@/lib/coordinated-poll";
import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { parseContainerLifecycleError } from "@orkestrator/protocol/container-lifecycle";
import type { PushKeyChange } from "@orkestrator/protocol/push-client";
import { ENVIRONMENT_PUSH_TOPIC, PUSH_RECOVERY_POLL_MS } from "@orkestrator/protocol/push-events";
import type {
  RecoveryCopy,
  RecoveryCopyList,
  RecoveryCopyReason,
} from "@orkestrator/protocol/container-recovery";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Z_FULLSCREEN_DIALOG } from "@/constants/z-index";
import type { Environment } from "@/types";
import { formatBytes } from "@/components/docker/docker-stats-format";
import { useScopeBackend } from "@/hooks/useScopeBackend";
import { useScopesWithCommandFallback } from "@/lib/node-scope/providers";
import { createLogger, formatLogError } from "@/lib/logger";
import { usePushSubscription } from "@/lib/push/push-subscriptions";

const log = createLogger("web.environment");

const REASONS: Record<RecoveryCopyReason, string> = {
  "migrate-source": "Container before moving to persistent storage",
  "rebuild-source": "Before a rebuild",
  "workspace-reset": "Before a reset",
  "restore-source": "Before restoring another copy",
  "failed-candidate": "Incomplete rebuild (cannot be restored)",
};

function describePresence(copy: RecoveryCopy): string | null {
  switch (copy.presence) {
    case "missing":
      return "Its Docker resources no longer exist.";
    case "partial":
      return "Some of its Docker resources no longer exist.";
    case "unknown":
      return "Docker could not be asked about it.";
    default:
      return null;
  }
}

/**
 * How often an open list checks whether the lifecycle record changed, unless
 * the node's `environment` push key announces it (then the recovery poll).
 */
export const RECORD_CHECK_MS = 3_000;

/**
 * The waits before a failed list is read again by itself. After the last one
 * it is read only on Try again or when the lifecycle record changes, and each
 * of those starts the waits over.
 */
export const LIST_RETRY_MS = [2_000, 5_000, 15_000, 30_000] as const;

/** The newest read of the list failed, after this many automatic retries. */
interface ListFailure {
  retries: number;
}

/**
 * Whether a size measured for `known` still describes `next`. A partly deleted
 * copy keeps its id, so its resources are compared too, and one with resources
 * missing has only the size a new measurement gives it.
 */
function sizeStillHolds(known: RecoveryCopy, next: RecoveryCopy): boolean {
  return (
    (next.presence === "present" || next.presence === "unknown") &&
    known.containerId === next.containerId &&
    known.volumes.length === next.volumes.length &&
    known.volumes.every((volume) => next.volumes.includes(volume))
  );
}

/** Keeps a size measured earlier for an unchanged copy the new answer has no size for. */
function withKnownSizes(next: RecoveryCopyList, known: RecoveryCopyList | null): RecoveryCopyList {
  const earlier = new Map(known?.copies.map((copy) => [copy.copyId, copy]));
  return {
    ...next,
    copies: next.copies.map((copy) => {
      const before = earlier.get(copy.copyId);
      if (copy.sizeBytes !== null || !before || !sizeStillHolds(before, copy)) return copy;
      return { ...copy, sizeBytes: before.sizeBytes };
    }),
  };
}

type PendingAction = { kind: "restore" | "discard"; copy: RecoveryCopy } | null;

interface EnvironmentRecoveryCopiesProps {
  environment: Environment;
  dockerAvailable: boolean;
  onUpdate: (environment: Environment) => void;
  onClose: () => void;
}

/**
 * Earlier states the environment keeps after a rebuild, migration, reset or
 * restore. They stay until discarded here or the environment is deleted.
 * Restoring keeps the current state as another copy, so it never loses work.
 */
export function EnvironmentRecoveryCopies({
  environment,
  dockerAvailable,
  onUpdate,
  onClose,
}: EnvironmentRecoveryCopiesProps) {
  const nodeBackend = useScopeBackend();
  const { scope } = useScopesWithCommandFallback();
  const [list, setList] = useState<RecoveryCopyList | null>(null);
  const [loading, setLoading] = useState(true);
  const [failure, setFailure] = useState<ListFailure | null>(null);
  // The list read whose copies' sizes are asked for next.
  const [sizesFor, setSizesFor] = useState<number | null>(null);
  const [pending, setPending] = useState<PendingAction>(null);
  const [working, setWorking] = useState(false);

  // Each environment's list is loading from the moment it is shown.
  const [listedId, setListedId] = useState(environment.id);
  if (listedId !== environment.id) {
    setListedId(environment.id);
    setList(null);
    setFailure(null);
    setSizesFor(null);
    setLoading(true);
  }

  const listRequest = useRef(0);
  const fetchList = useCallback(
    async (retries = 0) => {
      const request = ++listRequest.current;
      const { copies, error } = await nodeBackend.listRecoveryCopies(environment.id).then(
        (answer) => ({ copies: answer, error: undefined }),
        (reason: unknown) => ({ copies: null, error: reason }),
      );
      if (request !== listRequest.current) return;
      if (!copies) {
        log.warn("recovery-copies.read-failed", { retries, error: formatLogError(error) });
      }
      // A failed read leaves what is already shown in place.
      setList((known) => (copies ? withKnownSizes(copies, known) : known));
      setSizesFor((current) => (copies ? (copies.copies.length > 0 ? request : null) : current));
      setFailure(copies ? null : { retries });
      setLoading(false);
    },
    [environment.id, nodeBackend],
  );

  const load = useCallback(() => {
    setLoading(true);
    return fetchList();
  }, [fetchList]);

  useEffect(() => {
    void fetchList();
    return () => {
      listRequest.current += 1;
    };
  }, [fetchList]);

  // The copies are read first and their sizes after: Docker measures every
  // volume for them, which can take minutes or fail on a busy host, and the
  // copies must not wait for that or be lost with it.
  useEffect(() => {
    if (sizesFor === null) return;
    let cancelled = false;
    nodeBackend.listRecoveryCopies(environment.id, { measureSize: true }).then(
      (measured) => {
        if (cancelled) return;
        setList((known) =>
          known && known.revision > measured.revision ? known : withKnownSizes(measured, known),
        );
      },
      (error: unknown) => {
        if (cancelled) return;
        log.warn("recovery-copies.sizes-failed", { error: formatLogError(error) });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [environment.id, nodeBackend, sizesFor]);

  // Reads a failed list again by itself, a limited number of times.
  const retryDelay = failure && !loading ? LIST_RETRY_MS[failure.retries] : undefined;
  useEffect(() => {
    if (!failure || retryDelay === undefined) return;
    // One read per wait: its own failure starts the next, longer one.
    let started = false;
    return startCoordinatedPoll({
      resource: "environment-recovery-copies-retry",
      target: environment.id,
      intervalMs: retryDelay,
      scope,
      read: () => {
        if (started) return;
        started = true;
        return fetchList(failure.retries + 1);
      },
    });
  }, [environment.id, failure, fetchList, retryDelay, scope]);

  // A rebuild, restore or reset finishing while this is open (started here,
  // from another window or from the CLI) changes the lifecycle record's
  // revision; only then is the list, which asks Docker, read again. The
  // record is checked when the node announces the environment's lifecycle
  // moved (push), and otherwise on a timer: 3 s, or the 30 s recovery poll
  // while that announcement is healthy.
  const seenRevision = useRef<{ environmentId: string; revision: number } | null>(null);
  const checkRef = useRef<(() => Promise<void>) | null>(null);
  const onPushChange = useCallback((change: PushKeyChange) => {
    if (change.parts === null || change.parts.length === 0 || change.parts.includes("lifecycle")) {
      void checkRef.current?.();
    }
  }, []);
  const pushHealthy =
    usePushSubscription(scope, ENVIRONMENT_PUSH_TOPIC, environment.id, true, onPushChange) ===
    "healthy";
  useEffect(() => {
    let cancelled = false;
    let newestCheck = 0;
    const check = async () => {
      const request = ++newestCheck;
      try {
        const snapshot = await nodeBackend.getContainerLifecycleSnapshot(environment.id);
        if (cancelled || request !== newestCheck) return;
        const seen = seenRevision.current;
        if (seen?.environmentId === environment.id && snapshot.revision !== seen.revision) {
          void load();
        }
        seenRevision.current = { environmentId: environment.id, revision: snapshot.revision };
      } catch {
        // The next check tries again.
      }
    };
    checkRef.current = check;
    void check();
    const stopPolling = startCoordinatedPoll({
      resource: "environment-recovery-copies",
      target: environment.id,
      intervalMs: pushHealthy ? PUSH_RECOVERY_POLL_MS : RECORD_CHECK_MS,
      read: check,
    });
    return () => {
      cancelled = true;
      if (checkRef.current === check) checkRef.current = null;
      stopPolling();
    };
  }, [environment.id, load, nodeBackend, pushHealthy]);

  const retryButton = (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className="shrink-0"
      disabled={loading}
      onClick={() => void load()}
    >
      {loading ? "Trying again…" : "Try again"}
    </Button>
  );

  if (!list || list.copies.length === 0) {
    if (failure) {
      return (
        <div className="flex items-center justify-between gap-2 rounded-md border p-3">
          <div role="alert" className="min-w-0 text-sm">
            <p className="font-medium text-failure">Recovery copies could not be read</p>
            <p className="text-muted-foreground">
              This environment may still have copies. A failed read does not remove them.
            </p>
          </div>
          {retryButton}
        </div>
      );
    }
    return loading ? (
      <div className="flex items-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" /> Checking recovery copies…
      </div>
    ) : null;
  }

  const confirm = async () => {
    if (!pending) return;
    const { kind, copy } = pending;
    setWorking(true);
    try {
      if (kind === "discard") {
        const result = await nodeBackend.discardRecoveryCopy(
          environment.id,
          copy.copyId,
          list.revision,
        );
        if (!result) {
          // A repeated request: the first one already settled it.
          toast.info("That recovery copy was already handled", {
            description: "The list below shows what remains.",
          });
        } else if (!result.discarded) {
          toast.warning("Part of the copy could not be removed", {
            description: "What remains is still listed so it can be retried.",
          });
        } else {
          toast.success("Recovery copy deleted");
        }
      } else {
        onClose();
        await nodeBackend.restoreRecoveryCopy(
          environment.id,
          copy.copyId,
          environment.containerId ?? null,
          list.revision,
        );
        onUpdate(await nodeBackend.syncEnvironmentStatus(environment.id));
        const after = await nodeBackend
          .getContainerLifecycleSnapshot(environment.id)
          .catch(() => null);
        if (after?.lastOutcome?.kind === "restore" && after.lastOutcome.status === "succeeded") {
          toast.success("Recovery copy restored", {
            description: "The previous state is kept as another recovery copy.",
          });
        } else {
          toast.warning("The restore's result could not be confirmed", {
            description: "Open Container settings to see which container is current.",
          });
        }
      }
    } catch (err) {
      const lifecycle = parseContainerLifecycleError(err);
      toast.error(kind === "discard" ? "Could not delete the copy" : "Could not restore the copy", {
        description: lifecycle?.message ?? (err instanceof Error ? err.message : String(err)),
      });
    } finally {
      setWorking(false);
      setPending(null);
      void load();
    }
  };

  return (
    <div className="flex flex-col gap-2 rounded-md border p-3">
      <p className="text-sm font-medium">Recovery copies</p>
      <p className="text-sm text-muted-foreground">
        Kept until you delete them. {list.copies.length} of {list.limit} used; another rebuild or
        reset that keeps a copy needs a free slot.
      </p>
      {failure ? (
        <div className="flex items-center justify-between gap-2">
          <p role="alert" className="min-w-0 text-sm text-failure">
            The recovery copies could not be read again. This list may be out of date.
          </p>
          {retryButton}
        </div>
      ) : null}
      <ul className="flex flex-col gap-2">
        {list.copies.map((copy) => (
          <li
            key={copy.copyId}
            className="flex items-center justify-between gap-2 rounded-md bg-zinc-800/50 p-2 text-sm"
          >
            <div className="min-w-0">
              <div>{REASONS[copy.reason]}</div>
              <div className="text-xs text-muted-foreground">
                {copy.retainedAt ? new Date(copy.retainedAt).toLocaleString() : "Unknown date"}
                {copy.kind === "legacy-runtime" ? " · stopped container" : " · storage volumes"}
                {copy.sizeBytes !== null ? ` · ${formatBytes(copy.sizeBytes)}` : ""}
              </div>
              {describePresence(copy) ? (
                <div className="text-xs text-yellow-700 dark:text-yellow-400">
                  {describePresence(copy)}
                </div>
              ) : null}
            </div>
            <div className="flex shrink-0 gap-1">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={!dockerAvailable || !copy.restorable || working}
                onClick={() => setPending({ kind: "restore", copy })}
              >
                Restore…
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={!dockerAvailable || working}
                onClick={() => setPending({ kind: "discard", copy })}
              >
                Delete…
              </Button>
            </div>
          </li>
        ))}
      </ul>

      <AlertDialog
        open={pending !== null}
        onOpenChange={(next) => {
          if (!next && !working) setPending(null);
        }}
      >
        <AlertDialogContent className={Z_FULLSCREEN_DIALOG} overlayClassName={Z_FULLSCREEN_DIALOG}>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {pending?.kind === "restore"
                ? "Restore this recovery copy?"
                : "Delete this recovery copy?"}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {pending?.kind === "restore"
                ? "Work in the container stops. The current container and files are kept as a new recovery copy, then the environment starts on the selected copy and setup runs again."
                : "The copy's container and volumes are deleted permanently. The environment's current files are not affected."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={working}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              className={
                pending?.kind === "discard"
                  ? "bg-destructive text-destructive-foreground hover:bg-destructive/90"
                  : undefined
              }
              disabled={working}
              onClick={(event) => {
                event.preventDefault();
                void confirm();
              }}
            >
              {pending?.kind === "restore" ? "Restore" : "Delete copy"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
