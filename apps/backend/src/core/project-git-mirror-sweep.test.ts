import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  sweepPreLedgerDiskState,
  ORPHANED_STATE_MIN_AGE_MS,
} from "./environments/cleanup-reconciler.js";
import { EnvironmentLifecycleTaskTracker } from "./environments/lifecycle-tasks.js";
import { BackendRuntime } from "./backend-runtime.js";
import { StorageService } from "./storage/service.js";
import { hasStore, seedStore, seedUnreadableStore } from "./storage/test-support.js";
import type { CommandContext } from "./commands/context.js";
const stores: StorageService[] = [];
afterEach(async () => {
  for (const storage of stores.splice(0)) {
    storage.close();
    await fs.rm(storage.getDataDir(), { recursive: true, force: true });
  }
});
const pastMinimumAge = () => new Date(Date.now() + ORPHANED_STATE_MIN_AGE_MS + 60_000);
const exists = (target: string) =>
  fs.stat(target).then(
    () => true,
    () => false,
  );

/** A context over a data directory no store was ever written to, as on a first start. */
async function freshContext() {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "ork-mirror-sweep-"));
  const storage = new StorageService(dataDir);
  stores.push(storage);
  await storage.init();
  const context = {
    storage,
    worktreeDir: path.join(dataDir, "worktrees"),
    strictDockerOwner: false,
    environmentLifecycleTasks: new EnvironmentLifecycleTaskTracker(),
    runtime: new BackendRuntime({ emit: () => undefined }),
  } as CommandContext;
  return { context, storage, dataDir };
}

async function reconcileContext() {
  const fresh = await freshContext();
  const { dataDir } = fresh;
  // Other pre-ledger sweeps need complete owner sets too.
  seedStore(dataDir, "projects.json", []);
  seedStore(dataDir, "environments.json", []);
  return fresh;
}

describe("pre-ledger mirror sweep wiring", () => {
  // The no-warning tests come first in the file: a sweep's failure is logged
  // once per process, so an earlier failing sweep would hide the warning they
  // look for.
  test("a new profile with no project store and no mirror sweeps without a warning", async () => {
    const { context, dataDir } = await freshContext();
    const { captureLogs } = await import("@orkestrator/protocol/testing/log-capture");
    const logs = captureLogs();
    try {
      expect(hasStore(dataDir, "projects.json")).toBe(false);
      await sweepPreLedgerDiskState(context, { now: pastMinimumAge });
      // An empty mirror root is no more to clean than an absent one.
      await fs.mkdir(path.join(dataDir, "git-mirrors"));
      await sweepPreLedgerDiskState(context, { now: pastMinimumAge });
      expect(logs.records().filter((record) => record.level === "warn")).toEqual([]);
      expect(hasStore(dataDir, "projects.json")).toBe(false);
    } finally {
      logs.restore();
    }
  });

  const unprovedStores: Array<[string, (dataDir: string) => void]> = [
    ["missing", () => undefined],
    ["invalid", (dataDir) => seedStore(dataDir, "projects.json", { projects: [] })],
  ];
  for (const [state, seed] of unprovedStores) {
    test(`a mirror too young to remove leaves a project store that is ${state} unread`, async () => {
      const { context, storage, dataDir } = await freshContext();
      seed(dataDir);
      const mirror = path.join(dataDir, "git-mirrors", "just-built");
      await fs.mkdir(path.join(mirror, "mount"), { recursive: true });
      const { captureLogs } = await import("@orkestrator/protocol/testing/log-capture");
      const logs = captureLogs();
      const read = spyOn(storage, "loadProjectIdsForCleanup");
      try {
        await sweepPreLedgerDiskState(context, { now: () => new Date() });
        expect(read).not.toHaveBeenCalled();
        // Only this sweep's: others need the project list too, and refuse an invalid one.
        expect(
          logs.records().filter((record) => record.fields?.sweep === "Orphaned Git mirror"),
        ).toEqual([]);
        expect(await exists(path.join(mirror, "mount"))).toBe(true);
      } finally {
        read.mockRestore();
        logs.restore();
      }
    });
  }

  test("removes old orphan mirrors and logs the count", async () => {
    const { context, dataDir } = await reconcileContext();
    const { captureLogs } = await import("@orkestrator/protocol/testing/log-capture");
    const logs = captureLogs();
    try {
      seedStore(dataDir, "projects.json", []);
      const orphan = path.join(dataDir, "git-mirrors", "gone");
      await fs.mkdir(path.join(orphan, "mount"), { recursive: true });
      await sweepPreLedgerDiskState(context, {
        now: () => new Date(Date.now() + ORPHANED_STATE_MIN_AGE_MS + 60_000),
      });
      expect(
        await fs.stat(orphan).then(
          () => true,
          () => false,
        ),
      ).toBe(false);
      expect(logs.records().some((record) => record.event === "git-mirror.orphans-removed")).toBe(
        true,
      );
    } finally {
      logs.restore();
    }
  });

  test("cancellation skips mirror ownership reads and deletion", async () => {
    const { context, storage } = await reconcileContext();
    const read = spyOn(storage, "loadProjectIdsForCleanup");
    try {
      await sweepPreLedgerDiskState(context, { isCancelled: () => true });
      expect(read).not.toHaveBeenCalled();
    } finally {
      read.mockRestore();
    }
  });

  test("a failed project-store read keeps orphan mirrors and logs a warning", async () => {
    const { context, storage, dataDir } = await reconcileContext();
    const { captureLogs } = await import("@orkestrator/protocol/testing/log-capture");
    const logs = captureLogs();
    const read = spyOn(storage, "loadProjectIdsForCleanup").mockRejectedValue(
      new Error("owner read failed"),
    );
    const orphan = path.join(dataDir, "git-mirrors", "gone");
    await fs.mkdir(orphan, { recursive: true });
    try {
      await sweepPreLedgerDiskState(context, {
        now: () => new Date(Date.now() + ORPHANED_STATE_MIN_AGE_MS + 60_000),
      });
      expect(
        await fs.stat(orphan).then(
          () => true,
          () => false,
        ),
      ).toBe(true);
      expect(read).toHaveBeenCalled();
      expect(logs.records().some((record) => record.level === "warn")).toBe(true);
    } finally {
      read.mockRestore();
      logs.restore();
    }
  });
});

// After the test above: these refusals warn too, and only the first in the process is logged.
describe("mirror sweep without proof of ownership", () => {
  const ambiguousStores: Array<[string, (dataDir: string) => void]> = [
    ["missing", () => undefined],
    ["unreadable", (dataDir) => seedUnreadableStore(dataDir, "projects.json")],
    ["not a list", (dataDir) => seedStore(dataDir, "projects.json", { projects: [] })],
    [
      "holding a project without an id",
      (dataDir) => seedStore(dataDir, "projects.json", [{ name: "unnamed" }]),
    ],
  ];
  for (const [state, seed] of ambiguousStores) {
    test(`a project store that is ${state} keeps every mirror`, async () => {
      const { context, storage, dataDir } = await freshContext();
      seed(dataDir);
      const mirror = path.join(dataDir, "git-mirrors", "maybe-owned");
      await fs.mkdir(path.join(mirror, "mount"), { recursive: true });
      const read = spyOn(storage, "loadProjectIdsForCleanup");
      try {
        await sweepPreLedgerDiskState(context, { now: pastMinimumAge });
        // The refusal is what kept it: ownership was asked for and not proved.
        expect(read).toHaveBeenCalledTimes(1);
        await expect(read.mock.results[0]!.value).rejects.toThrow();
        expect(await exists(path.join(mirror, "mount"))).toBe(true);
      } finally {
        read.mockRestore();
      }
    });
  }
});
