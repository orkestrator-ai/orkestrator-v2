/**
 * What one `bun test` run says about one named test, and what the runs on the
 * old and the fixed code prove together (`test-prove.ts`). Pure functions over
 * Bun's JUnit report.
 */
import { decodeXml } from "./test-files";

/** One test in Bun's report. */
export interface ReportedTest {
  /** The names of its `describe` blocks, outermost first, then its own. */
  chain: string[];
  status: "passed" | "failed" | "skipped";
  /** Bun's error class name: `AssertionError`, `TimeoutError`, `TypeError`… */
  failureType?: string;
  failureMessage?: string;
}

export const testLabel = (chain: readonly string[]) => chain.join(" > ");

/** The report's tests, with the `describe` nesting its elements carry. */
export function parseJunitTests(xml: string): ReportedTest[] {
  const tests: ReportedTest[] = [];
  const suites: string[] = [];
  let current: ReportedTest | undefined;
  const attribute = (attributes: string, name: string) => {
    const value = new RegExp(`\\s${name}="([^"]*)"`).exec(attributes)?.[1];
    return value === undefined ? undefined : decodeXml(value);
  };
  const tag = /<(\/?)(testsuite|testcase|failure|error|skipped)\b([^>]*?)(\/?)>/g;
  for (const [, closing, element, attributes = "", selfClosing] of xml.matchAll(tag)) {
    if (element === "testsuite") {
      if (closing) suites.pop();
      else if (!selfClosing) suites.push(attribute(attributes, "name") ?? "");
    } else if (closing) {
      if (element === "testcase") current = undefined;
    } else if (element === "testcase") {
      // The outermost suite is the file.
      const chain = [...suites.slice(1), attribute(attributes, "name") ?? ""];
      current = { chain, status: "passed" };
      tests.push(current);
      if (selfClosing) current = undefined;
    } else if (current && element === "skipped") {
      current.status = "skipped";
    } else if (current && current.status !== "failed") {
      current.status = "failed";
      current.failureType = attribute(attributes, "type") ?? "Error";
      current.failureMessage = attribute(attributes, "message") ?? "";
    }
  }
  return tests;
}

/** A `-t` pattern that runs exactly this test: Bun matches the names joined by spaces. */
export function exactTestPattern(chain: readonly string[]): string {
  return `^${chain.join(" ").replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}$`;
}

/** A `-t` pattern that matches no test, so a run only lists what the file holds. */
export const LIST_ONLY_PATTERN = "^(?!)$";

/**
 * The tests a name given on the command line can mean: a full name
 * (`outer > inner > name`, or joined by spaces), else a test's own name.
 */
export function matchTestName(tests: readonly ReportedTest[], name: string): ReportedTest[] {
  const full = tests.filter(({ chain }) => testLabel(chain) === name || chain.join(" ") === name);
  return full.length > 0 ? full : tests.filter(({ chain }) => chain.at(-1) === name);
}

/** What the named test did on one side. */
export type SideOutcome =
  | { kind: "passed" }
  /** An expectation of the test failed: the only failure that shows a bug. */
  | { kind: "failed-check"; detail: string }
  /** The test ran and failed for another reason: it threw, or timed out. */
  | { kind: "failed-otherwise"; detail: string }
  /** The test never ran to an answer. */
  | { kind: "could-not-run"; detail: string };

/** One run of the named test. `report` is undefined when Bun wrote none. */
export interface SideRun {
  status: number | null;
  signal: string | null;
  timedOut: boolean;
  timeoutSeconds: number;
  startError?: string;
  report: string | undefined;
  /** Imports of the test file that exist in the fixed code only. */
  missingImports: () => string[];
}

const MISSING_CODE =
  /Cannot find (?:module|package)|Module not found|Export named .* not found in module/;
/** How Bun continues an expectation's message after the author's own text. */
const CUSTOM_MESSAGE_EXPECTATION = /\n\n(?:[-+] )?(?:Expected|Received|Error name:|Thrown)/;

/**
 * Whether a failure is a failed expectation. Bun's report types those
 * `AssertionError` (also `node:assert`'s) or `UnreachableError`, except for
 * `expect(value, "message")`, which it reports as a plain `Error` whose
 * message goes on with the expected and received values.
 */
export function isFailedExpectation(type: string, message: string): boolean {
  if (MISSING_CODE.test(message)) return false;
  // A `test.failing` that passed: its check did not fail.
  if (message.includes("marked with .failing()")) return false;
  if (type === "AssertionError" || type === "UnreachableError") return true;
  return type === "Error" && CUSTOM_MESSAGE_EXPECTATION.test(message);
}

/** A failure message on one line, bounded. */
export function oneLine(message: string, limit = 300): string {
  const text = Bun.stripANSI(message).replace(/\s+/g, " ").trim().replace(/\.$/, "");
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

function describeFailure({ failureType = "Error", failureMessage = "" }: ReportedTest): string {
  return oneLine(`${failureType}: ${failureMessage}`);
}

export function sideOutcome(run: SideRun, chain: readonly string[]): SideOutcome {
  const couldNotRun = (detail: string): SideOutcome => ({ kind: "could-not-run", detail });
  if (run.startError) return couldNotRun(`the test run did not start: ${run.startError}`);
  if (run.timedOut) return couldNotRun(`the run was stopped after ${run.timeoutSeconds} s`);
  const ending = run.signal ? `signal ${run.signal}` : `exit ${run.status}`;
  // Bun exits 0 or 1 once it has an answer; anything else is a crash.
  if (run.report === undefined || (run.status !== 0 && run.status !== 1)) {
    return couldNotRun(`the test process ended without a usable result (${ending})`);
  }
  const tests = parseJunitTests(run.report);
  const label = testLabel(chain);
  const named = tests.filter((test) => testLabel(test.chain) === label);
  const elsewhere = tests.find((test) => test.status === "failed" && !named.includes(test));
  if (named.length === 0) {
    return couldNotRun(
      elsewhere
        ? `the test file failed before the test could run: ${describeFailure(elsewhere)}`
        : "no test with this name ran",
    );
  }
  if (named.length > 1) return couldNotRun("several tests have this name");
  const test = named[0]!;
  if (test.status === "skipped") return couldNotRun("the test was skipped");
  if (test.status === "passed") {
    if (run.status === 0) return { kind: "passed" };
    return couldNotRun(
      `the test passed but its run failed outside it${elsewhere ? `: ${describeFailure(elsewhere)}` : ` (${ending})`}`,
    );
  }
  const { failureType = "Error", failureMessage = "" } = test;
  if (failureType === "TimeoutError") return { kind: "failed-otherwise", detail: "it timed out" };
  if (!isFailedExpectation(failureType, failureMessage)) {
    return {
      kind: "failed-otherwise",
      detail: `it stopped on an error, not on a failed expectation: ${describeFailure(test)}`,
    };
  }
  // `expect(import("./new")).resolves` hides why the promise was rejected.
  if (failureMessage.includes("promise that rejected")) {
    const missing = run.missingImports();
    if (missing.length > 0) {
      return couldNotRun(`the test imports what this code does not have: ${missing.join(", ")}`);
    }
  }
  return { kind: "failed-check", detail: oneLine(failureMessage) };
}

export type Verdict = "proven" | "not-detecting" | "fix-failed" | "not-proven";

export interface Proof {
  verdict: Verdict;
  /** The sentence reported to the reader. */
  message: string;
}

/** The four results of the ticket's table (docs/development/testing-guide.md). */
export function prove(old: SideOutcome, fixed: SideOutcome): Proof {
  const fixedFails = fixed.kind === "failed-check" || fixed.kind === "failed-otherwise";
  if (old.kind === "could-not-run" || old.kind === "failed-otherwise") {
    const reason =
      old.kind === "could-not-run"
        ? `the test could not run on the old code: ${old.detail}`
        : `the test did not fail its own check on the old code: ${old.detail}`;
    return {
      verdict: "not-proven",
      message:
        `not proven: ${reason}` +
        (fixedFails
          ? ". It also fails on the fixed code, so the fix does not work or the test is wrong"
          : ""),
    };
  }
  if (fixedFails) {
    return {
      verdict: "fix-failed",
      message: `the test fails on the fixed code, so the fix does not work or the test is wrong: ${fixed.detail}`,
    };
  }
  if (fixed.kind === "could-not-run") {
    return {
      verdict: "not-proven",
      message: `not proven: the test could not run on the fixed code: ${fixed.detail}`,
    };
  }
  if (old.kind === "passed") {
    return {
      verdict: "not-detecting",
      message: "the test does not detect the bug: it passes on the old code too",
    };
  }
  return {
    verdict: "proven",
    message: "proven: the test fails its own check on the old code and passes on the fixed code",
  };
}
