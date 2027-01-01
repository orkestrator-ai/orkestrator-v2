/**
 * Runs the failure classifier against a sealed validation run, inside the
 * environment that ran it, and adds the evidence only the backend holds:
 * failures other pipelines recorded on the same merge-base, and a bounded
 * rerun of the failing Bun test files on a throwaway checkout of the merge
 * base (`validation-merge-base-rerun.ts`).
 *
 * The triage is evidence for review, never a gate on producing the package:
 * any failure here becomes a package limitation and the package is sealed
 * without it, exactly as before triage existed. The reviewed worktree is
 * never touched. See `@orkestrator/protocol/validation-failure-triage`.
 */
import { createHash, randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import {
  createHostTestScheduler,
  hostTestQueueRetryReason,
} from "@orkestrator/protocol/node/host-test-scheduler";
import { parseGitHubRepositoryRemote } from "@orkestrator/protocol/github-repository";
import { isReviewPackageReference } from "@orkestrator/protocol/review-workflow";
import {
  failuresSharedOnBase,
  MAX_TRIAGE_LIMITATIONS,
  isValidationFailureSummary,
  isValidationFailureTriage,
  validationFailureId,
  type TriagedValidationFailure,
  type ValidationFailureSummary,
  type ValidationFailureTriage,
} from "@orkestrator/protocol/validation-failure-triage";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import type { CommandContext, EnvironmentCommandRunner } from "./commands/index.js";
import { quoteShell, resolveBunBinary } from "./commands/agent-support.js";
import { withContainerRuntimeCredential } from "./containers/index.js";
import { environmentIsolationVariables, withEnvironmentIsolation } from "./environments/index.js";
import { gitHubCli, gitHubCliEnv } from "./git/index.js";
import type { Environment } from "./models.js";
import { runCommand } from "./shell.js";
import { explainFailedChecks, type FailedCheck } from "./validation-check-cause.js";
import { readCheckLogs } from "./validation-check-logs.js";
import { CHECK_OUTPUT_BYTES } from "./validation-check-output.js";
import { mergeBaseRerunExec, type MergeBaseRerunExec } from "./validation-merge-base-process.js";
import { rerunFailuresOnMergeBase, needsMergeBaseRerun } from "./validation-merge-base-rerun.js";
import {
  VALIDATION_FAILURE_CLASSIFIER_SCRIPT,
  type ValidationFailureClassifierCommand,
  type ValidationFailureClassifierInput,
} from "./validation-failure-classifier.js";

const log = createLogger("review");

/**
 * The base64 input travels as one argument of `bash -lc` inside a container,
 * where Linux caps a single argument at 128 KiB alongside the script itself.
 */
export const MAX_TRIAGE_PAYLOAD_BASE64_BYTES = 48_000;
const CLASSIFIER_BUDGET_MS = 45_000;
const CLASSIFIER_TIMEOUT_MS = 90_000;

export interface ValidationFailureTriageOutcome {
  triage?: ValidationFailureTriage;
  /** Why no triage was produced, for the package's limitations. */
  limitation?: string;
}

export interface TriageValidationFailuresOptions {
  environment: Environment;
  runner: EnvironmentCommandRunner;
  context: CommandContext;
  /** Immutable comparison used to generate the review diff. */
  baseRef: string;
  headRef: string;
  changedFiles: string[];
  resources?: string[];
  /** False leaves the target branch's GitHub checks unread. */
  targetCi?: boolean;
  commands: ValidationFailureClassifierCommand[];
  /**
   * The failed format, lint, type and guard checks among `commands`, by the same
   * name (`validation-check-cause.ts`), and the files that are new in the change.
   */
  checks?: { failed: FailedCheck[]; addedFiles: string[] };
  /** Replaces the environment exec, for tests. */
  execute?: (script: string, payload: string, env: NodeJS.ProcessEnv) => Promise<string>;
  /**
   * Replaces the merge-base rerun's exec, for tests. `false` skips the rerun
   * (its unit tests drive it directly).
   */
  mergeBaseExec?: MergeBaseRerunExec | false;
  /** Replaces how a check's recorded output is read, for tests. */
  readCheckOutput?: (check: FailedCheck) => Promise<readonly string[]>;
  /** Replaces this machine's test queue and the clock its waits are measured on, for tests. */
  admission?: {
    scheduler: () => ReturnType<typeof createHostTestScheduler>;
    clock: AdmissionClock;
  };
}

const BASELINE_QUEUE_TIMEOUT_MS = 30_000;
/**
 * How long the repeat of a failed check waits for the machine. Without its answer
 * the check may have to pass before anything goes on, which costs far more.
 */
export const CHECK_QUEUE_TIMEOUT_MS = 300_000;

type BaselineScheduler = Pick<
  ReturnType<typeof createHostTestScheduler>,
  "capacity" | "enqueue" | "poll" | "release"
>;

interface AdmissionClock {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

export async function withMergeBaseAdmission<T>(
  scheduler: BaselineScheduler,
  owner: string,
  run: () => Promise<T>,
  queueTimeoutMs = BASELINE_QUEUE_TIMEOUT_MS,
  resources: string[] = [],
  clock: AdmissionClock = { now: () => performance.now(), sleep: (ms) => Bun.sleep(ms) },
): Promise<T | undefined> {
  const capacity = scheduler.capacity();
  const deadline = clock.now() + queueTimeoutMs;
  let ticket: string | undefined;
  /** The answer of the queue, or none yet while it is full or busy. */
  const ask = <A>(question: () => A): A | undefined => {
    try {
      return question();
    } catch (error) {
      if (hostTestQueueRetryReason(error) === undefined) throw error;
      return undefined;
    }
  };
  const enqueue = () =>
    ask(() =>
      scheduler.enqueue({
        owner,
        workers: 1,
        memoryMiB: Math.min(2_048, capacity.memoryMiB),
        resources,
      }),
    );
  try {
    ticket = enqueue();
    while (clock.now() < deadline) {
      const place = (ticket ??= enqueue());
      if (place && ask(() => scheduler.poll(place))?.state === "running") return await run();
      await clock.sleep(Math.min(100, Math.max(0, deadline - clock.now())));
    }
  } finally {
    if (ticket) scheduler.release(ticket);
  }
}

/** A new, unique directory outside the reviewed worktree. */
function mergeBaseCheckoutDir(environment: Pick<Environment, "environmentType">): string {
  const name = `orkestrator-merge-base-${randomUUID()}`;
  return environment.environmentType === "local"
    ? path.join(os.tmpdir(), name)
    : path.posix.join("/tmp", name);
}

/**
 * Builds the classifier input, cutting the changed-file list when it would
 * not fit the transport. The classifier then stops calling anything
 * unrelated on import evidence alone (`changedFilesTruncated`).
 */
export function classifierPayload(input: ValidationFailureClassifierInput): string {
  const encode = (value: ValidationFailureClassifierInput) =>
    Buffer.from(JSON.stringify(value)).toString("base64");
  let payload = encode(input);
  if (payload.length <= MAX_TRIAGE_PAYLOAD_BASE64_BYTES) return payload;
  const kept: string[] = [];
  const base = encode({ ...input, changedFiles: [], changedFilesTruncated: true }).length;
  let size = base;
  for (const file of input.changedFiles) {
    // JSON string plus comma, base64-expanded.
    const cost = Math.ceil(((JSON.stringify(file).length + 1) * 4) / 3);
    if (size + cost > MAX_TRIAGE_PAYLOAD_BASE64_BYTES) break;
    kept.push(file);
    size += cost;
  }
  payload = encode({ ...input, changedFiles: kept, changedFilesTruncated: true });
  if (payload.length > MAX_TRIAGE_PAYLOAD_BASE64_BYTES) {
    throw new Error("Failure triage input does not fit the environment transport");
  }
  return payload;
}

/** Summaries other pipelines in the project recorded, from their current and archived runs. */
export async function sharedFailureSummaries(
  context: Pick<CommandContext, "storage">,
  environment: Pick<Environment, "id" | "projectId">,
): Promise<ValidationFailureSummary[]> {
  const summaries: ValidationFailureSummary[] = [];
  for (const record of await context.storage.listAllBuildPipelines()) {
    if (record.environmentId === environment.id || record.projectId !== environment.projectId) {
      continue;
    }
    const snapshot = record.snapshot as
      { reviewPackage?: unknown; validationHistory?: Array<{ failures?: unknown }> } | undefined;
    if (!snapshot || typeof snapshot !== "object") continue;
    if (
      isReviewPackageReference(snapshot.reviewPackage) &&
      isValidationFailureSummary(snapshot.reviewPackage.failureSummary)
    ) {
      summaries.push(snapshot.reviewPackage.failureSummary);
    }
    for (const entry of Array.isArray(snapshot.validationHistory)
      ? snapshot.validationHistory
      : []) {
      if (isValidationFailureSummary(entry?.failures)) summaries.push(entry.failures);
    }
  }
  return summaries;
}

/** Marks failures another pipeline on the same merge-base also recorded as unrelated. */
export function applySharedBaseEvidence(
  triage: ValidationFailureTriage,
  summaries: Iterable<ValidationFailureSummary>,
): ValidationFailureTriage {
  if (!triage.mergeBase) return triage;
  const shared = failuresSharedOnBase(triage.mergeBase, summaries);
  if (shared.size === 0) return triage;
  return {
    ...triage,
    commands: triage.commands.map((command) => ({
      ...command,
      failures: command.failures.map((failure) =>
        failure.verdict !== "undetermined" || !shared.has(validationFailureId(failure.key))
          ? failure
          : {
              ...failure,
              verdict: "unrelated" as const,
              reasons: [...failure.reasons, "failed-on-same-base" as const],
            },
      ),
    })),
  };
}

async function gitHubRepository(
  context: Pick<CommandContext, "storage">,
  environment: Pick<Environment, "projectId">,
): Promise<string | null> {
  const project = await context.storage.getProject(environment.projectId);
  if (!project) return null;
  const parsed = parseGitHubRepositoryRemote(project.gitUrl);
  return parsed.ok ? `${parsed.repository.owner}/${parsed.repository.name}` : null;
}

export async function triageValidationFailures(
  options: TriageValidationFailuresOptions,
): Promise<ValidationFailureTriageOutcome> {
  const { environment, runner, commands } = options;
  if (commands.length === 0) return {};
  const root = environment.environmentType === "local" ? environment.worktreePath : "/workspace";
  if (!root) return { limitation: "Failure triage was skipped: the workspace is unavailable" };
  let mergeBase: string | null = null;
  try {
    const output = (
      await runner("git", ["merge-base", options.headRef, options.baseRef], 30_000)
    ).trim();
    mergeBase = /^[a-f0-9]{40}$/.test(output) ? output : null;
  } catch {
    mergeBase = null;
  }
  let outcome: ValidationFailureTriageOutcome;
  try {
    outcome = await classifyFailures(options, root, mergeBase);
  } catch (error) {
    log.warn("failure-triage.failed", {
      environmentId: environment.id,
      error: formatLogError(error),
    });
    outcome = { limitation: "Failure triage was skipped: the classifier could not run" };
  }
  if (outcome.triage) return { triage: await explainChecks(options, outcome.triage, root) };
  // A check names no test, so why it failed does not depend on the classifier.
  const explained = await explainChecks(options, bareTriage(options, mergeBase), root);
  const known = explained.commands.filter(({ check }) => check !== undefined);
  return known.length === 0 ? outcome : { ...outcome, triage: { ...explained, commands: known } };
}

/** What a triage says of the failed checks when nothing could look at the tests. */
function bareTriage(
  { checks }: TriageValidationFailuresOptions,
  mergeBase: string | null,
): ValidationFailureTriage {
  return {
    version: 1,
    mergeBase,
    commands: (checks?.failed ?? []).map(({ key }) => ({
      command: key,
      failures: [],
      omittedFailures: 0,
      unattributed: true,
      unattributedReason: "The classifier of failed tests could not look at this command",
    })),
    limitations: [],
  };
}

/** Which failed tests the change caused. Rejects when the classifier cannot run. */
async function classifyFailures(
  options: TriageValidationFailuresOptions,
  root: string,
  mergeBase: string | null,
): Promise<ValidationFailureTriageOutcome> {
  const { environment, context, commands } = options;
  const repository =
    options.targetCi === false
      ? null
      : await gitHubRepository(context, environment).catch(() => null);
  const local = environment.environmentType === "local";
  const payload = classifierPayload({
    root,
    commands,
    changedFiles: options.changedFiles,
    mergeBase,
    ci: repository ? { repository, gh: local ? gitHubCli(context.runtime.gitHubCli) : "gh" } : null,
    budgetMs: CLASSIFIER_BUDGET_MS,
    includeBaselineFingerprints: true,
  });
  const env = local ? await gitHubCliEnv(context.storage).catch(() => process.env) : process.env;
  const execute =
    options.execute ??
    ((script, data, environmentVariables) =>
      executeInEnvironment(environment, context, script, data, environmentVariables));
  const stdout = await execute(VALIDATION_FAILURE_CLASSIFIER_SCRIPT, payload, env);
  const parsed: unknown = JSON.parse(stdout);
  const result = parsed as { triage?: unknown; fingerprints?: unknown };
  const report = result?.triage ?? parsed;
  if (!isValidationFailureTriage(report) || report.mergeBase !== mergeBase) {
    return {
      limitation: "Failure triage was skipped: the classifier returned an invalid result",
    };
  }
  const rows = result?.fingerprints;
  const fingerprints = new Map<TriagedValidationFailure, string>();
  if (Array.isArray(rows)) {
    report.commands.forEach((command, commandIndex) => {
      const row: unknown = rows[commandIndex];
      if (!Array.isArray(row)) return;
      command.failures.forEach((failure, index) => {
        const digest: unknown = row[index];
        if (typeof digest === "string" && /^[a-f0-9]{64}$/.test(digest)) {
          fingerprints.set(failure, digest);
        }
      });
    });
  }
  const shared = applySharedBaseEvidence(
    report,
    await sharedFailureSummaries(context, environment).catch(() => []),
  );
  return { triage: await runMergeBaseTriage(options, shared, fingerprints) };
}

async function runMergeBaseTriage(
  options: TriageValidationFailuresOptions,
  triage: ValidationFailureTriage,
  fingerprints: ReadonlyMap<TriagedValidationFailure, string>,
): Promise<ValidationFailureTriage> {
  const { changedFiles } = options;
  if (options.mergeBaseExec === false || !needsMergeBaseRerun(triage, changedFiles)) return triage;
  const ran = await besideWorktree(
    options,
    { resources: options.resources ?? [], queueTimeoutMs: BASELINE_QUEUE_TIMEOUT_MS },
    (exec, checkoutDir) =>
      rerunFailuresOnMergeBase({ triage, changedFiles, fingerprints, exec, checkoutDir }),
  );
  return "value" in ran
    ? ran.value
    : {
        ...triage,
        limitations: [
          ...triage.limitations.slice(0, MAX_TRIAGE_LIMITATIONS - 1),
          `The merge-base rerun ${ran.unavailable}`,
        ],
      };
}

/** Adds why each failed check failed. What goes wrong here leaves the triage as it is. */
async function explainChecks(
  options: TriageValidationFailuresOptions,
  triage: ValidationFailureTriage,
  root: string,
): Promise<ValidationFailureTriage> {
  const { checks, runner, changedFiles, environment, context } = options;
  if (!checks || checks.failed.length === 0) return triage;
  try {
    const causes = await explainFailedChecks({
      checks: checks.failed,
      changedFiles,
      addedFiles: checks.addedFiles,
      mergeBase: triage.mergeBase,
      root,
      runner,
      readOutput:
        options.readCheckOutput ??
        (({ stdoutPath, stderrPath, stdoutSha256, stderrSha256 }) =>
          readCheckLogs(
            root,
            [
              ...(stdoutPath ? [{ path: stdoutPath, sha256: stdoutSha256 }] : []),
              ...(stderrPath ? [{ path: stderrPath, sha256: stderrSha256 }] : []),
            ],
            CHECK_OUTPUT_BYTES,
            (script, payload, limits) =>
              executeInEnvironment(environment, context, script, payload, process.env, limits),
          )),
      onBase: async (use, resources) => {
        if (options.mergeBaseExec === false) return "It was not repeated on the target branch.";
        const ran = await besideWorktree(
          options,
          { resources, queueTimeoutMs: CHECK_QUEUE_TIMEOUT_MS },
          use,
        );
        return "value" in ran
          ? undefined
          : `It could not be repeated on the target branch: that ${ran.unavailable}.`;
      },
    });
    return {
      ...triage,
      commands: triage.commands.map((command) => {
        const check = causes.get(command.command);
        return check ? { ...command, check } : command;
      }),
    };
  } catch (error) {
    log.warn("failure-triage.failed", {
      environmentId: environment.id,
      error: formatLogError(error),
    });
    return triage;
  }
}

/**
 * Runs `use` with a way to start programs in a new folder beside the reviewed
 * worktree, once the machine has room for one more, and with ports of its own.
 * Answers why not when that could not be had.
 */
async function besideWorktree<T>(
  { environment, runner, context, mergeBaseExec, admission }: TriageValidationFailuresOptions,
  { resources: needed, queueTimeoutMs }: { resources: readonly string[]; queueTimeoutMs: number },
  use: (exec: MergeBaseRerunExec, checkoutDir: string) => Promise<T>,
): Promise<{ value: T } | { unavailable: string }> {
  const checkoutDir = mergeBaseCheckoutDir(environment);
  const run = async (exec: MergeBaseRerunExec) => ({ value: await use(exec, checkoutDir) });
  if (mergeBaseExec) return run(mergeBaseExec);
  try {
    const scheduler = admission?.scheduler() ?? createHostTestScheduler();
    try {
      const owner =
        environment.environmentType === "local"
          ? scheduler.owner(environment.worktreePath!)
          : createHash("sha256").update(environment.id).digest("hex");
      const resources = scheduler.resources(owner, ["workspace:*", ...needed]);
      return (
        (await withMergeBaseAdmission(
          scheduler,
          owner,
          async () => {
            if (environment.environmentType !== "local") return run(mergeBaseRerunExec(runner));
            const id = randomUUID();
            const reservation =
              await context.storage.environmentIsolation.reserveTemporaryPortBase(id);
            if (!reservation) return { unavailable: "could not reserve isolated local ports" };
            try {
              return await run(
                mergeBaseRerunExec(runner, {
                  bun: resolveBunBinary(context),
                  env: withEnvironmentIsolation(
                    process.env,
                    environmentIsolationVariables(id, reservation.base),
                  ),
                }),
              );
            } finally {
              reservation.release();
            }
          },
          queueTimeoutMs,
          resources,
          admission?.clock,
        )) ?? { unavailable: "timed out waiting for host validation capacity" }
      );
    } finally {
      scheduler.close();
    }
  } catch {
    return { unavailable: "could not acquire validation capacity or local isolation" };
  }
}

/**
 * Runs `bun -e <script> <payload>` where the environment's checkout is: on
 * this host for a local worktree, or inside its container.
 */
export async function executeInEnvironment(
  environment: Environment,
  context: CommandContext,
  script: string,
  payload: string,
  env: NodeJS.ProcessEnv,
  limits: { maxOutputBytes?: number; timeoutMs?: number } = {},
): Promise<string> {
  const args = ["-e", script, payload];
  if (environment.environmentType === "local") {
    const { stdout } = await runCommand(resolveBunBinary(context), args, {
      cwd: "/",
      env,
      timeoutMs: CLASSIFIER_TIMEOUT_MS,
      redactValues: [payload, script],
      ...limits,
    });
    return stdout;
  }
  if (!environment.containerId) throw new Error("Review validation container is unavailable");
  const { stdout } = await runCommand(
    "docker",
    [
      "exec",
      "--workdir",
      "/",
      environment.containerId,
      "bash",
      "-lc",
      withContainerRuntimeCredential(["bun", ...args].map(quoteShell).join(" ")),
    ],
    { timeoutMs: CLASSIFIER_TIMEOUT_MS, redactValues: [payload, script], ...limits },
  );
  return stdout;
}
