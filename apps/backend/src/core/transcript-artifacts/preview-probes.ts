/**
 * Declarative interaction probes, executed by application-owned Playwright
 * code inside the isolated preview worker.
 *
 * A probe names one element by a validated `data-artifact-test` identifier;
 * there is no selector, script or expression input. Steps run in order, record
 * bounded observed values, and stop at the first failure; later steps are
 * reported as `skipped`. Each step has a limit in time the page could use
 * (preview-step-clock.ts) and must also fit the preview's whole time limit.
 */
import type { Locator, Page } from "playwright-core";

import { INTERACTIVE_HTML_POLICY } from "@orkestrator/protocol/rich-content-policy";
import type {
  ArtifactDiagnostic,
  ArtifactProbeResultV1,
  ArtifactProbeV1,
} from "@orkestrator/protocol/transcript-artifacts";

import {
  StepEnded,
  rendererSeconds,
  runWithinStep,
  type StepLimits,
} from "./preview-step-clock.js";

const OBSERVED_TEXT_LIMIT = 200;
/** How long a page that answers may take to say how a control looks once a step was given up on. */
const CONTROL_CHECK_MS = 2_000;

type WaitVisibleProbe = Extract<ArtifactProbeV1, { op: "wait-visible" }>;

export interface ProbeRunOutcome {
  results: ArtifactProbeResultV1[];
  diagnostics: ArtifactDiagnostic[];
  passed: boolean;
  /** The failed step ran into the preview's whole time limit: nothing was found wrong with the page. */
  outOfTime: boolean;
}

class ProbeFailure extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly observed?: string | number,
  ) {
    super(message);
  }
}

export function describeProbe(probe: Pick<ArtifactProbeV1, "op" | "target">): string {
  return `${probe.op} on "${probe.target}"`;
}

function boundedText(value: string): string {
  return value.length > OBSERVED_TEXT_LIMIT ? `${value.slice(0, OBSERVED_TEXT_LIMIT)}…` : value;
}

/** Parse the first finite number in a visible text, tolerating grouping commas. */
export function parseVisibleNumber(text: string): number | null {
  const match = /[-+]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?:[eE][-+]?\d+)?|[-+]?\.\d+/.exec(text);
  if (!match) return null;
  const value = Number(match[0].replace(/,/g, ""));
  return Number.isFinite(value) ? value : null;
}

/** Visible value of a control or element: input value for form controls, else rendered text. */
async function readValue(page: Page, target: string, timeout: number): Promise<string> {
  const locator = page.locator(`[data-artifact-test="${target}"]`);
  return locator.evaluate(
    (element) => {
      if (
        element instanceof HTMLInputElement ||
        element instanceof HTMLTextAreaElement ||
        element instanceof HTMLSelectElement
      ) {
        return element.value;
      }
      if (element instanceof HTMLOutputElement) return element.value || (element.textContent ?? "");
      return element instanceof HTMLElement ? element.innerText : (element.textContent ?? "");
    },
    undefined,
    { timeout },
  );
}

async function uniqueTarget(page: Page, target: string) {
  if (!INTERACTIVE_HTML_POLICY.probeTargetPattern.test(target)) {
    throw new ProbeFailure(
      "invalid_target",
      `Target "${target.slice(0, 64)}" is not a valid data-artifact-test id`,
    );
  }
  const locator = page.locator(`[data-artifact-test="${target}"]`);
  const count = await locator.count();
  if (count === 0)
    throw new ProbeFailure("target_not_found", `No element has data-artifact-test="${target}"`);
  if (count > 1)
    throw new ProbeFailure(
      "target_not_unique",
      `${count} elements have data-artifact-test="${target}"`,
    );
  return locator;
}

/** How long `wait-visible` waits for its element: what the probe asks for, within the step limit. */
function visibleLimit(probe: WaitVisibleProbe, stepMs: number): number {
  return Math.min(
    stepMs,
    Math.max(0, probe.timeoutMs ?? INTERACTIVE_HTML_POLICY.defaultWaitVisibleMs),
  );
}

/** The answer, or null when it does not come in time. */
async function answerWithin<T>(answer: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), Math.max(1, ms));
  });
  try {
    return await Promise.race([answer, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Waits for the element of a `wait-visible` step. Only this wait has the time
 * the probe asked for; what the step checks afterwards has the step's limit.
 */
async function waitVisible(
  page: Page,
  probe: WaitVisibleProbe,
  limits: StepLimits,
  lookMs: () => number,
): Promise<void> {
  if (!INTERACTIVE_HTML_POLICY.probeTargetPattern.test(probe.target)) {
    throw new ProbeFailure("invalid_target", "Invalid target");
  }
  const element = page.locator(`[data-artifact-test="${probe.target}"]`).first();
  try {
    await runWithinStep(page, limits, (signal) =>
      element.waitFor({ state: "visible", timeout: limits.hardMs, signal }),
    );
  } catch (error) {
    if (!(error instanceof StepEnded) || error.reason !== "unfinished") throw error;
    // The driver looks at intervals, so the element may have shown since its last look.
    const shown = element.isVisible().catch(() => false);
    if (await answerWithin(shown, lookMs())) return;
    throw new ProbeFailure(
      "not_visible",
      `data-artifact-test="${probe.target}" was not visible within ${limits.limitMs} ms`,
    );
  }
}

/**
 * Driver waits are bounded by `timeout`, the whole time left; the step's own
 * limit is the clock's, which aborts `signal` when the step is given up on.
 */
async function runStep(
  page: Page,
  probe: ArtifactProbeV1,
  { timeout, signal }: { timeout: number; signal: AbortSignal },
): Promise<string | number | undefined> {
  switch (probe.op) {
    case "wait-visible": {
      // `waitVisible` has seen the element.
      const count = await page.locator(`[data-artifact-test="${probe.target}"]`).count();
      if (count > 1)
        throw new ProbeFailure(
          "target_not_unique",
          `${count} elements have data-artifact-test="${probe.target}"`,
        );
      return undefined;
    }
    case "click": {
      const locator = await uniqueTarget(page, probe.target);
      await locator.click({ timeout, signal, noWaitAfter: true });
      return undefined;
    }
    case "fill": {
      const locator = await uniqueTarget(page, probe.target);
      const text = probe.text.slice(0, INTERACTIVE_HTML_POLICY.maxProbeTextCharacters);
      await locator.fill(text, { timeout, signal, noWaitAfter: true });
      return boundedText(await readValue(page, probe.target, timeout));
    }
    case "set-number": {
      if (!Number.isFinite(probe.value))
        throw new ProbeFailure("invalid_value", "set-number requires a finite value");
      const locator = await uniqueTarget(page, probe.target);
      const type = await locator.evaluate(
        (element) =>
          element instanceof HTMLInputElement ? element.type : element.tagName.toLowerCase(),
        undefined,
        { timeout },
      );
      if (type !== "number" && type !== "range") {
        throw new ProbeFailure(
          "not_numeric_control",
          `data-artifact-test="${probe.target}" is a ${type}, not a number or range input`,
        );
      }
      await locator.fill(String(probe.value), { timeout, signal, noWaitAfter: true });
      const observed = await readValue(page, probe.target, timeout);
      const value = Number(observed);
      if (!Number.isFinite(value) || value !== probe.value) {
        throw new ProbeFailure(
          "value_rejected",
          `The control kept ${boundedText(observed)} instead of ${probe.value}`,
          boundedText(observed),
        );
      }
      return value;
    }
    case "expect-text": {
      await uniqueTarget(page, probe.target);
      const observed = (await readValue(page, probe.target, timeout)).trim();
      if (observed !== probe.equals.trim()) {
        throw new ProbeFailure(
          "expectation_failed",
          `Expected text ${JSON.stringify(boundedText(probe.equals))}, observed ${JSON.stringify(boundedText(observed))}`,
          boundedText(observed),
        );
      }
      return boundedText(observed);
    }
    case "expect-number": {
      await uniqueTarget(page, probe.target);
      const text = await readValue(page, probe.target, timeout);
      const observed = parseVisibleNumber(text);
      if (observed === null) {
        throw new ProbeFailure(
          "not_a_number",
          `Expected a number, observed ${JSON.stringify(boundedText(text.trim()))}`,
          boundedText(text.trim()),
        );
      }
      const tolerance = probe.tolerance ?? 0;
      if (!(Math.abs(observed - probe.equals) <= tolerance)) {
        throw new ProbeFailure(
          "expectation_failed",
          `Expected ${probe.equals}${tolerance ? ` ± ${tolerance}` : ""}, observed ${observed}`,
          observed,
        );
      }
      return observed;
    }
  }
}

/** What keeps a control of a page that answers from being used, when the page can say. */
async function controlProblem(page: Page, probe: ArtifactProbeV1): Promise<string> {
  const control: Locator = page.locator(`[data-artifact-test="${probe.target}"]`).first();
  const timeout = CONTROL_CHECK_MS;
  const check = async (ask: Promise<boolean>) => ask.catch(() => true);
  if (!(await check(control.isVisible()))) return "the element is not visible";
  if (!(await check(control.isEnabled({ timeout })))) return "the element is disabled";
  if (
    (probe.op === "fill" || probe.op === "set-number") &&
    !(await check(control.isEditable({ timeout })))
  )
    return "the element is read-only";
  return "something may cover the element, or it may keep moving";
}

/** Says whether the page or the time it was given is the reason a step was ended. */
async function endedFailure(
  page: Page,
  probe: ArtifactProbeV1,
  ended: StepEnded,
  limitMs: number,
  waitedMs: number,
  lookMs: () => number,
): Promise<ProbeFailure> {
  switch (ended.reason) {
    case "out-of-time":
      return new ProbeFailure(
        "out_of_time",
        `The preview reached its whole time limit after this step had waited ${waitedMs} ms. The browser did not get far enough to tell whether the page works: this machine may be too busy, or the page may be blocked`,
      );
    case "page-busy":
      return new ProbeFailure(
        "step_timeout",
        `The page stopped responding: its own script kept running for ${limitMs} ms of processor time`,
      );
    case "unfinished": {
      const what = `The page was responding, but the ${probe.op} action could not be performed within ${limitMs} ms`;
      // Its element was visible, so the control is not what held the step up.
      if (probe.op === "wait-visible") return new ProbeFailure("action_failed", what);
      const problem = await answerWithin(controlProblem(page, probe), lookMs());
      return new ProbeFailure("action_failed", problem ? `${what} (${problem})` : what);
    }
  }
}

export interface ProbeRunOptions {
  /** Limit per step, in time the page could use. */
  stepMs: number;
  /** Wall-clock time left for steps within the preview's whole time limit. */
  remainingMs: () => number;
  /** Called as each step starts, so a worker ended from outside can still name it. */
  onStart?: (index: number) => void;
  /** Runs after each step, as part of it and under the same limits. */
  onStep?: () => Promise<void>;
}

export async function runProbes(
  page: Page,
  probes: readonly ArtifactProbeV1[],
  options: ProbeRunOptions,
): Promise<ProbeRunOutcome> {
  const results: ArtifactProbeResultV1[] = [];
  const diagnostics: ArtifactDiagnostic[] = [];
  const steps = probes.slice(0, INTERACTIVE_HTML_POLICY.maxProbeSteps);
  const stepMs = Math.min(options.stepMs, INTERACTIVE_HTML_POLICY.maxProbeStepMs);
  const seconds = rendererSeconds(page);
  const hardMs = () => Math.max(1, Math.ceil(options.remainingMs()));
  const lookMs = () => Math.min(CONTROL_CHECK_MS, hardMs());
  let failed = false;
  let outOfTime = false;
  for (const [index, probe] of steps.entries()) {
    const base = { index, op: probe.op, target: String(probe.target).slice(0, 64) };
    if (failed) {
      results.push({ ...base, status: "skipped" });
      continue;
    }
    options.onStart?.(index);
    let limitMs = probe.op === "wait-visible" ? visibleLimit(probe, stepMs) : stepMs;
    const started = Date.now();
    try {
      if (probe.op === "wait-visible") {
        await waitVisible(page, probe, { limitMs, hardMs: hardMs(), seconds }, lookMs);
        limitMs = stepMs;
      }
      const timeout = hardMs();
      const limits = { limitMs, hardMs: timeout, seconds };
      const observed = await runWithinStep(page, limits, async (signal) => {
        const value = await runStep(page, probe, { timeout, signal });
        await options.onStep?.();
        return value;
      });
      results.push({ ...base, status: "passed", ...(observed === undefined ? {} : { observed }) });
    } catch (error) {
      failed = true;
      // The driver's own wait has the whole limit too, and may notice it first.
      const ended =
        error instanceof Error && error.name === "TimeoutError"
          ? new StepEnded("out-of-time")
          : error;
      if (ended instanceof StepEnded) outOfTime = ended.reason === "out-of-time";
      const failure =
        ended instanceof ProbeFailure
          ? ended
          : ended instanceof StepEnded
            ? await endedFailure(page, probe, ended, limitMs, Date.now() - started, lookMs)
            : new ProbeFailure(
                "action_failed",
                `The ${probe.op} action could not be performed (${firstLine(ended)})`,
              );
      results.push({
        ...base,
        status: "failed",
        errorCode: failure.code,
        ...(failure.observed === undefined ? {} : { observed: failure.observed }),
      });
      diagnostics.push({
        severity: "error",
        code: `probe_${failure.code}`,
        message: `Probe ${index} (${describeProbe(probe)}): ${failure.message}`.slice(0, 1_000),
        location: `probes[${index}]`,
      });
    }
  }
  return { results, diagnostics, passed: !failed, outOfTime };
}

/** First line of a driver error, bounded; it is author-facing diagnostics, never logged. */
function firstLine(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return (message.split("\n")[0] ?? "").replace(/\s+/g, " ").slice(0, 200);
}
