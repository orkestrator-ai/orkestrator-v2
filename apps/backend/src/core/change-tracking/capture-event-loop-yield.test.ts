/**
 * S-1 (efficiency report 2026-12-05): a warm host capture is a chain of
 * synchronous system calls whose awaits settle as microtasks, so before the
 * capture yielded, a 2 ms timer fired 0 times while it walked a 13,822-file
 * checkout. These tests hold the yield in place and prove it changes nothing
 * a capture decides.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  captureWorktree,
  eventLoopYielder,
  HostCaptureExecutor,
  type CaptureExecutor,
  type CaptureResult,
} from "./capture.js";
import { ObjectStore } from "./object-store.js";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function temp(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  directories.push(directory);
  return directory;
}

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  });
}

/** A committed worktree of `files` small files spread over 50 directories. */
function fixture(files: number): string {
  const root = temp("ork-capture-yield-repo-");
  git(root, "init", "-q", "-b", "main");
  for (let index = 0; index < files; index++) {
    const directory = join(root, `d${index % 50}`);
    if (index < 50) mkdirSync(directory);
    writeFileSync(join(directory, `f${index}.txt`), `file ${index}\n`.repeat((index % 7) + 1));
  }
  git(root, "add", ".");
  git(root, "commit", "-qm", "init");
  return root;
}

function captured(result: CaptureResult) {
  if (result.kind !== "captured") throw new Error(`capture failed: ${result.reason}`);
  return result;
}

/**
 * Wraps an executor to time the describe walk, the part S-1 measured. Each
 * call holds the thread for at least `holdMs`, so the walk lasts the same few
 * yield intervals on any host, however fast. The hold is synchronous: only a
 * yield of the capture's own can let a timer in.
 */
function timedWalk(executor: CaptureExecutor, holdMs: number) {
  const walk = { start: Number.POSITIVE_INFINITY, end: 0 };
  const timed: CaptureExecutor = {
    kind: executor.kind,
    label: executor.label,
    inventory: (limits, signal) => executor.inventory(limits, signal),
    describe: async (paths, limits, signal, statCache) => {
      const started = performance.now();
      walk.start = Math.min(walk.start, started);
      while (performance.now() - started < holdMs);
      try {
        return await executor.describe(paths, limits, signal, statCache);
      } finally {
        walk.end = performance.now();
      }
    },
    fetch: (paths, limits, signal, sizes) => executor.fetch(paths, limits, signal, sizes),
  };
  return { walk, timed };
}

describe("eventLoopYielder", () => {
  test("yields only once its interval has passed since the last yield", async () => {
    let clock = 0;
    const yieldNow = eventLoopYielder(4, () => clock);
    let ticks = 0;
    const tick = () => {
      ticks++;
    };
    setImmediate(tick);
    await yieldNow();
    expect(ticks).toBe(0);
    clock = 4;
    await yieldNow();
    expect(ticks).toBe(1);
    // The clock restarted at the yield.
    setImmediate(tick);
    clock = 7;
    await yieldNow();
    expect(ticks).toBe(1);
  });
});

describe("a warm host capture (S-1)", () => {
  test("lets a short timer keep firing while it walks two thousand files", async () => {
    const files = 2_000;
    const root = fixture(files);
    // The service's one-hour fence grace (policy-registry.ts): an unchanged,
    // recently fenced object is reused without I/O, the path S-1 measured.
    // The store's default grace of 0 renews every fence with an async utimes,
    // which yields by itself and would hide the stall.
    const store = new ObjectStore({
      root: temp("ork-capture-yield-store-"),
      durable: false,
      orphanGraceMs: () => 60 * 60_000,
    });
    // A zero settle window makes every file reusable from the stat cache on
    // the second pass: the warm path, which never leaves the thread.
    const executor = new HostCaptureExecutor(root, 0);
    const cold = captured(await captureWorktree({ executor, store }));
    expect(cold.manifest.entries).toHaveLength(files);

    /** How often a 2 ms timer fired while a warm capture walked the files. */
    const firesDuringWalk = async (yieldIntervalMs?: number) => {
      const { walk, timed } = timedWalk(executor, 0.02);
      const fires: number[] = [];
      const probe = setInterval(() => fires.push(performance.now()), 2);
      let warm: ReturnType<typeof captured>;
      try {
        warm = captured(
          await captureWorktree({
            executor: timed,
            store,
            previous: cold.manifest,
            statCache: cold.statCache,
            yieldIntervalMs,
          }),
        );
      } finally {
        clearInterval(probe);
      }
      expect(warm.coverage.metadataReused).toBe(files);
      expect(warm.manifestId).toBe(cold.manifestId);
      // 2,000 holds of 0.02 ms: ten of the default yield intervals.
      expect(walk.end - walk.start).toBeGreaterThanOrEqual(40);
      return fires.filter((at) => at >= walk.start && at <= walk.end).length;
    };
    expect(await firesDuringWalk()).toBeGreaterThan(0);
    // The stall the yield removes: without it nothing else lets the timer in.
    expect(await firesDuringWalk(Number.POSITIVE_INFINITY)).toBe(0);
  });

  test("publishes the same manifest, byte budget and skipped set with and without yielding", async () => {
    const root = fixture(400);
    // A budget that runs out part way, so byte-budget accounting is exercised.
    const limits = { maxCaptureBytes: 6_000 };
    const capture = async (yieldIntervalMs: number) => {
      const store = new ObjectStore({ root: temp("ork-capture-yield-store-"), durable: false });
      return captured(
        await captureWorktree({
          executor: new HostCaptureExecutor(root, 0),
          store,
          limits,
          yieldIntervalMs,
        }),
      );
    };
    const neverYields = await capture(Number.POSITIVE_INFINITY);
    const alwaysYields = await capture(0);
    expect(neverYields.coverage.omitted).toBeGreaterThan(0);
    expect(
      neverYields.manifest.omitted.some((entry) => entry.reason === "capture-byte-budget"),
    ).toBe(true);
    expect(alwaysYields.manifestId).toBe(neverYields.manifestId);
    expect(alwaysYields.manifest).toEqual(neverYields.manifest);
    expect(alwaysYields.coverage).toEqual(neverYields.coverage);
    expect(alwaysYields.consistency).toBe(neverYields.consistency);
    expect([...alwaysYields.statCache]).toEqual([...neverYields.statCache]);
  });
});
