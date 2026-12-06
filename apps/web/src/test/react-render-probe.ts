/**
 * Efficiency item 3002: reads the render probe that
 * `scripts/react-compiler-experiment/render-probe-preload.ts` installs.
 *
 * Without that preload every call here is a no-op, so the fixtures that report
 * captures run unchanged in the normal suite. With it, and with
 * `REACT_RENDER_CAPTURE=1`, `reportRenderCapture` prints one
 * `[3002 capture]` JSON line per capture for
 * `scripts/react-compiler-experiment/run.ts` to collect.
 */
export interface RenderProbeTotals {
  commits: number;
  componentRenders: number;
  byComponent: Record<string, number>;
}

interface RenderProbe {
  reset(): void;
  read(): RenderProbeTotals;
}

function probe(): RenderProbe | undefined {
  return (globalThis as { __orkestratorRenderProbe?: RenderProbe }).__orkestratorRenderProbe;
}

/** Starts a capture window. */
export function resetRenderProbe(): void {
  probe()?.reset();
}

/** Prints the window's totals, with the fixture's own figures, when capturing. */
export function reportRenderCapture(capture: string, figures: Record<string, unknown>): void {
  const current = probe();
  if (!current || process.env.REACT_RENDER_CAPTURE !== "1") return;
  const totals = current.read();
  const top = Object.entries(totals.byComponent)
    .sort(([, a], [, b]) => b - a)
    .slice(0, 12);
  process.stderr.write(
    `[3002 capture] ${JSON.stringify({
      capture,
      ...figures,
      probeCommits: totals.commits,
      componentRenders: totals.componentRenders,
      topComponents: Object.fromEntries(top),
    })}\n`,
  );
}
