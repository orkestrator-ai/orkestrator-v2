/**
 * The machine tiles' order, for every other list of machines the window shows
 * (a menu, a picker, a checklist): the machines are listed where their tiles
 * are (`inTileOrder`), whatever order the list's own source gave them, such
 * as a backend answer in registry order.
 */
import { useCallback } from "react";
import { useStore } from "zustand";
import { useShallow } from "zustand/react/shallow";
import { inTileOrder } from "@/lib/federation/sidebar-layout";
import { getPortalLayout, usePortalMachineOrder } from "./portal-layout";
import { portalStore } from "./portal-store";

/**
 * Sorts `items` by the machine each belongs to (`machineOf`, a node id). Items
 * of one machine keep their order, and items of a machine the command node
 * does not know go last.
 */
export type TileOrder = <T>(
  items: readonly T[],
  machineOf: (item: T) => string | null | undefined,
) => T[];

/** The sort for a list on screen: it follows the tiles as the user moves them. */
export function useTileOrder(): TileOrder {
  const stored = usePortalMachineOrder();
  const selfId = useStore(portalStore.store, (state) => state.selfId);
  const registry = useStore(
    portalStore.store,
    useShallow((state) => state.nodes.map((node) => node.nodeId)),
  );
  return useCallback(
    (items, machineOf) => inTileOrder(items, machineOf, stored, selfId, registry),
    [registry, selfId, stored],
  );
}

/**
 * The same sort from what the window knows now, for an answer ordered once as
 * it arrives (a dialog's machines). The sidebar keeps the stored order current;
 * before it has loaded, the command node leads and the registry order follows.
 */
export const inKnownTileOrder: TileOrder = (items, machineOf) => {
  const { selfId, nodes } = portalStore.getState();
  return inTileOrder(
    items,
    machineOf,
    getPortalLayout().machineOrder,
    selfId,
    nodes.map((node) => node.nodeId),
  );
};
