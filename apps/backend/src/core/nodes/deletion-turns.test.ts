import { expect, test } from "bun:test";
import { DeletionTurns } from "./deletion-turns.js";

/** Whether a turn was given by now. */
async function given(turn: Promise<(() => void) | null>): Promise<boolean> {
  return Promise.race([turn.then(() => true), Bun.sleep(5).then(() => false)]);
}

test("a machine gives four turns at once, and waits for no other machine", async () => {
  const turns = new DeletionTurns();
  const first = await Promise.all(Array.from({ length: 4 }, () => turns.take("a")));
  const fifth = turns.take("a");
  const sixth = turns.take("a");
  expect(await given(fifth)).toBe(false);
  expect(await given(turns.take("b"))).toBe(true);
  // Given back twice, it is free once.
  first[0]!();
  first[0]!();
  expect(await given(fifth)).toBe(true);
  expect(await given(sixth)).toBe(false);
  (await fifth)!();
  expect(await given(sixth)).toBe(true);
});

test("a stop ends the waiting, and its place in the queue goes to nobody", async () => {
  const turns = new DeletionTurns();
  const held = await Promise.all(Array.from({ length: 4 }, () => turns.take("a")));
  const stop = new AbortController();
  const waiting = turns.take("a", stop.signal);
  const next = turns.take("a");
  stop.abort();
  expect(await waiting).toBeNull();
  expect(await turns.take("a", stop.signal)).toBeNull();
  held[0]!();
  expect(await given(next)).toBe(true);
});
