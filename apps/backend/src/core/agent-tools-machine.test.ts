import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MachineLoadReport } from "@orkestrator/protocol/machine-load";
import { AgentToolsServer } from "./agent-tools.js";
import { APP_VERSION } from "./constants.js";
import { StorageService } from "./storage/service.js";
import { WorkflowResultService } from "./workflows/result-service.js";
import { WORKFLOW_RESULT_SESSION_HEADER } from "./workflows/result-session.js";

/** `get_machine` and the instructions' machine line, over the real agent tools endpoint. */

const LOAD: MachineLoadReport = {
  osFamily: "macos",
  os: "macOS 27.0",
  arch: "arm64",
  cpuCores: 18,
  totalRamGb: 64,
  latestSampleAgeSeconds: 12,
  load: [{ window: "5m", windowSeconds: 300, coveredSeconds: 300, cpuPercent: 21, ramPercent: 58 }],
};

type Result = {
  instructions?: string;
  tools?: Array<{ name: string; annotations?: Record<string, boolean> }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

let dataDir: string;
let storage: StorageService;
let server: AgentToolsServer;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "ork-agent-machine-"));
  storage = new StorageService(dataDir);
  await storage.init();
  await storage.addProject({ id: "project-1", name: "Project", localPath: dataDir } as never);
  for (const [id, environmentType] of [
    ["env-local", "local"],
    ["env-container", "containerized"],
  ] as const) {
    await storage.addEnvironment({
      id,
      projectId: "project-1",
      name: id,
      branch: "main",
      containerId: null,
      status: "running",
      prUrl: null,
      prState: null,
      hasMergeConflicts: null,
      createdAt: new Date(0).toISOString(),
      networkAccessMode: "restricted",
      order: 0,
      environmentType,
      worktreePath: dataDir,
    } as never);
  }
  await rename("Mill");
  server = new AgentToolsServer(storage, "127.0.0.1");
  server.setMachineToolHost({
    nodeId: async () => "bk_self",
    name: async () => (await storage.previewServices.getBackendProfile()).displayName,
    load: () => LOAD,
  });
  await server.start();
});

afterEach(async () => {
  await server.stop();
  await rm(dataDir, { recursive: true, force: true });
});

async function rename(displayName: string) {
  const { revision } = await storage.previewServices.getBackendProfile();
  await storage.previewServices.updateBackendProfile({ expectedRevision: revision, displayName });
}

async function rpc(
  environmentId: string,
  method: string,
  params: Record<string, unknown> = {},
  tabId: string | null = "tab-1",
): Promise<Result> {
  return await rpcOn(
    server.connection(environmentId, "project-1", "host", tabId ?? undefined),
    method,
    params,
  );
}

async function rpcOn(
  { url, token }: { url: string; token: string },
  method: string,
  params: Record<string, unknown> = {},
  headers: Record<string, string> = {},
): Promise<Result> {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json, text/event-stream",
      "content-type": "application/json",
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const text = await response.text();
  const json = text.startsWith("{")
    ? text
    : text
        .split("\n")
        .find((line) => line.startsWith("data: "))
        ?.slice("data: ".length);
  return (JSON.parse(json ?? "{}") as { result?: Result }).result ?? {};
}

const callMachine = (environmentId: string) =>
  rpc(environmentId, "tools/call", { name: "get_machine", arguments: {} });
const INITIALIZE_PARAMS = {
  protocolVersion: "2025-06-18",
  capabilities: {},
  clientInfo: { name: "machine-test", version: "1.0.0" },
};
const initialize = (tabId: string | null) =>
  rpc("env-local", "initialize", INITIALIZE_PARAMS, tabId);

describe("get_machine", () => {
  test("names the machine as the user does, with its OS and load", async () => {
    const result = await callMachine("env-local");
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({
      nodeId: "bk_self",
      name: "Mill",
      version: APP_VERSION,
      environmentType: "local",
      machine: { status: "ok", ...LOAD },
    });
  });

  test("tells a container's agent about the machine around it", async () => {
    expect((await callMachine("env-container")).structuredContent).toMatchObject({
      name: "Mill",
      environmentType: "containerized",
      machine: { os: "macOS 27.0" },
    });
  });

  test("follows a rename on the next call", async () => {
    await callMachine("env-local");
    await rename("Studio");
    expect((await callMachine("env-local")).structuredContent).toMatchObject({ name: "Studio" });
  });

  test("still gives the OS and load when the profile and identity cannot be read", async () => {
    const unreadable = async () => {
      throw new Error("ENOENT /home/secret-user/profile.json");
    };
    server.setMachineToolHost({ nodeId: unreadable, name: unreadable, load: () => LOAD });
    const result = await callMachine("env-local");
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({
      nodeId: null,
      name: null,
      version: APP_VERSION,
      environmentType: "local",
      machine: { status: "ok", ...LOAD },
    });
    expect(JSON.stringify(result)).not.toContain("secret");
  });

  test("is a read-only tool, listed only while the backend describes its machine", async () => {
    const listed = async () =>
      (await rpc("env-local", "tools/list")).tools?.find((tool) => tool.name === "get_machine");
    expect((await listed())?.annotations).toMatchObject({ readOnlyHint: true });
    server.setMachineToolHost(null);
    expect(await listed()).toBeUndefined();
  });
});

describe("the server instructions", () => {
  test("name the machine on a tab's own connection and on the shared one", async () => {
    for (const tabId of ["tab-1", null]) {
      expect((await initialize(tabId)).instructions).toContain(
        'This environment runs on the machine named "Mill" in Orkestrator',
      );
    }
  });

  test("leave the line out when the name cannot be read", async () => {
    server.setMachineToolHost({
      nodeId: async () => "bk_self",
      name: async () => {
        throw new Error("unreadable profile");
      },
      load: () => LOAD,
    });
    const { instructions } = await initialize("tab-1");
    expect(instructions).toContain("Kanban tickets");
    expect(instructions).not.toContain("runs on the machine named");
  });
});

describe("a workflow-result connection", () => {
  test.each(["codex", "opencode"] as const)(
    "tells a %s session nothing about the machine",
    async (provider) => {
      const results = new WorkflowResultService(dataDir);
      const restricted = new AgentToolsServer(storage, "127.0.0.1", results);
      restricted.setMachineToolHost({
        nodeId: async () => "bk_self",
        name: async () => "Mill",
        load: () => LOAD,
      });
      try {
        await restricted.start();
        const resultKey = crypto.randomUUID();
        await results.prepare({
          resultKey,
          kind: "feature-plan-state",
          environmentId: "env-local",
          projectId: "project-1",
          provider,
        });
        const connection = restricted.workflowResultConnection(
          "env-local",
          "project-1",
          "host",
          resultKey,
          provider,
        );
        // An OpenCode registration names the one session it belongs to.
        const headers: Record<string, string> =
          provider === "opencode" ? { [WORKFLOW_RESULT_SESSION_HEADER]: "ses_test" } : {};
        const { instructions } = await rpcOn(connection, "initialize", INITIALIZE_PARAMS, headers);
        expect(instructions).toBeTruthy();
        expect(instructions).not.toContain("Mill");
        expect(instructions).not.toContain("get_machine");
        const names = (await rpcOn(connection, "tools/list", {}, headers)).tools?.map(
          (tool) => tool.name,
        );
        expect(names).toContain("get_workflow_result_status");
        expect(names).not.toContain("get_machine");

        // The same backend's general connection does carry both.
        const general = restricted.connection("env-local", "project-1", "host", "tab-1");
        expect((await rpcOn(general, "initialize", INITIALIZE_PARAMS)).instructions).toContain(
          "Mill",
        );
      } finally {
        await restricted.stop();
        results.closeStorage();
      }
    },
  );
});
