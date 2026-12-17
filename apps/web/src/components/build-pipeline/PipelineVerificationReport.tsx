import type { Ref } from "react";
import { CheckCircle2, XCircle } from "lucide-react";
import {
  isSupersededPipelineSession,
  MAX_PIPELINE_SESSION_VERIFICATION_FEEDBACK_LENGTH,
  taskSnapshotCriteria,
  type BuildPipeline,
  type PipelineCriterionResult,
  type PipelineSession,
  type TaskSnapshot,
  type TaskSnapshotCriterion,
} from "@orkestrator/protocol/build-pipeline";
import { unmetCriteriaFeedback } from "@orkestrator/protocol/build-pipeline-criteria";
import { CRITERION_STATES } from "@/components/tickets/criterion-status";
import { cn } from "@/lib/utils";
import { keyInformationBlocks } from "./key-information-blocks";
import { KeyInformationProse } from "./KeyInformationProse";
import { KeyInformationText, keyInformationPlainText } from "./KeyInformationText";

/** Find searches only these elements of the report; their text is {@link verificationReportSearchText}. */
const SEARCH_ROOT = { "data-agent-chat-search-content": "" } as const;

export interface VerificationReport {
  result: "pass" | "fail";
  feedback?: string;
  checks: PipelineCriterionResult[];
}

/**
 * Whether an old session, saved before `structuredResultStatus` existed, shows
 * that its verification finished: an idle stage the pipeline has advanced past,
 * or the last stage of a pipeline that has ended. An errored, paused or
 * interrupted retry has neither, and keeps the previous round's verdict
 * on the pipeline, so it must not be read as this session's.
 */
function legacyVerificationFinished(pipeline: BuildPipeline, session: PipelineSession): boolean {
  if (session.structuredResultStatus !== undefined || session.status !== "idle") return false;
  const index = pipeline.sessions.indexOf(session);
  if (index < 0) return false;
  return (
    index < pipeline.currentSessionIndex ||
    (index === pipeline.currentSessionIndex &&
      (pipeline.phase === "complete" || pipeline.phase === "failed"))
  );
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
  // The pipeline's verdict belongs to the newest Verify only once that
  // session's own result was accepted, or for an old record, once it finished.
  const ownsPipelineVerdict =
    newest?.sessionKey === session.sessionKey &&
    (session.structuredResultStatus === "accepted" ||
      legacyVerificationFinished(pipeline, session));
  const result =
    session.verificationResult ?? (ownsPipelineVerdict ? pipeline.verificationResult : undefined);
  if (!result) return undefined;

  // The session copy can be truncated. Only the owner can use the full feedback.
  const feedback =
    ownsPipelineVerdict && pipeline.verificationResult === result
      ? (pipeline.verificationFeedback ?? session.verificationFeedback)
      : session.verificationFeedback;
  return { result, feedback, checks: session.acceptanceCriteriaResults ?? [] };
}

/**
 * The feedback without the failed-criteria list Rework gets appended, which
 * the report shows as its checklist. A session's copy is cut to its length
 * limit with an ellipsis, and the cut can fall inside that list; then the
 * kept tail must be exactly the start of the generated list. Free text that
 * only resembles it stays.
 */
export function verificationReason(feedback: string, suffix: string): string {
  if (!suffix) return feedback;
  if (feedback.endsWith(suffix)) return feedback.slice(0, -suffix.length);
  if (
    feedback.length !== MAX_PIPELINE_SESSION_VERIFICATION_FEEDBACK_LENGTH ||
    !feedback.endsWith("…")
  ) {
    return feedback;
  }
  const kept = feedback.slice(0, -1);
  // The earliest start whose tail the list begins with: the longest cut list.
  let start = kept.indexOf("\n", Math.max(0, kept.length - suffix.length));
  while (start >= 0) {
    if (suffix.startsWith(kept.slice(start))) return kept.slice(0, start);
    start = kept.indexOf("\n", start + 1);
  }
  return feedback;
}

interface ReportContent {
  passed: boolean;
  heading: string;
  reason: string;
  criteria: TaskSnapshotCriterion[];
  checks: Map<string, PipelineCriterionResult>;
}

function reportContent(
  report: VerificationReport,
  snapshot: TaskSnapshot | undefined,
): ReportContent {
  const passed = report.result === "pass";
  const criteria = snapshot ? taskSnapshotCriteria(snapshot) : [];
  const checks = new Map(report.checks.map((check) => [check.id, check]));
  // Strip the list only when the checklist below shows every failure in it.
  const ids = new Set(criteria.map(({ id }) => id));
  const listed = report.checks.every((check) => check.status !== "failed" || ids.has(check.id));
  const suffix = listed ? unmetCriteriaFeedback(criteria, report.checks) : "";
  return {
    passed,
    heading: passed ? "Verification passed" : "Verification failed",
    reason: verificationReason(report.feedback ?? "", suffix).trim(),
    criteria,
    checks,
  };
}

/**
 * What the transcript's Find indexes for the report: the text of each
 * element marked {@link SEARCH_ROOT}, in document order. Separated by a line
 * break, which a query cannot contain, so no match spans two elements.
 */
export function verificationReportSearchText(
  report: VerificationReport,
  snapshot: TaskSnapshot | undefined,
): string {
  const { heading, reason, criteria, checks } = reportContent(report, snapshot);
  const texts = [heading];
  if (reason) {
    texts.push(
      keyInformationBlocks(reason, { preserveListContinuations: true })
        .flatMap((block) => (block.kind === "paragraph" ? [block.text] : block.items))
        .map(keyInformationPlainText)
        .join(""),
    );
  }
  for (const { id, text } of criteria) {
    texts.push(keyInformationPlainText(text));
    const evidence = checks.get(id)?.evidence;
    if (evidence?.trim()) texts.push(keyInformationPlainText(evidence));
  }
  return texts.join("\n");
}

export function PipelineVerificationReport({
  report,
  snapshot,
  className,
  ref,
}: {
  report: VerificationReport;
  snapshot: TaskSnapshot | undefined;
  className?: string;
  /** The report's root, where the transcript's Find highlights its matches. */
  ref?: Ref<HTMLElement>;
}) {
  const { passed, heading, reason, criteria, checks } = reportContent(report, snapshot);
  const Icon = passed ? CheckCircle2 : XCircle;
  const satisfied = criteria.filter(({ id }) => checks.get(id)?.status === "passed").length;
  const hasChecks = criteria.some(({ id }) => checks.has(id));

  return (
    <article
      ref={ref}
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
        <span {...SEARCH_ROOT}>{heading}</span>
      </h2>
      <div className="p-4">
        <h3 className="mb-1.5 font-semibold">Reason</h3>
        {reason ? (
          <KeyInformationProse
            {...SEARCH_ROOT}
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
                      <span {...SEARCH_ROOT} className="min-w-0 whitespace-pre-wrap">
                        <KeyInformationText text={text} />
                      </span>
                      <span className={cn("shrink-0 text-xs font-medium", tone)}>{label}</span>
                    </div>
                    {check?.evidence.trim() && (
                      <p
                        {...SEARCH_ROOT}
                        className="mt-1 whitespace-pre-wrap text-xs leading-relaxed text-muted-foreground"
                      >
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
