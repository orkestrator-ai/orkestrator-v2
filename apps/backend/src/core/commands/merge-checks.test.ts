import { describe, expect, test } from "bun:test";
import { CHECKS_SETTLE_MS } from "../git/index.js";
import { isPassedCiJob, readGitHubChecks } from "./merge-checks.js";

const HEAD = "a".repeat(40);
const NOW = Date.parse("2026-12-26T10:00:00.000Z");
const LONG_AGO = "2026-12-26T09:00:00Z";

/** A GitHub Actions job as `gh pr view --json statusCheckRollup` gives it. */
const job = (change: Record<string, unknown> = {}) => ({
  __typename: "CheckRun",
  name: "unit",
  workflowName: "CI",
  status: "COMPLETED",
  conclusion: "SUCCESS",
  completedAt: LONG_AGO,
  ...change,
});
const status = (change: Record<string, unknown> = {}) => ({
  __typename: "StatusContext",
  context: "ci/other",
  state: "SUCCESS",
  startedAt: LONG_AGO,
  ...change,
});
const read = (statusCheckRollup: unknown, headRefOid = HEAD) =>
  readGitHubChecks(
    "https://github.com/acme/repo/pull/7",
    async () => JSON.stringify({ headRefOid, statusCheckRollup }),
    HEAD,
    NOW,
  );

describe("what GitHub's checks say about a commit", () => {
  test("every check finished and passed, and one is a CI job", async () => {
    expect(await read([job()])).toEqual({ state: "passed" });
    // Skipped and neutral ones count as GitHub counts them.
    expect(
      await read([
        job(),
        job({ name: "windows", conclusion: "SKIPPED" }),
        job({ name: "size", conclusion: "NEUTRAL" }),
        job({ name: "deploy", workflowName: "Deploy" }),
        status(),
      ]),
    ).toEqual({ state: "passed" });
  });

  test.each([
    ["a failed one", [job(), job({ conclusion: "FAILURE" })]],
    ["a cancelled one", [job(), job({ conclusion: "CANCELLED" })]],
    ["one that timed out", [job(), job({ conclusion: "TIMED_OUT" })]],
    ["one that still runs", [job(), job({ status: "IN_PROGRESS", conclusion: "" })]],
    ["one that runs again", [job({ status: "QUEUED", conclusion: "SUCCESS" }), job()]],
    ["a pending status", [job(), status({ state: "PENDING" })]],
    ["no check at all", []],
    ["no list", null],
    ["an answer without the list", undefined],
    ["only a commit status", [status()]],
    ["only a deployment", [job({ name: "production", workflowName: "Deploy" })]],
    ["only skipped jobs", [job({ conclusion: "SKIPPED" })]],
    [
      "a deployment beside the skipped tests of its CI workflow",
      [job({ conclusion: "SKIPPED" }), job({ name: "deploy" })],
    ],
  ])("%s spares nothing", async (_name, checks) => {
    expect(await read(checks)).toEqual({ state: "other" });
  });

  test("another commit, and an answer that is none, are no reading", async () => {
    await expect(read([job()], "b".repeat(40))).rejects.toThrow("head changed");
    await expect(
      readGitHubChecks("https://github.com/acme/repo/pull/7", async () => "oops", HEAD, NOW),
    ).rejects.toThrow("Failed to parse");
  });

  test("one that finished just now has to settle first", async () => {
    const completedAt = new Date(NOW - 5_000).toISOString();
    expect(await read([job({ completedAt })])).toEqual({
      state: "unsettled",
      waitMs: CHECKS_SETTLE_MS - 5_000,
    });
  });
});

describe("a CI job", () => {
  test.each([
    ["CI", "build"],
    ["Checks", "lint"],
    ["Deploy", "e2e tests"],
    ["Release", "unit"],
    ["preview_environment", "e2e_tests"],
    ["CI and deploy", "build"],
  ])("%s / %s is one", (workflowName, name) => {
    expect(isPassedCiJob(job({ workflowName, name }))).toBe(true);
  });

  test.each([
    ["Deploy", "production"],
    ["pages build and deployment", "deploy"],
    ["pages build and deployment", "build"],
    ["Preview", "web"],
    ["Publish package", "npm"],
    ["Labeler", "label"],
    ["CI", "deploy"],
    ["CI", "publish"],
    ["CI", "Deploy to test"],
    ["Tests", "publish_report"],
    ["Lint PR", "Validate PR title"],
    ["Validate PR title", "main"],
    ["", "ci"],
  ])("%s / %s is none", (workflowName, name) => {
    expect(isPassedCiJob(job({ workflowName, name }))).toBe(false);
  });

  test("another app's check, a status and a malformed entry are none", () => {
    for (const check of [job({ workflowName: undefined }), status(), null, "CI", {}])
      expect(isPassedCiJob(check)).toBe(false);
  });
});
