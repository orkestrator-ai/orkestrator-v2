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
import {
  NodeActionRequestsDialog,
  NODE_ACTION_REQUESTS_CHANGED_EVENT,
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
      <NodeActionRequestsDialog />
      <ProjectCopyDialog />
    </FederationProvider>,
  );
}

beforeEach(() => {
  connected = true;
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
      if (node === leaf) remote = [];
      else local = [];
      return reply({ state: "executed" });
    }
    return undefined;
  });
});
afterEach(() => {
  cleanup();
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
  fireEvent.click(screen.getByRole("button", { name: "Approve and open PR" }));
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
          approval: { changes: [{ action: "add", text: "Edited on Desk." }] },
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
