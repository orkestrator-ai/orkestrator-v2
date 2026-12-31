import { stat } from "node:fs/promises";
import { defaultPrTargetBranch } from "@orkestrator/protocol/git-workflow-prompts";
import { withContainerRuntimeCredential } from "../containers/index.js";
import {
  isReviewValidationRun,
  newReviewValidationRun,
  isReviewValidationOutputAnchor,
  REVIEW_VALIDATION_OUTPUT_ANCHOR_BYTES,
  REVIEW_VALIDATION_OUTPUT_MAX_BYTES,
  type ReviewValidationOutputKnown,
  type ReviewValidationOutput,
  type ReviewValidationOutputStream,
  type ReviewValidationRun,
} from "@orkestrator/protocol/review-workflow";
import { assertDetachedLongCheckPolicy } from "../native-agent/index.js";
import type { CommandContext } from "../commands/index.js";
import {
  createEnvironmentCommandRunner,
  ensureReviewPackageIsGitExcluded,
} from "../commands/review.js";
import { quoteShell, resolveBunBinary, validateGitRefName } from "../commands/agent-support.js";
import { runCommand } from "../shell.js";
import {
  VALIDATION_STOP_TIMEOUT_MS,
  validationControlRequest,
  type ReviewValidationControlAction,
} from "./validation-worker.js";
import { localEnvironmentIsolationEnv, withEnvironmentIsolation } from "../environments/index.js";
import { packageInstallInput } from "./package-install-input.js";
import type { ReviewPreparationResult } from "./prompts.js";
import { ValidationRunEndedError } from "./validation-status.js";

// The per-test list a validation row expands to; read beside the output.
export { readReviewValidationTests } from "./validation-tests-read.js";

/**
 * Reads a bounded tail from the environment-owned evidence files. The script
 * derives both filenames from the authoritative worker state; renderer-provided
 * paths never cross this boundary.
 */
const REVIEW_VALIDATION_OUTPUT_READER = String.raw`
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const input = JSON.parse(Buffer.from(process.argv[1], "base64").toString());
const root = fs.realpathSync(input.root);
const directory = path.join(root, ".orkestrator", "review-artifacts", input.runId);
let current = root;
for (const part of path.relative(root, directory).split(path.sep)) {
  current = path.join(current, part);
  const info = fs.lstatSync(current);
  if (!info.isDirectory() || info.isSymbolicLink() || fs.realpathSync(current) !== current) {
    throw new Error("Validation artifact directory is not confined");
  }
}
const statePath = path.join(directory, "state.json");
const stateInfo = fs.lstatSync(statePath);
if (!stateInfo.isFile() || stateInfo.isSymbolicLink() || stateInfo.size > 1024 * 1024) {
  throw new Error("Invalid validation state file");
}
const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
if (!state.run || state.run.id !== input.runId || !Array.isArray(state.run.results)) {
  throw new Error("Validation identity changed");
}
const index = state.run.results.findIndex(result => result && result.id === input.resultId);
if (index < 0) throw new Error("Validation command is unavailable");
const result = state.run.results[index];
const ordinal = String(index + 1).padStart(2, "0");
function readStream(name) {
  const relative = result[name + "Path"];
  if (relative === null || relative === undefined) return null;
  const expected = path.relative(root, path.join(directory, "validation-" + ordinal + "." + name + ".txt")).split(path.sep).join("/");
  if (relative !== expected) throw new Error("Validation artifact identity changed");
  const target = path.join(root, relative);
  if (fs.realpathSync(target) !== target) throw new Error("Validation artifact is not confined");
  const fd = fs.openSync(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const info = fs.fstatSync(fd);
    if (!info.isFile() || info.size > 32 * 1024 * 1024) throw new Error("Invalid validation artifact");
    const readRange = (start, length) => {
      const content = Buffer.alloc(length);
      let offset = 0;
      while (offset < length) {
        const read = fs.readSync(fd, content, offset, length - offset, start + offset);
        if (read === 0) break;
        offset += read;
      }
      return content.subarray(0, offset);
    };
    const anchorAt = (end) => {
      const start = Math.max(0, end - input.anchorBytes);
      return crypto.createHash("sha256").update(readRange(start, end - start)).digest("hex").slice(0, 32);
    };
    const anchor = anchorAt(info.size);
    const known = input.known && input.known[name];
    // Append only when the client provably holds this file's content up to
    // its known size: not truncated, not rotated, and the gap fits the bound.
    if (
      known &&
      Number.isSafeInteger(known.totalBytes) &&
      known.totalBytes >= 0 &&
      known.totalBytes <= info.size &&
      info.size - known.totalBytes <= input.maxBytes &&
      anchorAt(known.totalBytes) === known.anchor
    ) {
      const delta = readRange(known.totalBytes, info.size - known.totalBytes);
      return { contentBase64: delta.toString("base64"), totalBytes: info.size, startOffset: known.totalBytes, anchor, mode: "append" };
    }
    const length = Math.min(info.size, input.maxBytes);
    const startOffset = info.size - length;
    return { contentBase64: readRange(startOffset, length).toString("base64"), totalBytes: info.size, startOffset, anchor, mode: "tail" };
  } finally { fs.closeSync(fd); }
}
process.stdout.write(JSON.stringify({
  resultId: result.id,
  status: result.status,
  stdout: readStream("stdout"),
  stderr: readStream("stderr"),
}));
`;

function validationIdentity(value: string, label: string): string {
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(value)) throw new Error(`Invalid ${label}`);
  return value;
}

/**
 * Accepts only well-formed known positions; anything else is ignored, which
 * yields an authoritative tail rather than an error (older clients send none).
 */
function parseKnownOutput(value: unknown): ReviewValidationOutputKnown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const known: ReviewValidationOutputKnown = {};
  for (const name of ["stdout", "stderr"] as const) {
    const stream = (value as Record<string, unknown>)[name];
    if (!stream || typeof stream !== "object") continue;
    const { totalBytes, anchor } = stream as Record<string, unknown>;
    if (
      Number.isSafeInteger(totalBytes) &&
      (totalBytes as number) >= 0 &&
      isReviewValidationOutputAnchor(anchor)
    ) {
      known[name] = { totalBytes: totalBytes as number, anchor };
    }
  }
  return known;
}

/**
 * Authoritative, bounded output snapshot used by the validation log modal.
 *
 * With `knownValue` (per stream: the `totalBytes` and `anchor` of the tail the
 * client holds) a stream that only grew answers `mode: "append"` with just the
 * new bytes. Truncation, rotation (the anchor no longer matches), a gap larger
 * than the bound, or a malformed position answer an authoritative `tail`.
 */
export async function readReviewValidationOutput(
  environmentId: string,
  runIdValue: string,
  resultIdValue: string,
  context: CommandContext,
  knownValue?: unknown,
): Promise<ReviewValidationOutput> {
  const known = parseKnownOutput(knownValue);
  const runId = validationIdentity(runIdValue, "review validation run ID");
  const resultId = validationIdentity(resultIdValue, "review validation result ID");
  const environment = await context.storage.getEnvironment(environmentId);
  if (!environment) throw new Error("Review validation environment is unavailable");
  const root = environment.environmentType === "local" ? environment.worktreePath : "/workspace";
  if (!root) throw new Error("Review validation workspace is unavailable");
  if (environment.environmentType !== "local" && !environment.containerId) {
    throw new Error("Review validation container is unavailable");
  }
  const payload = Buffer.from(
    JSON.stringify({
      root,
      runId,
      resultId,
      maxBytes: REVIEW_VALIDATION_OUTPUT_MAX_BYTES,
      anchorBytes: REVIEW_VALIDATION_OUTPUT_ANCHOR_BYTES,
      known,
    }),
  ).toString("base64");
  const args = ["-e", REVIEW_VALIDATION_OUTPUT_READER, payload];
  const { stdout } =
    environment.environmentType === "local"
      ? await runCommand(resolveBunBinary(context), args, {
          cwd: "/",
          timeoutMs: 20_000,
          redactValues: [payload, REVIEW_VALIDATION_OUTPUT_READER],
        })
      : await runCommand(
          "docker",
          [
            "exec",
            "--workdir",
            "/",
            environment.containerId!,
            "bash",
            "-lc",
            withContainerRuntimeCredential(["bun", ...args].map(quoteShell).join(" ")),
          ],
          {
            timeoutMs: 20_000,
            redactValues: [payload, REVIEW_VALIDATION_OUTPUT_READER],
          },
        );
  const parsed: unknown = JSON.parse(stdout);
  const validStream = (
    stream: unknown,
    name: "stdout" | "stderr",
  ): stream is ReviewValidationOutputStream | null => {
    if (stream === null) return true;
    if (!stream || typeof stream !== "object" || Array.isArray(stream)) return false;
    const candidate = stream as Record<string, unknown>;
    if (candidate.anchor !== undefined && !isReviewValidationOutputAnchor(candidate.anchor)) {
      return false;
    }
    if (candidate.mode !== undefined && candidate.mode !== "tail" && candidate.mode !== "append") {
      return false;
    }
    // An append must continue exactly where this request said the client is.
    if (candidate.mode === "append" && candidate.startOffset !== known[name]?.totalBytes) {
      return false;
    }
    if (
      typeof candidate.contentBase64 !== "string" ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
        candidate.contentBase64,
      ) ||
      !Number.isSafeInteger(candidate.totalBytes) ||
      (candidate.totalBytes as number) < 0 ||
      !Number.isSafeInteger(candidate.startOffset) ||
      (candidate.startOffset as number) < 0 ||
      (candidate.startOffset as number) > (candidate.totalBytes as number)
    ) {
      return false;
    }
    const decodedBytes = Buffer.from(candidate.contentBase64, "base64").byteLength;
    return (
      decodedBytes <= REVIEW_VALIDATION_OUTPUT_MAX_BYTES &&
      (candidate.startOffset as number) + decodedBytes <= (candidate.totalBytes as number)
    );
  };
  if (
    !parsed ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    !("resultId" in parsed) ||
    !("status" in parsed) ||
    !("stdout" in parsed) ||
    !("stderr" in parsed) ||
    typeof parsed.resultId !== "string" ||
    typeof parsed.status !== "string" ||
    parsed.resultId !== resultId ||
    !["pending", "queued", "running", "passed", "failed", "skipped", "incomplete"].includes(
      parsed.status,
    ) ||
    !validStream(parsed.stdout, "stdout") ||
    !validStream(parsed.stderr, "stderr")
  ) {
    throw new Error("Review validation returned invalid output");
  }
  return parsed as ReviewValidationOutput;
}

/**
 * All requests are short control operations; command execution lives in the
 * environment. `stop-command` terminates one command (`resultId`) and lets the
 * remaining commands continue; `run-now` overrides budgets and resource conflicts for a
 * queued command; `cancel` stops the whole run.
 */
export type { ReviewValidationControlAction };

export async function controlReviewValidation(
  environmentId: string,
  value: unknown,
  action: ReviewValidationControlAction,
  context: CommandContext,
  options: { resultId?: string; targetBranch?: string; targetCommit?: string } = {},
): Promise<ReviewValidationRun> {
  const release =
    action === "start"
      ? context.runtime.environments.fence.beginMutation(environmentId)
      : undefined;
  try {
    if (action === "start" && (await context.storage.getEnvironment(environmentId))?.worktreeMove)
      throw new ValidationRunEndedError(
        "Move recovery is pending. Restart Orkestrator before starting validation.",
      );
    return await controlReviewValidationOnce(environmentId, value, action, context, options);
  } finally {
    release?.();
  }
}

export function dockerValidationControlArgs(
  containerId: string,
  args: string[],
  longCheck: boolean,
) {
  return [
    "exec",
    "-i",
    ...(longCheck ? ["--user", "node"] : []),
    "--workdir",
    "/",
    containerId,
    "bash",
    "-lc",
    withContainerRuntimeCredential(["bun", ...args].map(quoteShell).join(" ")),
  ];
}

async function controlReviewValidationOnce(
  environmentId: string,
  value: unknown,
  action: ReviewValidationControlAction,
  context: CommandContext,
  options: { resultId?: string; targetBranch?: string; targetCommit?: string },
): Promise<ReviewValidationRun> {
  if (!isReviewValidationRun(value))
    throw new ValidationRunEndedError("Invalid review validation run");
  const resultId =
    action === "stop-command" || action === "run-now"
      ? validationIdentity(options.resultId ?? "", "review validation result ID")
      : undefined;
  if (resultId !== undefined && !value.plan.commands.some((cmd) => cmd.id === resultId)) {
    throw new ValidationRunEndedError("Review validation command is unavailable");
  }
  const environment = await context.storage.getEnvironment(environmentId);
  if (!environment)
    throw new ValidationRunEndedError("Review validation environment is unavailable");
  const longCheck = value.id.startsWith("long-check-");
  if (action === "start" && longCheck) assertDetachedLongCheckPolicy(environment);
  if (action === "start" && (environment.status !== "running" || environment.deletionRequestedAt))
    throw new ValidationRunEndedError("Review validation requires a running environment");
  const local = environment.environmentType === "local";
  const root = local ? environment.worktreePath : "/workspace";
  const containerId = environment.containerId;
  if (!root || (!local && !containerId))
    throw new ValidationRunEndedError("Review validation workspace is unavailable");
  /** Ends the run when work in its workspace failed because that is gone. */
  const inWorkspace = <T>(work: Promise<T>): Promise<T> =>
    work.catch(async (error: unknown) => {
      const gone = await workspaceGone(local ? root : null, error);
      throw gone ? new ValidationRunEndedError(gone, { cause: error }) : error;
    });
  const runner = createEnvironmentCommandRunner(
    environment,
    context.runtime.environments.fence,
    context.storage,
    context.runtime.gitHubCli,
  );
  if (action === "start")
    await inWorkspace(
      ensureReviewPackageIsGitExcluded(
        environment,
        runner,
        `.orkestrator/review-artifacts/${value.id}/state.json`,
      ),
    );
  // The worker reads the change against this ref to decide which on-demand
  // suites apply. Without it every command runs as planned.
  if (
    action === "start" &&
    options.targetCommit !== undefined &&
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(options.targetCommit)
  ) {
    throw new ValidationRunEndedError("Validation comparison must be a full commit SHA");
  }
  const targetRef =
    action === "start"
      ? (options.targetCommit ??
        (options.targetBranch === undefined
          ? await validationTargetRef(environment, context)
          : `origin/${validateGitRefName(options.targetBranch, "target branch")}`))
      : undefined;
  // An agent is at work beside a long check, and an install would get in its way.
  const install =
    action === "start" && !longCheck ? await packageInstallInput(environment, context) : undefined;
  // Compact transport only: neither command output nor file contents return here.
  const { args, stdin, redactValues } = validationControlRequest({
    root,
    run: { ...newReviewValidationRun(value.id, value.plan), startedAt: value.startedAt },
    action,
    resultId,
    targetRef,
    longCheck: longCheck || undefined,
    ...(action === "start" ? { label: environment.name } : {}),
    ...(install ? { install } : {}),
  });
  // A start launches the worker, which hands its environment to every planned
  // command: the worktree's own Compose project and port block, as its
  // terminals and agents get (`environments/isolation.ts`).
  const isolation =
    action === "start" ? await localEnvironmentIsolationEnv(environment, context.storage) : {};
  const transport = {
    stdin,
    redactValues,
    // A stop may have to wait for a worker that does not answer, and end it.
    timeoutMs:
      action === "cancel" || action === "stop-command" ? VALIDATION_STOP_TIMEOUT_MS : 20_000,
  };
  const { stdout } = await inWorkspace(
    local
      ? runCommand(resolveBunBinary(context), args, {
          ...transport,
          cwd: "/",
          env: withEnvironmentIsolation(process.env, isolation),
        })
      : runCommand("docker", dockerValidationControlArgs(containerId!, args, longCheck), {
          ...transport,
          env: withEnvironmentIsolation(process.env),
        }),
  );
  const next: unknown = JSON.parse(stdout);
  if (
    !isReviewValidationRun(next) ||
    next.id !== value.id ||
    JSON.stringify(next.plan) !== JSON.stringify(value.plan)
  ) {
    throw new ValidationRunEndedError(
      "Review validation returned an invalid or mismatched snapshot",
    );
  }
  return {
    ...next,
    ...(value.discoveryDurationMs === undefined
      ? {}
      : { discoveryDurationMs: value.discoveryDurationMs }),
  };
}

/**
 * Whether a step in the workspace failed because there is nothing left to run it in.
 * Any other failure, a timeout above all, says nothing about the run.
 */
async function workspaceGone(worktree: string | null, error: unknown): Promise<string | undefined> {
  if (worktree === null) {
    // A step may say what it was for, with Docker's own words as the cause.
    const cause = error instanceof Error ? error.cause : undefined;
    const message = [error, cause]
      .map((entry) => (entry instanceof Error ? entry.message : String(entry ?? "")))
      .join("\n");
    if (/No such container/i.test(message))
      return "The environment's container no longer exists, so its tests cannot go on.";
    // Docker says "is restarting" and "is paused" for one that comes back.
    return /container \S+ is not running/i.test(message)
      ? "The environment's container is not running, so its tests cannot go on."
      : undefined;
  }
  return stat(worktree).then(
    () => undefined,
    (reason: NodeJS.ErrnoException) =>
      reason.code === "ENOENT"
        ? "The environment's worktree no longer exists, so its tests cannot go on."
        : undefined,
  );
}

/** `origin/<target branch>` for the environment's project, or undefined when unusable. */
async function validationTargetRef(
  environment: { projectId: string },
  context: CommandContext,
): Promise<string | undefined> {
  try {
    const repository = await context.storage.getRepositoryConfig(environment.projectId);
    return `origin/${validateGitRefName(defaultPrTargetBranch(repository), "target branch")}`;
  } catch {
    return undefined;
  }
}

export function validationPreparation(
  run: ReviewValidationRun,
  options: { allowCancelled?: boolean } = {},
): ReviewPreparationResult {
  const stoppedEarly = run.status === "cancelled" && options.allowCancelled === true;
  if (run.status !== "completed" && !stoppedEarly)
    throw new Error(run.error ?? "Review validation has not completed");
  return {
    validation: run.results.map((r) => {
      const cancellationSkip =
        stoppedEarly &&
        r.status === "skipped" &&
        r.limitation?.trim() === "Validation was cancelled";
      const status =
        stoppedEarly && (["pending", "queued", "running"].includes(r.status) || cancellationSkip)
          ? "incomplete"
          : r.status;
      if (
        status !== "passed" &&
        status !== "failed" &&
        status !== "skipped" &&
        status !== "incomplete"
      )
        throw new Error("Validation command is unsettled");
      return {
        command: `cd ${quoteShell(run.plan.commands.find((cmd) => cmd.id === r.id)!.cwd)} && ${r.command}`,
        status,
        exitCode: r.exitCode,
        stdoutPath: r.stdoutPath,
        stderrPath: r.stderrPath,
        durationMs: r.durationMs,
        limitation:
          status === "incomplete" && r.limitation === null
            ? "Validation was stopped before this command completed"
            : r.limitation,
        stdoutSha256: r.stdoutSha256,
        stderrSha256: r.stderrSha256,
        ...(r.testsRun === undefined ? {} : { testsRun: r.testsRun }),
      };
    }),
    uncommittedFiles: (run.environmentChanges ?? []).map((filePath) => ({
      path: filePath,
      reason: "Changed since the review snapshot",
    })),
    limitations: [
      ...run.plan.limitations,
      ...(run.limitations ?? []),
      ...(stoppedEarly
        ? ["Validation was stopped before every command completed; partial results were preserved."]
        : []),
      ...(stoppedEarly && run.error?.trim() && !run.plan.limitations.includes(run.error.trim())
        ? [run.error.trim()]
        : []),
      ...(run.environmentChangesOmitted
        ? [
            `Environment change list was truncated; ${run.environmentChangesOmitted} additional paths were omitted`,
          ]
        : []),
    ],
  };
}

/** Explicit environment stop/delete drains workers before removing their workspace. */
export async function stopEnvironmentReviewValidation(
  environmentId: string,
  context: CommandContext,
): Promise<void> {
  const [reviews, pipelines] = await Promise.all([
    context.storage.listMultiReviewWorkflows(environmentId),
    context.storage.listAllBuildPipelines(),
  ]);
  for (const record of [...reviews, ...pipelines]) {
    if (
      record.environmentId !== environmentId ||
      !record.snapshot ||
      typeof record.snapshot !== "object"
    )
      continue;
    const snapshot = record.snapshot as { validationRun?: unknown; longChecks?: unknown };
    // A build pipeline's long checks run on the same worker
    // (`build-pipeline/long-checks.ts`).
    const cancel = async (run: unknown) => {
      if (!isReviewValidationRun(run) || !["planned", "running"].includes(run.status)) return;
      return controlReviewValidation(environmentId, run, "cancel", context);
    };
    await cancel(snapshot.validationRun);
    if (!Array.isArray(snapshot.longChecks)) continue;
    const settled: ReviewValidationRun[] = [];
    for (const check of snapshot.longChecks as Array<{ run?: unknown } | null>) {
      const run = await cancel(check?.run);
      if (run) settled.push(run);
    }
    if (settled.length) {
      await context.buildPipelines?.recordStoppedLongChecks(record.id, environmentId, settled);
    }
  }
}
