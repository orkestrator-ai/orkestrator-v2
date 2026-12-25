import { describe, expect, test } from "bun:test";
import { newChangeTestState } from "@orkestrator/protocol/change-tests";
import type { MultiReviewTesting } from "@orkestrator/protocol/multi-review";
import { multiReviewAddressFindingsIdentity } from "../review/address-findings-identity.js";
import { workflowSummary } from "../build-pipeline/control-workflow-summary.js";
import { multiReviewStatus } from "./index.js";

/** What a coordinator hears and reads about a Multi Review that tests after its fixes. */

const clean = { issues: [], testCoverageGaps: [] };
const findings = { issues: [{ severity: "P1" }], testCoverageGaps: [] };
const fix = { sessionKey: "fix", startedAt: "2026-12-23T10:00:00Z", status: "idle" };
const passed: MultiReviewTesting = {
  order: "after-fixes",
  outcome: "passed",
  completedAt: "2026-12-23T11:00:00Z",
  tests: {
    ...newChangeTestState(),
    status: "finished",
    items: [
      {
        id: "t1",
        kind: "file",
        target: "a.test.ts",
        addedBy: "fix",
        reason: "",
        status: "passed",
      },
    ],
  },
};
const blocked: MultiReviewTesting = {
  order: "after-fixes",
  outcome: "blocked",
  problem: "1 listed entry failed or gave no result: test `a.test.ts`.",
  completedAt: "2026-12-23T11:00:00Z",
};
const review = (fields: Record<string, unknown>) => ({
  autoAddressFindings: true,
  autoPr: true,
  environmentId: "env",
  testing: { order: "after-fixes" },
  ...fields,
});
const status = (fields: Record<string, unknown>) => multiReviewStatus(review(fields), "review-1");
const next = (fields: Record<string, unknown>) =>
  (workflowSummary(review(fields)).automation as { next: string }).next;

describe("status notices", () => {
  test("a clean report is not news while its tests are still to come", () => {
    expect(status({ phase: "ready", consolidatedReport: clean })).toBeNull();
    expect(
      status({ phase: "preparing", testing: { order: "after-fixes", active: true } }),
    ).toBeNull();
  });

  test("findings that wait for the user say the tests have not run", () => {
    const ready = status({
      autoAddressFindings: false,
      phase: "ready",
      consolidatedReport: findings,
    })!;
    expect(ready.state).toBe("ready");
    expect(ready.details.join(" ")).toContain("Tests have not run yet");
    expect(ready.details.join(" ")).toContain("and its tests pass");
  });

  test.each([
    ["ready", { consolidatedReport: clean }],
    ["interactive", { addressFindingsSession: fix }],
  ])("tests that hold the review at %s are reported with the reason", (phase, fields) => {
    const held = status({
      phase,
      ...fields,
      testing: blocked,
      autoPrLaunch: { state: "skipped", requestId: "", message: "No PR" },
    })!;
    expect(held).toMatchObject({ state: "tests-failed", tone: "attention" });
    expect(held.details.join(" ")).toContain("a.test.ts");
    expect(held.details.join(" ")).toContain("No PR session started.");
    const again = status({
      phase,
      ...fields,
      testing: { ...blocked, completedAt: "2026-12-23T12:00:00Z" },
    })!;
    expect(again.key).not.toBe(held.key);
  });

  test("the pull request speaks for a passed review, accepted findings included", () => {
    const launch = (more: object) => ({
      testing: passed,
      autoPrLaunch: { state: "launched", requestId: "pr", tabId: "tab", ...more },
    });
    const prUrl = "https://github.com/org/repo/pull/7";
    const accepted = multiReviewStatus(
      review({
        engine: "graph",
        phase: "ready",
        consolidatedReport: findings,
        ...launch({ basis: "clean-review" }),
      }),
      "review-1",
      { prUrl, prState: "open" },
    )!;
    expect(accepted.state).toBe("pr-opened");
    expect(accepted.headline).toContain("findings were accepted, its tests passed");
    const fixed = status({
      engine: "graph",
      phase: "interactive",
      addressFindingsSession: fix,
      ...launch({ addressFindingsIdentity: multiReviewAddressFindingsIdentity(fix as never) }),
    })!;
    expect(fixed.state).toBe("pr-started");
    // After the fixes the pull request comes from a session on either engine.
    expect(fixed.headline).toContain("PR session started");
  });

  test("passed tests without an automatic pull request are the end", () => {
    expect(
      status({ autoPr: false, phase: "ready", consolidatedReport: clean, testing: passed }),
    ).toMatchObject({ state: "tests-passed", tone: "success", headline: "tests passed" });
  });

  test("tests that ran nothing or left a gap are not called passed", () => {
    const ended = (testing: MultiReviewTesting, more: object = { autoPr: false }) =>
      status({ phase: "ready", consolidatedReport: clean, testing, ...more })!;
    expect(ended({ ...passed, tests: undefined }).headline).toBe("no tests ran");
    const gap = "Every test in this file skipped itself.";
    const items = [{ ...passed.tests!.items[0]!, status: "skipped" as const, gap }];
    const testing = { ...passed, tests: { ...passed.tests!, items } };
    const line = `Tests need a look: \`a.test.ts\` (${gap.slice(0, -1)}). Nobody has to approve this`;
    const over = ended(testing);
    // It is no failure: the review is done, and says what to report.
    expect(over).toMatchObject({ state: "tests-passed", tone: "success" });
    expect(over.headline).toBe("tests need a look");
    expect(over.details.join("\n")).toContain(line);
    const opened = ended(testing, {
      autoPrLaunch: {
        state: "launched",
        requestId: "pr",
        tabId: "tab",
        basis: "clean-review",
      },
    });
    expect(opened.state).toBe("pr-started");
    expect(opened.headline).toContain("its tests need a look");
    expect(opened.details.join("\n")).toContain(line);
  });
});

describe("the workflow summary", () => {
  test("says what runs next in the new order", () => {
    expect(next({ phase: "reviewing" })).toContain("The tests the change needs run after that");
    expect(next({ phase: "interactive", addressPromptPending: true })).toContain(
      "and its tests pass",
    );
    expect(next({ phase: "ready", consolidatedReport: clean })).toContain("tests");
    expect(next({ phase: "preparing", testing: { order: "after-fixes", active: true } })).toContain(
      "A PR session starts once they pass",
    );
    expect(next({ phase: "ready", consolidatedReport: clean, testing: blocked })).toContain(
      "No PR session starts",
    );
    expect(
      next({ autoAddressFindings: false, phase: "ready", consolidatedReport: findings }),
    ).toContain("Waiting for address_multi_review");
    expect(next({ autoPr: false, phase: "interactive", testing: passed })).toContain(
      "Nothing else runs automatically.",
    );
  });
});
