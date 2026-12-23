import { multiReviewAddressFindingsIdentity } from "../review/address-findings-identity.js";
import { describe, expect, test } from "bun:test";
import { workflowSummary } from "./control-workflow-summary.js";

const findings = { issues: [{ severity: "P1" }], testCoverageGaps: [] };
const auto = { autoAddressFindings: true, autoPr: true };

describe("Multi Review automation summary", () => {
  test("build pipelines carry no automation block", () => {
    expect(workflowSummary({ id: "pipeline", phase: "building" })).not.toHaveProperty("automation");
  });

  test("reports what runs next at each stage", () => {
    const next = (workflow: Record<string, unknown>) =>
      (workflowSummary(workflow).automation as { next: string }).next;
    const fix = (status: string) => ({ sessionKey: "fix", status });
    expect(next({ ...auto, phase: "reviewing" })).toBe(
      "Address Findings starts automatically if consolidation reports findings, then a PR session once Address Findings completes; a clean report starts the PR session directly.",
    );
    expect(next({ autoAddressFindings: false, phase: "reviewing" })).toBe(
      "Stops at ready; address_multi_review starts Address Findings.",
    );
    expect(next({ ...auto, phase: "ready", consolidatedReport: { issues: [] } })).toBe(
      "Consolidation found nothing to fix, so no Address Findings or PR session starts.",
    );
    expect(
      next({
        autoAddressFindings: false,
        autoPr: true,
        phase: "ready",
        consolidatedReport: findings,
      }),
    ).toBe(
      "Waiting for address_multi_review to start Address Findings; a PR session starts once that Address Findings run completes.",
    );
    const cleanLaunch = (state: string) => ({
      ...auto,
      phase: "ready",
      consolidatedReport: { issues: [], testCoverageGaps: [] },
      autoPrLaunch: { basis: "clean-review", state, requestId: "pr", tabId: "agent-job-pr" },
    });
    expect(next(cleanLaunch("pending"))).toBe(
      "Consolidation found nothing to fix; the PR session is starting.",
    );
    expect(next(cleanLaunch("launched"))).toContain("The PR session started in tab agent-job-pr");
    // An Address Findings run started after the clean report's PR is not covered by that PR.
    expect(
      next({
        ...cleanLaunch("launched"),
        phase: "interactive",
        addressFindingsSession: fix("running"),
      }),
    ).toBe(
      "Address Findings is running; the earlier PR does not confirm inclusion of this Address Findings run's changes, so review and update it manually.",
    );
    expect(next({ autoAddressFindings: false, autoPr: true, phase: "reviewing" })).toBe(
      "Stops at ready if consolidation reports findings; address_multi_review starts Address Findings; a PR session starts once that Address Findings run completes. A clean report starts the PR session directly.",
    );
    expect(next({ ...auto, phase: "interactive", addressPromptPending: true })).toBe(
      "The Address Findings handoff is being delivered; a PR session starts once that Address Findings run completes.",
    );
    expect(next({ ...auto, phase: "interactive", addressFindingsSession: fix("running") })).toBe(
      "Address Findings is running; a PR session starts once that Address Findings run completes.",
    );
    expect(next({ ...auto, phase: "interactive", addressFindingsSession: fix("failed") })).toBe(
      "Address Findings failed; no PR session starts.",
    );
    expect(
      next({
        ...auto,
        phase: "interactive",
        addressFindingsSession: fix("idle"),
        autoPrLaunch: { state: "pending", requestId: "r" },
      }),
    ).toBe("Address Findings completed; the PR session is starting.");
    expect(
      next({
        ...auto,
        phase: "interactive",
        addressFindingsSession: fix("idle"),
        autoPrLaunch: {
          state: "launched",
          requestId: "r",
          tabId: "pr-tab",
          addressFindingsIdentity: multiReviewAddressFindingsIdentity(fix("idle")),
        },
      }),
    ).toContain("The PR session started in tab pr-tab");
    // A later Address Findings may still queue the PR an earlier one skipped.
    expect(
      next({
        ...auto,
        phase: "interactive",
        addressFindingsSession: fix("running"),
        autoPrLaunch: { state: "skipped", requestId: "r", message: "stopped" },
      }),
    ).toBe(
      "Address Findings is running; a PR session starts once that Address Findings run completes.",
    );
    expect(
      next({
        ...auto,
        phase: "interactive",
        addressFindingsSession: fix("idle"),
        autoPrLaunch: { state: "failed", requestId: "r", message: "tab limit" },
      }),
    ).toBe("No PR session could start: tab limit");
  });

  test.each(["issues", "testCoverageGaps"])(
    "a retained clean-review launch does not hide current %s",
    (kind) => {
      const automation = workflowSummary({
        autoAddressFindings: false,
        autoPr: true,
        phase: "ready",
        consolidatedReport: { issues: [], testCoverageGaps: [], [kind]: [{}] },
        autoPrLaunch: {
          basis: "clean-review",
          state: "launched",
          requestId: "pr",
          tabId: "old-pr",
        },
      }).automation as { next: string };
      expect(automation.next).toContain("Waiting for address_multi_review");
      expect(automation.next).toContain("earlier PR does not confirm inclusion");
      expect(automation.next).not.toContain("The PR session started");
    },
  );

  test.each([true, false])(
    "a retained PR does not hide a new Address Findings (pending handoff: %s)",
    (pending) => {
      const automation = workflowSummary({
        ...auto,
        phase: "interactive",
        addressPromptPending: pending,
        addressFindingsSession: { sessionKey: "new-fix", status: "running" },
        autoPrLaunch: {
          state: "launched",
          requestId: "pr",
          addressFindingsIdentity: multiReviewAddressFindingsIdentity({ sessionKey: "old-fix" }),
        },
      }).automation as { next: string };
      expect(automation.next).toContain(
        pending ? "The Address Findings handoff is being delivered" : "Address Findings is running",
      );
      expect(automation.next).toContain("earlier PR does not confirm inclusion");
      expect(automation.next).not.toContain("a PR session starts");
    },
  );

  test.each(["pending", "running", "idle"])(
    "a custom Address Findings requires manual PR review when %s",
    (status) => {
      const automation = workflowSummary({
        ...auto,
        phase: "interactive",
        addressPromptPending: status === "pending",
        addressFindingsLaunch: { kind: "custom" },
        addressFindingsSession: { sessionKey: "custom-fix", status },
      }).automation as { next: string };
      expect(automation.next).toContain("review its result and start or update the PR manually");
      expect(automation.next).not.toContain("a PR session starts");
      expect(automation.next).toContain(
        status === "pending"
          ? "handoff is being delivered"
          : status === "running"
            ? "Address Findings is running"
            : "turn ended",
      );
    },
  );

  test.each([true, false])(
    "an idle Address Findings without a launch makes no PR promise (autoPr: %s)",
    (autoPr) => {
      const automation = workflowSummary({
        ...auto,
        autoPr,
        phase: "interactive",
        addressFindingsSession: { sessionKey: "fix", status: "idle" },
      }).automation as { next: string };
      expect(automation.next).toBe(
        autoPr
          ? "The Address Findings turn ended without proof it completed, so no PR session starts."
          : "The Address Findings turn ended. Nothing else runs automatically.",
      );
    },
  );

  test.each(["completed", "failed", "cancelled", "cancelling"])(
    "reports the %s next step",
    (phase) => {
      const automation = workflowSummary({ ...auto, phase }).automation as { next: string };
      expect(automation.next).toBe(
        phase === "cancelling"
          ? "Cancelling; nothing else runs automatically."
          : "Nothing else runs automatically.",
      );
    },
  );

  test("an idle later Address Findings is not described as an earlier PR launch", () => {
    const automation = workflowSummary({
      ...auto,
      phase: "interactive",
      addressFindingsSession: { sessionKey: "new", status: "idle" },
      autoPrLaunch: { state: "launched", requestId: "pr" },
    }).automation as { next: string };
    expect(automation.next).toContain("The Address Findings turn ended");
    expect(automation.next).toContain("update the PR manually");
  });

  test("reports the PR launch state with a bounded message", () => {
    const summary = workflowSummary({
      ...auto,
      phase: "interactive",
      autoPrLaunch: { state: "failed", requestId: "r", attempts: 3, message: "m".repeat(5_000) },
    });
    const automation = summary.automation as {
      prLaunch: { state: string; attempts: number; message: string };
      next: string;
    };
    expect(automation.prLaunch).toMatchObject({ state: "failed", attempts: 3 });
    expect(automation.prLaunch.message.length).toBe(400);
    expect(automation.next.length).toBeLessThan(450);
    expect(automation.prLaunch).not.toHaveProperty("requestId");
  });
});

describe("a build's recorded tests", () => {
  const changeTests = {
    version: 1,
    status: "finished",
    headRef: "a".repeat(40),
    suiteFiles: 5_000,
    items: [
      {
        id: "t1",
        kind: "file",
        target: "src/a.test.ts",
        addedBy: "build",
        reason: "Owns the change.",
        status: "failed",
        verdict: "related",
        detail: "Failed: adds",
      },
      {
        id: "t2",
        kind: "check",
        target: "lint",
        addedBy: "build",
        reason: "",
        status: "passed",
      },
    ],
    notes: ["Why it is this long."],
    notCovered: ["No browser test."],
    runs: [],
    attempts: 1,
  };

  test("a general summary says how much ran; the detail read names what failed", () => {
    expect(workflowSummary({ changeTests }).tests).toEqual({
      state: "failed",
      size: "1 of 5,000 test files and 1 check",
      commit: "a".repeat(40),
    });
    expect(workflowSummary({ changeTests }, { criteriaDetail: true }).tests).toMatchObject({
      failed: ["src/a.test.ts [related] Failed: adds"],
      whyThisSize: ["Why it is this long."],
      notCovered: ["No browser test."],
    });
  });

  test("a list still running claims no result, and a build without one says nothing", () => {
    expect(workflowSummary({ changeTests: { ...changeTests, status: "running" } }).tests).toEqual(
      expect.objectContaining({ state: "running" }),
    );
    expect(workflowSummary({ phase: "building" })).not.toHaveProperty("tests");
  });
});
