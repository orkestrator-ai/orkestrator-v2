import { afterEach, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  cleanupRetiredLoopedReviews,
  RetiredReviewBackoff,
} from "./retired-looped-review-cleanup.js";
import { buildEnvironmentCleanupEntry } from "../environments/cleanup.js";
import {
  closeEnvironmentCleanupStorage,
  environmentCleanupLedger,
} from "../environments/cleanup-ledger.js";
import { StorageDatabase } from "../storage/database.js";
import {
  LOOPED_REVIEW_CLEANUP_STORE,
  RETIRE_LOOPED_REVIEWS_VERSION,
} from "../storage/retired-features.js";
import { STORAGE_MIGRATIONS, storeLayout } from "../storage/stores.js";
import { createEnvironment, StorageService } from "../storage/service.js";
import { seedUnreadableStore, storageDatabase } from "../storage/test-support.js";

const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0)) {
    closeEnvironmentCleanupStorage(directory);
    await fs.rm(directory, { recursive: true, force: true });
  }
});

for (const phase of ["preparing", "fixing", "creating-pr"]) {
  test(`upgrade aborts and confirms an HTTP container turn in ${phase}, retaining failed work across reopen`, async () => {
    const directory = await fs.mkdtemp(path.join(tmpdir(), "ork-retired-turn-"));
    directories.push(directory);
    const environment = {
      ...createEnvironment("project"),
      id: "env-review",
      containerId: "owned-container",
      status: "running" as const,
    };
    const before = new StorageDatabase(directory, {
      layoutFor: (store) => (store === "looped-reviews" ? { kind: "record" } : storeLayout(store)),
      migrations: STORAGE_MIGRATIONS.filter(
        (migration) => migration.version < RETIRE_LOOPED_REVIEWS_VERSION,
      ),
    });
    before.writeStore("environments", [environment]);
    // Workflow-only sessions also need recovery: they need not have a native tab.
    before.writeStore("looped-reviews", {
      review: {
        id: "review",
        environmentId: environment.id,
        version: 1,
        revision: 1,
        updatedAt: new Date(0).toISOString(),
        snapshot: {
          agent: "codex",
          phase,
          sessions: [{ providerSessionId: "surviving-turn" }],
        },
      },
    });
    before.close();
    const target = {
      environmentId: environment.id,
      agent: "codex",
      providerSessionId: "surviving-turn",
    };
    let storage = new StorageService(directory);
    let failAbort = true;
    let confirmIdle = false;
    let running = true;
    const calls: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        expect(request.headers.get("X-Orkestrator-Codex-Token")).toBe("fixture-token");
        const route = new URL(request.url).pathname;
        calls.push(`${request.method} ${route}`);
        // The identity must still be durable at both the abort and confirmation.
        expect(storageDatabase(storage).readStore(LOOPED_REVIEW_CLEANUP_STORE)?.value).toEqual([
          target,
        ]);
        if (route.endsWith("/abort")) {
          if (failAbort) return Response.json({ error: "unavailable" }, { status: 503 });
          if (confirmIdle) running = false;
          return Response.json({ ok: true });
        }
        return Response.json({ status: running ? "running" : "idle", messages: [] });
      },
    });
    const invoke = async <T>(command: string, args: Record<string, unknown>): Promise<T> => {
      expect(command).toBe("start_codex_server");
      expect(args).toEqual({ containerId: "owned-container" });
      return { hostPort: server.port, authToken: "fixture-token" } as T;
    };
    try {
      await storage.init();
      await cleanupRetiredLoopedReviews(storage, invoke);
      expect(running).toBe(true);
      expect(storageDatabase(storage).readStore(LOOPED_REVIEW_CLEANUP_STORE)?.value).toEqual([
        target,
      ]);
      storage.close();
      storage = new StorageService(directory);
      await storage.init();
      failAbort = false;
      await cleanupRetiredLoopedReviews(storage, invoke);
      // A 2xx abort that has not stopped the turn is not confirmation.
      expect(running).toBe(true);
      expect(storageDatabase(storage).readStore(LOOPED_REVIEW_CLEANUP_STORE)?.value).toEqual([
        target,
      ]);
      confirmIdle = true;
      await cleanupRetiredLoopedReviews(storage, invoke);
      expect(running).toBe(false);
      expect(storageDatabase(storage).hasStore(LOOPED_REVIEW_CLEANUP_STORE)).toBe(false);
      expect(calls.filter((call) => call.endsWith("/abort"))).toHaveLength(3);
      const settledCalls = calls.length;
      await cleanupRetiredLoopedReviews(storage, invoke);
      expect(calls.length).toBe(settledCalls);
    } finally {
      storage.close();
      await server.stop(true);
    }
  });
}

/** A storage whose queue holds `targets` and whose environments are `environments`. */
async function queuedStorage(
  targets: Array<{ environmentId: string; agent: string; providerSessionId: string }>,
  environments: Array<ReturnType<typeof createEnvironment>>,
) {
  const directory = await fs.mkdtemp(path.join(tmpdir(), "ork-retired-backoff-"));
  directories.push(directory);
  const storage = new StorageService(directory);
  await storage.init();
  for (const environment of environments) await storage.addEnvironment(environment);
  storageDatabase(storage).writeStore(LOOPED_REVIEW_CLEANUP_STORE, targets);
  return storage;
}

test("a stuck entry is retried at growing intervals, not on every pass", async () => {
  const environment = {
    ...createEnvironment("project"),
    id: "env-stuck",
    containerId: "owned-container",
    status: "running" as const,
  };
  const target = { environmentId: environment.id, agent: "codex", providerSessionId: "stuck" };
  const storage = await queuedStorage([target], [environment]);
  let now = 1_000_000;
  const backoff = new RetiredReviewBackoff(() => now, 60_000, 8 * 60_000);
  const starts: number[] = [];
  const invoke = async <T>(): Promise<T> => {
    starts.push(now);
    // The bridge cannot start: the entry stays queued.
    throw new Error("bridge unavailable");
  };
  try {
    // Fifteen minutes of 60 s maintenance passes.
    for (let pass = 0; pass <= 15; pass += 1) {
      await cleanupRetiredLoopedReviews(storage, invoke, undefined, backoff);
      now += 60_000;
    }
    const gaps = starts.slice(1).map((start, index) => (start - starts[index]!) / 60_000);
    // 1, 2, 4, 8 minutes, then the 8-minute cap: five starts instead of sixteen.
    expect(gaps).toEqual([1, 2, 4, 8]);
    expect(storageDatabase(storage).readStore(LOOPED_REVIEW_CLEANUP_STORE)?.value).toEqual([
      target,
    ]);
  } finally {
    storage.close();
  }
});

test("an entry whose environment is gone is removed without starting a bridge", async () => {
  const live = {
    ...createEnvironment("project"),
    id: "env-live",
    containerId: "owned-container",
    status: "running" as const,
  };
  const gone = { environmentId: "env-deleted", agent: "codex", providerSessionId: "orphan" };
  const kept = { environmentId: live.id, agent: "codex", providerSessionId: "busy" };
  const storage = await queuedStorage([gone, kept], [live]);
  const backoff = new RetiredReviewBackoff(() => 0);
  const commands: string[] = [];
  const invoke = async <T>(command: string): Promise<T> => {
    commands.push(command);
    throw new Error("bridge unavailable");
  };
  try {
    await cleanupRetiredLoopedReviews(storage, invoke, undefined, backoff);
    expect(storageDatabase(storage).readStore(LOOPED_REVIEW_CLEANUP_STORE)?.value).toEqual([kept]);
    // Only the live environment's bridge was asked for.
    expect(commands).toEqual(["start_codex_server"]);
    expect(backoff.size).toBe(1);
  } finally {
    storage.close();
  }
});

test("a corrupt environment row keeps its queued abort without starting a bridge", async () => {
  const environment = { ...createEnvironment("project"), id: "env-corrupt" };
  const target = { environmentId: environment.id, agent: "codex", providerSessionId: "busy" };
  const storage = await queuedStorage([target], [environment]);
  const database = storageDatabase(storage);
  // Reopen after the corruption to leave no cached copy of the intact row.
  database.db
    .query("UPDATE store_rows SET value = '{ torn' WHERE store = 'environments' AND key = ?")
    .run(environment.id);
  const directory = storage.getDataDir();
  storage.close();
  const reopened = new StorageService(directory);
  let bridgeStarts = 0;
  try {
    await cleanupRetiredLoopedReviews(reopened, async () => {
      bridgeStarts += 1;
      throw new Error("Unexpected bridge start");
    });
    expect(bridgeStarts).toBe(0);
    expect(storageDatabase(reopened).readStore(LOOPED_REVIEW_CLEANUP_STORE)?.value).toEqual([
      target,
    ]);
  } finally {
    reopened.close();
  }
});

test("an absent environment keeps its review queued until container teardown completes", async () => {
  const environment = { ...createEnvironment("project"), id: "env-pending", containerId: "owned" };
  const target = { environmentId: environment.id, agent: "codex", providerSessionId: "busy" };
  const storage = await queuedStorage([target], [environment]);
  const ledger = environmentCleanupLedger(storage.getDataDir());
  let bridgeStarts = 0;
  const invoke = async <T>(): Promise<T> => {
    bridgeStarts += 1;
    throw new Error("Unexpected bridge start");
  };
  const queue = () => storageDatabase(storage).readStore(LOOPED_REVIEW_CLEANUP_STORE)?.value;
  try {
    await ledger.record(buildEnvironmentCleanupEntry(environment, null, storage.getDataDir()));
    await ledger.fail(environment.id, "container", "exit 1");
    await storage.removeEnvironment(environment.id);
    expect(await storage.getEnvironment(environment.id)).toBeNull();
    await cleanupRetiredLoopedReviews(storage, invoke);
    expect(queue()).toEqual([target]);
    await ledger.complete(environment.id, "container");
    await cleanupRetiredLoopedReviews(storage, invoke);
    expect(queue()).toBeUndefined();
    expect(bridgeStarts).toBe(0);
  } finally {
    storage.close();
  }
});

test("an unreadable cleanup ledger cannot confirm removal of an absent environment", async () => {
  const target = { environmentId: "env-absent", agent: "codex", providerSessionId: "busy" };
  const storage = await queuedStorage([target], []);
  let bridgeStarts = 0;
  try {
    seedUnreadableStore(storage.getDataDir(), "environment-cleanup-ledger.json");
    await cleanupRetiredLoopedReviews(storage, async () => {
      bridgeStarts += 1;
      throw new Error("Unexpected bridge start");
    });
    expect(bridgeStarts).toBe(0);
    expect(storageDatabase(storage).readStore(LOOPED_REVIEW_CLEANUP_STORE)?.value).toEqual([
      target,
    ]);
  } finally {
    storage.close();
  }
});

test("the backoff logs the 1st, 2nd, 4th and 8th failure and forgets settled entries", () => {
  let now = 0;
  const backoff = new RetiredReviewBackoff(() => now, 10, 1_000);
  const logged: number[] = [];
  for (let attempt = 1; attempt <= 9; attempt += 1) {
    now += 10_000;
    expect(backoff.due("a")).toBe(true);
    if (backoff.retry("a")) logged.push(attempt);
    expect(backoff.due("a")).toBe(false);
  }
  expect(logged).toEqual([1, 2, 4, 8]);
  backoff.retain(new Set(["b"]));
  expect(backoff.size).toBe(0);
  backoff.retry("b");
  backoff.settled("b");
  expect(backoff.due("b")).toBe(true);
});
