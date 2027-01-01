import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import type { BackendId } from "@orkestrator/protocol/federation";
import { listAgentAccounts } from "@/lib/backend/agent-accounts";
import { getMcpManagementSnapshot } from "@/lib/backend/mcp-management";
import { getWindowScope, resetWindowScopeForTests } from "@/lib/node-scope/app-window-scope";
import { invokeInScope } from "@/lib/node-scope/scope-transport";
import { markScopeResyncing, scopeSnapshotSync } from "@/lib/node-scope/snapshot-sync";
import { invoke } from "@/lib/native/backend";
import { FakeNodeClient } from "@/test/render-in-node-scope";
import { machineInvoke } from "@/components/settings/machines/machine-access";
import { GRAPHS_COMMANDS } from "@orkestrator/protocol/contract/domains/graphs";
import { MCP_COMMANDS } from "@orkestrator/protocol/contract/domains/mcp";
import { WEB_ANNOTATIONS_COMMANDS } from "@orkestrator/protocol/contract/domains/web-annotations";
import {
  hydratedMachineScope,
  invokeOnMachine,
  isWorkspaceGrantCommand,
  LAZY_MACHINE_DOMAINS,
} from "./machine-scope";
import { portalStore } from "./portal-store";

const invokeMock = invoke as unknown as ReturnType<typeof mock>;
const LEAF = "bk_leaf" as BackendId;
const accounts = { platforms: [], accounts: [] };
const initialPortal = portalStore.getState();

/** The command scope's answer: another node's commands come back through `invoke_on_node`. */
function routed(result: unknown) {
  invokeMock.mockImplementation(async (command: string) =>
    command === "invoke_on_node" ? { outcome: "ok", result } : undefined,
  );
}

function routedCommands(): string[] {
  return invokeMock.mock.calls
    .filter(([command]) => command === "invoke_on_node")
    .map(([, args]) => (args as { command: string }).command);
}

/** A warm or live scope for the leaf, open in the app window (as an in-tree node's is). */
function openLeaf() {
  const client = new FakeNodeClient({
    nodeId: LEAF,
    invoke: {
      list_agent_accounts: accounts,
      get_mcp_management_snapshot: { targetId: "backend", servers: [] },
      get_backend_profile: { name: "Leaf" },
      set_active_agent_account: {},
    },
  });
  const scope = getWindowScope().open({ role: "leaf", client });
  return { client, scope };
}

beforeEach(() => {
  resetWindowScopeForTests();
  invokeMock.mockReset();
  invokeMock.mockResolvedValue(undefined);
});

afterEach(() => {
  resetWindowScopeForTests();
  invokeMock.mockReset();
  invokeMock.mockResolvedValue(undefined);
  portalStore.store.setState(initialPortal);
});

describe("machineInvoke per tier (plan item 5004)", () => {
  test("a summary-tier node (no scope) is asked through the command scope with invoke_on_node", async () => {
    routed(accounts);
    expect(hydratedMachineScope(LEAF)).toBeNull();
    expect(await listAgentAccounts(LEAF)).toEqual(accounts as never);
    expect(routedCommands()).toEqual(["list_agent_accounts"]);
    expect(invokeMock.mock.calls[0]?.[1]).toMatchObject({ nodeId: LEAF, args: {} });
  });

  test("a live node's agent accounts and MCP are read on its own scope", async () => {
    const { client, scope } = openLeaf();
    expect(hydratedMachineScope(LEAF)).toBe(scope);
    expect(await listAgentAccounts(LEAF)).toEqual(accounts as never);
    await getMcpManagementSnapshot("backend", LEAF);
    expect(client.calls("list_agent_accounts")).toHaveLength(1);
    expect(client.calls("get_mcp_management_snapshot")[0]?.args).toEqual({ targetId: "backend" });
    expect(routedCommands()).toEqual([]);
  });

  test("a warm node is called on its scope too", async () => {
    const { client, scope } = openLeaf();
    scope.setTier("warm");
    await invokeOnMachine(LEAF, "list_agent_accounts", {});
    expect(client.calls("list_agent_accounts")).toHaveLength(1);
    expect(routedCommands()).toEqual([]);
  });

  for (const tier of ["summary", "suspended"] as const) {
    test(`a ${tier} scope goes back to invoke_on_node`, async () => {
      const { client, scope } = openLeaf();
      scope.setTier(tier);
      routed(accounts);
      expect(hydratedMachineScope(LEAF)).toBeNull();
      await listAgentAccounts(LEAF);
      expect(client.calls("list_agent_accounts")).toHaveLength(0);
      expect(routedCommands()).toEqual(["list_agent_accounts"]);
    });
  }

  test("the route is chosen per call: a scope disposed between calls is not used", async () => {
    const { client, scope } = openLeaf();
    await invokeOnMachine(LEAF, "list_agent_accounts", {});
    scope.dispose();
    routed(accounts);
    await invokeOnMachine(LEAF, "list_agent_accounts", {});
    expect(client.calls("list_agent_accounts")).toHaveLength(1);
    expect(routedCommands()).toEqual(["list_agent_accounts"]);
  });

  test("a command a workspace grant refuses keeps the command scope route on a live node", async () => {
    const { client } = openLeaf();
    expect(isWorkspaceGrantCommand("list_agent_accounts")).toBe(true);
    expect(isWorkspaceGrantCommand("update_backend_profile")).toBe(false);
    expect(isWorkspaceGrantCommand("request_host_update")).toBe(false);
    expect(isWorkspaceGrantCommand("not_a_defined_command")).toBe(false);
    routed({});
    await invokeOnMachine(LEAF, "update_backend_profile", { name: "Leaf" });
    await invokeOnMachine(LEAF, "not_a_defined_command", {});
    expect(client.invocations).toEqual([]);
    expect(routedCommands()).toEqual(["update_backend_profile", "not_a_defined_command"]);
  });

  // Plan item 2003: the graphs, web-annotations and MCP definitions load with
  // the first call that needs them, so a command outside their patterns must be
  // answerable without them, and every command of theirs must match its own.
  test("every lazily loaded machine domain's commands match its pattern", () => {
    const [graphs, webAnnotations, mcp] = LAZY_MACHINE_DOMAINS;
    expect(GRAPHS_COMMANDS.filter(({ name }) => !graphs.names.test(name))).toEqual([]);
    expect(WEB_ANNOTATIONS_COMMANDS.filter(({ name }) => !webAnnotations.names.test(name))).toEqual(
      [],
    );
    expect(MCP_COMMANDS.filter(({ name }) => !mcp.names.test(name))).toEqual([]);
  });

  test("another domain's MCP command is answered without loading the MCP definitions", () => {
    for (const command of [
      "get_control_mcp_settings",
      "rotate_control_mcp_token",
      "create_control_mcp_credential",
      "perform_native_agent_mcp_action",
    ]) {
      expect(isWorkspaceGrantCommand(command)).toBe(false);
    }
  });

  test("a lazy domain's workspace command reaches the scope once its definitions load", async () => {
    const { client } = openLeaf();
    client.respond("graph_runs_list", { runs: [] });
    expect(await isWorkspaceGrantCommand("graph_runs_list")).toBe(true);
    expect(await isWorkspaceGrantCommand("graph_not_a_defined_command")).toBe(false);
    // Loaded now: answered in the same tick, like the eager domains.
    expect(isWorkspaceGrantCommand("graph_runs_list")).toBe(true);
    await invokeOnMachine(LEAF, "graph_runs_list", {});
    expect(client.calls("graph_runs_list")).toHaveLength(1);
  });

  test.each([0, 1, 2] as const)(
    "routing one lazy domain survives a failed loader for domain %i",
    async (failingIndex) => {
      const commands = [GRAPHS_COMMANDS, WEB_ANNOTATIONS_COMMANDS, MCP_COMMANDS] as const;
      const failingDomain = LAZY_MACHINE_DOMAINS[failingIndex];
      const otherIndex = failingIndex === 0 ? 1 : 0;
      const otherDomain = LAZY_MACHINE_DOMAINS[otherIndex];
      const command = commands[failingIndex].find(({ access }) => access === "workspace")!.name;
      const otherCommand = commands[otherIndex].find(({ access }) => access === "workspace")!.name;
      const error = new Error("Contract chunk unavailable");
      const unavailable = Promise.withResolvers<never>();
      const failingLoader = spyOn(failingDomain, "load").mockImplementationOnce(
        () => unavailable.promise,
      );
      const otherLoader = spyOn(otherDomain, "load");
      const { client } = openLeaf();
      client.respond(command, "retried on leaf");
      client.respond(otherCommand, "routed on leaf");
      try {
        const failed = invokeOnMachine(LEAF, command).catch((reason: unknown) => reason);
        const routedOther = invokeOnMachine(LEAF, otherCommand).catch((reason: unknown) => reason);
        unavailable.reject(error);
        expect(await failed).toBe(error);
        expect(await routedOther).toBe("routed on leaf");
        expect(client.calls(command)).toHaveLength(0);
        expect(client.calls(otherCommand)).toHaveLength(1);
        expect(await invokeOnMachine(LEAF, command)).toBe("retried on leaf");
        expect(failingLoader).toHaveBeenCalledTimes(2);
        expect(otherLoader).toHaveBeenCalledTimes(1);
        expect(routedCommands()).toEqual([]);
      } finally {
        failingLoader.mockRestore();
        otherLoader.mockRestore();
      }
    },
  );

  test("open_environment bypasses the scope mutation gate and preserves primed reads and summaries", async () => {
    const { client, scope } = openLeaf();
    const seed = { layout: null, focusedTabId: null, focused: { kind: "none" } };
    client.respond("open_environment", seed);
    markScopeResyncing(scope, 1);
    scope.prefetched.prime([{ command: "get_projects", args: {}, snapshot: ["primed"] }]);
    const schedule = spyOn(portalStore, "scheduleRefresh").mockImplementation(() => {});
    try {
      expect(await invokeInScope(scope, "open_environment", { environmentId: "env" })).toEqual(
        seed,
      );
      expect(client.calls("open_environment")).toHaveLength(1);
      expect(scopeSnapshotSync(scope).get().state).toBe("resyncing");
      expect(scope.prefetched.read("get_projects", {})).toEqual({ found: true, value: ["primed"] });
      expect(schedule).not.toHaveBeenCalled();

      // The summary-tier route also uses the portal's read classification.
      scope.setTier("summary");
      routed(seed);
      expect(await invokeOnMachine(LEAF, "open_environment", { environmentId: "env" })).toEqual(
        seed,
      );
      expect(routedCommands()).toEqual(["open_environment"]);
      expect(schedule).not.toHaveBeenCalled();
    } finally {
      schedule.mockRestore();
    }
  });

  test("a write on a scope refreshes the portal's summaries, a read does not", async () => {
    openLeaf();
    const schedule = mock(() => undefined);
    const original = portalStore.scheduleRefresh;
    portalStore.scheduleRefresh = schedule;
    try {
      await invokeOnMachine(LEAF, "list_agent_accounts", {});
      expect(schedule).not.toHaveBeenCalled();
      await invokeOnMachine(LEAF, "set_active_agent_account", {
        platform: "claude",
        accountId: "work",
      });
      expect(schedule).toHaveBeenCalledTimes(1);
      expect(schedule).toHaveBeenCalledWith(LEAF);
    } finally {
      portalStore.scheduleRefresh = original;
    }
  });

  test("Settings' machine call follows the same route", async () => {
    const { client } = openLeaf();
    const call = machineInvoke({ role: "node", nodeId: LEAF })!;
    await call("get_backend_profile");
    expect(client.calls("get_backend_profile")).toHaveLength(1);
    // The command node itself is the command scope's own command.
    await machineInvoke({ role: "self", nodeId: null })!("get_backend_profile");
    expect(invokeMock).toHaveBeenCalledWith("get_backend_profile", {});
  });
});
