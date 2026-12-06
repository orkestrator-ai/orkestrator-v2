import { describe, expect, test } from "bun:test";
import { runPostReadyGroups } from "./post-ready.js";

describe("runPostReadyGroups (efficiency 2002 D-1)", () => {
  test("runs every group at once", async () => {
    const started: string[] = [];
    const gates = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>();
    const group = (name: string) =>
      [
        name,
        async () => {
          started.push(name);
          const gate = Promise.withResolvers<void>();
          gates.set(name, gate);
          await gate.promise;
        },
      ] as const;
    const running = runPostReadyGroups([group("a"), group("b"), group("c")]);
    await Promise.resolve();
    // All three began before any finished.
    expect(started).toEqual(["a", "b", "c"]);
    for (const gate of gates.values()) gate.resolve();
    await running;
  });

  test("a failing group neither stops nor hides another's work", async () => {
    const finished: string[] = [];
    const slow = Promise.withResolvers<void>();
    const running = runPostReadyGroups([
      [
        "fails-first",
        async () => {
          throw new Error("credential sync rejected");
        },
      ],
      [
        "slow",
        async () => {
          await slow.promise;
          finished.push("slow");
        },
      ],
      [
        "fails-later",
        async () => {
          throw new Error("port lookup failed");
        },
      ],
    ]);
    let settled = false;
    void running.catch(() => undefined).finally(() => (settled = true));
    await Promise.resolve();
    // The start does not report until the slow group has finished.
    expect(settled).toBe(false);
    slow.resolve();
    // The first failure in list order is the start's error.
    await expect(running).rejects.toThrow("credential sync rejected");
    expect(finished).toEqual(["slow"]);
  });

  test("resolves when every group succeeds", async () => {
    let ran = 0;
    await runPostReadyGroups([
      ["one", async () => (ran += 1)],
      ["two", async () => (ran += 1)],
    ]);
    expect(ran).toBe(2);
  });
});
