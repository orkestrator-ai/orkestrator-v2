import { afterEach, expect, test } from "bun:test";
import { closeSync, mkdtempSync, openSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { publishedPid, waitForPublishedPid } from "../helpers/published-pid";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function pidFile(): string {
  const root = mkdtempSync(path.join(tmpdir(), "published-pid-"));
  roots.push(root);
  return path.join(root, "pid");
}

test("a file that exists but is still empty holds no PID", async () => {
  const file = pidFile();
  expect(await publishedPid(file)).toBeUndefined();
  const descriptor = openSync(file, "w");
  try {
    expect(await publishedPid(file)).toBeUndefined();
    let settled = false;
    const waiting = waitForPublishedPid(file, "the fixture").finally(() => {
      settled = true;
    });
    // Reads made while the file is empty must not end the wait.
    for (let read = 0; read < 3; read += 1) await publishedPid(file);
    expect(settled).toBe(false);
    writeSync(descriptor, "4242");
    expect(await waiting).toBe(4242);
  } finally {
    closeSync(descriptor);
  }
});

test("takes a shell's trailing newline and refuses what is not one PID", async () => {
  const file = pidFile();
  for (const [text, pid] of [
    ["17\n", 17],
    ["0", undefined],
    ["-5", undefined],
    ["12 34", undefined],
    ["\n", undefined],
  ] as const) {
    await Bun.write(file, text);
    expect(await publishedPid(file)).toBe(pid);
  }
});

test("a process that never writes its PID is named", async () => {
  const file = pidFile();
  const message = "the fixture did not publish its PID";
  await expect(waitForPublishedPid(file, "the fixture", 0)).rejects.toThrow(message);
  await Bun.write(file, "");
  await expect(waitForPublishedPid(file, "the fixture", 0)).rejects.toThrow(message);
});
