import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import {
  TOOLTIP_DELAY_MS,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import {
  installControlledTimeout,
  type ControlledTimeout,
} from "../../../../../tests/helpers/controlled-timeout";
import { FlowGraph, type FlowNodeModel } from "./FlowGraph";

const ERROR = "The planner exited";
const MOUSE = { pointerType: "mouse" };

function step(state: "running" | "failed"): FlowNodeModel {
  return {
    id: "plan",
    kind: "plan",
    title: "Plan",
    state,
    stalled: false,
    statusLabel: state,
    detail: "",
    runtime: null,
    runtimeLabel: "Runtime",
    ...(state === "failed" ? { error: ERROR } : {}),
    canOpen: false,
    onOpen: () => undefined,
    contextMenu: null,
  };
}

/** One step beside an ordinary tooltip, both under the application's one provider. */
function ui(state: "running" | "failed") {
  const node = step(state);
  return (
    <TooltipProvider>
      <FlowGraph
        nodes={[node]}
        layout={() => ({ width: 0, height: 0, rects: new Map(), labels: [] })}
        edges={[]}
        ports={[]}
        stages={[{ key: "plan", label: "Plan", nodes: [node] }]}
        selectedId="plan"
        onSelect={() => undefined}
        panelId="panel"
        viewKey="flow-graph-test"
        ariaLabel="Test graph"
        testIdPrefix="test"
        storedHeight={null}
        onStoredHeightChange={() => undefined}
        layoutMode="stacked"
      />
      <Tooltip>
        <TooltipTrigger>Other</TooltipTrigger>
        <TooltipContent>Other tip</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

describe("a step's error tooltip", () => {
  let clock: ControlledTimeout;
  beforeEach(() => {
    // The hover delay, and Radix's equal wait before that delay applies again.
    clock = installControlledTimeout(TOOLTIP_DELAY_MS, { maxPending: 2, label: "tooltip delay" });
  });
  afterEach(() => {
    cleanup();
    clock.restore();
  });

  const elapse = () =>
    act(() => {
      clock.advance();
    });
  const face = () => screen.getByRole("tab", { name: /^Plan/ });
  const other = () => screen.getByRole("button", { name: "Other" });
  const errorShown = () => screen.queryByTestId("test-node-error-tooltip") !== null;

  function renderStep(state: "running" | "failed") {
    const view = renderInAppCommandScope(ui(state));
    return (next: "running" | "failed") => view.rerender(ui(next));
  }

  function expectOtherWaitsItsDelay() {
    fireEvent.pointerMove(other(), MOUSE);
    expect(other().getAttribute("data-state")).toBe("closed");
    elapse();
    expect(other().getAttribute("data-state")).toBe("delayed-open");
  }

  test("a step without an error leaves the shared hover delay on", () => {
    renderStep("running");
    fireEvent.pointerMove(face(), MOUSE);
    elapse();
    act(() => face().focus());
    act(() => face().blur());
    fireEvent.pointerLeave(face(), MOUSE);
    expectOtherWaitsItsDelay();
  });

  test("a step that fails under the pointer shows its error on the next movement", () => {
    const update = renderStep("running");
    fireEvent.pointerMove(face(), MOUSE);
    elapse();
    update("failed");
    expect(errorShown()).toBe(false);
    fireEvent.pointerMove(face(), MOUSE);
    elapse();
    expect(errorShown()).toBe(true);
  });

  test("a step that fails while focused shows its error when focus returns to it", () => {
    const update = renderStep("running");
    act(() => face().focus());
    update("failed");
    expect(errorShown()).toBe(false);
    act(() => face().blur());
    act(() => face().focus());
    expect(errorShown()).toBe(true);
  });

  test.each(["hover", "focus"])(
    "a restart removes an error opened by %s, and leaving gives the shared delay back",
    (reason) => {
      const update = renderStep("failed");
      if (reason === "hover") {
        fireEvent.pointerMove(face(), MOUSE);
        elapse();
      } else {
        act(() => face().focus());
      }
      expect(errorShown()).toBe(true);
      update("running");
      expect(errorShown()).toBe(false);
      if (reason === "hover") fireEvent.pointerLeave(face(), MOUSE);
      else act(() => face().blur());
      elapse(); // The wait after a close, before the hover delay applies again.
      expectOtherWaitsItsDelay();
      fireEvent.pointerLeave(other(), MOUSE);
      update("failed");
      expect(errorShown()).toBe(false);
    },
  );

  test("a restart while the pointer is on the tooltip keeps it closed at the next failure", () => {
    const update = renderStep("failed");
    fireEvent.pointerMove(face(), MOUSE);
    elapse();
    fireEvent.pointerLeave(face(), MOUSE);
    fireEvent.pointerMove(screen.getByTestId("test-node-error-tooltip"), MOUSE);
    expect(errorShown()).toBe(true);
    update("running");
    expect(errorShown()).toBe(false);
    update("failed");
    expect(errorShown()).toBe(false);
  });
});
