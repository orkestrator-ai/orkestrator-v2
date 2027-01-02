import { beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { StorageService } from "../storage/service.js";
import { registerKanbanCommands } from "../commands/registry-kanban.js";
import { registrarFrom } from "../commands/registry-contracts.js";
import type { CommandHandler } from "../commands/context.js";
import { missingEnvironmentMessage } from "../missing-environment.js";
import { type ControlMcpServer, readControlMcpDescriptor } from "./server.js";
import { coordinatorRoleCapabilities } from "./tools.js";
import {
  COORDINATOR_ENVIRONMENT_CHOICE_RULE,
  COORDINATOR_PR_RULE,
  COORDINATOR_VALIDATION_RULE,
  COORDINATOR_CHECK_EVIDENCE_RULE,
} from "@orkestrator/protocol/coordinator";
import { rpc, useControlMcpServerHarness } from "./server-test-support.js";

/**
 * Tool listing and instructions, and the project, environment, tab, ticket and
 * node tools in `tools.ts`.
 * The shared server and invoker are in `server-test-support.ts`.
 */
describe("Orkestrator control MCP server", () => {
  const harness = useControlMcpServerHarness();
  const { invocations, overrides, coordinatorCredential } = harness;
  let server: ControlMcpServer;
  beforeEach(() => {
    server = harness.server;
  });

  test("a coordinator requests one mixed-machine deletion with a validated target list", async () => {
    const { url, token } = coordinatorCredential(["environments"]);
    overrides.set("get_node_status", () => ({ mode: "command", nodeId: "desk" }));
    overrides.set("create_node_action_request", () => ({ requestId: "req-1", state: "pending" }));
    const targets = [
      { nodeId: "desk", environmentId: "same" },
      { nodeId: "leaf", environmentId: "same" },
    ];
    const name = "request_environment_deletion";
    const reason = "Remove both workers";
    const call = (args: Record<string, unknown>) =>
      rpc(url, token, "tools/call", { name, arguments: { reason, ...args } });
    for (const args of [
      {},
      { targets: [] },
      { targets: [targets[0]] },
      { targets, ...targets[0] },
      { targets: Array(65).fill(targets[0]) },
    ]) {
      expect((await call(args)).body.result?.isError).toBe(true);
    }
    const first = (await call({ targets })).body.result!.structuredContent!;
    expect(first).toMatchObject({ state: "pending" });
    expect(first.note).toContain("One message will report");
    const created = invocations.filter((c) => c.command === "create_node_action_request");
    expect(created).toEqual([
      {
        command: "create_node_action_request",
        args: {
          kind: "delete-environments",
          requestId: expect.stringMatching(/^delete-environments:[0-9a-f]{64}$/),
          targets,
          reason,
          requestedBy: {
            projectId: "project-1",
            coordinatorEnvironmentId: "coordinator:coordinator-1:conversation-1",
            coordinatorTabId: "coordinator-tab",
          },
        },
      },
    ]);
    // The returned key names the same stored request on a retry.
    await call({ targets, requestId: first.requestId });
    const retried = invocations.filter((c) => c.command === "create_node_action_request");
    expect(retried[1]?.args?.requestId).toBe(created[0]!.args!.requestId);
    expect(
      invocations.some(
        (c) => c.command === "delete_environment" || c.command === "resolve_node_action_request",
      ),
    ).toBe(false);
  });

  test("with agent messaging off a deletion batch says how to read its outcome", async () => {
    const { url, token } = coordinatorCredential(["environments"]);
    overrides.set("get_node_status", () => ({ mode: "command", nodeId: "desk" }));
    overrides.set("get_config", () => ({ global: { agentMessaging: { enabled: false } } }));
    let stored: Record<string, unknown> = { state: "pending" };
    overrides.set("create_node_action_request", () => stored);
    const args = {
      reason: "Remove both workers",
      requestId: "batch-1",
      targets: [
        { nodeId: "desk", environmentId: "a" },
        { nodeId: "leaf", environmentId: "b" },
      ],
    };
    const call = async () =>
      (
        await rpc(url, token, "tools/call", {
          name: "request_environment_deletion",
          arguments: args,
        })
      ).body.result!.structuredContent!;
    const pending = await call();
    expect(pending).toMatchObject({ requestId: "batch-1", state: "pending" });
    expect(pending.note).toContain("Agent messaging is off");
    expect(pending.note).toContain('requestId "batch-1"');
    const deletions = [
      { nodeId: "desk", environmentId: "a", status: "deleted" },
      { nodeId: "leaf", environmentId: "b", status: "failed", reason: "Machine unavailable." },
    ];
    stored = {
      state: "failed",
      result: { code: "deletion-failed", message: "Deleted 1 of 2.", deletions },
    };
    expect(await call()).toMatchObject({
      requestId: "batch-1",
      state: "failed",
      result: { code: "deletion-failed", deletions },
    });
    stored = {
      state: "rejected",
      result: { code: "rejected", message: "The user rejected this request." },
    };
    expect(await call()).toMatchObject({ state: "rejected", result: { code: "rejected" } });
  });

  test("a coordinator's environment and tab reads carry a link to copy; an operator's do not", async () => {
    overrides.set("get_node_status", () => ({ mode: "command", nodeId: "bk_desk" }));
    const { url, token } = coordinatorCredential(["environments"]);
    const call = async (credential: string, name: string, args: Record<string, unknown> = {}) =>
      (await rpc(url, credential, "tools/call", { name, arguments: args })).body.result!;
    const listed = await call(token, "list_environments");
    const rows = listed.structuredContent!.environments as Array<Record<string, unknown>>;
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows)
      expect(row.environmentLink).toBe(`orkestrator-environment://bk_desk/${row.id as string}`);
    const environmentId = rows[0]!.id as string;
    const read = await call(token, "get_environment", { environmentId });
    expect(read.structuredContent!.environment).toMatchObject({
      environmentLink: `orkestrator-environment://bk_desk/${environmentId}`,
    });

    const descriptor = await readControlMcpDescriptor(server.getInfo()!.descriptorFile);
    const plain = await call(descriptor.token, "list_environments");
    expect(JSON.stringify(plain)).not.toContain("orkestrator-environment:");
  });

  test("keeps the original operator tools first without leaking project paths", async () => {
    const descriptor = await readControlMcpDescriptor(server.getInfo()!.descriptorFile);
    const listed = await rpc(descriptor.url, descriptor.token, "tools/list");
    expect(listed.response.status).toBe(200);
    // The full profile lists the original tools first; the voice core, the
    // gateway and the direct tools follow (voice.test.ts).
    expect(listed.body.result?.tools?.map(({ name }) => name).slice(0, 21)).toEqual([
      "list_projects",
      "get_launch_options",
      "list_environments",
      "get_environment",
      "list_tabs",
      "list_agents",
      "get_tab_state",
      "get_tab_transcript",
      "list_tickets",
      "get_ticket",
      "create_ticket",
      "update_ticket",
      "add_ticket_comment",
      "list_ticket_labels",
      "create_ticket_label",
      "set_ticket_label",
      "launch_environment",
      "launch_job",
      "send_prompt_to_tab",
      "list_mailboxes",
      "send_message",
    ]);
    for (const name of ["launch_environment", "launch_job", "send_prompt_to_tab"]) {
      expect(
        listed.body.result?.tools?.find((tool) => tool.name === name)?.annotations,
      ).toMatchObject({
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      });
    }

    const coordinator = coordinatorCredential(["discovery"]);
    const projects = await rpc(coordinator.url, coordinator.token, "tools/call", {
      name: "list_projects",
      arguments: {},
    });
    expect(projects.body.result?.structuredContent).toEqual({
      projects: [
        {
          id: "project-1",
          name: "Orkestrator",
          hasLocalCheckout: true,
        },
      ],
      total: 1,
    });
    expect(JSON.stringify(projects.body.result?.structuredContent)).not.toContain("/private");
    expect(JSON.stringify(projects.body.result?.structuredContent)).not.toContain("git@");
  });

  test.each(["main", "side"] as const)(
    "PR instructions are gated for the %s coordinator",
    async (role) => {
      const descriptor = coordinatorCredential(coordinatorRoleCapabilities(role));
      const initialized = await rpc(descriptor.url, descriptor.token, "initialize", {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "test", version: "1" },
      });
      expect(initialized.body.error).toBeUndefined();
      const instructions =
        (initialized.body.result as { instructions?: string })?.instructions ?? "";
      expect(instructions.length).toBeGreaterThan(0);
      expect(instructions.includes(COORDINATOR_ENVIRONMENT_CHOICE_RULE)).toBe(role === "main");
      expect(instructions.includes(COORDINATOR_PR_RULE)).toBe(role === "main");
      expect(instructions.includes(COORDINATOR_VALIDATION_RULE)).toBe(role === "main");
      expect(instructions.includes(COORDINATOR_CHECK_EVIDENCE_RULE)).toBe(role === "main");
    },
  );

  test("a coordinator's tools act on another node's copy of the project when given its nodeId", async () => {
    const layout = {
      activePaneId: "pane-1",
      root: {
        kind: "leaf",
        id: "pane-1",
        activeTabId: "startup-agent",
        tabs: [
          { id: "startup-agent", type: "agent-native", nativeAgentData: { platform: "codex" } },
        ],
      },
    };
    const routed: Array<{ command: string; args: Record<string, unknown>; requestKey?: unknown }> =
      [];
    overrides.set("get_project_coordinator", () => ({
      workspace: {
        id: "coordinator-1",
        lifecycleState: "ready",
        conversations: [
          { id: "conversation-1", tabId: "coord-tab", mailboxIncarnationId: "incarnation-1" },
        ],
      },
    }));
    overrides.set("get_node_status", () => ({
      nodeId: "bk_self",
      mode: "command",
      controllers: [],
    }));
    overrides.set("get_node_summaries", () => ({
      selfId: "bk_self",
      nodes: [
        {
          nodeId: "bk_leaf",
          available: true,
          view: { displayName: "Build box", connection: { state: "connected" } },
          projects: [
            {
              ref: { backendId: "bk_leaf", projectId: "p-leaf" },
              repositoryHint: "example.invalid/secret/repo",
            },
          ],
          environments: [],
        },
      ],
    }));
    let remoteDefault = "codex";
    overrides.set("invoke_on_node", (args) => {
      const inner = {
        command: String(args.command),
        args: args.args as Record<string, unknown>,
        requestKey: args.requestKey,
      };
      routed.push(inner);
      const answers: Record<string, unknown> = {
        get_environment: { id: inner.args.environmentId, projectId: "p-leaf", status: "running" },
        get_pane_layout: layout,
        get_native_agent_projection: {
          messages: [{ id: "m1", role: "assistant", content: "Done on the leaf." }],
        },
        dispatch_native_agent_intent: { outcome: "accepted" },
        verify_project_launch_base: { contained: true },
        // The node's own launch options.
        get_project: { id: "p-leaf", name: "Orkestrator" },
        get_config: {
          global: {
            enabledAgentPlatforms: ["codex", "claude"],
            agentSettings: { defaultAgent: remoteDefault },
            agentMessaging: { enabled: true },
          },
        },
        get_native_agent_model_catalog: [
          {
            id: "gpt-5.6-codex",
            name: "GPT-5.6 Codex",
            platform: "codex",
            reasoning: [{ id: "high", name: "High" }],
          },
        ],
        get_agent_model_catalog_cache: { schemaVersion: 1 },
        get_repository_config: {},
        get_environment_snapshots: [],
      };
      return { outcome: "ok", result: answers[inner.command] ?? null };
    });
    overrides.set("assert_coordinator_node_delegation_available", () => ({ available: true }));
    overrides.set("open_coordinator_node_delegation", () => ({ opened: true }));
    overrides.set("launch_coordinator_node_environment", () => ({
      environment: { id: "leaf-new", status: "creating" },
      coordinatorDelegationOpened: true,
    }));
    overrides.set("send_coordinator_node_mail", (args) => ({
      nodeId: args.nodeId,
      toEnvironmentId: args.toEnvironmentId,
      coordinatorDelegationOpened: true,
    }));
    overrides.set("get_agent_mail_message", () => ({
      id: "msg-1",
      from: {
        kind: "node",
        nodeId: "bk_leaf",
        nodeName: "Build box",
        role: "agent",
        projectId: "project-1",
        environmentId: "leaf-env",
        tabId: "startup-agent",
        title: null,
      },
    }));
    const credential = server.issueCoordinatorCredential({
      role: "coordinator",
      projectId: "project-1",
      coordinatorId: "coordinator-1",
      conversationId: "conversation-1",
      mailboxIncarnationId: "incarnation-1",
      capabilities: ["environments", "jobs", "mail", "discovery"],
    });
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await rpc(credential.url, credential.token, "tools/call", {
        name,
        arguments: args,
      });
      if (result.body.result?.isError) throw new Error(JSON.stringify(result.body.result));
      return result.body.result!.structuredContent!;
    };

    const transcript = await call("get_tab_transcript", {
      environmentId: "leaf-env",
      tabId: "startup-agent",
      nodeId: "bk_leaf",
    });
    expect(transcript).toMatchObject({ nodeId: "bk_leaf", node: "Build box", agent: "codex" });
    expect(JSON.stringify(transcript.messages)).toContain("Done on the leaf.");

    const prompted = await call("send_prompt_to_tab", {
      requestId: "prompt-remote",
      environmentId: "leaf-env",
      tabId: "startup-agent",
      prompt: "Run the tests.",
      nodeId: "bk_leaf",
    });
    expect(prompted).toMatchObject({ nodeId: "bk_leaf", delivery: "async" });
    expect(routed.find((entry) => entry.command === "dispatch_native_agent_intent")).toMatchObject({
      args: { environmentId: "leaf-env", logicalSessionKey: "env-leaf-env:startup-agent" },
      requestKey: "prompt:prompt-remote",
    });
    expect(
      invocations.find(({ command }) => command === "open_coordinator_node_delegation")?.args,
    ).toMatchObject({ nodeId: "bk_leaf", environmentId: "leaf-env", tabId: "startup-agent" });
    // The node's own dispatch never ran here.
    expect(invocations.some(({ command }) => command === "dispatch_native_agent_intent")).toBe(
      false,
    );

    const launched = await call("launch_environment", {
      requestId: "launch-remote",
      projectId: "project-1",
      agent: "codex",
      prompt: "Fix it.",
      baseBranch: "main",
      baseCommit: "a".repeat(40),
      nodeId: "bk_leaf",
    });
    expect(launched).toMatchObject({ environmentId: "leaf-new", nodeId: "bk_leaf" });
    expect(routed.find((entry) => entry.command === "verify_project_launch_base")?.args).toEqual({
      projectId: "p-leaf",
      branch: "main",
      commit: "a".repeat(40),
    });
    expect(
      invocations.find(({ command }) => command === "launch_coordinator_node_environment")?.args,
    ).toMatchObject({ nodeId: "bk_leaf", requestId: "launch-remote" });

    remoteDefault = "claude";
    const saved = {
      id: "leaf-new",
      projectId: "p-leaf",
      agentSettings: { defaultAgent: "codex" },
      startupAgentSession: { agent: "codex", model: "original-model", reasoningEffort: "high" },
    };
    overrides.set("get_coordinator_node_launch_environment", () => saved);
    overrides.set("launch_coordinator_node_environment", () => ({
      environment: saved,
      replayed: true,
    }));
    const replay = await call("launch_environment", {
      requestId: "launch-remote",
      projectId: "project-1",
      prompt: "Fix it.",
      baseBranch: "main",
      baseCommit: "a".repeat(40),
      nodeId: "bk_leaf",
    });
    expect(replay).toMatchObject({
      replayed: true,
      selection: { agent: "codex", model: "original-model", reasoning: "high" },
    });

    // A reply to an agent on another node goes back across the node link.
    await call("send_message", {
      requestId: "reply-remote",
      toEnvironmentId: "coordinator",
      replyToMessageId: "msg-1",
      body: "Thanks; now lint.",
    });
    expect(
      invocations.find(({ command }) => command === "send_coordinator_node_mail")?.args,
    ).toMatchObject({
      nodeId: "bk_leaf",
      toEnvironmentId: "leaf-env",
      toTabId: "startup-agent",
      body: "Thanks; now lint.",
    });

    // This node's own ID is this node.
    overrides.set("get_pane_layout", () => layout);
    routed.length = 0;
    await call("list_tabs", { environmentId: "env-1", nodeId: "bk_self" });
    expect(routed).toEqual([]);
  });

  test("an environment deleted during a coordinator's read gets the shared answer", async () => {
    const { url, token } = coordinatorCredential(coordinatorRoleCapabilities("main"));
    const layout = {
      activePaneId: "pane-1",
      root: {
        kind: "leaf",
        id: "pane-1",
        activeTabId: "terminal-1",
        tabs: [{ id: "terminal-1", type: "plain" }],
      },
    };
    // Each read checks the scope first; `last` is the tool's own read after that.
    for (const [name, last] of [
      ["get_environment", 2],
      ["list_tabs", 3],
      ["get_tab_state", 3],
      ["get_tab_transcript", 3],
    ] as const) {
      overrides.set("get_pane_layout", () => (name === "list_tabs" ? null : layout));
      for (let present = 0; present < last; present += 1) {
        let reads = 0;
        overrides.set("get_environment", () => {
          reads += 1;
          return reads > present ? null : { id: "env-1", projectId: "project-1" };
        });
        const { body } = await rpc(url, token, "tools/call", {
          name,
          arguments: {
            environmentId: "env-1",
            ...(name.startsWith("get_tab") ? { tabId: "terminal-1" } : {}),
          },
        });
        expect(body.result?.isError).toBe(true);
        expect(JSON.stringify(body.result)).toContain(missingEnvironmentMessage("env-1"));
      }
    }
  });

  test("only a coordinator may name a node", async () => {
    const descriptor = await readControlMcpDescriptor(server.getInfo()!.descriptorFile);
    const result = await rpc(descriptor.url, descriptor.token, "tools/call", {
      name: "list_tabs",
      arguments: { environmentId: "env-1", nodeId: "bk_leaf" },
    });
    expect(result.body.result?.isError).toBe(true);
    expect(invocations.some(({ command }) => command === "invoke_on_node")).toBe(false);
  });

  test("routes prompts only to native tabs with their durable logical session key", async () => {
    overrides.set("get_pane_layout", () => ({
      activePaneId: "pane-1",
      root: {
        kind: "leaf",
        id: "pane-1",
        activeTabId: "native-1",
        tabs: [
          {
            id: "native-1",
            type: "agent-native",
            nativeAgentData: { platform: "codex" },
          },
        ],
      },
    }));
    overrides.set("dispatch_native_agent_intent", () => ({ outcome: "accepted" }));
    const descriptor = coordinatorCredential(["discovery", "jobs"]);
    // The user's own turn, so the prompt goes as written; a mail turn's frame
    // is covered in coordinator/delegated-prompt-origin.test.ts.
    overrides.set("get_project_coordinator", () => ({
      workspace: {
        id: "coordinator-1",
        lifecycleState: "ready",
        conversations: [
          {
            id: "conversation-1",
            tabId: "coordinator-tab",
            mailboxIncarnationId: "incarnation-1",
            lastTurnOrigin: "user",
          },
        ],
      },
    }));
    const sent = await rpc(descriptor.url, descriptor.token, "tools/call", {
      name: "send_prompt_to_tab",
      arguments: {
        requestId: "prompt-request-1",
        environmentId: "env-1",
        tabId: "native-1",
        prompt: "Continue.",
        conversationMode: "build",
      },
    });

    expect(sent.body.result?.isError).not.toBe(true);
    expect(
      invocations.find(({ command }) => command === "open_coordinator_delegation")?.args,
    ).toMatchObject({ request: { summary: "Continue.", agent: "codex" } });
    expect(
      invocations.find(({ command }) => command === "dispatch_native_agent_intent")?.args,
    ).toEqual({
      environmentId: "env-1",
      agent: "codex",
      logicalSessionKey: "env-env-1:native-1",
      requestId: "prompt-request-1",
      prompt: "Continue.",
      mode: "build",
    });

    overrides.set("get_pane_layout", () => ({
      activePaneId: "pane-1",
      root: {
        kind: "leaf",
        id: "pane-1",
        activeTabId: "terminal-1",
        tabs: [{ id: "terminal-1", type: "plain" }],
      },
    }));
    const rejected = await rpc(descriptor.url, descriptor.token, "tools/call", {
      name: "send_prompt_to_tab",
      arguments: {
        requestId: "prompt-request-2",
        environmentId: "env-1",
        tabId: "terminal-1",
        prompt: "Do not send.",
      },
    });
    expect(rejected.body.result?.isError).toBe(true);
  });

  test("bounds native transcripts and reports terminal truncation after ANSI stripping", async () => {
    const nativeLayout = {
      activePaneId: "pane-1",
      root: {
        kind: "leaf",
        id: "pane-1",
        activeTabId: "native-1",
        tabs: [
          {
            id: "native-1",
            type: "agent-native",
            nativeAgentData: { platform: "codex" },
          },
        ],
      },
    };
    overrides.set("get_pane_layout", () => nativeLayout);
    overrides.set("get_native_agent_projection", ({ messageLimit }) => ({
      state: "idle",
      revision: 7,
      generation: "generation-1",
      messageWindow: { total: 120 },
      messages: Array.from({ length: messageLimit === 1 ? 1 : 120 }, (_, index) => ({
        id: `message-${index}`,
        role: index % 2 === 0 ? "user" : "assistant",
        content: "x".repeat(index === 119 ? 120_000 : 20_000),
        parts: Array.from({ length: 120 }, () => ({ type: "text" })),
      })),
    }));
    const descriptor = await readControlMcpDescriptor(server.getInfo()!.descriptorFile);
    const state = await rpc(descriptor.url, descriptor.token, "tools/call", {
      name: "get_tab_state",
      arguments: { environmentId: "env-1", tabId: "native-1" },
    });
    expect(state.body.result?.structuredContent).toMatchObject({
      environmentId: "env-1",
      tabId: "native-1",
      agent: "codex",
      state: { state: "idle", revision: 7 },
    });

    const transcript = await rpc(descriptor.url, descriptor.token, "tools/call", {
      name: "get_tab_transcript",
      arguments: { environmentId: "env-1", tabId: "native-1", limit: 100 },
    });
    const compact = transcript.body.result?.structuredContent as {
      messages: Array<{ id: string; content: string; parts: unknown[] }>;
      truncated: boolean;
    };
    expect(compact.truncated).toBe(true);
    expect(compact.messages.length).toBeLessThan(100);
    expect(compact.messages.at(-1)?.id).toBe("message-119");
    expect(compact.messages.at(-1)?.content).toHaveLength(100_000);
    expect(compact.messages.every((message) => message.parts.length <= 100)).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(compact.messages), "utf8")).toBeLessThanOrEqual(
      1024 * 1024,
    );

    overrides.set("get_pane_layout", () => ({
      activePaneId: "pane-1",
      root: {
        kind: "leaf",
        id: "pane-1",
        activeTabId: "terminal-1",
        tabs: [{ id: "terminal-1", type: "plain" }],
      },
    }));
    overrides.set("get_terminal_output_snapshot", () => ({
      output: `${"\x1b[31m".repeat(60_000)}visible`,
      truncated: false,
      revision: 3,
    }));
    overrides.set("get_terminal_session", () => ({ status: "running" }));
    const terminalState = await rpc(descriptor.url, descriptor.token, "tools/call", {
      name: "get_tab_state",
      arguments: { environmentId: "env-1", tabId: "terminal-1" },
    });
    expect(terminalState.body.result?.structuredContent).toMatchObject({
      tabId: "terminal-1",
      state: { status: "running" },
    });
    const terminal = await rpc(descriptor.url, descriptor.token, "tools/call", {
      name: "get_tab_transcript",
      arguments: { environmentId: "env-1", tabId: "terminal-1" },
    });
    expect(terminal.body.result?.structuredContent).toMatchObject({
      kind: "terminal-output",
      output: "visible",
      truncated: false,
      revision: 3,
    });
    expect(
      invocations.find(({ command }) => command === "get_terminal_output_snapshot")?.args,
    ).toEqual({ sessionId: "local-env-1:terminal-1" });

    overrides.set("get_environment", () => ({
      id: "env-1",
      projectId: "project-1",
      environmentType: "containerized",
      containerId: "container-1",
    }));
    await rpc(descriptor.url, descriptor.token, "tools/call", {
      name: "get_tab_transcript",
      arguments: { environmentId: "env-1", tabId: "terminal-1" },
    });
    expect(
      invocations.filter(({ command }) => command === "get_terminal_output_snapshot").at(-1)?.args,
    ).toEqual({ sessionId: "container-1:terminal-1" });

    overrides.set("get_pane_layout", () => ({
      activePaneId: "pane-1",
      root: {
        kind: "leaf",
        id: "pane-1",
        activeTabId: "browser-1",
        tabs: [{ id: "browser-1", type: "browser" }],
      },
    }));
    const persisted = await rpc(descriptor.url, descriptor.token, "tools/call", {
      name: "get_tab_state",
      arguments: { environmentId: "env-1", tabId: "browser-1" },
    });
    expect(persisted.body.result?.structuredContent).toMatchObject({
      tabId: "browser-1",
      state: { kind: "persisted" },
    });
    const unavailable = await rpc(descriptor.url, descriptor.token, "tools/call", {
      name: "get_tab_transcript",
      arguments: { environmentId: "env-1", tabId: "browser-1" },
    });
    expect(unavailable.body.result?.isError).toBe(true);
  });

  test("returns connecting and an empty transcript before a native projection exists", async () => {
    overrides.set("get_pane_layout", () => ({
      activePaneId: "pane-1",
      root: {
        kind: "leaf",
        id: "pane-1",
        activeTabId: "native-1",
        tabs: [
          {
            id: "native-1",
            type: "agent-native",
            nativeAgentData: { platform: "codex" },
          },
        ],
      },
    }));
    overrides.set("get_native_agent_projection", () => null);
    const descriptor = await readControlMcpDescriptor(server.getInfo()!.descriptorFile);
    const state = await rpc(descriptor.url, descriptor.token, "tools/call", {
      name: "get_tab_state",
      arguments: { environmentId: "env-1", tabId: "native-1" },
    });
    expect(state.body.result?.structuredContent).toMatchObject({
      connection: "connecting",
      agent: "codex",
    });
    const transcript = await rpc(descriptor.url, descriptor.token, "tools/call", {
      name: "get_tab_transcript",
      arguments: { environmentId: "env-1", tabId: "native-1" },
    });
    expect(transcript.body.result?.structuredContent).toMatchObject({
      agent: "codex",
      messages: [],
    });
  });

  test("coordinator credentials create, list, assign, filter and remove ticket labels", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "coordinator-labels-"));
    const storage = new StorageService(dir);
    await storage.init();
    const commands = new Map<string, CommandHandler>();
    registerKanbanCommands(
      registrarFrom((name, handler) => commands.set(name, handler)),
      {} as never,
    );
    for (const name of ["get_kanban_labels", "create_kanban_label", "set_kanban_task_label"]) {
      overrides.set(name, (args) => commands.get(name)!(args, { storage } as never));
    }
    overrides.set("get_kanban_tasks", ({ projectId }) =>
      storage.kanban.getKanbanTasks(projectId as string),
    );
    const descriptor = coordinatorCredential(["discovery", "tickets"]);
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await rpc(descriptor.url, descriptor.token, "tools/call", {
        name,
        arguments: { projectId: "project-1", ...args },
      });
      expect(result.body.error).toBeUndefined();
      return result.body.result;
    };
    try {
      expect((await call("list_ticket_labels", {}))?.structuredContent).toEqual({
        labels: [],
        total: 0,
      });
      const created = await call("create_ticket_label", {
        requestId: "label",
        name: "Needs  design",
        color: "#A855F7",
        description: "Waiting",
      });
      expect(created?.structuredContent).toMatchObject({
        label: { name: "Needs design", color: "#a855f7", description: "Waiting" },
        created: true,
      });
      const task = await storage.kanban.addKanbanTask("project-1", "Ticket", "");
      await storage.kanban.addKanbanTask("project-1", "Unlabelled", "");
      expect(
        (await call("set_ticket_label", { ticketId: task.id, name: "needs design" }))
          ?.structuredContent,
      ).toMatchObject({ ticket: { labels: ["Needs design"] } });
      for (const label of ["NEEDS DESIGN", " needs  design ", "needs\tdesign"]) {
        expect((await call("list_tickets", { label }))?.structuredContent).toMatchObject({
          total: 1,
          tickets: [{ id: task.id, labels: ["Needs design"] }],
        });
      }
      expect((await call("list_ticket_labels", {}))?.structuredContent).toMatchObject({
        labels: [{ name: "Needs design", ticketCount: 1 }],
        total: 1,
      });
      expect(
        (
          await call("set_ticket_label", {
            ticketId: task.id,
            name: "NEEDS DESIGN",
            present: false,
          })
        )?.structuredContent,
      ).toMatchObject({ ticket: { labels: [] } });
      expect(
        (await call("list_tickets", { label: "needs design" }))?.structuredContent,
      ).toMatchObject({ total: 0, tickets: [] });
      const elsewhere = await storage.kanban.addKanbanTask("project-2", "Elsewhere", "");
      expect(
        (await call("set_ticket_label", { ticketId: elsewhere.id, name: "bug" }))?.isError,
      ).toBe(true);
      expect((await storage.kanban.getKanbanTask(elsewhere.id))?.labels).toBeUndefined();
    } finally {
      storage.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("get_ticket says which commit each Verify check judged and whether the branch moved", async () => {
    const judged = `abc1234${"0".repeat(33)}`;
    const check = (commit?: string) => ({
      status: "passed",
      evidence: "bun test passes",
      checkedAt: new Date(0).toISOString(),
      source: "verify",
      ...(commit ? { commit } : {}),
    });
    const ticket = {
      id: "ticket-1",
      projectId: "project-1",
      title: "Investigate",
      description: "",
      acceptanceCriteria: "- One\n- Two",
      status: "review",
      comments: [],
      images: [],
      createdAt: new Date(0).toISOString(),
      order: 0,
      environmentId: "env-1",
      sections: {
        acceptanceCriteria: [
          { id: "ac-1", text: "One", check: check(judged) },
          { id: "ac-2", text: "Two", check: check() },
        ],
      },
    };
    overrides.set("get_kanban_tasks", () => [ticket]);
    let head: unknown = `def5678${"0".repeat(33)}`;
    overrides.set("get_environment_uncommitted_paths", ({ environmentId }) => {
      if (environmentId !== "env-1") throw new Error("Environment not found");
      if (head instanceof Error) throw head;
      return { head, paths: [] };
    });
    const descriptor = coordinatorCredential(["discovery", "tickets"]);
    const read = async () =>
      (
        await rpc(descriptor.url, descriptor.token, "tools/call", {
          name: "get_ticket",
          arguments: { projectId: "project-1", ticketId: "ticket-1" },
        })
      ).body.result?.structuredContent as { ticket: { criteria: Array<Record<string, unknown>> } };

    expect((await read()).ticket.criteria).toEqual([
      expect.objectContaining({
        id: "ac-1",
        commit: judged,
        judged: "on abc1234; the branch has moved since",
      }),
      expect.objectContaining({ id: "ac-2", judged: "commit not recorded" }),
    ]);
    head = judged;
    expect((await read()).ticket.criteria[0]).toMatchObject({ judged: "on abc1234" });
    // A deleted or unreachable environment answers without a comparison.
    head = new Error("Environment not found");
    expect((await read()).ticket.criteria[0]).toMatchObject({
      commit: judged,
      judged: "on abc1234",
    });
  });

  test("scopes ticket tools and forwards durable request IDs", async () => {
    const ticket = {
      id: "ticket-1",
      projectId: "project-1",
      title: "Investigate",
      description: "Details",
      acceptanceCriteria: "Fixed",
      status: "backlog",
      comments: [],
      images: [],
      createdAt: new Date(0).toISOString(),
      order: 0,
    };
    overrides.set("get_kanban_tasks", () => [ticket]);
    overrides.set("add_kanban_task", () => ticket);
    overrides.set("update_kanban_task", (_args) => ({ ...ticket, status: "done" }));
    overrides.set("add_kanban_comment", ({ text }) => ({
      ...ticket,
      comments: [{ id: "comment-1", text, createdAt: new Date(0).toISOString() }],
    }));
    const descriptor = coordinatorCredential(["discovery", "tickets"]);

    const listed = await rpc(descriptor.url, descriptor.token, "tools/call", {
      name: "list_tickets",
      arguments: { projectId: "project-1" },
    });
    expect(listed.body.result?.structuredContent).toMatchObject({ total: 1 });
    const fetched = await rpc(descriptor.url, descriptor.token, "tools/call", {
      name: "get_ticket",
      arguments: { projectId: "project-1", ticketId: "ticket-1" },
    });
    expect(fetched.body.result?.structuredContent).toMatchObject({
      ticket: { id: "ticket-1", description: "Details", priority: "medium" },
    });

    await rpc(descriptor.url, descriptor.token, "tools/call", {
      name: "create_ticket",
      arguments: {
        requestId: "ticket-request-1",
        projectId: "project-1",
        title: "Investigate",
        priority: "high",
      },
    });
    expect(invocations.find(({ command }) => command === "add_kanban_task")?.args).toMatchObject({
      requestId: "ticket-request-1",
      projectId: "project-1",
      priority: "high",
    });

    await rpc(descriptor.url, descriptor.token, "tools/call", {
      name: "update_ticket",
      arguments: { projectId: "project-1", ticketId: "ticket-1", status: "done" },
    });
    expect(invocations.find(({ command }) => command === "update_kanban_task")?.args).toEqual({
      taskId: "ticket-1",
      status: "done",
    });

    await rpc(descriptor.url, descriptor.token, "tools/call", {
      name: "add_ticket_comment",
      arguments: {
        requestId: "comment-request-1",
        projectId: "project-1",
        ticketId: "ticket-1",
        text: "Looks good",
      },
    });
    expect(invocations.find(({ command }) => command === "add_kanban_comment")?.args).toEqual({
      taskId: "ticket-1",
      text: "Looks good",
      projectId: "project-1",
      requestId: "comment-request-1",
    });

    await rpc(descriptor.url, descriptor.token, "tools/call", {
      name: "update_ticket",
      arguments: { projectId: "project-1", ticketId: "ticket-1", priority: "very-low" },
    });
    expect(
      invocations.filter(({ command }) => command === "update_kanban_task").at(-1)?.args,
    ).toEqual({
      taskId: "ticket-1",
      priority: "very-low",
    });
    overrides.set("get_kanban_tasks", () => []);
    const rejected = await rpc(descriptor.url, descriptor.token, "tools/call", {
      name: "update_ticket",
      arguments: { projectId: "project-2", ticketId: "ticket-1", status: "done" },
    });
    expect(rejected.body.result?.isError).toBe(true);
  });

  test("a coordinator deletes its project's tickets, but not one with work attached", async () => {
    const base = {
      projectId: "project-1",
      description: "",
      acceptanceCriteria: "",
      comments: [],
      images: [],
      createdAt: new Date(0).toISOString(),
      order: 0,
    };
    const tickets = [
      { ...base, id: "ticket-dup", title: "Duplicate", status: "backlog" },
      {
        ...base,
        id: "ticket-building",
        title: "Building",
        status: "in-progress",
        buildPipelineId: "pipeline-1",
        environmentId: "env-1",
      },
      { ...base, id: "ticket-shipped", title: "Shipped", status: "done", environmentId: "env-2" },
    ];
    overrides.set("get_kanban_tasks", ({ projectId }) => {
      if (projectId !== "project-1") throw new Error("Project not found");
      return tickets;
    });
    overrides.set("delete_idle_kanban_task", () => undefined);
    const deletes = () =>
      invocations
        .filter(({ command }) => command === "delete_idle_kanban_task")
        .map(({ args }) => args);
    const descriptor = coordinatorCredential(["discovery", "tickets"]);
    const call = (args: Record<string, unknown>) =>
      rpc(descriptor.url, descriptor.token, "tools/call", {
        name: "delete_ticket",
        arguments: args,
      });

    const listed = await rpc(descriptor.url, descriptor.token, "tools/list");
    const tool = listed.body.result?.tools?.find(({ name }) => name === "delete_ticket");
    expect(tool?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
    });

    const deleted = await call({ projectId: "project-1", ticketId: "ticket-dup" });
    expect(deleted.body.result?.isError).toBeFalsy();
    expect(deleted.body.result?.structuredContent).toEqual({
      deleted: true,
      ticket: { id: "ticket-dup", projectId: "project-1", title: "Duplicate", status: "backlog" },
    });
    expect(deletes()).toEqual([{ taskId: "ticket-dup", projectId: "project-1" }]);

    // A done ticket keeps its environment link, but nothing is working on it.
    const shipped = await call({ projectId: "project-1", ticketId: "ticket-shipped" });
    expect(shipped.body.result?.isError).toBeFalsy();
    expect(deletes()).toEqual([
      { taskId: "ticket-dup", projectId: "project-1" },
      { taskId: "ticket-shipped", projectId: "project-1" },
    ]);

    const building = await call({ projectId: "project-1", ticketId: "ticket-building" });
    expect(building.body.result?.isError).toBe(true);
    expect(JSON.stringify(building.body.result)).toContain("build pipeline pipeline-1");

    for (const [id, status, links] of [
      [
        "remote",
        "in-progress",
        { sync: { work: { nodeId: "leaf", buildPipelineId: "remote-build" } } },
      ],
      ["review", "review", { environmentId: "review-env" }],
      ["environment", "in-progress", { environmentId: "only-env" }],
      ["setup", "backlog", { buildPipelineId: "setup-build" }],
    ] as const) {
      tickets.push({ ...base, id, title: id, status, ...links });
      expect((await call({ projectId: "project-1", ticketId: id })).body.result?.isError).toBe(
        true,
      );
      expect(deletes()).toHaveLength(2);
    }

    const missing = await call({ projectId: "project-1", ticketId: "ticket-unknown" });
    expect(missing.body.result?.isError).toBe(true);
    expect(JSON.stringify(missing.body.result)).toContain("not found");

    // Another project's ticket is refused at the scope boundary before any read.
    const elsewhere = await call({ projectId: "project-2", ticketId: "ticket-dup" });
    expect(elsewhere.body.result?.isError).toBe(true);
    expect(deletes()).toHaveLength(2);

    // Without the tickets capability the tool is neither listed nor callable.
    const reader = coordinatorCredential(["discovery"]);
    const readerTools = await rpc(reader.url, reader.token, "tools/list");
    expect(readerTools.body.result?.tools?.map(({ name }) => name)).not.toContain("delete_ticket");

    const denied = await rpc(reader.url, reader.token, "tools/call", {
      name: "delete_ticket",
      arguments: { projectId: "project-1", ticketId: "ticket-dup" },
    });
    expect(denied.body.error || denied.body.result?.isError).toBeTruthy();
    expect(deletes()).toHaveLength(2);

    // Operator credentials have no public action that deletes a ticket.
    const operator = await readControlMcpDescriptor(server.getInfo()!.descriptorFile);
    const operatorTools = await rpc(operator.url, operator.token, "tools/list");
    expect(operatorTools.body.result?.tools?.map(({ name }) => name)).not.toContain(
      "delete_ticket",
    );
  });

  test("a coordinator re-listing unchanged environments is told it is polling", async () => {
    let worker: Record<string, unknown> = {
      id: "env-worker",
      projectId: "project-1",
      name: "worker",
      status: "running",
      agentActivityState: "working",
      lastActivityAt: "2026-10-25T10:00:00.000Z",
    };
    overrides.set("get_environment_snapshots", () => [worker]);
    overrides.set("get_project_coordinator", () => ({
      workspace: {
        id: "coordinator-1",
        lifecycleState: "ready",
        conversations: [
          {
            id: "conversation-list",
            tabId: "coordinator-tab",
            mailboxIncarnationId: "incarnation-1",
          },
        ],
      },
    }));
    let remoteActivity = "working";
    let remoteAvailable = true;
    overrides.set("get_node_status", () => ({
      nodeId: "bk_self",
      mode: "command",
      controllers: [],
    }));
    overrides.set("get_node_summaries", () => ({
      selfId: "bk_self",
      nodes: [
        {
          nodeId: "bk_leaf",
          available: remoteAvailable,
          view: { displayName: "Build box" },
          projects: [
            {
              ref: { backendId: "bk_leaf", projectId: "p-leaf" },
              repositoryHint: "example.invalid/secret/repo",
            },
          ],
          environments: [
            {
              ref: { environmentId: "remote-worker" },
              projectId: "p-leaf",
              name: "Remote worker",
              status: "running",
              activity: remoteActivity,
            },
          ],
        },
      ],
    }));
    const credential = server.issueCoordinatorCredential({
      role: "coordinator",
      projectId: "project-1",
      coordinatorId: "coordinator-1",
      conversationId: "conversation-list",
      mailboxIncarnationId: "incarnation-1",
      capabilities: ["discovery", "environments"],
    });
    const list = async (args: Record<string, unknown> = {}) =>
      (
        await rpc(credential.url, credential.token, "tools/call", {
          name: "list_environments",
          arguments: args,
        })
      ).body.result?.structuredContent as Record<string, unknown> | undefined;

    // A worker still working moves its activity timestamp; that is not news.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      worker = { ...worker, lastActivityAt: `2026-10-25T10:00:0${attempt + 1}.000Z` };
      expect(await list()).not.toHaveProperty("repeatedRead");
    }
    const polled = await list();
    expect(polled).toMatchObject({
      total: 1,
      environments: [{ id: "env-worker", agentActivityState: "working" }],
      otherNodes: [
        {
          nodeId: "bk_leaf",
          available: true,
          environments: [{ environmentId: "remote-worker", activity: "working" }],
        },
      ],
      repeatedRead: true,
    });
    expect(String(polled?.instruction)).toContain("Do not wait, sleep, poll");

    // A different question is not the same poll, and a real change clears it.
    expect(await list({ status: "running" })).not.toHaveProperty("repeatedRead");
    remoteActivity = "waiting";
    expect(await list()).not.toHaveProperty("repeatedRead");
    for (let attempt = 0; attempt < 2; attempt += 1)
      expect(await list()).not.toHaveProperty("repeatedRead");
    expect(await list()).toHaveProperty("repeatedRead", true);
    remoteAvailable = false;
    expect(await list()).not.toHaveProperty("repeatedRead");
    worker = { ...worker, agentActivityState: "idle" };
    expect(await list()).not.toHaveProperty("repeatedRead");
  });

  test("coordinator environment reads carry PR readiness, and its change is a new answer", async () => {
    const prUrl = "https://github.com/org/repo/pull/7";
    let worker: Record<string, unknown> = {
      id: "env-worker",
      projectId: "project-1",
      name: "worker",
      status: "running",
      agentActivityState: "idle",
      prUrl,
      prState: "open",
      hasMergeConflicts: false,
      prMergeability: "clean",
    };
    let checks = { passed: 2, total: 3, pending: 1 };
    let remote: Record<string, unknown> = {
      ref: { environmentId: "remote-worker" },
      projectId: "p-leaf",
      name: "Remote worker",
      status: "running",
      activity: "idle",
      prState: "open",
      prHasMergeConflicts: false,
      prMergeability: "clean",
      prMonitorConfirmed: true,
    };
    overrides.set("get_environment_snapshots", () => [worker]);
    overrides.set("get_environment", () => worker);
    overrides.set("get_environment_pr_health", ({ projectId, environmentIds }) => {
      expect(projectId).toBe("project-1");
      expect(environmentIds).toEqual(["env-worker"]);
      return { "env-worker": { prMonitorConfirmed: true, prCheckSummary: checks } };
    });
    overrides.set("get_project_coordinator", () => ({
      workspace: {
        id: "coordinator-1",
        lifecycleState: "ready",
        conversations: [
          {
            id: "conversation-pr",
            tabId: "coordinator-tab",
            mailboxIncarnationId: "incarnation-1",
          },
        ],
      },
    }));
    overrides.set("get_node_status", () => ({
      nodeId: "bk_self",
      mode: "command",
      controllers: [],
    }));
    overrides.set("get_node_summaries", () => ({
      selfId: "bk_self",
      nodes: [
        {
          nodeId: "bk_leaf",
          available: true,
          freshness: "current",
          view: { displayName: "Build box" },
          projects: [
            {
              ref: { backendId: "bk_leaf", projectId: "p-leaf" },
              repositoryHint: "example.invalid/secret/repo",
            },
          ],
          environments: [remote],
        },
      ],
    }));
    const credential = server.issueCoordinatorCredential({
      role: "coordinator",
      projectId: "project-1",
      coordinatorId: "coordinator-1",
      conversationId: "conversation-pr",
      mailboxIncarnationId: "incarnation-1",
      capabilities: ["discovery", "environments"],
    });
    const callTool = async (name: string, args: Record<string, unknown> = {}) =>
      (
        await rpc(credential.url, credential.token, "tools/call", {
          name,
          arguments: args,
        })
      ).body.result?.structuredContent as Record<string, unknown> | undefined;
    const list = () => callTool("list_environments");

    expect(await list()).toMatchObject({
      environments: [
        {
          id: "env-worker",
          prUrl,
          prState: "open",
          prHasMergeConflicts: false,
          prMergeability: "clean",
          prChecks: { passed: 2, failed: 0, pending: 1, total: 3 },
          prReadyToMerge: false,
          prNotReadyReason: "checks-pending",
        },
      ],
      otherNodes: [
        {
          nodeId: "bk_leaf",
          environments: [
            {
              environmentId: "remote-worker",
              prState: "open",
              prHasMergeConflicts: false,
              prReadyToMerge: true,
            },
          ],
        },
      ],
    });
    expect(await callTool("get_environment", { environmentId: "env-worker" })).toMatchObject({
      environment: { prChecks: { failed: 0, pending: 1 }, prReadyToMerge: false },
    });
    for (let attempt = 0; attempt < 2; attempt += 1)
      expect(await list()).not.toHaveProperty("repeatedRead");
    expect(await list()).toHaveProperty("repeatedRead", true);

    // The checks finishing is news, even with nothing else changed.
    checks = { passed: 3, total: 3, pending: 0 };
    const ready = await list();
    expect(ready).not.toHaveProperty("repeatedRead");
    expect(ready).toMatchObject({
      environments: [{ prReadyToMerge: true, prChecks: { passed: 3 } }],
    });
    for (let attempt = 0; attempt < 2; attempt += 1) await list();
    expect(await list()).toHaveProperty("repeatedRead", true);

    // So is another node's PR starting to conflict.
    remote = { ...remote, prHasMergeConflicts: true, prMergeability: "dirty" };
    const conflicting = await list();
    expect(conflicting).not.toHaveProperty("repeatedRead");
    expect(conflicting).toMatchObject({
      otherNodes: [
        {
          environments: [
            { prHasMergeConflicts: true, prReadyToMerge: false, prNotReadyReason: "conflicts" },
          ],
        },
      ],
    });
    worker = { ...worker, prMergeability: "behind" };
    expect(await list()).not.toHaveProperty("repeatedRead");
  });

  test("list_agents and get_environment are guarded too, and the description asks for no polling", async () => {
    let state = "working";
    overrides.set("get_agent_registry", () => ({
      entries: [{ environmentId: "env-1", tabId: "agent-1", state, ownerKind: "environment" }],
      environments: [],
    }));
    const credential = coordinatorCredential(["discovery", "environments"]);
    const call = async (name: string, args: Record<string, unknown> = {}) =>
      (await rpc(credential.url, credential.token, "tools/call", { name, arguments: args })).body
        .result?.structuredContent as Record<string, unknown> | undefined;
    for (let read = 0; read < 3; read += 1) {
      expect(await call("list_agents")).not.toHaveProperty("repeatedRead");
    }
    expect(await call("list_agents")).toHaveProperty("repeatedRead", true);
    state = "idle";
    expect(await call("list_agents")).not.toHaveProperty("repeatedRead");

    for (let read = 0; read < 3; read += 1) {
      expect(await call("get_environment", { environmentId: "env-1" })).not.toHaveProperty(
        "repeatedRead",
      );
    }
    expect(await call("get_environment", { environmentId: "env-1" })).toMatchObject({
      environment: { id: "env-1" },
      repeatedRead: true,
    });

    const listed = await rpc(credential.url, credential.token, "tools/list", {});
    const tools = (listed.body.result?.tools ?? []) as Array<{ name: string; description: string }>;
    const description = tools.find((tool) => tool.name === "list_agents")?.description;
    expect(description).not.toContain("instead of polling");
    expect(description).toContain("not to wait");
  });

  test("get_tab_state and list_workflows flag an unchanged re-read only", async () => {
    let phase = "running";
    let revision = 1;
    overrides.set("get_pane_layout", () => ({
      activePaneId: "pane-1",
      root: {
        kind: "leaf",
        id: "pane-1",
        activeTabId: "native-1",
        tabs: [{ id: "native-1", type: "agent-native", nativeAgentData: { platform: "codex" } }],
      },
    }));
    overrides.set("get_native_agent_projection", () => ({
      connection: "connected",
      turn: { phase },
      interactions: [],
      // Streaming moves the revision on every event; that is not news.
      revision: (revision += 1),
      messages: [],
    }));
    const credential = coordinatorCredential(["discovery", "environments"]);
    const call = async (name: string, args: Record<string, unknown> = {}) =>
      (await rpc(credential.url, credential.token, "tools/call", { name, arguments: args })).body
        .result?.structuredContent as Record<string, unknown> | undefined;
    const tab = { environmentId: "env-1", tabId: "native-1" };
    for (let read = 0; read < 3; read += 1) {
      expect(await call("get_tab_state", tab)).not.toHaveProperty("repeatedRead");
    }
    expect(await call("get_tab_state", tab)).toHaveProperty("repeatedRead", true);
    phase = "idle";
    expect(await call("get_tab_state", tab)).not.toHaveProperty("repeatedRead");

    for (let read = 0; read < 3; read += 1) {
      expect(await call("list_workflows", { openOnly: true })).not.toHaveProperty("repeatedRead");
    }
    expect(await call("list_workflows", { openOnly: true })).toHaveProperty("repeatedRead", true);
  });

  test("list_workflows flags unchanged open work, and a change in it is a new answer", async () => {
    const credential = coordinatorCredential(["discovery", "environments"]);
    const association = (id: string) => ({
      id,
      kind: "environment",
      resourceId: "env-1",
      requestId: `request-${id}`,
      createdAt: new Date(0).toISOString(),
    });
    const readCoordinator = overrides.get("get_project_coordinator")!;
    overrides.set("get_project_coordinator", async (args) => ({
      ...((await readCoordinator(args)) as Record<string, unknown>),
      workflows: [association("work-1"), association("work-2")],
    }));
    let items = [{ associationId: "work-1", standing: "pending" }];
    overrides.set("list_coordinator_open_work", () => ({ items }));
    const read = async () => {
      const { result } = (
        await rpc(credential.url, credential.token, "tools/call", {
          name: "list_workflows",
          arguments: { openOnly: true },
        })
      ).body;
      // A failed call has no `repeatedRead` either.
      expect(result?.structuredContent).toHaveProperty("total", items.length);
      return result?.structuredContent;
    };
    const readUntilFlagged = async () => {
      for (let count = 0; count < 3; count += 1) {
        expect(await read()).not.toHaveProperty("repeatedRead");
      }
      expect(await read()).toHaveProperty("repeatedRead", true);
    };
    await readUntilFlagged();
    items = [{ associationId: "work-1", standing: "stopped" }];
    await readUntilFlagged();
    items = [...items, { associationId: "work-2", standing: "pending" }];
    await readUntilFlagged();
  });
});
