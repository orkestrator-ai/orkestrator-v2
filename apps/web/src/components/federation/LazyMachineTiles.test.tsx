import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState, type ReactNode } from "react";
import type { MachineView } from "@/lib/federation/aggregate";
import { useMachineViewStore } from "@/stores/machineViewStore";
import { createLazyMachineTiles } from "./LazyMachineTiles";
import { machineTileRowClassName } from "./machine-tile-row";

type Tiles = (props: { machines: readonly MachineView[] }) => ReactNode;

const INITIAL_MACHINE_VIEW_STATE = useMachineViewStore.getState();

const machines = ["bk_self", "bk_mill", "bk_birch2"].map(
  (connectionId) => ({ connectionId }) as MachineView,
);

/** A loader the test settles by hand. */
function heldLoader() {
  let resolve!: (component: Tiles) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<Tiles>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { load: () => promise, resolve, reject };
}

/** The tiles, standing in for the real component, with the row's own layout. */
function LoadedTiles({ machines: shown }: { machines: readonly MachineView[] }) {
  const wrap = useMachineViewStore((state) => state.machineTileLayout === "wrap");
  return (
    <div data-testid="machine-tiles" className={machineTileRowClassName(wrap)}>
      {shown.map((machine) => (
        <button key={machine.connectionId} type="button">
          {machine.connectionId}
        </button>
      ))}
    </div>
  );
}

/** The sidebar around the tiles: the list below them stays usable. */
function Sidebar({ Lazy }: { Lazy: ReturnType<typeof createLazyMachineTiles> }) {
  const [clicks, setClicks] = useState(0);
  return (
    <aside>
      <Lazy machines={machines} />
      <button type="button" onClick={() => setClicks((count) => count + 1)}>
        Project row ({clicks})
      </button>
    </aside>
  );
}

beforeEach(() => {
  useMachineViewStore.setState(INITIAL_MACHINE_VIEW_STATE, true);
});

afterEach(() => {
  cleanup();
  useMachineViewStore.setState(INITIAL_MACHINE_VIEW_STATE, true);
  localStorage.removeItem("machine-view-storage");
});

test.each([
  ["Scroll", "scroll"],
  ["Wrap list", "wrap"],
] as const)(
  "%s: while the code loads, a placeholder holds the row's layout, then the tiles replace it",
  async (_, layout) => {
    useMachineViewStore.getState().setMachineTileLayout(layout);
    const held = heldLoader();
    render(<Sidebar Lazy={createLazyMachineTiles(held.load)} />);

    const placeholder = await screen.findByRole("status", { name: "Loading machine tiles" });
    // The same row layout as the live tiles, Scroll's overflow and scrollbar
    // included, so nothing below moves when they arrive.
    const placeholderClasses = new Set(placeholder.className.split(" "));
    for (const name of machineTileRowClassName(layout === "wrap").split(" "))
      expect(placeholderClasses.has(name)).toBe(true);
    expect(placeholder.children).toHaveLength(machines.length);
    for (const block of Array.from(placeholder.children))
      expect(block.classList.contains("size-10")).toBe(true);
    // Nothing in it takes input or keyboard focus.
    expect(placeholderClasses.has("pointer-events-none")).toBe(true);
    expect(placeholder.getAttribute("tabindex")).toBe("-1");
    expect(screen.queryByTestId("machine-tiles") === null).toBe(true);

    await act(async () => held.resolve(LoadedTiles));
    expect(await screen.findByTestId("machine-tiles")).toBeTruthy();
    expect(screen.queryByRole("status", { name: "Loading machine tiles" }) === null).toBe(true);
    expect(screen.getAllByRole("button", { name: /^bk_/ })).toHaveLength(machines.length);
  },
);

test("a failed load shows an inline error in the row and leaves the list usable", async () => {
  const held = heldLoader();
  render(<Sidebar Lazy={createLazyMachineTiles(held.load)} />);
  await screen.findByRole("status", { name: "Loading machine tiles" });

  const originalError = console.error;
  console.error = mock(() => undefined) as typeof console.error;
  try {
    const failure = new TypeError("Failed to fetch dynamically imported module: /assets/x.js");
    await act(async () => held.reject(failure));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Reload application");
  } finally {
    console.error = originalError;
  }
  expect(screen.queryByRole("status", { name: "Loading machine tiles" }) === null).toBe(true);
  // In the flow, not an overlay over the sidebar.
  expect(screen.getByRole("alert").parentElement?.classList.contains("absolute")).toBe(false);
  const row = screen.getByRole("button", { name: "Project row (0)" });
  fireEvent.click(row);
  expect(screen.getByRole("button", { name: "Project row (1)" })).toBeTruthy();
});

test("with no machine to show, nothing loads and nothing is reserved", () => {
  const load = mock(() => new Promise<Tiles>(() => {}));
  const Lazy = createLazyMachineTiles(load);
  render(<Lazy machines={[]} />);
  expect(screen.queryByRole("status") === null).toBe(true);
  expect(load).not.toHaveBeenCalled();
});
