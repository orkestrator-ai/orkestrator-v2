import type { Locator } from "@playwright/test";
import { definePaintedFrames, type EachPaintedFrame } from "./painted-frames";

/**
 * What animates the layout around a row a transcript holds. A probe that names it
 * also samples slow WebKit frames, whose samples are all late (flakes 10774, 10971).
 */
export const LAYOUT_ANIMATIONS = ".tool-group-fold-content, .tool-group-head-enter";

export interface AnchorProbeResult {
  /** Samples taken (the trace below keeps at most `capacity`). */
  count: number;
  /** Samples taken while a matching element was animating. */
  activeCount: number;
  /** Samples where the anchor was not connected. */
  missing: number;
  /** Largest |offset - expected| over every sample, CSS px. */
  maxError: number;
  expected: number;
  /** [time, offset, scrollTop] for the most recent samples. */
  trace: number[][];
}

/**
 * Starts sampling one anchor's offset from the scroller's top, once per
 * painted frame (`painted-frames.ts`), so it reads what the reader saw rather
 * than an unpainted intermediate layout. Reads one
 * anchor and the scroller only; stores a bounded numeric ring buffer and never
 * touches React. Stop it with `stopAnchorProbe`.
 *
 * `anchor` is a source part id (`[data-transcript-part-id]`) or, prefixed
 * with `css:`, a selector resolved inside the scroller. The anchor must be
 * visible when the probe starts.
 *
 * `animationSelector` names the elements whose animations move the layout around
 * the anchor. Samples taken during one are counted apart (`activeCount`), and
 * their clocks decide whether a late sample still reads its frame's layout.
 * Without it the probe knows of no animation, and drops every late sample.
 */
export async function startAnchorProbe(
  scroller: Locator,
  anchor: string,
  animationSelector?: string,
) {
  const capacity = 2048;
  await scroller.evaluate(definePaintedFrames);
  await scroller.evaluate(
    (el, { anchor, animationSelector, capacity }) => {
      const resolve = () =>
        anchor.startsWith("css:")
          ? el.querySelector<HTMLElement>(anchor.slice(4))
          : (Array.from(el.querySelectorAll<HTMLElement>("[data-transcript-part-id]")).find(
              (node) => node.dataset.transcriptPartId === anchor,
            ) ?? null);
      const offsetOf = (node: HTMLElement) =>
        node.getBoundingClientRect().top - el.getBoundingClientRect().top;
      const first = resolve();
      if (!first) throw new Error("Anchor must be visible before measurement");
      const expected = offsetOf(first);
      const samples = new Float64Array(capacity * 3);
      const state = { count: 0, activeCount: 0, missing: 0, maxError: 0 };
      const { __eachPaintedFrame: eachPaintedFrame } = window as unknown as {
        __eachPaintedFrame: EachPaintedFrame;
      };
      const animations = () =>
        animationSelector
          ? Array.from(el.querySelectorAll(animationSelector)).flatMap((element) =>
              element.getAnimations(),
            )
          : [];
      const animationClocks = animationSelector
        ? () => animations().map((animation) => Number(animation.currentTime))
        : undefined;
      const stopSampling = eachPaintedFrame(() => {
        const anchor = resolve();
        const offset = anchor?.isConnected ? offsetOf(anchor) : Number.NaN;
        if (!Number.isFinite(offset)) state.missing += 1;
        else state.maxError = Math.max(state.maxError, Math.abs(offset - expected));
        const slot = (state.count % capacity) * 3;
        samples[slot] = performance.now();
        samples[slot + 1] = offset;
        samples[slot + 2] = el.scrollTop;
        state.count += 1;
        const active = animations().some((animation) => {
          const progress = animation.effect?.getComputedTiming().progress;
          return progress != null && progress > 0 && progress < 1;
        });
        if (active) {
          state.activeCount += 1;
        }
      }, animationClocks);
      (window as unknown as { __anchorProbe: unknown }).__anchorProbe = {
        taken: () => state.count,
        stop() {
          stopSampling();
          const kept = Math.min(state.count, capacity);
          const start = state.count - kept;
          const trace = Array.from({ length: kept }, (_, index) => {
            const slot = ((start + index) % capacity) * 3;
            return [samples[slot]!, samples[slot + 1]!, samples[slot + 2]!];
          });
          return {
            ...state,
            expected,
            trace,
          };
        },
      };
    },
    { anchor, animationSelector, capacity },
  );
}

/**
 * Resolves once the probe has sampled `count` frames since it started. A wait
 * for the frames themselves counts every one, sampled or not, and slow WebKit
 * frames that change the page are not sampled (flake 10971).
 */
export async function waitForAnchorSamples(scroller: Locator, count: number) {
  await scroller.evaluate(
    (_element, count) =>
      new Promise<void>((resolve) => {
        const probe = (window as unknown as { __anchorProbe: { taken(): number } }).__anchorProbe;
        const frame = () => (probe.taken() >= count ? resolve() : requestAnimationFrame(frame));
        frame();
      }),
    count,
  );
}

export async function stopAnchorProbe(scroller: Locator): Promise<AnchorProbeResult> {
  return scroller.evaluate(() =>
    (window as unknown as { __anchorProbe: { stop(): AnchorProbeResult } }).__anchorProbe.stop(),
  );
}

/** The transcript controller's content-free counters (see `SCROLL_DIAGNOSTICS_PROPERTY`). */
export async function scrollDiagnostics(scroller: Locator): Promise<Record<string, unknown>> {
  return scroller.evaluate(
    (el) =>
      (
        el as unknown as { orkTranscriptScrollDiagnostics?: () => Record<string, unknown> }
      ).orkTranscriptScrollDiagnostics?.() ?? {},
  );
}
