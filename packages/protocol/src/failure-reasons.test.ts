import { describe, expect, test } from "bun:test";
import { failureWords } from "./environment-attention.js";
import {
  buildStepReason,
  failureReason,
  isInterruption,
  reviewFailureReason,
} from "./failure-reasons.js";
import { PROVIDER_FAILURE_REASONS } from "./provider-failures.js";

describe("a failure's reason", () => {
  test("a known cause ends the failure's words", () => {
    expect(failureWords("agent", "usage-limit")).toBe("Agent failed: usage limit reached");
    expect(failureWords("agent", "authentication")).toBe("Agent failed: sign-in needed");
    expect(failureWords("agent", "network-problem")).toBe("Agent failed: network problem");
    expect(failureWords("agent", "connection-lost")).toBe(
      "Agent failed: lost connection to the agent",
    );
    expect(failureWords("build-pipeline", "tests-failed")).toBe("Build failed: tests failed");
  });

  test("a build names the step it stopped in", () => {
    expect(failureWords("build-pipeline", buildStepReason("waiting-for-setup", {}))).toBe(
      "Build failed during setup",
    );
    expect(failureWords("build-pipeline", buildStepReason("reviewing", {}))).toBe(
      "Build failed in the Review step",
    );
    // One phase, two steps: it prepares the review, or runs the tests after the fixes.
    expect(failureWords("build-pipeline", buildStepReason("preparing-package", {}))).toBe(
      "Build failed in the Review step",
    );
    expect(
      failureWords(
        "build-pipeline",
        buildStepReason("preparing-package", { testOrder: "after-fixes" }),
      ),
    ).toBe("Build failed in the Test step");
  });

  test("a review names itself, whatever source its record can carry", () => {
    expect(failureWords("unknown", reviewFailureReason())).toBe("Review failed");
    expect(failureWords("unknown", reviewFailureReason("tests-failed"))).toBe(
      "Review failed: tests failed",
    );
  });

  test("interrupted work is not called a failure", () => {
    expect(failureWords("agent", "interrupted-update")).toBe("Interrupted by an app update");
    expect(failureWords("agent", "interrupted-restart")).toBe("Interrupted by a restart");
    expect(isInterruption("interrupted-update")).toBe(true);
    expect(isInterruption("connection-lost")).toBe(false);
    expect(isInterruption(undefined)).toBe(false);
  });

  test("every classified provider failure but the unnamed one has words", () => {
    for (const reason of PROVIDER_FAILURE_REASONS) {
      const words = failureWords("agent", reason);
      if (reason === "turn-failed") expect(words).toBe("Agent failed");
      else expect(words).toStartWith("Agent failed: ");
    }
  });

  test("anything that is not on the list, a newer code or text, is no reason", () => {
    for (const value of [
      undefined,
      null,
      7,
      "",
      "a-newer-code",
      "review:",
      "review:step-setup",
      "review:/home/someone/secret",
      "toString",
      "Error: 401 for sk-secret in /home/someone",
    ]) {
      expect(failureReason(value)).toBeUndefined();
      expect(failureWords("agent", value)).toBe("Agent failed");
    }
  });
});
