/**
 * Pane tabs select as the mouse button goes down (ui-performance plan item
 * 2004, NV-6), through the real sortable and pointer sensor.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import type { ReactNode } from "react";
import { cleanup, fireEvent, screen } from "@testing-library/react";
import { DndContext, KeyboardSensor, PointerSensor, useSensor, useSensors } from "@dnd-kit/core";
import { sortableKeyboardCoordinates } from "@dnd-kit/sortable";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { appCommandStore } from "@/test/app-command-store";
import { paneLayoutStore } from "@/stores/paneLayoutStore";
import type { PaneLeaf } from "@/types/paneLayout";
import { DraggableTabBar } from "./DraggableTabBar";

const onDragStart = mock(() => undefined);

function Sensors({ children }: { children: ReactNode }) {
  // The workspace's own sensors (TerminalContainer.view.tsx).
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 8 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  return (
    <DndContext sensors={sensors} onDragStart={onDragStart}>
      {children}
    </DndContext>
  );
}

const pane: PaneLeaf = {
  kind: "leaf",
  id: "pane",
  activeTabId: "first",
  tabs: [
    { id: "first", type: "plain" },
    { id: "second", type: "plain" },
  ],
};

function renderStrip() {
  const onTabSelect = mock((_tabId: string) => undefined);
  renderInAppCommandScope(
    <Sensors>
      <DraggableTabBar pane={pane} environmentId="environment" onTabSelect={onTabSelect} />
    </Sensors>,
  );
  return { onTabSelect, second: screen.getByRole("tab", { name: "Terminal 2" }) };
}

const press = { button: 0, pointerType: "mouse", isPrimary: true, clientX: 10, clientY: 10 };

beforeEach(() => {
  onDragStart.mockClear();
  appCommandStore(paneLayoutStore).setState({
    environments: new Map(),
    hydration: new Map(),
    activeEnvironmentId: null,
    tabReselection: null,
  });
});

afterEach(cleanup);

describe("pane tab selection on press", () => {
  test("a plain primary press selects before the button is released, once", () => {
    const { onTabSelect, second } = renderStrip();
    fireEvent.pointerDown(second, press);
    expect(onTabSelect).toHaveBeenCalledWith("second");
    expect(document.activeElement).toBe(second);

    fireEvent.pointerUp(second, press);
    fireEvent.click(second, { detail: 1 });
    expect(onTabSelect).toHaveBeenCalledTimes(1);
  });

  test("a press with a modifier waits for the click, as before", () => {
    const { onTabSelect, second } = renderStrip();
    for (const modifier of ["shiftKey", "metaKey", "ctrlKey", "altKey"] as const) {
      onTabSelect.mockClear();
      fireEvent.pointerDown(second, { ...press, [modifier]: true });
      expect(onTabSelect).not.toHaveBeenCalled();
      fireEvent.click(second, { detail: 1, [modifier]: true });
      expect(onTabSelect).toHaveBeenCalledWith("second");
    }
  });

  test("a touch, a pen or another button does not select on press", () => {
    const { onTabSelect, second } = renderStrip();
    fireEvent.pointerDown(second, { ...press, pointerType: "touch" });
    fireEvent.pointerDown(second, { ...press, pointerType: "pen" });
    fireEvent.pointerDown(second, { ...press, button: 2 });
    expect(onTabSelect).not.toHaveBeenCalled();
    fireEvent.click(second, { detail: 1 });
    expect(onTabSelect).toHaveBeenCalledWith("second");
  });

  test("a press on the close button closes without selecting", () => {
    const { onTabSelect } = renderStrip();
    const close = screen.getByRole("button", { name: "Close Terminal 2" });
    fireEvent.pointerDown(close, press);
    expect(onTabSelect).not.toHaveBeenCalled();
  });

  test("a drag past the threshold still drags the tab it selected", async () => {
    const { onTabSelect, second } = renderStrip();
    fireEvent.pointerDown(second, press);
    expect(onTabSelect).toHaveBeenCalledWith("second");
    expect(onDragStart).not.toHaveBeenCalled();
    fireEvent.pointerMove(document, { ...press, clientX: 30 });
    expect(onDragStart).toHaveBeenCalledTimes(1);
    fireEvent.pointerUp(document, { ...press, clientX: 30 });
    // dnd-kit swallows clicks on the document for 50 ms after a drag ends;
    // let that listener go so it cannot eat a later test's click.
    await new Promise((resolve) => setTimeout(resolve, 80));
  });

  test("Enter selects without any press", () => {
    const { onTabSelect, second } = renderStrip();
    second.focus();
    fireEvent.keyDown(second, { key: "Enter", code: "Enter" });
    expect(onTabSelect).toHaveBeenCalledWith("second");
  });

  test("Space selects an inactive tab, and picks up the selected tab for keyboard drag", () => {
    const { onTabSelect, second } = renderStrip();
    second.focus();
    fireEvent.keyDown(second, { key: " ", code: "Space" });
    expect(onTabSelect).toHaveBeenCalledWith("second");
    expect(onDragStart).not.toHaveBeenCalled();
    const first = screen.getByRole("tab", { name: "Terminal 1" });
    first.focus();
    fireEvent.keyDown(first, { key: " ", code: "Space" });
    expect(onDragStart).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(first, { key: "Escape", code: "Escape" });
  });

  test("Enter still selects, and a later keyboard click is never swallowed", () => {
    const { onTabSelect, second } = renderStrip();
    // A press released off the tab never clicked.
    fireEvent.pointerDown(second, press);
    fireEvent.pointerUp(document, press);
    onTabSelect.mockClear();
    fireEvent.keyDown(second, { key: "Enter" });
    expect(onTabSelect).toHaveBeenCalledWith("second");
  });
});
