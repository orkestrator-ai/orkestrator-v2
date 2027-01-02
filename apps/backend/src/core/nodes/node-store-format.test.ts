import { expect, test } from "bun:test";
import { readStoredNodeRegistry } from "./node-store-format.js";

test("destructive absence checks refuse partial or unsupported registry views", () => {
  for (const value of [
    { version: 2, nodes: [] },
    { version: 1, nodes: [{}] },
    { version: 1 },
    { version: 1, nodes: [], pendingHandover: {} },
  ]) {
    expect(() => readStoredNodeRegistry(value, true)).toThrow();
    expect(() => readStoredNodeRegistry(value)).not.toThrow();
  }
  expect(readStoredNodeRegistry({ version: 1, nodes: [] }, true).registry.nodes).toEqual([]);
});

test("the notice of a link repaired without the user survives a restart, and only as a time", () => {
  const node = {
    nodeId: "bk_leaf",
    routes: [{ id: "r", kind: "https", enabled: true, origin: "https://leaf.test" }],
    addedAt: "2027-01-01T00:00:00.000Z",
  };
  const stored = (linkRepairedAt: unknown) =>
    readStoredNodeRegistry({ version: 1, nodes: [{ ...node, linkRepairedAt }] }, true).registry
      .nodes[0]!;
  expect(stored("2027-01-02T00:00:00.000Z").linkRepairedAt).toBe("2027-01-02T00:00:00.000Z");
  for (const value of [undefined, "", 5])
    expect(stored(value)).not.toHaveProperty("linkRepairedAt");
});
