import { expect, type Locator, type Page } from "@playwright/test";

/**
 * Holds the effects that end by themselves at their first frame: a row or
 * tool call growing in (300 ms) and a jump's glow (2.5 s). A page that takes
 * longer than that to answer the runner has already removed them, so a test
 * that looks for one on a busy machine finds nothing (flake 0382). Call it
 * before the action that starts the effect; the returned function lets the
 * effects run on.
 */
export async function holdPassingEffects(page: Page): Promise<() => Promise<void>> {
  const style = await page.addStyleTag({
    content:
      ":is([data-transcript-arrival], [data-conversation-target-glow]) { animation-play-state: paused !important; }",
  });
  return () => style.evaluate((element) => (element as Element).remove());
}

export interface HeldTime {
  /** Runs the page's timers and animation frames for `ms` of its own time. */
  advance(ms: number): Promise<void>;
  /** Advances frame by frame until `locator` matches an element. */
  advanceUntilPresent(locator: Locator): Promise<void>;
}

/**
 * {@link holdPassingEffects}, and stops the page's clock as well, for effects
 * a timer removes. Layout, paint and input still run; timers and animation
 * frames wait for `advance`.
 */
export async function holdPageTime(page: Page): Promise<HeldTime> {
  await page.clock.install();
  // The page's clock runs on between the read and the pause. When a busy host
  // takes longer than the second allowed for that, `pauseAt` stops the clock
  // and then refuses to go back. The second try reads the stopped clock, so no
  // delay can make it fail the same way.
  const pause = async () => {
    await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1_000);
  };
  await pause().catch(pause);
  await holdPassingEffects(page);
  return {
    advance: (ms) => page.clock.runFor(ms),
    async advanceUntilPresent(locator) {
      await expect(async () => {
        await page.clock.runFor(16);
        expect(await locator.count()).toBeGreaterThan(0);
      }).toPass({ intervals: [0] });
    },
  };
}
