/**
 * The in-page probe of the interaction timing harness
 * (docs/development/interaction-timing.md). Installed as an init script, so
 * it adds nothing to the application's own code.
 *
 * `arm(condition)` waits for the next trusted `pointerdown` or `keydown` and
 * takes its own `timeStamp` as the input time, so time the event waited
 * behind other main-thread work counts. A MutationObserver and a per-frame
 * check find rendered candidates. The probe confirms them in a frame and
 * again in an after-frame task.
 * Event Timing adds input delay and the time to the first paint after input
 * handlers when Chromium reports those metrics, which for a synchronous
 * view can be the result itself.
 *
 * The probe reads only whether elements exist, are rendered and end with a
 * fixed fixture string; it returns numbers and never page text.
 */
import type { BrowserContext, Page } from "@playwright/test";

export interface ResultCondition {
  /** CSS selector of the element that shows the result. */
  selector: string;
  /** A matching element's text must contain this fixture string. */
  text?: string;
  /** A matching element's text must end with this fixture string (typed keys). */
  textEndsWith?: string;
  /** A matching element's text must be empty (a composer cleared after a send). */
  empty?: boolean;
  /** The result is that no matching element is rendered (a dialog closed). */
  absent?: boolean;
}

export interface ProbeReading {
  /** The input event's own timestamp, page clock. */
  inputAt: number | null;
  timeOrigin: number;
  /** A condition was already visible when the trusted input arrived. */
  resultBeforeInput: boolean;
  /** Per condition: after the frame that showed it was rendered, page clock. */
  resultAt: Array<number | null>;
  /** Event Timing: input to the first paint after its handlers, when reported. */
  eventDurationMs: number | null;
  /** Event Timing: input to its handlers starting, when reported. */
  inputDelayMs: number | null;
}

declare global {
  interface Window {
    __interactionProbe?: {
      arm(conditions: ResultCondition[], timeoutMs: number, first: boolean): boolean;
      wait(): Promise<ProbeReading>;
      finish(): void;
    };
  }
}

/** Runs in the page; must be self-contained. */
function probeScript() {
  type Condition = {
    selector: string;
    text?: string;
    textEndsWith?: string;
    empty?: boolean;
    absent?: boolean;
  };
  type Reading = {
    inputAt: number | null;
    timeOrigin: number;
    resultBeforeInput: boolean;
    resultAt: Array<number | null>;
    eventDurationMs: number | null;
    inputDelayMs: number | null;
  };
  const eventEntries: PerformanceEventTiming[] = [];
  try {
    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries() as PerformanceEventTiming[]) {
        if (eventEntries.length >= 500) eventEntries.shift();
        eventEntries.push(entry);
      }
    });
    observer.observe({
      type: "event",
      durationThreshold: 16,
      buffered: true,
    } as PerformanceObserverInit);
  } catch {
    // Event Timing is unavailable; the mutation timing stands alone.
  }

  const rendered = (element: Element) =>
    element.isConnected &&
    element.getClientRects().length > 0 &&
    (element.checkVisibility?.({ visibilityProperty: true, opacityProperty: true }) ?? true);

  const holds = (condition: Condition) => {
    const matches = Array.from(document.querySelectorAll(condition.selector)).filter((element) => {
      if (!rendered(element)) return false;
      const text = element.textContent ?? "";
      if (condition.text !== undefined && !text.includes(condition.text)) return false;
      if (condition.textEndsWith !== undefined && !text.trimEnd().endsWith(condition.textEndsWith))
        return false;
      if (condition.empty && text.trim() !== "") return false;
      return true;
    });
    return condition.absent ? matches.length === 0 : matches.length > 0;
  };

  type PendingFrame = { timestamp: number; candidates: Map<number, number> };
  let state: {
    conditions: Condition[];
    timeoutMs: number;
    first: boolean;
    inputAt: number | null;
    resultBeforeInput: boolean;
    inputType: string | null;
    deadline: number;
    resultAt: Array<number | null>;
    frame: number | null;
    observer: MutationObserver | null;
    pendingFrame: PendingFrame | null;
    timer: ReturnType<typeof setTimeout> | null;
    resolve: () => void;
    done: Promise<void>;
    finished: boolean;
  } | null = null;

  const finish = () => {
    if (!state || state.finished) return;
    state.finished = true;
    state.observer?.disconnect();
    if (state.frame !== null) cancelAnimationFrame(state.frame);
    if (state.timer !== null) clearTimeout(state.timer);
    state.resolve();
  };

  const candidatesFor = (current: NonNullable<typeof state>) =>
    current.conditions.flatMap((condition, index) =>
      current.resultAt[index] === null && holds(condition) ? [index] : [],
    );

  const observeFrame = (current: NonNullable<typeof state>, frame: PendingFrame) => {
    const at = performance.now();
    frame.candidates = new Map(candidatesFor(current).map((index) => [index, at]));
  };

  const confirmFrame = (
    current: NonNullable<typeof state>,
    frame: PendingFrame,
    confirmedAt?: number,
  ) => {
    current.pendingFrame = null;
    const stillVisible = confirmedAt === undefined ? null : new Set(candidatesFor(current));
    for (const [index, observedAt] of frame.candidates) {
      const at = confirmedAt ?? observedAt;
      if (at > current.deadline || (stillVisible && !stillVisible.has(index))) continue;
      current.resultAt[index] = at;
      if (current.first) break;
    }
    if (
      current.resultAt.every((value) => value !== null) ||
      (current.first && current.resultAt.some((value) => value !== null))
    )
      finish();
  };

  const poll = (timestamp: number) => {
    const current = state;
    if (!current || current.finished) return;
    current.frame = null;
    if (current.pendingFrame) {
      // The browser advanced to a new frame before the confirmation task.
      // Mutations in the new frame must not erase the completed frame's result.
      confirmFrame(current, current.pendingFrame);
      if (current.finished) return;
    }
    const frame: PendingFrame = { timestamp, candidates: new Map() };
    current.pendingFrame = frame;
    observeFrame(current, frame);
    current.frame = requestAnimationFrame(poll);
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      channel.port1.close();
      channel.port2.close();
      if (state !== current || current.finished || current.pendingFrame !== frame) return;
      confirmFrame(current, frame, performance.now());
    };
    channel.port2.postMessage(null);
  };

  const onMutation = () => {
    const current = state;
    const frame = current?.pendingFrame;
    // The document timeline advances before animation callbacks. Only
    // same-frame mutations can change what we observed in this frame.
    if (frame && document.timeline.currentTime === frame.timestamp) observeFrame(current, frame);
  };

  const onInput = (event: Event) => {
    if (!event.isTrusted || !state || state.finished || state.inputAt !== null) return;
    // A chord's modifier arrives first; the input is the key that completes it.
    if (event instanceof KeyboardEvent && ["Meta", "Control", "Shift", "Alt"].includes(event.key))
      return;
    if (state.conditions.some(holds)) {
      state.resultBeforeInput = true;
      finish();
      return;
    }
    state.inputAt = event.timeStamp;
    state.inputType = event.type;
    state.deadline = event.timeStamp + state.timeoutMs;
    if (state.timer !== null) clearTimeout(state.timer);
    state.timer = setTimeout(finish, Math.max(0, state.deadline - performance.now()));
    state.observer = new MutationObserver(onMutation);
    state.observer.observe(document, {
      subtree: true,
      childList: true,
      attributes: true,
      characterData: true,
    });
    state.frame = requestAnimationFrame(poll);
  };
  window.addEventListener("pointerdown", onInput, { capture: true });
  window.addEventListener("keydown", onInput, { capture: true });

  window.__interactionProbe = {
    arm(conditions: Condition[], timeoutMs: number, first: boolean) {
      finish();
      state = null;
      if (conditions.some(holds)) return true;
      const { promise: done, resolve } = Promise.withResolvers<void>();
      state = {
        conditions,
        timeoutMs,
        first,
        inputAt: null,
        resultBeforeInput: false,
        inputType: null,
        deadline: Infinity,
        resultAt: conditions.map(() => null),
        frame: null,
        observer: null,
        pendingFrame: null,
        timer: null,
        resolve,
        done,
        finished: false,
      };
      return false;
    },
    async wait(): Promise<Reading> {
      const current = state;
      if (!current) throw new Error("the interaction probe is not armed");
      // A missing trusted input still has a bounded wait after the input action.
      if (current.inputAt === null && !current.finished && current.timer === null)
        current.timer = setTimeout(finish, current.timeoutMs);
      await current.done;
      const findEntry = () =>
        eventEntries.find(
          (candidate) =>
            current.inputAt !== null &&
            Math.abs(candidate.startTime - current.inputAt) < 1 &&
            candidate.name === current.inputType,
        );
      let entry = findEntry();
      if (!entry && current.inputAt !== null) {
        // Chromium may deliver Event Timing after the result frame task.
        await new Promise<void>((resolve) => setTimeout(resolve, 64));
        entry = findEntry();
      }
      return {
        inputAt: current.inputAt,
        timeOrigin: performance.timeOrigin,
        resultBeforeInput: current.resultBeforeInput,
        resultAt: [...current.resultAt],
        eventDurationMs: entry ? entry.duration : null,
        inputDelayMs: entry ? entry.processingStart - entry.startTime : null,
      };
    },
    finish,
  };
}

/** Installs the probe in every page the context opens from now on. */
export async function installInteractionProbe(
  context: BrowserContext,
  beforeProbe?: () => void,
): Promise<void> {
  // Playwright does not order separate init scripts. Fixture setup and the
  // probe must run in the same script when the fixture supplies browser APIs.
  await context.addInitScript(
    beforeProbe ? { content: `(${beforeProbe})();(${probeScript})();` } : probeScript,
  );
}

export interface TimedResult {
  /** Input to the frame that showed each condition, in order; `null` when one never showed. */
  durationsMs: Array<number | null>;
  eventDurationMs: number | null;
  inputDelayMs: number | null;
}

/**
 * Arms the probe, performs the input and returns, for each condition, the
 * input-to-painted-result time, or `null` when it did not show within
 * `timeoutMs`. With `first`, it returns as soon as any condition shows (the
 * first visible acknowledgement of several possible ones). Refuses a condition that already holds: it could not tell this
 * input's result apart.
 */
export async function timeInteraction(
  page: Page,
  conditions: ResultCondition[],
  input: () => Promise<unknown>,
  timeoutMs: number,
  options: { first?: boolean } = {},
): Promise<TimedResult & { inputEpochMs: number }> {
  const already = await page.evaluate(
    ({ conditions, timeoutMs, first }) =>
      window.__interactionProbe!.arm(conditions, timeoutMs, first),
    { conditions, timeoutMs, first: options.first ?? false },
  );
  if (already) throw new Error("the result of this interaction already showed before its input");
  let reading: ProbeReading;
  try {
    await input();
    reading = await page.evaluate(() => window.__interactionProbe!.wait());
  } finally {
    await page.evaluate(() => window.__interactionProbe?.finish()).catch(() => undefined);
  }
  if (reading.resultBeforeInput)
    throw new Error("the result of this interaction already showed before its input");
  if (reading.inputAt === null) throw new Error("the interaction's input never reached the page");
  const inputAt = reading.inputAt;
  return {
    inputEpochMs: reading.timeOrigin + inputAt,
    durationsMs: reading.resultAt.map((at) => (at === null ? null : at - inputAt)),
    eventDurationMs: reading.eventDurationMs,
    inputDelayMs: reading.inputDelayMs,
  };
}
