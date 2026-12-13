import { expect, test } from "bun:test";
import { bulkSelectionProblem, summarizeBulkUpdate } from "./bulk-update";
import type { MachineEntry } from "./machine-list";

test("accepted and completed jobs remain separate in a partial batch", () => {
  expect(
    summarizeBulkUpdate([
      { nodeId: "a", state: "accepted" },
      { nodeId: "b", state: "succeeded" },
      { nodeId: "c", state: "failed" },
      { nodeId: "d", state: "failed" },
    ]),
  ).toBe("1 accepted · 1 completed · 2 failed");
});

const machine = (nodeId: string | null, maintenance = true) =>
  ({ name: "M " + nodeId, nodeId, maintenance }) as unknown as MachineEntry;

test("a selection the command node would refuse is explained before it is sent", () => {
  expect(bulkSelectionProblem([machine("bk_a"), machine("bk_b")])).toBeNull();
  expect(bulkSelectionProblem([machine("bk_a", false)])).toBe("Connect to M bk_a to update it.");
  const many = Array.from({ length: 33 }, (_, i) => machine("bk_" + i));
  expect(bulkSelectionProblem(many)).toBe("Select at most 32 machines in one update.");
  const long = Array.from({ length: 30 }, (_, i) => machine("bk_" + String(i).padStart(70, "0")));
  expect(bulkSelectionProblem(long)).toBe(
    "Too many machines for one update. Select fewer machines.",
  );
});
