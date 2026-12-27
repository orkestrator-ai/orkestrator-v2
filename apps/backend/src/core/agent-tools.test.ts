import { TICKET_PRIORITY, TICKET_PRIORITIES } from "@orkestrator/protocol/ticket-priority";
import { LeafNodeMail, emptyNodeMailState } from "./nodes/node-mail.js";
import {
  COORDINATOR_WORKSPACE_VERSION,
  COORDINATOR_EXECUTION_POLICY,
  coordinatorRuntimeId,
} from "@orkestrator/protocol/coordinator";
import { AGENT_PLATFORMS, type AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import { AGENT_GOAL_TOOL_NAMES } from "@orkestrator/protocol/native-agent-goal";
import { AGENT_MAIL_TOOL_NAMES } from "@orkestrator/protocol/agent-mail";
import { ARTIFACT_TOOL_NAMES } from "@orkestrator/protocol/transcript-artifacts";
import type { ScheduledJobService } from "./scheduled-jobs/service.js";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client as McpClient, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { PANE_LAYOUT_VERSION } from "@orkestrator/protocol/pane-layout";
import {
  WORKFLOW_RESULT_KINDS,
  workflowResultToolName,
} from "@orkestrator/protocol/workflow-results";
import {
  AgentToolsServer,
  consumeAgentMailRateLimit,
  dropInheritedAgentToolConnection,
} from "./agent-tools.js";
import { agentMcpAnnounces } from "./agent-tool-list-cache.js";
import { LINEAR_FILE_WORKFLOW_MCP_PATH } from "./linear/files-authorization.js";
import { StorageService } from "./storage/service.js";
import { seedUnreadableStore } from "./storage/test-support.js";
import { WorkflowResultService } from "./workflows/result-service.js";
import { WorkerTabCloseAdmission } from "./worker-tab-close-admission.js";

type RpcResponse = {
  result?: {
    tools?: Array<{
      name: string;
      annotations?: Record<string, boolean>;
      inputSchema?: Record<string, unknown>;
    }>;
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
    content?: Array<{ type: string; text?: string }>;
    instructions?: string;
  };
  error?: { message?: string };
};

type RpcCall = {
  response: Response;
  body: RpcResponse;
  rawText: string;
};

// The bridges always allow exactly these mail tools, so the server must offer them.
const ALL_AGENT_TOOL_NAMES = [
  ...AGENT_MAIL_TOOL_NAMES,
  "list_tickets",
  "get_ticket",
  "create_ticket",
  "update_ticket",
  "add_ticket_comment",
  "list_ticket_labels",
  "create_ticket_label",
  "set_ticket_label",
  "get_project_notes",
];
describe("dropInheritedAgentToolConnection", () => {
  test("forgets only the inherited agent tool connection", () => {
    const env: NodeJS.ProcessEnv = {
      ORKESTRATOR_AGENT_MCP_URL: "http://127.0.0.1:1/mcp",
      ORKESTRATOR_AGENT_MCP_TOKEN: "parent-token",
      ORKESTRATOR_PARENT_PID: "1",
      PATH: "/usr/bin",
    };
    dropInheritedAgentToolConnection(env);
    expect(env).toEqual({ ORKESTRATOR_PARENT_PID: "1", PATH: "/usr/bin" });
  });
});

describe("report_goal", () => {
  let dataDir: string;
  let storage: StorageService;
  let server: AgentToolsServer;
  const reports: unknown[] = [];

  beforeEach(async () => {
    reports.length = 0;
    dataDir = await mkdtemp(join(tmpdir(), "ork-agent-goal-tools-"));
    storage = new StorageService(dataDir);
    await storage.init();
    await storage.addProject({ id: "project-1", name: "Project", localPath: dataDir } as never);
    await storage.addEnvironment({
      id: "env-1",
      projectId: "project-1",
      name: "Environment",
      branch: "main",
      containerId: null,
      status: "running",
      prUrl: null,
      prState: null,
      hasMergeConflicts: null,
      createdAt: new Date(0).toISOString(),
      networkAccessMode: "restricted",
      order: 0,
      environmentType: "local",
      worktreePath: dataDir,
    } as never);
    server = new AgentToolsServer(storage, "127.0.0.1");
    await server.start();
  });

  afterEach(async () => {
    await server.stop();
    await rm(dataDir, { recursive: true, force: true });
  });

  async function call(
    tabId: string | undefined,
    method: string,
    params?: Record<string, unknown>,
    options?: { credentialsDisabled: true },
  ) {
    const { url, token } = server.connection("env-1", "project-1", "host", tabId, options);
    const response = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) }),
    });
    const text = await response.text();
    const line = text.startsWith("{")
      ? text
      : text
          .split("\n")
          .find((entry) => entry.startsWith("data: "))
          ?.slice("data: ".length);
    return JSON.parse(line ?? "{}") as {
      result?: { tools?: { name: string }[]; content?: { text: string }[] };
    };
  }

  test("is listed only while the goal loop is installed", async () => {
    const before = await call("tab-1", "tools/list");
    expect(before.result?.tools?.map((tool) => tool.name)).not.toContain("report_goal");
    server.setGoalToolHost({
      report: async () => ({ ok: true, message: "ok" }),
    });
    const after = await call("tab-1", "tools/list");
    expect(after.result?.tools?.map((tool) => tool.name)).toContain("report_goal");
    expect(AGENT_GOAL_TOOL_NAMES).toContain("report_goal");
  });

  test("download_linear_files is listed as its host offers it", async () => {
    const names = async () =>
      (await call("tab-1", "tools/list")).result?.tools?.map((tool) => tool.name);
    const asked: unknown[] = [];
    let offered = false;
    server.setLinearFileToolHost({
      offered: async (scope) => {
        asked.push(scope);
        return offered;
      },
      download: async () => ({ issue: "ENG-1", files: [], failed: [] }),
    });
    expect(await names()).not.toContain("download_linear_files");
    offered = true;
    expect(await names()).toContain("download_linear_files");
    expect(asked[0]).toEqual({ environmentId: "env-1", projectId: "project-1" });

    const tmux = await call("tmux-1", "tools/list", undefined, { credentialsDisabled: true });
    expect(tmux.result?.tools?.map((tool) => tool.name)).toContain("download_linear_files");

    // A read-only turn's connection writes nothing to the workspace.
    const { url, readOnlyToken } = server.connection("env-1", "project-1", "host", "tab-1");
    const response = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${readOnlyToken}`,
        Accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(await response.text()).not.toContain("download_linear_files");
  });

  test("passes the credential's own scope, never one the caller chose", async () => {
    server.setGoalToolHost({
      report: async (scope, input) => {
        reports.push({ scope, input });
        return { ok: true, message: "Recorded." };
      },
    });
    const answer = await call("tab-1", "tools/call", {
      name: "report_goal",
      arguments: { goalId: "g1", status: "done", message: "finished", tabId: "tab-2" },
    });
    expect(answer.result?.content?.[0]?.text).toContain("Recorded.");
    expect(reports).toEqual([
      {
        scope: { environmentId: "env-1", tabId: "tab-1" },
        input: { goalId: "g1", status: "done", message: "finished" },
      },
    ]);
  });

  test("an environment credential reports with no tab", async () => {
    server.setGoalToolHost({
      report: async (scope) => {
        reports.push(scope);
        return { ok: false, message: "No active goal" };
      },
    });
    await call(undefined, "tools/call", {
      name: "report_goal",
      arguments: { goalId: "g1", status: "progress", message: "m" },
    });
    expect(reports).toEqual([{ environmentId: "env-1" }]);
  });

  test("refuses a status it does not know", async () => {
    server.setGoalToolHost({ report: async () => ({ ok: true, message: "ok" }) });
    const answer = await call("tab-1", "tools/call", {
      name: "report_goal",
      arguments: { goalId: "g1", status: "complete", message: "m" },
    });
    expect(JSON.stringify(answer)).not.toContain('"ok":true');
  });
});

describe("agent Kanban tools", () => {
  let dataDir: string;
  let storage: StorageService;
  let server: AgentToolsServer;
  let resultServices: WorkflowResultService[] = [];

  function workflowResultService(): WorkflowResultService {
    const service = new WorkflowResultService(dataDir);
    resultServices.push(service);
    return service;
  }

  beforeEach(async () => {
    resultServices = [];
    dataDir = await mkdtemp(join(tmpdir(), "ork-agent-tools-"));
    storage = new StorageService(dataDir);
    await storage.init();
    server = new AgentToolsServer(storage, "127.0.0.1");
    await server.start();
  });

  afterEach(async () => {
    await server.stop();
    for (const service of resultServices) service.closeStorage();
    await rm(dataDir, { recursive: true, force: true });
  });

  async function rpc(
    url: string,
    token: string,
    method: string,
    params?: Record<string, unknown>,
  ): Promise<RpcCall> {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: crypto.randomUUID(),
        method,
        ...(params ? { params } : {}),
      }),
    });
    const text = await response.text();
    const payload = response.headers.get("content-type")?.startsWith("text/event-stream")
      ? text
          .split("\n")
          .find((line) => line.startsWith("data: "))
          ?.slice("data: ".length)
      : text;
    return {
      response,
      body: payload ? (JSON.parse(payload) as RpcResponse) : {},
      rawText: text,
    };
  }

  async function rawRequest(
    url: string,
    token: string,
    options: {
      method?: string;
      path?: string;
      headers?: Record<string, string>;
      chunks?: string[];
    } = {},
  ): Promise<{ status: number; headers: Record<string, string | string[] | undefined> }> {
    const target = new URL(url);
    return await new Promise((resolve, reject) => {
      const request = httpRequest(
        {
          hostname: target.hostname,
          port: target.port,
          path: options.path ?? target.pathname,
          method: options.method ?? "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "content-type": "application/json",
            ...options.headers,
          },
        },
        (response) => {
          response.resume();
          response.once("end", () =>
            resolve({
              status: response.statusCode ?? 0,
              headers: response.headers,
            }),
          );
        },
      );
      request.once("error", reject);
      for (const chunk of options.chunks ?? []) request.write(chunk);
      request.end();
    });
  }

  async function addMessagingEnvironment(
    environmentId: string,
    projectId: string,
    tabIds: Array<string | { id: string; platform: AgentPlatform }>,
  ): Promise<void> {
    const tabs = tabIds.map((tab) =>
      typeof tab === "string" ? { id: tab, platform: "claude" as const } : tab,
    );
    if (!(await storage.loadProjects()).some((project) => project.id === projectId)) {
      await storage.addProject({
        id: projectId,
        name: projectId,
        gitUrl: `https://example.invalid/${projectId}.git`,
        localPath: null,
        addedAt: new Date(0).toISOString(),
        order: 0,
      });
    }
    if (!(await storage.loadEnvironments()).some((environment) => environment.id === environmentId))
      await storage.addEnvironment({
        id: environmentId,
        projectId,
        name: environmentId,
        branch: "main",
        containerId: null,
        status: "running",
        prUrl: null,
        prState: null,
        hasMergeConflicts: null,
        createdAt: new Date(0).toISOString(),
        networkAccessMode: "restricted",
        order: 0,
        environmentType: "local",
        setupPhase: "ready",
        setupScriptsComplete: true,
      });
    await storage.savePaneLayout(
      environmentId,
      {
        version: PANE_LAYOUT_VERSION,
        containerId: null,
        activePaneId: "pane",
        root: {
          kind: "leaf",
          id: "pane",
          tabs: tabs.map(({ id, platform }) => ({
            id,
            type: "agent-native" as const,
            displayTitle: id,
            nativeAgentData: { environmentId, platform },
          })),
          activeTabId: tabs[0]?.id ?? null,
        },
      },
      (await storage.getPaneLayout(environmentId))?.revision ?? 0,
    );
    await storage.synchronizeAgentMailboxes();
  }

  test("publishes bounded read and write tools with accurate annotations", async () => {
    await addMessagingEnvironment("env-1", "project-1", ["agent-1"]);
    const connection = server.connection("env-1", "project-1", "host", "agent-1");
    const listed = await rpc(connection.url, connection.token, "tools/list");

    expect(listed.response.status).toBe(200);
    expect(listed.body.result?.tools?.map((tool) => tool.name)).toEqual(ALL_AGENT_TOOL_NAMES);
    for (const name of ["send_message", "reply_message"]) {
      const tool = listed.body.result?.tools?.find((entry) => entry.name === name);
      expect(tool).toBeDefined();
      expect(tool?.inputSchema?.properties).not.toHaveProperty("deliverNow");
    }
    expect(
      listed.body.result?.tools?.find((tool) => tool.name === "get_ticket")?.annotations,
    ).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(
      listed.body.result?.tools?.find((tool) => tool.name === "update_ticket")?.annotations,
    ).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true });
  });

  test("adds the transcript artifact tools to the general server only", async () => {
    await addMessagingEnvironment("env-1", "project-1", ["agent-1"]);
    await server.stop();
    const workflowResults = workflowResultService();
    server = new AgentToolsServer(storage, "127.0.0.1", workflowResults);
    server.setTranscriptArtifactToolHost({
      handleTool: async () => ({ value: { schemaVersion: 1, ok: true }, isError: false }),
    });
    await server.start();
    const connection = server.connection("env-1", "project-1", "host", "agent-1");
    const listed = await rpc(connection.url, connection.token, "tools/list");
    expect(listed.body.result?.tools?.map((tool) => tool.name)).toEqual([
      ...ALL_AGENT_TOOL_NAMES,
      ...ARTIFACT_TOOL_NAMES,
    ]);
    const resultKey = crypto.randomUUID();
    await workflowResults.prepare({
      resultKey,
      kind: "feature-plan-state",
      environmentId: "env-1",
      projectId: "project-1",
      provider: "codex",
    });
    const restricted = server.workflowResultConnection("env-1", "project-1", "host", resultKey);
    const restrictedTools = await rpc(restricted.url, restricted.token, "tools/list");
    expect(restrictedTools.body.result?.tools?.map((tool) => tool.name)).toEqual([
      "validate_workflow_result",
      "submit_feature_plan_state",
      "get_workflow_result_status",
    ]);
  });

  test("exposes scoped workflow submission and status tools when configured", async () => {
    await server.stop();
    const workflowResults = workflowResultService();
    server = new AgentToolsServer(storage, "127.0.0.1", workflowResults);
    await server.start();
    const resultKey = crypto.randomUUID();
    await workflowResults.prepare({
      resultKey,
      kind: "feature-plan-state",
      environmentId: "env-1",
      projectId: "project-1",
      provider: "codex",
    });
    const connection = server.workflowResultConnection("env-1", "project-1", "host", resultKey);

    const ordinaryConnection = server.connection("env-1", "project-1", "host");
    const ordinaryTools = await rpc(ordinaryConnection.url, ordinaryConnection.token, "tools/list");
    expect(ordinaryTools.body.result?.tools?.map((tool) => tool.name)).not.toContain(
      "submit_feature_plan_state",
    );

    const listed = await rpc(connection.url, connection.token, "tools/list");
    expect(listed.body.result?.tools?.map((tool) => tool.name)).toEqual([
      "validate_workflow_result",
      "submit_feature_plan_state",
      "get_workflow_result_status",
    ]);
    expect(
      listed.body.result?.tools?.find((tool) => tool.name === "submit_feature_plan_state")
        ?.inputSchema,
    ).toMatchObject({
      properties: {
        result: {
          properties: { phase: { enum: ["collecting", "confirming", "stories"] } },
        },
      },
    });

    const invalid = await rpc(connection.url, connection.token, "tools/call", {
      name: "submit_feature_plan_state",
      arguments: { resultKey, result: { phase: "stories", title: "Tools", summary: "" } },
    });
    expect(invalid.body.result).toMatchObject({
      isError: true,
      structuredContent: { ok: false, error: { code: "invalid_result" } },
    });

    const validation = await rpc(connection.url, connection.token, "tools/call", {
      name: "validate_workflow_result",
      arguments: { resultKey, result: { phase: "collecting", title: "Tools", summary: "" } },
    });
    expect(validation.body.result?.structuredContent).toMatchObject({ ok: true, valid: true });
    const validatedDigest = validation.body.result?.structuredContent?.validatedDigest;
    expect(validatedDigest).toEqual(expect.stringMatching(/^[a-f0-9]{64}$/));

    const accepted = await rpc(connection.url, connection.token, "tools/call", {
      name: "submit_feature_plan_state",
      arguments: {
        resultKey,
        validatedDigest,
      },
    });
    expect(accepted.body.result).toMatchObject({
      structuredContent: { ok: true, lifecycle: "accepted", duplicate: false },
    });

    const status = await rpc(connection.url, connection.token, "tools/call", {
      name: "get_workflow_result_status",
      arguments: { resultKey },
    });
    expect(status.body.result?.structuredContent).toMatchObject({
      resultKey,
      lifecycle: "accepted",
      receipt: { resultKey },
    });

    await server.stop();
    const restartedResults = workflowResultService();
    server = new AgentToolsServer(storage, "127.0.0.1", restartedResults);
    await server.start();
    const renewed = server.workflowResultConnection("env-1", "project-1", "host", resultKey);
    expect(renewed).toEqual(connection);
    const recoveredStatus = await rpc(connection.url, connection.token, "tools/call", {
      name: "get_workflow_result_status",
      arguments: { resultKey },
    });
    expect(recoveredStatus.body.result?.structuredContent).toMatchObject({
      resultKey,
      lifecycle: "accepted",
    });

    const replay = await rpc(connection.url, connection.token, "tools/call", {
      name: "submit_feature_plan_state",
      arguments: { resultKey, validatedDigest },
    });
    expect(replay.body.result?.structuredContent).toEqual({
      ...accepted.body.result?.structuredContent,
      duplicate: true,
    });

    // The bearer serves one key, so another key is a slip to correct.
    const mismatched = await rpc(connection.url, connection.token, "tools/call", {
      name: "get_workflow_result_status",
      arguments: { resultKey: crypto.randomUUID() },
    });
    expect(mismatched.body.result).toMatchObject({
      isError: true,
      structuredContent: {
        ok: false,
        error: {
          code: "invalid_result",
          nextAction: "correct",
          message: expect.stringContaining(resultKey),
        },
      },
    });
  });

  test("exposes a stable OpenCode broker while requiring a signed capability per attempt", async () => {
    await server.stop();
    const workflowResults = workflowResultService();
    server = new AgentToolsServer(storage, "127.0.0.1", workflowResults);
    await server.start();
    const firstKey = crypto.randomUUID();
    const secondKey = crypto.randomUUID();
    for (const resultKey of [firstKey, secondKey]) {
      await workflowResults.prepare({
        resultKey,
        kind: "feature-plan-state",
        environmentId: "env-1",
        projectId: "project-1",
        provider: "opencode",
      });
    }
    const first = server.workflowResultConnection(
      "env-1",
      "project-1",
      "host",
      firstKey,
      "opencode",
    );
    const second = server.workflowResultConnection(
      "env-1",
      "project-1",
      "host",
      secondKey,
      "opencode",
    );
    expect(second.token).toBe(first.token);
    expect(second.workflowResultCapability).not.toBe(first.workflowResultCapability);

    const listed = await rpc(first.url, first.token, "tools/list");
    expect(listed.body.result?.tools?.map((tool) => tool.name)).toEqual([
      ...WORKFLOW_RESULT_KINDS.map(workflowResultToolName),
      "validate_workflow_result",
      "get_workflow_result_status",
      ...AGENT_MAIL_TOOL_NAMES,
    ]);
    expect(listed.body.result?.tools?.[0]?.inputSchema).toMatchObject({
      required: ["resultKey", "capability"],
      properties: { result: expect.any(Object), validatedDigest: { type: "string" } },
    });

    const unauthorizedMail = await rpc(first.url, first.token, "tools/call", {
      name: "check_inbox",
      arguments: { resultKey: firstKey, capability: first.workflowResultCapability },
    });
    expect(unauthorizedMail.body.result?.isError).toBe(true);

    const crossed = await rpc(first.url, first.token, "tools/call", {
      name: "submit_feature_plan_state",
      arguments: {
        resultKey: firstKey,
        capability: second.workflowResultCapability,
        result: { phase: "collecting", title: "Tools", summary: "" },
      },
    });
    expect(crossed.body.result).toMatchObject({
      isError: true,
      structuredContent: {
        ok: false,
        error: {
          code: "invalid_result",
          nextAction: "correct",
          message: expect.stringContaining(secondKey),
        },
      },
    });
    expect(JSON.stringify(crossed.body.result)).not.toContain(firstKey);

    const validation = await rpc(first.url, first.token, "tools/call", {
      name: "validate_workflow_result",
      arguments: {
        resultKey: firstKey,
        capability: first.workflowResultCapability,
        result: { phase: "collecting", title: "Tools", summary: "" },
      },
    });
    expect(validation.body.result?.structuredContent).toMatchObject({ ok: true, valid: true });
    const validatedDigest = validation.body.result?.structuredContent?.validatedDigest;
    expect(validatedDigest).toEqual(expect.stringMatching(/^[a-f0-9]{64}$/));
    const digestKeyCorrection = await rpc(first.url, first.token, "tools/call", {
      name: "submit_feature_plan_state",
      arguments: {
        resultKey: firstKey,
        capability: second.workflowResultCapability,
        validatedDigest,
      },
    });
    expect(digestKeyCorrection.body.result).toMatchObject({
      isError: true,
      structuredContent: {
        ok: false,
        error: {
          code: "invalid_result",
          nextAction: "correct",
          message: expect.stringContaining(secondKey),
        },
      },
    });
    expect(JSON.stringify(digestKeyCorrection.body.result)).not.toContain(firstKey);

    const accepted = await rpc(first.url, first.token, "tools/call", {
      name: "submit_feature_plan_state",
      arguments: {
        resultKey: firstKey,
        capability: first.workflowResultCapability,
        validatedDigest,
      },
    });
    expect(accepted.body.result?.structuredContent).toMatchObject({
      ok: true,
      lifecycle: "accepted",
    });

    const replay = await rpc(first.url, first.token, "tools/call", {
      name: "submit_feature_plan_state",
      arguments: {
        resultKey: firstKey,
        capability: first.workflowResultCapability,
        validatedDigest,
      },
    });
    expect(replay.body.result?.structuredContent).toEqual({
      ...accepted.body.result?.structuredContent,
      duplicate: true,
    });

    const statusKeyCorrection = await rpc(first.url, first.token, "tools/call", {
      name: "get_workflow_result_status",
      arguments: {
        resultKey: firstKey,
        capability: second.workflowResultCapability,
      },
    });
    expect(statusKeyCorrection.body.result).toMatchObject({
      isError: true,
      structuredContent: {
        ok: false,
        error: {
          code: "invalid_result",
          nextAction: "correct",
          message: expect.stringContaining(secondKey),
        },
      },
    });
    expect(JSON.stringify(statusKeyCorrection.body.result)).not.toContain(firstKey);

    const kindMismatch = await rpc(first.url, first.token, "tools/call", {
      name: "submit_address_findings_result",
      arguments: {
        resultKey: firstKey,
        capability: first.workflowResultCapability,
        result: {
          complete: true,
          summary: "Wrong tool.",
          filesChanged: [],
          commandsRun: [],
          notes: [],
          limitations: [],
        },
      },
    });
    expect(kindMismatch.body.result).toMatchObject({
      isError: true,
      structuredContent: { ok: false, error: { code: "capability_denied" } },
    });
  });

  test("reports storage failure from the OpenCode broker status tool", async () => {
    await server.stop();
    const workflowResults = workflowResultService();
    server = new AgentToolsServer(storage, "127.0.0.1", workflowResults);
    await server.start();
    const resultKey = crypto.randomUUID();
    await workflowResults.prepare({
      resultKey,
      kind: "feature-plan-state",
      environmentId: "env-1",
      projectId: "project-1",
      provider: "opencode",
    });
    const connection = server.workflowResultConnection(
      "env-1",
      "project-1",
      "host",
      resultKey,
      "opencode",
    );
    seedUnreadableStore(dataDir, "workflow-results.json", "{not-json");
    const failed = await rpc(connection.url, connection.token, "tools/call", {
      name: "get_workflow_result_status",
      arguments: {
        resultKey,
        capability: connection.workflowResultCapability,
      },
    });
    expect(failed.body.result).toMatchObject({
      isError: true,
      structuredContent: { ok: false, error: { code: "storage_unavailable" } },
    });
  });

  test("starts ordinary tools after regenerating a truncated workflow capability identity", async () => {
    await server.stop();
    seedUnreadableStore(dataDir, "workflow-result-tools.json", "");
    const workflowResults = workflowResultService();
    server = new AgentToolsServer(storage, "127.0.0.1", workflowResults);
    await expect(server.start()).resolves.toBeUndefined();
    await addMessagingEnvironment("env-identity", "project-identity", ["agent-identity"]);
    const connection = server.connection(
      "env-identity",
      "project-identity",
      "host",
      "agent-identity",
    );
    const listed = await rpc(connection.url, connection.token, "tools/list");
    expect(listed.response.status).toBe(200);
    expect(listed.body.result?.tools?.map((tool) => tool.name)).toEqual(ALL_AGENT_TOOL_NAMES);
  });

  test("rejects a forged workflow token without parsing a corrupt result store", async () => {
    await server.stop();
    const workflowResults = workflowResultService();
    server = new AgentToolsServer(storage, "127.0.0.1", workflowResults);
    await server.start();
    const resultKey = crypto.randomUUID();
    await workflowResults.prepare({
      resultKey,
      kind: "feature-plan-state",
      environmentId: "env-1",
      projectId: "project-1",
      provider: "codex",
    });
    const connection = server.workflowResultConnection("env-1", "project-1", "host", resultKey);
    const final = connection.token.at(-1);
    const forged = `${connection.token.slice(0, -1)}${final === "A" ? "B" : "A"}`;
    seedUnreadableStore(dataDir, "workflow-results.json", "{not-json");

    const rejected = await rpc(connection.url, forged, "tools/list");
    expect(rejected.response.status).toBe(401);
  });

  test("key information outcome scopes come from authenticated connections", async () => {
    await server.stop();
    const workflowResults = workflowResultService();
    server = new AgentToolsServer(storage, "127.0.0.1", workflowResults);
    await server.start();
    const seen: unknown[] = [];
    server.setKeyInformationToolHost({
      read: async () => ({
        pipelineId: "p",
        taskTitle: "Build",
        phase: "building",
        round: 1,
        maxRounds: 1,
        author: "build",
        keyInformation: null,
      }),
      update: async (scope) => {
        seen.push(scope);
        return {
          pipelineId: "p",
          taskTitle: "Build",
          phase: "building",
          round: 1,
          maxRounds: 1,
          author: "build",
          keyInformation: null,
        };
      },
    });
    const tab = server.connection("env-1", "project-1", "host", "ordinary-tab");
    await rpc(tab.url, tab.token, "tools/call", {
      name: "update_key_information",
      arguments: { continueReview: true },
    });
    expect(seen).toEqual([
      { environmentId: "env-1", projectId: "project-1", tabId: "ordinary-tab" },
    ]);
    const shared = server.connection("env-1", "project-1", "host");
    const denied = await rpc(shared.url, shared.token, "tools/call", {
      name: "update_key_information",
      arguments: { continueReview: true },
    });
    expect(denied.body.result?.isError).toBe(true);
    expect(seen).toHaveLength(1);
    const resultKey = crypto.randomUUID();
    await workflowResults.prepare({
      resultKey,
      kind: "review-preparation",
      environmentId: "env-1",
      projectId: "project-1",
      provider: "opencode",
    });
    const broker = server.workflowResultConnection(
      "env-1",
      "project-1",
      "host",
      resultKey,
      "opencode",
    );
    const capability = workflowResults.capabilityToken(
      { environmentId: "env-1", projectId: "project-1" },
      resultKey,
    );
    const accepted = await rpc(broker.url, broker.token, "tools/call", {
      name: "update_key_information",
      arguments: { continueReview: true, capability },
    });
    expect(accepted.body.result?.isError).not.toBe(true);
    expect(seen.at(-1)).toEqual({
      environmentId: "env-1",
      projectId: "project-1",
      workflowResultKey: resultKey,
    });
    const forged = await rpc(broker.url, broker.token, "tools/call", {
      name: "update_key_information",
      arguments: { continueReview: true, capability: "forged" },
    });
    expect(forged.body.result?.isError).toBe(true);
    expect(seen).toHaveLength(2);
  });

  test("long checks follow authenticated pipeline tool scopes across MCP transports", async () => {
    await server.stop();
    const results = workflowResultService();
    server = new AgentToolsServer(storage, "127.0.0.1", results);
    await server.start();
    const admissions: unknown[] = [];
    server.setLongCheckToolHost({
      owns: async ({ environmentId }) => environmentId === "env-1",
      list: async () => ({ pipelineId: "pipeline", checks: [] }),
      start: async (scope) => {
        admissions.push(scope);
        throw new Error("The detached execution policy refused this check.");
      },
    });
    const request = {
      name: "start_long_check",
      arguments: { name: "smoke", commands: [{ command: "true" }] },
    };
    const listed = async ({ url, token }: { url: string; token: string }) =>
      (await rpc(url, token, "tools/list")).body.result?.tools?.map(({ name }) => name);
    const worker = server.connection("env-1", "project-1", "host", "worker-tab");
    const foreign = server.connection("env-other", "project-1", "host", "worker-tab");
    expect(await listed(worker)).toContain("start_long_check");
    expect(await listed(foreign)).not.toContain("start_long_check");
    expect((await rpc(worker.url, worker.token, "tools/call", request)).rawText).toContain(
      "execution policy refused",
    );
    expect(admissions).toEqual([
      { environmentId: "env-1", projectId: "project-1", tabId: "worker-tab" },
    ]);
    for (const [provider, kind] of [
      ["opencode", "verification-result"],
      ["codex", "verification-result"],
      ["codex", "graph-output"],
      ["codex", "subork-answer"],
    ] as const) {
      const resultKey = crypto.randomUUID();
      await results.prepare({
        resultKey,
        kind,
        environmentId: "env-1",
        projectId: "project-1",
        provider,
      });
      const connection = server.workflowResultConnection(
        "env-1",
        "project-1",
        "host",
        resultKey,
        provider,
      );
      if (kind !== "verification-result") {
        expect(await listed(connection)).not.toContain("get_long_checks");
        expect(await listed(connection)).not.toContain("start_long_check");
        continue;
      }
      expect(await listed(connection)).toContain("start_long_check");
      expect(
        (
          await rpc(connection.url, connection.token, "tools/call", {
            name: "get_long_checks",
            arguments: {},
          })
        ).body.result?.structuredContent,
      ).toEqual({ pipelineId: "pipeline", checks: [] });
      if (provider === "opencode") {
        expect(
          (await rpc(connection.url, connection.token, "tools/call", request)).body.result?.isError,
        ).toBe(true);
      }
      const capability = results.capabilityToken(
        { environmentId: "env-1", projectId: "project-1" },
        resultKey,
      );
      expect(
        (
          await rpc(connection.url, connection.token, "tools/call", {
            ...request,
            arguments: { ...request.arguments, capability },
          })
        ).rawText,
      ).toContain("execution policy refused");
      expect(admissions.at(-1)).toEqual({
        environmentId: "env-1",
        projectId: "project-1",
        workflowResultKey: resultKey,
      });
    }
    expect(admissions).toHaveLength(3);
  });

  test("admits Linear file writes only for live writable workflow attempts", async () => {
    await server.stop();
    const results = workflowResultService();
    server = new AgentToolsServer(storage, "127.0.0.1", results);
    await server.start();

    const scope = { environmentId: "env-1", projectId: "project-1" };
    const downloads: unknown[] = [];
    let eligibleProject = true;
    server.setLinearFileToolHost({
      offered: async () => eligibleProject,
      download: async (scope, input) => {
        downloads.push({ scope, input });
        return { issue: "ENG-1", files: [], failed: [] };
      },
    });
    const name = "download_linear_files";
    const listed = async ({ url, token }: { url: string; token: string }) =>
      (await rpc(url, token, "tools/list")).body.result?.tools?.map((tool) => tool.name) ?? [];
    const call = (connection: { url: string; token: string }, capability?: string) =>
      rpc(connection.url, connection.token, "tools/call", {
        name,
        arguments: { issueId: "ENG-1", ...(capability ? { capability } : {}) },
      });
    const refused = (answer: RpcCall) => Boolean(answer.body.error || answer.body.result?.isError);
    const provision = async (
      kind: (typeof WORKFLOW_RESULT_KINDS)[number],
      provider: "codex" | "opencode",
      scopeOverride = scope,
    ) => {
      const resultKey = crypto.randomUUID();
      await results.prepare({ ...scopeOverride, resultKey, kind, provider });
      return resultKey;
    };
    const connect = (resultKey: string, provider: "codex" | "opencode" = "codex") =>
      server.workflowResultConnection(
        scope.environmentId,
        scope.projectId,
        "host",
        resultKey,
        provider,
      );

    const build = await provision("review-preparation", "codex");
    const buildConnection = connect(build);
    expect(await listed(buildConnection)).toContain(name);
    expect((await call(buildConnection)).body.result?.structuredContent?.issue).toBe("ENG-1");
    await results.close(build, "superseded");
    expect(await listed(buildConnection)).not.toContain(name);
    expect(refused(await call(buildConnection))).toBe(true);

    const openCodeBuild = await provision("review-preparation", "opencode");
    const broker = connect(openCodeBuild, "opencode");
    const brokerCapability = broker.workflowResultCapability!;
    const downloadUrl = new URL(LINEAR_FILE_WORKFLOW_MCP_PATH, broker.url).href;
    const scoped = (token: string) => ({ url: downloadUrl, token });
    expect(await listed(broker)).not.toContain(name);
    expect(refused(await call(broker, brokerCapability))).toBe(true);
    expect((await call(scoped(broker.token))).response.status).toBe(403);
    expect((await call(scoped("invalid"))).response.status).toBe(401);
    for (const kind of [
      "review-report",
      "consolidated-review",
      "graph-output",
      "subork-answer",
    ] as const) {
      const resultKey = await provision(kind, "opencode");
      const direct = connect(resultKey);
      expect(await listed(direct)).not.toContain(name);
      expect(refused(await call(direct))).toBe(true);
      const workflow = scoped(results.capabilityToken(scope, resultKey));
      expect(await listed(workflow)).not.toContain(name);
      expect(refused(await call(workflow))).toBe(true);
    }
    const openCodeConnection = scoped(brokerCapability);
    eligibleProject = false;
    expect((await rpc(downloadUrl, brokerCapability, "tools/list")).body.result?.tools).toEqual([]);
    expect(refused(await call(openCodeConnection))).toBe(true);
    eligibleProject = true;
    expect(await listed(openCodeConnection)).toEqual([name]);
    expect((await call(openCodeConnection)).body.result?.structuredContent?.issue).toBe("ENG-1");
    await results.close(openCodeBuild, "cancelled");
    expect(await listed(openCodeConnection)).not.toContain(name);
    expect(refused(await call(openCodeConnection))).toBe(true);
    expect(downloads).toEqual([
      { scope: { ...scope, workflowResultKey: build }, input: { issueId: "ENG-1" } },
      { scope: { ...scope, workflowResultKey: openCodeBuild }, input: { issueId: "ENG-1" } },
    ]);
  });

  test("advertises one typed submission tool for every workflow result kind", async () => {
    await server.stop();
    const workflowResults = workflowResultService();
    server = new AgentToolsServer(storage, "127.0.0.1", workflowResults);
    await server.start();

    // A pipeline owner would expose both key-information tools on other result sessions.
    const pipelineHost = {
      read: async () => ({
        pipelineId: "pipeline-1",
        taskTitle: "Build",
        phase: "building" as const,
        round: 1,
        maxRounds: 1,
        author: "build" as const,
        keyInformation: null,
      }),
      update: async () => {
        throw new Error("Subork must not update pipeline information");
      },
    };
    for (const kind of WORKFLOW_RESULT_KINDS) {
      server.setKeyInformationToolHost(kind === "subork-answer" ? pipelineHost : null);
      const resultKey = crypto.randomUUID();
      await workflowResults.prepare({
        resultKey,
        kind,
        environmentId: "env-1",
        projectId: "project-1",
        provider: "codex",
      });
      const connection = server.workflowResultConnection("env-1", "project-1", "host", resultKey);
      const listed = await rpc(connection.url, connection.token, "tools/list");
      expect(listed.body.result?.tools?.map((tool) => tool.name)).toEqual([
        "validate_workflow_result",
        workflowResultToolName(kind),
        "get_workflow_result_status",
        // A subork finds a refusal rather than a missing tool.
        ...(kind === "subork-answer" ? ["ask_agents"] : []),
      ]);
      const submission = listed.body.result?.tools?.[1];
      expect(submission?.inputSchema).toMatchObject({
        type: "object",
        required: ["resultKey"],
        properties: { result: expect.any(Object), validatedDigest: { type: "string" } },
      });
    }
  });

  test("keeps mail tools stable and resolves unique or explicitly claimed environment identities", async () => {
    const opencode = (id: string) => ({ id, platform: "opencode" as const });
    await addMessagingEnvironment("env-one", "project-mail", [opencode("only-agent")]);
    const unique = server.connection("env-one", "project-mail", "host");
    expect(
      (await rpc(unique.url, unique.token, "tools/list")).body.result?.tools?.map(
        (tool) => tool.name,
      ),
    ).toEqual(ALL_AGENT_TOOL_NAMES);
    const uniqueInbox = await rpc(unique.url, unique.token, "tools/call", {
      name: "check_inbox",
      arguments: {},
    });
    expect(uniqueInbox.body.result?.structuredContent?.identity).toMatchObject({
      environmentId: "env-one",
      tabId: "only-agent",
      resolved: "unique",
    });

    await addMessagingEnvironment("env-many", "project-mail", [
      opencode("agent-a"),
      opencode("agent-b"),
      "agent-claude",
    ]);
    const ambiguous = server.connection("env-many", "project-mail", "host");
    expect(
      (await rpc(ambiguous.url, ambiguous.token, "tools/list")).body.result?.tools?.map(
        (tool) => tool.name,
      ),
    ).toEqual(ALL_AGENT_TOOL_NAMES);

    const missingClaim = await rpc(ambiguous.url, ambiguous.token, "tools/call", {
      name: "check_inbox",
      arguments: {},
    });
    expect(missingClaim.body.result?.isError).toBe(true);
    expect(missingClaim.body.result?.content?.[0]?.text).toContain("several agent mailboxes");
    expect(missingClaim.body.result?.content?.[0]?.text).toContain(
      "mailbox address your turn's Orkestrator instructions give",
    );

    // The directory is how an undecided caller finds its mailbox, so it answers.
    const undecided = await rpc(ambiguous.url, ambiguous.token, "tools/call", {
      name: "list_mailboxes",
      arguments: {},
    });
    expect(undecided.body.result?.isError).toBeFalsy();
    expect(undecided.body.result?.structuredContent?.identity).toBeNull();
    expect(undecided.body.result?.structuredContent?.identityHint).toContain("tabId");
    const undecidedRows = undecided.body.result?.structuredContent?.mailboxes as Array<{
      environmentId: string;
      tabId: string;
      self: boolean;
    }>;
    expect(
      undecidedRows
        .filter((mailbox) => mailbox.environmentId === "env-many")
        .map((mailbox) => mailbox.tabId)
        .sort(),
    ).toEqual(["agent-a", "agent-b", "agent-claude"]);
    expect(undecidedRows.every((mailbox) => !mailbox.self)).toBe(true);

    const claimed = await rpc(ambiguous.url, ambiguous.token, "tools/call", {
      name: "list_mailboxes",
      arguments: { tabId: "agent-b" },
    });
    expect(claimed.body.result?.structuredContent?.identity).toMatchObject({
      environmentId: "env-many",
      tabId: "agent-b",
      resolved: "claimed",
    });
    const claimedRows = claimed.body.result?.structuredContent?.mailboxes as Array<{
      tabId: string;
      self: boolean;
    }>;
    expect(claimedRows.find((mailbox) => mailbox.tabId === "agent-b")?.self).toBe(true);

    for (const tabId of ["browser-tab", "only-agent"]) {
      const denied = await rpc(ambiguous.url, ambiguous.token, "tools/call", {
        name: "check_inbox",
        arguments: { tabId },
      });
      expect(denied.body.result?.isError).toBe(true);
      expect(denied.body.result?.content?.[0]?.text).toContain("capability-denied");
    }
    // A wrong claim still fails, even on the directory.
    const wrongDirectoryClaim = await rpc(ambiguous.url, ambiguous.token, "tools/call", {
      name: "list_mailboxes",
      arguments: { tabId: "browser-tab" },
    });
    expect(wrongDirectoryClaim.body.result?.isError).toBe(true);
  });

  test("graph result credentials retain mail and schedule access to native mailboxes", async () => {
    await addMessagingEnvironment("env-graph", "project-mail", ["claude-tab"]);
    await server.stop();
    const results = workflowResultService();
    server = new AgentToolsServer(storage, "127.0.0.1", results);
    server.setGraphActivationToolHost({
      resolve: async () => ({ groups: ["mail", "schedules"], register: () => {} }),
      registerBroker: () => {},
    });
    const owners: unknown[] = [];
    server.setScheduledJobs({
      list: async (owner: unknown) => {
        owners.push(owner);
        return [];
      },
    } as unknown as ScheduledJobService);
    await server.start();
    const resultKey = crypto.randomUUID();
    await results.prepare({
      resultKey,
      kind: "graph-output",
      environmentId: "env-graph",
      projectId: "project-mail",
      provider: "claude",
    });
    const connection = server.workflowResultConnection(
      "env-graph",
      "project-mail",
      "host",
      resultKey,
    );
    const call = (name: string, args: Record<string, unknown> = {}) =>
      rpc(connection.url, connection.token, "tools/call", { name, arguments: args });
    const inbox = await call("check_inbox");
    expect(inbox.body.result?.isError).not.toBe(true);
    expect(inbox.body.result?.structuredContent?.identity).toMatchObject({ tabId: "claude-tab" });
    expect((await call("list_schedules")).body.result?.isError).not.toBe(true);
    expect(owners).toEqual([
      { kind: "agent", environmentId: "env-graph", projectId: "project-mail", tabId: "claude-tab" },
    ]);
    await addMessagingEnvironment("env-graph", "project-mail", [
      "claude-tab",
      { id: "opencode-tab", platform: "opencode" },
    ]);
    expect((await call("check_inbox")).body.result?.isError).toBe(true);
    expect(
      (await call("check_inbox", { tabId: "claude-tab" })).body.result?.structuredContent?.identity,
    ).toMatchObject({ tabId: "claude-tab", resolved: "claimed" });
    expect((await call("list_schedules", { tabId: "claude-tab" })).body.result?.isError).not.toBe(
      true,
    );
    expect(owners.at(-1)).toMatchObject({ tabId: "claude-tab" });
  });

  test("all native private-connection mailboxes reject shared claims", async () => {
    // Antigravity tabs have no mailbox at all (mail is not qualified there).
    for (const platform of AGENT_PLATFORMS.filter(
      (agent) => agent !== "opencode" && agent !== "antigravity",
    )) {
      const environmentId = `env-private-${platform}`;
      await addMessagingEnvironment(environmentId, "project-mail", [
        { id: "native-tab", platform },
      ]);
      const shared = server.connection(environmentId, "project-mail", "host");
      const denied = await rpc(shared.url, shared.token, "tools/call", {
        name: "check_inbox",
        arguments: { tabId: "native-tab" },
      });
      expect(denied.body.result?.isError).toBe(true);
      expect(denied.body.result?.content?.[0]?.text).toContain(
        "has its own Orkestrator connection",
      );
      const own = server.connection(environmentId, "project-mail", "host", "native-tab");
      const inbox = await rpc(own.url, own.token, "tools/call", {
        name: "check_inbox",
        arguments: {},
      });
      expect(inbox.body.result?.structuredContent?.identity).toMatchObject({
        tabId: "native-tab",
        resolved: "credential",
      });
    }
  });

  test("the shared connection never acts as a native tab with its own connection", async () => {
    await addMessagingEnvironment("env-mixed", "project-mail", [
      "claude-tab",
      { id: "opencode-tab", platform: "opencode" },
    ]);
    const shared = server.connection("env-mixed", "project-mail", "host");
    // Filtering must not turn an ambiguous caller into OpenCode's identity.
    const ambiguous = await rpc(shared.url, shared.token, "tools/call", {
      name: "check_inbox",
      arguments: {},
    });
    expect(ambiguous.body.result?.isError).toBe(true);
    const inbox = await rpc(shared.url, shared.token, "tools/call", {
      name: "check_inbox",
      arguments: { tabId: "opencode-tab" },
    });
    expect(inbox.body.result?.structuredContent?.identity).toMatchObject({
      tabId: "opencode-tab",
      resolved: "claimed",
    });
    for (const [name, args] of [
      ["check_inbox", { tabId: "claude-tab" }],
      ["list_mailboxes", { tabId: "claude-tab" }],
      [
        "send_message",
        {
          fromTabId: "claude-tab",
          requestId: "spoof",
          toEnvironmentId: "env-mixed",
          toTabId: "opencode-tab",
          body: "Not from Claude.",
        },
      ],
    ] as const) {
      const denied = await rpc(shared.url, shared.token, "tools/call", { name, arguments: args });
      expect(denied.body.result?.isError).toBe(true);
      expect(denied.body.result?.content?.[0]?.text).toContain(
        "Tab claude-tab has its own Orkestrator connection",
      );
    }
    // The tab's own credential is unaffected.
    const own = server.connection("env-mixed", "project-mail", "host", "claude-tab");
    const ownInbox = await rpc(own.url, own.token, "tools/call", {
      name: "check_inbox",
      arguments: {},
    });
    expect(ownInbox.body.result?.structuredContent?.identity).toMatchObject({
      tabId: "claude-tab",
      resolved: "credential",
    });

    await addMessagingEnvironment("env-claude-only", "project-mail", ["claude-a", "claude-b"]);
    const claudeOnly = server.connection("env-claude-only", "project-mail", "host");
    const none = await rpc(claudeOnly.url, claudeOnly.token, "tools/call", {
      name: "check_inbox",
      arguments: {},
    });
    expect(none.body.result?.isError).toBe(true);
    expect(none.body.result?.content?.[0]?.text).toContain("this connection can act as");
  });

  test("send_message reports pending, held and bounced delivery hints", async () => {
    await addMessagingEnvironment("env-a", "project-mail", ["agent-a"]);
    await addMessagingEnvironment("env-c", "project-mail", ["agent-c"]);
    await storage.updateAgentMailboxPolicy("env-c", "agent-c", { inject: "idle" });
    const sender = server.connection("env-a", "project-mail", "host", "agent-a");
    const args = {
      requestId: "hint-pending",
      toEnvironmentId: "env-c",
      toTabId: "agent-c",
      body: "Inspect this.",
    };
    const call = (arguments_: typeof args) =>
      rpc(sender.url, sender.token, "tools/call", { name: "send_message", arguments: arguments_ });
    const pending = await call(args);
    expect(pending.body.result?.structuredContent).toMatchObject({
      placement: "pending-inject",
      deliveryHint: "queued, delivers when idle",
    });
    const message = pending.body.result?.structuredContent?.message as { id: string };
    const mailbox = await storage.getAgentMailMailbox("env-c", "agent-c");
    await storage.beginAgentMailInject(
      mailbox.descriptor.mailboxId,
      message.id,
      mailbox.descriptor.incarnationId,
    );
    // Idempotent send reads the current placement of the same message.
    const held = await call(args);
    expect(held.body.result?.structuredContent).toMatchObject({
      placement: "inject-held",
      message: { placementReason: "submitting" },
      deliveryHint: "held, delivery pending",
    });
    // A real worker report in an open delegation explains its turn-end hold,
    // even when the coordinator inherits the default Off policy.
    const now = new Date().toISOString();
    await storage.coordinators.mutateCoordinatorWorkspace("project-mail", () => ({
      version: COORDINATOR_WORKSPACE_VERSION,
      id: "hint-coordinator",
      projectId: "project-mail",
      executionPolicy: COORDINATOR_EXECUTION_POLICY,
      lifecycleState: "ready",
      conversations: [
        {
          id: "main",
          tabId: "main-tab",
          logicalSessionKey: "hint-main",
          title: "Coordinator",
          createdAt: now,
          mailboxIncarnationId: "hint-main-incarnation",
          role: "main",
          agent: "codex",
        },
      ],
      selectedConversationId: "main",
      repositoryContextRevision: 0,
      createdAt: now,
      updatedAt: now,
    }));
    await storage.coordinators.saveCoordinatorWorkflowAssociation({
      id: "hint-delegation",
      projectId: "project-mail",
      coordinatorId: "hint-coordinator",
      conversationId: "main",
      kind: "environment",
      resourceId: "env-a",
      requestId: "hint-delegate",
      createdAt: now,
    });
    await storage.coordinators.openCoordinatorDelegation(
      new WorkerTabCloseAdmission(),
      "hint-delegation",
      "agent-a",
    );
    await storage.synchronizeAgentMailboxes();
    const report = await call({
      ...args,
      requestId: "hint-report",
      toEnvironmentId: coordinatorRuntimeId("hint-coordinator", "main"),
      toTabId: "main-tab",
    });
    expect(report.body.result?.structuredContent).toMatchObject({
      placement: "inject-held",
      message: { placementReason: "delegation-running" },
      deliveryHint: "queued, delivers when the worker turn ends",
    });
    await storage.updateAgentMailboxPolicy("env-c", "agent-c", { mutedInbound: true });
    const bounced = await call({ ...args, requestId: "hint-bounced" });
    expect(bounced.body.result?.structuredContent).toMatchObject({
      placement: "bounced",
      deliveryHint: "bounced: recipient-muted",
    });
  });

  test("on a leaf, coordinator mail goes up by default and stays here only when named", async () => {
    await addMessagingEnvironment("env-a", "project-mail", ["agent-a"]);
    const now = new Date().toISOString();
    await storage.coordinators.mutateCoordinatorWorkspace("project-mail", () => ({
      version: COORDINATOR_WORKSPACE_VERSION,
      id: "leaf-coordinator",
      projectId: "project-mail",
      executionPolicy: COORDINATOR_EXECUTION_POLICY,
      lifecycleState: "ready",
      conversations: [
        {
          id: "main",
          tabId: "main-tab",
          logicalSessionKey: "leaf-main",
          title: "Coordinator",
          createdAt: now,
          mailboxIncarnationId: "leaf-main-incarnation",
          role: "main",
          agent: "codex",
        },
      ],
      selectedConversationId: "main",
      repositoryContextRevision: 0,
      createdAt: now,
      updatedAt: now,
    }));
    await storage.synchronizeAgentMailboxes();
    const enqueued: unknown[] = [];
    let state = emptyNodeMailState();
    let attached = true;
    const leaf = new LeafNodeMail(
      {
        load: async () => state,
        mutate: async (fn) => {
          const { next, result } = fn(state);
          if (next) state = next;
          return result;
        },
      },
      {
        attachedControllers: () =>
          attached ? [{ controllerId: "bk_cmd" as never, displayName: "Office desktop" }] : [],
        mostRecentControllerId: () => "bk_cmd" as never,
      },
      () => undefined,
    );
    await leaf.recordThread("remote-message", {
      controllerId: "bk_cmd" as never,
      controllerName: "Office desktop",
      coordinatorEnvironmentId: "remote",
      coordinatorTabId: "remote-tab",
    });
    storage.nodeMailRouter = {
      route: (input) => leaf.route(input),
      enqueue: async (_destination, item) => {
        enqueued.push(item);
        return { seq: 1 };
      },
    };
    const sender = server.connection("env-a", "project-mail", "host", "agent-a");
    const send = (requestId: string, toEnvironmentId: string) =>
      rpc(sender.url, sender.token, "tools/call", {
        name: "send_message",
        arguments: {
          requestId,
          toEnvironmentId,
          body: "Please build this.",
          replyToMessageId: "remote-message",
        },
      });

    const up = await send("default", "coordinator");
    expect(up.body.result?.structuredContent).toMatchObject({
      placement: "node-outbox",
      coordinator: "command node Office desktop",
    });
    expect(enqueued).toHaveLength(1);

    const explicit = await send("explicit", "command-node-coordinator");
    expect(explicit.body.result?.structuredContent).toMatchObject({ placement: "node-outbox" });
    expect(enqueued[1]).toMatchObject({ allowLocalFallback: false });
    attached = false;
    const unavailable = await send("unavailable", "command-node-coordinator");
    expect(unavailable.body.result?.isError).toBe(true);
    expect(JSON.stringify(unavailable.body.result)).toContain("not controlled by a command node");
    attached = true;
    const local = await send("named", "local-coordinator");
    expect(local.body.result?.structuredContent).toMatchObject({
      coordinator: "this machine",
      message: {
        toEnvironmentId: coordinatorRuntimeId("leaf-coordinator", "main"),
        toTabId: "main-tab",
      },
    });
    expect(enqueued).toHaveLength(2);
  });

  test("binds messaging actions to the credential's tab and covers send/read/ack/reply/status", async () => {
    await addMessagingEnvironment("env-a", "project-mail", ["agent-a", "agent-b"]);
    await addMessagingEnvironment("env-c", "project-mail", ["agent-c"]);
    const sender = server.connection("env-a", "project-mail", "host", "agent-a");
    const recipient = server.connection("env-c", "project-mail", "host", "agent-c");

    const spoofed = await rpc(sender.url, sender.token, "tools/call", {
      name: "send_message",
      arguments: {
        requestId: "spoof",
        fromTabId: "agent-b",
        toEnvironmentId: "env-c",
        toTabId: "agent-c",
        body: "wrong identity",
      },
    });
    expect(spoofed.body.result?.isError).toBe(true);
    expect(spoofed.body.result?.content?.[0]?.text).toContain("another tab");

    const sent = await rpc(sender.url, sender.token, "tools/call", {
      name: "send_message",
      arguments: {
        requestId: "mail-1",
        fromTabId: "agent-a",
        toEnvironmentId: "env-c",
        toTabId: "agent-c",
        body: "Please inspect the parser",
      },
    });
    const sentMessage = sent.body.result?.structuredContent?.message as {
      id: string;
      body?: string;
    };
    expect(sentMessage.id).toBeString();
    expect(sentMessage.body).toBeUndefined();

    const inbox = await rpc(recipient.url, recipient.token, "tools/call", {
      name: "check_inbox",
      arguments: { tabId: "agent-c" },
    });
    const inboxMessages = inbox.body.result?.structuredContent?.messages as Array<
      Record<string, unknown>
    >;
    expect(inboxMessages).toEqual([expect.objectContaining({ id: sentMessage.id })]);
    expect("body" in inboxMessages[0]!).toBe(false);
    const read = await rpc(recipient.url, recipient.token, "tools/call", {
      name: "read_message",
      arguments: { tabId: "agent-c", messageId: sentMessage.id },
    });
    expect(read.body.result?.structuredContent?.message).toMatchObject({
      id: sentMessage.id,
      body: "Please inspect the parser",
    });

    const replied = await rpc(recipient.url, recipient.token, "tools/call", {
      name: "reply_message",
      arguments: {
        requestId: "reply-1",
        fromTabId: "agent-c",
        messageId: sentMessage.id,
        body: "Done",
      },
    });
    const reply = replied.body.result?.structuredContent?.message as { id: string };
    expect(reply.id).toBeString();
    expect(await storage.getAgentMailMessage("env-c", "agent-c", sentMessage.id)).toMatchObject({
      ackedAt: expect.any(String),
    });

    const status = await rpc(recipient.url, recipient.token, "tools/call", {
      name: "get_message_status",
      arguments: { fromTabId: "agent-c", messageId: reply.id },
    });
    expect(status.body.result?.structuredContent?.message).toMatchObject({ id: reply.id });

    const crossTabRead = await rpc(sender.url, sender.token, "tools/call", {
      name: "check_inbox",
      arguments: { tabId: "agent-b" },
    });
    expect(crossTabRead.body.result?.isError).toBe(true);
  });

  test("builds messaging instructions with one directory read instead of one read per tab", async () => {
    await addMessagingEnvironment("env-mail", "project-mail", ["agent-a", "agent-b", "agent-c"]);
    const connection = server.connection("env-mail", "project-mail", "host", "agent-a");
    const listMailboxes = storage.listAgentMailboxes.bind(storage);
    let directoryReads = 0;
    storage.listAgentMailboxes = async (options) => {
      directoryReads += 1;
      return listMailboxes(options);
    };
    storage.getAgentMailMailbox = async () => {
      throw new Error("per-mailbox instruction read");
    };

    const initialized = await rpc(connection.url, connection.token, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "instructions-test", version: "1.0.0" },
    });
    expect(initialized.response.status).toBe(200);
    expect(initialized.body.result?.instructions).toContain(
      "Your mailbox address is environment env-mail tab agent-a",
    );
    expect(directoryReads).toBe(1);
  });

  test("a shared connection's instructions name no mailbox, since they outlive its tabs", async () => {
    await addMessagingEnvironment("env-shared", "project-mail", [
      { id: "opencode-a", platform: "opencode" },
    ]);
    const connection = server.connection("env-shared", "project-mail", "host");
    let directoryReads = 0;
    const listMailboxes = storage.listAgentMailboxes.bind(storage);
    storage.listAgentMailboxes = async (options) => {
      directoryReads += 1;
      return listMailboxes(options);
    };
    const initialized = await rpc(connection.url, connection.token, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "instructions-test", version: "1.0.0" },
    });
    const instructions = String(initialized.body.result?.instructions);
    expect(instructions).toContain("This connection is shared by environment env-shared");
    expect(instructions).toContain("pass it as tabId");
    expect(instructions).not.toContain("opencode-a");
    expect(directoryReads).toBe(0);
  });

  test("reads the mailbox directory only for requests whose answer carries instructions", async () => {
    await addMessagingEnvironment("env-lean", "project-lean", ["agent-a"]);
    const connection = server.connection("env-lean", "project-lean", "host", "agent-a");
    const listMailboxes = storage.listAgentMailboxes.bind(storage);
    let directoryReads = 0;
    storage.listAgentMailboxes = async (options) => {
      directoryReads += 1;
      return listMailboxes(options);
    };

    const listed = await rpc(connection.url, connection.token, "tools/list");
    expect(listed.response.status).toBe(200);
    expect(listed.body.result?.tools?.map((tool) => tool.name)).toEqual(ALL_AGENT_TOOL_NAMES);
    const ticketList = await rpc(connection.url, connection.token, "tools/call", {
      name: "list_tickets",
      arguments: {},
    });
    expect(ticketList.body.result?.isError).not.toBe(true);
    expect(directoryReads).toBe(0);

    // A modern client reads the instructions from server/discover instead.
    const client = new McpClient(
      { name: "orkestrator-lean-instructions", version: "1.0.0" },
      { versionNegotiation: { mode: "auto" } },
    );
    const transport = new StreamableHTTPClientTransport(new URL(connection.url), {
      requestInit: { headers: { Authorization: `Bearer ${connection.token}` } },
    });
    try {
      await client.connect(transport);
      expect(client.getProtocolEra()).toBe("modern");
      expect(client.getInstructions()).toContain(
        "Your mailbox address is environment env-lean tab agent-a",
      );
    } finally {
      await client.close();
    }
    expect(directoryReads).toBeGreaterThan(0);
  });

  test("classifies which JSON-RPC bodies ask for the server instructions", () => {
    expect(agentMcpAnnounces({ jsonrpc: "2.0", id: 1, method: "initialize" })).toBe(true);
    expect(agentMcpAnnounces({ jsonrpc: "2.0", id: 1, method: "server/discover" })).toBe(true);
    expect(agentMcpAnnounces({ jsonrpc: "2.0", id: 1, method: "tools/list" })).toBe(false);
    expect(agentMcpAnnounces({ jsonrpc: "2.0", method: "notifications/initialized" })).toBe(false);
    expect(agentMcpAnnounces({ jsonrpc: "2.0", id: 1, result: {} })).toBe(false);
    expect(
      agentMcpAnnounces([
        { jsonrpc: "2.0", id: 1, method: "tools/list" },
        { jsonrpc: "2.0", id: 2, method: "initialize" },
      ]),
    ).toBe(true);
    // Unexpected shapes keep the old behaviour rather than lose instructions.
    expect(agentMcpAnnounces(null)).toBe(true);
    expect(agentMcpAnnounces({ method: 42 })).toBe(true);
  });

  test("enforces minute and daily mail limits with per-tab isolation", () => {
    const windows = new Map<string, number[]>();
    const tabA = { environmentId: "env", projectId: "project", tabId: "a" };
    const tabB = { environmentId: "env", projectId: "project", tabId: "b" };
    for (let index = 0; index < 30; index += 1) {
      consumeAgentMailRateLimit(windows, tabA, "read", index);
    }
    expect(() => consumeAgentMailRateLimit(windows, tabA, "read", 30)).toThrow("rate-limited");
    expect(() => consumeAgentMailRateLimit(windows, tabB, "read", 30)).not.toThrow();

    const daily = new Map<string, number[]>();
    for (let index = 0; index < 200; index += 1) {
      consumeAgentMailRateLimit(daily, tabA, "send", index * 60_000);
    }
    expect(() => consumeAgentMailRateLimit(daily, tabA, "send", 86_399_999)).toThrow(
      "rate-limited",
    );
    expect(() => consumeAgentMailRateLimit(daily, tabA, "send", 86_400_000)).not.toThrow();
  });

  test("negotiates MCP 2026-07-28 while retaining the legacy endpoint", async () => {
    await addMessagingEnvironment("env-modern", "project-modern", ["agent-modern"]);
    const connection = server.connection("env-modern", "project-modern", "host", "agent-modern");
    const client = new McpClient(
      { name: "orkestrator-modern-contract", version: "1.0.0" },
      { versionNegotiation: { mode: "auto" } },
    );
    const transport = new StreamableHTTPClientTransport(new URL(connection.url), {
      requestInit: {
        headers: { Authorization: `Bearer ${connection.token}` },
      },
    });

    try {
      await client.connect(transport);
      expect(client.getProtocolEra()).toBe("modern");
      expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(
        ALL_AGENT_TOOL_NAMES,
      );
    } finally {
      await client.close();
    }
  });

  test("a tab-scoped credential resolves list_mailboxes as that tab", async () => {
    await addMessagingEnvironment("env-tabs", "project-mail", ["tab-a", "tab-b"]);
    const first = server.connection("env-tabs", "project-mail", "host", "tab-a");
    const second = server.connection("env-tabs", "project-mail", "host", "tab-b");
    const client = new McpClient(
      { name: "orkestrator-tab-credential", version: "1.0.0" },
      { versionNegotiation: { mode: "auto" } },
    );
    const transport = new StreamableHTTPClientTransport(new URL(first.url), {
      requestInit: {
        headers: { Authorization: `Bearer ${first.token}` },
      },
    });

    try {
      await client.connect(transport);
      const listed = await client.callTool({ name: "list_mailboxes", arguments: {} });
      expect(listed.structuredContent).toMatchObject({
        identity: {
          environmentId: "env-tabs",
          tabId: "tab-a",
          resolved: "credential",
        },
      });
    } finally {
      await client.close();
    }

    const other = await rpc(second.url, second.token, "tools/call", {
      name: "list_mailboxes",
      arguments: {},
    });
    expect(other.body.result?.structuredContent?.identity).toEqual({
      environmentId: "env-tabs",
      tabId: "tab-b",
      title: expect.any(String),
      resolved: "credential",
    });
  });

  test("omits messaging tools immediately when messaging is disabled", async () => {
    const connection = server.connection("env-disabled", "project-disabled", "host");
    const config = await storage.loadConfig();
    config.global.agentMessaging = {
      ...config.global.agentMessaging!,
      enabled: false,
    };
    await storage.saveConfig(config);

    const listed = await rpc(connection.url, connection.token, "tools/list");
    expect(listed.body.result?.tools?.map((tool) => tool.name)).toEqual([
      "list_tickets",
      "get_ticket",
      "create_ticket",
      "update_ticket",
      "add_ticket_comment",
      "list_ticket_labels",
      "create_ticket_label",
      "set_ticket_label",
      "get_project_notes",
    ]);
  });

  test("creates, reads, updates, comments on, and paginates project tickets", async () => {
    const connection = server.connection("env-1", "project-1", "host");
    const changes: Array<{ resource: string; id: string }> = [];
    storage.setResourceChangeListener((change) => changes.push(change));

    const created = await rpc(connection.url, connection.token, "tools/call", {
      name: "create_ticket",
      arguments: {
        title: "  Agent tools  ",
        priority: "critical",
        description: "Let agents maintain the board.",
        acceptanceCriteria: "Reads and writes are project scoped.",
        status: "in-progress",
      },
    });
    const ticket = created.body.result?.structuredContent?.ticket as {
      id: string;
      title: string;
      status: string;
    };
    expect(ticket).toMatchObject({
      title: "Agent tools",
      priority: "critical",
      status: "in-progress",
    });

    const updated = await rpc(connection.url, connection.token, "tools/call", {
      name: "update_ticket",
      arguments: { ticketId: ticket.id, status: "review", priority: "low" },
    });
    expect(updated.body.result?.structuredContent?.ticket).toMatchObject({ priority: "low" });
    expect((updated.body.result!.structuredContent!.ticket as { status: string }).status).toBe(
      "review",
    );

    const commented = await rpc(connection.url, connection.token, "tools/call", {
      name: "add_ticket_comment",
      arguments: { ticketId: ticket.id, text: "Implementation complete." },
    });
    expect(
      (
        commented.body.result!.structuredContent!.ticket as {
          comments: Array<{ text: string }>;
        }
      ).comments,
    ).toEqual([expect.objectContaining({ text: "Implementation complete." })]);

    const read = await rpc(connection.url, connection.token, "tools/call", {
      name: "get_ticket",
      arguments: { ticketId: ticket.id },
    });
    expect(read.body.result?.structuredContent?.ticket).toMatchObject({
      id: ticket.id,
      acceptanceCriteria: "Reads and writes are project scoped.",
      status: "review",
    });

    const listed = await rpc(connection.url, connection.token, "tools/call", {
      name: "list_tickets",
      arguments: { status: "review", limit: 1, offset: 0 },
    });
    expect(listed.body.result?.structuredContent).toMatchObject({
      total: 1,
      hasMore: false,
      tickets: [expect.objectContaining({ id: ticket.id, commentCount: 1 })],
    });
    expect(changes).toHaveLength(3);
    expect(
      changes.every((change) => change.resource === "kanban" && change.id === "project-1"),
    ).toBe(true);
  });

  test("labels project tickets: create, set, list and replace", async () => {
    const connection = server.connection("env-labels", "project-labels", "host");
    const call = async (name: string, args: Record<string, unknown>) =>
      (await rpc(connection.url, connection.token, "tools/call", { name, arguments: args })).body
        .result?.structuredContent as Record<string, unknown>;
    const created = await call("create_ticket", { title: "Labelled", labels: ["bug"] });
    const ticket = created.ticket as { id: string; labels: string[] };
    expect(ticket.labels).toEqual(["bug"]);

    expect(
      await call("create_ticket_label", { name: "Needs design", color: "#a855f7" }),
    ).toMatchObject({ created: true, label: { name: "Needs design", color: "#a855f7" } });
    const set = await call("set_ticket_label", { ticketId: ticket.id, name: "NEEDS DESIGN" });
    expect((set.ticket as { labels: string[] }).labels).toEqual(["bug", "Needs design"]);
    expect(await call("list_ticket_labels", {})).toMatchObject({
      total: 2,
      labels: [
        { name: "Needs design", ticketCount: 1 },
        { name: "bug", ticketCount: 1 },
      ],
    });
    const removed = await call("set_ticket_label", {
      ticketId: ticket.id,
      name: "bug",
      present: false,
    });
    expect((removed.ticket as { labels: string[] }).labels).toEqual(["Needs design"]);
    const replaced = await call("update_ticket", { ticketId: ticket.id, labels: [] });
    expect((replaced.ticket as { labels: string[] }).labels).toEqual([]);
    const listed = await call("list_tickets", {});
    expect(listed.tickets).toEqual([expect.objectContaining({ id: ticket.id, labels: [] })]);

    const other = server.connection("env-other", "project-other", "host");
    const hidden = await rpc(other.url, other.token, "tools/call", {
      name: "set_ticket_label",
      arguments: { ticketId: ticket.id, name: "leak" },
    });
    expect(hidden.body.result?.isError).toBe(true);
  });

  test("paginates ticket lists and comments across later pages", async () => {
    const connection = server.connection("env-1", "project-1", "host");
    const tickets = await Promise.all([
      storage.kanban.addKanbanTask("project-1", "First", ""),
      storage.kanban.addKanbanTask("project-1", "Second", ""),
      storage.kanban.addKanbanTask("project-1", "Third", ""),
    ]);
    for (let index = 0; index < 12; index += 1) {
      await storage.kanban.addKanbanComment(tickets[0]!.id, `Comment ${index}`);
    }

    const firstPage = await rpc(connection.url, connection.token, "tools/call", {
      name: "list_tickets",
      arguments: { offset: 0, limit: 2 },
    });
    expect(firstPage.body.result?.structuredContent).toMatchObject({
      total: 3,
      hasMore: true,
      tickets: [{ id: tickets[0]!.id }, { id: tickets[1]!.id }],
    });
    const secondPage = await rpc(connection.url, connection.token, "tools/call", {
      name: "list_tickets",
      arguments: { offset: 2, limit: 2 },
    });
    expect(secondPage.body.result?.structuredContent).toMatchObject({
      total: 3,
      hasMore: false,
      tickets: [{ id: tickets[2]!.id }],
    });

    const comments = await rpc(connection.url, connection.token, "tools/call", {
      name: "get_ticket",
      arguments: { ticketId: tickets[0]!.id, commentOffset: 10, commentLimit: 2 },
    });
    expect(comments.body.result?.structuredContent?.ticket).toMatchObject({
      commentCount: 12,
      commentOffset: 10,
      commentLimit: 2,
      hasMoreComments: false,
      comments: [{ text: "Comment 10" }, { text: "Comment 11" }],
    });
  });

  test("creates and updates structured tickets with sections", async () => {
    const connection = server.connection("env-1", "project-1", "host");
    const created = await rpc(connection.url, connection.token, "tools/call", {
      name: "create_ticket",
      arguments: {
        title: "Brief",
        kind: "work-brief",
        sections: {
          problem: "Delivery policy conflicts.",
          acceptanceCriteria: ["Policy is a field"],
          delivery: { policy: "commit-only" },
        },
      },
    });
    const ticket = created.body.result?.structuredContent?.ticket as Record<string, unknown>;
    expect(ticket).toMatchObject({
      kind: "work-brief",
      deliveryPolicy: "commit-only",
      criteria: [{ id: "ac-1", text: "Policy is a field" }],
      description: "## Problem\n\nDelivery policy conflicts.\n\n## Delivery\n\nPolicy: commit-only",
      acceptanceCriteria: "- Policy is a field",
    });

    const updated = await rpc(connection.url, connection.token, "tools/call", {
      name: "update_ticket",
      arguments: {
        ticketId: ticket.id,
        sections: { problem: "", acceptanceCriteria: ["Policy is a field", "Shown in a tile"] },
      },
    });
    expect(updated.body.result?.structuredContent?.ticket).toMatchObject({
      kind: "work-brief",
      criteria: [
        { id: "ac-1", text: "Policy is a field" },
        { id: "ac-2", text: "Shown in a tile" },
      ],
      description: "## Delivery\n\nPolicy: commit-only",
    });

    const invalid = await rpc(connection.url, connection.token, "tools/call", {
      name: "update_ticket",
      arguments: { ticketId: ticket.id, sections: { delivery: { policy: "merge" } } },
    });
    expect(invalid.body.result?.isError).toBe(true);
  });

  // network-bytes 2031: update_ticket publishes sections and kind as
  // pointers to create_ticket's, and still checks calls against the full
  // schema, so it accepts and refuses exactly what it did before.
  test("update_ticket publishes no second copy of the sections schema and checks it all the same", async () => {
    const connection = server.connection("env-1", "project-1", "host");
    const listed = await rpc(connection.url, connection.token, "tools/list");
    const tools = listed.body.result?.tools as Array<{ name: string; inputSchema: any }>;
    const create = tools.find((tool) => tool.name === "create_ticket")!.inputSchema;
    const update = tools.find((tool) => tool.name === "update_ticket")!.inputSchema;
    expect(create.properties.priority.enum).toEqual(TICKET_PRIORITIES);
    for (const { criteria } of Object.values(TICKET_PRIORITY))
      expect(create.properties.priority.description).toContain(criteria);
    expect(update.properties.priority.enum).toEqual(TICKET_PRIORITIES);
    expect(update.properties.priority.description).toContain("create_ticket");
    expect(create.properties.sections.properties.acceptanceCriteria).toBeDefined();
    expect(update.properties.sections.properties).toBeUndefined();
    expect(update.properties.sections.description).toContain("create_ticket");
    expect(update.properties.kind.description).toBe("As in create_ticket.");
    expect(JSON.stringify(update)).not.toContain(create.properties.sections.description);

    const ticket = await storage.kanban.addKanbanTask("project-1", "Valid", "");
    for (const sections of [
      { unknown: "x" },
      { summary: "x".repeat(100_001) },
      { acceptanceCriteria: [""] },
      { custom: [{ title: "two\nlines", body: "" }] },
    ]) {
      const refused = await rpc(connection.url, connection.token, "tools/call", {
        name: "update_ticket",
        arguments: { ticketId: ticket.id, sections },
      });
      expect(refused.body.result?.isError).toBe(true);
    }
    const kind = await rpc(connection.url, connection.token, "tools/call", {
      name: "update_ticket",
      arguments: { ticketId: ticket.id, kind: "epic" },
    });
    expect(kind.body.result?.isError).toBe(true);
    expect(
      (await storage.kanban.getKanbanTasks("project-1")).find((t) => t.id === ticket.id),
    ).toMatchObject({
      title: "Valid",
      description: "",
    });
  });

  test("rejects schema boundaries and an update with no editable fields", async () => {
    const connection = server.connection("env-1", "project-1", "host");
    const ticket = await storage.kanban.addKanbanTask("project-1", "Valid", "");
    const invalidCalls = [
      { name: "create_ticket", arguments: { title: "" } },
      { name: "create_ticket", arguments: { title: "Test", priority: "urgent" } },
      { name: "update_ticket", arguments: { ticketId: ticket.id, priority: "urgent" } },
      { name: "create_ticket", arguments: { title: "x".repeat(501) } },
      {
        name: "create_ticket",
        arguments: { title: "Valid", description: "x".repeat(100_001) },
      },
      { name: "create_ticket", arguments: { title: "Valid", status: "invalid" } },
      { name: "get_ticket", arguments: { ticketId: "", commentLimit: 1 } },
      { name: "get_ticket", arguments: { ticketId: ticket.id, commentLimit: 11 } },
      { name: "list_tickets", arguments: { offset: -1 } },
      { name: "list_tickets", arguments: { limit: 201 } },
      { name: "update_ticket", arguments: { ticketId: ticket.id } },
      {
        name: "add_ticket_comment",
        arguments: { ticketId: ticket.id, text: "x".repeat(20_001) },
      },
    ];
    for (const call of invalidCalls) {
      const result = await rpc(connection.url, connection.token, "tools/call", call);
      expect(result.body.result?.isError).toBe(true);
    }

    const boundary = await rpc(connection.url, connection.token, "tools/call", {
      name: "create_ticket",
      arguments: {
        title: "x".repeat(500),
        description: "x".repeat(100_000),
        acceptanceCriteria: "x".repeat(100_000),
      },
    });
    expect(boundary.body.result?.isError).not.toBe(true);
  });

  test("keeps credentials project scoped and revokes them with the environment", async () => {
    const projectOne = server.connection("env-1", "project-1", "host");
    const projectTwo = server.connection("env-2", "project-2", "host");
    const projectTwoFromContainer = server.connection("env-2", "project-2", "container");
    const hidden = await storage.kanban.addKanbanTask("project-2", "Other project", "secret");

    expect(projectTwoFromContainer.url).toStartWith("http://host.docker.internal:");
    expect(projectTwoFromContainer.token).toBe(projectTwo.token);

    const crossProjectRead = await rpc(projectOne.url, projectOne.token, "tools/call", {
      name: "get_ticket",
      arguments: { ticketId: hidden.id },
    });
    expect(crossProjectRead.body.result?.isError).toBe(true);
    expect(crossProjectRead.body.result?.content?.[0]?.text).toContain("not found in this project");

    const ownProjectRead = await rpc(projectTwo.url, projectTwo.token, "tools/call", {
      name: "get_ticket",
      arguments: { ticketId: hidden.id },
    });
    expect(ownProjectRead.body.result?.structuredContent?.ticket).toMatchObject({
      id: hidden.id,
    });

    for (const mutation of [
      { name: "update_ticket", arguments: { ticketId: hidden.id, title: "Leaked" } },
      { name: "add_ticket_comment", arguments: { ticketId: hidden.id, text: "Leaked" } },
    ]) {
      const result = await rpc(projectOne.url, projectOne.token, "tools/call", mutation);
      expect(result.body.result?.isError).toBe(true);
    }
    expect((await storage.kanban.getKanbanTasks("project-2"))[0]).toMatchObject({
      title: "Other project",
      comments: [],
    });

    const firstTab = server.connection("env-1", "project-1", "host", "tab-1");
    const secondTab = server.connection("env-1", "project-1", "host", "tab-2");
    server.revokeTab("env-1", "tab-1");
    expect((await rpc(firstTab.url, firstTab.token, "tools/list")).response.status).toBe(401);
    expect((await rpc(secondTab.url, secondTab.token, "tools/list")).response.status).toBe(200);
    expect((await rpc(projectOne.url, projectOne.token, "tools/list")).response.status).toBe(200);

    server.revokeEnvironment("env-1");
    const revoked = await rpc(projectOne.url, projectOne.token, "tools/list");
    expect(revoked.response.status).toBe(401);
    expect(revoked.response.headers.get("www-authenticate")).toContain("Bearer");

    const reScoped = server.connection("env-2", "project-3", "host");
    expect(reScoped.token).not.toBe(projectTwo.token);
    const staleScope = await rpc(projectTwo.url, projectTwo.token, "tools/list");
    expect(staleScope.response.status).toBe(401);
    expect((await rpc(reScoped.url, reScoped.token, "tools/list")).response.status).toBe(200);
  });

  test("rejects invalid credentials, malformed JSON, and oversized bodies", async () => {
    const connection = server.connection("env-1", "project-1", "host");
    const unauthorized = await fetch(connection.url, {
      method: "POST",
      headers: {
        Authorization: "Bearer invalid-invalid-invalid-invalid",
        "content-type": "application/json",
      },
      body: "{}",
    });
    expect(unauthorized.status).toBe(401);

    const malformed = await fetch(connection.url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${connection.token}`,
        "content-type": "application/json",
      },
      body: "{",
    });
    expect(malformed.status).toBe(400);

    const declaredOversized = await fetch(connection.url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${connection.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ padding: "x".repeat(512 * 1024) }),
    });
    expect(declaredOversized.status).toBe(413);
  });

  test("returns 404 and 405 at the HTTP boundary", async () => {
    const connection = server.connection("env-1", "project-1", "host");
    const missing = await rawRequest(connection.url, connection.token, {
      path: "/missing",
    });
    expect(missing.status).toBe(404);

    const wrongMethod = await rawRequest(connection.url, connection.token, {
      method: "GET",
    });
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.allow).toBe("POST");
  });

  test("surfaces storage errors as tool failures without killing the listener", async () => {
    const connection = server.connection("env-1", "project-1", "host");
    const original = storage.kanban.getKanbanTasks.bind(storage.kanban);
    storage.kanban.getKanbanTasks = async () => {
      throw new Error("injected storage failure");
    };
    const failed = await rpc(connection.url, connection.token, "tools/call", {
      name: "list_tickets",
      arguments: {},
    });
    expect(failed.response.status).toBe(200);
    expect(failed.body.result?.isError).toBe(true);
    expect(failed.body.result?.content?.[0]?.text).toContain("injected storage failure");

    storage.kanban.getKanbanTasks = original;
    const recovered = await rpc(connection.url, connection.token, "tools/call", {
      name: "list_tickets",
      arguments: {},
    });
    expect(recovered.body.result?.isError).not.toBe(true);
  });

  test("serializes lifecycle calls and recovers from bind failures", async () => {
    await Promise.all([server.start(), server.start()]);
    const first = server.connection("env-1", "project-1", "host");
    expect((await rpc(first.url, first.token, "tools/list")).response.status).toBe(200);

    await Promise.all([server.stop(), server.stop()]);
    expect(() => server.connection("env-1", "project-1", "host")).toThrow("not running");
    await server.start();
    const restarted = server.connection("env-1", "project-1", "host");
    expect((await rpc(restarted.url, restarted.token, "tools/list")).response.status).toBe(200);

    const invalid = new AgentToolsServer(storage, "not-a-bind-address.invalid");
    await expect(invalid.start()).rejects.toThrow();
    await expect(invalid.stop()).resolves.toBeUndefined();
  });

  test("keeps an authenticated in-flight read stable across revocation", async () => {
    const connection = server.connection("env-1", "project-1", "host");
    const original = storage.kanban.getKanbanTasks.bind(storage.kanban);
    let releaseRead!: () => void;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    storage.kanban.getKanbanTasks = async (projectId) => {
      markStarted();
      await blocked;
      return await original(projectId);
    };

    const inFlight = rpc(connection.url, connection.token, "tools/call", {
      name: "list_tickets",
      arguments: {},
    });
    await started;
    server.revokeEnvironment("env-1");
    releaseRead();
    expect((await inFlight).response.status).toBe(200);
    expect((await rpc(connection.url, connection.token, "tools/list")).response.status).toBe(401);
    storage.kanban.getKanbanTasks = original;
  });

  test("preserves concurrent comment writes", async () => {
    const connection = server.connection("env-1", "project-1", "host");
    const ticket = await storage.kanban.addKanbanTask("project-1", "Concurrent", "");
    await Promise.all(
      Array.from({ length: 12 }, (_, index) =>
        rpc(connection.url, connection.token, "tools/call", {
          name: "add_ticket_comment",
          arguments: { ticketId: ticket.id, text: `Comment ${index}` },
        }),
      ),
    );

    const saved = (await storage.kanban.getKanbanTasks("project-1"))[0]!;
    expect(saved.comments).toHaveLength(12);
    expect(new Set(saved.comments.map((comment) => comment.text)).size).toBe(12);
  });

  test("bounds large ticket responses and does not duplicate full content", async () => {
    const connection = server.connection("env-1", "project-1", "host");
    const marker = "unique-large-description-marker";
    const ticket = await storage.kanban.addKanbanTask(
      "project-1",
      "😀".repeat(500),
      marker + "\0".repeat(100_000),
      { acceptanceCriteria: "\0".repeat(100_000) },
    );
    for (let index = 0; index < 12; index += 1) {
      await storage.kanban.addKanbanComment(ticket.id, "\0".repeat(20_000));
    }

    const result = await rpc(connection.url, connection.token, "tools/call", {
      name: "get_ticket",
      arguments: { ticketId: ticket.id, commentLimit: 10 },
    });
    expect(Buffer.byteLength(result.rawText, "utf8")).toBeLessThan(512 * 1024);
    expect(result.rawText.split(marker)).toHaveLength(2);
    expect(result.body.result?.structuredContent?.ticket).toMatchObject({
      commentCount: 12,
      hasMoreComments: true,
      descriptionTruncated: true,
      acceptanceCriteriaTruncated: true,
    });
    const returnedComments = (
      result.body.result!.structuredContent!.ticket as {
        comments: Array<{ textTruncated?: boolean }>;
      }
    ).comments;
    expect(returnedComments).toHaveLength(10);
    expect(returnedComments.every((comment) => comment.textTruncated)).toBe(true);
  });
});
