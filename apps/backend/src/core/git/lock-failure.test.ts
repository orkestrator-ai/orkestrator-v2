import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describeGitLockFailure } from "./lock-failure.js";

describe("describeGitLockFailure", () => {
  let root: string;
  let lock: string;
  const created = Date.parse("2026-12-22T12:47:35Z");
  const refusal = () =>
    new Error(
      `error: Unable to create '${lock}': File exists.\n\nAnother git process seems to be running`,
    );

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "ork-lock-failure-"));
    lock = path.join(root, "index.lock");
    await fs.writeFile(lock, "");
    await fs.utimes(lock, created / 1000, created / 1000);
  });
  afterEach(() => fs.rm(root, { recursive: true, force: true }));

  test("names an old lock, since when it exists, and what to do; it stays in place", async () => {
    const message = await describeGitLockFailure(refusal(), created + 28 * 3_600_000);
    expect(message).toContain("left since 2026-12-22 12:47 UTC");
    expect(message).toContain(lock);
    expect(message).toContain("delete the file and sync again");
    expect((await fs.stat(lock)).isFile()).toBe(true);
  });

  test("does not suggest deleting a lock a live process may own", async () => {
    const message = await describeGitLockFailure(refusal(), created + 9 * 60_000);
    expect(message).toContain("Another Git process is using this checkout");
    expect(message).not.toContain("delete");
  });

  test("leaves a released lock and any other failure to Git's own message", async () => {
    expect(await describeGitLockFailure(new Error("fatal: Not possible to fast-forward"))).toBe(
      null,
    );
    await fs.unlink(lock);
    expect(await describeGitLockFailure(refusal())).toBe(null);
  });
});
