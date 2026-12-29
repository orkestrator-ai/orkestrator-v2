import {
  REVIEW_VALIDATION_OUTPUT_MAX_BYTES,
  type ReviewValidationResult,
  type ReviewValidationRun,
} from "@orkestrator/protocol/review-workflow";
import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  Fragment,
} from "react";
import { useCoordinatedRead } from "@/hooks/useCoordinatedRead";
import { RuntimeClockContext, useRuntimeClockNow } from "@/lib/review/runtime-clock";
import {
  type HeldStream,
  type HeldValidationOutput,
  knownValidationOutput,
  mergeValidationOutput,
} from "./validation-output-merge";
import { ChevronRight, Copy, Loader2, Play, RefreshCw, Square, SquareTerminal } from "lucide-react";
import { toast } from "sonner";
import type {
  getReviewValidationOutput,
  getReviewValidationTests,
  runReviewValidationCommandNow,
  stopReviewValidationCommand,
} from "@/lib/backend";
import { stripAnsi } from "@/lib/terminal-utils";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useScopeBackend } from "@/hooks/useScopeBackend";
import { cn } from "@/lib/utils";
import {
  countText,
  passedWithoutTests,
  testCommandCount,
} from "@orkestrator/protocol/test-results";
import { queueWaitLines } from "./queue-wait-text";
import { ValidationTestTree } from "./ValidationTestTree";

/** What a command waits for, in words; the queue's own line where it sent no facts. */
function QueueWait({ result, now }: { result: ReviewValidationResult; now: number }) {
  if (!["queued", "running"].includes(result.status)) return null;
  const lines = queueWaitLines(result, now) ?? (result.queueReason ? [result.queueReason] : []);
  if (lines.length === 0) return null;
  return (
    <div
      data-slot="validation-queue-reason"
      className="mt-1 space-y-0.5 break-words text-muted-foreground"
    >
      {lines.map((line) => (
        <p key={line}>{line}</p>
      ))}
    </div>
  );
}

/** Live output cadence while the modal is open on a queued or running command. */
export const VALIDATION_OUTPUT_POLL_INTERVAL_MS = 2_000;
/** Shown when an authoritative re-read is still inconsistent with its own offsets. */
export const VALIDATION_OUTPUT_RESYNC_FAILED =
  "The terminal output changed while it was being read. Refresh to try again.";

function elapsedMs(startedAt: string, completedAt: string | undefined, now: number): number | null {
  const start = Date.parse(startedAt);
  const end = completedAt ? Date.parse(completedAt) : now;
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  return Math.max(0, end - start);
}

export function reviewValidationElapsedMs(
  run: ReviewValidationRun,
  now = Date.now(),
): number | null {
  if (!run.completedAt && run.status !== "planned" && run.status !== "running") return null;
  return elapsedMs(run.startedAt, run.completedAt, now);
}

export function reviewValidationResultElapsedMs(
  result: ReviewValidationResult,
  now = Date.now(),
): number | null {
  if (result.status !== "running") return result.durationMs > 0 ? result.durationMs : null;
  if (result.executionUpdatedAt) {
    const live = elapsedMs(result.executionUpdatedAt, undefined, now);
    return result.durationMs + Math.min(2000, live ?? 0);
  }
  if (!result.startedAt) return result.durationMs;
  const live = elapsedMs(result.startedAt, undefined, now);
  return live === null ? result.durationMs : Math.max(result.durationMs, live);
}

function formatSeconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

function byteCount(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function streamOutput(label: "stdout" | "stderr", stream: HeldStream | null): string {
  if (!stream || stream.totalBytes === 0) return "";
  const content = stripAnsi(new TextDecoder().decode(stream.bytes));
  const omitted = stream.startOffset > 0 ? `… earlier ${label} omitted …\n` : "";
  return content || omitted ? `${label}\n${omitted}${content}` : "";
}

function ValidationOutputModal({
  environmentId,
  run,
  result,
  open,
  onOpenChange,
  loadOutput,
}: {
  environmentId: string;
  run: ReviewValidationRun;
  result: ReviewValidationResult | undefined;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  loadOutput: typeof getReviewValidationOutput;
}) {
  const [output, setOutput] = useState<HeldValidationOutput | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const requestIdRef = useRef(0);
  const inFlightRequestRef = useRef<Promise<void> | null>(null);
  const rerunRef = useRef(false);
  /** The merged output this modal shows; its stream positions are echoed back. */
  const outputRef = useRef<HeldValidationOutput | null>(null);
  const hasArtifacts = Boolean(result?.stdoutPath || result?.stderrPath);
  const resultId = result?.id;
  const live = result?.status === "running" || result?.status === "queued";

  /**
   * One read in flight; a request made meanwhile (status change, manual
   * refresh) runs once after it, so the final state is never skipped. Reads
   * are conditional: only bytes appended since the held tail cross the wire,
   * and an unchanged answer does not re-render.
   */
  const refresh = useCallback(
    (options: { trailing?: boolean } = {}): Promise<void> => {
      if (!open || !resultId || !hasArtifacts) return Promise.resolve();
      if (inFlightRequestRef.current) {
        // A periodic tick joins; an explicit or status-change request needs a
        // read that starts after it, so it runs once more afterwards.
        if (options.trailing !== false) rerunRef.current = true;
        return inFlightRequestRef.current;
      }
      const requestId = requestIdRef.current;
      const request = (async () => {
        let resyncs = 0;
        do {
          rerunRef.current = false;
          if (!outputRef.current) setLoading(true);
          setError(null);
          try {
            const known = knownValidationOutput(outputRef.current);
            const next = known
              ? await loadOutput(environmentId, run.id, resultId, known)
              : await loadOutput(environmentId, run.id, resultId);
            if (requestId !== requestIdRef.current) return;
            const merged =
              next.resultId === resultId
                ? mergeValidationOutput(outputRef.current, next)
                : { resync: true as const };
            if (merged.resync) {
              // The answer extends a tail this modal no longer holds: read an
              // authoritative tail instead (bounded to one retry per request).
              outputRef.current = null;
              if (resyncs++ < 1) {
                rerunRef.current = true;
                continue;
              }
              // The authoritative retry was inconsistent too. Never leave the
              // previous bytes on screen (or copyable) as if they were current:
              // drop them and say so. A manual refresh starts a fresh read.
              setOutput(null);
              setError(VALIDATION_OUTPUT_RESYNC_FAILED);
              continue;
            }
            if (merged.output !== outputRef.current) {
              outputRef.current = merged.output;
              setOutput(merged.output);
            }
          } catch (reason) {
            if (requestId !== requestIdRef.current) return;
            setError(reason instanceof Error ? reason.message : String(reason));
          }
        } while (rerunRef.current && requestId === requestIdRef.current);
      })().finally(() => {
        if (inFlightRequestRef.current === request) inFlightRequestRef.current = null;
        if (requestId === requestIdRef.current) setLoading(false);
      });
      inFlightRequestRef.current = request;
      return request;
    },
    [environmentId, hasArtifacts, loadOutput, open, resultId, run.id],
  );

  // Closing forgets the output; the effect below retires its reads.
  const [wasOpen, setWasOpen] = useState(open);
  if (wasOpen !== open) {
    setWasOpen(open);
    if (!open) {
      setOutput(null);
      setError(null);
      setLoading(false);
    }
  }

  // Opening and every status change (including the final one) read once.
  useEffect(() => {
    if (!open) {
      requestIdRef.current += 1;
      inFlightRequestRef.current = null;
      rerunRef.current = false;
      outputRef.current = null;
      return;
    }
    void refresh();
    return () => {
      requestIdRef.current += 1;
      inFlightRequestRef.current = null;
    };
  }, [open, refresh, result?.status]);

  // Live output polls through the read coordinator: only while the modal is
  // open on a queued/running command, never overlapping a slow read, paused
  // while the document is hidden and reconciled once on return.
  const pollInstance = useId();
  useCoordinatedRead<void>({
    key: {
      resource: "review-validation-output",
      target: `${environmentId}\u0000${run.id}\u0000${resultId ?? ""}`,
      view: pollInstance,
    },
    enabled: open && hasArtifacts && Boolean(resultId),
    readOnSubscribe: false,
    demand: { active: live, intervalMs: VALIDATION_OUTPUT_POLL_INTERVAL_MS, priority: "standard" },
    read: () => refresh({ trailing: false }),
  });

  const stdout = useMemo(() => streamOutput("stdout", output?.stdout ?? null), [output?.stdout]);
  const stderr = useMemo(() => streamOutput("stderr", output?.stderr ?? null), [output?.stderr]);
  const separator = stdout && stderr ? "\n\n" : "";

  const copyOutput = useCallback(async () => {
    if (!stdout && !stderr) return;
    try {
      await navigator.clipboard.writeText(stdout + separator + stderr);
      toast.success("Validation output copied");
    } catch {
      toast.error("Failed to copy validation output");
    }
  }, [stdout, separator, stderr]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        size="5xl"
        className="flex h-[min(44rem,calc(100dvh-2rem))] flex-col gap-0 overflow-hidden p-0 sm:p-0"
      >
        <DialogHeader className="m-0 shrink-0 gap-3 border-b border-divider px-14 py-4 text-center sm:m-0 sm:px-14 sm:text-center">
          <DialogTitle className="flex items-center justify-center gap-2 text-base">
            <SquareTerminal className="size-4 shrink-0" />
            Terminal output
          </DialogTitle>
          <DialogDescription className="break-words font-mono text-xs text-foreground/80">
            {result?.command ?? "Validation command"}
          </DialogDescription>
          <div className="flex items-center justify-center gap-1">
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-8"
              aria-label="Refresh terminal output"
              disabled={!hasArtifacts || loading}
              onClick={() => void refresh()}
            >
              <RefreshCw className={loading ? "animate-spin" : undefined} />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-8"
              aria-label="Copy terminal output"
              disabled={!stdout && !stderr}
              onClick={() => void copyOutput()}
            >
              <Copy />
            </Button>
          </div>
        </DialogHeader>
        <div className="min-h-0 flex-1 overflow-auto bg-zinc-950 p-4 font-mono text-xs leading-5 text-zinc-200 sm:p-5">
          {loading && !output ? (
            <div className="flex h-full items-center justify-center gap-2 text-zinc-400">
              <Loader2 className="size-4 animate-spin" />
              Loading output…
            </div>
          ) : error ? (
            <div role="alert" className="whitespace-pre-wrap text-failure">
              {error}
            </div>
          ) : stdout || stderr ? (
            <pre className="whitespace-pre-wrap break-words font-mono">
              {stdout}
              {separator}
              {stderr}
            </pre>
          ) : (
            <div className="flex h-full items-center justify-center text-center text-zinc-500">
              {result?.status === "pending"
                ? "This step has not started yet."
                : result?.status === "skipped"
                  ? "This step was skipped, so it has no terminal output."
                  : "This step has not produced any terminal output."}
            </div>
          )}
        </div>
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-divider px-5 py-2 text-[11px] text-muted-foreground sm:px-6">
          <span>{output?.status ?? result?.status ?? "pending"}</span>
          <span>
            {output
              ? [
                  output.stdout ? `stdout ${byteCount(output.stdout.totalBytes)}` : "",
                  output.stderr ? `stderr ${byteCount(output.stderr.totalBytes)}` : "",
                ]
                  .filter(Boolean)
                  .join(" · ") || "No output"
              : hasArtifacts
                ? `Up to the latest ${byteCount(REVIEW_VALIDATION_OUTPUT_MAX_BYTES)} per stream`
                : "No output file"}
            {result?.status === "running" ? " · updating live" : ""}
          </span>
        </div>
      </DialogContent>
    </Dialog>
  );
}

const UNSETTLED_RESULT_STATUSES: ReadonlySet<ReviewValidationResult["status"]> = new Set([
  "pending",
  "queued",
  "running",
]);

type PendingCommandActions = {
  /** Commands the user asked to stop. */
  stop: ReadonlySet<string>;
  /** Commands the user asked to run without waiting for capacity. */
  start: ReadonlySet<string>;
};
type PendingCommandRequests = PendingCommandActions & { runId: string };

function emptyPendingRequests(runId: string): PendingCommandRequests {
  return { runId, stop: new Set(), start: new Set() };
}

/** Stop follows the snapshot. Run stays pending until its control response. */
function settlePendingRequests(
  current: PendingCommandRequests,
  run: ReviewValidationRun,
  runActive: boolean,
): PendingCommandRequests {
  if (current.runId !== run.id) return emptyPendingRequests(run.id);
  if (current.stop.size === 0) return current;
  const stop = new Set(
    Array.from(current.stop).filter((id) => {
      const status = run.results.find((result) => result.id === id)?.status;
      return runActive && status !== undefined && UNSETTLED_RESULT_STATUSES.has(status);
    }),
  );
  return stop.size === current.stop.size ? current : { ...current, stop };
}

/** Ids of the commands the plan scoped to the change's own tests. */
function changedTestIds(run: ReviewValidationRun): Set<string> {
  return new Set(
    run.plan.commands.filter((command) => command.scope === "changed").map((command) => command.id),
  );
}

/**
 * One line with the change's own tests' result, apart from every other suite,
 * e.g. "Changed tests: passed (17 tests ran)" or "Changed tests: 1 passed, 1
 * running"; the count appears once a command has reported one. Null
 * when the plan scoped no command to them.
 */
export function changedTestsSummary(run: ReviewValidationRun): string | null {
  const ids = changedTestIds(run);
  if (ids.size === 0) return null;
  const counts = new Map<string, number>();
  let testsRun: number | undefined;
  let reportedCounts = 0;
  for (const result of run.results) {
    if (!ids.has(result.id)) continue;
    const label = result.status === "queued" ? "waiting for capacity" : statusWord(result);
    counts.set(label, (counts.get(label) ?? 0) + 1);
    if (result.testsRun !== undefined) {
      testsRun = (testsRun ?? 0) + result.testsRun;
      reportedCounts++;
    }
  }
  const parts = [...counts].map(([label, count]) => (ids.size === 1 ? label : `${count} ${label}`));
  // How many tests actually ran, so "passed" after running nothing cannot pass for proof.
  const ran =
    testsRun === undefined
      ? ""
      : ` (${testsRun} ${testsRun === 1 ? "test" : "tests"} ran${reportedCounts < ids.size ? `, count reported by ${reportedCounts} of ${ids.size} commands` : ""})`;
  return `Changed tests: ${parts.join(", ")}${ran}`;
}

/** A command that exited 0 without running a test is not called a pass. */
const statusWord = (result: ReviewValidationResult): string =>
  passedWithoutTests(result) ? "ran no tests" : result.status;

/**
 * A settled command's tests, zeros included, so "0 failed" is said rather than
 * left to be guessed. A command that ran none says so. One whose output gives
 * no count says that only when it ran test files: a lint has no tests to count.
 */
function ResultCounts({
  result,
  testFiles,
}: {
  result: ReviewValidationRun["results"][number];
  testFiles: boolean;
}) {
  const counted = testCommandCount(result);
  if (counted.kind === "not-run" || (counted.kind === "unknown" && !testFiles)) return null;
  // Its status says it already.
  if (counted.kind === "none" && result.status === "passed") return null;
  const parts =
    counted.kind === "counted"
      ? ([
          ["failed", counted.failed, "text-failure"],
          ["passed", counted.passed, "text-success"],
          ["skipped", counted.skipped, ""],
        ] as const)
      : [];
  return (
    <span data-slot="validation-test-counts" className="mt-1 block whitespace-normal">
      {counted.kind === "counted"
        ? parts
            .filter(([, count]) => count !== null)
            .map(([label, count, tone], index) => (
              <span key={label}>
                {index > 0 ? " · " : counted.atLeast ? "at least " : ""}
                <span className={count ? tone : undefined}>
                  {count} {label}
                </span>
              </span>
            ))
        : countText(counted)}
    </span>
  );
}

/** Snapshot projection plus an on-demand bounded log reader; lifecycle remains backend-owned. */
export function ReviewValidationStatus({
  environmentId,
  run,
  reviewPackage,
  now: liveNow,
  loadOutput: loadOutputOverride,
  loadTests: loadTestsOverride,
  stopCommand: stopCommandOverride,
  runNowCommand: runNowCommandOverride,
  onStop,
  stopping = false,
}: {
  environmentId: string;
  run: ReviewValidationRun;
  reviewPackage?: { id: string; sha256?: string };
  /**
   * Parent-owned live time, so every running row advances on the same tick.
   * Without it the surrounding `RuntimeClockContext` is read, so the owner
   * need not re-render each second.
   */
  now?: number;
  loadOutput?: typeof getReviewValidationOutput;
  /** Reads one command's per-test results for its expanded row. */
  loadTests?: typeof getReviewValidationTests;
  /**
   * Stops one unsettled command; the rest of the run continues. Pass `null` to
   * hide per-command stop controls.
   */
  stopCommand?: typeof stopReviewValidationCommand | null;
  /**
   * Starts one command that is waiting for capacity without waiting any
   * longer. Pass `null` to hide per-command run controls.
   */
  runNowCommand?: typeof runReviewValidationCommandNow | null;
  /** Optional owner action that stops active commands while retaining partial evidence. */
  onStop?: () => void;
  stopping?: boolean;
}) {
  const nodeBackend = useScopeBackend();
  const loadOutput =
    loadOutputOverride === undefined ? nodeBackend.getReviewValidationOutput : loadOutputOverride;
  const loadTests =
    loadTestsOverride === undefined ? nodeBackend.getReviewValidationTests : loadTestsOverride;
  const stopCommand =
    stopCommandOverride === undefined
      ? nodeBackend.stopReviewValidationCommand
      : stopCommandOverride;
  const runNowCommand =
    runNowCommandOverride === undefined
      ? nodeBackend.runReviewValidationCommandNow
      : runNowCommandOverride;
  // Without a parent time or clock, times are measured from when this mounted.
  const [mountedAt] = useState(Date.now);
  const clock = useContext(RuntimeClockContext);
  const clockNow = useRuntimeClockNow(clock, liveNow === undefined, mountedAt);
  const now = liveNow ?? clockNow;
  const validationElapsedMs = reviewValidationElapsedMs(run, now);
  const notes = run.plan.limitations;
  const changedIds = changedTestIds(run);
  const changedSummary = changedTestsSummary(run);
  const [selectedResultId, setSelectedResultId] = useState<string | null>(null);
  // Rows opened to show their tests, per run.
  const [expandedRows, setExpandedRows] = useState<{ runId: string; ids: Set<string> }>(() => ({
    runId: run.id,
    ids: new Set(),
  }));
  const expandedIds = expandedRows.runId === run.id ? expandedRows.ids : new Set<string>();
  const toggleRow = (id: string) => {
    const ids = new Set(expandedIds);
    if (ids.has(id)) ids.delete(id);
    else ids.add(id);
    setExpandedRows({ runId: run.id, ids });
  };
  const selectedResult = run.results.find((result) => result.id === selectedResultId);
  const runActive = run.status === "running";
  const statusLabel = run.status === "cancelled" ? "canceled" : run.status;
  // Requested stops and starts stay visible until the authoritative snapshot
  // settles them.
  const [pendingRequests, setPendingRequests] = useState<PendingCommandRequests>(() =>
    emptyPendingRequests(run.id),
  );
  const currentRunId = useRef(run.id);
  useLayoutEffect(() => {
    currentRunId.current = run.id;
  }, [run.id]);
  const currentRequests =
    pendingRequests.runId === run.id ? pendingRequests : emptyPendingRequests(run.id);
  // Each new snapshot drops the requests it settled.
  const [settledFrom, setSettledFrom] = useState({
    runId: run.id,
    results: run.results,
    runActive,
  });
  if (
    settledFrom.runId !== run.id ||
    settledFrom.results !== run.results ||
    settledFrom.runActive !== runActive
  ) {
    setSettledFrom({ runId: run.id, results: run.results, runActive });
    setPendingRequests((current) => settlePendingRequests(current, run, runActive));
  }
  const requestCommandAction = useCallback(
    async (kind: keyof PendingCommandActions, result: ReviewValidationResult) => {
      const action = kind === "stop" ? stopCommand : runNowCommand;
      if (!action) return;
      setPendingRequests((current) => {
        const base = current.runId === run.id ? current : emptyPendingRequests(run.id);
        return { ...base, [kind]: new Set(base[kind]).add(result.id) };
      });
      let failed = false;
      try {
        await action(environmentId, run, result.id);
      } catch (reason) {
        failed = true;
        if (currentRunId.current === run.id)
          toast.error(
            `Failed to ${kind === "stop" ? "stop" : "start"} ${result.command}: ${reason instanceof Error ? reason.message : String(reason)}`,
          );
      } finally {
        // A cooperative group can start and return the suite to the queue
        // before the next snapshot. Run settles with the control response.
        if (kind === "start" || failed)
          setPendingRequests((current) => {
            if (current.runId !== run.id || !current[kind].has(result.id)) return current;
            const ids = new Set(current[kind]);
            ids.delete(result.id);
            return { ...current, [kind]: ids };
          });
      }
    },
    [environmentId, run, stopCommand, runNowCommand],
  );

  return (
    <section
      aria-label="Review validation"
      className="rounded-lg border border-border/60 bg-card/35 p-3 text-xs"
    >
      <div className="mb-2 flex items-center justify-between gap-2">
        <h3 className="font-semibold">Validation</h3>
        <div className="flex items-center gap-2">
          <span className="text-muted-foreground">
            {stopping
              ? "Stopping"
              : run.status === "planned" ||
                  (run.status === "running" &&
                    (run.queueReason ||
                      (run.results.some((result) => result.status === "queued") &&
                        !run.results.some((result) => result.status === "running"))))
                ? "Queued"
                : statusLabel}
          </span>
          {onStop && (run.status === "planned" || run.status === "running") && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-7 px-2 text-[11px]"
              disabled={stopping}
              onClick={onStop}
            >
              {stopping ? <Loader2 className="animate-spin" /> : <Square />}
              {stopping ? "Stopping tests…" : "Stop tests and continue"}
            </Button>
          )}
        </div>
      </div>
      <p className="mb-2 text-muted-foreground">
        {run.discoveryDurationMs !== undefined &&
          `Discovery and snapshot: ${(run.discoveryDurationMs / 1000).toFixed(1)}s. `}
        {validationElapsedMs !== null &&
          `Validation: ${(validationElapsedMs / 1000).toFixed(1)}s. `}
        {run.sealingDurationMs !== undefined &&
          `Packaging: ${(run.sealingDurationMs / 1000).toFixed(1)}s.`}
      </p>
      {changedSummary && (
        <p data-slot="validation-changed-summary" className="mb-2 font-medium">
          {changedSummary}
        </p>
      )}
      {run.queueReason && (
        <p role="status" className="mb-2 text-muted-foreground">
          {run.queueReason}
        </p>
      )}
      {/* A size container, so an expanded row's tests can keep to the visible width. */}
      <div className="@container overflow-x-auto rounded-md border border-border">
        <table
          aria-label="Validation commands"
          className="w-full min-w-[36rem] table-fixed border-collapse text-left"
        >
          <thead className="bg-muted/50 text-muted-foreground">
            <tr className="divide-x divide-border border-b border-border">
              <th scope="col" className="px-2 py-2 font-medium">
                Command
              </th>
              <th scope="col" className="w-44 px-2 py-2 font-medium">
                Status
              </th>
              <th scope="col" className="w-20 px-2 py-2 text-right font-medium">
                Duration
              </th>
              <th scope="col" className="w-20 px-2 py-2 text-right font-medium">
                Queued
              </th>
              <th scope="col" className="w-16 px-1 py-2 text-center font-medium">
                Output
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {run.results.map((result) => {
              const resultElapsedMs = reviewValidationResultElapsedMs(result, now);
              const queuedMs = result.queuedMs ?? 0;
              const stoppingResult = currentRequests.stop.has(result.id);
              const canStopResult =
                stopCommand !== null &&
                runActive &&
                !stopping &&
                UNSETTLED_RESULT_STATUSES.has(result.status);
              const startingResult = currentRequests.start.has(result.id);
              const canRunNow =
                // A mocked or older backend binding may not provide it.
                Boolean(runNowCommand) &&
                runActive &&
                !stopping &&
                !stoppingResult &&
                result.status === "queued";
              const expanded = expandedIds.has(result.id);
              return (
                <Fragment key={result.id}>
                  <tr
                    data-slot="validation-row"
                    className={cn(
                      "divide-x divide-border transition-colors hover:bg-accent/50",
                      expanded && "bg-accent/25",
                    )}
                    onClick={() => toggleRow(result.id)}
                  >
                    <td className="cursor-pointer px-2 py-2 align-top">
                      {/* The chevron has its own column, so the queue reason and
                          limitation stay aligned under the command. */}
                      <div className="flex items-start gap-1">
                        <button
                          type="button"
                          aria-expanded={expanded}
                          aria-label={`${expanded ? "Hide" : "Show"} tests for ${result.command}`}
                          className="-ml-1 inline-flex size-4 shrink-0 items-center justify-center rounded text-muted-foreground hover:text-foreground"
                          onClick={(event) => {
                            event.stopPropagation();
                            toggleRow(result.id);
                          }}
                        >
                          <ChevronRight
                            aria-hidden="true"
                            className={cn("size-3.5 transition-transform", expanded && "rotate-90")}
                          />
                        </button>
                        <div className="min-w-0 flex-1">
                          {changedIds.has(result.id) && (
                            <span
                              data-slot="validation-changed-tests"
                              className="mb-1 mr-1 inline-block rounded border border-primary/40 px-1 py-px text-[10px] font-medium text-primary"
                              title="Runs only the tests this change adds or edits; its result is reported on its own"
                            >
                              Changed tests
                            </span>
                          )}
                          <code className="break-all">{result.command}</code>
                          <QueueWait result={result} now={now} />
                          {result.limitation && (
                            <div
                              data-slot="validation-limitation"
                              className="mt-1 break-words text-muted-foreground"
                            >
                              <span className="sr-only">{result.command}: </span>
                              {result.limitation}
                            </div>
                          )}
                        </div>
                      </div>
                    </td>
                    <td
                      data-slot="validation-status"
                      className="whitespace-nowrap px-2 py-2 align-top text-muted-foreground"
                    >
                      <div className="flex items-start justify-between gap-1">
                        <span data-slot="validation-status-label">
                          {stoppingResult && canStopResult
                            ? "stopping"
                            : startingResult && canRunNow
                              ? "starting"
                              : result.status === "queued"
                                ? "waiting for capacity"
                                : statusWord(result)}
                          <ResultCounts result={result} testFiles={changedIds.has(result.id)} />
                        </span>
                        <div className="flex shrink-0 items-start">
                          {canRunNow && (
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon"
                              className="-my-1 size-6 shrink-0 text-muted-foreground hover:text-primary"
                              aria-label={`Run ${result.command} now`}
                              title="Run this command now without waiting for capacity"
                              disabled={startingResult}
                              onClick={(event) => {
                                event.stopPropagation();
                                void requestCommandAction("start", result);
                              }}
                              onKeyDown={(event) => event.stopPropagation()}
                            >
                              {startingResult ? (
                                <Loader2 className="size-3.5 animate-spin" />
                              ) : (
                                <Play className="size-3" />
                              )}
                            </Button>
                          )}
                          {canStopResult && (
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon"
                              className="-my-1 size-6 shrink-0 text-muted-foreground hover:text-failure"
                              aria-label={`Stop ${result.command}`}
                              title={
                                result.status === "running"
                                  ? "Stop this command; the remaining commands continue"
                                  : "Skip this command; the remaining commands continue"
                              }
                              disabled={stoppingResult}
                              onClick={(event) => {
                                event.stopPropagation();
                                void requestCommandAction("stop", result);
                              }}
                              onKeyDown={(event) => event.stopPropagation()}
                            >
                              {stoppingResult ? (
                                <Loader2 className="size-3.5 animate-spin" />
                              ) : (
                                <Square className="size-3" />
                              )}
                            </Button>
                          )}
                        </div>
                      </div>
                    </td>
                    <td
                      data-slot="validation-elapsed"
                      className="px-2 py-2 text-right align-top tabular-nums text-muted-foreground"
                    >
                      {resultElapsedMs !== null ? formatSeconds(resultElapsedMs) : ""}
                      {(result.reservedWorkers !== undefined ||
                        (result.cpuMs !== undefined && result.durationMs >= 1000)) && (
                        <div
                          data-slot="validation-usage"
                          className="mt-1 whitespace-nowrap"
                          title="Average cores used (CPU time over wall time) and host scheduler slots reserved"
                        >
                          {result.cpuMs !== undefined && result.durationMs >= 1000 && (
                            <div>{(result.cpuMs / result.durationMs).toFixed(1)} cores</div>
                          )}
                          {result.reservedWorkers !== undefined && (
                            <div>
                              {result.reservedWorkers}{" "}
                              {result.reservedWorkers === 1 ? "slot" : "slots"}
                            </div>
                          )}
                        </div>
                      )}
                    </td>
                    <td
                      data-slot="validation-queued"
                      className="px-2 py-2 text-right align-top tabular-nums text-muted-foreground"
                    >
                      {queuedMs > 0 ? formatSeconds(queuedMs) : ""}
                    </td>
                    <td className="px-1 py-1 text-center align-top">
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="size-6 text-muted-foreground"
                        aria-label={`View terminal output for ${result.command}`}
                        onClick={(event) => {
                          event.stopPropagation();
                          setSelectedResultId(result.id);
                        }}
                      >
                        <SquareTerminal className="size-3.5" aria-hidden="true" />
                      </Button>
                    </td>
                  </tr>
                  {expanded && (
                    <tr data-slot="validation-tests-row" className="bg-background/30">
                      <td colSpan={5} className="p-0">
                        {/* On a narrow pane the table scrolls sideways; the tests stay
                            pinned to the visible width so counts and errors are not
                            pushed out of view. */}
                        <div className="sticky left-0 w-[100cqw]">
                          <ValidationTestTree
                            environmentId={environmentId}
                            run={run}
                            result={result}
                            loadTests={loadTests}
                            packageRevision={
                              reviewPackage?.id === run.id ? reviewPackage.sha256 : undefined
                            }
                            onViewOutput={() => setSelectedResultId(result.id)}
                          />
                        </div>
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
      {((run.environmentChanges && run.environmentChanges.length > 0) ||
        (run.environmentChangesOmitted ?? 0) > 0) && (
        <details className="mt-3 text-xs text-muted-foreground">
          <summary className="cursor-pointer select-none">environment state changed</summary>
          <ul aria-label="Files changed since the snapshot" className="mt-1.5 space-y-1 font-mono">
            {(run.environmentChanges ?? []).map((file) => (
              <li key={file} className="break-all">
                {file}
              </li>
            ))}
            {(run.environmentChangesOmitted ?? 0) > 0 && (
              <li>and {run.environmentChangesOmitted} more</li>
            )}
          </ul>
        </details>
      )}
      {notes.length > 0 && (
        <details className="mt-3 rounded-md border border-border/45 bg-background/30 px-3 py-2 text-foreground">
          <summary className="cursor-pointer select-none text-xs font-medium">Notes</summary>
          <ul className="mt-2 space-y-1.5 text-xs leading-relaxed">
            {notes.map((note, index) => (
              <li key={index} className="flex gap-2">
                <span className="mt-[0.45rem] size-1 shrink-0 rounded-full bg-muted-foreground/60" />
                <span className="min-w-0">{note}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
      {run.error && <p className="mt-2 text-failure">{run.error}</p>}
      <p className="mt-2 text-muted-foreground">
        Command output is saved as review evidence. Independent checks run concurrently when their
        resource requirements allow it.
      </p>
      <ValidationOutputModal
        key={JSON.stringify([environmentId, run.id, selectedResultId])}
        environmentId={environmentId}
        run={run}
        result={selectedResult}
        open={selectedResult !== undefined}
        onOpenChange={(open) => !open && setSelectedResultId(null)}
        loadOutput={loadOutput}
      />
    </section>
  );
}
