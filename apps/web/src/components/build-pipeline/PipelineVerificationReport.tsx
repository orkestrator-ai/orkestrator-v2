import { CheckCircle2, XCircle } from "lucide-react";
import {
  isSupersededPipelineSession,
  taskSnapshotCriteria,
  type BuildPipeline,
  type PipelineCriterionResult,
  type PipelineSession,
  type TaskSnapshot,
} from "@orkestrator/protocol/build-pipeline";
import { unmetCriteriaFeedback } from "@orkestrator/protocol/build-pipeline-criteria";
import { CRITERION_STATES } from "@/components/tickets/criterion-status";
import { cn } from "@/lib/utils";
import { KeyInformationProse } from "./KeyInformationProse";
import { KeyInformationText } from "./KeyInformationText";

interface VerificationReport {
  result: "pass" | "fail";
  feedback?: string;
  checks: PipelineCriterionResult[];
}

/** Old pipelines kept only the newest live verdict. Never lend it to another attempt. */
export function sessionVerificationReport(
  pipeline: BuildPipeline,
  session: PipelineSession,
): VerificationReport | undefined {
  if (
    session.phase !== "verify" ||
    session.status === "running" ||
    session.skipped ||
    session.structuredResultStatus === "pending"
  ) {
    return undefined;
  }

  const newest = pipeline.sessions.findLast(
    (entry) => entry.phase === "verify" && !isSupersededPipelineSession(entry),
  );
  const current = newest?.sessionKey === session.sessionKey;
  const result = session.verificationResult ?? (current ? pipeline.verificationResult : undefined);
  if (!result) return undefined;

  // The session copy can be truncated. Only the owner can use the full feedback.
  const feedback =
    current && pipeline.verificationResult === result
      ? (pipeline.verificationFeedback ?? session.verificationFeedback)
      : session.verificationFeedback;
  return { result, feedback, checks: session.acceptanceCriteriaResults ?? [] };
}

export function PipelineVerificationReport({
  report,
  snapshot,
  className,
}: {
  report: VerificationReport;
  snapshot: TaskSnapshot | undefined;
  className?: string;
}) {
  const passed = report.result === "pass";
  const Icon = passed ? CheckCircle2 : XCircle;
  const criteria = snapshot ? taskSnapshotCriteria(snapshot) : [];
  const checks = new Map(report.checks.map((check) => [check.id, check]));
  const satisfied = criteria.filter(({ id }) => checks.get(id)?.status === "passed").length;
  const hasChecks = criteria.some(({ id }) => checks.has(id));
  const suffix = hasChecks ? unmetCriteriaFeedback(criteria, report.checks) : "";
  const feedback = report.feedback ?? "";
  const reason = (
    suffix && feedback.endsWith(suffix) ? feedback.slice(0, -suffix.length) : feedback
  ).trim();

  return (
    <article
      aria-label="Verification report"
      className={cn(
        "@container rounded-xl border border-border bg-card text-sm text-foreground [overflow-wrap:anywhere]",
        className,
      )}
    >
      <h2
        className={cn(
          "flex items-center gap-2 rounded-t-xl border-b border-divider px-4 py-3 text-base font-semibold",
          passed ? "bg-success/5 text-success" : "bg-failure/5 text-failure",
        )}
      >
        <Icon className="size-5 shrink-0" aria-hidden="true" />
        {passed ? "Verification passed" : "Verification failed"}
      </h2>
      <div className="p-4">
        <h3 className="mb-1.5 font-semibold">Reason</h3>
        {reason ? (
          <KeyInformationProse
            text={reason}
            className="leading-relaxed text-foreground/90"
            renderText={(text) => <KeyInformationText text={text} />}
            preserveListContinuations
          />
        ) : (
          <p className="text-muted-foreground">No reason was recorded.</p>
        )}
      </div>
      <div className="border-t border-divider p-4">
        <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
          <h3 className="font-semibold">Acceptance criteria</h3>
          {criteria.length > 0 && (
            <span className="text-xs text-muted-foreground tabular-nums">
              {hasChecks ? `${satisfied} of ${criteria.length} passed` : "No results recorded"}
            </span>
          )}
        </div>
        {criteria.length === 0 ? (
          <p className="mt-1.5 text-muted-foreground">
            {snapshot
              ? "No acceptance criteria were specified."
              : "This build did not store the ticket it started with."}
          </p>
        ) : (
          <ul className="divide-y divide-divider">
            {criteria.map(({ id, text }) => {
              const check = checks.get(id);
              const {
                icon: StatusIcon,
                label,
                className: tone,
              } = CRITERION_STATES[check?.status ?? "not-checked"];
              return (
                <li key={id} className="flex items-start gap-2.5 py-3 last:pb-0">
                  <StatusIcon className={cn("mt-0.5 size-4 shrink-0", tone)} aria-hidden="true" />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-col gap-1 @sm:flex-row @sm:items-baseline @sm:justify-between @sm:gap-3">
                      <span className="min-w-0 whitespace-pre-wrap">
                        <KeyInformationText text={text} />
                      </span>
                      <span className={cn("shrink-0 text-xs font-medium", tone)}>{label}</span>
                    </div>
                    {check?.evidence.trim() && (
                      <p className="mt-1 whitespace-pre-wrap text-xs leading-relaxed text-muted-foreground">
                        <KeyInformationText text={check.evidence} />
                      </p>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </article>
  );
}
