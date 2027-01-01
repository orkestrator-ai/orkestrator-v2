import { expect, test, type Locator } from "@playwright/test";
import { expectPlaceHeld, holdPosition } from "./transcript-hold";
import { scrollQuiet } from "./scroll-quiet";
import { slowEveryFrame, waitForFrames } from "./slow-frames";
import { scrollDiagnostics, startAnchorProbe, stopAnchorProbe } from "./transcript-anchor-probe";

// What animates the layout around a held row. The probe is given these so that it
// can also sample slow WebKit frames, whose samples are all late (flake 10774).
const layoutAnimations = ".tool-group-fold-content, .tool-group-head-enter";

// Finish the fixture's React lifetime before Playwright closes its context.
// This stops view-owned polling, observers and scroll restoration while the
// page can still run their cleanup; all behavior assertions run beforehand.
test.afterEach(async ({ page }) => {
  if (page.isClosed()) return;
  const disposed = await page.evaluate(() => {
    const dispose = (window as unknown as { disposePagingTranscript?: () => void })
      .disposePagingTranscript;
    if (!dispose) return false;
    dispose();
    return true;
  });
  if (!disposed) return;
  await expect(page.locator("[data-paging-transcript]")).toHaveAttribute(
    "data-paging-transcript",
    "disposed",
  );
  await expect(page.locator("[data-transcript-scroller]")).toHaveCount(0);
});

for (const outcome of ["unavailable", "trimmed", "both"]) {
  test(`Claude archive header survives paging and remount when history is ${outcome}`, async ({
    page,
  }, testInfo) => {
    const bytes = page.getByText(
      "Earlier messages or tool activity were omitted to stay within the 16 MiB transcript limit.",
      { exact: true },
    );
    const unavailable = page.getByText(
      "Earlier messages in this conversation are not available here. The conversation itself is kept.",
      { exact: true },
    );
    const load = page.getByRole("button", { name: "Load earlier messages" });
    const capture = async (state: string, header: Locator) => {
      if (process.env.ORKESTRATOR_HISTORY_REVIEW_PREVIEWS !== "1") return;
      await header.locator("..").screenshot({
        path: `output/visual-previews/claude-archive-${state}-${testInfo.project.name}.png`,
        animations: "disabled",
      });
    };
    await page.goto(`/transcript-paging?bounded=1&restore=1&archive=${outcome}`);
    await expect(bytes).toBeVisible();
    if (outcome === "unavailable") await capture("before-paging", bytes);
    await load.press("Enter");
    await expect(bytes).toHaveCount(0);
    await load.press("Enter");
    const checkHeader = async () => {
      await expect(load).toHaveCount(0);
      if (outcome === "unavailable") await expect(bytes).toHaveCount(0);
      else await expect(bytes).toBeVisible();
      if (outcome === "trimmed") await expect(unavailable).toHaveCount(0);
      else await expect(unavailable).toBeVisible();
    };
    await checkHeader();
    await capture(outcome, outcome === "unavailable" ? unavailable : bytes);
    await page.getByRole("button", { name: "Switch environment" }).click();
    await page.getByRole("button", { name: "Return to transcript" }).click();
    await checkHeader();
    await page.reload();
    await expect(bytes).toBeVisible();
    await expect(load).toBeVisible();
  });
}

async function toolPosition(list: Locator, id: string) {
  return list.evaluate((el, partId) => {
    const tool = el.querySelector<HTMLElement>(`[data-transcript-part-id="${partId}"]`);
    if (!tool) return null;
    return {
      offset: tool.getBoundingClientRect().top - el.getBoundingClientRect().top,
      index: tool.closest<HTMLElement>("[data-chat-message-index]")?.dataset.chatMessageIndex,
    };
  }, id);
}
test("reviewer: a grown tool group stays expanded when its transcript tab is reopened", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/transcript-paging?reviewer=1&restore=1");
  const list = page.locator("[data-transcript-scroller]");
  const group = list.locator("[data-transcript-group-frame]");
  const retainedCall = group.locator('[data-transcript-part-id="call-4"]');
  const olderCall = group.locator('[data-transcript-part-id="call-0"]');
  const latestCall = group.locator('[data-transcript-part-id="call-7"]');
  const rowKey = () =>
    group.evaluate((element) =>
      element.closest("[data-chat-message-key]")?.getAttribute("data-chat-message-key"),
    );
  await group.getByRole("button", { name: /^Show 4 tool calls:/ }).click();
  await expect(retainedCall).toBeVisible();
  const originalRowKey = await rowKey();
  expect(originalRowKey).toMatch(/^row-4/);

  await page.getByRole("button", { name: "Load earlier messages", exact: true }).click();
  const fold = group.getByRole("button", { name: /^Fold 8 tool calls:/ });
  await expect(fold).toHaveAttribute("aria-expanded", "true");
  await expect.poll(rowKey).toBe(originalRowKey);
  await expect(olderCall).toBeVisible();

  await page.getByRole("button", { name: "Switch environment" }).click();
  await expect(list).toHaveCount(0);
  await page.getByRole("button", { name: "Return to transcript" }).click();
  await expect(fold).toHaveAttribute("aria-expanded", "true");
  // The new view builds its display row from the full snapshot. Provider
  // part anchors still identify the same card even without the old alias.
  await expect.poll(rowKey).toMatch(/^row-0/);
  await expect(olderCall).toBeVisible();
  await expect(retainedCall).toBeVisible();
  await expect(latestCall).toBeVisible();
});

for (const view of ["native", "reviewer"]) {
  for (const [mixed, bounded, slowFrames] of [
    [false, false, false],
    [true, false, false],
    // A view whose own byte bound cut it pages from the cursor it names (0232).
    ...(view === "native"
      ? [
          [true, true, false],
          [true, true, true],
        ]
      : []),
  ]) {
    test(`${view}: ${mixed ? "paging before prose" : "a same-minute page growing row zero"}${bounded ? " in a byte-bounded view" : ""} holds the original tool position${slowFrames ? " in slow frames" : ""}`, async ({
      page,
    }) => {
      const query = new URLSearchParams();
      if (view === "reviewer") query.set("reviewer", "1");
      if (mixed) query.set("mixed", "1");
      if (bounded) query.set("bounded", "1");
      await page.goto(`/transcript-paging?${query}`);
      const list = page.locator("[data-transcript-scroller]");
      const load = page.getByRole("button", { name: "Load earlier messages", exact: true });
      const check = async () => {
        await expect(list).toBeVisible();
        if (!mixed) {
          // The same-minute reads coalesce into one folded group. Open it, and
          // before scrolling to the top, since focusing it scrolls the list:
          // the page then grows a tall row, and the group must stay open as
          // older calls are coalesced in front of the ones it was opened with.
          // Retried, as an activation that lands while the freshly mounted list
          // is still settling its row sizes can miss the trigger.
          await expect(async () => {
            const show = list.getByRole("button", { name: /^Show \d+ tool calls:/ });
            if ((await show.count()) > 0) await show.first().press("Enter");
            await expect(list.getByRole("button", { name: /^Fold \d+ tool calls:/ })).toBeVisible({
              timeout: 1_000,
            });
          }).toPass();
          // Opening animates the group's height for 500ms; the dock can still
          // be finishing its initial collapse too. Establish the open view
          // before capturing the paging baseline. The cases below separately
          // exercise folding while a held-place restoration is in progress.
          await page.evaluate(async () => {
            await Promise.all(
              Array.from(
                document.querySelectorAll('.tool-group-fold-content, [data-testid="compose-dock"]'),
              )
                .flatMap((element) => element.getAnimations({ subtree: true }))
                .filter(
                  (animation) => animation.effect?.getComputedTiming().iterations !== Infinity,
                )
                .map((animation) => animation.finished),
            );
          });
        }
        await list.hover();
        await expect
          .poll(async () => {
            await page.mouse.wheel(0, -4000);
            const [button, viewport, top] = await Promise.all([
              load.boundingBox(),
              list.boundingBox(),
              list.evaluate((el) => el.scrollTop),
            ]);
            return (
              top <= 1 &&
              button !== null &&
              viewport !== null &&
              button.y >= viewport.y &&
              button.y + button.height <= viewport.y + viewport.height
            );
          })
          .toBe(true);
        // Newly mounted short groups have their full measured height, with no
        // fold-open animation to move the held tool after capture.
        if (mixed) {
          const bodies = list.locator('.tool-group-fold-content[data-state="open"]');
          expect(await bodies.count()).toBeGreaterThan(0);
          expect(
            await bodies.evaluateAll((elements) =>
              elements.every((element) => getComputedStyle(element).animationName === "none"),
            ),
          ).toBe(true);
        }
        await expect.poll(() => toolPosition(list, "call-40")).not.toBeNull();
        const before = (await toolPosition(list, "call-40"))!;
        expect(before.index).toBe(mixed ? "1" : "0");
        // Sample the held tool through the whole transition, not only once it
        // settles: a visible jump followed by recovery is a failure.
        if (slowFrames) await slowEveryFrame(page);
        await startAnchorProbe(list, "call-40", slowFrames ? layoutAnimations : undefined);
        await load.click();
        await expect(load).toHaveCount(0);
        await expect(page.getByRole("button", { name: "Loading…", exact: true })).toHaveCount(0);
        await expect
          .poll(async () => {
            const after = await toolPosition(list, "call-40");
            return after ? Math.abs(after.offset - before.offset) : Infinity;
          })
          .toBeLessThan(3);
        // Let late measurement and the restoration's own frames finish.
        if (slowFrames) await waitForFrames(page, 40);
        else await page.waitForTimeout(800);
        const probe = await stopAnchorProbe(list);
        expect(probe.count).toBeGreaterThan(10);
        expect(probe.missing).toBe(0);
        expect(probe.maxError).toBeLessThanOrEqual(2);
        const diagnostics = await scrollDiagnostics(list);
        expect(diagnostics.staleCallbacksRefused ?? 0).toBeGreaterThanOrEqual(0);
        const after = (await toolPosition(list, "call-40"))!;
        if (mixed) expect(Number(after.index)).toBeGreaterThan(Number(before.index));
        else expect(after.index).toBe("0");
        if (mixed) {
          // The page added rows above: the transcript itself moved down.
          await expect.poll(() => list.evaluate((el) => el.scrollTop)).toBeGreaterThan(500);
        } else {
          // The page merged older calls into the open group, which scrolls
          // them in its own bounded viewport: that viewport moved instead.
          await expect
            .poll(() =>
              list.evaluate(
                (el) =>
                  el.querySelector<HTMLElement>(
                    "[data-transcript-inner-viewport] [data-virtuoso-scroller]",
                  )?.scrollTop ?? 0,
              ),
            )
            .toBeGreaterThan(500);
        }
      };
      await check();
      await page.getByRole("button", { name: "Switch environment" }).click();
      await page.getByRole("button", { name: "Return to transcript" }).click();
      await expect(list).toBeVisible();
      await page.reload();
      await check();
    });
  }
}

for (const view of ["native", "reviewer"]) {
  test(`${view}: find reaches a prepended row after the base index moved`, async ({ page }) => {
    const query = new URLSearchParams({ mixed: "1" });
    if (view === "reviewer") query.set("reviewer", "1");
    await page.goto(`/transcript-paging?${query}`);
    const list = page.locator("[data-transcript-scroller]");
    await expect(list).toBeVisible();
    await list.hover();
    const load = page.getByRole("button", { name: "Load earlier messages", exact: true });
    await expect
      .poll(async () => {
        await page.mouse.wheel(0, -4000);
        return (await load.count()) > 0 && (await load.isVisible());
      })
      .toBe(true);
    await load.click();
    await expect(load).toHaveCount(0);
    // 80 display rows were prepended: Virtuoso's base index moved by 80, and
    // a match in the new history must still resolve to its own local row.
    await list.click({ position: { x: 20, y: 20 } });
    await page.keyboard.press(process.platform === "darwin" ? "Meta+f" : "Control+f");
    const input = page.getByRole("textbox", { name: "Find in chat" });
    await expect(input).toBeVisible();
    await input.fill("Reached stop 3.");
    await expect(page.getByText(/^1 of 1$/)).toBeVisible();
    // By its whole sentence: `row-3` also begins the keys of rows 30 to 39, which
    // are on screen until find has moved the list (flake 10971).
    const row = list
      .locator("[data-chat-message-index]")
      .filter({ hasText: "Reached stop 3." })
      .first();
    await expect(row).toBeVisible();
    // Read where find comes to rest. On the way the list takes the row out and
    // puts it back within one frame, and a read in between finds no list.
    await scrollQuiet(list);
    const placed = await row.evaluate((element) => {
      const scroller = element.closest<HTMLElement>("[data-transcript-scroller]")!;
      const box = element.getBoundingClientRect();
      const viewport = scroller.getBoundingClientRect();
      return {
        index: Number(element.dataset.chatMessageIndex),
        inView: box.bottom > viewport.top && box.top < viewport.bottom,
        atEnd: scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop < 2,
      };
    });
    // row-3's prose is the 7th display row (two per source row, prose first).
    expect(placed.index).toBeLessThan(10);
    expect(placed.inView).toBe(true);
    expect(placed.atEnd).toBe(false);
  });
}

// The page is held 1.5 s, longer than the native tab's 500–1500 ms background
// poll, so in the native view a poll always lands while it is in flight and
// must not retire it (0483, 1602).
for (const view of ["native", "reviewer"] as const) {
  test(`${view}: a reader who moves while a page loads is held where they moved to`, async ({
    page,
  }) => {
    await page.goto(`/transcript-paging?mixed=1&slow=1${view === "reviewer" ? "&reviewer=1" : ""}`);
    const list = page.locator("[data-transcript-scroller]");
    await expect(list).toBeVisible();
    await list.hover();
    const load = page.getByRole("button", { name: "Load earlier messages", exact: true });
    await expect
      .poll(async () => {
        await page.mouse.wheel(0, -4000);
        return (await load.count()) > 0 && (await load.isVisible());
      })
      .toBe(true);
    await load.click();
    const loading = page.getByRole("button", { name: "Loading…", exact: true });
    await expect(loading).toBeVisible();
    // The page is held for 1.5 s. Move away from where it was requested and let
    // the wheel settle, then hold whichever tool is now nearest the top.
    await page.mouse.wheel(0, 360);
    await page.waitForTimeout(400);
    await expect(loading).toBeVisible();
    const held = await list.evaluate((el) => {
      const top = el.getBoundingClientRect().top;
      const tools = Array.from(
        el.querySelectorAll<HTMLElement>("[data-transcript-part-id^='call-']"),
      );
      return tools.find((tool) => tool.getBoundingClientRect().top - top >= 0)?.dataset
        .transcriptPartId;
    });
    expect(held).toBeDefined();
    expect(held).not.toBe("call-40");
    const before = (await toolPosition(list, held!))!;
    await startAnchorProbe(list, held!);
    await expect(loading).toHaveCount(0, { timeout: 5_000 });
    // Let late measurement and the restoration's own frames finish.
    await page.waitForTimeout(800);
    const probe = await stopAnchorProbe(list);
    expect(probe.count).toBeGreaterThan(10);
    expect(probe.missing).toBe(0);
    expect(probe.maxError).toBeLessThanOrEqual(2);
    const after = (await toolPosition(list, held!))!;
    expect(Math.abs(after.offset - before.offset)).toBeLessThan(3);
    // The page really did land above the reader.
    expect(Number(after.index)).toBeGreaterThan(Number(before.index) + 40);
  });
}

// A history page has its own request identity: the live tail's reads, which
// keep landing every 500–1500 ms while the agent streams, neither cancel it nor
// are cancelled by it. Held for 3 s, it must still land on a single click,
// above the rows the stream aged out meanwhile, with every row once.
test("native: a page held 3 s while the agent streams lands on one click and holds the reader", async ({
  page,
}) => {
  await page.goto("/transcript-paging?mixed=1&stream=1&delay=3000");
  const list = page.locator("[data-transcript-scroller]");
  await expect(list).toBeVisible();
  await list.hover();
  const load = page.getByRole("button", { name: "Load earlier messages", exact: true });
  await expect
    .poll(async () => {
      await page.mouse.wheel(0, -4000);
      const top = await list.evaluate((el) => el.scrollTop);
      return (
        top <= 1 &&
        (await load.count()) > 0 &&
        (await load.isVisible()) &&
        (await toolPosition(list, "call-40")) !== null
      );
    })
    .toBe(true);
  // Let the wheel settle before capturing the place to hold.
  await page.waitForTimeout(400);
  const before = (await toolPosition(list, "call-40"))!;
  await startAnchorProbe(list, "call-40");
  await load.click();
  const loading = page.getByRole("button", { name: "Loading…", exact: true });
  await expect(loading).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(
        () => (window as unknown as { pagingFixtureRequests: string[] }).pagingFixtureRequests,
      ),
    )
    .toEqual(["before-40"]);
  // Start the stream after the request goes out, then check the applied
  // projection and the response counter in the same browser evaluation.
  await page.evaluate(() =>
    (window as unknown as { startPagingFixtureStream: () => void }).startPagingFixtureStream(),
  );
  await expect
    .poll(() =>
      page.evaluate(() => {
        const fixture = window as unknown as {
          pagingFixtureResponses: () => number;
          pagingFixtureRowIds: () => string[];
        };
        return (
          fixture.pagingFixtureResponses() === 0 &&
          fixture.pagingFixtureRowIds().some((id) => id.startsWith("streamed-"))
        );
      }),
    )
    .toBe(true);
  await expect(loading).toHaveCount(0, { timeout: 10_000 });
  // Let late measurement and the restoration's own frames finish.
  await page.waitForTimeout(800);
  const probe = await stopAnchorProbe(list);

  // One click, one request, and it landed.
  expect(
    await page.evaluate(
      () => (window as unknown as { pagingFixtureRequests: string[] }).pagingFixtureRequests,
    ),
  ).toEqual(["before-40"]);
  const rowIds = await page.evaluate(() =>
    (window as unknown as { pagingFixtureRowIds: () => string[] }).pagingFixtureRowIds(),
  );
  expect(new Set(rowIds).size).toBe(rowIds.length);
  expect(rowIds[0]).toBe("row-0");
  expect(rowIds.indexOf("row-39") + 1).toBe(rowIds.indexOf("row-40"));
  expect(rowIds.at(-1)).toMatch(/^streamed-/);
  await expect(load).toHaveCount(0);

  // The reader's place held through the merge.
  expect(probe.count).toBeGreaterThan(10);
  expect(probe.missing).toBe(0);
  expect(probe.maxError).toBeLessThanOrEqual(2);
  const after = (await toolPosition(list, "call-40"))!;
  expect(Math.abs(after.offset - before.offset)).toBeLessThan(3);
  expect(Number(after.index)).toBeGreaterThan(Number(before.index) + 40);
});

for (const view of ["native", "reviewer"] as const) {
  for (const reducedMotion of ["no-preference", "reduce"] as const) {
    test(`${view}: paging folds a visible short group during held-place restoration with ${reducedMotion} motion`, async ({
      page,
    }) => {
      await page.emulateMedia({ reducedMotion });
      await page.goto(`/transcript-paging?short=1${view === "reviewer" ? "&reviewer=1" : ""}`);
      const list = page.locator("[data-transcript-scroller]");
      await list.hover();
      const load = page.getByRole("button", { name: "Load earlier messages", exact: true });
      await expect
        .poll(async () => {
          await page.mouse.wheel(0, -4000);
          return await list.evaluate((element) => element.scrollTop <= 1);
        })
        .toBe(true);
      await expect(load).toBeVisible();
      await page.waitForTimeout(400);
      const group = list.locator("[data-transcript-group-frame]").first();
      await expect(group.getByRole("button", { name: /^Read .*success$/ })).toHaveCount(2);
      // Hold the group frame while the original member rows are replaced by
      // the newest call's summary during restoration.
      const anchor = "css:[data-transcript-group-frame]";
      await startAnchorProbe(list, anchor);
      await load.click();
      await expect(load).toHaveCount(0);
      const show = list.getByRole("button", { name: /^Show 60 tool calls:/ });
      await expect(show).toHaveAttribute("aria-expanded", "false");
      await expect(list.getByRole("button", { name: /^Read .*success$/ })).toHaveCount(0);
      await page.evaluate(async () => {
        await Promise.all(
          Array.from(
            document.querySelectorAll(".tool-group-fold-content, .tool-group-head-enter"),
          ).flatMap((element) => element.getAnimations().map((animation) => animation.finished)),
        );
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 0))),
        );
      });
      await expect(group.locator('[data-transcript-part-id="call-59"]')).toHaveCount(1);
      await expect.poll(() => list.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
      await expect(group.locator('[data-transcript-part-id="call-58"]')).toHaveCount(0);
      const probe = await stopAnchorProbe(list);
      expect(probe.count).toBeGreaterThan(0);
      expect(probe.missing).toBe(0);
      expect(
        probe.maxError,
        JSON.stringify({
          expected: probe.expected,
          trace: probe.trace
            .filter((sample) => Math.abs(sample[1]! - probe.expected) > 2)
            .slice(0, 8),
          diagnostics: await scrollDiagnostics(list),
        }),
      ).toBeLessThanOrEqual(2);
    });
  }
}

/**
 * The live shape of a long tool-only conversation (#1243): the 100-row
 * window is one folded group of 100 calls and the answer. History merges
 * into that group, so a page adds no display row (only the prompt, once it
 * arrives), and the folded line keeps the newest call's part id throughout.
 */
async function foldedGroupAtTop(page: import("@playwright/test").Page, query: URLSearchParams) {
  await page.goto(`/transcript-paging?${query}`);
  const list = page.locator("[data-transcript-scroller]");
  await expect(list).toBeVisible();
  // The compose dock overlays the bottom of the scroller, and in a short touch
  // viewport (300 px, 40 px touch buttons) it covers the scroller's centre.
  // Hover near the top-left corner, which the dock never reaches, so the
  // wheel below still lands on the transcript.
  await list.hover({ position: { x: 20, y: 20 } });
  const load = page.getByRole("button", { name: "Load earlier messages", exact: true });
  await expect
    .poll(async () => {
      await page.mouse.wheel(0, -4000);
      const [button, viewport, top] = await Promise.all([
        load.boundingBox(),
        list.boundingBox(),
        list.evaluate((el) => el.scrollTop),
      ]);
      if (!(
        top <= 1 &&
        button !== null &&
        viewport !== null &&
        button.y >= viewport.y &&
        button.y + button.height <= viewport.y + viewport.height
      )) {
        return false;
      }
      // The button is reachable: nothing (the compose dock above all) covers it.
      return await load.evaluate((el) => {
        const box = el.getBoundingClientRect();
        const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
        return hit !== null && el.contains(hit);
      });
    })
    .toBe(true);
  await expect(list.getByRole("button", { name: /^Show 100 tool calls:/ })).toBeVisible();
  return { list, load };
}

/** The folded line's place, the list's scroll range and the controller's last outcome. */
async function foldedLine(list: Locator) {
  return list.evaluate((el) => {
    const line = el.querySelector<HTMLElement>('[data-transcript-part-id="call-149"]');
    const diagnostics = (
      el as unknown as { orkTranscriptScrollDiagnostics?: () => { lastOutcome?: string } }
    ).orkTranscriptScrollDiagnostics?.();
    return {
      offset: line ? line.getBoundingClientRect().top - el.getBoundingClientRect().top : null,
      index: Number(
        line?.closest<HTMLElement>("[data-chat-message-index]")?.dataset.chatMessageIndex,
      ),
      visible:
        line !== null &&
        line.getBoundingClientRect().bottom > el.getBoundingClientRect().top &&
        line.getBoundingClientRect().top < el.getBoundingClientRect().top + el.clientHeight,
      count: line?.textContent?.match(/(\d+) tool calls/)?.[1],
      scrollTop: el.scrollTop,
      maxScrollTop: Math.max(0, el.scrollHeight - el.clientHeight),
      outcome: diagnostics?.lastOutcome,
    };
  });
}

for (const view of ["native", "reviewer"]) {
  test(`${view}: a page coalescing into the folded group at the top holds its line`, async ({
    page,
  }) => {
    const query = new URLSearchParams({ stops: "150", paged: "12", prompt: "1" });
    if (view === "reviewer") query.set("reviewer", "1");
    const { list, load } = await foldedGroupAtTop(page, query);
    const before = await foldedLine(list);
    expect(before.offset).not.toBeNull();
    await startAnchorProbe(list, "call-149");
    await load.click();
    // Twelve calls merged into the group; no display row was added above it.
    await expect.poll(async () => (await foldedLine(list)).count).toBe("112");
    await expect(load).toBeVisible();
    await page.waitForTimeout(800);
    const probe = await stopAnchorProbe(list);
    expect(probe.count, "painted anchor samples across the history merge").toBeGreaterThan(0);
    expect(probe.missing).toBe(0);
    expect(probe.maxError).toBeLessThanOrEqual(2);
  });

  // The page brings the prompt, the one display row above the group. With room
  // to scroll the line is held exactly; a transcript that then fits its
  // viewport cannot scroll, so the controller ends clamped at the top and the
  // prompt pushes the line down (the 124 px the live spec reported). The
  // reviewer view hides the workflow's prompts, so only the native tab has it.
  for (const height of view === "native" ? [300, 1000] : []) {
    test(`${view}: the prompt landing above the folded group at ${height} px`, async ({ page }) => {
      await page.setViewportSize({ width: page.viewportSize()!.width, height });
      const query = new URLSearchParams({ stops: "150", prompt: "1" });
      if (view === "reviewer") query.set("reviewer", "1");
      const { list, load } = await foldedGroupAtTop(page, query);
      const before = await foldedLine(list);
      await startAnchorProbe(list, "call-149");
      await load.click();
      await expect(load).toHaveCount(0);
      await expect(list.locator('[data-chat-message-key="prompt"]')).toHaveCount(1);
      await expect.poll(async () => (await foldedLine(list)).outcome).toMatch(/converged|clamped/);
      await page.waitForTimeout(800);
      const probe = await stopAnchorProbe(list);
      const after = await foldedLine(list);
      expect(probe.count, "painted anchor samples across the prompt merge").toBeGreaterThan(0);
      expect(probe.missing).toBe(0);
      // Where the list must stand to hold the line, as far as it can scroll.
      const hold = holdPosition(
        { ...before, offset: before.offset! },
        { ...after, offset: after.offset! },
      );
      expectPlaceHeld(
        {
          anchorStop: 149,
          anchorIndexBefore: before.index,
          anchorAfter: after,
          hold,
          scrollTopAfter: after.scrollTop,
        },
        `${view}: prompt landing at ${height} px`,
      );
      expect(hold.errorPx).toBeLessThanOrEqual(1);
      if (height === 300) {
        expect(hold.clampedPx).toBe(0);
        expect(after.outcome).toBe("converged");
        expect(after.scrollTop).toBeGreaterThan(0);
        expect(probe.maxError).toBeLessThanOrEqual(2);
      } else {
        expect(after.maxScrollTop).toBe(0);
        expect(hold.clampedPx).toBeGreaterThan(8);
        expect(after.outcome).toBe("clamped");
        expect(after.offset! - before.offset!).toBeGreaterThan(8);
      }
    });
  }
}

test("native: history pages in without a click, opening with a page and paging near the top", async ({
  page,
}) => {
  // 300 source rows: a 100-row live tail and 200 earlier rows served 20 at a time.
  await page.goto("/transcript-paging?auto=1&mixed=1&stops=300&paged=20");
  const list = page.locator("[data-transcript-scroller]");
  await expect(list).toBeVisible();
  // One page is fetched above the live window before anyone scrolls, and no
  // more while the reader stays at the bottom.
  const requests = () =>
    page.evaluate(
      () => (window as unknown as { pagingFixtureRequests: string[] }).pagingFixtureRequests,
    );
  await expect.poll(requests).toEqual(["before-200"]);
  await page.waitForTimeout(500);
  expect(await requests()).toEqual(["before-200"]);

  // Reading towards the top keeps paging, down to the first row. Each step
  // wheels the reader all the way to the head, so every step waits only on the
  // next automatic page landing. A fixed 4000 px step needed some twenty of the
  // poll's one-second steps to cross the 300 rows, about 22 s of the test's
  // 30 s before any page was slow (1602).
  await list.hover();
  await expect
    .poll(
      async () => {
        const top = await list.evaluate((element) => element.scrollTop);
        await page.mouse.wheel(0, -(top + 1_000));
        return list.getByText("Reached stop 0.", { exact: true }).count();
      },
      { timeout: 30_000 },
    )
    .toBe(1);
  await expect(
    page.getByRole("button", { name: "Load earlier messages", exact: true }),
  ).toHaveCount(0);
});

test("native: a held row that keeps changing past the revision budget does not flicker", async ({
  page,
}) => {
  await page.clock.install();
  await page.goto("/transcript-paging?auto=1&mixed=1&stops=300&paged=20");
  const list = page.locator("[data-transcript-scroller]");
  await expect(list).toBeVisible();
  const fixture = () =>
    page.evaluate(() => {
      const paging = window as unknown as {
        pagingFixtureRequests: string[];
        pagingFixtureRowCount: () => number;
      };
      return { requests: paging.pagingFixtureRequests, rows: paging.pagingFixtureRowCount() };
    });
  // The opening page: the 100-row tail, its closing answer, and 20 earlier rows.
  await expect.poll(async () => (await fixture()).rows, { timeout: 15_000 }).toBe(121);
  await expect(page.getByRole("button", { name: "Loading…", exact: true })).toHaveCount(0);
  const before = (await fixture()).requests.length;

  await page.evaluate(() => {
    const probe = { loadingFrames: 0, fewestRows: Number.MAX_SAFE_INTEGER, frames: 0 };
    (window as unknown as { flickerProbe: typeof probe }).flickerProbe = probe;
    const sample = () => {
      probe.frames += 1;
      probe.fewestRows = Math.min(
        probe.fewestRows,
        (window as unknown as { pagingFixtureRowCount: () => number }).pagingFixtureRowCount(),
      );
      const loading = [...document.querySelectorAll("button")].some(
        (button) => button.textContent === "Loading…",
      );
      if (loading) probe.loadingFrames += 1;
      requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
    (window as unknown as { startPagingFixtureChurn: () => void }).startPagingFixtureChurn();
  });
  // The first changed token starts a reread immediately. Subsequent polls
  // must retain the rows until the 30-second interval permits another read.
  await page.clock.runFor(9_000);
  await expect.poll(async () => (await fixture()).requests.length - before).toBe(1);
  const probe = await page.evaluate(
    () =>
      (
        window as unknown as {
          flickerProbe: { loadingFrames: number; fewestRows: number; frames: number };
        }
      ).flickerProbe,
  );
  expect(probe.frames).toBeGreaterThan(0);
  expect(probe.fewestRows).toBe(121);
  expect(probe.loadingFrames).toBe(0);
  expect((await fixture()).requests.length - before).toBe(1);
});

test("native: the automatic opening page keeps following subsequent live rows", async ({
  page,
}) => {
  await page.goto("/transcript-paging?auto=1&mixed=1&stops=300&paged=20&slow=1");
  const list = page.locator("[data-transcript-scroller]");
  const distanceFromBottom = () =>
    list.evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop);
  await expect(list).toBeVisible();
  await expect.poll(distanceFromBottom).toBeLessThanOrEqual(2);
  await expect
    .poll(() =>
      page.evaluate(
        () => (window as unknown as { pagingFixtureRequests: string[] }).pagingFixtureRequests,
      ),
    )
    .toEqual(["before-200"]);
  // Wait for the page to land, not merely for its request to start.
  await expect(page.getByRole("button", { name: "Loading…", exact: true })).toHaveCount(0);
  await expect.poll(distanceFromBottom).toBeLessThanOrEqual(2);
  const before = await list.evaluate((element) => element.scrollTop);
  await page.evaluate(() =>
    (window as unknown as { appendPagingFixtureRows: () => void }).appendPagingFixtureRows(),
  );
  await expect(list.getByText("Live message 11", { exact: true })).toBeInViewport();
  await expect.poll(distanceFromBottom).toBeLessThanOrEqual(2);
  await expect.poll(() => list.evaluate((element) => element.scrollTop)).toBeGreaterThan(before);
});

test("coarse-pointer targets keep the composer gap and preserve transcript row heights", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "mobile-chromium", "touch layout");
  await page.goto("/transcript-paging");
  const dock = page.getByTestId("compose-dock");
  const actions = page.locator("[data-message-actions]").last();
  await expect(actions).toBeVisible();
  await expect(dock).toBeVisible();
  await dock.evaluate(async (element) => {
    await Promise.all(
      element
        .getAnimations({ subtree: true })
        .filter((animation) => animation.effect?.getComputedTiming().iterations !== Infinity)
        .map((animation) => animation.finished),
    );
  });
  const before = await actions.evaluate((element) => ({
    height: element.getBoundingClientRect().height,
    row: element.closest("[data-chat-message-key]")!.getBoundingClientRect().height,
    dock: document.querySelector('[data-testid="compose-dock"]')!.getBoundingClientRect().height,
  }));
  const toolbar = dock.locator("[data-native-compose-toolbar]");
  await expect(toolbar).toHaveCSS("padding-top", "12px");
  for (const button of await toolbar.locator("button").all()) {
    const box = await button.boundingBox();
    expect(box!.height).toBeGreaterThanOrEqual(40);
    expect(box!.width).toBeGreaterThanOrEqual(40);
  }
  const action = actions.locator("button").first();
  const hitArea = await action.evaluate((element) => {
    const style = getComputedStyle(element, "::after");
    const box = element.getBoundingClientRect();
    return {
      height: parseFloat(style.minHeight),
      width: box.width,
      receivesExpandedHit:
        document.elementFromPoint(box.x + box.width / 2, box.bottom + 8)?.closest("button") ===
        element,
      coversPreviousContent:
        document
          .elementFromPoint(
            box.x + box.width / 2,
            element
              .closest("[data-message-actions]")!
              .parentElement!.previousElementSibling!.getBoundingClientRect().bottom - 1,
          )
          ?.closest("button") === element,
    };
  });
  expect(hitArea.height).toBeGreaterThanOrEqual(40);
  expect(hitArea.width).toBeGreaterThanOrEqual(40);
  expect(hitArea.receivesExpandedHit).toBe(true);
  expect(hitArea.coversPreviousContent).toBe(false);
  // Compare against the mouse-size geometry without changing content or font.
  await page.addStyleTag({
    content: `
    [data-native-compose-toolbar] button { min-height: 0 !important; min-width: 0 !important; }
    [data-message-actions] button { min-width: 0 !important; }
  `,
  });
  const after = await actions.evaluate((element) => ({
    height: element.getBoundingClientRect().height,
    row: element.closest("[data-chat-message-key]")!.getBoundingClientRect().height,
    dock: document.querySelector('[data-testid="compose-dock"]')!.getBoundingClientRect().height,
  }));
  expect(before.height).toBe(after.height);
  expect(before.row).toBe(after.row);
  // Only the taller touch buttons (40px instead of 28px) grow the dock.
  expect(before.dock).toBe(after.dock + 12);
});

// A cold tab paints a bounded first window (native-sessions 9), then forces
// the full live window after paint. That snapshot prepends rows above the
// preview; a reader who scrolled away from the bottom meanwhile keeps the
// same row at the same offset when it lands.
for (const slowFrames of [false, true]) {
  test(`native: widening the first window holds a reader who scrolled up${slowFrames ? " in slow frames" : ""}`, async ({
    page,
  }) => {
    await page.goto("/transcript-paging?short=1&first=1");
    const list = page.locator("[data-transcript-scroller]");
    const fixture = () =>
      page.evaluate(() => {
        const target = window as unknown as {
          pagingFixtureFirstReads: () => number;
          pagingFixtureFullReadPending: () => boolean;
          pagingFixtureRowIds: () => string[];
        };
        return {
          firstReads: target.pagingFixtureFirstReads(),
          fullPending: target.pagingFixtureFullReadPending(),
          rows: target.pagingFixtureRowIds(),
        };
      });
    await expect(list.getByText("Later message 19", { exact: true })).toBeVisible();
    // The preview painted and its widening read is held.
    await expect.poll(async () => (await fixture()).fullPending).toBe(true);
    // StrictMode mounts the tab twice, so more than one cold read asks for it.
    expect((await fixture()).firstReads).toBeGreaterThanOrEqual(1);
    expect((await fixture()).rows).toEqual(Array.from({ length: 12 }, (_, i) => `after-${i + 8}`));
    expect(await list.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(200);

    await list.hover();
    await page.mouse.wheel(0, -240);
    await expect
      .poll(() => list.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop))
      .toBeGreaterThan(100);
    // Let the wheel settle, then hold the first preview row whose top is on screen.
    await page.waitForTimeout(400);
    const held = await list.evaluate((el) => {
      const top = el.getBoundingClientRect().top;
      return Array.from(
        el.querySelectorAll<HTMLElement>("[data-transcript-part-id^='after-part-']"),
      )
        .find((part) => part.getBoundingClientRect().top - top >= 0)
        ?.getAttribute("data-transcript-part-id");
    });
    expect(held).toBeDefined();
    const offsetOf = () =>
      list.evaluate((el, id) => {
        const part = el.querySelector<HTMLElement>(`[data-transcript-part-id="${id}"]`);
        return part ? part.getBoundingClientRect().top - el.getBoundingClientRect().top : null;
      }, held!);
    const before = await offsetOf();
    expect(before).not.toBeNull();
    if (slowFrames) await slowEveryFrame(page);
    await startAnchorProbe(list, held!, slowFrames ? layoutAnimations : undefined);

    await page.evaluate(() =>
      (
        window as unknown as { releasePagingFixtureFullRead: () => void }
      ).releasePagingFixtureFullRead(),
    );
    await expect.poll(async () => (await fixture()).rows.length).toBe(23);
    // Let late measurement and any restoration frames finish.
    if (slowFrames) await waitForFrames(page, 40);
    else await page.waitForTimeout(800);
    const probe = await stopAnchorProbe(list);
    expect(probe.count).toBeGreaterThan(10);
    expect(probe.missing).toBe(0);
    expect(probe.maxError).toBeLessThanOrEqual(2);
    const after = await offsetOf();
    expect(Math.abs(after! - before!)).toBeLessThan(3);
    // The full snapshot really did land above the reader, once per row.
    const rows = (await fixture()).rows;
    expect(rows.slice(0, 3)).toEqual(["row-58", "row-59", "answer"]);
    expect(new Set(rows).size).toBe(rows.length);
  });
}

test("native: a reader following the first window still follows once it widens", async ({
  page,
}) => {
  await page.goto("/transcript-paging?short=1&first=1");
  const list = page.locator("[data-transcript-scroller]");
  const distanceFromBottom = () =>
    list.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);
  const fullPending = () =>
    page.evaluate(() =>
      (
        window as unknown as { pagingFixtureFullReadPending: () => boolean }
      ).pagingFixtureFullReadPending(),
    );
  await expect(list.getByText("Later message 19", { exact: true })).toBeVisible();
  await expect.poll(fullPending).toBe(true);
  await expect.poll(distanceFromBottom).toBeLessThanOrEqual(2);
  await page.evaluate(() =>
    (
      window as unknown as { releasePagingFixtureFullRead: () => void }
    ).releasePagingFixtureFullRead(),
  );
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (window as unknown as { pagingFixtureRowIds: () => string[] }).pagingFixtureRowIds()
            .length,
      ),
    )
    .toBe(23);
  await page.waitForTimeout(400);
  await expect.poll(distanceFromBottom).toBeLessThanOrEqual(2);
  await page.evaluate(() =>
    (window as unknown as { appendPagingFixtureRows: () => void }).appendPagingFixtureRows(),
  );
  await expect(list.getByText("Live message 11", { exact: true })).toBeInViewport();
  await expect.poll(distanceFromBottom).toBeLessThanOrEqual(2);
});
