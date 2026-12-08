import { describe, expect, test } from "bun:test";
import { snapshotLayoutReplica, snapshotPaneTree } from "./snapshot-layout";
import {
  NODE_SNAPSHOT_VERSION,
  type NodeSnapshot,
  type SnapshotEnvironment,
  type SnapshotPaneShapeNode,
} from "./snapshot-store";

const leaf = (id: string, types: string[] = ["plain"], active: number | null = 0) =>
  ({
    kind: "leaf",
    id,
    active,
    tabs: types.map((type) => ({ type })),
  }) as SnapshotPaneShapeNode;
const split = (direction: "horizontal" | "vertical" = "horizontal") =>
  ({ kind: "split", direction, sizes: [50, 50] }) as SnapshotPaneShapeNode;

function snapshot(overrides: {
  status?: SnapshotEnvironment["status"];
  shape?: SnapshotPaneShapeNode[];
  environmentId?: string | null;
}): NodeSnapshot {
  return {
    version: NODE_SNAPSHOT_VERSION,
    nodeId: "bk_a",
    savedAt: 1_000,
    projects: [],
    environments: [
      {
        id: "env-1",
        projectId: "project-1",
        name: "feature",
        branch: "main",
        containerId: null,
        status: overrides.status ?? "running",
        prUrl: null,
        prState: null,
        hasMergeConflicts: null,
        createdAt: "2026-11-07T10:00:00.000Z",
        networkAccessMode: "full",
        order: 0,
        environmentType: "local",
      },
    ],
    config: null,
    paneLayouts: [
      {
        environmentId: "env-1",
        activePaneId: "a",
        activeTabId: null,
        tabIds: ["t"],
        ...(overrides.shape ? { shape: overrides.shape } : {}),
      },
    ],
    selection: {
      projectId: "project-1",
      environmentId: overrides.environmentId === undefined ? "env-1" : overrides.environmentId,
    },
  };
}

describe("snapshotPaneTree", () => {
  test("rebuilds a pre-order split tree", () => {
    const tree = snapshotPaneTree([
      split("horizontal"),
      leaf("a"),
      split("vertical"),
      leaf("b"),
      leaf("c"),
    ]);
    expect(tree).toEqual({
      kind: "split",
      direction: "horizontal",
      sizes: [50, 50],
      children: [
        { kind: "leaf", id: "a", active: 0, tabs: [{ type: "plain" }] },
        {
          kind: "split",
          direction: "vertical",
          sizes: [50, 50],
          children: [
            { kind: "leaf", id: "b", active: 0, tabs: [{ type: "plain" }] },
            { kind: "leaf", id: "c", active: 0, tabs: [{ type: "plain" }] },
          ],
        },
      ],
    });
  });

  test("a missing, truncated or overlong shape gives no tree", () => {
    expect(snapshotPaneTree(undefined)).toBeNull();
    expect(snapshotPaneTree([])).toBeNull();
    expect(snapshotPaneTree([split(), leaf("a")])).toBeNull();
    expect(snapshotPaneTree([leaf("a"), leaf("b")])).toBeNull();
  });

  test("a selected index past the tabs selects none", () => {
    expect(snapshotPaneTree([leaf("a", ["plain"], 3)])).toEqual({
      kind: "leaf",
      id: "a",
      active: null,
      tabs: [{ type: "plain" }],
    });
  });

  test("a tree deeper than the app allows gives no tree", () => {
    const deep: SnapshotPaneShapeNode[] = [];
    for (let depth = 0; depth < 10; depth += 1) deep.push(split(), leaf(`l${depth}`));
    deep.push(leaf("last"));
    expect(snapshotPaneTree(deep)).toBeNull();
  });
});

describe("snapshotLayoutReplica", () => {
  test("draws the selected running environment's shaped layout", () => {
    const model = snapshotLayoutReplica(snapshot({ shape: [leaf("a")] }));
    expect(model?.environment.id).toBe("env-1");
    expect(model?.root).toEqual({ kind: "leaf", id: "a", active: 0, tabs: [{ type: "plain" }] });
  });

  test("falls back to the project list for an earlier build's snapshot (no shape)", () => {
    expect(snapshotLayoutReplica(snapshot({}))).toBeNull();
  });

  test("falls back without a selection, for a stopped environment and for a layout with no tab", () => {
    expect(snapshotLayoutReplica(snapshot({ shape: [leaf("a")], environmentId: null }))).toBeNull();
    expect(snapshotLayoutReplica(snapshot({ shape: [leaf("a")], status: "stopped" }))).toBeNull();
    expect(snapshotLayoutReplica(snapshot({ shape: [leaf("a", [], null)] }))).toBeNull();
  });
});
