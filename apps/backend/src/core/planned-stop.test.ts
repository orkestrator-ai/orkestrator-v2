import { afterEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PlannedStops, type BuildIdentity } from "./planned-stop.js";
import { captureWarnings, createStorage } from "./native-agent/service-projection-test-support.js";

const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0))
    await fs.rm(directory, { recursive: true, force: true });
});

const STOPPED_AT = Date.parse("2026-12-01T09:00:00.000Z");
const RELEASE: BuildIdentity = { version: "2.0.0", commit: "aaa" };

async function machine() {
  const directory = await fs.mkdtemp(path.join(tmpdir(), "ork-planned-stop-"));
  directories.push(directory);
  const storage = await createStorage(directory);
  return {
    storage,
    /** One backend process over this data directory, up to where it has started. */
    start: (build = RELEASE) => {
      const stops = new PlannedStops(storage.plannedStops, build, () => STOPPED_AT);
      stops.take();
      return stops;
    },
  };
}

test("a stop that was asked for explains the next start, by what changed", async () => {
  for (const [next, reason] of [
    [RELEASE, "interrupted-restart"],
    [{ version: "2.1.0", commit: "bbb" }, "interrupted-update"],
    [{ version: "2.0.0", commit: "bbb" }, "interrupted-update"],
    // A build that does not know its commit is told apart by its version alone.
    [{ version: "2.0.0", commit: null }, "interrupted-restart"],
  ] as const) {
    const { start } = await machine();
    const first = start();
    expect(first.previous()).toBeUndefined();
    expect(first.stopping()).toBe(false);
    first.record();
    expect(first.stopping()).toBe(true);
    const second = start(next);
    expect(second.previous()?.reason).toBe(reason);
    expect(second.previous()?.at).toBe(STOPPED_AT);
    expect(second.previous()!.until).toBeGreaterThanOrEqual(STOPPED_AT);
  }
});

test("the record is spent by one start, so a later crash is not excused", async () => {
  const { start } = await machine();
  start().record();
  expect(start().previous()).toBeDefined();
  // That process crashed: it recorded nothing.
  expect(start().previous()).toBeUndefined();
});

test("a start stopped before it read the record leaves it for the next one", async () => {
  const { storage, start } = await machine();
  start().record();
  const write = spyOn(storage.plannedStops, "recordPlannedStop");
  const early = new PlannedStops(storage.plannedStops, { version: "2.1.0", commit: null });
  early.record();
  expect(write).not.toHaveBeenCalled();
  write.mockRestore();
  expect(start().previous()?.reason).toBe("interrupted-restart");
});

test("a stop is recorded once, however often it is asked for", async () => {
  const { storage, start } = await machine();
  const write = spyOn(storage.plannedStops, "recordPlannedStop");
  const stops = start();
  stops.record();
  stops.record();
  expect(write).toHaveBeenCalledTimes(1);
  write.mockRestore();
});

test("a store that cannot be read or written holds up neither start nor stop", async () => {
  const broken = {
    recordPlannedStop: () => {
      throw new Error("disk full");
    },
    takePlannedStop: () => {
      throw new Error("disk gone");
    },
  };
  await captureWarnings(async () => {
    const stops = new PlannedStops(broken, RELEASE);
    stops.take();
    expect(stops.previous()).toBeUndefined();
    stops.record();
    expect(stops.stopping()).toBe(true);
  });
});

test("a record that makes no sense counts as none", async () => {
  const { storage, start } = await machine();
  for (const row of [{ at: "yesterday", version: "2.0.0" }, { at: new Date().toISOString() }]) {
    storage.plannedStops.recordPlannedStop(row as never);
    expect(start().previous()).toBeUndefined();
  }
});
