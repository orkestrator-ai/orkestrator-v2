import { expect, test } from "bun:test";
import { summarizeBulkUpdate } from "./bulk-update";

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
