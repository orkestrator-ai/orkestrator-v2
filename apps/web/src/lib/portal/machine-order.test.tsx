import { afterEach, describe, expect, test } from "bun:test";
import { act, cleanup, render, screen } from "@testing-library/react";
import type { BackendId } from "@orkestrator/protocol/federation";
import type { NodeSummary } from "@orkestrator/protocol/node-summaries";
import { emptyPortalLayout } from "@orkestrator/protocol/portal-layout";
import { inKnownTileOrder, useTileOrder } from "./machine-order";
import { portalLayoutStore } from "./portal-layout";
import { portalStore } from "./portal-store";

const initialPortal = portalStore.getState();

/** What a backend answer lists: the command node, then its registry order. */
const ANSWER = ["bk_self", "bk_a", "bk_b", "bk_c", "bk_elsewhere"].map((nodeId, index) => ({
  nodeId,
  index,
}));

function seed(machineOrder: string[]) {
  portalStore.store.setState({
    selfId: "bk_self" as BackendId,
    nodes: ["bk_a", "bk_b", "bk_c"].map((nodeId) => ({ nodeId }) as unknown as NodeSummary),
  });
  // The revision keeps this order should the test window's layout read answer.
  portalLayoutStore.setState({
    layout: { ...emptyPortalLayout(), revision: 99, machineOrder },
    loaded: true,
    error: null,
  });
}

function Listed() {
  const tileOrder = useTileOrder();
  return (
    <ol>
      {tileOrder(ANSWER, (item) => item.nodeId).map((item) => (
        <li key={item.nodeId}>{item.nodeId}</li>
      ))}
    </ol>
  );
}

const listed = () => screen.getAllByRole("listitem").map((item) => item.textContent);

afterEach(() => {
  cleanup();
  portalStore.store.setState(initialPortal, true);
  portalLayoutStore.setState({ layout: emptyPortalLayout(), loaded: false, error: null });
});

describe("the machine tiles' order for other lists", () => {
  test("an answer is listed where the tiles are; a machine the command node does not know goes last", () => {
    seed(["bk_c", "bk_self", "bk_a"]);
    // `bk_b` is not stored yet: it follows `bk_a`, its predecessor in the registry.
    expect(inKnownTileOrder(ANSWER, (item) => item.nodeId).map((item) => item.nodeId)).toEqual([
      "bk_c",
      "bk_self",
      "bk_a",
      "bk_b",
      "bk_elsewhere",
    ]);
  });

  test("with nothing stored, the command node leads and the registry order follows", () => {
    seed([]);
    expect(
      inKnownTileOrder([...ANSWER].reverse(), (item) => item.nodeId).map((item) => item.nodeId),
    ).toEqual(["bk_self", "bk_a", "bk_b", "bk_c", "bk_elsewhere"]);
  });

  test("a list on screen follows the tiles as they are moved", () => {
    seed(["bk_self", "bk_a", "bk_b", "bk_c"]);
    render(<Listed />);
    expect(listed()).toEqual(["bk_self", "bk_a", "bk_b", "bk_c", "bk_elsewhere"]);
    act(() => {
      portalLayoutStore.setState({
        layout: {
          ...emptyPortalLayout(),
          revision: 100,
          machineOrder: ["bk_b", "bk_self", "bk_c", "bk_a"],
        },
        loaded: true,
        error: null,
      });
    });
    expect(listed()).toEqual(["bk_b", "bk_self", "bk_c", "bk_a", "bk_elsewhere"]);
  });
});
