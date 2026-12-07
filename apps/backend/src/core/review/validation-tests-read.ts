import { withContainerRuntimeCredential } from "../containers/index.js";
import {
  isReviewValidationTestReport,
  REVIEW_VALIDATION_TEST_VERDICTS_MAX,
  REVIEW_VALIDATION_TESTS_FILE_MAX_BYTES,
  type ReviewValidationTestReport,
} from "@orkestrator/protocol/review-workflow";
import type { CommandContext } from "../commands/index.js";
import { quoteShell, resolveBunBinary } from "../commands/agent-support.js";
import { runCommand } from "../shell.js";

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
const readConfined = (file, maxBytes) => {
  let info;
  try { info = fs.lstatSync(file); } catch { return null; }
  if (!info.isFile() || info.isSymbolicLink() || info.size > maxBytes) return null;
  return fs.readFileSync(file, "utf8");
};
const stateText = readConfined(path.join(directory, "state.json"), 1024 * 1024);
if (stateText === null) throw new Error("Invalid validation state file");
const state = JSON.parse(stateText);
if (!state.run || state.run.id !== input.runId || !Array.isArray(state.run.results)) {
  throw new Error("Validation identity changed");
}
const index = state.run.results.findIndex(result => result && result.id === input.resultId);
if (index < 0) throw new Error("Validation command is unavailable");
const result = state.run.results[index];
const ordinal = String(index + 1).padStart(2, "0");
const report = { resultId: result.id, status: result.status, tests: [], omitted: 0 };
const saved = readConfined(path.join(directory, "validation-" + ordinal + ".tests.json"), input.maxBytes);
if (saved !== null) {
  const file = JSON.parse(saved);
  if (file && file.version === 1 && Array.isArray(file.tests)) {
    report.summary = file.summary;
    report.tests = file.tests;
    report.omitted = file.omitted;
  }
}
// The newest package sealed for this run, if any, carries the triage.
let newest = null;
for (const name of fs.readdirSync(directory)) {
  if (!/^review-package(?:-[a-f0-9]{64})?\.json$/.test(name)) continue;
  const full = path.join(directory, name);
  let info;
  try { info = fs.lstatSync(full); } catch { continue; }
  if (info.isFile() && (!newest || info.mtimeMs > newest.mtimeMs)) newest = { full, mtimeMs: info.mtimeMs };
}
if (newest) {
  try {
    const text = readConfined(newest.full, 32 * 1024 * 1024);
    const pkg = text === null ? null : JSON.parse(text);
    const commands = pkg && pkg.id === input.runId && pkg.failureTriage && Array.isArray(pkg.failureTriage.commands)
      ? pkg.failureTriage.commands : [];
    const entry = commands.find(command => command && (command.command === result.command || command.command === result.executedCommand));
    if (entry && Array.isArray(entry.failures)) {
      report.verdicts = entry.failures.slice(0, input.maxVerdicts).map(failure => ({
        file: typeof failure.file === "string" ? failure.file : null,
        name: String(failure.name),
        outcome: failure.outcome,
        verdict: failure.verdict,
        reasons: Array.isArray(failure.reasons) ? failure.reasons : [],
      }));
    }
  } catch {}
}
process.stdout.write(JSON.stringify(report));
`;

function validationIdentity(value: string, label: string): string {
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(value)) throw new Error(`Invalid ${label}`);
  return value;
}

/** `get_review_validation_tests`: one command's per-test results. */
export async function readReviewValidationTests(
  environmentId: string,
  runIdValue: string,
  resultIdValue: string,
  context: CommandContext,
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
  const payload = Buffer.from(
    JSON.stringify({
      root,
      runId,
      resultId,
      maxBytes: REVIEW_VALIDATION_TESTS_FILE_MAX_BYTES,
      maxVerdicts: REVIEW_VALIDATION_TEST_VERDICTS_MAX,
    }),
  ).toString("base64");
  const args = ["-e", REVIEW_VALIDATION_TESTS_READER, payload];
  const { stdout } =
    environment.environmentType === "local"
      ? await runCommand(resolveBunBinary(context), args, {
          cwd: "/",
          timeoutMs: 20_000,
          redactValues: [payload, REVIEW_VALIDATION_TESTS_READER],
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
            redactValues: [payload, REVIEW_VALIDATION_TESTS_READER],
          },
        );
  const parsed: unknown = JSON.parse(stdout);
  if (!isReviewValidationTestReport(parsed) || parsed.resultId !== resultId) {
    throw new Error("Review validation returned invalid test results");
  }
  return parsed;
}
