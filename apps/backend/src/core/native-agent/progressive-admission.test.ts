/**
 * The source-read scheduler on its own: priority, anti-starvation promotion,
 * queue bounds and cancellation (`progressive-admission.ts`).
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  isProgressiveReadCancelled,
  ProgressiveAdmission,
  progressiveReadCancelled,
} from "./progressive-admission.js";

const admissions: ProgressiveAdmission[] = [];
afterEach(() => {
  for (const admission of admissions.splice(0)) admission.clear();
});

function admission(visible: (session: string) => boolean = () => false) {
  let now = 0;
  const instance = new ProgressiveAdmission(visible, () => now);
  admissions.push(instance);
  for (let slot = 0; slot < 8; slot += 1) instance.start(`slot-${slot}\0progressive-v1\0state`);
  // A started read takes the slot it was admitted to, as `progressiveRead` does.
  const order: string[] = [];
  const run = (name: string) => async () => {
    instance.start(name);
    order.push(name);
  };
  return {
    instance,
    order,
    run,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe("ProgressiveAdmission", () => {
  test("a visible session takes the next free slot ahead of older hidden work", async () => {
    const { instance, advance, order, run } = admission((session) => session === "visible");
    const hidden = instance.enqueue("hidden", "hidden-session", run("hidden"));
    const shown = instance.enqueue("shown", "visible", run("shown"));
    advance(100);
    instance.finish("slot-0\0progressive-v1\0state");
    await shown;
    expect(order).toEqual(["shown"]);
    instance.finish("slot-1\0progressive-v1\0state");
    await hidden;
    expect(order).toEqual(["shown", "hidden"]);
  });

  test("hidden work halfway to its deadline is promoted ahead of visible work", async () => {
    const { instance, advance, order, run } = admission((session) => session === "visible");
    const hidden = instance.enqueue("hidden", "hidden-session", run("hidden"));
    advance(100);
    const shown = instance.enqueue("shown", "visible", run("shown"));
    // 500 ms of the hidden read's 1 s wait have passed; the visible one has 600 ms left.
    advance(400);
    instance.finish("slot-0\0progressive-v1\0state");
    await hidden;
    expect(order).toEqual(["hidden"]);
    instance.finish("slot-1\0progressive-v1\0state");
    await shown;
    expect(order).toEqual(["hidden", "shown"]);
  });

  test("work whose deadline passed is refused instead of run", async () => {
    const { instance, advance } = admission();
    let ran = false;
    const late = instance.enqueue("late", "session", async () => {
      ran = true;
    });
    advance(1_000);
    instance.finish("slot-0\0progressive-v1\0state");
    await expect(late).rejects.toThrow("overloaded");
    expect(ran).toBe(false);
    expect(instance.diagnostics().limits.deadline).toBe(1);
  });

  test("the queue's key bytes are bounded", async () => {
    const { instance } = admission();
    const big = "k".repeat(100_000);
    const first = instance.enqueue(`${big}-1`, "s", async () => 1);
    // 2 × (100,002 + 1) bytes each: the second would pass 256 KiB.
    await expect(instance.enqueue(`${big}-2`, "s", async () => 2)).rejects.toThrow("overloaded");
    expect(instance.diagnostics()).toMatchObject({ queued: 1, limits: { queue: 1 } });
    // A small key still fits beside the first.
    const small = instance.enqueue("small", "s", async () => 3);
    expect(instance.diagnostics().queued).toBe(2);
    instance.cancel();
    await expect(first).rejects.toThrow("stopped");
    await expect(small).rejects.toThrow("stopped");
  });

  test("the queue's entry count is bounded", async () => {
    const { instance } = admission();
    const queued = Array.from({ length: 64 }, (_, i) =>
      instance.enqueue(`k${i}`, "s", async () => i),
    );
    await expect(instance.enqueue("k64", "s", async () => 64)).rejects.toThrow("overloaded");
    instance.cancel();
    expect((await Promise.allSettled(queued)).every((r) => r.status === "rejected")).toBe(true);
  });

  test("cancelling one session leaves another's work queued and marks the error", async () => {
    const { instance } = admission();
    const removed = instance.enqueue("a", "removed", async () => "a");
    const kept = instance.enqueue("b", "kept", async () => "b");
    instance.cancel("removed");
    const error = await removed.then(
      () => undefined,
      (reason: unknown) => reason,
    );
    expect(isProgressiveReadCancelled(error)).toBe(true);
    expect(instance.pending("a")).toBeUndefined();
    expect(instance.pending("b")).toBe(kept);
    instance.finish("slot-0\0progressive-v1\0state");
    expect(await kept).toBe("b");
  });

  test("only a stop is a cancellation; an overload or a provider failure is not", () => {
    const { instance } = admission();
    expect(isProgressiveReadCancelled(progressiveReadCancelled())).toBe(true);
    expect(isProgressiveReadCancelled(instance.overload("source"))).toBe(false);
    expect(isProgressiveReadCancelled(new Error("Native agent read stopped"))).toBe(false);
    expect(isProgressiveReadCancelled("Native agent read stopped")).toBe(false);
  });
});
