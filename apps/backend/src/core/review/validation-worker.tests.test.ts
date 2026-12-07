import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  isReviewValidationRun,
  isReviewValidationTestReport,
  type ReviewValidationRun,
  type ReviewValidationTestReport,
} from "@orkestrator/protocol/review-workflow";
import { REVIEW_VALIDATION_TESTS_READER } from "./validation-tests-read.js";
import {
  cleanupReviewValidationFixtures,
  command,
  completed,
  fixture,
} from "./validation-worker-test-support.js";

// Real Bun runs inside the worker; see validation-worker.lifecycle.test.ts.
setDefaultTimeout(30_000);
afterEach(cleanupReviewValidationFixtures);

function readTests(
  root: string,
  run: ReviewValidationRun,
  resultId: string,
): ReviewValidationTestReport {
  const payload = Buffer.from(
    JSON.stringify({ root, runId: run.id, resultId, maxBytes: 16 * 1024 * 1024, maxVerdicts: 100 }),
  ).toString("base64");
  const child = Bun.spawnSync([process.execPath, "-e", REVIEW_VALIDATION_TESTS_READER, payload], {
    cwd: "/",
  });
  if (child.exitCode !== 0) throw new Error(child.stderr.toString());
  const report: unknown = JSON.parse(child.stdout.toString());
  expect(isReviewValidationTestReport(report)).toBe(true);
  return report as ReviewValidationTestReport;
}

test("records each command's tests from its JUnit report or its printed lines", async () => {
  const { root, run } = await fixture([
    command(
      "junit",
      'bun test ./mixed.test.ts --reporter=junit --reporter-outfile="$ORKESTRATOR_TEST_REPORT_DIR/bun.xml"',
    ),
    command(
      "printed",
      "printf 'a.test.ts:\\n(pass) Group > works [1.00ms]\\nerror: boom\\n(fail) Group > breaks\\n' >&2; exit 1",
    ),
    command("none", "echo built"),
  ]);
  await writeFile(
    path.join(root, "mixed.test.ts"),
    'import { describe, test } from "bun:test"; describe("D", () => { test("pass", () => {}); test.skip("skip", () => {}); });',
  );
  const done = await completed(root, run);
  expect(isReviewValidationRun(done)).toBe(true);
  expect(done.results.map((result) => [result.status, result.testSummary])).toEqual([
    ["passed", { passed: 1, failed: 0, skipped: 1, source: "junit" }],
    ["failed", { passed: 1, failed: 1, skipped: 0, source: "output" }],
    ["passed", undefined],
  ]);

  const junit = readTests(root, done, "junit");
  expect(junit.tests.map((t) => [t.file, [...t.groups, t.name].join(" / "), t.status])).toEqual([
    ["mixed.test.ts", "D / pass", "passed"],
    ["mixed.test.ts", "D / skip", "skipped"],
  ]);
  const printed = readTests(root, done, "printed");
  expect(printed.tests[1]).toMatchObject({
    file: "a.test.ts",
    groups: ["Group"],
    name: "breaks",
    status: "failed",
    message: "error: boom",
  });
  expect(readTests(root, done, "none")).toEqual({
    resultId: "none",
    status: "passed",
    tests: [],
    omitted: 0,
  });

  // The saved list is read-only evidence beside the output.
  const directory = path.join(root, ".orkestrator", "review-artifacts", run.id);
  expect(existsSync(path.join(directory, "validation-03.tests.json"))).toBe(false);
  expect(
    JSON.parse(await readFile(path.join(directory, "validation-02.tests.json"), "utf8")).version,
  ).toBe(1);
});

test("adds the failure triage's verdicts from the package sealed for the run", async () => {
  const { root, run } = await fixture([
    command("printed", "printf 'a.test.ts:\\n(fail) breaks\\n' >&2; exit 1"),
  ]);
  const done = await completed(root, run);
  const directory = path.join(root, ".orkestrator", "review-artifacts", run.id);
  await writeFile(
    path.join(directory, `review-package-${"a".repeat(64)}.json`),
    JSON.stringify({
      id: run.id,
      failureTriage: {
        commands: [
          {
            command: done.results[0]!.command,
            failures: [
              {
                key: "bun:a.test.ts::breaks",
                runner: "bun",
                file: "a.test.ts",
                name: "breaks",
                outcome: "failed",
                verdict: "related",
                reasons: ["test-file-changed"],
              },
            ],
          },
        ],
      },
    }),
  );
  expect(readTests(root, done, "printed").verdicts).toEqual([
    {
      file: "a.test.ts",
      name: "breaks",
      outcome: "failed",
      verdict: "related",
      reasons: ["test-file-changed"],
    },
  ]);
});
