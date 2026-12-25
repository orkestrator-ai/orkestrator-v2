import type {
  ReviewValidationResult,
  ReviewValidationRun,
  ReviewValidationTestReport,
  ReviewValidationTestVerdict,
} from "@orkestrator/protocol/review-workflow";
import { testCommandCount } from "@orkestrator/protocol/test-results";
import { Check, ChevronRight, Loader2, Minus, X } from "lucide-react";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import type { getReviewValidationTests } from "@/lib/backend";
import { cn } from "@/lib/utils";
import {
  buildTestTree,
  defaultExpandedGroups,
  filterTestTree,
  formatTestDuration,
  reportTests,
  totalCounts,
  type TestCounts,
  type TestTreeFilter,
  type TestTreeNode,
} from "./validation-test-tree";

const SETTLED = new Set<ReviewValidationResult["status"]>(["passed", "failed", "incomplete"]);

const REASON_LABELS: Record<string, string> = {
  "test-file-changed": "test file changed",
  "imports-changed-file": "imports a changed file",
  "reaches-changed-file-indirectly": "reaches a changed file",
  "references-changed-path": "names a changed path",
  "global-change": "shared config changed",
};

/** A short label for the failure triage's verdict, and how loud to paint it. */
export function verdictBadge(verdict: ReviewValidationTestVerdict): {
  label: string;
  tone: "failure" | "warning" | "muted";
} {
  const reasons = new Set(verdict.reasons);
  if (verdict.outcome === "flaky" || reasons.has("passed-on-retry"))
    return { label: "flaky · passed on retry", tone: "muted" };
  if (
    reasons.has("failed-on-merge-base") ||
    reasons.has("failed-on-target-ci") ||
    reasons.has("failed-on-same-base")
  )
    return { label: "pre-existing on merge base", tone: "warning" };
  if (verdict.verdict === "related") {
    const why = verdict.reasons.map((reason) => REASON_LABELS[reason]).find(Boolean);
    return { label: why ? `related · ${why}` : "related", tone: "failure" };
  }
  if (verdict.verdict === "unrelated") return { label: "unrelated", tone: "muted" };
  return { label: "undetermined", tone: "muted" };
}

function StatusIcon({ counts }: { counts: TestCounts }) {
  if (counts.failed > 0) return <X aria-hidden="true" className="size-3.5 shrink-0 text-failure" />;
  if (counts.passed > 0)
    return <Check aria-hidden="true" className="size-3.5 shrink-0 text-success" />;
  return <Minus aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />;
}

function Counts({ counts }: { counts: TestCounts }) {
  // Each number carries its status icon, so "✕1 ✓8" reads without a legend.
  const parts = [
    { count: counts.failed, label: "failed", Icon: X, tone: "text-failure" },
    { count: counts.passed, label: "passed", Icon: Check, tone: "text-success" },
    { count: counts.skipped, label: "skipped", Icon: Minus, tone: "text-muted-foreground" },
  ].filter((part) => part.count > 0);
  return (
    <span className="flex shrink-0 gap-2 tabular-nums">
      {parts.map(({ count, label, Icon, tone }) => (
        <span key={label} className={cn("inline-flex items-center gap-0.5", tone)}>
          <Icon aria-hidden="true" className="size-3" />
          {count}
          <span className="sr-only"> {label}</span>
        </span>
      ))}
    </span>
  );
}

function Duration({ ms }: { ms: number | undefined }) {
  return (
    <span className="w-14 shrink-0 text-right tabular-nums text-muted-foreground">
      {ms !== undefined ? formatTestDuration(ms) : ""}
    </span>
  );
}

function TreeNodes({
  nodes,
  expanded,
  onToggle,
  onViewOutput,
}: {
  nodes: TestTreeNode[];
  expanded: Set<string>;
  onToggle: (id: string) => void;
  onViewOutput: () => void;
}) {
  return (
    <ul role="list" className="space-y-px">
      {nodes.map((node) => {
        if (node.test) {
          const test = node.test;
          const badge = node.verdict ? verdictBadge(node.verdict) : null;
          return (
            <li key={node.id} data-slot="validation-test" data-status={test.status}>
              <div className="flex items-start gap-1.5 py-0.5 pl-5">
                <span className="mt-px">
                  <StatusIcon counts={node.counts} />
                </span>
                <span className="min-w-0 flex-1 break-words">
                  <span className="sr-only">{test.status}: </span>
                  {test.count !== undefined
                    ? `${node.label} ${test.status}, not listed one by one`
                    : node.label}
                  {badge && (
                    <span
                      data-slot="validation-test-verdict"
                      className={cn(
                        "ml-1.5 inline-block rounded border px-1 text-[10px] leading-4",
                        badge.tone === "failure" && "border-failure/40 text-failure",
                        badge.tone === "warning" && "border-amber-400/40 text-amber-300",
                        badge.tone === "muted" && "border-border text-muted-foreground",
                      )}
                    >
                      {badge.label}
                    </span>
                  )}
                </span>
                <Duration ms={test.durationMs} />
              </div>
              {test.status === "failed" && (
                <div className="mb-1 ml-10 mr-14 border-l-2 border-failure/60 bg-failure/5 px-2 py-1">
                  {test.message && (
                    <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] text-failure/90">
                      {test.message}
                    </pre>
                  )}
                  <button
                    type="button"
                    className="mt-1 text-[11px] text-primary hover:underline"
                    onClick={onViewOutput}
                  >
                    View in output
                  </button>
                </div>
              )}
            </li>
          );
        }
        const open = expanded.has(node.id);
        return (
          <li key={node.id} data-slot="validation-test-group">
            <button
              type="button"
              aria-expanded={open}
              className="flex w-full items-center gap-1.5 rounded px-0 py-0.5 text-left hover:bg-accent/40"
              onClick={() => onToggle(node.id)}
            >
              <ChevronRight
                aria-hidden="true"
                className={cn(
                  "size-3.5 shrink-0 text-muted-foreground transition-transform",
                  open && "rotate-90",
                )}
              />
              <StatusIcon counts={node.counts} />
              <span
                className={cn(
                  "min-w-0 flex-1 break-all",
                  node.isFile ? "font-mono text-[11px]" : "font-medium",
                )}
              >
                {node.label}
              </span>
              <Counts counts={node.counts} />
              <Duration ms={node.durationMs} />
            </button>
            {open && (
              <div className="pl-4">
                <TreeNodes
                  nodes={node.children}
                  expanded={expanded}
                  onToggle={onToggle}
                  onViewOutput={onViewOutput}
                />
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

const SOURCE_LABELS: Record<string, string> = {
  junit: "From the command's JUnit reports",
  output: "From the test lines the command printed",
};

type LoadState =
  { key: string; report: ReviewValidationTestReport } | { key: string; error: string };

/**
 * The per-test list under one expanded validation row. It is read when the
 * row opens and again when the command settles; while the command runs there
 * is nothing to read yet.
 */
export function ValidationTestTree({
  environmentId,
  run,
  result,
  loadTests,
  packageRevision,
  onViewOutput,
}: {
  environmentId: string;
  run: ReviewValidationRun;
  result: ReviewValidationResult;
  loadTests: typeof getReviewValidationTests;
  packageRevision?: string;
  onViewOutput: () => void;
}) {
  const settled = SETTLED.has(result.status);
  // A new summary means the worker saved a new list.
  const key = `${environmentId}\u0000${run.id}\u0000${result.id}\u0000${result.status}\u0000${JSON.stringify(result.testSummary ?? null)}\u0000${packageRevision ?? ""}`;
  const [state, setState] = useState<LoadState | null>(null);
  useEffect(() => {
    if (!settled) return;
    let cancelled = false;
    loadTests(environmentId, run.id, result.id).then(
      (report) => {
        if (!cancelled) setState({ key, report });
      },
      (reason: unknown) => {
        if (!cancelled)
          setState({ key, error: reason instanceof Error ? reason.message : String(reason) });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [environmentId, key, loadTests, result.id, run.id, settled]);

  const report = state && state.key === key && "report" in state ? state.report : null;
  const tree = useMemo(
    () => (report ? buildTestTree(reportTests(report), report.verdicts) : []),
    [report],
  );
  const counts = useMemo(() => totalCounts(tree), [tree]);
  const [filterChoice, setFilterChoice] = useState<TestTreeFilter | null>(null);
  // A choice that no longer matches anything (a rerun fixed the failures)
  // falls back to the default.
  const filter =
    filterChoice && (filterChoice === "all" || counts[filterChoice] > 0)
      ? filterChoice
      : counts.failed > 0
        ? "failed"
        : "all";
  const visible = useMemo(() => filterTestTree(tree, filter), [tree, filter]);
  const [expandedChoice, setExpandedChoice] = useState<Set<string> | null>(null);
  const expanded = useMemo(
    () => expandedChoice ?? defaultExpandedGroups(tree),
    [expandedChoice, tree],
  );
  const toggle = (id: string) => {
    const next = new Set(expanded);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setExpandedChoice(next);
  };

  let body: ReactNode;
  if (!settled) {
    body = (
      <p className="text-muted-foreground">
        {result.status === "skipped"
          ? "This command was skipped, so it ran no tests."
          : "Tests are listed when this command finishes."}
      </p>
    );
  } else if (state && state.key === key && "error" in state) {
    body = <p className="text-failure">Could not read the test results: {state.error}</p>;
  } else if (!report) {
    body = (
      <p className="flex items-center gap-1.5 text-muted-foreground">
        <Loader2 aria-hidden="true" className="size-3.5 animate-spin" />
        Loading tests…
      </p>
    );
  } else if (tree.length === 0) {
    body = (
      <p className="text-muted-foreground">
        {report.summary?.partial
          ? "Test evidence is incomplete."
          : testCommandCount(result).kind === "none"
            ? "No tests ran."
            : "No individual tests were found in this command's output."}{" "}
        <button type="button" className="text-primary hover:underline" onClick={onViewOutput}>
          View output
        </button>
      </p>
    );
  } else {
    const filters: Array<[TestTreeFilter, string, number]> = [
      ["all", "All", counts.passed + counts.failed + counts.skipped],
      ["failed", "Failed", counts.failed],
      ["skipped", "Skipped", counts.skipped],
    ];
    body = (
      <>
        <div role="group" aria-label="Show tests" className="mb-2 flex flex-wrap gap-1.5">
          {filters
            .filter(([value, , count]) => value === "all" || count > 0)
            .map(([value, label, count]) => (
              <button
                key={value}
                type="button"
                aria-pressed={filter === value}
                className={cn(
                  "rounded border px-1.5 py-px text-[11px]",
                  filter === value
                    ? "border-primary bg-primary/15 text-foreground"
                    : "border-border text-muted-foreground hover:text-foreground",
                )}
                onClick={() => setFilterChoice(value)}
              >
                {label} {count}
              </button>
            ))}
        </div>
        <TreeNodes
          nodes={visible}
          expanded={expanded}
          onToggle={toggle}
          onViewOutput={onViewOutput}
        />
        <p className="mt-2 text-[11px] text-muted-foreground">
          {report.tests.length > 0 && report.summary
            ? SOURCE_LABELS[report.summary.source]
            : "From the failure checks run on this command's output"}
          {report.omitted > 0 &&
            `. ${report.omitted} more ${report.omitted === 1 ? "test is" : "tests are"} counted but not listed`}
          {report.summary &&
            report.summary.failed > counts.failed &&
            `, including ${report.summary.failed - counts.failed} failed`}
          .{report.summary?.partial && " Some results could not be counted."}
        </p>
      </>
    );
  }
  return (
    <div data-slot="validation-tests" className="py-2 pl-6 pr-2">
      {body}
    </div>
  );
}
