/**
 * The in-page probe of the interaction timing harness
 * (docs/development/interaction-timing.md). Installed as an init script, so
 * it adds nothing to the application's own code.
 *
 * `arm(condition)` waits for the next trusted `pointerdown` or `keydown` and
 * takes its own `timeStamp` as the input time, so time the event waited
 * behind other main-thread work counts. From then on a `MutationObserver` on
 * the document, backed by a per-frame check for changes that come from style
 * alone, watches for the condition to hold: an element matching a selector
 * that is rendered (or, for `absent`, that none is). Once it holds, the probe
 * waits for the next animation frame and then a message-channel task, which
 * runs after that frame has been rendered: that is the frame that shows the
 * result. The browser's Event Timing entry for the input, when Chromium
 * reports one (16 ms and longer), adds the input delay and the time to the
 * first paint after the handlers, which for a synchronous view is the result
 * itself.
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
      arm(conditions: ResultCondition[]): boolean;
      wait(timeoutMs: number, first: boolean): Promise<ProbeReading>;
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
    ((element as HTMLElement).checkVisibility?.({ visibilityProperty: true }) ?? true);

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

  let state: {
    conditions: Condition[];
    inputAt: number | null;
    inputType: string | null;
    satisfied: boolean[];
    resultAt: Array<number | null>;
    observer: MutationObserver | null;
    frame: number | null;
    waiters: Array<() => void>;
  } | null = null;

  const finish = () => {
    if (!state) return;
    state.observer?.disconnect();
    state.observer = null;
    if (state.frame !== null) cancelAnimationFrame(state.frame);
    state.frame = null;
    for (const waiter of state.waiters.splice(0)) waiter();
  };

  const allSatisfied = (current: NonNullable<typeof state>) => current.satisfied.every(Boolean);
  let firstOnly = false;
  const allShown = (current: NonNullable<typeof state>) =>
    firstOnly
      ? current.resultAt.some((value) => value !== null)
      : current.resultAt.every((value) => value !== null);

  const check = () => {
    const current = state;
    if (!current || current.inputAt === null || allSatisfied(current)) return;
    for (const [index, condition] of current.conditions.entries()) {
      if (current.satisfied[index] || !holds(condition)) continue;
      current.satisfied[index] = true;
      requestAnimationFrame(() => {
        const channel = new MessageChannel();
        channel.port1.onmessage = () => {
          current.resultAt[index] = performance.now();
          if (state === current && allShown(current)) finish();
        };
        channel.port2.postMessage(null);
      });
    }
    if (allSatisfied(current)) {
      current.observer?.disconnect();
      current.observer = null;
    }
  };

  const poll = () => {
    if (!state || allSatisfied(state)) return;
    check();
    if (state && !allSatisfied(state)) state.frame = requestAnimationFrame(poll);
  };

  const onInput = (event: Event) => {
    if (!event.isTrusted || !state || state.inputAt !== null) return;
    // A chord's modifier arrives first; the input is the key that completes it.
    if (event instanceof KeyboardEvent && ["Meta", "Control", "Shift", "Alt"].includes(event.key))
      return;
    state.inputAt = event.timeStamp;
    state.inputType = event.type;
    const observer = new MutationObserver(check);
    observer.observe(document, {
      subtree: true,
      childList: true,
      attributes: true,
      characterData: true,
    });
    state.observer = observer;
    state.frame = requestAnimationFrame(poll);
    queueMicrotask(check);
  };
  window.addEventListener("pointerdown", onInput, { capture: true });
  window.addEventListener("keydown", onInput, { capture: true });

  window.__interactionProbe = {
    arm(conditions: Condition[]) {
      finish();
      firstOnly = false;
      state = {
        conditions,
        inputAt: null,
        inputType: null,
        satisfied: conditions.map(() => false),
        resultAt: conditions.map(() => null),
        observer: null,
        frame: null,
        waiters: [],
      };
      return conditions.some(holds);
    },
    wait(timeoutMs: number, first: boolean): Promise<Reading> {
      const current = state;
      if (!current) throw new Error("the interaction probe is not armed");
      firstOnly = first;
      return new Promise<Reading>((resolve) => {
        const settle = () => {
          clearTimeout(timer);
          const entry = eventEntries.find(
            (candidate) =>
              current.inputAt !== null &&
              Math.abs(candidate.startTime - current.inputAt) < 1 &&
              (current.inputType === "keydown"
                ? candidate.name === "keydown"
                : candidate.name === "pointerdown" ||
                  candidate.name === "pointerup" ||
                  candidate.name === "click"),
          );
          resolve({
            inputAt: current.inputAt,
            resultAt: [...current.resultAt],
            eventDurationMs: entry ? entry.duration : null,
            inputDelayMs: entry ? entry.processingStart - entry.startTime : null,
          });
        };
        const timer = setTimeout(() => {
          if (state === current) finish();
          settle();
        }, timeoutMs);
        if (allShown(current)) settle();
        else current.waiters.push(settle);
      });
    },
  };
}

/** Installs the probe in every page the context opens from now on. */
export async function installInteractionProbe(context: BrowserContext): Promise<void> {
  await context.addInitScript(probeScript);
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
): Promise<TimedResult> {
  const already = await page.evaluate((value) => window.__interactionProbe!.arm(value), conditions);
  if (already) throw new Error("the result of this interaction already showed before its input");
  await input();
  const reading = await page.evaluate(
    ({ timeout, first }) => window.__interactionProbe!.wait(timeout, first),
    { timeout: timeoutMs, first: options.first ?? false },
  );
  if (reading.inputAt === null) throw new Error("the interaction's input never reached the page");
  const inputAt = reading.inputAt;
  return {
    durationsMs: reading.resultAt.map((at) => (at === null ? null : at - inputAt)),
    eventDurationMs: reading.eventDurationMs,
    inputDelayMs: reading.inputDelayMs,
  };
}
