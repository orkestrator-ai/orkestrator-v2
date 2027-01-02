import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { currentToolchainBinDir, isOwnToolchainBinDir } from "./layout.js";

let root: string;
let dataDir: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "ork-toolchain-layout-"));
  dataDir = path.join(root, "data");
});

afterEach(() => rm(root, { recursive: true, force: true }));

test("a data directory's own sets are told from a directory somebody supplied", async () => {
  const binRoot = path.join(dataDir, "toolchains", "bin");
  // Before the first install there is nothing on disk yet.
  expect(isOwnToolchainBinDir(dataDir, binRoot)).toBe(true);
  expect(isOwnToolchainBinDir(dataDir, undefined)).toBe(true);

  const set = path.join(binRoot, "digest");
  const supplied = path.join(root, "supplied");
  await mkdir(set, { recursive: true });
  await mkdir(supplied);
  await symlink(set, currentToolchainBinDir(dataDir));
  for (const own of [binRoot, set, currentToolchainBinDir(dataDir)]) {
    expect(isOwnToolchainBinDir(dataDir, own)).toBe(true);
  }
  for (const other of [supplied, dataDir, path.join(set, "nested"), path.join(root, "absent")]) {
    expect(isOwnToolchainBinDir(dataDir, other)).toBe(false);
  }

  // A backend resolves links in the directory it was given, not in its data directory.
  const linked = path.join(root, "linked");
  await symlink(dataDir, linked);
  expect(isOwnToolchainBinDir(linked, set)).toBe(true);
  expect(isOwnToolchainBinDir(linked, path.join(linked, "toolchains", "bin", "later"))).toBe(true);
});
