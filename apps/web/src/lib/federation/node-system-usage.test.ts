import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { unknownCommand } from "@orkestrator/protocol/contract/errors";
import type { BackendId } from "@orkestrator/protocol/federation";
import { invoke as nativeInvoke } from "@/lib/native/backend";
import { portalStore } from "@/lib/portal/portal-store";
import { FakeClock } from "@/lib/testing/read-coordinator";
import { readNodeSystemUsage, resetNodeSystemUsageForTests } from "./node-system-usage";

/** Machine tiles' host samples through the command node, batched (network-bytes 2016). */

const invokeMock = nativeInvoke as unknown as ReturnType<typeof mock>;
let calls: Array<{ command: string; args: Record<string, unknown> }>;
let unsupportedReply: "unknown-command" | "undefined" | "non-array" | null;
let clock: FakeClock;

const sample = (nodeId: string) => ({ cpuPercent: nodeId.length, sampledAt: "t" });

beforeEach(() => {
  resetNodeSystemUsageForTests();
  clock = new FakeClock();
  calls = [];
  unsupportedReply = null;
  portalStore.store.setState({ selfId: "bk_command" as BackendId });
  invokeMock.mockReset();
  invokeMock.mockImplementation(async (command: string, args: Record<string, unknown>) => {
    calls.push({ command, args });
    if (command === "get_nodes_system_usage") {
      if (unsupportedReply === "unknown-command") throw unknownCommand(command);
      if (unsupportedReply === "undefined") return undefined;
      if (unsupportedReply === "non-array") return { nodes: {} };
      return {
        nodes: (args.nodeIds as string[]).map((nodeId) =>
          nodeId === "bk_down"
            ? { nodeId, error: "The machine did not answer in time." }
            : { nodeId, usage: sample(nodeId) },
        ),
      };
    }
    if (command === "invoke_on_node") {
      return { outcome: "ok", result: sample(String(args.nodeId)) };
    }
    if (command === "get_system_usage") return sample("bk_command");
    return undefined;
  });
});

afterEach(() => {
  resetNodeSystemUsageForTests();
  portalStore.store.setState({ selfId: null });
  invokeMock.mockReset();
});

async function due(): Promise<void> {
  await clock.advance(0);
}

test("reads due together share one request, and each machine gets its own answer", async () => {
  const ids = ["bk_a", "bk_b", "bk_c", "bk_d", "bk_e", "bk_f"] as BackendId[];
  const reads = ids.map((nodeId) => readNodeSystemUsage(nodeId, clock));
  await due();
  expect(await Promise.all(reads)).toEqual(ids.map(sample));
  expect(calls).toEqual([{ command: "get_nodes_system_usage", args: { nodeIds: ids } }]);
});

test("the command node's own sample is its own command, never in the batch", async () => {
  const own = readNodeSystemUsage("bk_command" as BackendId, clock);
  const leaf = readNodeSystemUsage("bk_leaf" as BackendId, clock);
  await due();
  expect(await own).toEqual(sample("bk_command"));
  expect(await leaf).toEqual(sample("bk_leaf"));
  expect(calls).toEqual([
    { command: "get_system_usage", args: {} },
    { command: "get_nodes_system_usage", args: { nodeIds: ["bk_leaf"] } },
  ]);
});

test("a machine that did not answer fails only its own read", async () => {
  const up = readNodeSystemUsage("bk_up" as BackendId, clock);
  const down = readNodeSystemUsage("bk_down" as BackendId, clock);
  await due();
  expect(await up).toEqual(sample("bk_up"));
  await expect(down).rejects.toThrow("did not answer in time");
});

test.each(["unknown-command", "undefined", "non-array"] as const)(
  "a batch replying %s falls back to one invoke_on_node per machine",
  async (reply) => {
    unsupportedReply = reply;
    const reads = (["bk_a", "bk_b"] as BackendId[]).map((nodeId) =>
      readNodeSystemUsage(nodeId, clock),
    );
    await due();
    expect(await Promise.all(reads)).toEqual([sample("bk_a"), sample("bk_b")]);
    expect(calls.map((call) => call.command)).toEqual([
      "get_nodes_system_usage",
      "invoke_on_node",
      "invoke_on_node",
    ]);
    // It is not asked for the batch again for a while.
    calls = [];
    const again = readNodeSystemUsage("bk_a" as BackendId, clock);
    expect(await again).toEqual(sample("bk_a"));
    expect(calls.map((call) => call.command)).toEqual(["invoke_on_node"]);
  },
);

test("more machines than the command node takes in one read go out in bounded requests", async () => {
  const ids = Array.from({ length: 70 }, (_, index) => `bk_${index}` as BackendId);
  const reads = ids.map((nodeId) => readNodeSystemUsage(nodeId, clock));
  await due();
  await Promise.all(reads);
  expect(calls.map((call) => (call.args.nodeIds as string[]).length)).toEqual([64, 6]);
});
