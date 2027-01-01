import { expect, test } from "bun:test";
import { MAX_WAITING_MERGES, MergeLanes } from "./lane.js";

test("merges of one repository follow each other, also after a failure", async () => {
  const lanes = new MergeLanes();
  const order: string[] = [];
  const work =
    (name: string, fails = false) =>
    async () => {
      order.push(`${name} starts`);
      await Bun.sleep(0);
      order.push(`${name} ends`);
      if (fails) throw new Error(name);
      return name;
    };
  const first = lanes.run("Acme/Repo", work("first", true));
  const second = lanes.run("acme/repo", work("second"));
  const third = lanes.run("acme/repo", work("third"));
  await expect(first).rejects.toThrow("first");
  expect(await Promise.all([second, third])).toEqual(["second", "third"]);
  expect(order).toEqual([
    "first starts",
    "first ends",
    "second starts",
    "second ends",
    "third starts",
    "third ends",
  ]);
});

test("another repository does not wait, and the queue is bounded", async () => {
  const lanes = new MergeLanes();
  const gate = Promise.withResolvers<void>();
  const waiting = Array.from({ length: MAX_WAITING_MERGES }, () =>
    lanes.run("acme/repo", () => gate.promise),
  );
  expect(await lanes.run("acme/other", async () => "merged")).toBe("merged");
  await expect(lanes.run("acme/repo", async () => {})).rejects.toThrow("Too many merges");
  gate.resolve();
  await Promise.all(waiting);
  expect(await lanes.run("acme/repo", async () => "again")).toBe("again");
});

test("a turn leased to another machine holds the repository until it is given back or lapses", async () => {
  const lanes = new MergeLanes();
  try {
    const order: string[] = [];
    const turn = (await lanes.lease("acme/repo", "env-1"))!;
    const own = lanes.run("Acme/Repo", async () => void order.push("own"));
    // Queued after it, a free repository's turn runs through: this one is held.
    await lanes.run("acme/other", async () => void order.push("other"));
    expect(order).toEqual(["other"]);
    expect(lanes.endLease("env-1", "another")).toBe(false);
    expect(lanes.endLease("env-1", turn)).toBe(true);
    await own;
    expect(order).toEqual(["other", "own"]);
    expect(lanes.endLease("env-1", turn)).toBe(false);

    expect(await lanes.lease("acme/repo", "env-1", { heldMs: 5 })).toBeString();
    expect(await lanes.run("acme/repo", async () => "after it lapsed")).toBe("after it lapsed");
  } finally {
    lanes.stop();
  }
});

test("a lease does not wait for ever, a repeated one replaces the first, and stop ends all", async () => {
  const lanes = new MergeLanes();
  try {
    const gate = Promise.withResolvers<void>();
    const busy = lanes.run("acme/repo", () => gate.promise);
    expect(await lanes.lease("acme/repo", "env-1", { waitMs: 5 })).toBeNull();
    gate.resolve();
    await busy;
    const lost = await lanes.lease("acme/repo", "env-1");
    const again = await lanes.lease("acme/repo", "env-1");
    expect(again).toBeString();
    expect(again).not.toBe(lost);
    const own = lanes.run("acme/repo", async () => "own");
    lanes.stop();
    expect(await own).toBe("own");
  } finally {
    lanes.stop();
  }
});

test("environments asked about the same merge share its turn, which ends with the last of them", async () => {
  const lanes = new MergeLanes();
  try {
    const waitMs = 5;
    const first = (await lanes.lease("acme/repo", "env-1", { merge: "7@a" }))!;
    // Another commit, or another pull request, is another merge.
    for (const merge of ["7@b", "8@a", undefined])
      expect(
        await lanes.lease("acme/repo", "env-3", { waitMs, ...(merge ? { merge } : {}) }),
      ).toBeNull();
    const second = (await lanes.lease("Acme/Repo", "env-2", { waitMs, merge: "7@a" }))!;
    expect(second).toBeString();
    expect(second).not.toBe(first);
    let ran = false;
    const own = lanes.run("acme/repo", async () => void (ran = true));
    // Asked again after a lost answer, one of them stays in the same turn.
    const again = (await lanes.lease("acme/repo", "env-1", { waitMs, merge: "7@a" }))!;
    expect(lanes.endLease("env-1", first)).toBe(false);
    expect(lanes.endLease("env-1", again)).toBe(true);
    await Bun.sleep(0);
    expect(ran).toBe(false);
    expect(lanes.endLease("env-2", second)).toBe(true);
    await own;
    expect(ran).toBe(true);
  } finally {
    lanes.stop();
  }
});

test("a shared turn also ends when one of its environments never gives it back", async () => {
  const lanes = new MergeLanes();
  try {
    const first = (await lanes.lease("acme/repo", "env-1", { merge: "7@a" }))!;
    expect(await lanes.lease("acme/repo", "env-2", { merge: "7@a", heldMs: 5 })).toBeString();
    expect(lanes.endLease("env-1", first)).toBe(true);
    expect(await lanes.run("acme/repo", async () => "after it lapsed")).toBe("after it lapsed");
  } finally {
    lanes.stop();
  }
});
