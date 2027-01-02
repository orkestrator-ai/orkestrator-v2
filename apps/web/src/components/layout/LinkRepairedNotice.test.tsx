import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { act, cleanup, waitFor } from "@testing-library/react";
import type { NodeSummariesResult } from "@orkestrator/protocol/node-summaries";
import { toast } from "sonner";
import { NODES_CHANGED_EVENT } from "@orkestrator/protocol/command-nodes";
import { FederationProvider } from "@/components/federation/FederationProvider";
import { listen } from "@/lib/native/events";
import {
  connectionList,
  installDesktopFake,
  remoteConnection,
  SELF_NODE_ID,
  uninstallDesktopFake,
} from "@/test/federation-desktop-fake";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { invoke } from "@/lib/native/backend";
import { portalStore } from "@/lib/portal/portal-store";
import { LinkRepairedNotice } from "./LinkRepairedNotice";

const success = toast.success as unknown as ReturnType<typeof mock>;
const warning = toast.warning as unknown as ReturnType<typeof mock>;
/** Machines whose repair nobody was told of yet, as the command node keeps them. */
let untold: Set<string>;
let taken: string[];
let failing: boolean;
/** The machines refuse their link now. */
let refusing: boolean;
let visibility: DocumentVisibilityState;
let visible: ReturnType<typeof spyOn>;

beforeEach(() => {
  untold = new Set(["bk_shed"]);
  taken = [];
  failing = false;
  refusing = false;
  visibility = "visible";
  visible = spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
  portalStore.store.setState(portalStore.store.getInitialState(), true);
  (listen as unknown as ReturnType<typeof mock>).mockClear();
  (invoke as unknown as ReturnType<typeof mock>).mockClear();
});

/** The fake reads the machines at once, so it is installed after a test set what they answer. */
function install() {
  const machines = ["Shed", "Attic"].map((name) =>
    remoteConnection(name.toLowerCase(), name, "violet"),
  );
  installDesktopFake({
    list: connectionList(machines),
    datasets: {},
    respondPortal: (command, args) => {
      if (command === "take_node_link_repair_notice") {
        taken.push(String(args.nodeId));
        if (failing) return Promise.reject(new Error("lost"));
        return { taken: untold.delete(String(args.nodeId)) };
      }
      if (command !== "get_node_summaries") return undefined;
      return {
        selfId: SELF_NODE_ID,
        nodes: machines.map(({ backendId, name }) => ({
          nodeId: backendId,
          view: {
            nodeId: backendId,
            displayName: name,
            connection: {
              state: "connected",
              epoch: 1,
              ...(refusing ? { linkRefused: true } : {}),
            },
            ...(untold.has(backendId!) ? { linkRepairedAt: "2027-01-02T00:00:00.000Z" } : {}),
          },
          available: true,
          freshness: "current",
          projects: [],
          environments: [],
        })),
      } as unknown as NodeSummariesResult;
    },
  });
}

afterEach(() => {
  cleanup();
  uninstallDesktopFake();
  visible.mockRestore();
});

const show = (windows = 1) => {
  install();
  renderInAppCommandScope(
    <FederationProvider>
      {Array.from({ length: windows }, (_, index) => (
        <LinkRepairedNotice key={index} />
      ))}
    </FederationProvider>,
  );
};
/** The command node says its machines changed, as its live event stream does. */
const changed = () =>
  act(async () => {
    for (const [event, listener] of (listen as unknown as ReturnType<typeof mock>).mock.calls)
      if (event === NODES_CHANGED_EVENT) listener({ payload: { revision: 2 } });
    await new Promise((resolve) => setTimeout(resolve, 150));
  });
const reads = () =>
  (invoke as unknown as ReturnType<typeof mock>).mock.calls.filter(
    ([command]) => command === "get_node_summaries",
  ).length;

test("names the repaired machine once, also when the machines change again or another window opens", async () => {
  show(2);
  await waitFor(() => expect(success).toHaveBeenCalledTimes(1));
  expect(success.mock.calls[0]![0]).toBe("The link to Shed was repaired");
  // Both asked; the command node let one of them tell.
  expect(taken).toEqual(["bk_shed", "bk_shed"]);
  const before = reads();
  await changed();
  await waitFor(() => expect(reads()).toBeGreaterThan(before));
  expect(success).toHaveBeenCalledTimes(1);
});

test("says that the link needs repair when the machine has refused it again since", async () => {
  refusing = true;
  show(2);
  await waitFor(() => expect(warning).toHaveBeenCalledTimes(1));
  const [title, { description }] = warning.mock.calls[0]! as [string, { description: string }];
  expect(title).toBe("The link to Shed needs repair again");
  expect(description).toContain("Settings → Machines");
  expect(description).not.toContain("nothing for you to do");
  await changed();
  expect(warning).toHaveBeenCalledTimes(1);
  expect(success).not.toHaveBeenCalled();
});

test("waits until the user looks at the window", async () => {
  visibility = "hidden";
  show();
  await waitFor(() => expect(reads()).toBeGreaterThan(0));
  await changed();
  expect(taken).toEqual([]);
  visibility = "visible";
  await act(async () => void document.dispatchEvent(new Event("visibilitychange")));
  await waitFor(() => expect(success).toHaveBeenCalledTimes(1));
});

test("says nothing when the command node does not answer", async () => {
  failing = true;
  show();
  await waitFor(() => expect(taken).toEqual(["bk_shed"]));
  expect(success).not.toHaveBeenCalled();
});

test("asks nothing without a repair", async () => {
  untold.clear();
  show();
  await waitFor(() => expect(reads()).toBeGreaterThan(0));
  await changed();
  expect(taken).toEqual([]);
});
