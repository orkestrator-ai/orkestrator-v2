/** The lock that lets one validation run at a time work in a workspace, and who may take it over. */
import { afterEach, expect, setSystemTime, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { createWorkspaceLock, type LockHolder, WORKSPACE_LOCK_LOOKS } from "./workspace-lock.js";
import { heldLock, lockIn, SECOND, stateOf } from "./workspace-lock-test-support.js";

const directories: string[] = [];
afterEach(() => {
  setSystemTime();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true });
});

function workspace(
  gone = false,
  endSilent?: (record: LockHolder, directory: string) => boolean,
  leftNothing?: () => boolean,
) {
  const artifacts = mkdtempSync(path.join(tmpdir(), "workspace-lock-"));
  directories.push(artifacts);
  const lockFor = (runId: string) => {
    mkdirSync(path.join(artifacts, runId), { recursive: true });
    return createWorkspaceLock(createRequire(import.meta.url), {
      artifacts,
      runId,
      ...WORKSPACE_LOCK_LOOKS,
      isGone: () => gone,
      ...(endSilent ? { endSilent } : {}),
      ...(leftNothing ? { leftNothing } : {}),
    });
  };
  const owner = () => readFileSync(path.join(lockIn(artifacts), "owner"), "utf8");
  return { artifacts, lockFor, owner };
}

test("goes from one run to the next, always with its owner", () => {
  const { artifacts, lockFor, owner } = workspace();
  const [first, second] = [lockFor("first"), lockFor("second")];
  expect(first.acquire()).toBe(true);
  expect(owner()).toBe("first");
  expect(second.acquire()).toBe(false);
  // Nobody gives back a lock that is not theirs.
  second.release();
  second.abandon();
  expect(owner()).toBe("first");
  first.release();
  expect(existsSync(lockIn(artifacts))).toBe(false);
  expect(lockFor("second").acquire()).toBe(true);
  expect(owner()).toBe("second");
});

test("is taken from a run whose worker is gone, by one of those who wait", async () => {
  const { artifacts, lockFor, owner } = workspace(true);
  await stateOf(artifacts, "lost", { status: "running", silentMs: 60 * SECOND });
  await heldLock(artifacts, "lost");
  const waiting = [lockFor("second"), lockFor("third")];
  expect(waiting.map((lock) => lock.acquire()).filter(Boolean)).toHaveLength(1);
  expect(owner()).toBe("second");
});

test("is left to a run whose worker may still live", async () => {
  const { artifacts, lockFor, owner } = workspace();
  await stateOf(artifacts, "alive", { status: "running", silentMs: 60 * SECOND });
  await heldLock(artifacts, "alive", 60 * 60 * SECOND);
  expect(lockFor("second").acquire()).toBe(false);
  expect(owner()).toBe("alive");
});

test.each(["completed", "failed", "cancelled"])(
  "is taken from a run that ended (%s) but was cut off before it gave the lock back",
  async (status) => {
    const { artifacts, lockFor, owner } = workspace();
    await heldLock(artifacts, "ended");
    await stateOf(artifacts, "ended", { status, silentMs: 0 });
    // It may be about to do so.
    expect(lockFor("second").acquire()).toBe(false);
    await stateOf(artifacts, "ended", { status, silentMs: 5 * SECOND });
    expect(lockFor("second").acquire()).toBe(true);
    expect(owner()).toBe("second");
  },
);

test.each([
  ["has no owner file", undefined],
  ["names no run", "../elsewhere"],
  ["names a run that left no state", "unknown"],
])("one that %s is taken once it is old enough", async (_name, written) => {
  const { artifacts, lockFor, owner } = workspace();
  await heldLock(artifacts, written, 5 * SECOND);
  // An older worker creates the lock just before it writes its owner.
  expect(lockFor("second").acquire()).toBe(false);
  await heldLock(artifacts, written, 60 * SECOND);
  expect(lockFor("second").acquire()).toBe(true);
  expect(owner()).toBe("second");
});

test("abandoning a lost run's lock frees the workspace at once", async () => {
  const { artifacts, lockFor } = workspace();
  await heldLock(artifacts, "lost");
  lockFor("lost").abandon();
  expect(existsSync(lockIn(artifacts))).toBe(false);
  expect(lockFor("second").acquire()).toBe(true);
});

/** Asks once a second, on a clock that only these calls move. */
function asker(lock: { acquire(): boolean }) {
  let at = Date.now();
  return () => {
    setSystemTime(new Date((at += SECOND)));
    return lock.acquire();
  };
}

test("is taken from a worker that hangs, once it wrote nothing in ten looks and was ended", async () => {
  const ended: string[] = [];
  let ends = false;
  const { artifacts, lockFor, owner } = workspace(false, (_record, directory) => {
    ended.push(path.basename(directory));
    return ends;
  });
  await stateOf(artifacts, "hangs", { status: "running", silentMs: 60 * SECOND });
  await heldLock(artifacts, "hangs");
  const ask = asker(lockFor("second"));
  // After the machine slept every worker looks silent for a moment.
  for (let look = 0; look < 9; look++) expect(ask()).toBe(false);
  await stateOf(artifacts, "hangs", { status: "running", silentMs: 0 });
  for (let look = 0; look < 9; look++) expect(ask()).toBe(false);
  expect(ended).toEqual([]);
  // It could not be ended yet, so its commands may still run.
  expect(ask()).toBe(false);
  expect(owner()).toBe("hangs");
  ends = true;
  expect(ask()).toBe(true);
  expect(ended).toEqual(["hangs", "hangs"]);
  expect(owner()).toBe("second");
});

test("waits a moment for the command of a worker that ended just now", async () => {
  const { artifacts, lockFor } = workspace(true);
  await stateOf(artifacts, "lost", { status: "running", silentMs: 60 * SECOND, running: true });
  await heldLock(artifacts, "lost");
  const ask = asker(lockFor("second"));
  expect([ask(), ask(), ask()]).toEqual([false, false, false]);
  expect(ask()).toBe(true);
});

test("a worker that could not be ended keeps it, however old its state is", async () => {
  let tries = 0;
  const { artifacts, lockFor, owner } = workspace(false, () => {
    tries += 1;
    throw new Error("The mark could not be written");
  });
  await stateOf(artifacts, "hangs", { status: "running", silentMs: 60 * SECOND });
  await heldLock(artifacts, "hangs");
  const ask = asker(lockFor("second"));
  for (let look = 0; look < 60; look++) expect(ask()).toBe(false);
  expect(tries).toBe(51);
  expect(owner()).toBe("hangs");
});

test("is kept while something of a worker that is gone still runs", async () => {
  let ended = false;
  const { artifacts, lockFor, owner } = workspace(true, undefined, () => ended);
  await stateOf(artifacts, "lost", { status: "running", silentMs: 60 * SECOND, running: true });
  await heldLock(artifacts, "lost");
  const ask = asker(lockFor("second"));
  for (let look = 0; look < 20; look++) expect(ask()).toBe(false);
  expect(owner()).toBe("lost");
  ended = true;
  expect(ask()).toBe(true);
});
