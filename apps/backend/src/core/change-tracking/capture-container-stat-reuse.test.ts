import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  captureWorktree,
  ContainerCaptureExecutor,
  displayPath,
  HostCaptureExecutor,
  type CaptureResult,
} from "./capture.js";
import { ObjectStore } from "./object-store.js";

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
    expect(second.coverage.metadataReused).toBe(4);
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
      cache = captured(await captureWorktree({ executor, store, statCache: cache })).statCache;
      return executor.reads.stampReused - before.stampReused;
    };
    expect(await pass(1_000_500)).toBe(3);
    // Past the interval: every file is hashed, and the clock restarts.
    expect(await pass(1_002_000)).toBe(0);
    expect(await pass(1_002_500)).toBe(3);
  });
});
