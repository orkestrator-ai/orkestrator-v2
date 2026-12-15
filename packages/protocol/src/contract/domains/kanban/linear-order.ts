type Card = { id: string; sortOrder?: number };
/**
 * Issues one `start_linear_move` carries, and the most one batch writes
 * including the neighbours a drop renumbers. A whole drop is always one batch,
 * so the backend owns all of it; the board refuses a larger drop before
 * sending anything. Each write costs a few Linear requests, so a batch this
 * size already approaches Linear's hourly request budget.
 */
export const LINEAR_MOVE_LIMIT = 500;
/**
 * Where a drop lands in a lane: before or after one of its cards, or (`null`)
 * after its last card.
 */
export type LinearDropAnchor = { issueId: string; before: boolean } | null;

/**
 * The Linear `sortOrder` each dropped issue takes so the issues sit together,
 * in the order given, at `anchor` in `lane` under the "Linear board" order:
 * spread evenly between the neighbouring cards' orders, or stepped one unit
 * past the only neighbour that has one (cards without an order sort last).
 *
 * Returns `null` when the drop changes nothing (the issues are already there,
 * or the anchor is one of the dropped cards). Empty lanes get fresh positions.
 * If interpolation cannot produce strict finite positions, the result includes
 * fresh positions for the destination lane too, preserving its intended order.
 */
export function planLinearDrop(
  lane: { issues: readonly Card[] },
  dropped: readonly Card[],
  anchor: LinearDropAnchor,
): Map<string, number> | null {
  const droppedIds = new Set(dropped.map((issue) => issue.id));
  if (anchor && droppedIds.has(anchor.issueId)) return null;
  const rest = lane.issues.filter((issue) => !droppedIds.has(issue.id));
  let index = rest.length;
  if (anchor) {
    const at = rest.findIndex((issue) => issue.id === anchor.issueId);
    if (at === -1) return null;
    index = anchor.before ? at : at + 1;
  }
  const result = [...rest.slice(0, index), ...dropped, ...rest.slice(index)];
  const unchanged =
    result.length === lane.issues.length &&
    result.every((issue, position) => issue.id === lane.issues[position]?.id);
  if (unchanged) return null;

  const sortOrders = new Map<string, number>();
  const low = rest[index - 1]?.sortOrder;
  const high = rest[index]?.sortOrder;
  const count = dropped.length;
  dropped.forEach((issue, position) => {
    if (low !== undefined && high !== undefined) {
      sortOrders.set(issue.id, low + ((high - low) * (position + 1)) / (count + 1));
    } else if (low !== undefined) {
      // Cards without an order sort last, so nothing ordered follows `low`.
      sortOrders.set(issue.id, low + position + 1);
    } else if (high !== undefined) {
      sortOrders.set(issue.id, high - (count - position));
    } else {
      sortOrders.set(issue.id, position + 1);
    }
  });
  // Verify the complete sequence: ties, exhausted float gaps and unordered
  // neighbours can all make an apparently valid interpolation sort incorrectly.
  let previous = -Infinity;
  const valid = result.every((issue) => {
    const value = sortOrders.get(issue.id) ?? issue.sortOrder;
    if (value === undefined || !Number.isFinite(value) || value <= previous) return false;
    previous = value;
    return true;
  });
  if (!valid) {
    sortOrders.clear();
    result.forEach((issue, position) => sortOrders.set(issue.id, position + 1));
  }
  return sortOrders;
}
