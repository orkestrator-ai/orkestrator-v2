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
  /** Where the failure was raised: the first line of its stack in the report. */
  failureLocation?: SourceLocation;
}

/** A position in a source file, counted from 1; `file` is relative to the suite's directory. */
export interface SourceLocation {
  file: string;
  line: number;
  column: number;
}

export const testLabel = (chain: readonly string[]) => chain.join(" > ");

/** The first stack line after the message in a failure's text. */
function raisedAt(text: string, message: string): SourceLocation | undefined {
  const start = text.indexOf(message);
  const stack = start === -1 ? text : text.slice(start + message.length);
  const found = /^\s+at (?:.* \()?(.+?):(\d+):(\d+)\)?$/m.exec(stack);
  return found ? { file: found[1]!, line: Number(found[2]), column: Number(found[3]) } : undefined;
}

/** The report's tests, with the `describe` nesting its elements carry. */
export function parseJunitTests(xml: string): ReportedTest[] {
  const tests: ReportedTest[] = [];
  const suites: string[] = [];
  let current: ReportedTest | undefined;
  const attribute = (attributes: string, name: string) => {
    const value = new RegExp(`\\s${name}="([^"]*)"`).exec(attributes)?.[1];
    return value === undefined ? undefined : decodeXml(value);
  };
  const tag = /<(\/?)(testsuite|testcase|failure|error|skipped)\b([^>]*?)(\/?)>([^<]*)/g;
  for (const [, closing, element, attributes = "", selfClosing, text = ""] of xml.matchAll(tag)) {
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
      const location = raisedAt(decodeXml(text), current.failureMessage);
      if (location) current.failureLocation = location;
    }
  }
  return tests;
}

/**
 * What Bun matches a `-t` pattern against: the names joined by spaces. Two
 * different chains can share it, as `group > adds` and `group adds` do.
 */
export const filterKey = (chain: readonly string[]) => chain.join(" ");

/** A `-t` pattern that runs the tests with exactly this chain's {@link filterKey}. */
export function exactTestPattern(chain: readonly string[]): string {
  return `^${filterKey(chain).replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}$`;
}

/** A `-t` pattern that matches no test, so a run only lists what the file holds. */
export const LIST_ONLY_PATTERN = "^(?!)$";

/**
 * The tests a name given on the command line can mean: a full name
 * (`outer > inner > name`, or joined by spaces), else a test's own name.
 */
export function matchTestName(tests: readonly ReportedTest[], name: string): ReportedTest[] {
  const full = tests.filter(({ chain }) => testLabel(chain) === name || filterKey(chain) === name);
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
  /** The run's source from a reported position to the end of its line, if readable. */
  sourceAt: (location: SourceLocation) => string | undefined;
}

const MISSING_CODE =
  /Cannot find (?:module|package)|Module not found|Export named .* not found in module/;
/** How Bun continues an expectation's message after the author's own text. */
const CUSTOM_MESSAGE_EXPECTATION = /\n\n(?:[-+] )?(?:Expected|Received|Error name:|Thrown)/;
/** The matcher in the first line of an expectation's message without an author's text. */
const MATCHER_HEADER = /^expect\(received\)(?:\.\w+)*?\.(\w+)\(/;
/** A call of a matcher, at the position Bun reports for its failure. */
const MATCHER_CALL = /^(to[A-Z]\w*)\s*[(<]/;
/** Where `toThrow` starts to describe the error it caught. */
const CAUGHT_ERROR = /^(?:Thrown value|Error message|Received message): /m;
/** An error object, not text, as the received value. */
const RECEIVED_ERROR = /^Received: error: (.*)$/m;
/** `node:assert` messages about an error it caught. */
const ASSERT_CAUGHT_ERROR =
  /^(?:Got unwanted (?:exception|rejection)|ifError got unwanted exception)|Input:\n\n"(?:Resolve|Build)Message: /;

/**
 * Whether an expectation failed because the code it called lacks a module or an
 * export. Only the part of the message that describes a caught error counts:
 * the same words in a compared value can be the bug's symptom.
 */
function caughtMissingCode(message: string, matcher: string | undefined): boolean {
  if (ASSERT_CAUGHT_ERROR.test(message)) return MISSING_CODE.test(message);
  if (matcher?.startsWith("toThrow")) {
    const caught = CAUGHT_ERROR.exec(message);
    return caught !== null && MISSING_CODE.test(message.slice(caught.index));
  }
  return MISSING_CODE.test(RECEIVED_ERROR.exec(message)?.[1] ?? "");
}

/**
 * Whether a failure is a failed expectation. Bun's report types those
 * `AssertionError` (also `node:assert`'s) or `UnreachableError`, except for
 * `expect(value, "message")`, which it reports as a plain `Error` whose
 * message goes on with the expected and received values. Any code can throw an
 * `Error` that reads the same, so that one counts only when `raisedBy`, the
 * source at the position it was raised, is a matcher call. Bun reports no
 * position for a matcher in tail position (`() => expect(1, "m").toBe(2)`), so
 * that one does not count either.
 */
export function isFailedExpectation(type: string, message: string, raisedBy = ""): boolean {
  // A `test.failing` that passed: its check did not fail.
  if (message.startsWith("test marked with .failing()")) return false;
  const calledMatcher = MATCHER_CALL.exec(raisedBy)?.[1];
  const failed =
    type === "AssertionError" ||
    type === "UnreachableError" ||
    (type === "Error" && calledMatcher !== undefined && CUSTOM_MESSAGE_EXPECTATION.test(message));
  return failed && !caughtMissingCode(message, MATCHER_HEADER.exec(message)?.[1] ?? calledMatcher);
}

/** How Bun ends the message of `.resolves` on a rejected promise: without the reason. */
const UNEXPLAINED_REJECTION =
  /\n\nExpected promise that resolves\nReceived promise that rejected: Promise \{ <rejected> \}\n?$/;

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
  const sharing = tests.find(
    (other) =>
      other !== named[0] &&
      other.status !== "skipped" &&
      filterKey(other.chain) === filterKey(chain),
  );
  if (sharing) return couldNotRun(`another test ran with it: ${testLabel(sharing.chain)}`);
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
  const raisedBy = test.failureLocation && run.sourceAt(test.failureLocation);
  if (!isFailedExpectation(failureType, failureMessage, raisedBy)) {
    return {
      kind: "failed-otherwise",
      detail:
        `it stopped on an error, not on a failed expectation: ${describeFailure(test)}` +
        (failureType === "Error" && CUSTOM_MESSAGE_EXPECTATION.test(failureMessage)
          ? ' (if this is expect(value, "message"), remove the message to have it count)'
          : ""),
    };
  }
  // The reason can be anything, also a module that only the fix adds.
  if (UNEXPLAINED_REJECTION.test(failureMessage)) {
    return {
      kind: "failed-otherwise",
      detail:
        "a promise it expected to resolve was rejected, and .resolves does not say why; " +
        "expect(async () => …).not.toThrow() does",
    };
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
