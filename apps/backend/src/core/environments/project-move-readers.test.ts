import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { CommandFailedError } from "../shell.js";
import { fakeClock, fakeLsof, restorePlatform } from "./project-move-lsof-test-support.js";
import { newReaderBudget, readerWait, takeRecordsAway } from "./project-move-readers.js";

const { limitMs, intervalMs, lookMs } = readerWait;
let root: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(tmpdir(), "ork-move-readers-"));
});

afterEach(async () => {
  mock.restore();
  restorePlatform();
  await fs.rm(root, { recursive: true, force: true });
});

async function folder(name: string) {
  const records = path.join(root, name);
  await fs.mkdir(records);
  return { records, target: `${records}-away` };
}

async function expectInPlace({ records, target }: Awaited<ReturnType<typeof folder>>) {
  expect((await fs.stat(records)).mode & 0o700).toBe(0o700);
  await expect(fs.stat(target)).rejects.toThrow("ENOENT");
}

test("no look is repeated when the time would be up after the pause", async () => {
  const records = await folder("records");
  const clock = fakeClock();
  const looks = fakeLsof(() => {
    clock.elapsed = limitMs - intervalMs / 2;
    return true;
  });
  await expect(takeRecordsAway(records.records, records.target, newReaderBudget())).rejects.toThrow(
    "can't get argument buffer",
  );
  expect(looks).toEqual(["failure"]);
  expect(clock.elapsed).toBeLessThan(limitMs);
  await expectInPlace(records);
});

test("no look is repeated when the pause takes longer than the time that is left", async () => {
  const records = await folder("records");
  const clock = fakeClock();
  const looks = fakeLsof(() => {
    clock.elapsed = limitMs - 2 * intervalMs;
    return true;
  });
  spyOn(Bun, "sleep").mockImplementation(async () => {
    clock.elapsed = limitMs;
  });
  await expect(takeRecordsAway(records.records, records.target, newReaderBudget())).rejects.toThrow(
    "can't get argument buffer",
  );
  expect(looks).toEqual(["failure"]);
  await expectInPlace(records);
});

test("an lsof that was stopped has not found that nobody is there", async () => {
  const records = await folder("records");
  const clock = fakeClock();
  fakeLsof((_, timeoutMs) => {
    clock.elapsed += timeoutMs;
    // The exit code and the empty output of one that has nothing to list.
    throw new CommandFailedError("Command timed out", { exitCode: 1, timedOut: true });
  });
  await expect(takeRecordsAway(records.records, records.target, newReaderBudget())).rejects.toThrow(
    "timed out",
  );
  await expectInPlace(records);
});

test("a repeated look that hangs ends with the time that is left", async () => {
  const records = await folder("records");
  const clock = fakeClock();
  const timeouts: number[] = [];
  fakeLsof((look, timeoutMs) => {
    timeouts.push(timeoutMs);
    if (look === 0) {
      clock.elapsed = limitMs - 5 * intervalMs;
      return true;
    }
    clock.elapsed += timeoutMs;
    throw new Error("Command timed out");
  });
  // The failure is reported, and not that the last look had too little time.
  await expect(takeRecordsAway(records.records, records.target, newReaderBudget())).rejects.toThrow(
    "can't get argument buffer",
  );
  expect(timeouts).toEqual([limitMs, 4 * intervalMs]);
  expect(clock.elapsed).toBe(limitMs);
  await expectInPlace(records);
});

test("folders share the time, and one that comes too late is still looked at", async () => {
  const [first, second, third] = [await folder("a"), await folder("b"), await folder("c")];
  const clock = fakeClock();
  const budget = newReaderBudget();
  let failing = true;
  const timeouts: number[] = [];
  const looks = fakeLsof((_, timeoutMs) => {
    timeouts.push(timeoutMs);
    return failing;
  });
  await expect(takeRecordsAway(first.records, first.target, budget)).rejects.toThrow("argument");
  expect(looks.length).toBeGreaterThan(2);
  // What happens between two folders does not count as waiting.
  clock.elapsed += limitMs;
  const before = clock.elapsed;
  looks.length = 0;
  timeouts.length = 0;
  await expect(takeRecordsAway(second.records, second.target, budget)).rejects.toThrow("argument");
  expect(looks).toEqual(["failure"]);
  expect(timeouts).toEqual([lookMs]);
  expect(clock.elapsed).toBe(before);
  await expectInPlace(first);
  await expectInPlace(second);
  failing = false;
  looks.length = 0;
  await takeRecordsAway(third.records, third.target, budget);
  expect(looks).toEqual(["nobody", "nobody"]);
  expect((await fs.stat(third.target)).mode & 0o700).toBe(0o700);
});
