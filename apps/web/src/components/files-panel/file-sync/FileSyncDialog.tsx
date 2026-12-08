import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertCircle, CheckCircle2, Loader2, XCircle } from "lucide-react";
import type {
  FileSyncMachines,
  FileSyncResult,
  FileSyncSource,
  FileSyncDiff,
} from "@orkestrator/protocol/file-sync";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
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
import { Checkbox } from "@/components/ui/checkbox";
import { Skeleton } from "@/components/ui/skeleton";
import { MachineDot } from "@/components/federation/MachineDot";
import { useMachineViews } from "@/components/federation/useMachineViews";
import {
  compareFileAcrossMachines,
  getFileSyncMachines,
  readFileSyncDiff,
  syncFileToMachines,
} from "@/lib/portal/file-sync";
import { cn } from "@/lib/utils";
import {
  canPreview,
  comparisonLabel,
  confirmationText,
  OUTCOME_LABELS,
  planSync,
  type HeldComparison,
} from "./file-sync-model";

const LazyFileSyncDiffPreview = lazy(async () => ({
  default: (await import("./FileSyncDiffPreview")).FileSyncDiffPreview,
}));

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

type Preview =
  | { nodeId: string; state: "loading" }
  | { nodeId: string; state: "error"; error: string }
  | { nodeId: string; state: "ready"; diff: FileSyncDiff };

/**
 * "Sync across machines…" for one file: every other attached machine with a
 * checkbox, each ticked machine's line counts against its copy, a read-only
 * diff preview behind the counts, and a confirmation before anything is
 * written. Only the preview ever holds file content.
 */
export function FileSyncDialog({
  source,
  path,
  onClose,
}: {
  source: FileSyncSource;
  path: string;
  onClose: () => void;
}) {
  const views = useMachineViews();
  const colorOf = (nodeId: string) =>
    views.find((machine) => machine.backendId === nodeId)?.colorToken;
  const [machines, setMachines] = useState<FileSyncMachines | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [ticked, setTicked] = useState<string[]>([]);
  const [comparisons, setComparisons] = useState<Map<string, HeldComparison | "loading">>(
    () => new Map(),
  );
  const [results, setResults] = useState<Map<string, FileSyncResult> | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  // The latest comparison asked for each machine; older answers are dropped.
  const compareTicket = useRef(new Map<string, number>());

  useEffect(() => {
    let active = true;
    void getFileSyncMachines(source, path).then(
      (value) => {
        if (active) setMachines(value);
      },
      (error: unknown) => {
        if (active) setLoadError(errorText(error));
      },
    );
    return () => {
      active = false;
    };
  }, [source, path]);

  const compare = useCallback(
    (nodeIds: string[]) => {
      if (nodeIds.length === 0) return;
      const tickets = new Map<string, number>();
      setComparisons((current) => {
        const next = new Map(current);
        for (const nodeId of nodeIds) next.set(nodeId, "loading");
        return next;
      });
      for (const nodeId of nodeIds) {
        const ticket = (compareTicket.current.get(nodeId) ?? 0) + 1;
        compareTicket.current.set(nodeId, ticket);
        tickets.set(nodeId, ticket);
      }
      const settle = (entries: HeldComparison[]) =>
        setComparisons((current) => {
          const next = new Map(current);
          for (const entry of entries) {
            if (compareTicket.current.get(entry.nodeId) === tickets.get(entry.nodeId)) {
              next.set(entry.nodeId, entry);
            }
          }
          return next;
        });
      void compareFileAcrossMachines(source, path, nodeIds).then(
        (value) =>
          settle(
            value.comparisons.map((entry) => ({
              ...entry,
              sourceFingerprint: value.sourceFingerprint,
            })),
          ),
        (error: unknown) =>
          settle(
            nodeIds.map((nodeId) => ({
              nodeId,
              status: "error",
              error: errorText(error),
              sourceFingerprint: "",
            })),
          ),
      );
    },
    [source, path],
  );

  const toggle = (nodeId: string, checked: boolean) => {
    setResults(null);
    setNotice(null);
    setTicked((current) =>
      checked
        ? current.includes(nodeId)
          ? current
          : [...current, nodeId]
        : current.filter((entry) => entry !== nodeId),
    );
    if (checked) compare([nodeId]);
  };

  const plan = useMemo(() => planSync(ticked, comparisons), [ticked, comparisons]);
  const nameOf = (nodeId: string) =>
    machines?.machines.find((machine) => machine.nodeId === nodeId)?.nodeName ?? "that machine";
  const canSync =
    !syncing && !results && !plan.pending && plan.targets.length > 0 && !plan.sourceChanged;

  const requestSync = () => {
    if (plan.sourceChanged) {
      setNotice("The file changed while the machines were compared. Check the new counts.");
      compare(ticked);
      return;
    }
    setConfirming(true);
  };

  const runSync = async () => {
    setConfirming(false);
    if (!plan.sourceFingerprint) return;
    setSyncing(true);
    setSyncError(null);
    try {
      const answer = await syncFileToMachines({
        source,
        path,
        sourceFingerprint: plan.sourceFingerprint,
        targets: plan.targets,
      });
      const next = new Map(answer.results.map((result) => [result.nodeId, result]));
      // Ticked machines that were already the same were skipped without a call.
      for (const nodeId of plan.same) next.set(nodeId, { nodeId, outcome: "skipped" });
      setResults(next);
    } catch (error) {
      setSyncError(errorText(error));
    } finally {
      setSyncing(false);
    }
  };

  /** Compare again the machines that changed or failed, so they can be synced again. */
  const compareAgain = () => {
    const again = ticked.filter((nodeId) => {
      const outcome = results?.get(nodeId)?.outcome;
      return outcome === "changed" || outcome === "failed";
    });
    setResults(null);
    setNotice(null);
    compare(again.length > 0 ? again : ticked);
  };

  const openPreview = (nodeId: string) => {
    setPreview({ nodeId, state: "loading" });
    void readFileSyncDiff(source, path, nodeId).then(
      (diff) =>
        setPreview((current) =>
          current?.nodeId === nodeId ? { nodeId, state: "ready", diff } : current,
        ),
      (error: unknown) =>
        setPreview((current) =>
          current?.nodeId === nodeId
            ? { nodeId, state: "error", error: errorText(error) }
            : current,
        ),
    );
  };

  const retry = results
    ? [...results.values()].some(
        (result) => result.outcome === "changed" || result.outcome === "failed",
      )
    : false;
  const sourceName = machines?.source.nodeName ?? "this machine";

  return (
    <>
      <Dialog open onOpenChange={(open) => !open && !syncing && onClose()}>
        <DialogContent size="xl" data-testid="file-sync-dialog">
          <DialogHeader>
            <DialogTitle className="break-all">Sync {path} across machines</DialogTitle>
            <DialogDescription>
              Copies this file from {sourceName} to the same path in each ticked machine's copy
              {machines?.source.projectName
                ? ` of ${machines.source.projectName}`
                : " of the project"}
              . Machines that already have the same file are skipped.
            </DialogDescription>
          </DialogHeader>

          {loadError ? (
            <p role="alert" className="flex items-start gap-2 text-sm text-failure">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
              {loadError}
            </p>
          ) : !machines ? (
            <div role="status" aria-label="Loading machines" className="space-y-2">
              <Skeleton className="h-9 w-full" />
              <Skeleton className="h-9 w-full" />
            </div>
          ) : (
            <div className="space-y-3">
              {machines.unavailableReason && (
                <p role="alert" className="flex items-start gap-2 text-sm text-warning">
                  <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                  {machines.unavailableReason}
                </p>
              )}
              {machines.machines.length === 0 ? (
                <p className="text-sm text-muted-foreground">No other machine is attached.</p>
              ) : (
                <ul aria-label="Machines" className="divide-y divide-border rounded-md border">
                  {machines.machines.map((machine) => {
                    const disabled =
                      Boolean(machine.unavailableReason) ||
                      Boolean(machines.unavailableReason) ||
                      syncing;
                    const isTicked = ticked.includes(machine.nodeId);
                    const comparison = comparisons.get(machine.nodeId);
                    const result = results?.get(machine.nodeId);
                    const checkboxId = `file-sync-${machine.nodeId}`;
                    return (
                      <li
                        key={machine.nodeId}
                        data-testid={`file-sync-row-${machine.nodeId}`}
                        className={cn(
                          "flex min-h-10 items-center gap-3 px-3 py-2",
                          machine.unavailableReason && "opacity-70",
                        )}
                      >
                        <Checkbox
                          id={checkboxId}
                          aria-label={machine.nodeName}
                          checked={isTicked}
                          disabled={disabled}
                          onCheckedChange={(checked) => toggle(machine.nodeId, checked === true)}
                        />
                        <MachineDot
                          colorToken={colorOf(machine.nodeId)}
                          machineName={machine.nodeName}
                        />
                        <label
                          htmlFor={checkboxId}
                          className="min-w-0 flex-1 truncate text-sm text-foreground"
                        >
                          {machine.nodeName}
                        </label>
                        <div className="max-w-[60%] text-right text-xs">
                          {machine.unavailableReason ? (
                            <span className="text-muted-foreground">
                              {machine.unavailableReason}
                            </span>
                          ) : result ? (
                            <ResultBadge result={result} />
                          ) : isTicked ? (
                            <ComparisonStatus
                              comparison={comparison}
                              machineName={machine.nodeName}
                              onPreview={() => openPreview(machine.nodeId)}
                            />
                          ) : null}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
              {notice && (
                <p role="status" className="text-sm text-warning">
                  {notice}
                </p>
              )}
              {syncError && (
                <p role="alert" className="text-sm text-failure">
                  {syncError}
                </p>
              )}
              {!results && plan.same.length > 0 && plan.targets.length === 0 && !plan.pending && (
                <p className="text-sm text-muted-foreground">
                  Every ticked machine already has this file.
                </p>
              )}
            </div>
          )}

          <DialogFooter>
            {results ? (
              <>
                {retry && (
                  <Button variant="outline" onClick={compareAgain}>
                    Compare again
                  </Button>
                )}
                <Button onClick={onClose}>Done</Button>
              </>
            ) : (
              <>
                <Button variant="outline" disabled={syncing} onClick={onClose}>
                  Cancel
                </Button>
                <Button disabled={!canSync && !plan.sourceChanged} onClick={requestSync}>
                  {syncing && <Loader2 className="h-4 w-4 animate-spin" />}
                  {syncing ? "Syncing…" : "Sync"}
                </Button>
              </>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AlertDialog open={confirming} onOpenChange={(open) => !open && setConfirming(false)}>
        <AlertDialogContent data-testid="file-sync-confirm">
          <AlertDialogHeader>
            <AlertDialogTitle>Sync {path}?</AlertDialogTitle>
            <AlertDialogDescription>
              {confirmationText(plan)}
              {plan.overwrite.length > 0 && (
                <span className="mt-2 block">
                  Replaces the copy on {plan.overwrite.map(nameOf).join(", ")}.
                </span>
              )}
              {plan.create.length > 0 && (
                <span className="mt-1 block">
                  Creates it on {plan.create.map(nameOf).join(", ")}.
                </span>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => void runSync()}>OK</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <Dialog open={preview !== null} onOpenChange={(open) => !open && setPreview(null)}>
        <DialogContent size="6xl" className="flex h-[min(44rem,calc(100dvh-2rem))] flex-col">
          <DialogHeader>
            <DialogTitle className="break-all">
              {path}: {preview ? nameOf(preview.nodeId) : ""} and {sourceName}
            </DialogTitle>
            <DialogDescription>
              Read-only. The left side is what {preview ? nameOf(preview.nodeId) : "that machine"}{" "}
              has now; the right side is what a sync writes there.
            </DialogDescription>
          </DialogHeader>
          <div className="min-h-0 flex-1 overflow-hidden rounded-md border">
            {!preview || preview.state === "loading" ? (
              <div role="status" aria-label="Loading the comparison" className="p-4">
                <Skeleton className="h-full min-h-40 w-full" />
              </div>
            ) : preview.state === "error" ? (
              <p role="alert" className="p-4 text-sm text-failure">
                {preview.error}
              </p>
            ) : (
              <Suspense fallback={<Skeleton className="h-full w-full" />}>
                <LazyFileSyncDiffPreview
                  path={path}
                  targetLabel={`${nameOf(preview.nodeId)} (now)`}
                  sourceLabel={`${sourceName} (this file)`}
                  target={preview.diff.target}
                  source={preview.diff.source}
                />
              </Suspense>
            )}
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}

function ComparisonStatus({
  comparison,
  machineName,
  onPreview,
}: {
  comparison: HeldComparison | "loading" | undefined;
  machineName: string;
  onPreview: () => void;
}) {
  const label = comparisonLabel(comparison);
  if (!comparison || comparison === "loading") {
    return (
      <span className="inline-flex items-center gap-1 text-muted-foreground">
        <Loader2 className="h-3 w-3 animate-spin" />
        {label}
      </span>
    );
  }
  if (comparison.status === "error") return <span className="text-failure">{label}</span>;
  if (canPreview(comparison)) {
    return (
      <button
        type="button"
        aria-label={`Show the differences on ${machineName}: ${label}`}
        onClick={onPreview}
        className={cn(
          "rounded px-1 underline decoration-dotted underline-offset-4 hover:decoration-solid focus-hairline focus-hairline-outset",
          comparison.status === "text" && "font-mono",
        )}
      >
        {comparison.status === "text" ? (
          <>
            <span className="text-success">+{comparison.added ?? 0}</span>{" "}
            <span className="text-failure">−{comparison.removed ?? 0}</span>
          </>
        ) : (
          label
        )}
      </button>
    );
  }
  return <span className="text-muted-foreground">{label}</span>;
}

function ResultBadge({ result }: { result: FileSyncResult }) {
  const ok =
    result.outcome === "written" || result.outcome === "created" || result.outcome === "skipped";
  return (
    <span
      className={cn("inline-flex items-start gap-1", ok ? "text-success" : "text-failure")}
      data-outcome={result.outcome}
    >
      {ok ? (
        <CheckCircle2 className="mt-0.5 h-3 w-3 shrink-0" />
      ) : (
        <XCircle className="mt-0.5 h-3 w-3 shrink-0" />
      )}
      <span>
        {OUTCOME_LABELS[result.outcome]}
        {result.error && result.outcome === "failed" ? `: ${result.error}` : ""}
      </span>
    </span>
  );
}
