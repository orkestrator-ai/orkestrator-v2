import { withContainerRuntimeCredential } from "../containers/index.js";
import {
  isReviewPackageReference,
  isReviewValidationTestReport,
  REVIEW_VALIDATION_TEST_VERDICTS_MAX,
  REVIEW_VALIDATION_TESTS_FILE_MAX_BYTES,
  type ReviewPackageReference,
  type ReviewValidationTestReport,
} from "@orkestrator/protocol/review-workflow";
import type { CommandContext } from "../commands/index.js";
import { quoteShell, resolveBunBinary } from "../commands/agent-support.js";
import { runCommand } from "../shell.js";
import { shownToolName } from "../test-selection/index.js";
import { MAX_PERSISTED_REVIEW_PACKAGE_BYTES } from "./package.js";
import { readValidationArtifact, withValidationArtifact } from "./validation-artifact-read.js";
import {
  attachMissingTools,
  createPresenceCheck,
  namedAsMissing,
  printedByFailures,
} from "./validation-missing-tools.js";
import { attachStoppedBy } from "./validation-stopped-by.js";

/**
 * Reads one command's saved per-test results (`validation-NN.tests.json`,
 * written by the validation worker) and the failure triage's verdicts for
 * that command from the review package sealed in the same folder. Like the
 * output reader, it derives every filename from the worker's own state; no
 * renderer-provided path crosses this boundary. A run with no list (an older
 * worker, a command that named no tests) answers an empty one.
 */
export const REVIEW_VALIDATION_TESTS_READER = String.raw`
const fs = require("node:fs");
const path = require("node:path");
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
const withArtifact = (${withValidationArtifact.toString()});
const readArtifact = (${readValidationArtifact.toString()});
const readConfined = (file, maxBytes) => withArtifact(file, maxBytes, require,
  (fd, info) => readArtifact(fs, fd, info.size));
const stateText = readConfined(path.join(directory, "state.json"), 1024 * 1024);
if (stateText === null) throw new Error("Invalid validation state file");
const state = JSON.parse(stateText.toString("utf8"));
if (!state.run || state.run.id !== input.runId || !Array.isArray(state.run.results)) {
  throw new Error("Validation identity changed");
}
const index = state.run.results.findIndex(result => result && result.id === input.resultId);
if (index < 0) throw new Error("Validation command is unavailable");
const result = state.run.results[index];
const ordinal = String(index + 1).padStart(2, "0");
const report = { resultId: result.id, status: result.status, tests: [], omitted: 0 };
try {
  const saved = readConfined(path.join(directory, "validation-" + ordinal + ".tests.json"), input.maxBytes);
  const file = saved === null ? null : JSON.parse(saved.toString("utf8"));
  if (file && file.version === 1 && Array.isArray(file.tests)) {
    // What a test lacks is only ever found below, never taken from the saved file.
    const tests = file.tests.map(({ missing, namesMissing, ...test }) => test);
    report.summary = file.summary;
    report.tests = tests;
    report.omitted = file.omitted;
  }
} catch {}
let mergeBase = null;
const reference = input.reference;
if (reference && /^[a-f0-9]{64}$/.test(reference.sha256)) {
  try {
    const filename = "review-package-" + reference.sha256 + ".json";
    const bytes = readConfined(path.join(directory, filename), input.maxPackageBytes);
    if (bytes && bytes.length === reference.bytes &&
        require("node:crypto").createHash("sha256").update(bytes).digest("hex") === reference.sha256) {
      const pkg = JSON.parse(bytes.toString("utf8"));
      if (pkg.id === input.runId) mergeBase = pkg.failureTriage?.mergeBase ?? null;
      // Preparation lists commands in worker order and seals their output paths.
      // Use the packaged command for triage, including its working directory.
      const validation = pkg.id === input.runId ? pkg.validation?.[index] : null;
      const entry = validation && validation.stderrPath === result.stderrPath &&
        validation.stdoutPath === result.stdoutPath && result.stderrPath && result.stdoutPath
        ? pkg.failureTriage?.commands?.find(command => command.command === validation.command)
        : null;
      if (Array.isArray(entry?.failures)) {
        report.verdicts = entry.failures.slice(0, input.maxVerdicts).map(failure => ({
          file: failure.file?.slice(0, 1024) ?? null,
          name: failure.name.slice(0, 1000),
          outcome: failure.outcome,
          verdict: failure.verdict,
          reasons: failure.reasons.slice(0, 32),
        }));
        if (entry.unattributed === true || entry.omittedFailures > 0) report.unattributed = true;
        // All that is unexplained is that the triage lists only so many failures.
        if (report.unattributed && entry.unattributed !== true) report.verdictsOmitted = true;
        if (entry.outsideTests === true) report.outsideTests = true;
        if (entry.check) report.check = entry.check;
      }
    }
  } catch {}
}
if (Array.isArray(input.lookFor)) {
  const printed = () => [result.stdoutPath, result.stderrPath].map(file => {
    const inside = typeof file === "string" && path.dirname(path.resolve(root, file)) === directory;
    return inside ? readConfined(path.resolve(root, file), 32 * 1024 * 1024)?.toString("utf8") ?? "" : "";
  }).join("\n");
  try {
    (${attachMissingTools.toString()})(report, {
      root, headRef: state.run.plan?.headRef ?? null, mergeBase, lookFor: input.lookFor, output: printed,
    }, require, (${namedAsMissing.toString()}), (${createPresenceCheck.toString()}), (${printedByFailures.toString()}), (${shownToolName.toString()}));
  } catch {}
  try {
    (${attachStoppedBy.toString()})(report, {
      root, headRef: state.run.plan?.headRef ?? null, mergeBase, names: result.stoppedBy,
    }, require, (${createPresenceCheck.toString()}), (${shownToolName.toString()}));
  } catch {}
}
process.stdout.write(JSON.stringify(report));
`;

function validationIdentity(value: string, label: string): string {
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(value)) throw new Error(`Invalid ${label}`);
  return value;
}

/** Look up the backend-owned reference for this environment and run. */
async function findSealedReference(
  storage: CommandContext["storage"],
  projectId: string,
  environmentId: string,
  runId: string,
): Promise<ReviewPackageReference | undefined> {
  const [pipelines, workflows] = await Promise.all([
    storage.listBuildPipelinesForEnvironment(projectId, environmentId),
    storage.listMultiReviewWorkflows(environmentId),
  ]);
  for (const { snapshot } of [...pipelines, ...workflows]) {
    if (!snapshot || typeof snapshot !== "object") continue;
    const { reviewPackage, testing } = snapshot as {
      reviewPackage?: unknown;
      // A Multi Review keeps its Test step's results beside the reviewers' package.
      testing?: { resultPackage?: unknown };
    };
    for (const reference of [reviewPackage, testing?.resultPackage]) {
      if (isReviewPackageReference(reference) && reference.id === runId) return reference;
    }
  }
  // A check before a merge keeps its own (`merge-decisions/`).
  const merge = storage.mergeChecks?.getMergeCheck(environmentId)?.resultPackage;
  return merge?.id === runId ? merge : undefined;
}

/**
 * `get_review_validation_tests`: one command's per-test results. With `lookFor`,
 * also what each failing test lacks on this machine
 * (`validation-missing-tools.ts`), what became of those names, and what the whole
 * command stopped for (`validation-stopped-by.ts`).
 */
export async function readReviewValidationTests(
  environmentId: string,
  runIdValue: string,
  resultIdValue: string,
  context: CommandContext,
  run: typeof runCommand = runCommand,
  lookFor?: readonly string[],
): Promise<ReviewValidationTestReport> {
  const runId = validationIdentity(runIdValue, "review validation run ID");
  const resultId = validationIdentity(resultIdValue, "review validation result ID");
  const environment = await context.storage.getEnvironment(environmentId);
  if (!environment) throw new Error("Review validation environment is unavailable");
  const root = environment.environmentType === "local" ? environment.worktreePath : "/workspace";
  if (!root) throw new Error("Review validation workspace is unavailable");
  if (environment.environmentType !== "local" && !environment.containerId) {
    throw new Error("Review validation container is unavailable");
  }
  const reference = await findSealedReference(
    context.storage,
    environment.projectId,
    environmentId,
    runId,
  );
  const payload = Buffer.from(
    JSON.stringify({
      root,
      runId,
      resultId,
      maxBytes: REVIEW_VALIDATION_TESTS_FILE_MAX_BYTES,
      maxVerdicts: REVIEW_VALIDATION_TEST_VERDICTS_MAX,
      maxPackageBytes: MAX_PERSISTED_REVIEW_PACKAGE_BYTES,
      reference: reference && { sha256: reference.sha256, bytes: reference.bytes },
      lookFor,
    }),
  ).toString("base64");
  const args = ["-e", REVIEW_VALIDATION_TESTS_READER, payload];
  const capture = {
    timeoutMs: lookFor ? 40_000 : 20_000,
    // Each bounded name or path can expand by up to six bytes per code unit
    // when serialized. Leave space for that expansion in the attached verdicts.
    maxOutputBytes: REVIEW_VALIDATION_TESTS_FILE_MAX_BYTES + 2 * 1024 * 1024,
    maxStderrBytes: 64 * 1024,
    redactValues: [payload, REVIEW_VALIDATION_TESTS_READER],
  };
  const { stdout } =
    environment.environmentType === "local"
      ? await run(resolveBunBinary(context), args, {
          cwd: "/",
          ...capture,
        })
      : await run(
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
          capture,
        );
  const parsed: unknown = JSON.parse(stdout);
  // Optional evidence is recoverable independently of the command identity.
  if (parsed && typeof parsed === "object" && !isReviewValidationTestReport(parsed)) {
    const { summary: _summary, ...rest } = parsed as Record<string, unknown>;
    const withoutTests = { ...rest, tests: [], omitted: 0 };
    if (isReviewValidationTestReport(withoutTests) && withoutTests.resultId === resultId) {
      return withoutTests;
    }
  }
  if (!isReviewValidationTestReport(parsed) || parsed.resultId !== resultId) {
    throw new Error("Review validation returned invalid test results");
  }
  return parsed;
}
