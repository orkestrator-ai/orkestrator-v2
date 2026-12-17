import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, render, screen } from "@testing-library/react";
import {
  MAX_PIPELINE_SESSION_VERIFICATION_FEEDBACK_LENGTH,
  type BuildPipeline,
  type PipelineCriterionResult,
  type PipelineSession,
  type TaskSnapshot,
} from "@orkestrator/protocol/build-pipeline";
import { unmetCriteriaFeedback } from "@orkestrator/protocol/build-pipeline-criteria";
import {
  PipelineVerificationReport,
  sessionVerificationReport,
  verificationReason,
  verificationReportSearchText,
  type VerificationReport,
} from "./PipelineVerificationReport";

afterEach(cleanup);

const criteria = Array.from({ length: 8 }, (_, index) => ({
  id: `criterion-${index + 1}`,
  text: `Criterion ${index + 1} holds`,
}));

const snapshot: TaskSnapshot = {
  title: "Ticket",
  description: "",
  acceptanceCriteria: "",
  acceptanceCriteriaItems: criteria,
  comments: [],
  images: [],
};

/** A session copy cut the way `finishVerification` bounds it. */
function bounded(feedback: string): string {
  const max = MAX_PIPELINE_SESSION_VERIFICATION_FEEDBACK_LENGTH;
  return feedback.length <= max ? feedback : `${feedback.slice(0, max - 1)}…`;
}

function failedChecks(evidenceLength: number): PipelineCriterionResult[] {
  return criteria.map(({ id }, index) => ({
    id,
    status: "failed",
    evidence: `Evidence ${index + 1}: ${"x".repeat(evidenceLength)}`,
  }));
}

function renderReport(report: VerificationReport) {
  render(<PipelineVerificationReport report={report} snapshot={snapshot} />);
  return screen.getByRole("article", { name: "Verification report" });
}

/** The text under the report's Reason heading. */
function reasonText(report: HTMLElement): string {
  const heading = Array.from(report.querySelectorAll("h3")).find(
    (element) => element.textContent === "Reason",
  )!;
  return heading.nextElementSibling?.textContent ?? "";
}

describe("verificationReason", () => {
  const checks = failedChecks(2_000);
  const suffix = unmetCriteriaFeedback(criteria, checks);

  test("removes the intact Rework list", () => {
    expect(verificationReason(`Focus is lost.${suffix}`, suffix)).toBe("Focus is lost.");
  });

  test("removes a list the session's length limit cut partway through a row", () => {
    const feedback = bounded(`Focus is lost.${suffix}`);
    expect(feedback.length).toBe(MAX_PIPELINE_SESSION_VERIFICATION_FEEDBACK_LENGTH);
    expect(verificationReason(feedback, suffix)).toBe("Focus is lost.");
  });

  test("removes a list cut inside its own heading", () => {
    const rationale = "r".repeat(MAX_PIPELINE_SESSION_VERIFICATION_FEEDBACK_LENGTH - 10);
    const feedback = bounded(`${rationale}${suffix}`);
    expect(feedback.slice(rationale.length, -1)).toBe("\n\nUnmet a");
    expect(verificationReason(feedback, suffix)).toBe(rationale);
  });

  test("keeps free text that only resembles the list", () => {
    const prose = "Focus is lost.\n\nUnmet acceptance criteria:\n- criterion-1: my own words";
    expect(verificationReason(prose, suffix)).toBe(prose);
    // A bounded copy whose tail is not the generated list is kept too.
    const long = bounded(`${"p".repeat(20_000)}\n\nUnmet acceptance criteria:\n- mine`);
    expect(verificationReason(long, suffix)).toBe(long);
  });
});

describe("PipelineVerificationReport", () => {
  test("an older round's truncated feedback shows only its rationale, each failure once", () => {
    const checks = failedChecks(2_000);
    const full = `Focus is lost.${unmetCriteriaFeedback(criteria, checks)}`;
    expect(full.length).toBeGreaterThan(MAX_PIPELINE_SESSION_VERIFICATION_FEEDBACK_LENGTH);
    const report = renderReport({ result: "fail", feedback: bounded(full), checks });
    expect(reasonText(report)).toBe("Focus is lost.");
    for (const { text } of criteria) {
      expect(report.textContent!.split(text)).toHaveLength(2);
    }
  });

  test("keeps the list in the reason when a failure is not one of the ticket's criteria", () => {
    const checks: PipelineCriterionResult[] = [
      { id: "criterion-1", status: "passed", evidence: "Fine." },
      { id: "retired", status: "failed", evidence: "Still broken." },
    ];
    const feedback = `Mostly done.${unmetCriteriaFeedback(criteria, checks)}`;
    const report = renderReport({ result: "fail", feedback, checks });
    expect(reasonText(report)).toContain("retired");
    expect(reasonText(report)).toContain("Still broken.");
  });

  test("Find's text for the report is the text of its marked elements", () => {
    const checks: PipelineCriterionResult[] = [
      { id: "criterion-1", status: "passed", evidence: "Ran `bun test` in **apps/web**." },
      { id: "criterion-2", status: "failed", evidence: "No ring." },
    ];
    const report: VerificationReport = {
      result: "fail",
      feedback: `**Focus** is lost in \`Dialog.tsx\`.\n\n- First point\n- Second _point_${unmetCriteriaFeedback(criteria, checks)}`,
      checks,
    };
    const article = renderReport(report);
    const marked = Array.from(
      article.querySelectorAll<HTMLElement>("[data-agent-chat-search-content]"),
    ).map((element) => element.textContent);
    expect(marked[0]).toBe("Verification failed");
    expect(marked[1]).toBe("Focus is lost in Dialog.tsx.First pointSecond point");
    expect(verificationReportSearchText(report, snapshot)).toBe(marked.join("\n"));
  });
});

describe("sessionVerificationReport", () => {
  const verify = (sessionKey: string, extra: Partial<PipelineSession> = {}): PipelineSession => ({
    phase: "verify",
    iteration: 0,
    sessionKey,
    sdkSessionId: `${sessionKey}-session`,
    status: "idle",
    startedAt: "2026-07-29T00:00:00.000Z",
    label: "Verification Session",
    messages: [],
    ...extra,
  });
  const rework: PipelineSession = { ...verify("rework"), phase: "rework", iteration: 1 };
  const legacy = (second: PipelineSession, extra: Partial<BuildPipeline>): BuildPipeline =>
    ({
      phase: "paused",
      currentSessionIndex: 2,
      verificationResult: "fail",
      verificationFeedback: "Round one failed.",
      sessions: [verify("first"), rework, second],
      ...extra,
    }) as BuildPipeline;

  test.each([
    { name: "errored", status: "error" as const, phase: "failed" as const },
    { name: "paused", status: "idle" as const, phase: "paused" as const },
  ])("a legacy $name retry does not inherit the previous round's verdict", (state) => {
    const second = verify("second", { iteration: 1, status: state.status });
    expect(sessionVerificationReport(legacy(second, { phase: state.phase }), second)).toBe(
      undefined,
    );
  });

  test("a legacy Verify the pipeline finished with or advanced past owns its verdict", () => {
    const second = verify("second", { iteration: 1 });
    const expected: VerificationReport = {
      result: "fail",
      feedback: "Round one failed.",
      checks: [],
    };
    expect(sessionVerificationReport(legacy(second, { phase: "failed" }), second)).toEqual(
      expected,
    );
    const advanced = legacy(second, { phase: "complete", currentSessionIndex: 3 });
    advanced.sessions.push({ ...verify("pr"), phase: "pr" });
    expect(sessionVerificationReport(advanced, second)).toEqual(expected);
  });

  test("an accepted current Verify and a session's own verdict still report", () => {
    const accepted = verify("second", { structuredResultStatus: "accepted" });
    expect(sessionVerificationReport(legacy(accepted, {}), accepted)?.result).toBe("fail");
    const own = verify("second", { status: "error", verificationResult: "pass" });
    expect(sessionVerificationReport(legacy(own, {}), own)?.result).toBe("pass");
  });
});
