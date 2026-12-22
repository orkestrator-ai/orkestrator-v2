import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PRIVATE_TMPDIR_ENV, PRIVATE_TMPDIR_PREFIX } from "../private-tmpdir";
import { PARENT_TMPDIR_ENV, TEST_TEMP_SWEPT_ENV, tempDirsSweptByRunner } from "../temp-sweep";
import { GIT_CONFIG_DIRECTORY_PREFIX, WORKTREE_DIRECTORY_PREFIX } from "../test-temp-sweeps";

const HOUR_MS = 60 * 60 * 1_000;
const MODULE = path.join(import.meta.dir, "../test-temp-sweeps.ts");
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function aged(target: string, ageMs: number): string {
  mkdirSync(target);
  const modified = new Date(Date.now() - ageMs);
  utimesSync(target, modified, modified);
  return target;
}

test("the runner's one sweep covers all three preload sweeps", () => {
  // A fresh process whose temporary directory is `root`, like a runner's. The
  // private root is named too: on macOS it is otherwise the shared
  // `/private/tmp`, where the sweep also collects what other runs left behind.
  const root = mkdtempSync(path.join(tmpdir(), "orkestrator-test-temp-sweeps-"));
  roots.push(root);
  const dead = spawnSync(process.execPath, ["--eval", ""], { timeout: 5_000 }).pid;
  const stale = [
    aged(path.join(root, `${GIT_CONFIG_DIRECTORY_PREFIX}${dead}-Stale1`), 2 * HOUR_MS),
    aged(path.join(root, `${WORKTREE_DIRECTORY_PREFIX}${dead}-Stale2`), 2 * HOUR_MS),
    aged(path.join(root, `${PRIVATE_TMPDIR_PREFIX}${dead}-Stale3`), 2 * HOUR_MS),
  ];
  const fresh = aged(path.join(root, `${WORKTREE_DIRECTORY_PREFIX}${dead}-Fresh1`), 60_000);

  const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: root };
  delete env[PARENT_TMPDIR_ENV];
  delete env[PRIVATE_TMPDIR_ENV];
  const result = spawnSync(
    process.execPath,
    [
      "--eval",
      `const { sweepTestTempDirs } = await import(${JSON.stringify(MODULE)});
       console.log(JSON.stringify(sweepTestTempDirs(${JSON.stringify(root)})));`,
    ],
    { env, encoding: "utf8", timeout: 20_000 },
  );
  expect(result.status).toBe(0);
  expect((JSON.parse(result.stdout) as string[]).toSorted()).toEqual(stale.toSorted());
  for (const directory of stale) expect(existsSync(directory)).toBe(false);
  expect(existsSync(fresh)).toBe(true);
});

test("only the runner's exact marker suppresses a preload's sweep", () => {
  expect(tempDirsSweptByRunner({})).toBe(false);
  expect(tempDirsSweptByRunner({ [TEST_TEMP_SWEPT_ENV]: "0" })).toBe(false);
  expect(tempDirsSweptByRunner({ [TEST_TEMP_SWEPT_ENV]: "1" })).toBe(true);
});
