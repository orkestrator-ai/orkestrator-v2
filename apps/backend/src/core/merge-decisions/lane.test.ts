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
