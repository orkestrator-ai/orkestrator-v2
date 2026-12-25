import { CircleAlert, CircleCheck, CircleMinus, CircleX, type LucideIcon } from "lucide-react";
import type { ChangeTestState } from "@orkestrator/protocol/change-tests";
import {
  noTestsReason,
  ranNoTests,
  testResultsFacts,
  testResultsHeadline,
  type TestResults,
} from "@orkestrator/protocol/test-results";
import { cn } from "@/lib/utils";
import { testResultsTone, type TestResultsTone } from "./test-results-view";

const TONE: Record<TestResultsTone, { icon: LucideIcon; className: string }> = {
  passed: { icon: CircleCheck, className: "text-success" },
  failed: { icon: CircleX, className: "text-failure" },
  open: { icon: CircleAlert, className: "text-amber-300" },
  none: { icon: CircleMinus, className: "text-muted-foreground" },
};

/**
 * What the tests of a build or Multi Review gave, led by how many ran. The
 * Test step and the top of Notes both show it, so they always agree.
 */
export function TestResultsSummary({
  state,
  results,
  headingLevel: Heading = "h3",
}: {
  state: ChangeTestState;
  results: TestResults;
  headingLevel?: "h2" | "h3";
}) {
  const tone = testResultsTone(state, results);
  const { icon: Icon, className } = TONE[tone];
  const facts = testResultsFacts(results).join(" ");
  const reason = ranNoTests(results) ? noTestsReason(state) : undefined;
  return (
    <div data-testid="test-results-summary" data-tone={tone} className="flex items-start gap-2">
      <Icon aria-hidden className={cn("mt-0.5 size-4 shrink-0", className)} />
      <div className="min-w-0 flex-1">
        <Heading
          className={cn(
            "text-sm font-semibold break-words tabular-nums",
            tone === "none" && "text-muted-foreground",
          )}
        >
          {testResultsHeadline(results)}
        </Heading>
        {facts ? <p className="text-xs leading-5 text-muted-foreground">{facts}</p> : null}
        {reason ? (
          <p className="text-xs leading-5 break-words whitespace-pre-wrap">Why: {reason}</p>
        ) : null}
      </div>
    </div>
  );
}
