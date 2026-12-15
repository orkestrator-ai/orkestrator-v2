import { expect, test } from "bun:test";
import type { NodeMode } from "@orkestrator/protocol/command-nodes";
import { createTicketAdmissionSweep } from "./ticket-admission-sweep.js";

function sweep(initial: NodeMode) {
  let mode = initial;
  let finish!: () => void;
  let fail!: (error: Error) => void;
  let passes = 0;
  const run = createTicketAdmissionSweep(
    () => mode,
    () => {
      passes++;
      return new Promise<void>((resolve, reject) => {
        finish = resolve;
        fail = reject;
      });
    },
  );
  return {
    run,
    passes: () => passes,
    finish: () => finish(),
    fail: (error: Error) => fail(error),
    setMode: (next: NodeMode) => (mode = next),
  };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test("one pass at a time: a pass still running is not stacked", async () => {
  const s = sweep("command");
  expect(s.run()).toBe(true);
  await settle();
  expect(s.run()).toBe(false);
  expect(s.passes()).toBe(1);
  s.finish();
  await settle();
  expect(s.run()).toBe(true);
  await settle();
  expect(s.passes()).toBe(2);
});

test("a failed pass does not stop the next one", async () => {
  const s = sweep("standalone");
  expect(s.run()).toBe(true);
  await settle();
  s.fail(new Error("owner unreachable"));
  await settle();
  expect(s.run()).toBe(true);
  await settle();
  expect(s.passes()).toBe(2);
});

test("a leaf never reconciles, and the mode is read on every pass", async () => {
  const s = sweep("leaf");
  expect(s.run()).toBe(false);
  await settle();
  expect(s.passes()).toBe(0);
  s.setMode("command");
  expect(s.run()).toBe(true);
  await settle();
  expect(s.passes()).toBe(1);
});
