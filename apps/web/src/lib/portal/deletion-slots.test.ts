import { expect, test } from "bun:test";
import type { BackendId } from "@orkestrator/protocol/federation";
import { createSlots, inDeletionSlot, readInSlot } from "./deletion-slots";

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const on = (machine: string) => machine as BackendId;

/** Jobs that end when the test says so, named in the order they started. */
function jobs() {
  const started: string[] = [];
  const ends = new Map<string, () => void>();
  return {
    started,
    run: (name: string) => () => {
      started.push(name);
      return new Promise<void>((resolve) => ends.set(name, resolve));
    },
    end: async (name: string) => {
      ends.get(name)!();
      await flush();
    },
  };
}

test("approvals and reads share two places, and a machine is asked one thing at a time", async () => {
  const { started, run, end } = jobs();
  const all = [
    inDeletionSlot(["a"], run("approve a")),
    readInSlot(on("a"), run("read a1")),
    readInSlot(on("a"), run("read a2")),
    readInSlot(on("b"), run("read b")),
    readInSlot(undefined, run("read own")),
  ];
  await flush();
  // An approval on the same machine does not keep its reads waiting.
  expect(started).toEqual(["approve a", "read a1"]);
  // A machine that does not answer leaves the other place to the rest.
  await end("approve a");
  expect(started.at(-1)).toBe("read b");
  await end("read b");
  expect(started.at(-1)).toBe("read own");
  await end("read own");
  expect(started).toHaveLength(4);
  await end("read a1");
  expect(started.at(-1)).toBe("read a2");
  await end("read a2");
  await Promise.all(all);
});

test("a place given back early is free once, and one is given back after a failure", async () => {
  const inSlot = createSlots(1);
  const { started, run, end } = jobs();
  const first = inSlot(["a"], async (release) => {
    release();
    release();
    await run("first")();
  });
  const second = inSlot(["a"], run("second"));
  const third = inSlot(["a"], run("third"));
  await flush();
  expect(started).toEqual(["first", "second"]);
  // Its end does not free the place the second job has now.
  await end("first");
  expect(started).toHaveLength(2);
  await end("second");
  await end("third");
  await Promise.all([first, second, third]);
  await expect(inSlot(["a"], () => Promise.reject(new Error("offline")))).rejects.toThrow(
    "offline",
  );
  expect(await inSlot(["a"], async () => "next")).toBe("next");
});
