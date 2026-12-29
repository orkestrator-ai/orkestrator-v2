import { useCallback, useEffect, useRef, useState } from "react";
import { AlertCircle, ArrowRight } from "lucide-react";
import { nodeTransferActive, type NodeTransferView } from "@orkestrator/protocol/node-transfers";
import { formatBytes, formatRelativeTime } from "@/components/docker/docker-stats-format";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Progress } from "@/components/ui/progress";
import { Skeleton } from "@/components/ui/skeleton";
import {
  cancelFileTransfer,
  listenFileTransfers,
  listFileTransfers,
  retryFileTransfer,
} from "@/lib/portal/file-transfers";
import { cn } from "@/lib/utils";
import { MachineDot } from "./MachineDot";
import { useMachineViews } from "./useMachineViews";

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The list, read again on every change the command node announces, one read at a time. */
function useFileTransfers() {
  const [transfers, setTransfers] = useState<NodeTransferView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const refresh = useRef<() => void>(() => undefined);

  useEffect(() => {
    let active = true;
    let reading = false;
    let again = false;
    let stop: (() => void) | undefined;
    const read = async () => {
      if (reading) {
        again = true;
        return;
      }
      reading = true;
      try {
        do {
          again = false;
          const next = await listFileTransfers();
          if (!active) return;
          setTransfers(next);
          setError(null);
        } while (again && active);
      } catch (cause) {
        if (active) setError(errorText(cause));
      } finally {
        reading = false;
      }
    };
    refresh.current = () => void read();
    // Listening first: a change during the first read has it repeated.
    void listenFileTransfers(refresh.current)
      .then((unlisten) => {
        if (active) stop = unlisten;
        else unlisten();
      })
      .catch(() => undefined)
      .then(() => (active ? read() : undefined));
    // The command node announces nothing while this window is disconnected.
    const timer = setInterval(refresh.current, 5_000);
    return () => {
      active = false;
      clearInterval(timer);
      stop?.();
    };
  }, []);

  return { transfers, error, refresh: useCallback(() => refresh.current(), []) };
}

/**
 * The files going between machines now and the ones that went lately. Every
 * transfer runs on the command node, so closing this changes nothing.
 */
export function FileTransfersDialog({ onClose }: { onClose: () => void }) {
  const { transfers, error, refresh } = useFileTransfers();
  const machines = useMachineViews();
  const colorOf = (nodeId: string) =>
    machines.find((machine) => machine.backendId === nodeId)?.colorToken;
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent size="2xl" data-testid="file-transfers-dialog">
        <DialogHeader>
          <DialogTitle>File transfers</DialogTitle>
          <DialogDescription>
            Files going between your machines. They keep going when you close this.
          </DialogDescription>
        </DialogHeader>
        {error ? (
          <p role="alert" className="flex items-start gap-2 text-sm text-failure">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <span className="min-w-0 [overflow-wrap:anywhere]">
              {transfers ? "This list may be out of date. " : "Could not read the transfers. "}
              {error}
            </span>
          </p>
        ) : null}
        {transfers === null ? (
          error ? null : (
            <div role="status" aria-label="Loading file transfers" className="space-y-3">
              <Skeleton className="h-24 w-full" />
              <Skeleton className="h-24 w-full" />
            </div>
          )
        ) : transfers.length === 0 ? (
          <p className="py-6 text-center text-sm text-muted-foreground">No file transfers yet.</p>
        ) : (
          <ul className="max-h-[65dvh] divide-y divide-divider overflow-y-auto rounded-lg border border-white/[0.08]">
            {transfers.map((transfer) => (
              <TransferRow
                key={transfer.transferId}
                transfer={transfer}
                colorOf={colorOf}
                onChanged={refresh}
              />
            ))}
          </ul>
        )}
      </DialogContent>
    </Dialog>
  );
}

const STATUS: Record<NodeTransferView["status"], { label: string; className: string }> = {
  preparing: { label: "Preparing", className: "text-muted-foreground" },
  running: { label: "Copying", className: "text-foreground" },
  waiting: { label: "Waiting", className: "text-amber-400" },
  completed: { label: "Done", className: "text-success" },
  failed: { label: "Failed", className: "text-failure" },
  cancelled: { label: "Cancelled", className: "text-muted-foreground" },
};

/** "a.txt" or "a.txt and 3 more". */
export function transferTitle({ paths, pathCount }: NodeTransferView): string {
  const [first = ""] = paths;
  const name = first === "." || first === "" ? "The whole folder" : first;
  return pathCount > 1 ? `${name} and ${(pathCount - 1).toLocaleString()} more` : name;
}

/** "45 s", "3 min", "2 h 5 min". */
export function timeLeft(seconds: number): string {
  if (seconds < 60) return `${Math.max(1, Math.ceil(seconds))} s`;
  const minutes = Math.ceil(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const rest = minutes % 60;
  return `${Math.floor(minutes / 60)} h${rest ? ` ${rest} min` : ""}`;
}

/** What has been copied, of what, how fast and for how long still. */
export function transferFacts(transfer: NodeTransferView): string {
  const { bytes, files, status } = transfer;
  const facts: string[] = [];
  if (bytes !== undefined) {
    facts.push(
      status === "completed"
        ? formatBytes(bytes)
        : `${formatBytes(transfer.bytesDone)} of ${formatBytes(bytes)}`,
    );
  }
  if (files !== undefined && (files !== 1 || status === "completed")) {
    const plural = files === 1 ? "file" : "files";
    facts.push(
      status === "completed"
        ? `${files.toLocaleString()} ${plural}`
        : `${transfer.filesDone.toLocaleString()} of ${files.toLocaleString()} ${plural}`,
    );
  }
  if (status === "running" && transfer.bytesPerSecond) {
    facts.push(`${formatBytes(Math.round(transfer.bytesPerSecond))}/s`);
    if (transfer.secondsLeft !== undefined) facts.push(`${timeLeft(transfer.secondsLeft)} left`);
  }
  if (transfer.filesKept > 0)
    facts.push(`${transfer.filesKept.toLocaleString()} already there, not replaced`);
  return facts.join(" · ");
}

function routeText({ route }: NodeTransferView): string | null {
  if (route?.kind === "direct") return "Direct";
  if (route?.kind === "relay") return `Through ${route.through ?? "the command node"}`;
  return null;
}

function TransferRow({
  transfer,
  colorOf,
  onChanged,
}: {
  transfer: NodeTransferView;
  colorOf: (nodeId: string) => string | undefined;
  onChanged: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const active = nodeTransferActive(transfer);
  const status = STATUS[transfer.status];
  const title = transferTitle(transfer);
  const percent = transfer.bytes
    ? Math.min(100, (transfer.bytesDone / transfer.bytes) * 100)
    : transfer.files
      ? Math.min(100, (transfer.filesDone / transfer.files) * 100)
      : 0;
  const facts = transferFacts(transfer);
  const route = routeText(transfer);
  const act = async (action: (transferId: string) => Promise<void>) => {
    setBusy(true);
    setProblem(null);
    try {
      await action(transfer.transferId);
    } catch (error) {
      setProblem(errorText(error));
    } finally {
      setBusy(false);
      onChanged();
    }
  };
  const machine = (end: NodeTransferView["from"]) => (
    <span className="inline-flex min-w-0 items-center gap-1.5">
      <MachineDot colorToken={colorOf(end.nodeId)} machineName={end.nodeName} />
      <span className="truncate">{end.nodeName}</span>
    </span>
  );

  return (
    <li
      className="space-y-2 px-3 py-3"
      data-testid="file-transfer"
      data-status={transfer.status}
      aria-label={title}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <p className="truncate text-sm font-medium" title={transfer.paths.join("\n")}>
            {title}
          </p>
          <p className="flex min-w-0 flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
            {machine(transfer.from)}
            <ArrowRight className="size-3 shrink-0" role="img" aria-label="to" />
            {machine(transfer.to)}
            {transfer.finishedAt ? (
              <span>· {formatRelativeTime(Date.parse(transfer.finishedAt) / 1000)}</span>
            ) : null}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <span className={cn("text-xs font-medium", status.className)}>{status.label}</span>
          {active ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="max-sm:h-10"
              disabled={busy}
              aria-label={`Cancel ${title}`}
              onClick={() => void act(cancelFileTransfer)}
            >
              Cancel
            </Button>
          ) : transfer.canRetry ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="max-sm:h-10"
              disabled={busy}
              aria-label={`Try again: ${title}`}
              onClick={() => void act(retryFileTransfer)}
            >
              Try again
            </Button>
          ) : null}
        </div>
      </div>
      {active || (transfer.status !== "completed" && percent > 0) ? (
        <Progress value={percent} aria-label={`Progress of ${title}`} className="h-1.5" />
      ) : null}
      {facts || route ? (
        <p className="text-xs text-muted-foreground tabular-nums [overflow-wrap:anywhere]">
          {[facts, route].filter(Boolean).join(" · ")}
        </p>
      ) : null}
      {active && transfer.route?.kind === "relay" && transfer.route.reason ? (
        <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
          Not direct: {transfer.route.reason}
        </p>
      ) : null}
      {transfer.message ? (
        <p
          className={cn(
            "text-xs [overflow-wrap:anywhere]",
            transfer.status === "failed" ? "text-failure" : "text-amber-400",
          )}
        >
          {transfer.message}
        </p>
      ) : null}
      {transfer.leftOut > 0 ? (
        <details className="text-xs text-muted-foreground">
          <summary className="cursor-pointer">{transfer.leftOut.toLocaleString()} left out</summary>
          <ul className="mt-1 space-y-0.5 pl-3">
            {(transfer.leftOutPaths ?? []).map((entry) => (
              <li key={entry.path} className="[overflow-wrap:anywhere]">
                <span className="font-mono">{entry.path}</span>: {entry.reason}
              </li>
            ))}
            {transfer.leftOut > (transfer.leftOutPaths?.length ?? 0) ? (
              <li>
                {(transfer.leftOut - (transfer.leftOutPaths?.length ?? 0)).toLocaleString()} more
              </li>
            ) : null}
          </ul>
        </details>
      ) : null}
      {problem ? (
        <p role="alert" className="text-xs text-failure [overflow-wrap:anywhere]">
          {problem}
        </p>
      ) : null}
    </li>
  );
}
