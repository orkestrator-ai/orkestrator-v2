import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FixtureCleanup } from "./fixture-cleanup.test-support.js";

test("a failed setup stops every fixture that started, also one that finishes later", async () => {
  const cleanup = new FixtureCleanup();
  const roots: string[] = [];
  const stopped: string[] = [];
  const start = async (name: string, setup: () => Promise<void>) => {
    const root = await mkdtemp(path.join(tmpdir(), "ork-fixture-cleanup-"));
    roots.push(root);
    cleanup.add(async () => {
      stopped.push(name);
      await rm(root, { recursive: true, force: true });
    });
    await setup();
    return name;
  };
  const failedFirst = Promise.withResolvers<void>();
  const failing = start("failing", async () => {
    failedFirst.resolve();
    throw new Error("git init failed");
  });
  const slow = failedFirst.promise.then(() => start("slow", async () => undefined));
  await expect(cleanup.startAll([failing, slow])).rejects.toThrow("git init failed");
  expect(stopped.sort()).toEqual(["failing", "slow"]);
  expect(roots.map((root) => existsSync(root))).toEqual([false, false]);
});

test("one stop that fails does not keep the others from running", async () => {
  const cleanup = new FixtureCleanup();
  const stopped: string[] = [];
  expect(await cleanup.startAll([Promise.resolve(1), Promise.resolve("b")])).toEqual([1, "b"]);
  cleanup.add(() => stopped.push("root"));
  cleanup.add(() => Promise.reject(new Error("dispose failed")));
  cleanup.add(() => stopped.push("server"));
  await expect(cleanup.stopAll()).rejects.toThrow("did not stop cleanly");
  expect(stopped).toEqual(["server", "root"]);
  // Nothing runs twice.
  await cleanup.stopAll();
  expect(stopped).toHaveLength(2);
});
