import { describe, expect, test } from "bun:test";
import path from "node:path";
import {
  REVIEW_VALIDATION_DEADLINE_MARGIN_MS,
  REVIEW_VALIDATION_REPORTER,
  reviewValidationOutputDir,
  reviewValidationRunOptions,
} from "../playwright-review-validation";

const NOW = 1_800_000_000_000;
const review = (deadline?: string): NodeJS.ProcessEnv => ({
  ORKESTRATOR_REVIEW_VALIDATION: "1",
  ...(deadline === undefined ? {} : { ORKESTRATOR_VALIDATION_DEADLINE_MS: deadline }),
});

describe("reviewValidationRunOptions", () => {
  test("a person's run keeps the config's reporter and sets no global timeout", () => {
    expect(reviewValidationRunOptions("line", {}, NOW)).toEqual({ reporter: "line" });
    // A deadline alone does not make a run review validation.
    expect(
      reviewValidationRunOptions(
        [["html"]],
        { ORKESTRATOR_VALIDATION_DEADLINE_MS: String(NOW + 600_000) },
        NOW,
      ),
    ).toEqual({ reporter: [["html"]] });
  });

  test("review validation streams one line per finished test", () => {
    expect(reviewValidationRunOptions("line", review(), NOW)).toEqual({
      reporter: REVIEW_VALIDATION_REPORTER,
    });
  });

  test("a future deadline stops the run a margin before the worker kills it", () => {
    expect(reviewValidationRunOptions("line", review(String(NOW + 1_200_000)), NOW)).toEqual({
      reporter: REVIEW_VALIDATION_REPORTER,
      globalTimeout: 1_200_000 - REVIEW_VALIDATION_DEADLINE_MARGIN_MS,
    });
  });

  test("a short budget leaves a proportional margin, including the second suite", () => {
    const env = review(String(NOW + 60_000));
    expect(reviewValidationRunOptions("line", env, NOW).globalTimeout).toBe(48_000);
    expect(reviewValidationRunOptions("line", env, NOW + 59_000).globalTimeout).toBe(800);
    expect(reviewValidationRunOptions("line", env, NOW + 60_001).globalTimeout).toBe(1);
  });

  test.each(["", "soon", "12.5", "-5", "1e15", "Infinity"])(
    "an unusable deadline %p sets no global timeout",
    (deadline) => {
      expect(reviewValidationRunOptions("line", review(deadline), NOW)).toEqual({
        reporter: REVIEW_VALIDATION_REPORTER,
      });
    },
  );

  test("review validation also writes JUnit when the worker gives a report folder", () => {
    const directory = path.resolve("/tmp/validation-02.reports");
    const options = reviewValidationRunOptions(
      "line",
      { ...review(), ORKESTRATOR_TEST_REPORT_DIR: directory },
      NOW,
    );
    expect(options.reporter).toEqual([
      ...(REVIEW_VALIDATION_REPORTER as Exclude<
        typeof REVIEW_VALIDATION_REPORTER,
        string | undefined
      >),
      ["junit", { outputFile: path.join(directory, `playwright-${process.pid}.xml`) }],
    ]);
    // A relative folder is ignored rather than written beside the config.
    expect(
      reviewValidationRunOptions(
        "line",
        { ...review(), ORKESTRATOR_TEST_REPORT_DIR: "reports" },
        NOW,
      ).reporter,
    ).toEqual(REVIEW_VALIDATION_REPORTER);
  });
});

describe("reviewValidationOutputDir", () => {
  const directory = path.resolve("/repo/output/playwright/test-results");
  const reports = (name: string) => ({
    ...review(),
    ORKESTRATOR_TEST_REPORT_DIR: path.resolve("/repo/.orkestrator/review-artifacts/run-1", name),
  });

  test("commands of one validation run never share, or nest in, a folder Playwright clears", () => {
    const first = reviewValidationOutputDir(directory, reports("validation-05.reports"));
    const second = reviewValidationOutputDir(directory, reports("validation-20.reports"));
    expect(first).toBe(
      path.resolve("/repo/output/playwright/review-validation/run-1/validation-05"),
    );
    expect(second).toBe(
      path.resolve("/repo/output/playwright/review-validation/run-1/validation-20"),
    );
    // A worker process loads the config again and must find the same folder.
    expect(reviewValidationOutputDir(directory, reports("validation-05.reports"))).toBe(first);
  });

  test("any other run keeps the config's folder", () => {
    const { ORKESTRATOR_TEST_REPORT_DIR } = reports("validation-05.reports");
    expect(reviewValidationOutputDir(directory, {})).toBe(directory);
    expect(reviewValidationOutputDir(directory, { ORKESTRATOR_TEST_REPORT_DIR })).toBe(directory);
    expect(reviewValidationOutputDir(directory, review())).toBe(directory);
    expect(
      reviewValidationOutputDir(directory, {
        ...review(),
        ORKESTRATOR_TEST_REPORT_DIR: "reports",
      }),
    ).toBe(directory);
  });
});
