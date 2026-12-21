import { afterEach, expect, test } from "bun:test";

import type { CommandContext } from "../commands/context.js";
import { LocalServerRuntime } from "../local-server-runtime.js";
import { enqueuePersistedContainerBridgeOperation } from "./bridge-operations.js";

const FULL_ID = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const SHORT_ID = FULL_ID.slice(0, 12);

const runtimes: LocalServerRuntime[] = [];
afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.shutdown();
});

function context() {
  const localServers = new LocalServerRuntime();
  runtimes.push(localServers);
  // The keys the runtime's queue was asked to serialize on.
  const keys: string[] = [];
  const enqueue = localServers.enqueueContainerBridgeOperation.bind(localServers);
  localServers.enqueueContainerBridgeOperation = (agent, containerId, operation) => {
    keys.push(`${agent}:${containerId}`);
    return enqueue(agent, containerId, operation);
  };
  const ctx = {
    runtime: { localServers },
    storage: { loadEnvironments: async () => [{ id: "env-1", containerId: FULL_ID }] },
  } as unknown as Pick<CommandContext, "runtime" | "storage">;
  return { ctx, keys };
}

async function flushMicrotasks() {
  for (let turn = 0; turn < 50; turn += 1) await Promise.resolve();
}

for (const agent of ["codex", "cursor", "claude"] as const) {
  test(`a ${agent} stop by abbreviated ID waits for a start by full ID`, async () => {
    const { ctx, keys } = context();
    const order: string[] = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const start = enqueuePersistedContainerBridgeOperation(ctx, agent, FULL_ID, async (id) => {
      order.push(`start:${id}`);
      await held;
      order.push("start:done");
    });
    const stop = enqueuePersistedContainerBridgeOperation(ctx, agent, SHORT_ID, async (id) => {
      order.push(`stop:${id}`);
    });
    await flushMicrotasks();
    // Both were queued under the persisted ID, so they share one lock.
    expect(keys).toEqual([`${agent}:${FULL_ID}`, `${agent}:${FULL_ID}`]);
    expect(order).toEqual([`start:${FULL_ID}`]);
    release();
    await Promise.all([start, stop]);
    expect(order).toEqual([`start:${FULL_ID}`, "start:done", `stop:${FULL_ID}`]);
  });
}

test("an unknown container keeps the ID it was given", async () => {
  const { ctx, keys } = context();
  const seen = await enqueuePersistedContainerBridgeOperation(
    ctx,
    "codex",
    "other-container",
    async (id) => id,
  );
  expect(seen).toBe("other-container");
  expect(keys).toEqual(["codex:other-container"]);
});
