import type {
  ReviewValidationRun,
  ReviewValidationTestCase,
  ReviewValidationTestReport,
} from "@orkestrator/protocol/review-workflow";
import { ReviewValidationStatus } from "../../apps/web/src/components/review/ReviewValidationStatus";

/**
 * The validation table with per-test rows, for the expand-to-tests browser
 * checks and screenshots. `?loading` holds every test read open, so the
 * loading state can be captured.
 */

function command(id: string, text: string) {
  return {
    id,
    command: text,
    cwd: ".",
    dependsOn: [] as string[],
    resources: [id],
    weight: 1 as const,
    timeoutMs: 1_200_000,
  };
}

function result(
  id: string,
  text: string,
  durationMs: number,
  overrides: Partial<ReviewValidationRun["results"][number]> = {},
): ReviewValidationRun["results"][number] {
  return {
    id,
    command: text,
    status: "passed",
    exitCode: 0,
    stdoutPath: `.orkestrator/${id}.stdout`,
    stderrPath: `.orkestrator/${id}.stderr`,
    stdoutBytes: 4096,
    stderrBytes: 0,
    startedAt: "2026-12-07T20:00:02.000Z",
    durationMs,
    queuedMs: 400,
    limitation: null,
    ...overrides,
  };
}

function passing(file: string, groups: string[], names: string[], runner = "bun") {
  return names.map((name, index): ReviewValidationTestCase => ({
    file,
    groups,
    name,
    status: "passed",
    durationMs: 3 + ((index * 7) % 40),
    runner,
  }));
}

const SUITE_TESTS: ReviewValidationTestCase[] = [
  ...passing(
    "apps/web/src/components/review/ReviewValidationStatus.test.tsx",
    ["ReviewValidationStatus"],
    [
      "renders one row per planned command",
      "a row click shows the command's tests instead of its output",
      "keeps the terminal icon for output",
      "shows queued reasons beside the status",
      "stops a single command",
      "an expanded row that is still running says when its tests appear",
    ],
  ),
  {
    file: "apps/web/src/components/review/ReviewValidationStatus.test.tsx",
    groups: ["ReviewValidationStatus", "durations"],
    name: "formats a queued wait under a minute",
    status: "failed",
    durationMs: 18,
    message:
      'error: expect(received).toBe(expected)\n\nExpected: "42s"\nReceived: "0:42"\n\n    at <anonymous> (apps/web/src/components/review/ReviewValidationStatus.test.tsx:212:31)',
    runner: "bun",
  },
  ...passing(
    "apps/web/src/components/review/ReviewValidationStatus.test.tsx",
    ["ReviewValidationStatus", "durations"],
    ["formats an hour-long run", "omits a missing duration"],
  ),
  ...passing(
    "apps/backend/src/core/review/validation-worker.test.ts",
    ["validation worker", "scheduling"],
    [
      "runs independent commands together",
      "waits for a dependency to pass",
      "holds an exclusive resource",
      "releases slots when a command exits",
    ],
  ),
  {
    file: "apps/backend/src/core/review/validation-worker.test.ts",
    groups: ["validation worker", "output"],
    name: "keeps the newest output when a log is capped",
    status: "failed",
    durationMs: 5_012,
    message:
      'error: Test "keeps the newest output when a log is capped" timed out after 5000ms\n\n    at apps/backend/src/core/review/validation-worker.test.ts:388:3',
    runner: "bun",
  },
  {
    file: "apps/backend/src/core/review/validation-worker.test.ts",
    groups: ["validation worker", "output"],
    name: "writes on a Windows host",
    status: "skipped",
    runner: "bun",
  },
  ...passing(
    "apps/backend/src/core/review/validation-worker.test.ts",
    ["validation worker", "output"],
    ["names each log by its ordinal", "redacts a token in the command line"],
  ),
  ...passing(
    "packages/protocol/src/review-validation.test.ts",
    ["isReviewValidationRun"],
    [
      "accepts a run with test counts",
      "refuses a negative count",
      "refuses an unknown source",
      "accepts a run from an older backend",
    ],
  ),
  ...passing(
    "tests/unit/test-report-dir.test.ts",
    ["junitReportFlags"],
    [
      "adds nothing outside review validation",
      "writes a separate JUnit file per run in the worker's folder",
    ],
  ),
];

const PYTEST_TESTS: ReviewValidationTestCase[] = [
  ...passing(
    "tests/test_parser.py",
    ["TestParser"],
    ["test_empty_input", "test_unicode_names", "test_nested_groups"],
    "pytest",
  ),
  ...passing("tests/test_cli.py", [], ["test_help", "test_version"], "pytest"),
];

function counts(tests: ReviewValidationTestCase[], source: "junit" | "output") {
  return {
    passed: tests.filter((test) => test.status === "passed").length,
    failed: tests.filter((test) => test.status === "failed").length,
    skipped: tests.filter((test) => test.status === "skipped").length,
    source,
  };
}

const SUITE_SUMMARY = counts(SUITE_TESTS, "junit");
const PYTEST_SUMMARY = counts(PYTEST_TESTS, "output");

const run: ReviewValidationRun = {
  id: "validation-tests",
  status: "running",
  startedAt: "2026-12-07T20:00:00.000Z",
  discoveryDurationMs: 1_000,
  plan: {
    headRef: "b".repeat(40),
    commands: [
      command("test", "mise run test"),
      command("pytest", "uv run pytest -v"),
      command("typecheck", "mise run typecheck"),
      command("browser", "mise run test:browser"),
    ],
    limitations: [],
  },
  results: [
    result("test", "mise run test", 184_300, {
      status: "failed",
      exitCode: 1,
      testSummary: SUITE_SUMMARY,
    }),
    result("pytest", "uv run pytest -v", 6_400, { testSummary: PYTEST_SUMMARY }),
    result("typecheck", "mise run typecheck", 21_800),
    result("browser", "mise run test:browser", 42_000, { status: "running", exitCode: null }),
  ],
};

const REPORTS: Record<string, ReviewValidationTestReport> = {
  test: {
    resultId: "test",
    status: "failed",
    summary: SUITE_SUMMARY,
    tests: SUITE_TESTS,
    omitted: 0,
    verdicts: [
      {
        file: "apps/web/src/components/review/ReviewValidationStatus.test.tsx",
        name: "ReviewValidationStatus > durations > formats a queued wait under a minute",
        outcome: "failed",
        verdict: "related",
        reasons: ["test-file-changed"],
      },
      {
        file: "apps/backend/src/core/review/validation-worker.test.ts",
        name: "validation worker > output > keeps the newest output when a log is capped",
        outcome: "failed",
        verdict: "unrelated",
        reasons: ["failed-on-merge-base"],
      },
    ],
  },
  pytest: {
    resultId: "pytest",
    status: "passed",
    summary: PYTEST_SUMMARY,
    tests: PYTEST_TESTS,
    omitted: 0,
  },
  typecheck: { resultId: "typecheck", status: "passed", tests: [], omitted: 0 },
};

export function ReviewValidationTestsFixture() {
  const loading = new URLSearchParams(window.location.search).has("loading");
  return (
    <main className="min-h-screen bg-background p-4 text-foreground">
      <ReviewValidationStatus
        environmentId="env-1"
        run={run}
        now={Date.parse("2026-12-07T20:00:44.000Z")}
        stopCommand={async () => run}
        runNowCommand={async () => run}
        loadOutput={async (_environmentId, _runId, resultId) => ({
          resultId,
          status: "failed",
          stdout: {
            contentBase64: btoa("(fail) formats a queued wait\n"),
            totalBytes: 29,
            startOffset: 0,
          },
          stderr: null,
        })}
        loadTests={(_environmentId, _runId, resultId) =>
          loading
            ? new Promise<ReviewValidationTestReport>(() => {})
            : Promise.resolve(
                REPORTS[resultId] ?? { resultId, status: "passed", tests: [], omitted: 0 },
              )
        }
      />
    </main>
  );
}
