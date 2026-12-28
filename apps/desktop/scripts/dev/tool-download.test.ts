import { describe, expect, test } from "bun:test";
import type { RuntimeToolDownload } from "../../electron/runtime-profile.js";
import {
  ReadinessClock,
  TOOL_DOWNLOAD_LIMIT_MS,
  TOOL_DOWNLOAD_STALL_MS,
  toolDownloadPublisher,
} from "./tool-download.js";

function fakeClock() {
  let at = 0;
  return { now: () => at, advance: (ms: number) => void (at += ms) };
}

const download = (bytesReceived: number, bytesTotal = 100_000_000): RuntimeToolDownload => ({
  tools: ["codex"],
  bytesReceived,
  bytesTotal,
});

describe("ReadinessClock", () => {
  test("stands still while tools download and runs before and after", () => {
    const time = fakeClock();
    const lines: string[] = [];
    const clock = new ReadinessClock(120_000, (line) => lines.push(line), time.now);
    time.advance(20_000);
    clock.observe(undefined);
    expect(clock.remainingMs()).toBe(100_000);
    // Ten minutes on a slow link, a megabyte every ten seconds.
    for (let megabytes = 1; megabytes <= 60; megabytes += 1) {
      time.advance(10_000);
      clock.observe(download(megabytes * 1_000_000));
      expect(clock.downloading).toBe(true);
    }
    expect(clock.remainingMs()).toBe(100_000);
    // Everything arrived: unpacking it is startup again.
    time.advance(5_000);
    clock.observe(download(100_000_000));
    expect(clock.downloading).toBe(false);
    expect(clock.remainingMs()).toBe(95_000);
    time.advance(95_000);
    clock.observe(undefined);
    expect(clock.remainingMs()).toBe(0);
    // Every 30 s, so a caller that ends a silent command does not end this one.
    expect(lines).toHaveLength(20);
    expect(lines[0]).toBe("Downloading tools (not counted as startup) codex: 1.0 of 100.0 MB");
  });

  test("a download that stands still fails and says how far it got", () => {
    const time = fakeClock();
    const clock = new ReadinessClock(120_000, () => {}, time.now);
    clock.observe(download(12_400_000));
    time.advance(TOOL_DOWNLOAD_STALL_MS - 1);
    clock.observe(download(12_400_000));
    time.advance(1);
    expect(() => clock.observe(download(12_400_000))).toThrow(
      "Tool download stalled: nothing received for 180s (codex: 12.4 of 100.0 MB)",
    );
  });

  test("a download that never ends is bounded even while bytes arrive", () => {
    const time = fakeClock();
    const clock = new ReadinessClock(120_000, () => {}, time.now);
    let bytes = 0;
    const crawl = () => {
      while (time.now() <= TOOL_DOWNLOAD_LIMIT_MS) {
        time.advance(60_000);
        clock.observe(download((bytes += 1)));
      }
    };
    expect(crawl).toThrow("Tool download did not finish within 30 minutes");
  });
});

describe("toolDownloadPublisher", () => {
  test("adds the tools up, at most once a second, and always publishes the end", () => {
    const time = fakeClock();
    const published: RuntimeToolDownload[] = [];
    const report = toolDownloadPublisher((value) => published.push(value), time.now);
    const progress = (tool: "codex" | "gh", bytesReceived: number, bytesTotal: number) =>
      report({
        phase: "downloading",
        tool,
        completedTools: 0,
        totalTools: 2,
        bytesReceived,
        bytesTotal,
        message: "",
      });
    // Checking installed tools is not a download.
    report({ phase: "checking", completedTools: 0, totalTools: 2, message: "" });
    expect(published).toEqual([]);
    progress("codex", 0, 80);
    progress("gh", 0, 20);
    time.advance(1_000);
    progress("codex", 40, 80);
    time.advance(10);
    progress("gh", 20, 20);
    progress("codex", 80, 80);
    expect(published).toEqual([
      { tools: ["codex"], bytesReceived: 0, bytesTotal: 80 },
      { tools: ["codex", "gh"], bytesReceived: 40, bytesTotal: 100 },
      { tools: [], bytesReceived: 100, bytesTotal: 100 },
    ]);
  });
});
