import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fakePid } from "@orkestrator/protocol/testing/fake-pids";
import {
  createLargeTempDir,
  LARGE_TMPDIR_ENV,
  largeTempRoot,
  type LargeTempSpace,
} from "../large-temp-dir";

const PREFIX = "large-fixture-";
const DAY = 24 * 60 * 60 * 1_000;
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function createRoot(): string {
  const root = mkdtempSync(path.join(tmpdir(), "orkestrator-large-temp-test-"));
  roots.push(root);
  return root;
}

/** A leftover of an earlier run, last changed `ageMs` ago. */
function entry(root: string, name: string, ageMs: number): string {
  const target = path.join(root, name);
  mkdirSync(target);
  const modified = new Date(Date.now() - ageMs);
  utimesSync(target, modified, modified);
  return target;
}

const disk = (freeBytes: number): LargeTempSpace => ({ freeBytes, inMemory: false });
const memory = (freeBytes: number): LargeTempSpace => ({ freeBytes, inMemory: true });

/** Linux, unless said otherwise, with this space in `/var/tmp` and the temporary directory. */
function host(
  onDisk: LargeTempSpace | null,
  temporary: LargeTempSpace | null,
  platform: NodeJS.Platform = "linux",
) {
  const spaces = new Map([
    ["/var/tmp", onDisk],
    [tmpdir(), temporary],
  ]);
  return { platform, env: {}, probe: (root: string) => spaces.get(root) ?? null };
}

describe("largeTempRoot", () => {
  test("is the folder on disk on Linux, and the temporary directory elsewhere", () => {
    expect(largeTempRoot(100, host(disk(100), disk(500)))).toBe("/var/tmp");
    expect(largeTempRoot(100, host(disk(500), disk(100), "darwin"))).toBe(tmpdir());
  });

  test("passes over a folder that cannot be written or has too little room", () => {
    expect(largeTempRoot(100, host(null, disk(100)))).toBe(tmpdir());
    expect(largeTempRoot(100, host(disk(99), disk(100)))).toBe(tmpdir());
  });

  test("fails, naming each place and the way out, when nothing fits", () => {
    const choose = () => largeTempRoot(100, host(disk(99), memory(500)));
    expect(choose).toThrow("/var/tmp has 0.0 GiB free");
    expect(choose).toThrow(`${tmpdir()} is held in memory`);
    expect(choose).toThrow(LARGE_TMPDIR_ENV);
    expect(() => largeTempRoot(100, host(null, null))).toThrow("/var/tmp is not writable");
  });

  test("a named directory is the only one considered, and may be in memory", () => {
    const env = { [LARGE_TMPDIR_ENV]: "/named" };
    const named = (space: LargeTempSpace | null) => ({
      platform: "linux" as const,
      env,
      probe: (root: string) => (root === "/named" ? space : disk(500)),
    });
    expect(largeTempRoot(100, named(memory(100)))).toBe("/named");
    expect(() => largeTempRoot(100, named(disk(99)))).toThrow("/named has 0.0 GiB free");
    expect(() => largeTempRoot(100, named(null))).toThrow("/named is not writable");
  });

  test("reads the space of a real directory", () => {
    const root = createRoot();
    const env = { [LARGE_TMPDIR_ENV]: root };
    expect(largeTempRoot(1, { env })).toBe(root);
    expect(() => largeTempRoot(Number.MAX_SAFE_INTEGER, { env })).toThrow(`${root} has `);
    const missing = path.join(root, "missing");
    expect(() => largeTempRoot(1, { env: { [LARGE_TMPDIR_ENV]: missing } })).toThrow(
      `${missing} is not writable`,
    );
  });
});

describe("createLargeTempDir", () => {
  test("names this process as the owner and removes only what an exited one left", () => {
    const root = createRoot();
    const abandoned = entry(root, `${PREFIX}${fakePid(1)}-abc123`, DAY);
    const recent = entry(root, `${PREFIX}${fakePid(2)}-abc123`, 0);
    const other = entry(root, `other-${fakePid(1)}-abc123`, DAY);

    const made = createLargeTempDir(PREFIX, 1, { env: { [LARGE_TMPDIR_ENV]: root } });

    expect(path.dirname(made)).toBe(root);
    expect(path.basename(made)).toMatch(new RegExp(`^${PREFIX}${process.pid}-[A-Za-z0-9]{6}$`));
    expect(existsSync(made)).toBe(true);
    expect(existsSync(abandoned)).toBe(false);
    expect(existsSync(recent)).toBe(true);
    expect(existsSync(other)).toBe(true);
  });

  test("measures the space after removing what a killed run left", () => {
    const root = createRoot();
    const abandoned = entry(root, `${PREFIX}${fakePid(1)}-abc123`, DAY);

    const made = createLargeTempDir(PREFIX, 100, {
      env: { [LARGE_TMPDIR_ENV]: root },
      probe: () => disk(existsSync(abandoned) ? 0 : 100),
    });

    expect(path.dirname(made)).toBe(root);
  });
});
