import path from "node:path";
import type { TestCase, TestResult, TestStep } from "@playwright/test/reporter";

/** The fields of a step this report reads, at every depth. */
type Step = Pick<
  TestStep,
  "title" | "category" | "startTime" | "duration" | "location" | "error"
> & { steps: readonly Step[] };
type Result = Pick<TestResult, "status" | "startTime" | "duration"> & { steps: readonly Step[] };

const LONGEST_STEPS = 5;
/** At most this many failed or unfinished steps are named for the set-up, and for the clean-up. */
const HOOK_FAULTS = 5;
/** The case is said to have waited outside Playwright once no step covers this long. */
const SILENT_MS = 5_000;
/** The suite's own answers to the page's requests, which run beside the case's steps. */
const ROUTE_ANSWER = /^(?:fulfill|continue|abort|fallback)\b.*request/i;

/** Steps that only hold others. An action's own steps, such as the tries of a poll, are not named. */
const HOLDS_STEPS = new Set(["hook", "fixture", "test.step"]);

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

/**
 * The step's action without its arguments: a title can hold a one-shot login
 * link or text a case typed, and this report goes to the log unredacted.
 */
function action(step: Step): string {
  // A fixture's title quotes only its name in the suite's code.
  if (step.category === "fixture") return step.title.slice(0, 60);
  const words = /^[^"'`(/:=]*/.exec(step.title)?.[0].trim();
  return (words || step.category).slice(0, 60);
}

function describe(step: Step): string {
  const { location } = step;
  return location
    ? `${action(step)} (${path.basename(location.file)}:${location.line})`
    : action(step);
}

type Fault = { step: Step; end: number };

/**
 * The innermost steps of a hook that failed or never ended, each with the time
 * it ran until: a step that never ended ran for as long as the one around it.
 */
function hookFaults(step: Step, endOf: (step: Step, limit: number) => number, limit: number) {
  const faults: Fault[] = [];
  const visit = (current: Step, currentLimit: number): boolean => {
    if (!current.error && current.duration >= 0) return false;
    if (ROUTE_ANSWER.test(current.title)) return false;
    const end = endOf(current, currentLimit);
    const inner = HOLDS_STEPS.has(current.category)
      ? current.steps.filter((child) => visit(child, end))
      : [];
    if (inner.length === 0) faults.push({ step: current, end });
    return true;
  };
  visit(step, limit);
  return faults;
}

/**
 * Where a failed case spent its time: the step it was in, its longest steps, what
 * the suite's routes cost, and which step of its set-up or clean-up failed or
 * never ended. Playwright's "Test timeout exceeded" names the step that happened
 * to be running, not the ones that used the time up, and names none when the case
 * waited for a promise of its own (flake 10848). This needs no trace, so it is
 * there when the trace was too large to keep.
 */
export function stepTimesReport(test: Pick<TestCase, "title">, result: Result): string | null {
  if (result.status === "passed" || result.status === "skipped") return null;
  const began = result.startTime.getTime();
  const at = (step: Step) => step.startTime.getTime() - began;
  const endOf = (step: Step, limit: number) =>
    step.duration < 0 ? Math.max(at(step), limit) : at(step) + step.duration;
  const hooks = result.steps.filter((step) => step.category === "hook");
  const before = hooks.find((step) => step.title === "Before Hooks");
  const after = hooks.find((step) => step.title === "After Hooks");
  const bodyEnd = after ? at(after) : result.duration;
  const bodyStart = before ? endOf(before, bodyEnd) : 0;
  const lasted = (step: Step) => endOf(step, bodyEnd) - at(step);
  const all = result.steps.filter((step) => step.category !== "hook");
  const answers = all.filter((step) => ROUTE_ANSWER.test(step.title));
  const body = all.filter((step) => !ROUTE_ANSWER.test(step.title));

  const lines = [
    `Where the time went in "${test.title}" (${result.status} after ${seconds(result.duration)}):`,
  ];
  const last = body.toSorted((a, b) => at(a) + lasted(a) - (at(b) + lasted(b))).at(-1);
  const silent = bodyEnd - (last ? endOf(last, bodyEnd) : bodyStart);
  if (silent >= SILENT_MS) {
    lines.push(
      `  no step ran for the last ${seconds(silent)}: the case waited for something Playwright does not record${last ? `, after ${describe(last)}` : ""}`,
    );
  } else if (last) {
    lines.push(
      `  last step: ${describe(last)}, from ${seconds(at(last))} for ${seconds(lasted(last))}`,
    );
  }
  for (const hook of hooks) {
    const phase = hook === before ? "set-up" : "clean-up";
    const limit = hook === before ? bodyEnd : result.duration;
    for (const { step, end } of hookFaults(hook, endOf, limit).slice(-HOOK_FAULTS))
      lines.push(
        `  ${step.duration < 0 ? "never ended" : "failed"} in the ${phase}: ${describe(step)}, from ${seconds(at(step))} for ${seconds(end - at(step))}`,
      );
  }
  for (const step of body.toSorted((a, b) => lasted(b) - lasted(a)).slice(0, LONGEST_STEPS))
    lines.push(`  ${seconds(lasted(step))}: ${describe(step)}`);
  if (answers.length > 0)
    lines.push(
      `  ${answers.length} requests answered by the suite's routes, ${seconds(answers.reduce((sum, step) => sum + lasted(step), 0))} in total`,
    );
  if (after)
    lines.push(`  ${seconds(endOf(after, result.duration) - at(after))}: clean-up after the case`);
  return lines.join("\n");
}
