import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { withStateLock } from "./state-lock.js";

const nodeRequire = createRequire(import.meta.url);
let directory: string;
const holders: Bun.Subprocess[] = [];

beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), "state-lock-test-"));
});
afterEach(async () => {
  for (const holder of holders.splice(0)) {
    holder.kill("SIGKILL");
    await holder.exited;
  }
  rmSync(directory, { recursive: true, force: true });
});

const lock = <T>(waitMs: number, settle: () => T) =>
  withStateLock(nodeRequire, directory, waitMs, settle);

/** Another process that runs the embedded source, as the control does, and holds the lock. */
async function holder() {
  const held = path.join(directory, "held");
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `const fs = require("node:fs");
       (${withStateLock.toString()})(require, ${JSON.stringify(directory)}, 5000, () => {
         fs.writeFileSync(${JSON.stringify(held)}, "");
         const end = Date.now() + 180_000; // Should this test end without killing it.
         while (Date.now() < end) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
       });`,
    ],
    { stdin: "ignore", stdout: "ignore", stderr: "inherit" },
  );
  holders.push(child);
  const deadline = Date.now() + 20_000;
  while (!existsSync(held)) {
    if (Date.now() >= deadline) throw new Error("The other process did not get the lock");
    await Bun.sleep(20);
  }
  return child;
}

test("one that is held keeps others out, and is free again once its holder was killed", async () => {
  const child = await holder();
  let ran = false;
  expect(() => lock(60, () => (ran = true))).toThrow("database is locked");
  expect(ran).toBe(false);
  child.kill("SIGKILL");
  await child.exited;
  expect(lock(0, () => "settled")).toBe("settled");
}, 30_000);

test("it is given back after the work, also when that fails", () => {
  expect(() =>
    lock(0, () => {
      throw new Error("no state");
    }),
  ).toThrow("no state");
  expect(lock(0, () => 1)).toBe(1);
  expect(lock(0, () => 2)).toBe(2);
  expect(readdirSync(directory)).toEqual(["state-lock"]);
});

test("a link or a FIFO in its place is refused without waiting on it", () => {
  const file = path.join(directory, "state-lock");
  const target = path.join(directory, "target");
  symlinkSync(target, file);
  expect(() => lock(0, () => 1)).toThrow();
  expect(existsSync(target)).toBe(false);
  rmSync(file);
  execFileSync("mkfifo", [file]);
  expect(() => lock(0, () => 1)).toThrow("Invalid validation state lock");
});
