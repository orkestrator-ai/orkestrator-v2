/**
 * Sidebar rows open as the mouse button goes down and read the environment's
 * pane layout ahead of the open (ui-performance plan item 2004, NV-3/NV-6).
 */
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { appCommandStore } from "@/test/app-command-store";
import { appCommandScope } from "@/lib/node-scope-slots";
import { clearPrefetchedPaneLayouts, takePrefetchedPaneLayout } from "@/lib/pane-layout-prefetch";
import { agentActivityStore } from "@/stores/agentActivityStore";
import { buildPipelineStore } from "@/stores/buildPipelineStore";
import { prMonitorStore } from "@/stores/prMonitorStore";
import type { Environment } from "@/types";
import { EnvironmentItem } from "./EnvironmentItem";
import { EnvironmentRowActivationContext } from "./EnvironmentRow";
import { installControlledTimeout } from "../../../../../tests/helpers/controlled-timeout";

function environment(): Environment {
  return {
    id: "env-1",
    projectId: "project-1",
    name: "press-me",
    branch: "feature/press",
    containerId: null,
    status: "running",
    prUrl: null,
    prState: null,
    hasMergeConflicts: false,
    createdAt: "2026-12-08T00:00:00.000Z",
    networkAccessMode: "restricted",
    order: 0,
    environmentType: "local",
    agentActivityState: "idle",
  };
}

const callbacks = {
  onSelect: mock(
    (_id: string, _modifiers?: { shiftKey?: boolean; metaKey?: boolean }) => undefined,
  ),
  onDelete: mock(() => undefined),
  onStart: mock(() => undefined),
  onStop: mock(() => undefined),
  onRestart: mock(() => undefined),
};

function renderRow(isSelected = false, multiSelect = false, onOpened?: () => void) {
  renderInAppCommandScope(
    <EnvironmentRowActivationContext.Provider value={onOpened ?? null}>
      <EnvironmentItem
        environment={environment()}
        isSelected={isSelected}
        isMultiSelectMode={multiSelect}
        {...callbacks}
      />
    </EnvironmentRowActivationContext.Provider>,
  );
  return screen.getByRole("button", { name: /^press-me$/ });
}

/** Whether a layout read for env-1 is waiting for hydration, consuming it. */
function prefetched(): boolean {
  const read = takePrefetchedPaneLayout("env-1", appCommandScope());
  // The suite has no backend; the read's outcome is not what is under test.
  void read?.catch(() => undefined);
  return read !== undefined;
}

const press = { button: 0, pointerType: "mouse", isPrimary: true };

beforeEach(() => {
  for (const callback of Object.values(callbacks)) callback.mockClear();
  clearPrefetchedPaneLayouts(appCommandScope());
  appCommandStore(buildPipelineStore).setState({ activeBuildEnvironmentIds: new Set() });
  appCommandStore(prMonitorStore).setState({ states: new Map(), syncStatus: "idle" });
  appCommandStore(agentActivityStore).setState({
    containerStates: {},
    containerStateUpdatedAt: {},
  });
});

afterEach(() => {
  cleanup();
  clearPrefetchedPaneLayouts(appCommandScope());
});

describe("sidebar row selection on press", () => {
  test("a plain primary press opens the row before release, once", () => {
    const row = renderRow();
    fireEvent.pointerDown(row, press);
    expect(callbacks.onSelect).toHaveBeenCalledTimes(1);
    expect(callbacks.onSelect.mock.calls[0]?.[0]).toBe("env-1");

    fireEvent.pointerUp(row, press);
    fireEvent.click(row, { detail: 1 });
    expect(callbacks.onSelect).toHaveBeenCalledTimes(1);
  });

  test("Shift and Cmd presses wait for the click and keep their modifiers", () => {
    const row = renderRow();
    fireEvent.pointerDown(row, { ...press, shiftKey: true });
    expect(callbacks.onSelect).not.toHaveBeenCalled();
    fireEvent.click(row, { detail: 1, shiftKey: true });
    expect(callbacks.onSelect).toHaveBeenLastCalledWith("env-1", {
      shiftKey: true,
      metaKey: false,
    });

    callbacks.onSelect.mockClear();
    fireEvent.pointerDown(row, { ...press, metaKey: true });
    expect(callbacks.onSelect).not.toHaveBeenCalled();
    fireEvent.click(row, { detail: 1, metaKey: true });
    expect(callbacks.onSelect).toHaveBeenLastCalledWith("env-1", {
      shiftKey: false,
      metaKey: true,
    });
  });

  test("a touch press waits for the tap, so scrolling the sidebar opens nothing", () => {
    const row = renderRow();
    fireEvent.pointerDown(row, { ...press, pointerType: "touch" });
    expect(callbacks.onSelect).not.toHaveBeenCalled();
    fireEvent.click(row, { detail: 1 });
    expect(callbacks.onSelect).toHaveBeenCalledTimes(1);
  });

  test("leaving during a press does not consume a later click", () => {
    const row = renderRow();
    fireEvent.pointerDown(row, press);
    fireEvent.pointerLeave(row, press);
    fireEvent.pointerUp(document.body, press);
    fireEvent.click(row, { detail: 1 });
    expect(callbacks.onSelect).toHaveBeenCalledTimes(2);
  });

  test("opening a surface happens on click so the pressed row survives until release", () => {
    const onOpened = mock(() => undefined);
    const row = renderRow(false, false, onOpened);
    fireEvent.pointerDown(row, press);
    expect(onOpened).not.toHaveBeenCalled();
    expect(callbacks.onSelect).not.toHaveBeenCalled();
    fireEvent.click(row, { detail: 1 });
    expect(onOpened).toHaveBeenCalledTimes(1);
    expect(callbacks.onSelect).toHaveBeenCalledTimes(1);
  });

  test("multi-select mode leaves activation on click", () => {
    const row = renderRow(false, true);
    fireEvent.pointerDown(row, press);
    expect(callbacks.onSelect).not.toHaveBeenCalled();
    fireEvent.click(row, { detail: 1 });
    expect(callbacks.onSelect).toHaveBeenCalledTimes(1);
  });

  test("Enter and Space still open the row", () => {
    const row = renderRow();
    fireEvent.keyDown(row, { key: "Enter" });
    fireEvent.keyDown(row, { key: " " });
    expect(callbacks.onSelect).toHaveBeenCalledTimes(2);
  });
});

describe("sidebar row layout prefetch", () => {
  test("resting the pointer on a row reads its layout ahead of the open", () => {
    const dwell = installControlledTimeout(120);
    try {
      const row = renderRow();
      fireEvent.pointerEnter(row, press);
      expect(prefetched()).toBe(false);
      expect(dwell.pendingCount()).toBe(1);
      fireEvent.pointerLeave(row, press);
      act(() => dwell.advance());
      expect(prefetched()).toBe(false);

      fireEvent.pointerEnter(row, press);
      act(() => dwell.advance());
      expect(prefetched()).toBe(true);
      expect(dwell.pendingCount()).toBe(0);
    } finally {
      dwell.restore();
    }
  });

  test("a press reads the layout too, before the row opens", () => {
    const row = renderRow();
    fireEvent.pointerDown(row, press);
    expect(prefetched()).toBe(true);
  });

  test("the selected row reads nothing: it is already open", () => {
    const row = renderRow(true);
    fireEvent.pointerEnter(row, press);
    fireEvent.pointerDown(row, press);
    expect(prefetched()).toBe(false);
  });
});
