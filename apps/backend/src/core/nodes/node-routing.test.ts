import { expect, mock, test } from "bun:test";
import {
  isNodeRoutingExcludedCommand,
  NodeOutcomeLedger,
  MAX_NODE_OUTCOMES,
  routeToNode,
} from "./node-routing.js";
import { NodeOutcomeUnknownError } from "./node-link.js";
import { grantAdmits } from "./workspace-grant-test-support.js";

test.each([
  "set_worker_github_access",
  "create_control_mcp_credential",
  "rotate_control_mcp_credential",
  "revoke_control_mcp_credential",
  "repair_node_link",
  "take_node_link_repair_notice",
])("%s never crosses a grant, relay or peer-node boundary", async (command) => {
  expect(isNodeRoutingExcludedCommand(command)).toBe(true);
  expect(grantAdmits(command)).toBe(false);
  const invoke = mock(async <T>() => ({ token: "must-not-return" }) as T);
  await expect(
    routeToNode({
      nodeId: "bk_leaf" as never,
      link: { connected: true, invoke: async <T>() => (await invoke()) as T },
      command,
      args: {},
      outcomes: new NodeOutcomeLedger(),
    }),
  ).rejects.toThrow("cannot be run on another node");
  expect(invoke).not.toHaveBeenCalled();
});

test("a coordinator's mailed images are its own node's to send, and node-link only to receive", () => {
  expect(isNodeRoutingExcludedCommand("transfer_coordinator_attachments")).toBe(true);
  for (const command of ["prepare_node_mail_attachments", "place_node_mail_attachments"]) {
    expect(isNodeRoutingExcludedCommand(command)).toBe(false);
    expect(grantAdmits(command)).toBe(false);
  }
});

test("controller PR publication is node-link only, never workspace-grant access", () => {
  expect(isNodeRoutingExcludedCommand("create_controller_pr")).toBe(false);
  expect(grantAdmits("create_controller_pr")).toBe(false);
  expect(isNodeRoutingExcludedCommand("create_coordinator_pr")).toBe(true);
  expect(isNodeRoutingExcludedCommand("resolve_controller_conflicts")).toBe(false);
  expect(grantAdmits("resolve_controller_conflicts")).toBe(false);
  expect(isNodeRoutingExcludedCommand("resolve_coordinator_conflicts")).toBe(true);
  // It can push the target branch into the pull request, so a grant never admits it.
  expect(isNodeRoutingExcludedCommand("prepare_controller_merge")).toBe(false);
  expect(grantAdmits("prepare_controller_merge")).toBe(false);
  expect(isNodeRoutingExcludedCommand("finish_controller_merge")).toBe(false);
  expect(grantAdmits("finish_controller_merge")).toBe(false);
  expect(isNodeRoutingExcludedCommand("merge_coordinator_pr")).toBe(true);
  expect(isNodeRoutingExcludedCommand("cancel_coordinator_merge")).toBe(true);
});

test("controller worker surfaces are node-link only, never workspace-grant access", () => {
  for (const command of [
    "apply_controller_root_patch",
    "launch_controller_terminal",
    "open_controller_browser",
    "edit_controller_worker_tab",
    "restart_controller_build_pipeline_step",
    "resume_controller_multi_review",
  ]) {
    expect(isNodeRoutingExcludedCommand(command)).toBe(false);
    expect(grantAdmits(command)).toBe(false);
  }
});

test("worker turn controls are node-link only on the leaf and never leave the command node", () => {
  for (const command of [
    "stop_controller_worker_turn",
    "list_controller_worker_commands",
    "run_controller_worker_command",
  ]) {
    expect(isNodeRoutingExcludedCommand(command)).toBe(false);
    expect(grantAdmits(command)).toBe(false);
  }
  for (const command of [
    "stop_coordinator_worker_turn",
    "list_coordinator_worker_commands",
    "run_coordinator_worker_command",
  ])
    expect(isNodeRoutingExcludedCommand(command)).toBe(true);
});

test("setup approval: the fan-out stays on the command node, each node's record is node-link only", () => {
  expect(isNodeRoutingExcludedCommand("approve_setup_commands_on_nodes")).toBe(true);
  expect(grantAdmits("approve_setup_commands_on_nodes")).toBe(false);
  expect(isNodeRoutingExcludedCommand("approve_project_setup_commands")).toBe(false);
  expect(grantAdmits("approve_project_setup_commands")).toBe(false);
  // The user approving in a leaf's workspace acts on that leaf through their grant.
  expect(grantAdmits("approve_environment_setup")).toBe(true);
});

test("workspace Stop is allowed locally while peer routing and controller stop stay fenced", async () => {
  expect(grantAdmits("stop_coordinator_worker_turn")).toBe(true);
  expect(grantAdmits("stop_controller_worker_turn")).toBe(false);
  const invoke = mock(async () => ({}));
  await expect(
    routeToNode({
      nodeId: "bk_leaf" as never,
      link: { connected: true, invoke: invoke as never },
      command: "stop_coordinator_worker_turn",
      args: {},
      outcomes: new NodeOutcomeLedger(),
    }),
  ).rejects.toThrow("cannot be run on another node");
  expect(invoke).not.toHaveBeenCalled();
});

test("outcome notifications name both affected nodes on eviction and skip no-op mutations", async () => {
  const changed = mock((_nodeId: string) => {});
  const ledger = new NodeOutcomeLedger(undefined, changed);
  const entry = { nodeId: "bk_old" as never, command: "stop_environment", requestKey: "first" };
  const first = await ledger.record(entry);
  await ledger.record(entry);
  expect(changed).toHaveBeenCalledTimes(1);
  for (let i = 1; i < MAX_NODE_OUTCOMES; i++) {
    await ledger.record({ ...entry, nodeId: "bk_new" as never, requestKey: String(i) });
  }
  changed.mockClear();
  await ledger.record({ ...entry, nodeId: "bk_new" as never, requestKey: "overflow" });
  expect(changed.mock.calls.map(([nodeId]) => nodeId)).toEqual(["bk_new", "bk_old"]);
  expect(await ledger.dismiss(first.outcomeId)).toBe(false);
  expect(changed).toHaveBeenCalledTimes(2);
  const remaining = ledger.list()[0]!;
  expect(await ledger.dismiss(remaining.outcomeId)).toBe(true);
  expect(changed.mock.calls.at(-1)).toEqual(["bk_new"]);
});

test("the caller's signal reaches the link with the envelope, and nothing is added without one", async () => {
  const calls: unknown[][] = [];
  const link = {
    connected: true,
    invoke: async <T>(...call: unknown[]) => {
      calls.push(call);
      return "answer" as T;
    },
  };
  const signal = new AbortController().signal;
  const route = (extra: Record<string, unknown>) =>
    routeToNode({
      nodeId: "bk_leaf" as never,
      link,
      command: "get_machine_load",
      args: { a: 1 },
      outcomes: new NodeOutcomeLedger(),
      ...extra,
    });
  await route({ signal });
  await route({ signal, envelope: { domain: "system", version: 1 } });
  await route({});
  expect(calls).toEqual([
    ["get_machine_load", { a: 1 }, { signal }],
    ["get_machine_load", { a: 1 }, { envelope: { domain: "system", version: 1 }, signal }],
    ["get_machine_load", { a: 1 }],
  ]);
});

test("a routed write is not given the caller's signal, so it runs to its answer", async () => {
  const calls: unknown[][] = [];
  const link = {
    connected: true,
    invoke: async <T>(...call: unknown[]) => {
      calls.push(call);
      return "created" as T;
    },
  };
  const caller = new AbortController();
  caller.abort();
  const routed = await routeToNode({
    nodeId: "bk_leaf" as never,
    link,
    command: "create_environment",
    args: { projectId: "p" },
    outcomes: new NodeOutcomeLedger(),
    signal: caller.signal,
  });
  expect(routed).toEqual({ outcome: "ok", result: "created" });
  expect(calls).toEqual([["create_environment", { projectId: "p" }]]);
});

test("a read whose signal is already aborted is never sent to the node", async () => {
  const invoke = mock(async () => "answer");
  const caller = new AbortController();
  caller.abort(new Error("caller left"));
  await expect(
    routeToNode({
      nodeId: "bk_leaf" as never,
      link: { connected: true, invoke: async <T>() => (await invoke()) as T },
      command: "get_machine_load",
      args: {},
      outcomes: new NodeOutcomeLedger(),
      signal: caller.signal,
    }),
  ).rejects.toThrow("caller left");
  expect(invoke).not.toHaveBeenCalled();
});

test("only an admin client can review a coordinator request across the node link", async () => {
  expect(isNodeRoutingExcludedCommand("create_node_action_request")).toBe(true);
  for (const command of [
    "list_node_action_requests",
    "preview_agents_md_update",
    "resolve_node_action_request",
  ]) {
    expect(grantAdmits(command)).toBe(false);
    const invoke = mock(async <T>() => "reviewed" as T);
    const args = { requestId: "from-leaf" };
    const result = await routeToNode({
      nodeId: "bk_leaf" as never,
      command,
      args,
      link: { connected: true, invoke: invoke as never },
      outcomes: new NodeOutcomeLedger(),
    });
    expect(result).toEqual({ outcome: "ok", result: "reviewed" });
    expect(invoke).toHaveBeenCalledWith(command, args);
  }
});

test("a lost AGENTS.md preview is a failed read, while a lost decision is recorded", async () => {
  const outcomes = new NodeOutcomeLedger();
  const link = {
    connected: true,
    invoke: async <T>(): Promise<T> => {
      throw new NodeOutcomeUnknownError("connection lost");
    },
  };
  const route = (command: string) =>
    routeToNode({ nodeId: "bk_leaf" as never, link, command, args: {}, outcomes });
  await expect(route("preview_agents_md_update")).rejects.toThrow("connection lost");
  expect(outcomes.list()).toEqual([]);
  expect(await route("resolve_node_action_request")).toMatchObject({ outcome: "unknown" });
  expect(outcomes.list().map((entry) => entry.command)).toEqual(["resolve_node_action_request"]);
});
