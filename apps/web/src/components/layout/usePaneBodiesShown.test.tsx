import { afterEach, beforeEach, expect, test } from "bun:test";
import { act, cleanup } from "@testing-library/react";
import { paneLayoutStore } from "@/stores/paneLayoutStore";
import { appCommandStore } from "@/test/app-command-store";
import { renderHookInAppCommandScope } from "@/test/render-in-node-scope";
import { usePaneBodiesShown } from "./usePaneBodiesShown";

const originalRequest = globalThis.requestAnimationFrame;
const originalCancel = globalThis.cancelAnimationFrame;
const frames = new Map<number, FrameRequestCallback>();
let lastFrame = 0;

/** Runs the callbacks due in one frame; those they request wait for the next. */
function paintFrame() {
  const due = [...frames.values()];
  frames.clear();
  act(() => {
    for (const callback of due) callback(0);
  });
}

function resetLayouts() {
  appCommandStore(paneLayoutStore).setState({
    environments: new Map(),
    hydration: new Map(),
    activeEnvironmentId: null,
  });
}

/** The layout read for `environmentId` answers with one terminal tab. */
function layoutArrives(environmentId: string) {
  act(() =>
    appCommandStore(paneLayoutStore)
      .getState()
      .finishHydration(environmentId, {
        root: {
          kind: "leaf",
          id: "default",
          tabs: [{ id: "terminal", type: "plain" }],
          activeTabId: "terminal",
        },
        activePaneId: "default",
        containerId: null,
        backendRevision: 1,
      }),
  );
}

function renderSelection(environmentId: string | null) {
  return renderHookInAppCommandScope(
    ({ selected }: { selected: string | null }) => usePaneBodiesShown(selected),
    { initialProps: { selected: environmentId } },
  );
}

beforeEach(() => {
  resetLayouts();
  globalThis.requestAnimationFrame = (callback) => {
    lastFrame += 1;
    frames.set(lastFrame, callback);
    return lastFrame;
  };
  globalThis.cancelAnimationFrame = (id) => {
    frames.delete(id);
  };
});

afterEach(() => {
  cleanup();
  frames.clear();
  globalThis.requestAnimationFrame = originalRequest;
  globalThis.cancelAnimationFrame = originalCancel;
  resetLayouts();
});

test("the environment selected at mount shows its bodies without waiting", () => {
  const { result } = renderSelection("a");
  expect(result.current).toBe(true);
  expect(frames.size).toBe(0);
});

test("a switch to a held layout leaves the tab bars a frame of their own", () => {
  layoutArrives("a");
  layoutArrives("b");
  const { result, rerender } = renderSelection("a");
  rerender({ selected: "b" });
  expect(result.current).toBe(false);
  paintFrame();
  expect(result.current).toBe(false);
  paintFrame();
  expect(result.current).toBe(true);
});

test("a layout that arrives late still paints its tab bars before the bodies", () => {
  layoutArrives("a");
  const { result, rerender } = renderSelection("a");
  rerender({ selected: "b" });
  // The layout read outlasts the frames that follow the click.
  for (let frame = 0; frame < 4; frame += 1) paintFrame();
  expect(result.current).toBe(false);

  layoutArrives("b");
  expect(result.current).toBe(false);
  paintFrame();
  expect(result.current).toBe(false);
  paintFrame();
  expect(result.current).toBe(true);
});

test("a layout that arrives between the two frames restarts the wait", () => {
  layoutArrives("a");
  const { result, rerender } = renderSelection("a");
  rerender({ selected: "b" });
  paintFrame();
  layoutArrives("b");
  paintFrame();
  expect(result.current).toBe(false);
  paintFrame();
  expect(result.current).toBe(true);
});

test("returning from an environment that never had a layout waits as well", () => {
  layoutArrives("a");
  const { result, rerender } = renderSelection("a");
  rerender({ selected: "stopped" });
  paintFrame();
  paintFrame();
  rerender({ selected: "a" });
  expect(result.current).toBe(false);
  paintFrame();
  paintFrame();
  expect(result.current).toBe(true);
});
