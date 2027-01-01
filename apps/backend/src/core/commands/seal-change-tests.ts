/**
 * `seal_change_test_run`: seals the evidence of one run of a change's test list,
 * and says why each failed format, lint, type and guard check in it failed.
 *
 * That answer may take a repeat of the check, so this is internal: what runs again
 * comes from the record of a run the backend itself started. The workspace's
 * `generate_review_package` takes its metadata from the caller and repeats none of it.
 */
import type {
  ReviewPackageReference,
  ReviewValidationResult,
  ReviewValidationRun,
} from "@orkestrator/protocol/review-workflow";
import { isReviewValidationRun } from "@orkestrator/protocol/review-workflow";
import { validationPreparation } from "../review/validation-service.js";
import type { FailedCheck } from "../validation-check-cause.js";
import type { CommandContext } from "./context.js";
import { generateReviewPackage } from "./review.js";

/** What ran for a planned command. Null when only the note says that something else did. */
function executedCommand({ command, executedCommand, limitation }: ReviewValidationResult) {
  if (executedCommand !== undefined) return executedCommand;
  return /^Ran .* in its place: /s.test(limitation ?? "") ? null : command;
}

/** The run's failed checks, under the names `validation` gives its commands. */
export function failedChecksOf(
  run: ReviewValidationRun,
  checkIds: readonly string[],
  validation: readonly { command: string; status: string }[],
): FailedCheck[] {
  return run.results.flatMap((result, index) => {
    const entry = validation[index];
    const planned = run.plan.commands[index];
    if (!entry || !planned || entry.status !== "failed" || !checkIds.includes(result.id)) return [];
    return [
      {
        key: entry.command,
        command: executedCommand(result),
        cwd: planned.cwd,
        stdoutPath: result.stdoutPath,
        stderrPath: result.stderrPath,
        ...(result.stdoutSha256 === undefined ? {} : { stdoutSha256: result.stdoutSha256 }),
        ...(result.stderrSha256 === undefined ? {} : { stderrSha256: result.stderrSha256 }),
        durationMs: result.durationMs,
        resources: result.resources ?? planned.resources,
      },
    ];
  });
}

export async function sealChangeTestRun(
  args: {
    environmentId: string;
    /** As it arrives: the contract leaves it unchecked, and it may be missing. */
    run?: unknown;
    /** The commands of the run that are checks and not tests. */
    checkIds: readonly string[];
    round: number;
    targetBranch: string;
    additionalLimitations: readonly string[];
  },
  context: CommandContext,
): Promise<ReviewPackageReference> {
  const { run } = args;
  if (!isReviewValidationRun(run)) throw new Error("Invalid review validation run");
  // Whatever ended the run, its finished commands count.
  const { validation, uncommittedFiles, limitations } = validationPreparation(
    run.status === "completed" ? run : { ...run, status: "cancelled" },
    { allowCancelled: true },
  );
  return generateReviewPackage(
    args.environmentId,
    run.id,
    args.round,
    args.targetBranch,
    validation,
    uncommittedFiles,
    limitations,
    context,
    {
      additionalLimitations: [...args.additionalLimitations],
      expectedHead: run.plan.headRef,
      validationPlan: run.plan,
      targetCi: false,
      failedChecks: failedChecksOf(run, args.checkIds, validation),
    },
  );
}
