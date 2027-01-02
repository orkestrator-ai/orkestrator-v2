import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client as McpClient, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import { AGENT_MAIL_TOOL_NAMES } from "@orkestrator/protocol/agent-mail";
import { AgentToolListCache, isLoneToolList } from "./agent-tool-list-cache.js";
import { AgentToolsServer } from "./agent-tools.js";
import { StorageService } from "./storage/service.js";

/** Counts tool registrations, i.e. tool server builds, while a test runs. */
const realRegisterTool = McpServer.prototype.registerTool;
let registrations = 0;

describe("agent MCP tools/list cache", () => {
  let dataDir: string;
  let storage: StorageService;
  let server: AgentToolsServer;

  beforeEach(async () => {
    registrations = 0;
    McpServer.prototype.registerTool = function (this: McpServer, ...args: unknown[]) {
      registrations++;
      return (realRegisterTool as (...input: unknown[]) => unknown).apply(this, args);
    } as typeof realRegisterTool;
    dataDir = await mkdtemp(join(tmpdir(), "ork-agent-tool-list-cache-"));
    storage = new StorageService(dataDir);
    await storage.init();
    await storage.addProject({ id: "project-1", name: "Project", localPath: dataDir } as never);
    for (const id of ["env-1", "env-2"]) {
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
        environmentType: "local",
        worktreePath: dataDir,
      } as never);
    }
    server = new AgentToolsServer(storage, "127.0.0.1");
    await server.start();
  });

  afterEach(async () => {
    McpServer.prototype.registerTool = realRegisterTool;
    await server.stop();
    await rm(dataDir, { recursive: true, force: true });
  });

  async function list(connection: { url: string; token: string }, id = 1) {
    const response = await fetch(connection.url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${connection.token}`,
        Accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/list" }),
    });
    const text = await response.text();
    const line = text.startsWith("{")
      ? text
      : text
          .split("\n")
          .find((entry) => entry.startsWith("data: "))
          ?.slice("data: ".length);
    const body = JSON.parse(line ?? "{}") as { result?: { tools?: { name: string }[] } };
    return { text, names: body.result?.tools?.map((tool) => tool.name) ?? [] };
  }

  test("two lists for one scope build the server once", async () => {
    const connection = server.connection("env-1", "project-1", "host", "tab-1");
    const first = await list(connection);
    const built = registrations;
    expect(built).toBeGreaterThan(10);
    const second = await list(connection);
    expect(registrations).toBe(built);
    // The cached answer is the built one, byte for byte.
    expect(second.text).toBe(first.text);
    expect(first.names).toEqual(expect.arrayContaining([...AGENT_MAIL_TOOL_NAMES]));
  });

  test("a modern-era client is answered from the same cache", async () => {
    const connection = server.connection("env-1", "project-1", "host", "tab-1");
    const legacy = await list(connection);
    const client = new McpClient(
      { name: "tool-list-cache", version: "1.0.0" },
      { versionNegotiation: { mode: "auto" } },
    );
    const transport = new StreamableHTTPClientTransport(new URL(connection.url), {
      requestInit: { headers: { Authorization: `Bearer ${connection.token}` } },
    });
    try {
      await client.connect(transport);
      expect(client.getProtocolEra()).toBe("modern");
      const built = registrations;
      const listed = await client.listTools();
      expect(registrations).toBe(built);
      expect(listed.tools.map((tool) => tool.name)).toEqual(legacy.names);
    } finally {
      await client.close();
    }
  });

  test("a capability or settings change produces a different list at once", async () => {
    server.setLinearFileToolHost({
      offered: async () => true,
      download: async () => {
        throw new Error("not used");
      },
    });
    const connection = server.connection("env-1", "project-1", "host", "tab-1");
    expect((await list(connection)).names).toContain("download_linear_files");
    expect((await list(connection)).names).toContain("download_linear_files");

    // The read-only turn's credential may not write the workspace.
    const readOnly = { url: connection.url, token: connection.readOnlyToken! };
    expect((await list(readOnly)).names).not.toContain("download_linear_files");

    // A pipeline that starts owning the environment adds its tools at once.
    let offer: "start" | "read" | false = false;
    server.setLongCheckToolHost({
      offer: async () => offer,
      list: async () => ({ pipelineId: "pipeline", checks: [] }),
      start: async () => {
        throw new Error("not used");
      },
    });
    expect((await list(connection)).names).not.toContain("start_long_check");
    offer = "start";
    expect((await list(connection)).names).toContain("start_long_check");
    offer = "read";
    const readable = (await list(connection)).names;
    expect(readable).toContain("get_long_checks");
    expect(readable).not.toContain("start_long_check");
    offer = false;
    expect((await list(connection)).names).not.toContain("get_long_checks");

    // Turning agent mail off removes the mail tools from the next list.
    expect((await list(connection)).names).toContain("send_message");
    const config = await storage.loadConfig();
    config.global.agentMessaging = { ...config.global.agentMessaging!, enabled: false };
    await storage.saveConfig(config);
    expect((await list(connection)).names).not.toContain("send_message");
  });

  test("a scope never sees another scope's cached list", async () => {
    server.setLongCheckToolHost({
      offer: async ({ environmentId }) => (environmentId === "env-1" ? "start" : false),
      list: async () => ({ pipelineId: "pipeline", checks: [] }),
      start: async () => {
        throw new Error("not used");
      },
    });
    const owned = server.connection("env-1", "project-1", "host", "tab-1");
    const other = server.connection("env-2", "project-1", "host", "tab-1");
    expect((await list(owned)).names).toContain("start_long_check");
    expect((await list(other)).names).not.toContain("start_long_check");
    expect((await list(owned)).names).toContain("start_long_check");
  });

  test("a probe that changes before registration is served but not kept", async () => {
    let reads = 0;
    server.setKeyInformationToolHost({
      // The probe sees an owner; the registration a moment later does not.
      read: async () => (++reads % 2 === 1 ? ({} as never) : null),
      update: async () => {
        throw new Error("not used");
      },
    } as never);
    const connection = server.connection("env-1", "project-1", "host", "tab-1");
    expect((await list(connection)).names).not.toContain("get_key_information");
    const built = registrations;
    await list(connection);
    expect(registrations).toBeGreaterThan(built);
  });
});

describe("AgentToolListCache", () => {
  test("evicts the least recently used entry at its count bound", () => {
    const cache = new AgentToolListCache({ maxEntries: 2, maxBytes: 1_000_000 });
    cache.set("a", { tools: ["a"] });
    cache.set("b", { tools: ["b"] });
    expect(cache.get("a")).toEqual({ tools: ["a"] });
    cache.set("c", { tools: ["c"] });
    expect(cache.get("b")).toBeUndefined();
    expect(cache.get("a")).toEqual({ tools: ["a"] });
    expect(cache.get("c")).toEqual({ tools: ["c"] });
    expect(cache.stats().entries).toBe(2);
  });

  test("evicts at its byte bound and refuses an entry larger than it", () => {
    const cache = new AgentToolListCache({ maxEntries: 100, maxBytes: 200 });
    cache.set("a", { text: "x".repeat(40) });
    cache.set("b", { text: "y".repeat(40) });
    expect(cache.stats().entries).toBe(1);
    expect(cache.get("a")).toBeUndefined();
    expect(cache.stats().bytes).toBeLessThanOrEqual(200);
    cache.set("huge", { text: "z".repeat(500) });
    expect(cache.get("huge")).toBeUndefined();
    expect(cache.get("b")).toEqual({ text: "y".repeat(40) });
  });

  test("a hit cannot alter the kept list", () => {
    const cache = new AgentToolListCache();
    cache.set("a", { tools: [{ name: "one" }] });
    (cache.get("a")!.tools as { name: string }[]).push({ name: "two" });
    expect(cache.get("a")).toEqual({ tools: [{ name: "one" }] });
  });

  test("answers only a lone tools/list request", () => {
    expect(isLoneToolList({ jsonrpc: "2.0", id: 1, method: "tools/list" })).toBe(true);
    expect(isLoneToolList([{ jsonrpc: "2.0", id: 1, method: "tools/list" }])).toBe(false);
    expect(isLoneToolList({ jsonrpc: "2.0", id: 1, method: "tools/call" })).toBe(false);
    expect(isLoneToolList(null)).toBe(false);
  });
});
