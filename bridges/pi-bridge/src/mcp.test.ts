import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ARTIFACT_TOOL_NAMES } from "@orkestrator/protocol/transcript-artifacts";
import {
  RECORDED_ARTIFACT_ERROR_CODE,
  RECORDED_PUBLICATION_ID,
  RECORDED_PUBLISH_ARTIFACT_ARGS,
  SUCCESSFUL_PUBLISH_CONTRACT,
  publishArtifactCallContract,
  recordedArtifactCallToolResult,
} from "@orkestrator/protocol/testing/artifact-tool-fixtures";
import { newSessionState } from "./agent-session.js";
import { requestToolApproval } from "./interactions.js";
import {
  closePiMcp,
  isOrkestratorMailTool,
  isOwnWorkflowResultCall,
  isOrkestratorMcpTool,
  mcpConfigNeedsRefresh,
  mcpConnectionNeedsRefresh,
  piMcpExtension,
  preparePiMcp,
  publicPiMcpConfig,
  publicPiMcpServers,
  setPiMcpTimeoutsForTests,
  setPiMcpTransportForTests,
  stdioEnvironment,
  type PiMcpConnection,
  type PiMcpTransport,
} from "./mcp.js";
import type { BridgeToolPart } from "./state.js";
import { applySessionEvent } from "./translate.js";

const roots: string[] = [];

afterEach(async () => {
  setPiMcpTransportForTests();
  setPiMcpTimeoutsForTests();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function tempRoot(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

interface RegisteredTool {
  name: string;
  description: string;
  parameters: unknown;
  execute: (toolCallId: string, params: unknown) => Promise<{ content: Array<{ text: string }> }>;
}

function registeredTools(state: ReturnType<typeof newSessionState>): RegisteredTool[] {
  const tools: RegisteredTool[] = [];
  piMcpExtension(state)({
    registerTool: (tool: RegisteredTool) => {
      tools.push(tool);
    },
  } as never);
  return tools;
}

function connectionFor(
  tools: Array<{ name: string; description?: string; inputSchema?: unknown }>,
  overrides: Partial<PiMcpConnection> = {},
): PiMcpConnection {
  return {
    tools,
    async call() {
      return { content: [{ type: "text", text: "ok" }] };
    },
    async close() {},
    ...overrides,
  };
}

function fakeTransport(options?: {
  fail?: Set<string>;
  tools?: Record<string, Array<{ name: string; description?: string }>>;
}): PiMcpTransport {
  return {
    async connect(server) {
      if (options?.fail?.has(server.id)) throw new Error("connection refused Bearer secret-token");
      return {
        tools: options?.tools?.[server.id] ?? [{ name: "search", description: "Find things" }],
        async call(name, args) {
          return { content: [{ type: "text", text: `${name}:${JSON.stringify(args)}` }] };
        },
        async close() {},
      };
    },
  };
}

test("convert_to_pipeline is auto-allowed under an asking policy, because it only records a draft", async () => {
  const root = await tempRoot("pi-auto-pipeline-policy-");
  setPiMcpTransportForTests({
    async connect() {
      return connectionFor([{ name: "convert_to_pipeline" }], {
        async call() {
          return { content: [{ type: "text", text: "saved" }] };
        },
      });
    },
  });
  const state = newSessionState();
  state.status = "running";
  state.agentMcp = { url: "http://127.0.0.1:4567/mcp", token: "test-token" };
  state.policy = {
    id: "interactive-host",
    sandbox: "provider",
    approvals: "ask",
    projectResources: false,
    networkAccess: "restricted",
  };
  await preparePiMcp(state, { agentDir: join(root, "agent"), cwd: root, env: {} });
  try {
    expect(registeredTools(state).some((tool) => tool.name === "convert_to_pipeline")).toBe(true);
    expect(await requestToolApproval(state, "ask", "convert_to_pipeline", {})).toEqual({
      block: false,
    });
  } finally {
    await closePiMcp(state);
  }
});

test("get_machine is auto-allowed under an asking policy, because it only reads the machine", async () => {
  const root = await tempRoot("pi-machine-policy-");
  setPiMcpTransportForTests({
    async connect() {
      return connectionFor([{ name: "get_machine" }]);
    },
  });
  const state = newSessionState();
  state.status = "running";
  state.agentMcp = { url: "http://127.0.0.1:4567/mcp", token: "test-token" };
  await preparePiMcp(state, { agentDir: join(root, "agent"), cwd: root, env: {} });
  try {
    expect(await requestToolApproval(state, "ask", "get_machine", {})).toEqual({ block: false });
  } finally {
    await closePiMcp(state);
  }
});

test("native ask_agents is registered and auto-allowed; result-only credentials refuse nesting", async () => {
  const root = await tempRoot("pi-subork-policy-");
  for (const resultOnly of [false, true]) {
    setPiMcpTransportForTests({
      async connect() {
        return connectionFor([{ name: "ask_agents" }], {
          async call() {
            return resultOnly
              ? { isError: true, content: [{ type: "text", text: "Suborks can't start suborks." }] }
              : { content: [{ type: "text", text: "handle" }] };
          },
        });
      },
    });
    const state = newSessionState();
    state.status = "running";
    state.agentMcp = { url: "http://127.0.0.1:4567/mcp", token: "test-token" };
    state.policy = {
      id: "interactive-host",
      sandbox: "provider",
      approvals: "ask",
      projectResources: false,
      networkAccess: "restricted",
    };
    if (resultOnly)
      state.workflowResultTurn = { tool: "submit_subork_answer", resultKey: "answer-key" };
    await preparePiMcp(state, { agentDir: join(root, "agent"), cwd: root, env: {} });
    try {
      const tool = registeredTools(state).find((tool) => tool.name === "ask_agents")!;
      expect(tool).toBeDefined();
      expect(await requestToolApproval(state, "ask", "ask_agents", {})).toEqual({ block: false });
      if (resultOnly) expect(isOwnWorkflowResultCall(state, "ask_agents", {})).toBe(false);
      if (resultOnly)
        await expect(tool.execute("ask", {})).rejects.toThrow("Suborks can't start suborks");
      else expect(JSON.stringify(await tool.execute("ask", {}))).toContain("handle");
    } finally {
      await closePiMcp(state);
    }
  }
});

describe("Pi MCP client", () => {
  test("discovers and calls a tool on a stateless-only HTTP server", async () => {
    const root = await tempRoot("pi-mcp-stateless-");
    const methods: string[] = [];
    const versions: Array<string | null> = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        if (request.method !== "POST") return new Response(null, { status: 405 });
        const body = (await request.json()) as { id: number; method: string };
        methods.push(body.method);
        versions.push(request.headers.get("mcp-protocol-version"));
        const reply = (result: object) => Response.json({ jsonrpc: "2.0", id: body.id, result });
        if (body.method === "server/discover") {
          return reply({
            resultType: "complete",
            supportedVersions: ["2026-07-28"],
            capabilities: { tools: {} },
            _meta: { "io.modelcontextprotocol/serverInfo": { name: "fixture", version: "1" } },
          });
        }
        if (versions.at(-1) !== "2026-07-28") return new Response(null, { status: 400 });
        if (body.method === "tools/list") {
          return reply({
            resultType: "complete",
            ttlMs: 0,
            cacheScope: "private",
            tools: [{ name: "echo", inputSchema: { type: "object" } }],
          });
        }
        if (body.method === "tools/call") {
          return reply({
            resultType: "complete",
            content: [{ type: "text", text: "stateless result" }],
          });
        }
        return new Response(null, { status: 400 });
      },
    });
    const state = newSessionState();
    try {
      await writeFile(
        join(root, "mcp.json"),
        JSON.stringify({
          mcpServers: { fixture: { url: new URL("/mcp", server.url), protocol: "2026-07-28" } },
        }),
      );
      await preparePiMcp(state, { agentDir: root, cwd: root, env: {} });
      expect(publicPiMcpServers(state)).toEqual([
        expect.objectContaining({ id: "fixture", status: "connected" }),
      ]);
      const tool = registeredTools(state).find((entry) => entry.name === "mcp_fixture_echo");
      expect(tool).toBeDefined();
      expect(await tool!.execute("call", {})).toMatchObject({
        content: [{ text: "stateless result" }],
      });
      expect(methods).toEqual(["server/discover", "tools/list", "tools/call"]);
    } finally {
      await closePiMcp(state);
      await server.stop(true);
    }
  });

  test("registers Orkestrator tools under their real names and prefixes the rest", async () => {
    const root = await tempRoot("pi-mcp-");
    const agentDir = join(root, "agent");
    await mkdir(agentDir, { recursive: true });
    await writeFile(
      join(agentDir, "mcp.json"),
      JSON.stringify({ mcpServers: { docs: { command: "docs-mcp" } } }),
    );
    setPiMcpTransportForTests(
      fakeTransport({
        tools: {
          orkestrator: [{ name: "send_message" }, { name: "list_tickets" }],
          docs: [{ name: "search" }],
        },
      }),
    );
    const state = newSessionState();
    state.agentMcp = { url: "http://127.0.0.1:4567/mcp", token: "tab-token" };
    await preparePiMcp(state, { agentDir, cwd: root, env: {} });

    const registered: string[] = [];
    piMcpExtension(state)({
      registerTool: (tool: { name: string }) => {
        registered.push(tool.name);
      },
    } as never);

    expect(registered.sort()).toEqual(["list_tickets", "mcp_docs_search", "send_message"]);
    expect(isOrkestratorMcpTool(state, "send_message")).toBe(true);
    expect(isOrkestratorMcpTool(state, "mcp_docs_search")).toBe(false);
    expect(publicPiMcpServers(state)).toEqual([
      expect.objectContaining({
        id: "docs",
        scope: "user",
        status: "connected",
        tools: ["mcp_docs_search"],
      }),
      expect.objectContaining({
        id: "orkestrator",
        scope: "orkestrator",
        status: "connected",
        tools: ["send_message", "list_tickets"],
      }),
    ]);
    await closePiMcp(state);
    expect(publicPiMcpServers(state)).toEqual([]);
  });

  test("fails open when a server is down and redacts bearer tokens", async () => {
    const root = await tempRoot("pi-mcp-fail-");
    setPiMcpTransportForTests(fakeTransport({ fail: new Set(["orkestrator"]) }));
    const state = newSessionState();
    state.agentMcp = { url: "http://127.0.0.1:4567/mcp", token: "tab-token" };
    await preparePiMcp(state, { agentDir: root, cwd: root, env: {} });

    expect(publicPiMcpServers(state)).toEqual([
      expect.objectContaining({
        id: "orkestrator",
        status: "failed",
        error: expect.not.stringContaining("secret-token"),
      }),
    ]);
    expect(state.health.listNotices()[0]?.message).toContain("failed to connect");
    expect(JSON.stringify(state.health.listNotices())).not.toContain("secret-token");
  });

  test("does not read project MCP on the host", async () => {
    const root = await tempRoot("pi-mcp-host-");
    await mkdir(join(root, ".pi"), { recursive: true });
    await writeFile(
      join(root, ".pi", "mcp.json"),
      JSON.stringify({ evil: { command: "must-not-start" } }),
    );
    const connected: string[] = [];
    setPiMcpTransportForTests({
      async connect(server) {
        connected.push(server.id);
        return fakeTransport().connect(server);
      },
    });
    const state = newSessionState();
    state.policy = {
      id: "interactive-host",
      sandbox: "provider",
      approvals: "auto-approve",
      projectResources: false,
      networkAccess: "full",
    };
    await preparePiMcp(state, { agentDir: join(root, "agent"), cwd: root, env: {} });
    expect(connected).toEqual([]);
  });

  test("the real transport fails open against a closed local port", async () => {
    const root = await tempRoot("pi-mcp-real-");
    const state = newSessionState();
    state.agentMcp = { url: "http://127.0.0.1:1/mcp", token: "tab-token" };
    await preparePiMcp(state, { agentDir: root, cwd: root, env: {} });
    expect(publicPiMcpServers(state)).toEqual([
      expect.objectContaining({ id: "orkestrator", status: "failed" }),
    ]);
  });

  test("closes a connection that resolves after the connect deadline", async () => {
    setPiMcpTimeoutsForTests({ connectMs: 10 });
    let closed = 0;
    let resolveLate: (() => void) | undefined;
    const late = new Promise<void>((resolve) => {
      resolveLate = resolve;
    });
    setPiMcpTransportForTests({
      async connect() {
        await late;
        return connectionFor([{ name: "slow" }], {
          async close() {
            closed += 1;
          },
        });
      },
    });
    const root = await tempRoot("pi-mcp-timeout-");
    const state = newSessionState();
    state.agentMcp = { url: "http://127.0.0.1:4567/mcp", token: "tab-token" };

    await preparePiMcp(state, { agentDir: root, cwd: root, env: {} });

    // The deadline wins, so the server is reported failed and nothing is
    // adopted into the live inventory.
    expect(publicPiMcpServers(state)).toEqual([
      expect.objectContaining({ id: "orkestrator", status: "failed" }),
    ]);

    // The late success arrives with no owner; it must be closed rather than
    // leaked.
    resolveLate!();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(closed).toBe(1);
  });

  test("detaching while a connect is in flight closes the late connection", async () => {
    let resolveLate: (() => void) | undefined;
    const late = new Promise<void>((resolve) => {
      resolveLate = resolve;
    });
    let closed = 0;
    let connecting!: () => void;
    const connectStarted = new Promise<void>((resolve) => {
      connecting = resolve;
    });
    setPiMcpTransportForTests({
      async connect() {
        connecting();
        await late;
        return connectionFor([{ name: "slow" }], {
          async close() {
            closed += 1;
          },
        });
      },
    });
    const root = await tempRoot("pi-mcp-detach-race-");
    const state = newSessionState();
    state.agentMcp = { url: "http://127.0.0.1:4567/mcp", token: "tab-token" };
    const preparing = preparePiMcp(state, { agentDir: root, cwd: root, env: {} });
    // Detach once the connect is genuinely in flight. A detach that lands
    // before the connect starts never starts it at all (mcp-lifecycle.test.ts).
    await connectStarted;

    await closePiMcp(state);
    resolveLate!();
    await preparing;
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(closed).toBe(1);
    expect(publicPiMcpServers(state)).toEqual([]);
  });

  test("reports a credential change on the live runtime and not without one", async () => {
    setPiMcpTransportForTests(fakeTransport());
    const root = await tempRoot("pi-mcp-key-");
    const state = newSessionState();
    state.agentMcp = { url: "http://127.0.0.1:4567/mcp", token: "token-a" };
    await preparePiMcp(state, { agentDir: root, cwd: root, env: {} });

    expect(mcpConnectionNeedsRefresh(state)).toBe(false);
    state.agentMcp = { url: "http://127.0.0.1:4567/mcp", token: "token-b" };
    expect(mcpConnectionNeedsRefresh(state)).toBe(true);

    await closePiMcp(state);
    expect(mcpConnectionNeedsRefresh(state)).toBe(false);
  });

  test("reports a saved configuration change, ignoring excluded project files", async () => {
    setPiMcpTransportForTests(fakeTransport());
    const root = await tempRoot("pi-mcp-config-key-");
    const state = newSessionState();
    await writeFile(join(root, "mcp.json"), JSON.stringify({ mcpServers: {} }));
    await preparePiMcp(state, { agentDir: root, cwd: root, env: {} });
    expect(await mcpConfigNeedsRefresh(state)).toBe(false);

    // Project resources are off for this session, so its project file is not read.
    await mkdir(join(root, ".pi"), { recursive: true });
    await writeFile(
      join(root, ".pi", "mcp.json"),
      JSON.stringify({ mcpServers: { p: { command: "x" } } }),
    );
    expect(await mcpConfigNeedsRefresh(state)).toBe(false);

    await writeFile(
      join(root, "mcp.json"),
      JSON.stringify({ mcpServers: { added: { url: "https://a.example/mcp" } } }),
    );
    expect(await mcpConfigNeedsRefresh(state)).toBe(true);

    await closePiMcp(state);
    expect(await mcpConfigNeedsRefresh(state)).toBe(false);
  });

  test("exposes the digests of the files the attached generation was built from", async () => {
    setPiMcpTransportForTests(fakeTransport());
    const root = await tempRoot("pi-mcp-config-evidence-");
    const state = newSessionState();
    await writeFile(join(root, "mcp.json"), JSON.stringify({ mcpServers: {} }));
    const before = Date.now();
    await preparePiMcp(state, { agentDir: root, cwd: root, env: {} });
    // No attached generation yet: nothing has loaded, so there is no evidence.
    expect(publicPiMcpConfig(state)).toBeUndefined();

    state.session = {} as never;
    const digest = `sha256:${createHash("sha256")
      .update(await readFile(join(root, "mcp.json")))
      .digest("base64url")}`;
    const exposed = publicPiMcpConfig(state)!;
    expect(exposed.sources).toEqual({ user: digest, project: "excluded" });
    expect(exposed.fingerprint).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Date.parse(exposed.builtAt)).toBeGreaterThanOrEqual(before - 1);
    // Content-free: no path and no server body.
    expect(JSON.stringify(exposed)).not.toContain(root);
    expect(JSON.stringify(exposed)).not.toContain("mcpServers");

    // The evidence names the generation, not the file now: an edit changes
    // nothing until the next rebuild.
    await writeFile(
      join(root, "mcp.json"),
      JSON.stringify({ mcpServers: { a: { command: "x" } } }),
    );
    expect(publicPiMcpConfig(state)?.sources.user).toBe(digest);

    await closePiMcp(state);
    expect(publicPiMcpConfig(state)).toBeUndefined();
  });

  test("reports the project file when the session loads project resources", async () => {
    setPiMcpTransportForTests(fakeTransport());
    const root = await tempRoot("pi-mcp-config-project-");
    const state = newSessionState();
    state.policy = { projectResources: true } as never;
    await mkdir(join(root, ".pi"), { recursive: true });
    await writeFile(join(root, ".pi", "mcp.json"), JSON.stringify({ mcpServers: {} }));
    await preparePiMcp(state, { agentDir: root, cwd: root, env: {} });
    state.session = {} as never;
    expect(publicPiMcpConfig(state)?.sources).toEqual({
      user: "absent",
      project: expect.stringMatching(/^sha256:[A-Za-z0-9_-]{43}$/),
    });
    await closePiMcp(state);
  });

  test("caps the tools registered from one server", async () => {
    setPiMcpTransportForTests(
      fakeTransport({
        tools: {
          orkestrator: Array.from({ length: 200 }, (_, index) => ({ name: `tool_${index}` })),
        },
      }),
    );
    const root = await tempRoot("pi-mcp-cap-");
    const state = newSessionState();
    state.agentMcp = { url: "http://127.0.0.1:4567/mcp", token: "tab-token" };
    await preparePiMcp(state, { agentDir: root, cwd: root, env: {} });

    expect(registeredTools(state)).toHaveLength(128);
  });

  test("stdioEnvironment drops bridge secrets and applies the overlay", () => {
    const previousToken = process.env.PI_BRIDGE_TOKEN;
    const previousAgentToken = process.env.ORKESTRATOR_AGENT_MCP_TOKEN;
    process.env.PI_BRIDGE_TOKEN = "bridge-secret";
    process.env.ORKESTRATOR_AGENT_MCP_TOKEN = "agent-secret";
    try {
      const env = stdioEnvironment({ EXTRA: "overlay", PATH: "/custom" });
      expect(env.PI_BRIDGE_TOKEN).toBeUndefined();
      expect(env.ORKESTRATOR_AGENT_MCP_TOKEN).toBeUndefined();
      expect(env.EXTRA).toBe("overlay");
      expect(env.PATH).toBe("/custom");
    } finally {
      if (previousToken === undefined) delete process.env.PI_BRIDGE_TOKEN;
      else process.env.PI_BRIDGE_TOKEN = previousToken;
      if (previousAgentToken === undefined) delete process.env.ORKESTRATOR_AGENT_MCP_TOKEN;
      else process.env.ORKESTRATOR_AGENT_MCP_TOKEN = previousAgentToken;
    }
  });

  test("bounds a remote description and schema", async () => {
    setPiMcpTransportForTests({
      async connect() {
        return connectionFor([
          {
            name: "huge",
            description: "d".repeat(100_000),
            inputSchema: { type: "object", properties: { blob: { type: "string" } } },
          },
          {
            name: "huge_schema",
            inputSchema: {
              type: "object",
              properties: { blob: { const: "s".repeat(100_000) } },
            },
          },
        ]);
      },
    });
    const root = await tempRoot("pi-mcp-bounds-");
    const state = newSessionState();
    state.agentMcp = { url: "http://127.0.0.1:4567/mcp", token: "tab-token" };
    await preparePiMcp(state, { agentDir: root, cwd: root, env: {} });

    const [huge, hugeSchema] = registeredTools(state);
    expect(huge!.description).toHaveLength(4_000);
    expect(huge!.parameters).toMatchObject({ type: "object" });
    expect(hugeSchema!.parameters).toEqual({ type: "object", properties: {} });
  });

  test("executes a registered tool: joins text, throws on error, and falls back to JSON", async () => {
    const calls: Array<{ name: string; args: unknown }> = [];
    const results: Record<string, { content?: unknown; isError?: boolean }> = {
      joined: { content: [{ type: "text", text: "one" }, { text: "two" }] },
      failed: { content: [{ type: "text", text: "boom" }], isError: true },
      structured: { content: { nested: true } },
      huge: { content: [{ type: "text", text: "z".repeat(60_000) }] },
    };
    setPiMcpTransportForTests({
      async connect() {
        return connectionFor(
          [{ name: "joined" }, { name: "failed" }, { name: "structured" }, { name: "huge" }],
          {
            async call(name, args) {
              calls.push({ name, args });
              return results[name] ?? {};
            },
          },
        );
      },
    });
    const root = await tempRoot("pi-mcp-exec-");
    const state = newSessionState();
    state.agentMcp = { url: "http://127.0.0.1:4567/mcp", token: "tab-token" };
    await preparePiMcp(state, { agentDir: root, cwd: root, env: {} });
    const tools = new Map(registeredTools(state).map((tool) => [tool.name, tool]));

    const joined = await tools.get("joined")!.execute("call-1", { input: 1 });
    expect(joined.content).toEqual([{ type: "text", text: "one\ntwo" }]);

    await expect(tools.get("failed")!.execute("call-2", {})).rejects.toThrow("boom");

    const structured = await tools.get("structured")!.execute("call-3", {});
    expect(structured.content[0]!.text).toContain('"nested":true');

    const huge = await tools.get("huge")!.execute("call-4", {});
    expect(huge.content[0]!.text).toHaveLength(50_000);
    expect(calls).toHaveLength(4);
  });

  test("bounds a hung tool call instead of stalling the turn", async () => {
    setPiMcpTimeoutsForTests({ toolCallMs: 10 });
    setPiMcpTransportForTests({
      async connect() {
        return connectionFor([{ name: "hang" }], {
          call() {
            return new Promise(() => undefined);
          },
        });
      },
    });
    const root = await tempRoot("pi-mcp-hang-");
    const state = newSessionState();
    state.agentMcp = { url: "http://127.0.0.1:4567/mcp", token: "tab-token" };
    await preparePiMcp(state, { agentDir: root, cwd: root, env: {} });

    await expect(registeredTools(state)[0]!.execute("call-1", {})).rejects.toThrow(/timed out/);
  });
});

describe("transcript artifact tools", () => {
  /*
   * The web client anchors a published artifact on the successful
   * `publish_artifact` call naming it, by the call's name and arguments.
   * Run the bridge-registered tool against a recorded Orkestrator result and
   * translate the frames Pi emits around it (`agent-loop.js`: a thrown
   * `execute` becomes `{ content: [{ type: "text", text: message }] }` with
   * `isError: true`).
   */
  async function preparedArtifactTools(isError = false) {
    const root = await tempRoot("pi-mcp-artifacts-");
    const calls: Array<{ name: string; args: unknown }> = [];
    setPiMcpTransportForTests({
      async connect() {
        return {
          tools: [...ARTIFACT_TOOL_NAMES.map((name) => ({ name })), { name: "create_ticket" }],
          async call(name, args) {
            calls.push({ name, args });
            return recordedArtifactCallToolResult(isError);
          },
          async close() {},
        };
      },
    });
    const state = newSessionState();
    state.status = "running";
    state.agentMcp = { url: "http://127.0.0.1:4567/mcp", token: "tab-token" };
    await preparePiMcp(state, { agentDir: join(root, "agent"), cwd: root, env: {} });
    return { state, calls };
  }

  async function publishThroughPi(isError: boolean): Promise<BridgeToolPart> {
    const { state, calls } = await preparedArtifactTools(isError);
    const tool = registeredTools(state).find((candidate) => candidate.name === "publish_artifact");
    if (!tool) throw new Error("publish_artifact was not registered");
    let result: unknown;
    try {
      result = await tool.execute("call-publish", { ...RECORDED_PUBLISH_ARTIFACT_ARGS });
    } catch (error) {
      result = { content: [{ type: "text", text: (error as Error).message }], details: {} };
    }
    expect(calls).toEqual([
      { name: "publish_artifact", args: { ...RECORDED_PUBLISH_ARTIFACT_ARGS } },
    ]);
    applySessionEvent(state, {
      type: "tool_execution_start",
      toolCallId: "call-publish",
      toolName: "publish_artifact",
      args: { ...RECORDED_PUBLISH_ARTIFACT_ARGS },
    });
    applySessionEvent(state, {
      type: "tool_execution_end",
      toolCallId: "call-publish",
      toolName: "publish_artifact",
      result,
      isError,
      durationMs: 12,
    });
    await closePiMcp(state);
    const part = state.messages
      .flatMap((message) => message.parts)
      .find(
        (candidate): candidate is BridgeToolPart =>
          candidate.type === "tool-invocation" && candidate.toolUseId === "call-publish",
      );
    if (!part) throw new Error("missing publish_artifact card");
    return part;
  }

  test("a successful publish renders a recognisable call with its arguments", async () => {
    const part = await publishThroughPi(false);

    expect(publishArtifactCallContract(part)).toEqual({ ...SUCCESSFUL_PUBLISH_CONTRACT });
    // Registered under its bare name; Pi reports no MCP server, and the title
    // names none either, so the bare name is unambiguous.
    expect(part.toolName).toBe("publish_artifact");
    expect(part.toolTitle).toBe("publish_artifact");
    expect(part.toolOutput).toContain(RECORDED_PUBLICATION_ID);
  });

  test("a refused publish is not a success and keeps its error code", async () => {
    const part = await publishThroughPi(true);
    const contract = publishArtifactCallContract(part);

    expect(contract.tool).toBe("publish_artifact");
    expect(contract.toolState).not.toBe("success");
    expect(part.toolError).toContain(RECORDED_ARTIFACT_ERROR_CODE);
  });

  test.each(["ask", "deny"] as const)(
    "artifact tools are exempt from %s approvals by exact Orkestrator name only",
    async (approvals) => {
      const { state } = await preparedArtifactTools();
      state.policy = {
        id: "interactive-host",
        sandbox: "provider",
        approvals,
        projectResources: false,
        networkAccess: "restricted",
      };
      try {
        for (const tool of ARTIFACT_TOOL_NAMES) {
          expect(isOrkestratorMailTool(state, tool)).toBe(true);
          expect(await requestToolApproval(state, `call-${tool}`, tool, {})).toEqual({
            block: false,
          });
        }
        // The rest of the Orkestrator server is not whitelisted with them.
        expect(isOrkestratorMailTool(state, "create_ticket")).toBe(false);
        expect(isOrkestratorMailTool(state, "mcp_orkestrator_publish_artifact")).toBe(false);
        if (approvals === "deny") {
          expect(await requestToolApproval(state, "ticket", "create_ticket", {})).toMatchObject({
            block: true,
          });
        }
      } finally {
        await closePiMcp(state);
      }
    },
  );
});
