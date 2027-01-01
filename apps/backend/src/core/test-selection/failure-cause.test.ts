import { describe, expect, test } from "bun:test";
import type { ValidationCheckCause } from "@orkestrator/protocol/validation-failure-triage";
import { causeOfCheck, causeOfFailures, type TestVerdict } from "./failure-cause.js";

const verdict = (is: TestVerdict["verdict"], ...reasons: TestVerdict["reasons"]): TestVerdict => ({
  file: "src/a.test.ts",
  name: `${is} test`,
  outcome: "failed",
  verdict: is,
  reasons,
});

describe("the cause of a failed test", () => {
  test("is as bad as the worst of them", () => {
    const broken = verdict("unrelated", "failed-on-merge-base");
    expect(causeOfFailures([broken])).toEqual({ verdict: "unrelated", alreadyBroken: true });
    expect(causeOfFailures([broken, verdict("related", "imports-changed-code")])).toEqual({
      verdict: "related",
    });
  });

  test("says what was tried where it stays unclear, with the most telling reason", () => {
    const indirect = verdict("undetermined", "reaches-changed-file-indirectly");
    const load = verdict("undetermined", "passed-on-merge-base");
    expect(causeOfFailures([indirect]).causeTried).toEndWith(
      "A failing test reaches a changed file only through many others.",
    );
    expect(causeOfFailures([indirect, load]).causeTried).toContain("passes on the target branch");
    expect(causeOfFailures([]).causeTried).toStartWith("Its output was searched for failing tests");
  });
});

describe("the cause of a failed check", () => {
  const unnamed = causeOfFailures([]);
  const check = (cause: ValidationCheckCause["cause"]): ValidationCheckCause => ({
    cause,
    tried: "It was repeated.",
    error: "src/a.ts:1: bad",
  });

  test("becomes the entry's verdict, with the words behind it", () => {
    expect(causeOfCheck(check("change"), unnamed, "Exit code 1.")).toEqual({
      verdict: "related",
      detail: "Exit code 1. It was repeated. The error: src/a.ts:1: bad",
    });
    expect(causeOfCheck(check("target"), unnamed, "Exit code 1")).toEqual({
      verdict: "unrelated",
      alreadyBroken: true,
      detail: "Exit code 1. It was repeated. The error: src/a.ts:1: bad",
    });
    // What was tried has its own place where the cause stays unclear.
    expect(causeOfCheck(check("unclear"), unnamed, "Exit code 1.")).toEqual({
      verdict: "undetermined",
      causeTried: "It was repeated.",
      detail: "Exit code 1. The error: src/a.ts:1: bad",
    });
  });

  test("leaves the word to the tests it ran where they know more", () => {
    const related = { verdict: "related" as const };
    const unrelated = { verdict: "unrelated" as const };
    expect(causeOfCheck(check("target"), related, "Exit code 1.")).toBeUndefined();
    expect(causeOfCheck(check("unclear"), unrelated, "Exit code 1.")).toBeUndefined();
    expect(causeOfCheck(check("change"), unrelated, "Exit code 1.")?.verdict).toBe("related");
    expect(causeOfCheck(undefined, unnamed, "Exit code 1.")).toBeUndefined();
  });
});
