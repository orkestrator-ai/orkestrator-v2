import { expect, test } from "@playwright/test";
import type {} from "./fixture/RichTranscriptPerfFixture";

test("timer-less streams advance only on external ticks and stop accepting ticks after stop", async ({
  page,
}) => {
  // Install before navigation so every timer in the fixture shares this clock.
  await page.clock.install();
  await page.goto("/rich-transcript-perf");
  await expect.poll(() => page.evaluate(() => window.__richPerf?.ready)).toBe(true);
  const initial = await page.evaluate(() => ({
    messages: window.__richPerf!.messageCount(),
    ...window.__richPerf!.counters(),
  }));
  await page.evaluate(() => window.__richPerf!.startStream(0, 12));
  await expect
    .poll(() => page.evaluate(() => window.__richPerf!.messageCount()))
    .toBe(initial.messages + 1);
  await page.clock.runFor(500);
  expect(await page.evaluate(() => window.__richPerf!.counters().streamTicks)).toBe(
    initial.streamTicks,
  );

  await page.evaluate(() => {
    window.__richPerf!.streamTick();
    window.__richPerf!.streamTick();
    window.__richPerf!.streamTick();
  });
  expect(await page.evaluate(() => window.__richPerf!.counters())).toMatchObject({
    streamTicks: initial.streamTicks + 3,
    streamChars: initial.streamChars + 36,
  });
  // Multiple ticks in one browser task must accumulate in the rendered row.
  // The store includes all 3,000 messages even when the virtualizer is
  // showing history. Bring the appended row into the render window before
  // checking its contents. Automatic follow is covered by the next test.
  await page.evaluate((index) => window.__richPerf!.scrollToIndex(index), initial.messages);
  const row = page.locator('[data-chat-message-key^="perf-stream-"]').last();
  await expect(row).toContainText("Here is the generated module:");
  await expect(row).toContainText("export interface Sample999 {\n  id: s");

  await page.evaluate(() => {
    window.__richPerf!.stopStream();
    window.__richPerf!.streamTick();
  });
  await page.clock.runFor(500);
  expect(await page.evaluate(() => window.__richPerf!.counters().streamTicks)).toBe(
    initial.streamTicks + 3,
  );

  await page.evaluate(() => {
    window.__richPerf!.startStream(-1, 7);
    window.__richPerf!.streamTick();
  });
  await expect
    .poll(() => page.evaluate(() => window.__richPerf!.messageCount()))
    .toBe(initial.messages + 2);
  await page.clock.runFor(500);
  expect(await page.evaluate(() => window.__richPerf!.counters())).toMatchObject({
    streamTicks: initial.streamTicks + 4,
    streamChars: initial.streamChars + 43,
  });
  await page.evaluate(() => window.__richPerf!.stopStream());
});

test("a stream started while following the tail is followed into the render window", async ({
  page,
}) => {
  // The test above scrolls to the streamed row itself; this one checks that
  // the transcript brings it into view on its own. The precondition is set
  // explicitly: the reader is at the tail before the stream starts, which is
  // when automatic follow applies.
  await page.goto("/rich-transcript-perf");
  await expect.poll(() => page.evaluate(() => window.__richPerf?.ready)).toBe(true);
  const scroller = page.locator('[data-transcript-scroller="true"]');
  await expect(scroller).toBeVisible();
  await page.evaluate(() => window.__richPerf!.scrollToBottom());
  await expect
    .poll(() => scroller.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop))
    .toBeLessThanOrEqual(1);
  const initial = await page.evaluate(() => window.__richPerf!.messageCount());

  // A timer-less stream (no interval), advanced by explicit ticks.
  await page.evaluate(() => {
    window.__richPerf!.startStream(0, 12);
    window.__richPerf!.streamTick();
    window.__richPerf!.streamTick();
    window.__richPerf!.streamTick();
  });
  await expect.poll(() => page.evaluate(() => window.__richPerf!.messageCount())).toBe(initial + 1);

  // No scrollToIndex: the appended row must be mounted and visible through
  // follow alone, with every tick's text in it. A fresh page holds exactly
  // one streamed row.
  const row = page.locator('[data-chat-message-key^="perf-stream-"]');
  await expect(row).toHaveCount(1);
  await expect(row).toBeInViewport();
  await expect(row).toContainText("Here is the generated module:");
  await expect(row).toContainText("export interface Sample999 {\n  id: s");
  await expect
    .poll(() => scroller.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop))
    .toBeLessThanOrEqual(1);
  await page.evaluate(() => window.__richPerf!.stopStream());
});
