import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { invoke } from "@/lib/native/backend";
import { listen } from "@/lib/native/events";
import type { NodeActionRequestView } from "@/lib/portal/portal-store";
import {
  mockToastError,
  mockToastLoading,
  mockToastSuccess,
  mockToastWarning,
} from "../../../../../tests/mocks/sonner";
import { FederationProvider } from "./FederationProvider";
import {
  NODE_ACTION_REQUESTS_CHANGED_EVENT,
  NodeActionRequestsDialog,
} from "./NodeActionRequestsDialog";

const invokeMock = invoke as unknown as ReturnType<typeof mock>;
const listenMock = listen as unknown as ReturnType<typeof mock>;

type Decision = { requestId: string; decision: string };
let pending: NodeActionRequestView[];
let decisions: Decision[];
let answer: (args: Decision) => unknown;
let onChanged: (event: { payload: unknown }) => void;

const deletion = (
  requestId: string,
  extra: Partial<NodeActionRequestView> = {},
  target: Partial<NodeActionRequestView["targets"][number]> = {},
): NodeActionRequestView => ({
  requestId,
  kind: "delete-environment",
  state: "pending",
  targets: [
    {
      nodeId: "desk",
      nodeName: "Desk",
      environmentId: requestId,
      environmentName: requestId,
      projectName: "Site",
      deletion: { running: false, openPr: false, uncommitted: false },
      ...target,
    },
  ],
  ...extra,
});
const secret: NodeActionRequestView = {
  requestId: "secret",
  kind: "reveal-env-value",
  state: "pending",
  targets: [{ nodeId: "desk", nodeName: "Desk", files: [".env"], keys: ["TOKEN"] }],
};

beforeEach(() => {
  pending = [];
  decisions = [];
  answer = () => ({ state: "executed" });
  listenMock.mockImplementation(async (event: string, handler: typeof onChanged) => {
    if (event === NODE_ACTION_REQUESTS_CHANGED_EVENT) onChanged = handler;
    return () => {};
  });
  invokeMock.mockImplementation(async (command: string, args: Decision) => {
    if (command === "list_node_action_requests") return pending;
    if (command !== "resolve_node_action_request") return undefined;
    decisions.push(args);
    pending = pending.filter((entry) => entry.requestId !== args.requestId);
    return answer(args);
  });
});
afterEach(() => {
  cleanup();
  setSystemTime();
  invokeMock.mockReset().mockResolvedValue(undefined);
  listenMock.mockReset().mockImplementation(async () => () => {});
});

function mount(...requests: NodeActionRequestView[]) {
  pending = requests;
  render(
    <FederationProvider>
      <NodeActionRequestsDialog />
    </FederationProvider>,
  );
  return screen.findByRole("alertdialog");
}
/** The owner's list changed: another request, or a decision elsewhere. */
async function update(...requests: NodeActionRequestView[]) {
  pending = requests;
  await act(async () => onChanged({ payload: undefined }));
}
const box = () => screen.getByRole("checkbox");
const ticked = () => box().getAttribute("data-state") === "checked";
const main = (count: number) =>
  screen.getByRole<HTMLButtonElement>("button", {
    name: `Delete ${count} environment${count === 1 ? "" : "s"}`,
  });
/** Press the main button; approvals are sent just after it. */
const press = (count: number) => act(async () => void fireEvent.click(main(count)));
const environments = () =>
  within(screen.getByRole("list", { name: "Environments to delete" }))
    .getAllByRole("listitem")
    .map((row) => row.textContent);
const closed = () =>
  waitFor(() => expect(screen.queryByTestId("deletion-requests") === null).toBe(true));

test("CO-04 a single deletion has the same list, warnings and tick box, and waits for both clicks", async () => {
  const dialog = await mount(
    deletion(
      "feature-a",
      { reason: "It is merged." },
      { deletion: { running: true, openPr: true, uncommitted: null } },
    ),
  );
  expect(dialog.textContent).toContain("Delete 1 environment?");
  expect(dialog.textContent).toContain("“It is merged.”");
  expect(environments()).toEqual(["feature-aSite · DeskRunningGit status unknownOpen PR"]);
  expect(ticked()).toBe(false);
  expect(main(1).disabled).toBe(true);
  await press(1);
  expect(decisions).toEqual([]);
  fireEvent.click(box());
  await press(1);
  expect(decisions).toEqual([{ requestId: "feature-a", decision: "approve" }]);
  await closed();
});

test("two clicks delete everything listed, with one message for the batch", async () => {
  const slow = Promise.withResolvers<unknown>();
  answer = ({ requestId }) =>
    requestId === "a"
      ? { state: "failed", result: { message: "Merge in progress" } }
      : requestId === "b"
        ? slow.promise
        : { state: "executed" };
  await mount(
    deletion("a"),
    deletion("b", {}, { nodeId: "build", nodeName: "Build box", projectName: "Shop" }),
    deletion("c"),
  );
  expect(environments()).toEqual(["aSite · Desk", "bShop · Build box", "cSite · Desk"]);
  fireEvent.click(box());
  await press(3);
  await closed();
  await waitFor(() =>
    expect(decisions.map((entry) => entry.requestId).sort()).toEqual(["a", "b", "c"]),
  );
  // The slow machine does not hide what is known already.
  await waitFor(() =>
    expect(mockToastLoading.mock.calls.at(-1)?.[1]).toMatchObject({
      id: "toast-id",
      description: "2 of 3 finished. Waiting for Build box.\n“a” (Site · Desk): Merge in progress",
    }),
  );
  await act(async () => slow.resolve({ state: "executed" }));
  await waitFor(() =>
    expect(mockToastWarning.mock.calls).toMatchObject([
      [
        "Deleted 2 of 3 environments",
        { id: "toast-id", description: "“a” (Site · Desk): Merge in progress" },
      ],
    ]),
  );
  expect(mockToastSuccess).not.toHaveBeenCalled();
});

test("a request that arrives after the tick joins the list and clears the box", async () => {
  await mount(deletion("a"));
  fireEvent.click(box());
  expect(main(1).disabled).toBe(false);
  await update(deletion("a"), deletion("b"));
  expect(environments()).toHaveLength(2);
  expect(ticked()).toBe(false);
  expect(main(2).disabled).toBe(true);
  expect(screen.getByRole("status").textContent).toContain("tick the box again");
  // The box stays clear when the new request leaves again.
  await update(deletion("a"));
  expect(ticked()).toBe(false);
  await update(deletion("a"), deletion("b"));
  fireEvent.click(box());
  expect(screen.getByRole("status").textContent).toBe("");
  await press(2);
  await waitFor(() => expect(decisions.map((entry) => entry.requestId)).toEqual(["a", "b"]));
  await closed();
});

test("a blocked request that arrives after the tick, or can be approved again, clears the box", async () => {
  const stuck = deletion("stuck", { approvalUnavailable: "Not controlled here." });
  await mount(deletion("a"));
  fireEvent.click(box());
  await update(deletion("a"), stuck);
  expect(ticked()).toBe(false);
  expect(main(1).disabled).toBe(true);
  fireEvent.click(box());
  expect(ticked()).toBe(true);
  // It was listed when the box was ticked, but not as one to delete.
  await update(deletion("a"), deletion("stuck"));
  expect(ticked()).toBe(false);
  expect(main(2).disabled).toBe(true);
  // One that can no longer be approved leaves less to delete, all of it seen.
  fireEvent.click(box());
  await update(deletion("a"), stuck);
  expect(ticked()).toBe(true);
  expect(main(1).disabled).toBe(false);
});

test("a blocked request for a listed environment points at its row and is rejected alone", async () => {
  await mount(
    deletion("a"),
    deletion(
      "again",
      { approvalUnavailable: "Not controlled here.", reason: "Merged." },
      { environmentId: "a", environmentName: "a" },
    ),
  );
  expect(screen.getAllByRole("listitem")).toHaveLength(1);
  const apart = screen.getByTestId("blocked-deletion");
  expect(apart.textContent).toContain("Not controlled here.“Merged.”It names “a” (Desk), listed");
  fireEvent.click(within(apart).getByRole("button", { name: "Reject this request" }));
  await waitFor(() => expect(decisions).toEqual([{ requestId: "again", decision: "reject" }]));
  expect(environments()).toEqual(["aSite · Desk"]);
});

describe("a request past its deadline", () => {
  const hour = 60 * 60_000;
  const lasting = (requestId: string, hours: number) =>
    deletion(requestId, { expiresAt: new Date(Date.now() + hours * hour).toISOString() });

  test("leaves an idle popup, and the last one closes it, with no event from its owner", async () => {
    // The queue looks at its deadlines once a minute; the test runs that timer itself.
    let look = () => {};
    const realSetTimeout = globalThis.setTimeout;
    const timer = spyOn(globalThis, "setTimeout").mockImplementation(((
      run: () => void,
      ms?: number,
    ) => {
      if (ms !== 60_000) return realSetTimeout(run, ms);
      look = run;
      return undefined;
    }) as typeof setTimeout);
    try {
      const [first, second] = [lasting("a", 1), lasting("b", 3)];
      const start = Date.now();
      await mount(first, second);
      fireEvent.click(box());
      pending = [second];
      setSystemTime(start + 2 * hour);
      await act(async () => look());
      expect(environments()).toEqual(["bSite · Desk"]);
      expect(ticked()).toBe(true);
      pending = [];
      setSystemTime(start + 4 * hour);
      await act(async () => look());
      expect(screen.queryByTestId("deletion-requests") === null).toBe(true);
      expect(decisions).toEqual([]);
    } finally {
      timer.mockRestore();
    }
  });

  test("cannot be confirmed", async () => {
    const start = Date.now();
    await mount(lasting("a", 1), lasting("b", 3));
    fireEvent.click(box());
    pending = pending.slice(1);
    setSystemTime(start + 2 * hour);
    await press(2);
    await closed();
    await waitFor(() => expect(decisions).toEqual([{ requestId: "b", decision: "approve" }]));
    await waitFor(() =>
      expect(mockToastSuccess.mock.calls.at(-1)?.[0]).toBe("Deleted 1 environment."),
    );
  });
});

test("a request decided elsewhere leaves the list, and the last one closes it", async () => {
  await mount(deletion("a"), deletion("b"));
  fireEvent.click(box());
  await update(deletion("b"));
  expect(environments()).toEqual(["bSite · Desk"]);
  // What is left was listed when the box was ticked.
  expect(ticked()).toBe(true);
  await update();
  expect(screen.queryByTestId("deletion-requests") === null).toBe(true);
  expect(decisions).toEqual([]);
});

test("Cancel says what it does, then rejects every listed request and deletes nothing", async () => {
  const dialog = await mount(
    deletion("a"),
    deletion("b"),
    deletion("c", { approvalUnavailable: "Not controlled here." }),
  );
  expect(dialog.textContent).toContain("Cancel deletes nothing and rejects all 3 requests.");
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await closed();
  expect(decisions).toEqual(
    ["a", "b", "c"].map((requestId) => ({ requestId, decision: "reject" })),
  );
  expect(mockToastLoading).not.toHaveBeenCalled();
  expect(mockToastError).not.toHaveBeenCalled();
});

test("a request that cannot be approved is listed apart and blocks nothing", async () => {
  await mount(deletion("stuck", { approvalUnavailable: "Not controlled here." }), deletion("free"));
  expect(environments()).toEqual(["freeSite · Desk"]);
  const apart = screen.getByTestId("blocked-deletion");
  expect(apart.textContent).toContain("Not controlled here.");
  expect(apart.textContent).toContain("stuck");
  fireEvent.click(box());
  await press(1);
  expect(decisions).toEqual([{ requestId: "free", decision: "approve" }]);
  // Only it is left: nothing to tick, only a rejection.
  expect(screen.queryByRole("checkbox") === null).toBe(true);
  expect(screen.getByTestId("deletion-requests").textContent).toContain("Not controlled here.");
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await closed();
  expect(decisions.at(-1)).toEqual({ requestId: "stuck", decision: "reject" });
});

test("rejecting only the request that cannot be approved keeps the others and the tick", async () => {
  await mount(deletion("stuck", { approvalUnavailable: "Not controlled here." }), deletion("free"));
  fireEvent.click(box());
  fireEvent.click(screen.getByRole("button", { name: "Reject this request" }));
  await waitFor(() => expect(screen.queryByTestId("blocked-deletion") === null).toBe(true));
  expect(decisions).toEqual([{ requestId: "stuck", decision: "reject" }]);
  expect(ticked()).toBe(true);
  expect(environments()).toHaveLength(1);
});

describe("one decision per press", () => {
  test("the second click of a double click decides nothing", async () => {
    await mount(deletion("a"));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }), { detail: 2 });
    fireEvent.click(box());
    fireEvent.click(main(1), { detail: 2 });
    expect(decisions).toEqual([]);
    const button = main(1);
    await act(async () => {
      fireEvent.click(button, { detail: 1 });
      fireEvent.click(button, { detail: 2 });
    });
    expect(decisions).toHaveLength(1);
    await closed();
  });

  test("a held Enter cannot press a button in the popup", async () => {
    await mount(deletion("a"));
    const cancel = screen.getByRole("button", { name: "Cancel" });
    expect(fireEvent.keyDown(cancel, { key: "Enter", repeat: true })).toBe(false);
    expect(fireEvent.keyDown(cancel, { key: "Enter" })).toBe(true);
  });
});

test("another kind of request keeps its popup, and the deletions behind it share one", async () => {
  await mount(secret, deletion("a"), deletion("b"));
  expect(screen.getByTestId("node-action-request").textContent).toContain(
    "Show a value in plain text .env (TOKEN) on Desk?",
  );
  expect(screen.queryByTestId("deletion-requests") === null).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Approve" }));
  await screen.findByTestId("deletion-requests");
  expect(environments()).toHaveLength(2);
  expect(decisions).toEqual([{ requestId: "secret", decision: "approve" }]);
});

test("another kind of request waits while deletions are reviewed", async () => {
  await mount(deletion("a"), secret, deletion("b"));
  fireEvent.click(box());
  await update(secret, deletion("b"));
  // The first deletion left; the review stays open with its tick.
  expect(environments()).toEqual(["bSite · Desk"]);
  expect(ticked()).toBe(true);
  await press(1);
  expect((await screen.findByTestId("node-action-request")).textContent).toContain("TOKEN");
});

test("a rejection that fails is named", async () => {
  answer = () => {
    throw new Error("backend unreachable");
  };
  await mount(deletion("a"));
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await waitFor(() =>
    expect(mockToastError.mock.calls).toMatchObject([
      ["Could not reject 1 deletion request", { description: "“a”: backend unreachable" }],
    ]),
  );
});
