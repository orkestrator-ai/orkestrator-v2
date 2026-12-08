import { createLogger, formatLogError } from "@/lib/logger";
import { hydrateAgentModelCatalogCache } from "./agent-model-catalog-cache";

const log = createLogger("web.startup");

interface StartupTimer {
  set(callback: () => void, delayMs: number): unknown;
  clear(handle: unknown): void;
}

export interface StartAppOptions {
  render(): void;
  /**
   * What the first render waits for, for at most `readyBudgetMs`: the command
   * node's snapshot read (`primeCommandScopeSnapshot`), so the shell paints
   * with its rows. It must resolve, not reject.
   */
  ready?: Promise<unknown>;
  readyBudgetMs?: number;
  /** Reads the stored catalogues only; it must not download anything. */
  hydrate?: () => Promise<void>;
  /** Downloads missing catalogues after rendering, once the read settles or times out. */
  seed?: () => Promise<void>;
  /** How long the seed waits for the cached read before starting anyway. */
  timeoutMs?: number;
  timer?: StartupTimer;
}

/** How long the first render waits for the local snapshot read (UI-performance item 1003). */
export const FIRST_RENDER_READY_BUDGET_MS = 300;

const browserTimer: StartupTimer = {
  set: (callback, delayMs) => globalThis.setTimeout(callback, delayMs),
  clear: (handle) => {
    globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>);
  },
};

/** Settles when `promise` does or `delayMs` passes, and clears its timer either way. */
async function settledOrAfter(
  promise: Promise<unknown>,
  delayMs: number,
  timer: StartupTimer,
): Promise<void> {
  let handle: unknown;
  try {
    await Promise.race([
      promise,
      new Promise<void>((resolve) => {
        handle = timer.set(resolve, delayMs);
      }),
    ]);
  } finally {
    if (handle !== undefined) timer.clear(handle);
  }
}

/**
 * Render as soon as the local snapshot read has settled, and restore the
 * host-level model catalogues from the durable cache behind it.
 *
 * The first render waits only on `ready`, bounded by `readyBudgetMs` so a slow
 * IndexedDB cannot hold the window (UI-performance item 1003, LA-4). It no
 * longer waits on the catalogue read, which cost up to `timeoutMs` (2 s): the
 * stores start on their bundled fallbacks, every picker subscribes to them,
 * and the read, started before the render, fills them when it answers;
 * hydration's identity checks keep a late answer from overwriting a newer
 * catalogue. The seed, which may start a bridge and its CLI per platform,
 * starts after the render, once the read settles or reaches `timeoutMs`. It
 * never holds the render or waits forever for an unavailable cache: a node
 * with a broken platform used to make every cold open wait the whole bound.
 * The stores update when the seed finishes.
 */
export async function startApp({
  render,
  ready = Promise.resolve(),
  readyBudgetMs = FIRST_RENDER_READY_BUDGET_MS,
  hydrate = () => hydrateAgentModelCatalogCache({ seed: false }),
  seed = () => hydrateAgentModelCatalogCache({ seed: true }),
  timeoutMs = 2_000,
  timer = browserTimer,
}: StartAppOptions): Promise<void> {
  // Started first, so its request leaves before the render's own reads.
  const read = Promise.resolve()
    .then(hydrate)
    .catch((error: unknown) => {
      // A missing/corrupt cache is non-fatal; the stores retain their bundled
      // fallbacks and the background seed or bridge discovery repairs it.
      log.warn("model-catalogue.restore-failed", { error: formatLogError(error) });
    });
  const readOrTimeout = settledOrAfter(read, timeoutMs, timer);
  // A failed `ready` holds nothing: render without it.
  await settledOrAfter(
    Promise.resolve(ready).catch(() => undefined),
    readyBudgetMs,
    timer,
  );

  render();
  void readOrTimeout.then(() =>
    Promise.resolve()
      .then(seed)
      .catch((error: unknown) => {
        log.warn("model-catalogue.seed-failed", { error: formatLogError(error) });
      }),
  );
}
