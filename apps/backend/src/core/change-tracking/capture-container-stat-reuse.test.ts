import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  captureWorktree,
  ContainerCaptureExecutor,
  displayPath,
  HostCaptureExecutor,
  type CaptureExecutor,
  type CaptureResult,
} from "./capture.js";
import { ObjectStore } from "./object-store.js";
import { CONTAINER_FULL_HASH_INTERVAL_MS } from "./capture.js";
import { createHarness } from "./service-test-support.js";
import { WorktreeRegistry } from "./worktree-owner.js";

/**
 * Efficiency plan 3003, S-8: the container capture helper skips a settled
 * file whose stat stamp did not move, as the host executor does (ST-1). A
 * PATH shim stands in for `docker exec` and runs the same helper with the
 * local node against a real repository (see `capture-container.test.ts`).
 */

const directories: string[] = [];
const originalPath = process.env.PATH;
afterEach(() => {
  process.env.PATH = originalPath;
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function temp(prefix: string) {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  directories.push(directory);
  return directory;
}

function installDockerShim(): void {
  const bin = temp("ork-docker-shim-");
  const shim = join(bin, "docker");
  writeFileSync(
    shim,
    `#!/bin/sh\n# exec [-i] <container> <command...>\nshift\nif [ "$1" = "-i" ]; then shift; fi\nshift\nexec "$@"\n`,
  );
  chmodSync(shim, 0o755);
  process.env.PATH = `${bin}:${originalPath}`;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  }).toString();
}

/** Three regular files (one nested) and a symlink. */
function repo(): string {
  const root = temp("ork-container-stat-repo-");
  git(root, "init", "-q", "-b", "main");
  writeFileSync(join(root, "a.txt"), "one\ntwo\n");
  mkdirSync(join(root, "dir"));
  writeFileSync(join(root, "dir", "b.txt"), "nested\n");
  writeFileSync(join(root, "c.txt"), "three\n");
  execFileSync("ln", ["-s", "a.txt", join(root, "link")]);
  git(root, "add", ".");
  git(root, "commit", "-qm", "init");
  return root;
}

function captured(result: CaptureResult) {
  if (result.kind !== "captured") throw new Error(`capture failed: ${result.reason}`);
  return result;
}

async function hostManifest(root: string) {
  const store = new ObjectStore({ root: temp("ork-container-stat-store-"), durable: false });
  return captured(await captureWorktree({ executor: new HostCaptureExecutor(root), store }))
    .manifest.entries;
}

describe("container stat-stamp reuse (efficiency plan 3003, S-8)", () => {
  test("a settled unchanged file is not read, and the manifest is unchanged", async () => {
    installDockerShim();
    const root = repo();
    const store = new ObjectStore({ root: temp("ork-container-stat-store-"), durable: false });
    // A zero window settles every file at once, so the second pass can reuse.
    const executor = new ContainerCaptureExecutor("fake", root, { settleWindowMs: 0 });
    const first = captured(await captureWorktree({ executor, store }));
    expect(executor.reads).toEqual({ contentRead: 4, stampReused: 0 });
    // Regular files settle; a symlink has no stamp to trust.
    expect([...first.statCache.values()].filter((entry) => entry.settled)).toHaveLength(3);

    const second = captured(await captureWorktree({ executor, store, statCache: first.statCache }));
    // Nothing regular was read: three stamps reused, the symlink read again.
    expect(executor.reads).toEqual({ contentRead: 5, stampReused: 3 });
    expect(second.manifest).toEqual(first.manifest);
    expect(second.coverage.metadataReused).toBe(3);
    // The same entries as the host path, the nested `dir/b.txt` included (the
    // helper used to pass a Buffer to process.chdir and omit every nested file).
    expect(second.manifest.entries).toEqual(await hostManifest(root));
    expect(second.manifest.entries.map((entry) => displayPath(entry.p))).toContain("dir/b.txt");
  });

  test("a same-size content change moves the stamp and is read", async () => {
    installDockerShim();
    const root = repo();
    const store = new ObjectStore({ root: temp("ork-container-stat-store-"), durable: false });
    const executor = new ContainerCaptureExecutor("fake", root, { settleWindowMs: 0 });
    const first = captured(await captureWorktree({ executor, store }));
    writeFileSync(join(root, "a.txt"), "ONE\nTWO\n");
    const second = captured(await captureWorktree({ executor, store, statCache: first.statCache }));
    expect(executor.reads.stampReused).toBe(2);
    const entry = second.manifest.entries.find((candidate) => displayPath(candidate.p) === "a.txt");
    expect(entry!.o).toBe(git(root, "hash-object", "a.txt").trim());
    expect(second.manifest.entries).toEqual(await hostManifest(root));
  });

  test("a whole-second mtime is treated as coarse and always read", async () => {
    installDockerShim();
    const root = repo();
    utimesSync(join(root, "a.txt"), 1_700_000_000, 1_700_000_000);
    const store = new ObjectStore({ root: temp("ork-container-stat-store-"), durable: false });
    const executor = new ContainerCaptureExecutor("fake", root, { settleWindowMs: 0 });
    const first = captured(await captureWorktree({ executor, store }));
    const coarse = [...first.statCache.entries()].find(([id]) => displayPath(id) === "a.txt")!;
    expect(coarse[1].settled).toBe(false);
    await captureWorktree({ executor, store, statCache: first.statCache });
    // a.txt and the symlink read again; the two fine-grained files reused.
    expect(executor.reads).toEqual({ contentRead: 6, stampReused: 2 });
  });

  test("files younger than the settle window are read on every pass", async () => {
    installDockerShim();
    const root = repo();
    const store = new ObjectStore({ root: temp("ork-container-stat-store-"), durable: false });
    const executor = new ContainerCaptureExecutor("fake", root, { settleWindowMs: 60_000 });
    const first = captured(await captureWorktree({ executor, store }));
    expect([...first.statCache.values()].some((entry) => entry.settled)).toBe(false);
    await captureWorktree({ executor, store, statCache: first.statCache });
    expect(executor.reads).toEqual({ contentRead: 8, stampReused: 0 });
  });

  test("a periodic capture trusts no stamp and hashes every file", async () => {
    installDockerShim();
    const root = repo();
    const store = new ObjectStore({ root: temp("ork-container-stat-store-"), durable: false });
    let now = 1_000_000;
    const executor = new ContainerCaptureExecutor("fake", root, {
      settleWindowMs: 0,
      fullHashIntervalMs: 1_000,
      now: () => now,
    });
    let cache = captured(await captureWorktree({ executor, store })).statCache;
    const pass = async (at: number) => {
      now = at;
      const before = { ...executor.reads };
      const result = captured(await captureWorktree({ executor, store, statCache: cache }));
      cache = result.statCache;
      expect(result.coverage.metadataReused).toBe(executor.reads.stampReused - before.stampReused);
      return executor.reads.stampReused - before.stampReused;
    };
    expect(await pass(1_000_500)).toBe(3);
    // Past the interval: every file is hashed, and the clock restarts.
    expect(await pass(1_002_000)).toBe(0);
    expect(await pass(1_002_500)).toBe(3);
  });

  test("a periodic capture retries full hashing across every batch after a helper failure", async () => {
    installDockerShim();
    const root = repo();
    const files = 6;
    for (let index = 4; index < files; index++) {
      writeFileSync(join(root, `bulk-${index}.txt`), "same blob\n");
    }
    const store = new ObjectStore({ root: temp("ork-container-stat-store-"), durable: false });
    let now = 1_000_000;
    const executor = new ContainerCaptureExecutor("fake", root, {
      settleWindowMs: 0,
      fullHashIntervalMs: 1_000,
      now: () => now,
      describeBatch: files - 1,
    });
    const first = captured(await captureWorktree({ executor, store }));
    expect(first.manifest.entries).toHaveLength(files);
    now += 1_001;
    const describe = executor.describe.bind(executor);
    let batches = 0;
    executor.describe = (...args) => {
      if (++batches === 2) throw new Error("injected helper interruption");
      return describe(...args);
    };
    const request = { executor, store, statCache: first.statCache };
    expect((await captureWorktree(request)).kind).toBe("unavailable");
    const before = { ...executor.reads };
    const retried = captured(await captureWorktree(request));
    expect(batches).toBe(4);
    expect(executor.reads.contentRead - before.contentRead).toBe(files);
    expect(executor.reads.stampReused - before.stampReused).toBe(0);
    expect(retried.coverage.metadataReused).toBe(0);
  });

  test("a cold capture over the batch cap fetches the remaining path once, in a second call", async () => {
    const paths = Array.from({ length: 5_001 }, (_, index) => `u:bulk-${index}.txt`);
    const bytes = Buffer.from("same blob\n");
    const file = {
      kind: "file",
      mode: "100644",
      size: bytes.length,
      stamp: "10:1:1:1",
      oid: createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex"),
      stable: true,
    } as const;
    const described: number[] = [];
    const fetched: string[][] = [];
    // No Docker, Git or files: only the capture's own batching runs.
    const executor: CaptureExecutor = {
      kind: "container-worker",
      label: "synthetic",
      inventory: async () => ({
        records: paths.map((pathId) => ({ pathId, tracked: true })),
        truncated: false,
        head: null,
      }),
      describe: async (batch) => {
        described.push(batch.length);
        return batch.map((pathId) => ({ ...file, pathId }));
      },
      fetch: async (batch) => {
        fetched.push([...batch]);
        return batch.map((pathId) => ({ ...file, pathId, bytes }));
      },
    };
    const store = new ObjectStore({ root: temp("ork-container-stat-store-"), durable: false });
    const result = captured(await captureWorktree({ executor, store }));
    expect(described).toEqual([5_000, 1]);
    expect(fetched.map((batch) => batch.length)).toEqual([5_000, 1]);
    expect(fetched.flat()).toEqual(paths);
    expect(result.manifest.entries).toHaveLength(paths.length);
    expect(result.coverage.omitted).toBe(0);
  });

  test("the ledger records a periodic capture as full verification", async () => {
    installDockerShim();
    const root = repo();
    const h = createHarness({ repo: false });
    let now = Date.now();
    const registry = new WorktreeRegistry({
      ledger: h.service.ledger,
      store: h.service.objects,
      now: () => now,
      statSettleWindowMs: 0,
      inspectContainer: async () => ({ id: "fake", created: "fixture" }),
    });
    try {
      const identity = await registry.resolve({ kind: "container", containerId: "fake", root });
      if (!identity) throw new Error("expected a container identity");
      const owner = registry.owner(identity);
      const capture = async () => {
        const result = await owner.capture({ purpose: "refresh", deadlineMs: 10_000 });
        if (result.kind !== "published") throw new Error(`capture failed: ${result.reason}`);
        const snapshot = h.service.ledger.snapshot(result.snapshotId);
        if (!snapshot) throw new Error("expected a persisted snapshot");
        return JSON.parse(snapshot.coverage_json).verification;
      };
      expect(await capture()).toBe("full");
      expect(await capture()).toBe("metadata-reuse");
      now += CONTAINER_FULL_HASH_INTERVAL_MS;
      expect(await capture()).toBe("full");
    } finally {
      h.cleanup();
    }
  });

  test("an owner deadline after a completed full hash keeps the prior cache expired", async () => {
    installDockerShim();
    const root = repo();
    const h = createHarness({ repo: false });
    let now = Date.now();
    const registry = new WorktreeRegistry({
      ledger: h.service.ledger,
      store: h.service.objects,
      now: () => now,
      statSettleWindowMs: 0,
      inspectContainer: async () => ({ id: "fake", created: "fixture" }),
    });
    try {
      const identity = await registry.resolve({ kind: "container", containerId: "fake", root });
      const owner = registry.owner(identity!);
      const capture = () => owner.capture({ purpose: "refresh", deadlineMs: 10_000 });
      expect((await capture()).kind).toBe("published");
      now += CONTAINER_FULL_HASH_INTERVAL_MS;
      const manifests = h.service.objects.manifests;
      const remember = manifests.remember.bind(manifests);
      const clock = spyOn(manifests, "remember").mockImplementationOnce((...args) => {
        const result = remember(...args);
        now += 10_001;
        return result;
      });
      try {
        expect(await capture()).toMatchObject({ kind: "unavailable", reason: "capture-timeout" });
      } finally {
        clock.mockRestore();
      }
      const retried = await capture();
      expect(retried.kind).toBe("published");
      if (retried.kind !== "published") return;
      const snapshot = h.service.ledger.snapshot(retried.snapshotId)!;
      expect(JSON.parse(snapshot.coverage_json).verification).toBe("full");
    } finally {
      h.cleanup();
    }
  });

  test("a phase with a lower file limit omits a settled cached file", async () => {
    installDockerShim();
    const root = repo();
    const store = new ObjectStore({ root: temp("ork-container-stat-store-"), durable: false });
    const executor = new ContainerCaptureExecutor("fake", root, { settleWindowMs: 0 });
    const first = captured(await captureWorktree({ executor, store }));
    const limits = { maxFileBytes: 6 };
    const warm = captured(
      await captureWorktree({ executor, store, limits, statCache: first.statCache }),
    );
    const cold = captured(await captureWorktree({ executor, store, limits }));
    expect(warm.manifest).toEqual(cold.manifest);
    expect(warm.manifest.omitted.map(({ p, reason }) => [displayPath(p), reason])).toContainEqual([
      "a.txt",
      "too-large",
    ]);
  });
});
