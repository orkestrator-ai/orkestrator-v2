/**
 * The time limit of one probe step, counted in time the page could use.
 *
 * A wall-clock limit cannot tell a broken page from a busy machine: whatever
 * keeps the browser from running for that long is charged to the page. So a
 * step's limit counts only
 *
 * - time in which the page answers: a beat is asked for every `BEAT_MS`, and
 *   each answered beat charges that much, however long the answer took; and
 * - processor time the page's own renderer spent while it did not answer, which
 *   is what an endless loop uses and a page that is merely waiting does not.
 *
 * On an idle machine both run at the speed of the wall clock. A page that
 * neither answers nor computes may be starved or blocked, which cannot be told
 * apart from here, so only the preview's whole time limit (`hardMs`) ends it.
 *
 * Runs ONLY inside the preview worker.
 */
import type { CDPSession, Page } from "playwright-core";

/** Charged per answered beat, and the pause before the next one is asked for. */
const BEAT_MS = 50;
/** How long a beat may stay unanswered before the page's processor time is read. */
const PROCESSOR_CHECK_MS = 250;

/**
 * Why a step was ended:
 * - `unfinished`: the page answered throughout, yet the step did not complete;
 * - `page-busy`: the page's own script kept the processor and never answered;
 * - `out-of-time`: the preview's whole time limit came first.
 */
export type StepEndReason = "unfinished" | "page-busy" | "out-of-time";

export class StepEnded extends Error {
  constructor(readonly reason: StepEndReason) {
    super(reason);
  }
}

/** Seconds of processor time by renderer process, or null when the browser does not say. */
export type RendererSeconds = () => Promise<ReadonlyMap<number, number> | null>;

/** Reads the browser's own process accounting, which works alike on every platform. */
export function rendererSeconds(page: Page): RendererSeconds {
  let session: Promise<CDPSession | null> | undefined;
  return async () => {
    session ??= (async () => (await page.context().browser()?.newBrowserCDPSession()) ?? null)();
    try {
      const info = await (await session)?.send("SystemInfo.getProcessInfo");
      if (!info) return null;
      return new Map(
        info.processInfo
          .filter((entry) => entry.type === "renderer")
          .map((entry) => [entry.id, entry.cpuTime]),
      );
    } catch {
      return null;
    }
  };
}

export interface StepLimits {
  /** Time the page may use, as described above. */
  limitMs: number;
  /** Wall-clock time left for this step within the preview's whole time limit. */
  hardMs: number;
  seconds: RendererSeconds;
}

/**
 * Runs one step under its limits and rejects with `StepEnded` when one is
 * reached. The signal passed to the step aborts once it is over, so an action
 * given up on cannot still happen to the page afterwards.
 */
export async function runWithinStep<T>(
  page: Page,
  limits: StepLimits,
  step: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const over = new AbortController();
  let hardTimer: ReturnType<typeof setTimeout> | undefined;
  const ended = new Promise<never>((_, reject) => {
    hardTimer = setTimeout(
      () => reject(new StepEnded("out-of-time")),
      Math.max(1, Math.ceil(limits.hardMs)),
    );
    void usedUp(page, limits, over.signal).then((reason) => {
      if (reason) reject(new StepEnded(reason));
    });
  });
  try {
    return await Promise.race([step(over.signal), ended]);
  } finally {
    clearTimeout(hardTimer);
    over.abort();
  }
}

/** Resolves with the reason once the page used up its limit, or null once the step is over. */
async function usedUp(
  page: Page,
  { limitMs, seconds }: StepLimits,
  over: AbortSignal,
): Promise<StepEndReason | null> {
  let charged = 0;
  let before: ReadonlyMap<number, number> | null = null;
  while (!over.aborted) {
    // A beat that fails (the page navigated, closed or crashed) was answered too:
    // the step itself reports what happened to the page.
    const beat = page.evaluate(() => true).catch(() => true);
    while (!(await Promise.race([beat, pause(PROCESSOR_CHECK_MS, over)]))) {
      if (over.aborted) return null;
      const now = await seconds();
      before ??= now;
      if (now && before && mostSpentMs(before, now) >= limitMs) return "page-busy";
    }
    await pause(BEAT_MS, over);
    charged += BEAT_MS;
    if (charged >= limitMs) return over.aborted ? null : "unfinished";
  }
  return null;
}

function mostSpentMs(
  before: ReadonlyMap<number, number>,
  now: ReadonlyMap<number, number>,
): number {
  let most = 0;
  for (const [id, seconds] of now) most = Math.max(most, seconds - (before.get(id) ?? 0));
  return most * 1_000;
}

/** Resolves false after the pause, or at once when the step is over. */
function pause(ms: number, over: AbortSignal): Promise<false> {
  return new Promise((resolve) => {
    if (over.aborted) return resolve(false);
    const done = () => {
      clearTimeout(timer);
      over.removeEventListener("abort", done);
      resolve(false);
    };
    const timer = setTimeout(done, ms);
    over.addEventListener("abort", done);
  });
}
