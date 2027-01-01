import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { relayedNodeEventName } from "@orkestrator/protocol/node-events";
import type { BackendId } from "@orkestrator/protocol/federation";
import { invoke } from "@/lib/native/backend";
import { listen } from "@/lib/native/events";
import { resetNodeEventsForTests } from "@/lib/federation/node-events";
import { portalStore, type NodeActionRequestView } from "@/lib/portal/portal-store";
import { useProjectCopyStore } from "@/stores/projectCopyStore";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { FederationProvider } from "./FederationProvider";
import { mockToastWarning } from "../../../../../tests/mocks/sonner";
import {
  NodeActionRequestsDialog,
  NODE_ACTION_REQUESTS_CHANGED_EVENT,
  resetActionRequestEditorsForTests,
} from "./NodeActionRequestsDialog";
import { ProjectCopyDialog } from "./ProjectCopyDialog";

const initial = portalStore.getState();
const leaf = "bk_build" as BackendId;
const command = "bk_desk" as BackendId;
const target = { nodeId: leaf, nodeName: "this machine", projectId: "project", projectName: "App" };
const proposal: NodeActionRequestView = {
  kind: "update-agents-md",
  requestId: "shared",
  state: "pending",
  targets: [target],
  agentsMd: { changes: [{ action: "add", text: "Run tests." }] },
  // An open wire record must never get to pick the destination of a decision.
  owner: command,
  ownerName: "Forged",
};
const invokeMock = invoke as unknown as ReturnType<typeof mock>;
const listenMock = listen as unknown as ReturnType<typeof mock>;
const handlers = new Map<string, Set<(event: { payload: unknown }) => void>>();
let local: NodeActionRequestView[];
let remote: NodeActionRequestView[];
let read: () => Promise<NodeActionRequestView[]>;
let connected: boolean;
let hold: (() => Promise<unknown>) | null;
const decisions: unknown[] = [];
const calls: string[] = [];

function notify(event: string, payload: unknown = {}) {
  for (const fn of handlers.get(event) ?? []) fn({ payload });
}

function relay(kind: "event" | "resync" = "event") {
  notify(relayedNodeEventName(leaf), {
    nodeId: leaf,
    kind,
    event: NODE_ACTION_REQUESTS_CHANGED_EVENT,
    payload: { pending: remote.length },
  });
}

function mount() {
  renderInAppCommandScope(
    <FederationProvider>
      <div data-testid="shell" />
      <NodeActionRequestsDialog />
      <ProjectCopyDialog />
    </FederationProvider>,
  );
}

beforeEach(() => {
  connected = true;
  hold = null;
  mockToastWarning.mockClear();
  remote = [];
  local = [];
  read = async () => remote;
  calls.length = 0;
  decisions.length = 0;
  listenMock.mockImplementation(async (name: string, handler) => {
    const listeners = handlers.get(name) ?? new Set();
    listeners.add(handler);
    handlers.set(name, listeners);
    return () => listeners.delete(handler);
  });
  invokeMock.mockImplementation(async (name: string, input: Record<string, unknown>) => {
    if (name === "get_node_status") return { mode: "command", nodeId: command };
    if (name === "get_node_summaries")
      return {
        selfId: command,
        nodes: [
          {
            nodeId: leaf,
            available: connected,
            view: { displayName: "Build Mac", connection: { state: "connected" } },
            projects: [],
            environments: [],
          },
        ],
      };
    if (name === "watch_node_events") return { perNodeEvents: true, renewed: false };
    if (name === "list_node_action_requests") return local;
    if (name === "get_project_copy_options")
      return {
        source: { ...target, nodeName: "Build Mac" },
        targets: [
          {
            nodeId: command,
            nodeName: "Desk",
            available: true,
            hasProject: false,
            defaultLocation: "/test",
          },
        ],
        candidates: [],
        limits: { files: 1000, bytes: 1000000 },
      };
    const routed = name === "invoke_on_node";
    const node = routed ? input.nodeId : command;
    const op = routed ? String(input.command) : name;
    const args = routed ? input.args : input;
    const reply = (result: unknown) => (routed ? { outcome: "ok", result } : result);
    if (routed) calls.push(String(node) + "/" + op);
    if (op === "list_node_action_requests") return reply(await read());
    if (op === "preview_agents_md_update")
      return reply({
        baseBranch: "main",
        baseCommit: "12345678",
        fetched: true,
        fileExists: false,
        section: { exists: false, text: null, entries: [] },
      });
    if (op === "list_project_root_changes")
      return reply({
        files: [{ path: "a.ts", status: "modified" }],
        headCommit: null,
        conflicts: 0,
        truncated: false,
      });
    if (op === "resolve_node_action_request") {
      decisions.push({ node, args });
      if (hold) return reply(await hold());
      // The owner's list changes; no event is relayed.
      const id = (args as { requestId?: unknown }).requestId;
      if (node === leaf) remote = remote.filter((entry) => entry.requestId !== id);
      else local = local.filter((entry) => entry.requestId !== id);
      return reply({ state: "executed" });
    }
    return undefined;
  });
});
afterEach(() => {
  cleanup();
  resetActionRequestEditorsForTests();
  resetNodeEventsForTests();
  useProjectCopyStore.getState().close();
  portalStore.store.setState(initial, true);
  handlers.clear();
  listenMock.mockReset().mockImplementation(async () => () => {});
  invokeMock.mockReset().mockResolvedValue(undefined);
});

test("a live leaf review survives a colliding command request and sends its edits to the owner", async () => {
  mount();
  await waitFor(() => expect(calls).toContain(leaf + "/list_node_action_requests"));
  remote = [proposal];
  await act(async () => relay());
  await screen.findByTestId("agents-md-diff");
  const dialog = screen.getByTestId("agents-md-request");
  expect(dialog.textContent).toContain("Build Mac");
  expect(dialog.textContent).not.toContain("Forged");
  expect(calls).toContain(leaf + "/preview_agents_md_update");
  const entry = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Entry 1 text" });
  fireEvent.change(entry, { target: { value: "Edited on Desk." } });
  local = [{ ...proposal, targets: [{ ...target, nodeId: command }] }];
  await act(async () => notify(NODE_ACTION_REQUESTS_CHANGED_EVENT));
  expect(entry.value).toBe("Edited on Desk.");
  fireEvent.click(screen.getByRole("button", { name: "Approve and merge" }));
  await waitFor(() =>
    expect(screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Entry 1 text" }).value).toBe(
      "Run tests.",
    ),
  );
  fireEvent.click(screen.getByRole("button", { name: "Decline" }));
  await waitFor(() =>
    expect(decisions).toEqual([
      {
        node: leaf,
        args: {
          requestId: "shared",
          decision: "approve",
          approval: { changes: [{ action: "add", text: "Edited on Desk." }], merge: true },
        },
      },
      { node: command, args: { requestId: "shared", decision: "reject" } },
    ]),
  );
});

test("reconnect restores a pending review and a late list cannot reopen a decision from another client", async () => {
  const stale = Promise.withResolvers<NodeActionRequestView[]>();
  read = () => stale.promise;
  mount();
  await waitFor(() => expect(calls).toContain(leaf + "/list_node_action_requests"));
  connected = false;
  await act(async () => portalStore.refresh());
  remote = [proposal];
  read = async () => remote;
  connected = true;
  await act(async () => portalStore.refresh());
  await screen.findByTestId("agents-md-diff");
  remote = [];
  await act(async () => relay("resync"));
  await act(async () => stale.resolve([proposal]));
  expect(screen.queryByTestId("agents-md-request") === null).toBe(true);
  expect(decisions).toEqual([]);
});

test("checkout files and the approval both use the coordinator node even for a different worker target", async () => {
  remote = [
    {
      ...proposal,
      kind: "apply-root-changes",
      targets: [
        { ...target, nodeId: command, nodeName: "Desk", nodeProjectId: "other", files: ["a.ts"] },
      ],
    },
  ];
  mount();
  const apply = await screen.findByRole("button", { name: "Apply 1 file" });
  await act(async () => {
    fireEvent.click(apply);
  });
  expect(calls).toContain(leaf + "/list_project_root_changes");
  expect(decisions).toEqual([
    {
      node: leaf,
      args: { requestId: "shared", decision: "approve", approval: { paths: ["a.ts"] } },
    },
  ]);
});

test("another client's decision closes the copy review and a leaf never supplies its own owner", async () => {
  remote = [
    {
      ...proposal,
      kind: "create-project",
      requestedBy: { projectId: "project" },
      targets: [{ ...target, nodeId: command, nodeName: "Desk" }],
    },
  ];
  mount();
  fireEvent.click(await screen.findByRole("button", { name: "Review and copy…" }));
  await screen.findByTestId("project-copy-dialog");
  expect(useProjectCopyStore.getState().request?.source.nodeId).toBe(leaf);
  remote = [];
  await act(async () => relay());
  await waitFor(() => expect(screen.queryByTestId("project-copy-dialog") === null).toBe(true));
  expect(decisions).toEqual([]);
});

const leafList = () => calls.filter((call) => call === leaf + "/list_node_action_requests").length;
const copyRequest: NodeActionRequestView = {
  ...proposal,
  kind: "create-project",
  requestId: "copy-1",
  requestedBy: { projectId: "project" },
  targets: [{ ...target, nodeId: command, nodeName: "Desk" }],
};
const nextRequest: NodeActionRequestView = {
  ...proposal,
  kind: "delete-environment",
  requestId: "next",
  targets: [{ nodeId: leaf, nodeName: "this machine", environmentId: "e", environmentName: "Old" }],
};

test("a disconnected owner keeps its open review and the user's edits", async () => {
  remote = [proposal];
  mount();
  await screen.findByTestId("agents-md-diff");
  const entry = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Entry 1 text" });
  fireEvent.change(entry, { target: { value: "Kept while offline." } });
  connected = false;
  await act(async () => portalStore.refresh());
  expect(screen.getByTestId("agents-md-request")).toBeTruthy();
  expect(entry.value).toBe("Kept while offline.");
  const reads = leafList();
  connected = true;
  await act(async () => portalStore.refresh());
  await waitFor(() => expect(leafList()).toBeGreaterThan(reads));
  expect(screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Entry 1 text" }).value).toBe(
    "Kept while offline.",
  );
  fireEvent.click(screen.getByRole("button", { name: "Approve and merge" }));
  await waitFor(() =>
    expect(decisions).toEqual([
      {
        node: leaf,
        args: {
          requestId: "shared",
          decision: "approve",
          approval: { changes: [{ action: "add", text: "Kept while offline." }], merge: true },
        },
      },
    ]),
  );
});

test("unsupported and malformed rows are announced, never offered, and never hide a valid review", async () => {
  const unreadable = [
    { ...proposal, requestId: "newer", kind: "launch-rocket" },
    { ...proposal, requestId: "no-targets", targets: undefined },
    { ...proposal, requestId: "bad-changes", agentsMd: { changes: "add" } },
  ] as unknown as NodeActionRequestView[];
  remote = [proposal];
  read = async () => [...unreadable, ...remote];
  mount();
  await screen.findByTestId("agents-md-diff");
  expect(screen.getByTestId("shell")).toBeTruthy();
  const titles = mockToastWarning.mock.calls.map((call) => call[0]);
  expect(
    titles.filter((title) => title === "A coordinator request needs a newer Orkestrator"),
  ).toHaveLength(1);
  expect(
    titles.filter((title) => title === "A coordinator request could not be read"),
  ).toHaveLength(2);
  fireEvent.click(screen.getByRole("button", { name: "Decline" }));
  await waitFor(() => expect(screen.queryByTestId("agents-md-request") === null).toBe(true));
  await act(async () => relay());
  expect(screen.queryByTestId("node-action-request") === null).toBe(true);
  expect(decisions).toEqual([{ node: leaf, args: { requestId: "shared", decision: "reject" } }]);
  // Announced once per request, not on every read.
  expect(mockToastWarning.mock.calls).toHaveLength(3);
});

test("an editor that fails to load keeps the request pending and the window usable", async () => {
  let fail = true;
  resetActionRequestEditorsForTests({
    "update-agents-md": async () => {
      if (fail) throw new TypeError("Failed to fetch dynamically imported module");
      return (await import("./AgentsMdApprovalDialog")).AgentsMdApprovalDialog;
    },
  });
  remote = [proposal];
  mount();
  await screen.findByTestId("node-action-request-load-failed");
  expect(screen.getByTestId("shell")).toBeTruthy();
  expect(decisions).toEqual([]);
  fail = false;
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await screen.findByTestId("agents-md-diff");
  expect(decisions).toEqual([]);
});

test("a request its owner can no longer carry out offers only a rejection", async () => {
  remote = [
    {
      ...proposal,
      kind: "apply-root-changes",
      approvalUnavailable: "This machine is now controlled by another command node.",
      targets: [{ ...target, nodeId: command, nodeName: "Desk", nodeProjectId: "other" }],
    },
  ];
  mount();
  const dialog = await screen.findByTestId("node-action-request");
  expect(dialog.textContent).toContain("It cannot be approved here");
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Approve" }).disabled).toBe(true);
  expect(calls).not.toContain(leaf + "/list_project_root_changes");
  fireEvent.click(screen.getByRole("button", { name: "Reject" }));
  await waitFor(() =>
    expect(decisions).toEqual([{ node: leaf, args: { requestId: "shared", decision: "reject" } }]),
  );
});

for (const button of ["Approve and copy", "Reject"]) {
  test(`${button} on a remote copy reconciles its owner without a relayed event`, async () => {
    remote = [copyRequest, nextRequest];
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Review and copy…" }));
    await screen.findByTestId("project-copy-dialog");
    const action = await screen.findByRole<HTMLButtonElement>("button", { name: button });
    await waitFor(() => expect(action.disabled).toBe(false));
    fireEvent.click(action);
    await waitFor(() => expect(screen.queryByTestId("project-copy-dialog") === null).toBe(true));
    const next = await screen.findByTestId("deletion-requests");
    expect(next.textContent).toContain("Old");
    expect(screen.queryByRole("button", { name: "Review and copy…" }) === null).toBe(true);
    expect(decisions).toHaveLength(1);
    expect(decisions[0]).toMatchObject({
      node: leaf,
      args: { requestId: "copy-1", decision: button === "Reject" ? "reject" : "approve" },
    });
  });
}

test("a copy decision that fails after its owner disconnects stays visible and is not resent", async () => {
  const held = Promise.withResolvers<unknown>();
  hold = () => held.promise;
  remote = [copyRequest];
  mount();
  fireEvent.click(await screen.findByRole("button", { name: "Review and copy…" }));
  const approve = await screen.findByRole<HTMLButtonElement>("button", {
    name: "Approve and copy",
  });
  await waitFor(() => expect(approve.disabled).toBe(false));
  fireEvent.click(approve);
  await waitFor(() => expect(decisions).toHaveLength(1));
  connected = false;
  await act(async () => portalStore.refresh());
  await act(async () => held.reject(new Error("The connection to Build Mac was lost.")));
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("connection to Build Mac was lost");
  expect(screen.getByTestId("project-copy-dialog")).toBeTruthy();
  expect(decisions).toHaveLength(1);
});

test("worker questions and project-home messages owned by a leaf are settled on that leaf", async () => {
  remote = [
    {
      ...proposal,
      kind: "answer-worker-question",
      requestId: "question",
      targets: [{ nodeId: leaf, nodeName: "this machine", environmentId: "w" }],
      workerQuestion: {
        tabId: "agent-1",
        interactionId: "q-1",
        revision: 1,
        title: "Database",
        questions: [
          {
            id: "db",
            prompt: "Which database?",
            required: true,
            multiple: false,
            allowFreeText: false,
            options: [{ id: "pg", label: "Postgres" }],
          },
        ],
        proposed: [{ questionId: "db", optionIds: ["pg"] }],
      },
    },
    {
      ...proposal,
      kind: "message-project-home",
      requestId: "home",
      targets: [{ nodeId: leaf, nodeName: "this machine", environmentId: "home" }],
      projectHomeMessage: { mailRequestId: "m-1", body: "Rebase the checkout." },
    },
  ];
  mount();
  await screen.findByTestId("worker-question-request");
  fireEvent.click(screen.getByRole("button", { name: "Approve and send" }));
  await screen.findByTestId("project-home-message-request");
  fireEvent.click(screen.getByRole("button", { name: "Approve and send" }));
  await waitFor(() => expect(decisions).toHaveLength(2));
  expect(decisions).toEqual([
    { node: leaf, args: { requestId: "question", decision: "approve" } },
    { node: leaf, args: { requestId: "home", decision: "approve" } },
  ]);
});

for (const decision of ["approve", "reject"]) {
  test(`deletions from two machines share one popup, and each owner decides its own (${decision})`, async () => {
    const deletion = (nodeId: BackendId, environmentName: string): NodeActionRequestView => ({
      ...proposal,
      kind: "delete-environment",
      requestId: "same",
      targets: [{ nodeId, nodeName: "machine", environmentId: "e", environmentName }],
    });
    // A batch goes to its owner even when its first target is this machine.
    const batch: NodeActionRequestView = {
      ...nextRequest,
      requestId: "batch",
      kind: "delete-environments",
      targets: [command, leaf].map((nodeId) => ({
        nodeId,
        nodeName: nodeId === command ? "Desk" : "Build box",
        environmentId: "w",
        environmentName: "Worker",
        projectName: "Website",
        deletion: { running: true, openPr: true, uncommitted: true },
      })),
    };
    local = [deletion(command, "Desk worker")];
    remote = [deletion(leaf, "Build worker"), batch];
    mount();
    await screen.findByText("Delete 4 environments?");
    const rows = screen.getAllByRole("listitem").map((row) => row.textContent);
    expect(rows).toEqual([
      expect.stringContaining("Desk worker"),
      expect.stringContaining("Build workerBuild Mac"),
      expect.stringContaining("WorkerWebsite · Desk"),
      expect.stringContaining("WorkerWebsite · Build Mac"),
    ]);
    expect(screen.getAllByText("Uncommitted changes")).toHaveLength(2);
    // Only the machine that holds a request can name itself its owner.
    expect(screen.getByTestId("deletion-requests").textContent).not.toContain("Forged");
    if (decision === "approve") {
      fireEvent.click(screen.getByRole("checkbox"));
      fireEvent.click(screen.getByRole("button", { name: "Delete 4 environments" }));
    } else fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(decisions).toHaveLength(3));
    // An approved deletion is answered early and then followed.
    const args = decision === "approve" ? { decision, detach: true } : { decision };
    for (const [node, requestId] of [
      [command, "same"],
      [leaf, "same"],
      [leaf, "batch"],
    ])
      expect(decisions).toContainEqual({ node, args: { requestId, ...args } });
    await waitFor(() => expect(screen.queryByTestId("deletion-requests") === null).toBe(true));
    expect(decisions).toHaveLength(3);
  });
}
