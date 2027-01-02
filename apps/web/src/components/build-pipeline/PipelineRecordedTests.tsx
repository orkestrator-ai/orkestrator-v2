import { useMemo, type ReactNode } from "react";
import { ArrowRight } from "lucide-react";
import { pipelineFollowUps } from "@orkestrator/protocol/build-pipeline-notes";
import { unrepairedChecks } from "@orkestrator/protocol/change-tests";
import { testGapCount } from "@orkestrator/protocol/test-gaps";
import { buildTestResults } from "@orkestrator/protocol/test-results";
import { Button } from "@/components/ui/button";
import type { BuildPipeline } from "@/stores/buildPipelineStore";
import { PipelineNeedsALook } from "./PipelineNeedsALook";
import { TestGaps } from "./TestGaps";
import { TestResultsSummary } from "./TestResultsSummary";
import { UnrepairedChecks } from "./UnrepairedChecks";
import { hasTestResults } from "./test-results-view";

type TestedPipeline = Pick<BuildPipeline, "changeTests" | "validationHistory" | "validationRun">;

/** Whether the Test step recorded results that Notes can lead with. */
export function hasRecordedTests(pipeline: TestedPipeline): boolean {
  return pipeline.changeTests !== undefined && hasTestResults(pipeline.changeTests);
}

/**
 * The top of a build's notes: the results the Test step recorded, never an
 * agent's account of them, then what a person still has to look at.
 */
export function PipelineNotesLead({
  pipeline,
  onShowTests,
}: {
  pipeline: BuildPipeline;
  /** Opens the Test step, where this surface can. */
  onShowTests?: () => void;
}): ReactNode {
  const followUps = pipelineFollowUps(pipeline);
  // With a test that needs a look, "nothing was flagged" would be wrong.
  const quiet =
    followUps.length === 0 &&
    (testGapCount(pipeline.changeTests) > 0 || unrepairedChecks(pipeline.changeTests).length > 0);
  return (
    <div className="flex flex-col gap-4">
      <PipelineRecordedTests pipeline={pipeline} onShowTests={onShowTests} />
      {quiet ? null : <PipelineNeedsALook followUps={followUps} />}
    </div>
  );
}

function PipelineRecordedTests({
  pipeline,
  onShowTests,
}: {
  pipeline: TestedPipeline;
  onShowTests?: () => void;
}) {
  const { changeTests, validationHistory, validationRun } = pipeline;
  const results = useMemo(
    () => buildTestResults({ changeTests, validationHistory, validationRun }),
    [changeTests, validationHistory, validationRun],
  );
  if (!changeTests || !results || !hasTestResults(changeTests)) return null;
  return (
    <section
      aria-label="Test results"
      data-testid="pipeline-recorded-tests"
      className="rounded-lg border border-border/60 bg-muted/10 px-4 py-3"
    >
      <TestResultsSummary state={changeTests} results={results} headingLevel="h2" />
      <UnrepairedChecks state={changeTests} className="mt-2 ml-6" />
      <TestGaps state={changeTests} />
      {onShowTests ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="mt-2 ml-6 h-7 gap-1.5 text-xs"
          onClick={onShowTests}
        >
          Open the Test step
          <ArrowRight aria-hidden className="size-3.5" />
        </Button>
      ) : null}
    </section>
  );
}
