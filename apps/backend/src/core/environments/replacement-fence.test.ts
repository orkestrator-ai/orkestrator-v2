import { expect, test } from "bun:test";
import { EnvironmentMutationFence } from "./replacement-fence.js";

test("exclusive Git reservation excludes environment and raw-path writers through commit", async () => {
  const fence = new EnvironmentMutationFence();
  let admitted!: () => void;
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    admitted = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const operation = fence.withExclusiveMutation("env", ["/tmp/rewind-worktree"], async () => {
    // Only commands inside the reservation can mutate the environment.
    fence.beginMutation("env")();
    admitted();
    await gate;
    fence.beginMutation("env")();
  });
  await ready;
  try {
    expect(() => fence.beginMutation("env")).toThrow("being moved");
    expect(() => fence.beginAgentWork("env")).toThrow("being moved");
    expect(() => fence.beginWorktreeMutation("/tmp/rewind-worktree/new-file")).toThrow(
      "being moved",
    );
    await expect(fence.withExclusiveMutation("env", [], async () => {})).rejects.toThrow();
    await expect(fence.withReplacement("env", async () => {})).rejects.toThrow("being moved");
  } finally {
    release();
    await operation;
  }
  fence.beginMutation("env")();
  fence.beginAgentWork("env")();
  fence.beginWorktreeMutation("/tmp/rewind-worktree/new-file")();
});

test("exclusive reset refuses in-flight writes and releases after failure", async () => {
  const fence = new EnvironmentMutationFence();
  const release = fence.beginMutation("env");
  await expect(fence.withExclusiveMutation("env", [], async () => {})).rejects.toThrow(
    "in progress",
  );
  release();
  const releasePath = fence.beginWorktreeMutation("/tmp/rewind-worktree/new-file");
  await expect(
    fence.withExclusiveMutation("env", ["/tmp/rewind-worktree"], async () => {}),
  ).rejects.toThrow("file mutation");
  releasePath();
  await expect(
    fence.withExclusiveMutation("env", [], async () => {
      throw new Error("save failed");
    }),
  ).rejects.toThrow("save failed");
  fence.beginMutation("env")();
});

test("recovery allows only its own replacement start and releases admission even on failure", async () => {
  const fence = new EnvironmentMutationFence();
  const gate = Promise.withResolvers<void>();
  const restart = fence.withBackendRestart("env", async () => {
    await gate.promise;
    fence.assertNotMoving("env");
    throw new Error("start failed");
  });
  try {
    expect(() => fence.assertNotMoving("env")).toThrow("restarting");
    expect(() => fence.beginAgentWork("env")).toThrow("restarting");
    await expect(fence.withBackendRestart("env", async () => {})).rejects.toThrow("restarting");
    fence.assertNotMoving("sibling");
  } finally {
    gate.resolve();
    await expect(restart).rejects.toThrow("start failed");
  }
  fence.assertNotMoving("env");
  fence.beginAgentWork("env")();
});

test("a restart waits for an admitted worker start before draining, then retires the generation", async () => {
  const fence = new EnvironmentMutationFence();
  const before = fence.runtimeGeneration("env");
  // A worker start admitted before the restart, whose state file is not written yet.
  const releaseStart = fence.beginMutation("env");
  const order: string[] = [];
  const restart = fence.withBackendRestart("env", async () => {
    order.push("drain");
  });
  // The restart is parked on the admitted start, not on time: flushing
  // microtasks would let it run if it were not waiting.
  for (let turn = 0; turn < 10; turn++) await Promise.resolve();
  // New starts are refused while the restart waits; the admitted one finishes first.
  expect(() => fence.beginMutation("env")).toThrow("restarting");
  expect(order).toEqual([]);
  order.push("start-landed");
  releaseStart();
  await restart;
  expect(order).toEqual(["start-landed", "drain"]);
  expect(fence.runtimeGeneration("env")).toBe(before + 1);
  expect(fence.runtimeGeneration("sibling")).toBe(0);
});

test("a restart gives up on a mutation that never settles and releases its fence", async () => {
  const fence = new EnvironmentMutationFence();
  const stuck = fence.beginMutation("env");
  let ran = false;
  await expect(
    fence.withBackendRestart(
      "env",
      async () => {
        ran = true;
      },
      10,
    ),
  ).rejects.toThrow("still in progress");
  expect(ran).toBe(false);
  stuck();
  fence.beginAgentWork("env")();
  fence.beginMutation("env")();
});
