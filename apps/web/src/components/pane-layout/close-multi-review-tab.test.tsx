/** Multi Review closes whose node goes away while a delete is still running. */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { DndContext } from "@dnd-kit/core";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { WindowScope } from "@/lib/node-scope/window-scope";
import { multiReviewStore } from "@/stores/multiReviewStore";
import { paneLayoutStore, usePaneLayoutStore } from "@/stores/paneLayoutStore";
import { cleanupNodeScopes, FakeNodeClient, renderInNodeScope } from "@/test/render-in-node-scope";
import { mockToastError, resetSonnerMocks } from "../../../../../tests/mocks/sonner";
import { DraggableTabBar } from "./DraggableTabBar";

const environmentId = "environment";
const DELETE = "delete_multi_review_workflow";

function Strip() {
  const pane = usePaneLayoutStore((state) => state.getPane("default", environmentId));
  return pane ? (
    <DraggableTabBar pane={pane} environmentId={environmentId} onTabSelect={() => undefined} />
  ) : null;
}

describe("closing finished Multi Review tabs on a node that is disposed", () => {
  let windowScope: WindowScope;
  let scope: NodeScope;
  let client: FakeNodeClient;
  let held: ReturnType<typeof Promise.withResolvers<void>>;
  let warn: ReturnType<typeof spyOn<Console, "warn">>;

  beforeEach(() => {
    resetSonnerMocks();
    warn = spyOn(console, "warn").mockImplementation(() => undefined);
    held = Promise.withResolvers<void>();
    windowScope = new WindowScope();
    client = new FakeNodeClient({ invoke: { [DELETE]: () => held.promise } });
    scope = windowScope.open({ role: "leaf", client });
    const layout = scope.store(paneLayoutStore).getState();
    layout.initialize("container", environmentId);
    for (const id of ["first", "second"]) {
      layout.addTab(
        "default",
        { id, type: "multi-review", multiReviewTabData: { environmentId, workflowId: id } },
        environmentId,
      );
    }
    scope.store(multiReviewStore).setState({
      workflows: new Map([
        ["first", { phase: "completed" } as never],
        ["second", { phase: "completed" } as never],
      ]),
    });
  });

  afterEach(() => {
    cleanupNodeScopes();
    windowScope.dispose();
    warn.mockRestore();
  });

  const closeFailures = () =>
    warn.mock.calls.filter((call) => String(call[0]).includes("multi-review.close-failed"));

  /** Starts Close all, then disposes the node while the first delete is held. */
  async function closeAllThenDispose() {
    const view = renderInNodeScope(
      <DndContext>
        <Strip />
      </DndContext>,
      { client, role: "leaf", windowScope },
    );
    fireEvent.contextMenu(screen.getAllByRole("tab")[0]!);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Close all" }));
    await waitFor(() => expect(client.calls(DELETE)).toHaveLength(1));
    view.unmount();
    windowScope.dispose();
    expect(scope.disposed).toBe(true);
  }

  // The strip does not await a close, so a throw here is an unhandled rejection,
  // which fails the test.
  test("Close all stops quietly after a delete that succeeds", async () => {
    await closeAllThenDispose();
    await act(async () => held.resolve());

    expect(client.calls(DELETE).map(({ args }) => args)).toEqual([{ workflowId: "first" }]);
    expect(closeFailures()).toEqual([]);
    expect(mockToastError).not.toHaveBeenCalled();
  });

  test("a delete that fails is logged but shows no message", async () => {
    await closeAllThenDispose();
    await act(async () => held.reject(new Error("node went away")));
    await waitFor(() => expect(closeFailures()).toHaveLength(1));

    expect(client.calls(DELETE)).toHaveLength(1);
    expect(mockToastError).not.toHaveBeenCalled();
  });
});
