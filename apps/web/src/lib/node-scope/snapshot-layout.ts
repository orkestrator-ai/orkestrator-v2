/**
 * The selected environment's pane layout as a snapshot holds it (plan item
 * 3003, LA-6), rebuilt into a tree the layout replica can draw. The snapshot
 * stores the tree in pre-order (`SnapshotPaneLayout.shape`); a record written
 * before the shape existed, or one whose shape does not parse, gives `null`
 * and the preview falls back to the project list.
 */

import type {
  NodeSnapshot,
  SnapshotEnvironment,
  SnapshotPaneLayout,
  SnapshotPaneShapeNode,
  SnapshotPaneTab,
} from "./snapshot-store";

export type ReplicaPaneNode =
  | {
      readonly kind: "leaf";
      readonly id: string;
      readonly tabs: readonly SnapshotPaneTab[];
      readonly active: number | null;
    }
  | {
      readonly kind: "split";
      readonly direction: "horizontal" | "vertical";
      readonly sizes: readonly [number, number];
      readonly children: readonly [ReplicaPaneNode, ReplicaPaneNode];
    };

/** Mirrors `PaneSplit.depth`'s maximum: a deeper tree is not one the app wrote. */
const MAX_SPLIT_DEPTH = 9;

/** The tree `shape` encodes, or `null` when it is empty, truncated or has nodes left over. */
export function snapshotPaneTree(
  shape: readonly SnapshotPaneShapeNode[] | undefined,
): ReplicaPaneNode | null {
  if (!shape || shape.length === 0) return null;
  let next = 0;
  const read = (depth: number): ReplicaPaneNode | null => {
    const node = shape[next++];
    if (!node) return null;
    if (node.kind === "leaf") {
      const active = node.active !== null && node.active < node.tabs.length ? node.active : null;
      return { kind: "leaf", id: node.id, tabs: node.tabs, active };
    }
    if (depth >= MAX_SPLIT_DEPTH) return null;
    const first = read(depth + 1);
    const second = first ? read(depth + 1) : null;
    if (!first || !second) return null;
    return {
      kind: "split",
      direction: node.direction,
      sizes: node.sizes,
      children: [first, second],
    };
  };
  const root = read(0);
  return root && next === shape.length ? root : null;
}

/** Every leaf of `node`, left to right (top to bottom). */
export function replicaLeaves(
  node: ReplicaPaneNode,
): Array<Extract<ReplicaPaneNode, { kind: "leaf" }>> {
  return node.kind === "leaf"
    ? [node]
    : [...replicaLeaves(node.children[0]), ...replicaLeaves(node.children[1])];
}

export interface SnapshotLayoutReplicaModel {
  readonly environment: SnapshotEnvironment;
  readonly layout: SnapshotPaneLayout;
  readonly root: ReplicaPaneNode;
}

/**
 * What the replica draws for `snapshot`: the selected environment's layout,
 * when the environment was running (a stopped one opens on its start
 * overlay, not its tabs) and its layout has a shape with at least one tab.
 * `null` otherwise, and the preview shows the project list.
 */
export function snapshotLayoutReplica(snapshot: NodeSnapshot): SnapshotLayoutReplicaModel | null {
  const environmentId = snapshot.selection.environmentId;
  if (!environmentId) return null;
  const environment = snapshot.environments.find((candidate) => candidate.id === environmentId);
  if (!environment || environment.status !== "running") return null;
  if (environment.projectHome && !snapshot.selection.projectHomeVisible) return null;
  const layout = snapshot.paneLayouts.find(
    (candidate) => candidate.environmentId === environmentId,
  );
  const root = snapshotPaneTree(layout?.shape);
  if (!layout || !root) return null;
  if (!replicaLeaves(root).some((leaf) => leaf.tabs.length > 0)) return null;
  return { environment, layout, root };
}
