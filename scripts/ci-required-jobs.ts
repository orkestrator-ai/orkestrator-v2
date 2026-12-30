/**
 * The summary gate of a workflow run: every job it needs must have passed, or
 * been skipped by its path flag. Anything else fails it: a failed, cancelled or
 * abandoned job, and a skip its flag did not ask for.
 *
 * No job here may need a hosted Mac. GitHub fails the whole run when it has no
 * Mac to give, whatever this gate says; such checks run through
 * scripts/macos-checks.ts.
 *
 * The gate job runs under `if: !cancelled()`, so it never judges a run that
 * was itself cancelled.
 *
 * Usage (in the gate job, after checking out the repository):
 *   bun scripts/ci-required-jobs.ts [--path-flag <job-id>=<flag>]...
 *
 * `--path-flag` lets a job that its path flag (the `changes` job's output,
 * scripts/ci-changes.ts) set to `false` be skipped.
 *
 * Environment: NEEDS (`${{ toJSON(needs) }}`).
 */

export type NeedsContext = Record<string, { result?: string; outputs?: Record<string, string> }>;

/** Job id to the `changes` output whose `false` lets it be skipped. */
export function parseGateArgs(args: readonly string[]): Record<string, string> {
  const pathFlags: Record<string, string> = {};
  for (let index = 0; index < args.length; index += 2) {
    if (args[index] !== "--path-flag") throw new Error(`unknown argument: ${args[index]}`);
    const [, id, flag] = args[index + 1]?.match(/^([^=]+)=(.+)$/) ?? [];
    if (!id || !flag) throw new Error("--path-flag needs <job-id>=<flag>");
    pathFlags[id] = flag;
  }
  return pathFlags;
}

/** One line per job that neither passed nor was skipped by its path flag. */
export function gateFailures(needs: NeedsContext, pathFlags: Record<string, string>): string[] {
  const jobs = Object.entries(needs);
  if (jobs.length === 0) return ["no jobs to check"];
  const flags = needs.changes?.outputs ?? {};
  return jobs.flatMap(([id, { result }]) => {
    const flag = pathFlags[id];
    const skippedByFlag = result === "skipped" && flag !== undefined && flags[flag] === "false";
    return result === "success" || skippedByFlag ? [] : [`${id}: ${result}`];
  });
}

if (import.meta.main) {
  const failures = gateFailures(
    JSON.parse(process.env.NEEDS ?? "{}") as NeedsContext,
    parseGateArgs(process.argv.slice(2)),
  );
  if (failures.length > 0) {
    console.error(failures.join("\n"));
    process.exitCode = 1;
  } else {
    console.log("Every job passed or was skipped by its path flag.");
  }
}
