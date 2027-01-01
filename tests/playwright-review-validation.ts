import path from "node:path";
import { fileURLToPath } from "node:url";
import type { PlaywrightTestConfig } from "@playwright/test";

// Review validation writes each command's output to a log file and kills the
// command when its budget runs out. A browser suite on the `line` reporter
// printed nothing useful there: outside a terminal it names a test only when
// it fails, and a run killed from outside never printed which tests were still
// running (a 20-minute timeout left no output at all). So in review validation
// the browser configs use the `list` reporter, one plain line per finished test
// with its status and duration, and stop themselves through Playwright's
// `globalTimeout` before the worker's deadline, so Playwright's own
// report names the tests it interrupted.

/** How long before the worker's deadline Playwright stops the run. */
export const REVIEW_VALIDATION_DEADLINE_MARGIN_MS = 60_000;
export const REVIEW_VALIDATION_REPORTER: PlaywrightTestConfig["reporter"] = [
  ["list"],
  [fileURLToPath(new URL("./playwright-review-status-reporter.ts", import.meta.url))],
];

export type ReviewValidationRunOptions = Pick<PlaywrightTestConfig, "reporter" | "globalTimeout">;

/**
 * The review reporters, plus a JUnit report in the command's
 * `ORKESTRATOR_TEST_REPORT_DIR` when the worker gave it one, so the Tests
 * table lists each test with its error (`scripts/test-report-dir.ts`).
 */
function reviewValidationReporter(env: NodeJS.ProcessEnv): PlaywrightTestConfig["reporter"] {
  const directory = env.ORKESTRATOR_TEST_REPORT_DIR?.trim();
  if (!directory || !path.isAbsolute(directory)) return REVIEW_VALIDATION_REPORTER;
  return [
    ...(REVIEW_VALIDATION_REPORTER as Exclude<
      PlaywrightTestConfig["reporter"],
      string | undefined
    >),
    ["junit", { outputFile: path.join(directory, `playwright-${process.pid}.xml`) }],
  ];
}

/**
 * The reporter and global timeout to spread into `defineConfig`. Outside
 * review validation it keeps `defaultReporter` and sets no global timeout.
 * `ORKESTRATOR_VALIDATION_DEADLINE_MS` is the epoch millisecond at which the
 * review-validation worker kills the command; an absent or malformed value sets no global timeout.
 */
export function reviewValidationRunOptions(
  defaultReporter: PlaywrightTestConfig["reporter"],
  env: NodeJS.ProcessEnv = process.env,
  now: number = Date.now(),
): ReviewValidationRunOptions {
  if (env.ORKESTRATOR_REVIEW_VALIDATION !== "1") return { reporter: defaultReporter };
  const raw = env.ORKESTRATOR_VALIDATION_DEADLINE_MS?.trim() ?? "";
  const deadline = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  const reporter = reviewValidationReporter(env);
  if (!Number.isSafeInteger(deadline)) return { reporter };
  const remaining = deadline - now;
  return {
    reporter,
    globalTimeout: Math.max(
      1,
      remaining - Math.min(REVIEW_VALIDATION_DEADLINE_MARGIN_MS, Math.ceil(remaining / 5)),
    ),
  };
}

/**
 * Where a browser config keeps its traces and error contexts. Playwright
 * clears this folder when a run starts, and review validation can run two
 * commands of one suite side by side: the second deleted the open traces of
 * the first, whose tests then failed on `browserContext.close: ENOENT` (flake
 * 10430). So there each command gets a folder of its own beside
 * `defaultDirectory`, named after its report folder
 * (`<run id>/validation-<nn>.reports`), which the workers inherit and so
 * resolve to the same place. One command can also start two runs, so each run
 * writes to a subfolder of it (`browserRunOutputDir`). A person's run keeps
 * `defaultDirectory`.
 */
export function reviewValidationOutputDir(
  defaultDirectory: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const reports = env.ORKESTRATOR_TEST_REPORT_DIR?.trim();
  if (env.ORKESTRATOR_REVIEW_VALIDATION !== "1" || !reports || !path.isAbsolute(reports)) {
    return defaultDirectory;
  }
  return path.join(
    path.dirname(defaultDirectory),
    "review-validation",
    path.basename(path.dirname(reports)),
    path.basename(reports, ".reports"),
  );
}
