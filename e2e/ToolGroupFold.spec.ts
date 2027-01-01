import { expect, test, type Locator, type Page } from "@playwright/test";
import { definePaintedFrames, type EachPaintedFrame } from "./painted-frames";
import { slowEveryFrame } from "./slow-frames";
import { scrollQuiet } from "./scroll-quiet";
import { startAnchorProbe, stopAnchorProbe } from "./transcript-anchor-probe";

const scrollerSelector = '[data-transcript-scroller="true"]';
const contentSelector = ".tool-group-fold-content";

async function bottomGap(page: Page) {
  return page
    .locator(scrollerSelector)
    .evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop);
}

async function listHeight(scroller: Locator) {
  return scroller.evaluate((element) => element.scrollHeight);
}

/** Records every animation and every height the group's body takes, after layout. */
async function observeGroupBody(page: Page) {
  await page.evaluate(definePaintedFrames);
  await page.evaluate((selector) => {
    const probe = {
      animations: [] as { name: string; duration: number }[],
      heights: [] as number[],
      gaps: [] as number[],
    };
    (window as unknown as { groupProbe: typeof probe }).groupProbe = probe;
    document.addEventListener("animationstart", (event) => {
      if (
        event.target instanceof HTMLElement &&
        (event.target.matches(selector) || event.target.matches(".tool-group-head-enter"))
      ) {
        probe.animations.push({
          name: event.animationName,
          duration: Number.parseFloat(getComputedStyle(event.target).animationDuration) * 1000,
        });
      }
    });
    const scroller = document.querySelector<HTMLElement>('[data-transcript-scroller="true"]')!;
    const { __eachPaintedFrame: eachPaintedFrame } = window as unknown as {
      __eachPaintedFrame: EachPaintedFrame;
    };
    // Any animation in the list may move its end. With their clocks, frames the
    // page drew slowly are sampled too: at rest, and while a fold is held.
    eachPaintedFrame(
      () => {
        probe.gaps.push(scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop);
      },
      () =>
        scroller.getAnimations({ subtree: true }).map((animation) => Number(animation.currentTime)),
    );
    const body = Array.from(document.querySelectorAll<HTMLElement>(selector)).at(-1)!;
    new ResizeObserver(() => probe.heights.push(body.getBoundingClientRect().height)).observe(body);
  }, contentSelector);
}

/**
 * Keeps every fold and opening from here on running until `FOLD_FRAMES` painted
 * frames of it were sampled, then lets it go on at its own speed. A busy host draws
 * WebKit's frames 100 ms or more apart, so the 500 ms fold was over after a
 * handful, most of them read too late to count as painted
 * (`painted-frames.ts`), and a probe took one sample of it or none.
 *
 * Until then the fold runs at `startRate`, a tenth of its speed, and each
 * frame holds it where that frame painted it until the frame was sampled. So a
 * late sample still reads what was on screen, and the fold cannot run out while
 * samples are being missed: slowing it alone gave it 5 s, and a busy host used
 * them up with one sample taken (flake 10774). Held, it is still "running" to
 * the page. The clock moves it between a sample and the next frame, so each
 * frame is laid out, measured and corrected in the page's own order. The head
 * line grows in while the body folds, and the row's height is the sum of both,
 * so the two animations change speed together. `expectPairedFold` checks that
 * they did. A fold or opening by the reader has no head line growing in.
 *
 * They change speed in the task that folds or opens the group, before any frame. Their
 * `animationstart` comes with the first frame after that. When a busy host drew
 * that frame about 500 ms later, the fold was over, or ended before the new
 * speed applied, and no frame of it was sampled (flake 10774).
 */
const FOLD_FRAMES = 12;

/**
 * One painted frame of a fold or opening: where its animations were, in ms, and
 * how far the list was from its end.
 */
type FoldSample = { body: number; head: number | null; gap: number };

/** One fold or opening, by its animation, with the frames sampled while it ran. */
type FoldMotion = { name: string; samples: FoldSample[] };

async function foldAcrossPaintedFrames(page: Page, startRate = 0.1) {
  await page.evaluate(definePaintedFrames);
  await page.evaluate(
    ({ selector, scrollerSelector, frames, startRate }) => {
      const { __eachPaintedFrame: eachPaintedFrame } = window as unknown as {
        __eachPaintedFrame: EachPaintedFrame;
      };
      const motions: FoldMotion[] = [];
      (window as unknown as { foldMotions: FoldMotion[] }).foldMotions = motions;
      const running = (element: Element | null, name: string) =>
        element
          ?.getAnimations()
          .find(
            (animation) => animation instanceof CSSAnimation && animation.animationName === name,
          );
      const observer = new MutationObserver((records) => {
        const body = records
          .map((record) => record.target as HTMLElement)
          .find((target) => target.matches(selector));
        if (!body) return;
        const name =
          body.dataset.state === "closed" ? "tool-group-fold-close" : "tool-group-fold-open";
        const fold = running(body, name);
        // Reduced motion folds without an animation.
        if (!fold) return;
        const samples: FoldSample[] = [];
        motions.push({ name, samples });
        const scroller = body.closest(scrollerSelector)!;
        const head = running(
          body.closest("[data-transcript-group-frame]")!.querySelector(".tool-group-head-enter"),
          "tool-group-head-enter",
        );
        // Set directly, not with `updatePlaybackRate()`: that applies later.
        const setRate = (rate: number) => {
          fold.playbackRate = rate;
          if (head) head.playbackRate = rate;
        };
        const hold = () => setRate(0);
        setRate(startRate);
        requestAnimationFrame(hold);
        const stop = eachPaintedFrame(
          () => {
            const time = Number(fold.currentTime);
            // No progress: it ran out, or the reader reversed it.
            const active = fold.effect?.getComputedTiming().progress != null;
            // The first frame can paint the fold before it has moved.
            if (active && time > 0) {
              samples.push({
                body: time,
                head: head ? Number(head.currentTime) : null,
                gap: scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop,
              });
            }
            if (active && samples.length < frames) {
              setRate(startRate);
              requestAnimationFrame(hold);
              return;
            }
            stop();
            setRate(1);
          },
          () => [Number(fold.currentTime)],
        );
      });
      observer.observe(document.body, {
        attributes: true,
        attributeFilter: ["data-state"],
        subtree: true,
      });
    },
    { selector: contentSelector, scrollerSelector, frames: FOLD_FRAMES, startRate },
  );
}

async function readFoldMotions(page: Page) {
  return page.evaluate(() => (window as unknown as { foldMotions: FoldMotion[] }).foldMotions);
}

/** The head line grew in step with the folding body in every frame sampled. */
async function expectPairedFold(page: Page) {
  const samples = (await readFoldMotions(page)).at(-1)?.samples ?? [];
  expect(samples.length, "painted frames of the slowed fold").toBeGreaterThan(0);
  const apart = samples.filter(({ body, head }) => head === null || Math.abs(head - body) > 1);
  expect(apart, "frames with the head line and the body out of step").toEqual([]);
}

/**
 * The latest folds and openings were these, and the list stood at its end in
 * the frames sampled while each ran. `readGroupProbe` alone does not say that:
 * one sample at rest is enough for it.
 */
async function expectFollowedFolds(page: Page, ...names: string[]) {
  const latest = (await readFoldMotions(page)).slice(-names.length);
  expect(latest.map(({ name }) => name)).toEqual(names);
  for (const { name, samples } of latest) {
    expect(samples.length, `painted frames of ${name}`).toBeGreaterThan(0);
    expect(
      Math.max(...samples.map(({ gap }) => gap)),
      `distance from the end during ${name}`,
    ).toBeLessThanOrEqual(2);
  }
}

/** Waits for every running fold or open animation to finish. */
async function settleFold(page: Page) {
  await page.evaluate(
    (selector) =>
      Promise.all(
        Array.from(document.querySelectorAll(selector)).flatMap((element) =>
          element.getAnimations().map((animation) => animation.finished),
        ),
      ),
    `${contentSelector}, .tool-group-head-enter`,
  );
  await renderedFrame(page);
}

/**
 * The `live-fold` group as the transcript renders it now: whether its row is
 * in the rendered range, the head line's expansion, the body's state, and the
 * scroll geometry around it. Polled as one value so a failure prints which of
 * these is wrong (flake 10150 could only report the body as missing).
 */
async function liveFoldState(page: Page) {
  return page.evaluate(
    ({ scrollerSelector, contentSelector }) => {
      const row = document.querySelector('[data-chat-message-key="live-fold"]');
      const head = row
        ? Array.from(row.querySelectorAll("button")).find((button) =>
            /^(Show|Fold) 3 tool calls:/.test(button.textContent!.trim()),
          )
        : undefined;
      const scroller = document.querySelector<HTMLElement>(scrollerSelector);
      const indices = Array.from(
        document.querySelectorAll<HTMLElement>("[data-chat-message-index]"),
        (element) => Number(element.dataset.chatMessageIndex),
      );
      return {
        row: row !== null,
        expanded: head?.getAttribute("aria-expanded") ?? null,
        body: row?.querySelector(contentSelector)?.getAttribute("data-state") ?? null,
        renderedRows: indices.length ? `${Math.min(...indices)}-${Math.max(...indices)}` : "none",
        bottomGap: scroller
          ? Math.round(scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop)
          : null,
      };
    },
    { scrollerSelector, contentSelector },
  );
}

async function expectLiveFoldOpen(page: Page, message: string) {
  await expect
    .poll(
      async () => {
        const state = await liveFoldState(page);
        // Return the entire snapshot on mismatch so the timeout includes the scroll geometry.
        return state.row && state.expanded === "true" && state.body === "open" ? "open" : state;
      },
      { message },
    )
    .toBe("open");
}

async function renderedFrame(page: Page) {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 0)));
      }),
  );
}

/**
 * The reader has stopped and is reading: the list is quiet, and the
 * transcript's own idle timers armed by its last scroll have run (the 250 ms
 * input window and the 150 ms reading-anchor capture that a later hold
 * restores). Page timers run in expiry order, so a page timer armed after the
 * last scroll for at least as long runs after them however slowly the page
 * runs. 400 ms is the delay the test already used for this, now ordered after
 * the scroll instead of raced against it from the runner.
 */
async function readerSettled(scroller: Locator) {
  await scrollQuiet(scroller);
  await scroller.evaluate(
    () =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, 400);
      }),
  );
}

/**
 * Wheels a follower up until about 250 px separate them from the end. WebKit
 * animates a wheel, and Virtuoso's correction for a row that mounts above and
 * measures shorter than its estimate cancels the rest of the animation, so one
 * wheel moved 71 to 181 px of its 250. The reader keeps their place, but a fold
 * then takes 70 px off the end below them.
 *
 * Every wheel must move the list or measure a row. One whose first step, a single
 * pixel, mounts a row that shrinks the list past the reader's gap leaves them
 * exactly where they were: the browser clamps the list to its end, and the
 * correction returns the gap it had before the wheel (flake 10971).
 */
async function releaseReader(page: Page, scroller: Locator) {
  const box = (await scroller.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + 100);
  let gap = await bottomGap(page);
  while (gap < 200) {
    const before = gap;
    const height = await listHeight(scroller);
    await page.mouse.wheel(0, gap - 250);
    await expect
      .poll(async () => (await bottomGap(page)) > before || (await listHeight(scroller)) < height)
      .toBe(true);
    await scrollQuiet(scroller);
    gap = await bottomGap(page);
  }
  await readerSettled(scroller);
  return box;
}

type GroupProbe = {
  animations: { name: string; duration: number }[];
  heights: number[];
  gaps: number[];
};

/** How many samples the last read of each page's probe saw. */
const gapsRead = new WeakMap<Page, number>();

async function readGroupProbe(page: Page) {
  const read = () =>
    page.evaluate(() => (window as unknown as { groupProbe: GroupProbe }).groupProbe);
  // The frames so far, at least one of them sampled since the last read.
  await expect
    .poll(async () => (await read()).gaps.length)
    .toBeGreaterThan(gapsRead.get(page) ?? 0);
  const probe = await read();
  gapsRead.set(page, probe.gaps.length);
  return probe;
}

// In slow WebKit frames every sample is late. Those with reduced motion are all
// taken at rest, where only an empty list of clocks lets a late sample count.
for (const { reducedMotion, slowFrames } of [
  { reducedMotion: "no-preference", slowFrames: false },
  { reducedMotion: "no-preference", slowFrames: true },
  { reducedMotion: "reduce", slowFrames: false },
  { reducedMotion: "reduce", slowFrames: true },
] as const) {
  test(`a live group crossing the fold threshold folds into its line with ${reducedMotion} motion${slowFrames ? " in slow frames" : ""}`, async ({
    page,
  }) => {
    await page.emulateMedia({ reducedMotion });
    await page.goto("/streaming-transcript?long=1&fold=1");
    const row = page.locator("[data-chat-message-index]").last();
    await expect(row.getByRole("button", { name: "Exec Command success" })).toHaveCount(2);
    await expect.poll(() => bottomGap(page)).toBeLessThanOrEqual(2);
    const rowCount = await page.getByTestId("transcript-row-count").textContent();
    const frame = await row.locator("[data-transcript-group-frame]").elementHandle();
    if (slowFrames) await slowEveryFrame(page);
    await observeGroupBody(page);
    // Half speed: the fold has to pass through several heights, and it moves
    // only between a sample and the next frame while it is being sampled.
    await foldAcrossPaintedFrames(page, 0.5);

    await page.getByRole("button", { name: "Grow tool group" }).click();
    // The rows fold away under the head line in the same host.
    const show = page.getByRole("button", { name: /^Show 3 tool calls:/ });
    await expect(show).toHaveAttribute("aria-expanded", "false");
    await expect(row.getByRole("button", { name: "Exec Command success" })).toHaveCount(0);
    expect(await frame!.evaluate((element) => element.isConnected)).toBe(true);
    await expect(page.getByTestId("transcript-row-count")).toHaveText(rowCount!);
    await expect.poll(() => bottomGap(page)).toBeLessThanOrEqual(2);
    await settleFold(page);
    const folded = await readGroupProbe(page);
    expect(Math.max(...folded.gaps)).toBeLessThanOrEqual(2);
    if (reducedMotion === "reduce") {
      expect(folded.animations).toEqual([]);
    } else {
      expect(folded.animations).toContainEqual({ name: "tool-group-fold-close", duration: 500 });
      expect(folded.animations).toContainEqual({ name: "tool-group-head-enter", duration: 500 });
      await expectPairedFold(page);
      await expectFollowedFolds(page, "tool-group-fold-close");
      // The height passed through intermediate values on its way to zero.
      const settled = new Set(folded.heights.map(Math.round));
      expect(settled.size).toBeGreaterThan(4);
    }

    await show.click();
    await expect(row.getByRole("button", { name: "Exec Command success" })).toHaveCount(3);
    await expect.poll(() => bottomGap(page)).toBeLessThanOrEqual(2);
    const animationName = await page
      .locator(contentSelector)
      .last()
      .evaluate((element) => getComputedStyle(element).animationName);
    expect(animationName).toBe(reducedMotion === "reduce" ? "none" : "tool-group-fold-open");

    await settleFold(page);
    expect(Math.max(...(await readGroupProbe(page)).gaps)).toBeLessThanOrEqual(2);
    if (reducedMotion === "no-preference") await expectFollowedFolds(page, "tool-group-fold-open");

    // Folded by the reader, the rows animate away again.
    await page.getByRole("button", { name: /^Fold 3 tool calls:/ }).click();
    await expect(row.getByRole("button", { name: "Exec Command success" })).toHaveCount(0);
    await expect.poll(() => bottomGap(page)).toBeLessThanOrEqual(2);
    await settleFold(page);
    expect(Math.max(...(await readGroupProbe(page)).gaps)).toBeLessThanOrEqual(2);
    if (reducedMotion === "no-preference") await expectFollowedFolds(page, "tool-group-fold-close");

    // Reverse an opening while its height is still changing. The page itself
    // watches for that, once per frame: from the runner, a poll on a starved
    // host came back after the whole 500 ms animation had run. It waits for a
    // sampled frame of the opening, which is held until there is one.
    const fold = page.getByRole("button", { name: /^Fold 3 tool calls:/ });
    if (reducedMotion === "no-preference") {
      const reversed = row.evaluate(
        (element, selector) =>
          new Promise<{ time: number; duration: number; height: number; fullHeight: number }>(
            (resolve) => {
              const frame = () => {
                const body = element.querySelector(selector);
                const opening = body
                  ?.getAnimations()
                  .find(
                    (animation) =>
                      animation instanceof CSSAnimation &&
                      animation.animationName === "tool-group-fold-open",
                  );
                const time = Number(opening?.currentTime ?? 0);
                const duration = Number(opening?.effect?.getComputedTiming().activeDuration ?? 0);
                const height = body?.getBoundingClientRect().height ?? 0;
                const fullHeight = body?.scrollHeight ?? 0;
                const button = Array.from(element.querySelectorAll("button")).find((candidate) =>
                  candidate.textContent!.trim().startsWith("Fold 3 tool calls:"),
                );
                const motion = (window as unknown as { foldMotions: FoldMotion[] }).foldMotions.at(
                  -1,
                );
                const sampled =
                  motion?.name === "tool-group-fold-open" && motion.samples.length > 0;
                const partly = time > 0 && time < duration && height > 0 && height < fullHeight;
                if (!(button && sampled && partly)) {
                  requestAnimationFrame(frame);
                  return;
                }
                button.click();
                resolve({ time, duration, height, fullHeight });
              };
              requestAnimationFrame(frame);
            },
          ),
        contentSelector,
      );
      await show.click();
      const { time, duration, height, fullHeight } = await reversed;
      expect(time).toBeGreaterThan(0);
      expect(time).toBeLessThan(duration);
      expect(height).toBeGreaterThan(0);
      expect(height).toBeLessThan(fullHeight);
    } else {
      await show.click();
      await fold.click();
    }
    await expect(row.getByRole("button", { name: "Exec Command success" })).toHaveCount(0);
    await settleFold(page);
    expect(Math.max(...(await readGroupProbe(page)).gaps)).toBeLessThanOrEqual(2);
    if (reducedMotion === "no-preference")
      await expectFollowedFolds(page, "tool-group-fold-open", "tool-group-fold-close");
  });
}

// The controller holds the reader's place while a group above them folds. The
// fold's easing starts under a pixel a frame, which the hold read as settled: it
// ended there, and the reader moved by what was left of the fold (69.5 px)
// unless Virtuoso still took the list to be scrolling up. On a busy host that
// was a few runs in a hundred; a start this slow makes it every run in WebKit
// and most in Chromium.
const SLOW_START_RATE = 0.01;

for (const { reducedMotion, slowStart } of [
  { reducedMotion: "no-preference", slowStart: false },
  { reducedMotion: "no-preference", slowStart: true },
  { reducedMotion: "reduce", slowStart: false },
] as const) {
  for (const position of ["below", "above"] as const) {
    test(`a live group growing ${position} a released reader preserves their place with ${reducedMotion} motion${slowStart ? " and a slow start" : ""}`, async ({
      page,
    }) => {
      await page.emulateMedia({ reducedMotion });
      await page.goto(
        `/streaming-transcript?long=1&fold=1${position === "above" ? "&foldAbove=1" : ""}`,
      );
      await expect.poll(() => bottomGap(page)).toBeLessThanOrEqual(2);
      const scroller = page.locator(scrollerSelector);
      // The first bottom fill has settled. A layout correction still landing
      // would cut the wheel's animation short a few pixels from the end.
      await scrollQuiet(scroller);
      const box = await releaseReader(page, scroller);
      const group = page.locator('[data-chat-message-key="live-fold"]');
      if (position === "above") {
        // Bring the group into overscan immediately above a released viewport:
        // move up a step at a time until the list mounts it, then put its end
        // 40 px above the viewport. Each step waits for rendered frames, not
        // time, so a slow host takes longer instead of running out of steps. It
        // sits several rows above the end.
        // The page does both, and is done once the group is still there after
        // those frames: when a row above it measures shorter than its estimate,
        // Virtuoso picks its range from the new sizes and the old offset, and
        // unmounts a group at the edge of the overscan until the corrected
        // offset is reported. A second call from the runner landed in that gap
        // (flake 10774).
        await scroller.evaluate(async (element) => {
          const frame = () =>
            new Promise<void>((resolve) => {
              requestAnimationFrame(() => setTimeout(resolve, 0));
            });
          for (;;) {
            const row = element.querySelector('[data-chat-message-key="live-fold"]');
            if (row) {
              const offset =
                row.getBoundingClientRect().bottom - element.getBoundingClientRect().top + 40;
              if (Math.abs(offset) <= 1) return;
              element.scrollTop += offset;
            } else {
              if (element.scrollTop === 0) throw new Error("The live group never mounted");
              element.scrollTop -= 250;
            }
            await frame();
            await frame();
          }
        });
        await readerSettled(scroller);
        const groupBox = (await group.boundingBox())!;
        expect(groupBox.y + groupBox.height).toBeLessThan(box.y);
      }
      const anchorIndex = await scroller.evaluate((element) => {
        const viewport = element.getBoundingClientRect();
        return Array.from(element.querySelectorAll<HTMLElement>("[data-chat-message-index]")).find(
          (row) => row.getBoundingClientRect().bottom > viewport.top,
        )!.dataset.chatMessageIndex;
      });
      // The tail remains inside overscan, so this exercises an actual mounted group.
      const tail = group;
      await expect(tail.getByRole("button", { name: "Exec Command success" })).toHaveCount(2);
      await startAnchorProbe(
        scroller,
        `css:[data-chat-message-index="${anchorIndex}"]`,
        '[data-chat-message-key="live-fold"] .tool-group-fold-content[data-state="closed"]',
      );
      await foldAcrossPaintedFrames(page, slowStart ? SLOW_START_RATE : undefined);
      await page.getByRole("button", { name: "Grow tool group" }).click();
      await expect(tail.getByRole("button", { name: /^Show 3 tool calls:/ })).toHaveAttribute(
        "aria-expanded",
        "false",
      );
      await expect(tail.getByRole("button", { name: "Exec Command success" })).toHaveCount(0);
      await settleFold(page);
      const probe = await stopAnchorProbe(scroller);
      expect(probe.count, "painted anchor samples").toBeGreaterThan(0);
      if (reducedMotion === "no-preference") {
        expect(probe.activeCount, "painted anchor samples during the fold").toBeGreaterThan(1);
        await expectPairedFold(page);
      }
      expect(probe.missing).toBe(0);
      expect(probe.maxError).toBeLessThanOrEqual(2);
      // The end of the fold runs at its own speed, where a busy host can miss
      // every sample. A reader it moved is still off their place at rest.
      await readerSettled(scroller);
      const resting = await scroller.evaluate(
        (element, index) =>
          element.querySelector(`[data-chat-message-index="${index}"]`)!.getBoundingClientRect()
            .top - element.getBoundingClientRect().top,
        anchorIndex,
      );
      expect(Math.abs(resting - probe.expected), "the reader's place at rest").toBeLessThanOrEqual(
        2,
      );
      await expect.poll(() => bottomGap(page)).toBeGreaterThan(100);
    });
  }
}

/**
 * Follows the row at the top of the viewport through one wheel: how far down
 * each `scroll` event found it, and where it is at rest. A row above it that
 * shrinks with nothing compensating takes it back up without a scroll event.
 */
async function followTopRow(scroller: Locator) {
  await scroller.evaluate((element) => {
    const top = () => element.getBoundingClientRect().top;
    const row = Array.from(element.querySelectorAll<HTMLElement>("[data-chat-message-index]")).find(
      (candidate) => candidate.getBoundingClientRect().bottom > top(),
    )!;
    const offset = () => row.getBoundingClientRect().top - top();
    const start = offset();
    let furthest = 0;
    const onScroll = () => {
      furthest = Math.max(furthest, offset() - start);
    };
    // Before Virtuoso's own listener, which mounts the row that shrinks.
    window.addEventListener("scroll", onScroll, true);
    (window as unknown as { __topRow: () => object }).__topRow = () => {
      window.removeEventListener("scroll", onScroll, true);
      return { connected: row.isConnected, furthest, resting: offset() - start };
    };
  });
  return () =>
    scroller.evaluate(() =>
      (
        window as unknown as {
          __topRow: () => { connected: boolean; furthest: number; resting: number };
        }
      ).__topRow(),
    );
}

// Flake 0793. A row an upward scroll mounts above the viewport is placed at
// Virtuoso's 320 px estimate and measured two frames later; Virtuoso keeps the
// rows on screen in place only while its scroll direction is still "up", which
// it used to drop 50 ms after the scroll. When those frames came later, the
// text row measured about 230 px shorter with nothing compensating, and the
// reader's 250 px wheel left them 19 px (phone: 40 px) from the end. Each
// distance here reaches rows not yet measured, and the frame after every scroll
// is slow; before the patch 15 of 16 runs lost at least one of the six.
//
// Chromium covers each distance with one wheel. WebKit animates a wheel, and
// the correction for a row measured above cancels what is left of it: the
// reader keeps their place, but only 25 to 150 px on (flake 10774).
// There the wheel is turned again for the rest, and every wheel must leave the
// row at the top where it took it.
test("a reader scrolling up into unmeasured rows keeps their place across slow frames", async ({
  page,
  browserName,
}) => {
  await page.goto("/streaming-transcript?long=1&fold=1");
  await expect.poll(() => bottomGap(page)).toBeLessThanOrEqual(2);
  const scroller = page.locator(scrollerSelector);
  await scrollQuiet(scroller);
  await scroller.evaluate((element) => {
    let slowFramePending = false;
    element.addEventListener("scroll", () => {
      if (slowFramePending) return;
      slowFramePending = true;
      requestAnimationFrame(() => {
        slowFramePending = false;
        const until = performance.now() + 120;
        while (performance.now() < until) {
          // A loaded page: the next frames arrive after Virtuoso's 50 ms timer.
        }
      });
    });
  });
  const box = (await scroller.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + 100);
  const moved: number[] = [];
  for (let distance = 0; distance < 6; distance += 1) {
    const start = await bottomGap(page);
    let covered = 0;
    do {
      const before = await bottomGap(page);
      const topRow = await followTopRow(scroller);
      await page.mouse.wheel(0, covered - 250);
      await expect.poll(() => bottomGap(page)).not.toBe(before);
      await scrollQuiet(scroller);
      covered = (await bottomGap(page)) - start;
      const { connected, furthest, resting } = await topRow();
      expect(connected, "the row at the top stayed mounted").toBe(true);
      expect(furthest, "how far the wheel took the row").toBeGreaterThan(0);
      expect(furthest - resting, "how far the row went back").toBeLessThanOrEqual(2);
    } while (browserName === "webkit" && covered <= 200);
    moved.push(covered);
  }
  for (const distance of moved)
    expect(distance, `wheel moves ${moved.join(", ")}`).toBeGreaterThan(200);
});

for (const reducedMotion of ["no-preference", "reduce"] as const) {
  test(`short and restored open groups have no mount animation with ${reducedMotion} motion`, async ({
    page,
  }) => {
    await page.emulateMedia({ reducedMotion });
    await page.goto("/streaming-transcript?long=1&fold=1");
    const body = page.locator('[data-chat-message-key="live-fold"]').locator(contentSelector);
    await expect(body).toHaveAttribute("data-state", "open");
    expect(await body.evaluate((element) => getComputedStyle(element).animationName)).toBe("none");
    await page.getByRole("button", { name: "Save and remount" }).click();
    await expect(page.getByTestId("list-generation")).toHaveText("1");
    expect(await body.evaluate((element) => getComputedStyle(element).animationName)).toBe("none");
    await page.getByRole("button", { name: "Grow tool group" }).click();
    const show = page.getByRole("button", { name: /^Show 3 tool calls:/ });
    await expect(show).toHaveAttribute("aria-expanded", "false");
    await settleFold(page);
    await show.click();
    await expectLiveFoldOpen(page, "reader-opened live-fold group before save");
    await settleFold(page);
    await page.getByRole("button", { name: "Save and remount" }).click();
    await expect(page.getByTestId("list-generation")).toHaveText("2");
    await expectLiveFoldOpen(page, "restored live-fold group");
    await expect(body).toHaveAttribute("data-state", "open");
    expect(await body.evaluate((element) => getComputedStyle(element).animationName)).toBe("none");
  });

  test(`summary entry does not replay after long-short-long with ${reducedMotion} motion`, async ({
    page,
  }) => {
    await page.emulateMedia({ reducedMotion });
    await page.goto("/streaming-transcript?long=1&fold=1");
    await expect(page.locator(contentSelector).last()).toHaveAttribute("data-state", "open");
    await observeGroupBody(page);
    await page.getByRole("button", { name: "Grow tool group" }).click();
    await expect(page.getByRole("button", { name: /^Show 3 tool calls:/ })).toBeVisible();
    await settleFold(page);
    const first = (await readGroupProbe(page)).animations.filter(
      (animation) => animation.name === "tool-group-head-enter",
    );
    expect(first).toHaveLength(reducedMotion === "reduce" ? 0 : 1);
    await page.getByRole("button", { name: "Shrink tool group" }).click();
    await expect(
      page
        .locator('[data-chat-message-key="live-fold"]')
        .getByRole("button", { name: "Exec Command success" }),
    ).toHaveCount(2);
    await page.getByRole("button", { name: "Grow tool group" }).click();
    await expect(page.getByRole("button", { name: /^Show 3 tool calls:/ })).toBeVisible();
    await settleFold(page);
    expect(
      (await readGroupProbe(page)).animations.filter(
        (animation) => animation.name === "tool-group-head-enter",
      ),
    ).toEqual(first);
  });

  for (const interaction of ["focus", "selection"] as const) {
    test(`automatic folding preserves row ${interaction} with ${reducedMotion} motion`, async ({
      page,
    }) => {
      await page.emulateMedia({ reducedMotion });
      await page.goto("/streaming-transcript?long=1&fold=1");
      const group = page.locator('[data-chat-message-key="live-fold"]');
      const control = group.getByRole("button", { name: "Exec Command success" }).first();
      await expect(control).toBeVisible();
      const held = await control.elementHandle();
      if (interaction === "focus") await control.focus();
      else
        await control.evaluate((element) => {
          const range = document.createRange();
          range.selectNodeContents(element);
          const selection = document.getSelection()!;
          selection.removeAllRanges();
          selection.addRange(range);
        });
      await renderedFrame(page);
      // Deliver the stream update without moving the reader's focus/selection.
      await page
        .getByRole("button", { name: "Grow tool group" })
        .evaluate((element: HTMLButtonElement) => element.click());
      await expect(group.getByRole("button", { name: /^Fold 3 tool calls:/ })).toHaveAttribute(
        "aria-expanded",
        "true",
      );
      await page.waitForTimeout(550);
      expect(await held!.evaluate((element) => element.isConnected)).toBe(true);
      if (interaction === "focus") await expect(control).toBeFocused();
      else
        // WebKit ends the text of a selected button with a line break.
        expect(await page.evaluate(() => document.getSelection()?.toString().trimEnd())).toBe(
          "Exec Command\nsuccess",
        );
      await page.evaluate(() => {
        (document.activeElement as HTMLElement)?.blur();
        document.getSelection()?.removeAllRanges();
      });
      await expect(group.getByRole("button", { name: /^Show 3 tool calls:/ })).toHaveAttribute(
        "aria-expanded",
        "false",
      );
      await expect(group.getByRole("button", { name: "Exec Command success" })).toHaveCount(0);
      await settleFold(page);
    });
  }
}

// Safari: rows are mounted at an estimate and measured a frame later, and the
// browser clamps the offset to the shorter list and reports that `scroll` event
// before the measurement. Virtuoso then read the new offset against the old
// sizes: it took the last row out of the page and put another in its place, and
// moved the list up by the shrink a second time. Focus and selection given while
// a transcript was opening were lost, and a selection left it about 1,100 px
// above the end. Chromium lost the row too, but only for about 15 ms after it
// first appeared, so the page acts in the task after the row mounts.
for (const interaction of ["focus", "selection"] as const) {
  test(`${interaction} taken as a transcript opens keeps its row and the latest message`, async ({
    page,
  }) => {
    await page.addInitScript(
      ({ rowSelector, interaction }) => {
        const probe = { mounts: 0, held: null as HTMLElement | null };
        (window as unknown as { openingProbe: typeof probe }).openingProbe = probe;
        const { port1, port2 } = new MessageChannel();
        port1.onmessage = () => {
          const control = document.querySelector<HTMLElement>(
            `${rowSelector} .tool-group-fold-content button`,
          )!;
          probe.held = control;
          if (interaction === "focus") {
            control.focus();
            return;
          }
          const range = document.createRange();
          range.selectNodeContents(control);
          const selection = document.getSelection()!;
          selection.removeAllRanges();
          selection.addRange(range);
        };
        let row: Element | null = null;
        new MutationObserver(() => {
          const current = document.querySelector(rowSelector);
          if (current === row) return;
          row = current;
          if (!current) return;
          probe.mounts += 1;
          if (probe.mounts === 1) port2.postMessage(0);
        }).observe(document, { childList: true, subtree: true });
      },
      { rowSelector: '[data-chat-message-key="live-fold"]', interaction },
    );
    await page.goto("/streaming-transcript?long=1&fold=1");
    await expect(page.locator('[data-chat-message-key="live-fold"]')).toBeVisible();
    await readerSettled(page.locator(scrollerSelector));
    const { mounts, connected, focused, selected } = await page.evaluate(() => {
      const { mounts, held } = (
        window as unknown as { openingProbe: { mounts: number; held: HTMLElement | null } }
      ).openingProbe;
      return {
        mounts,
        connected: held?.isConnected ?? null,
        focused: held !== null && document.activeElement === held,
        selected: document.getSelection()!.toString().trimEnd(),
      };
    });
    expect({ mounts, connected }).toEqual({ mounts: 1, connected: true });
    if (interaction === "focus") expect(focused).toBe(true);
    else expect(selected).toBe("Exec Command\nsuccess");
    expect(await bottomGap(page)).toBeLessThanOrEqual(2);
  });
}

// The list can grow again before Virtuoso reads the clamp, when its last message
// streams, and the offset is then no longer at the end. Both engines still
// replaced the last row, with any selection in it, and an opening list is
// clamped more than once. Here the row grows in the window's capture phase of the clamp's own
// `scroll` event, so nothing can come between them however busy the host is.
for (const clamp of [1, 2]) {
  for (const interaction of ["nothing", "focus", "selection"] as const) {
    test(`a last message with ${interaction} taken as a transcript opens keeps its row when it grows at clamp ${clamp}`, async ({
      page,
    }) => {
      await page.addInitScript(
        ({ scrollerSelector, clamp, interaction }) => {
          const probe = { row: null as HTMLElement | null, clampedBy: 0, removed: false };
          (window as unknown as { growthProbe: typeof probe }).growthProbe = probe;
          let clamps = 0;
          let offset = 0;
          const onScroll = (event: Event) => {
            const scroller = event.target;
            if (!(scroller instanceof HTMLElement) || !scroller.matches(scrollerSelector)) return;
            const row = scroller.querySelector<HTMLElement>('[data-chat-message-key="history-79"]');
            const before = offset;
            offset = scroller.scrollTop;
            const end = scroller.scrollHeight - scroller.clientHeight;
            if (!row || offset >= before || end - offset >= 1) return;
            clamps += 1;
            if (clamps < clamp) return;
            window.removeEventListener("scroll", onScroll, true);
            probe.row = row;
            probe.clampedBy = before - offset;
            new MutationObserver(() => {
              probe.removed ||= !row.isConnected;
            }).observe(scroller, { childList: true, subtree: true });
            if (interaction === "focus") {
              row.tabIndex = -1;
              row.focus({ preventScroll: true });
            } else if (interaction === "selection") {
              document.getSelection()!.selectAllChildren(row);
            }
            row.style.paddingBottom = "400px";
          };
          window.addEventListener("scroll", onScroll, true);
        },
        { scrollerSelector, clamp, interaction },
      );
      await page.goto("/streaming-transcript?long=1");
      const read = () =>
        page.evaluate(() => {
          const { row, clampedBy, removed } = (
            window as unknown as {
              growthProbe: { row: HTMLElement | null; clampedBy: number; removed: boolean };
            }
          ).growthProbe;
          const selection = document.getSelection()!;
          return {
            grew: row !== null,
            clampedBy,
            removed,
            focused: row !== null && document.activeElement === row,
            selected: row !== null && row.contains(selection.anchorNode) && !selection.isCollapsed,
          };
        });
      await expect.poll(async () => (await read()).grew).toBe(true);
      await readerSettled(page.locator(scrollerSelector));
      const { clampedBy, removed, focused, selected } = await read();
      expect(clampedBy).toBeGreaterThan(0);
      expect(removed).toBe(false);
      if (interaction === "focus") expect(focused).toBe(true);
      if (interaction === "selection") expect(selected).toBe(true);
    });
  }
}

test("a 1,500-call group opens in a bounded viewport that owns its own scrolling", async ({
  page,
}) => {
  await page.goto("/streaming-transcript?long=1&bigGroup=1500");
  const scroller = page.locator(scrollerSelector);
  const show = page.getByRole("button", { name: /^Show 1500 tool calls:/ });
  await expect(show).toBeVisible();
  // A press scrolls its button into view, which releases a list that is still
  // filling; the opened group then stays below the edge.
  await expect.poll(() => bottomGap(page)).toBeLessThanOrEqual(2);
  await scrollQuiet(scroller);
  await show.click();
  const viewport = page.locator("[data-transcript-inner-viewport]");
  await expect(viewport).toBeVisible();
  // Mounted work is proportional to the visible window, not to the group.
  await expect.poll(() => viewport.locator("[data-transcript-part-id]").count()).toBeGreaterThan(0);
  const mounted = await viewport.locator("[data-transcript-part-id]").count();
  expect(mounted).toBeLessThan(60);
  // The open group's row stays within the body ceiling plus its head line.
  const row = page.locator("[data-chat-message-index]").last();
  const ceiling = await page.evaluate(() =>
    Math.min(
      28 * Number.parseFloat(getComputedStyle(document.documentElement).fontSize),
      0.55 * innerHeight,
    ),
  );
  const rowHeight = (await row.boundingBox())!.height;
  expect(rowHeight).toBeLessThanOrEqual(ceiling + 120);
  // A wheel over the group scrolls the group, not the transcript. The open
  // animation settles first: the transcript follows the group as it grows.
  await settleFold(page);
  await expect.poll(() => bottomGap(page)).toBeLessThanOrEqual(2);
  const innerScroller = viewport.locator("[data-virtuoso-scroller]");
  // Hovering may itself scroll the group into view, so it comes before the
  // offsets are read.
  await innerScroller.hover();
  await scrollQuiet(scroller);
  const outerBefore = await scroller.evaluate((element) => element.scrollTop);
  const innerBefore = await innerScroller.evaluate((element) => element.scrollTop);
  await page.mouse.wheel(0, 600);
  await expect
    .poll(() => innerScroller.evaluate((element) => element.scrollTop))
    .toBeGreaterThan(innerBefore + 100);
  expect(await scroller.evaluate((element) => element.scrollTop)).toBeCloseTo(outerBefore, 0);
  // Still bounded after scrolling deep into it.
  expect(await viewport.locator("[data-transcript-part-id]").count()).toBeLessThan(60);
});

// Flake 9980. Pressing the head line focuses its button at pointerdown, and
// focus protection used to grow the overscan at once. For a reader who has
// stopped following just above the end, measuring the rows that mounted
// clamped the list and moved the button before pointerup, so the one click
// landed elsewhere and the group never opened (mobile lost it 12 of 12 times
// at 60 px before the fix).
test("a reader released just above the end opens a long group with one click", async ({ page }) => {
  await page.goto("/streaming-transcript?long=1&bigGroup=1500");
  const scroller = page.locator(scrollerSelector);
  const show = page.getByRole("button", { name: /^Show 1500 tool calls:/ });
  await expect(show).toBeVisible();
  await expect.poll(() => bottomGap(page)).toBeLessThanOrEqual(2);
  await scrollQuiet(scroller);
  const box = (await scroller.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + 100);
  await page.mouse.wheel(0, -60);
  await expect.poll(() => bottomGap(page)).toBeGreaterThan(20);
  await readerSettled(scroller);
  expect(await bottomGap(page)).toBeGreaterThan(20);

  // One physical press and release; Playwright does not retry it. The head
  // line sits at the scroller's lower edge, so the click first scrolls it in,
  // as the owning tests' clicks do.
  await show.click();

  const viewport = page.locator("[data-transcript-inner-viewport]");
  await expect(viewport).toBeVisible();
  await expect
    .poll(() => viewport.locator("[data-tool-group-entry-index]").count())
    .toBeGreaterThan(2);
});

// Flakes 9980 and 0747: a click first scrolls its button into view, and on a
// busy page the press arrives before that movement's `scroll` event. The list
// still counted the reader as following, mounted the protected rows at once,
// and the clamp moved the button away before the release, which lost the click.
test("a button scrolled into view for a press stays under the pointer until release", async ({
  page,
}) => {
  await page.goto("/streaming-transcript?long=1&bigGroup=1500");
  const scroller = page.locator(scrollerSelector);
  const show = page.getByRole("button", { name: /^Show 1500 tool calls:/ });
  await expect(show).toBeVisible();
  await expect.poll(() => bottomGap(page)).toBeLessThanOrEqual(2);
  await scrollQuiet(scroller);
  // One task scrolls and presses, so no `scroll` event comes between them.
  const { pressed, released } = await show.evaluate(async (button, selector) => {
    const scroller = document.querySelector<HTMLElement>(selector)!;
    const pointer = (type: string) =>
      button.dispatchEvent(new PointerEvent(type, { bubbles: true, button: 0, isPrimary: true }));
    scroller.scrollTop -= 44;
    const pressed = button.getBoundingClientRect().top;
    pointer("pointerdown");
    (button as HTMLElement).focus({ preventScroll: true });
    for (let frame = 0; frame < 6; frame += 1) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
    const released = button.getBoundingClientRect().top;
    pointer("pointerup");
    (button as HTMLElement).click();
    return { pressed, released };
  }, scrollerSelector);
  expect(Math.abs(released - pressed)).toBeLessThanOrEqual(1);
  await expect(page.locator("[data-transcript-inner-viewport]")).toBeVisible();
});

test("a selection inside a long group's viewport survives nearby inner scrolling", async ({
  page,
}) => {
  await page.goto("/streaming-transcript?long=1&bigGroup=1500");
  await page.getByRole("button", { name: /^Show 1500 tool calls:/ }).click();
  const viewport = page.locator("[data-transcript-inner-viewport]");
  const innerScroller = viewport.locator("[data-virtuoso-scroller]");
  await expect
    .poll(() => viewport.locator("[data-tool-group-entry-index]").count())
    .toBeGreaterThan(2);
  const entry = viewport.locator('[data-tool-group-entry-index="1"]');
  const held = await entry.elementHandle();
  await entry.evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const selection = document.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
  });
  // Let selectionchange deliver, then move the reader past the inner
  // overscan (120 px) but inside the protection bound (8 rows beyond the
  // visible range): it stays mounted only because it is protected.
  await page.waitForTimeout(50);
  const entryHeight = (await entry.boundingBox())!.height;
  await innerScroller.evaluate((element, by) => {
    element.scrollTop += by;
  }, entryHeight * 7.5);
  await page.waitForTimeout(200);
  expect(await held!.evaluate((element) => element.isConnected)).toBe(true);
  expect(
    await page.evaluate(() => document.getSelection()?.toString().length ?? 0),
  ).toBeGreaterThan(0);
  // Far past it, protection releases and the window stays bounded.
  await innerScroller.evaluate((element) => {
    element.scrollTop += 20_000;
  });
  await expect.poll(() => held!.evaluate((element) => element.isConnected)).toBe(false);
  expect(await viewport.locator("[data-tool-group-entry-index]").count()).toBeLessThan(60);
});

test("focus inside a long group's viewport survives nearby inner scrolling", async ({ page }) => {
  await page.goto("/streaming-transcript?long=1&bigGroup=1500");
  await page.getByRole("button", { name: /^Show 1500 tool calls:/ }).click();
  const viewport = page.locator("[data-transcript-inner-viewport]");
  const innerScroller = viewport.locator("[data-virtuoso-scroller]");
  await expect
    .poll(() => viewport.locator("[data-tool-group-entry-index]").count())
    .toBeGreaterThan(2);
  const entry = viewport.locator('[data-tool-group-entry-index="1"]');
  const control = entry.locator("button, [tabindex]").first();
  await control.focus();
  const held = await control.elementHandle();
  const entryHeight = (await entry.boundingBox())!.height;
  // Past the inner overscan but inside the protection bound: the focused
  // control is neither unmounted nor blurred.
  await innerScroller.evaluate((element, by) => {
    element.scrollTop += by;
  }, entryHeight * 7.5);
  await page.waitForTimeout(200);
  expect(await held!.evaluate((element) => element.isConnected)).toBe(true);
  expect(await held!.evaluate((element) => document.activeElement === element)).toBe(true);
  // Far past it, protection releases and the window stays bounded.
  await innerScroller.evaluate((element) => {
    element.scrollTop += 20_000;
  });
  await expect.poll(() => held!.evaluate((element) => element.isConnected)).toBe(false);
  expect(await viewport.locator("[data-tool-group-entry-index]").count()).toBeLessThan(60);
});

test("a waiting group that fits its cap follows appended calls as it starts overflowing", async ({
  page,
}) => {
  await page.goto("/streaming-transcript?long=1&bigGroup=12&liveGroup=1");
  await page.getByRole("button", { name: /^Show 12 tool calls:/ }).click();
  const viewport = page.locator("[data-transcript-inner-viewport]");
  const inner = viewport.locator("[data-virtuoso-scroller]");
  const gap = () =>
    inner.evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop);
  await expect(viewport.locator('[data-transcript-part-id="tool-5011"]')).toBeVisible();
  await expect
    .poll(() => inner.evaluate((element) => element.scrollHeight - element.clientHeight))
    .toBe(0);
  await page.getByRole("button", { name: "Append group calls" }).click();
  await expect
    .poll(() => inner.evaluate((element) => element.scrollHeight - element.clientHeight))
    .toBeGreaterThan(0);
  await expect.poll(gap).toBeLessThanOrEqual(2);
  await expect(viewport.locator('[data-transcript-part-id="tool-5019"]')).toBeVisible();
  await page.getByRole("button", { name: "Append group calls" }).click();
  await expect(viewport.locator('[data-transcript-part-id="tool-5027"]')).toBeVisible();
  await expect.poll(gap).toBeLessThanOrEqual(2);
  // Once the reader leaves the inner end, later calls respect their place.
  await inner.evaluate((element) => {
    element.scrollTop = 0;
  });
  await expect.poll(gap).toBeGreaterThan(100);
  await page.getByRole("button", { name: "Append group calls" }).click();
  await expect(page.getByRole("button", { name: /^Fold 36 tool calls:/ })).toBeVisible();
  await expect.poll(() => inner.evaluate((element) => element.scrollTop)).toBe(0);
});

test("history prepended inside an open virtualized group preserves the visible call and its offset", async ({
  page,
}) => {
  await page.goto("/streaming-transcript?long=1&bigGroup=80");
  await page.getByRole("button", { name: /^Show 80 tool calls:/ }).click();
  const viewport = page.locator("[data-transcript-inner-viewport]");
  const inner = viewport.locator("[data-virtuoso-scroller]");
  await expect(viewport.locator('[data-transcript-part-id="tool-5000"]')).toBeVisible();
  await inner.evaluate((element) => {
    element.scrollTop = 900;
  });
  const visibleCall = () =>
    inner.evaluate((element) => {
      const top = element.getBoundingClientRect().top;
      const part = Array.from(
        element.querySelectorAll<HTMLElement>("[data-transcript-part-id]"),
      ).find((part) => part.getBoundingClientRect().bottom > top);
      return part
        ? { id: part.dataset.transcriptPartId!, offset: part.getBoundingClientRect().top - top }
        : null;
    });
  await expect
    .poll(async () => {
      const call = await visibleCall();
      return call !== null && call.id !== "tool-5000";
    })
    .toBe(true);
  const before = await visibleCall();
  await page.getByRole("button", { name: "Prepend group calls" }).click();
  await expect(page.getByRole("button", { name: /^Fold 90 tool calls:/ })).toBeVisible();
  await expect.poll(visibleCall).toEqual(before);
  expect(await viewport.locator("[data-tool-group-entry-index]").count()).toBeLessThan(60);
});
