import { describe, expect, test } from "bun:test";
import type { BuildPipeline, PipelineFailureContext } from "@orkestrator/protocol/build-pipeline";
import type { ChangeTestState } from "@orkestrator/protocol/change-tests";
import { buildFailureReason, reviewWorkflowFailureReason } from "./workflow-failure-reason.js";

const tests = (status: "failed" | "passed") =>
  ({ items: [{ target: "a.test.ts", status, verdict: "related" }] }) as unknown as ChangeTestState;

function build(
  phase: PipelineFailureContext["phase"],
  error: string,
  extra: Partial<BuildPipeline> & { kind?: PipelineFailureContext["kind"] } = {},
) {
  const { kind = "stage-transition", ...rest } = extra;
  return buildFailureReason({
    phase: "failed",
    error,
    failureContext: { phase, kind },
    ...rest,
  } as BuildPipeline);
}

describe("why a build failed", () => {
  test("the error its step's session reported names the cause", () => {
    expect(build("building", "The claude session failed: You've hit your usage limit")).toBe(
      "usage-limit",
    );
    expect(build("verifying", "The codex session failed: Not logged in")).toBe("authentication");
    expect(
      build(
        "reviewing",
        "The pi session failed: The connection to Pi was lost before this turn finished, so its work stopped partway.",
      ),
    ).toBe("connection-lost");
  });

  test("any other error names the step, never a guess from its text", () => {
    expect(build("building", "The claude session failed: something odd")).toBe("step-build");
    // Not the agent's sign-in, network or limit: git, GitHub, Docker and our own bridge.
    expect(build("creating-pr", "git push: Authentication failed for 'https://…'")).toBe(
      "step-pull-request",
    );
    expect(build("waiting-for-setup", "connect ECONNREFUSED /var/run/docker.sock")).toBe(
      "step-setup",
    );
    expect(
      build("building", "The claude session failed: Claude rejected the prompt (HTTP 401)"),
    ).toBe("step-build");
    expect(
      build("reviewing", "The claude session failed: usage limit reached", {
        kind: "interactive-request",
      }),
    ).toBe("step-review");
  });

  test("the Test step says tests failed only where a result did", () => {
    const error = "Tests still fail or give no result after 5 fix rounds: usage limit.test.ts.";
    const afterFixes = { testOrder: "after-fixes" } as const;
    expect(build("preparing-package", error, { ...afterFixes, changeTests: tests("failed") })).toBe(
      "tests-failed",
    );
    expect(build("preparing-package", error, { ...afterFixes, changeTests: tests("passed") })).toBe(
      "step-tests",
    );
    // A test that fails is not why another step stopped.
    expect(build("creating-pr", "No remote", { ...afterFixes, changeTests: tests("failed") })).toBe(
      "step-pull-request",
    );
  });

  test("a build that did not fail, or an old record without its step, names nothing", () => {
    expect(buildFailureReason({ phase: "failed", error: "usage limit" } as BuildPipeline)).toBe(
      undefined,
    );
    expect(
      buildFailureReason({
        phase: "building",
        failureContext: { phase: "building", kind: "stage-transition" },
      } as BuildPipeline),
    ).toBe(undefined);
  });
});

describe("why a review failed", () => {
  const review = (workflow: Record<string, unknown>) =>
    reviewWorkflowFailureReason(workflow as never);

  test("tests that still fail", () => {
    const testing = { order: "after-fixes", outcome: "blocked" };
    expect(review({ phase: "ready", testing: { ...testing, tests: tests("failed") } })).toBe(
      "review:tests-failed",
    );
    // Stopped by the user, or a list nobody could use: no test is known to fail.
    expect(review({ phase: "ready", testing })).toBe("review");
  });

  test("the cause its own or its fix session reported, else only that it was the review", () => {
    expect(
      review({ phase: "failed", error: "The Opus session failed: You've hit your usage limit" }),
    ).toBe("review:usage-limit");
    expect(
      review({
        phase: "interactive",
        addressFindingsSession: {
          status: "failed",
          error: "The interactive Address Findings session failed: Not logged in",
        },
      }),
    ).toBe("review:authentication");
    expect(review({ phase: "failed", error: "No reviewer finished in /home/someone" })).toBe(
      "review",
    );
  });
});
