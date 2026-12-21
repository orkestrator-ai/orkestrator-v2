import type { ComponentType } from "react";
import {
  LazyLoadBoundary,
  LazyLoadInlineErrorFallback,
  type LazyLoadErrorDetails,
} from "@/components/LazyLoadBoundary";
import { lazyWithPreload } from "@/components/lazy-with-preload";
import { Skeleton } from "@/components/ui/skeleton";
import type { MachineView } from "@/lib/federation/aggregate";
import { cn } from "@/lib/utils";
import { useMachineViewStore } from "@/stores/machineViewStore";
import { MACHINE_TILE_SIZE_CLASS, machineTileRowClassName } from "./machine-tile-row";

type MachineTilesComponent = ComponentType<{ machines: readonly MachineView[] }>;

/**
 * Holds the machine tiles' place while their code loads: the same row
 * layout (Scroll's overflow and scrollbar included) with one tile-sized
 * block per machine, so the list below does not move when they arrive. It
 * takes no input; the live tiles replace it.
 */
export function MachineTilesSkeleton({ machines }: { machines: readonly MachineView[] }) {
  const wrap = useMachineViewStore((state) => state.machineTileLayout === "wrap");
  return (
    <div
      role="status"
      aria-label="Loading machine tiles"
      aria-busy="true"
      data-testid="machine-tiles-skeleton"
      // A scroller is keyboard-focusable by default; this one has nothing to show.
      tabIndex={-1}
      className={cn(machineTileRowClassName(wrap), "pointer-events-none")}
    >
      {machines.map((machine) => (
        <Skeleton key={machine.connectionId} className={MACHINE_TILE_SIZE_CLASS} />
      ))}
    </div>
  );
}

function renderTilesError(details: LazyLoadErrorDetails) {
  return <LazyLoadInlineErrorFallback {...details} inFlow />;
}

/**
 * The machine tiles, loaded on demand. Tests and fixtures pass their own
 * `load` to hold or fail the import.
 */
export function createLazyMachineTiles(
  load: () => Promise<MachineTilesComponent> = async () =>
    (await import("./MachineTiles")).MachineTiles,
) {
  const Tiles = lazyWithPreload(load);
  function LazyMachineTiles({ machines }: { machines: readonly MachineView[] }) {
    if (machines.length === 0) return null;
    return (
      <LazyLoadBoundary
        loadingFallback={<MachineTilesSkeleton machines={machines} />}
        renderError={renderTilesError}
      >
        <Tiles machines={machines} />
      </LazyLoadBoundary>
    );
  }
  return Object.assign(LazyMachineTiles, { preload: Tiles.preload });
}

export const LazyMachineTiles = createLazyMachineTiles();
