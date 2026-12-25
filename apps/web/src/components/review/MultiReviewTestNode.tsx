import type { ReactNode } from "react";
import { FlaskConical, Loader2, Pause, Play } from "lucide-react";
import {
  canRunMultiReviewTests,
  isMultiReviewTestStep,
  multiReviewTestResults,
  multiReviewTestStepText,
  type MultiReviewWorkflow,
} from "@orkestrator/protocol/multi-review";
import { noTestsReason, recordedTestRuns } from "@orkestrator/protocol/test-results";
import { PipelineTestStep, type AcceptTest } from "@/components/build-pipeline/PipelineTestStep";
import {
  acceptedStatusWord,
  testNodeDetail,
  testStepRanNothing,
} from "@/components/build-pipeline/test-results-view";
import { latestActivityAt } from "@/components/flow-graph/flow-graph-model";
import { Button } from "@/components/ui/button";
import { ContextMenuItem } from "@/components/ui/context-menu";
import type { MultiReviewFlowNodeModel } from "./MultiReviewFlowGraph";
import { flowPendingLabel } from "./multi-review-flow";
import { multiReviewTestStep, stepStatusWord, validationChips } from "./multi-review-steps";
import { ReviewValidationStatus } from "./ReviewValidationStatus";

export const INSPECTOR_BUTTON_CLASS = "h-7 gap-1.5 px-2.5 text-xs";

/** A node in the graph, plus what the inspector shows when it is selected. */
export interface MultiReviewFlowNodeView {
  node: MultiReviewFlowNodeModel;
  actions: ReactNode;
  body: ReactNode;
  activityAt?: number;
}

/** After a pass there is nothing left to run, so the button repeats everything. */
export function runsAllTests(workflow: MultiReviewWorkflow): boolean {
  return workflow.testing?.outcome === "passed";
}

export function runTestsLabel(workflow: MultiReviewWorkflow): string {
  if (runsAllTests(workflow)) return "Run all tests again";
  return workflow.testing?.outcome === "blocked" ? "Run tests again" : "Run tests";
}

export function runTestsTitle(workflow: MultiReviewWorkflow): string {
  if (runsAllTests(workflow)) return "Run every listed test again, passed ones too";
  if (workflow.testing?.outcome === "blocked") {
    return "Run the tests that failed or have no result again, without changing the code";
  }
  return "Accept the findings as they are and run the tests this change needs";
}

/**
 * The Test step of a review that tests after its fixes: its node, controls and
 * the list of tests with what each did. Null in the other order, whose
 * validation belongs to the review package.
 */
export function multiReviewTestView({
  workflow,
  pending,
  stopping,
  onRun,
  onAccept,
  onStop,
  onPause,
  onResume,
}: {
  workflow: MultiReviewWorkflow;
  pending: boolean;
  stopping: boolean;
  onRun?: (all: boolean) => void;
  onAccept?: AcceptTest;
  onStop?: () => void;
  onPause?: () => void;
  onResume?: () => void;
}): MultiReviewFlowNodeView | null {
  const testing = workflow.testing;
  const status = multiReviewTestStep(workflow);
  if (!testing || !status) return null;
  const run = workflow.validationRun;
  const active = isMultiReviewTestStep(workflow);
  const running = active && workflow.phase === "preparing";
  const paused = active && workflow.phase === "paused";
  const canRun = Boolean(onRun) && canRunMultiReviewTests(workflow);
  const runLabel = runTestsLabel(workflow);
  const runTests = () => onRun?.(runsAllTests(workflow));
  const list = testing.tests;
  const results = multiReviewTestResults(workflow);
  // A pass with nothing on the list, or nothing but checks, ran no test.
  const noTests =
    status.state === "complete" && (!list || !results || testStepRanNothing(list, results));
  const unfinishedRun = run?.status === "planned" || run?.status === "running";
  return {
    node: {
      id: "test",
      kind: "test",
      title: "Test",
      state: status.state,
      neutral: noTests,
      stalled: false,
      statusLabel: noTests ? "No tests ran" : status.label,
      detail: noTests
        ? (noTestsReason(list) ?? "This change needs no test")
        : list && results
          ? testNodeDetail(list, results)
          : "Only the tests this change needs",
      runtime: null,
      runtimeLabel: "Test runtime",
      pendingLabel:
        status.state === "not-started" ? flowPendingLabel("step", status.label) : undefined,
      statusWord: noTests
        ? { text: "no tests ran", tone: "muted" }
        : ((status.state === "complete" ? acceptedStatusWord(results) : undefined) ??
          stepStatusWord(status, false)),
      validation: validationChips(run),
      error:
        status.state !== "failed"
          ? undefined
          : active
            ? workflow.error
            : (testing.problem ?? workflow.error),
      canOpen: false,
      onOpen: () => undefined,
      contextMenu: (
        <>
          <ContextMenuItem disabled={!canRun || pending} onSelect={runTests}>
            <FlaskConical />
            {runLabel}
          </ContextMenuItem>
          {paused ? (
            <ContextMenuItem disabled={!onResume || pending} onSelect={onResume}>
              <Play />
              Resume
            </ContextMenuItem>
          ) : (
            <ContextMenuItem disabled={!running || !onPause || pending} onSelect={onPause}>
              <Pause />
              Pause
            </ContextMenuItem>
          )}
        </>
      ),
    },
    actions: (
      <>
        {canRun ? (
          <Button
            variant="outline"
            size="sm"
            className={INSPECTOR_BUTTON_CLASS}
            title={runTestsTitle(workflow)}
            disabled={pending}
            onClick={runTests}
          >
            {pending ? (
              <Loader2 className="size-3.5 animate-spin" />
            ) : (
              <FlaskConical className="size-3.5" />
            )}
            {runLabel}
          </Button>
        ) : null}
        {paused && onResume ? (
          <Button
            variant="outline"
            size="sm"
            className={INSPECTOR_BUTTON_CLASS}
            disabled={pending}
            onClick={onResume}
          >
            <Play className="size-3.5" />
            Resume
          </Button>
        ) : null}
        {running && onPause ? (
          <Button
            variant="outline"
            size="sm"
            className={INSPECTOR_BUTTON_CLASS}
            disabled={pending}
            onClick={onPause}
          >
            <Pause className="size-3.5" />
            Pause
          </Button>
        ) : null}
      </>
    ),
    body: (
      <div data-testid="multi-review-test-step" className="flex flex-col gap-3">
        {/* The results below say it better once the step has passed. */}
        {testing.outcome === "passed" && results ? null : (
          <p className="text-xs break-words text-foreground/85">
            {multiReviewTestStepText(workflow)}
          </p>
        )}
        {testing.autoPrProblem && testing.outcome === "passed" ? (
          <p className="text-xs break-words text-muted-foreground">{testing.autoPrProblem}</p>
        ) : null}
        {list && (results || list.listProblem) ? (
          // A blocked step's own line already says what is wrong with the list.
          <PipelineTestStep
            state={testing.problem ? { ...list, listProblem: undefined } : list}
            runs={recordedTestRuns(testing.history, run)}
            onAccept={
              testing.outcome === "blocked" && canRunMultiReviewTests(workflow)
                ? onAccept
                : undefined
            }
          />
        ) : null}
        {run ? (
          <ReviewValidationStatus
            environmentId={workflow.environmentId}
            run={run}
            reviewPackage={testing.resultPackage}
            onStop={running && unfinishedRun ? onStop : undefined}
            stopping={
              stopping || (running && unfinishedRun && workflow.validationStopRequested === true)
            }
          />
        ) : null}
      </div>
    ),
    activityAt: latestActivityAt(testing, run),
  };
}
