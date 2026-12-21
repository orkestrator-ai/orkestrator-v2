import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { McpServerConfig, SDKCustomTool, SDKJsonValue } from "@cursor/sdk";
import { Client as McpClient, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { coordinatorResearchMcpServersFromEnv } from "@orkestrator/protocol/coordinator-web-research";
import { boundedWaitOrThrow } from "@orkestrator/protocol/node/bounded-wait";
import {
  nativeAgentAllowsUserMcpServer,
  nativeAgentRestrictsUserMcp,
  type NativeAgentExecutionPolicy,
  type NativeAgentMcpServer,
} from "@orkestrator/protocol/native-agent";
import { workingDirectory } from "./config.js";
import { COORDINATOR_SKILLS_SERVER } from "./coordinator-skills.js";
import { isObject, nonBlank, type JsonObject, type SessionState } from "./state.js";
import { sliceToBytes } from "./transcript.js";
import {
  ORKESTRATOR_ARTIFACT_MCP_PATH,
  ORKESTRATOR_ARTIFACT_MCP_SERVER_NAME,
} from "@orkestrator/protocol/transcript-artifacts";
import {
  isWorkflowResultAttemptTool,
  type WorkflowResultTurn,
  workflowResultTurnAllows,
} from "@orkestrator/protocol/workflow-results";

const AGENT_MCP_SERVER = "orkestrator";

/** SDK name for in-process custom tools. Remapped to Orkestrator in inventory. */
export const CURSOR_CUSTOM_USER_TOOLS_SERVER = "custom-user-tools";

const MAX_MCP_CONFIG_BYTES = 1024 * 1024;
const MAX_MCP_SERVERS = 64;
const MAX_MCP_TOOLS = 128;
/** Server and tool segments alike, matching the bound `runTools` already uses. */
const MAX_MCP_NAME_LENGTH = 128;
/** `mcp__` + server + `__` + tool, so a recorded name cannot outgrow its parts. */
const MAX_MCP_QUALIFIED_NAME_LENGTH =
  "mcp__".length + MAX_MCP_NAME_LENGTH + 2 + MAX_MCP_NAME_LENGTH;
/** Distinct call names retained per session. Names only, so this is small. */
const MAX_OBSERVED_MCP_TOOLS = 512;

export interface AgentMcpConnection {
  url: string;
  token: string;
  /**
   * A backend workflow turn's artifact-only connection: an
   * `orkestrator-artifacts` server at this connection's origin
   * (`/artifact-mcp`), authenticated by the turn's artifact grant.
   */
  artifacts?: { token: string };
}

export function parseAgentMcpConnection(value: unknown): AgentMcpConnection | undefined {
  if (!isObject(value)) return undefined;
  const url = typeof value.url === "string" ? value.url.trim() : "";
  const token = typeof value.token === "string" ? value.token.trim() : "";
  if (!url || !token || Buffer.byteLength(token, "utf8") > 1024) return undefined;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    const artifacts = isObject(value.artifacts) ? value.artifacts.token : undefined;
    return {
      url,
      token,
      ...(typeof artifacts === "string" &&
      artifacts.trim() &&
      Buffer.byteLength(artifacts, "utf8") <= 1024
        ? { artifacts: { token: artifacts.trim() } }
        : {}),
    };
  } catch {
    return undefined;
  }
}

/** Any change, the artifact grant included, re-attaches the agent with the new set. */
export function mcpConnectionKey(connection?: AgentMcpConnection): string {
  return connection
    ? JSON.stringify([connection.url, connection.token, connection.artifacts?.token ?? null])
    : "";
}

export interface CursorMcpResolutionPolicy {
  /**
   * A read-only coordinator must never receive repository-defined servers.
   * The `mcp` capability is granted so Orkestrator stays callable; that
   * grant must not widen to `.cursor/mcp.json`.
   */
  readOnly?: boolean;
  /** Session-level project-resource decision. False skips repository servers. */
  projectResources?: boolean;
  /**
   * The session selects its configured servers (graphs item 404,
   * `cursorUserMcpServerFilter`). The bridge then reads the user's
   * `~/.cursor/mcp.json` (and, with project resources, `.cursor/mcp.json`)
   * itself and keeps only the servers this admits, because the SDK would
   * otherwise load every server of its settings sources.
   */
  userServers?: (name: string) => boolean;
  /** Home directory holding `.cursor/mcp.json`; the process's own when absent. */
  configHome?: string;
}

/**
 * Which configured servers a session under `policy` may load (graphs item
 * 404): its `userMcpServers` selection minus its `mcp:<server>` denials.
 * `undefined` when the policy selects nothing and denies no server, so an
 * ordinary session keeps the SDK's own settings-source loading.
 */
export function cursorUserMcpServerFilter(
  policy: NativeAgentExecutionPolicy | undefined,
): ((name: string) => boolean) | undefined {
  if (!nativeAgentRestrictsUserMcp(policy)) return undefined;
  return (name) => nativeAgentAllowsUserMcpServer(policy, name);
}

/**
 * The SDK settings sources of an attach. A read-only coordinator loads none,
 * and so does a session that selects its MCP servers: every source would
 * also load its servers, and the SDK has no per-server switch. The cost is
 * that such a session also runs without the user's and the project's Cursor
 * rules and plugins.
 */
export function cursorSettingSources(
  policy: Pick<NativeAgentExecutionPolicy, "projectResources">,
  options: { readOnly: boolean; selectsServers: boolean },
): Array<"user" | "project" | "team" | "plugins"> {
  if (options.readOnly || options.selectsServers) return [];
  return policy.projectResources ? ["user", "project", "team", "plugins"] : ["user"];
}

/**
 * The servers `cursorMcpServers` fills from the backend's own credentials:
 * Orkestrator's agent tools (tab connection, or the process environment) and
 * a workflow turn's artifact grant. Only these may be trusted by name; any
 * other entry, however it is named, came from a settings file.
 */
export function injectedMcpServerNames(agentMcp?: AgentMcpConnection): string[] {
  const url = agentMcp?.url.trim() || process.env.ORKESTRATOR_AGENT_MCP_URL?.trim();
  const token = agentMcp?.token.trim() || process.env.ORKESTRATOR_AGENT_MCP_TOKEN?.trim();
  return [
    ...(url && token ? [AGENT_MCP_SERVER] : []),
    ...(agentMcp && agentMcp.artifacts?.token ? [ORKESTRATOR_ARTIFACT_MCP_SERVER_NAME] : []),
  ];
}

/**
 * Resolve the MCP launch set handed to Cursor's SDK.
 *
 * Project configuration (`.cursor/mcp.json`) is read only when the session's
 * policy turns project resources on: the container default, or an explicit
 * environment override. A session without a policy, and the host default,
 * leave it closed, so a cloned repository cannot make the host bridge execute
 * a command merely by containing that file. Read-only attaches skip it too and
 * return only the scoped Orkestrator entry. The Orkestrator server is
 * supplied by the backend in private environment variables or a per-tab
 * `agentMcp` body and wins a name collision.
 */
export async function cursorMcpServers(
  agentMcp?: AgentMcpConnection,
  policy?: CursorMcpResolutionPolicy,
): Promise<Record<string, McpServerConfig>> {
  const allowProject = policy?.readOnly !== true && policy?.projectResources === true;
  const select = policy?.readOnly !== true ? policy?.userServers : undefined;
  const servers: Record<string, McpServerConfig> = select
    ? Object.fromEntries(
        Object.entries({
          // The project file wins a same-name entry, as it does in Cursor.
          ...(await readMcpServersFile(
            join(policy?.configHome ?? homedir(), ".cursor", "mcp.json"),
          )),
          ...(allowProject ? await readProjectMcpServers() : {}),
        }).filter(([name]) => select(name)),
      )
    : allowProject
      ? await readProjectMcpServers()
      : {};
  const url = agentMcp?.url.trim() || process.env.ORKESTRATOR_AGENT_MCP_URL?.trim();
  const token = agentMcp?.token.trim() || process.env.ORKESTRATOR_AGENT_MCP_TOKEN?.trim();
  if (url && token) {
    servers.orkestrator = {
      type: "http",
      url,
      headers: { Authorization: `Bearer ${token}` },
    };
  }
  // Reserved like `orkestrator`: only the backend's turn grant may fill it.
  delete servers[ORKESTRATOR_ARTIFACT_MCP_SERVER_NAME];
  const artifactToken = agentMcp?.artifacts?.token;
  if (agentMcp && artifactToken) {
    servers[ORKESTRATOR_ARTIFACT_MCP_SERVER_NAME] = {
      type: "http",
      url: new URL(ORKESTRATOR_ARTIFACT_MCP_PATH, agentMcp.url).toString(),
      headers: { Authorization: `Bearer ${artifactToken}` },
    };
  }
  if (policy?.readOnly === true) {
    return Object.fromEntries(
      [AGENT_MCP_SERVER, ORKESTRATOR_ARTIFACT_MCP_SERVER_NAME]
        .filter((name) => servers[name] !== undefined)
        .map((name) => [name, servers[name]!]),
    );
  }
  return servers;
}

/**
 * Project settings load their own MCP servers in the SDK. Supplying those
 * servers inline too starts each process twice in SDK 1.0.37, despite its
 * documented name precedence. Keep the full resolution for inventory, but
 * inject only backend-owned entries when the SDK loads project settings.
 */
export function cursorInlineMcpServers(
  servers: Record<string, McpServerConfig>,
  projectSettingsLoaded: boolean,
): Record<string, McpServerConfig> {
  if (!projectSettingsLoaded) return servers;
  return Object.fromEntries(
    Object.entries(servers).filter(
      ([name]) => name === AGENT_MCP_SERVER || name === ORKESTRATOR_ARTIFACT_MCP_SERVER_NAME,
    ),
  );
}

const MAX_MCP_DESCRIPTION_BYTES = 4_000;
const MAX_MCP_SCHEMA_BYTES = 20_000;
/** Model-facing MCP tool result budget, measured in UTF-8 bytes. */
export const MAX_MCP_RESULT_BYTES = 50_000;
const CONNECT_TIMEOUT_MS = 3_000;
const TOOL_CALL_TIMEOUT_MS = 120_000;

let connectTimeoutMs = CONNECT_TIMEOUT_MS;
let toolCallTimeoutMs = TOOL_CALL_TIMEOUT_MS;
let testTransport: CursorMcpTransport | undefined;

export interface CursorMcpListedTool {
  name: string;
  description?: string;
  inputSchema?: unknown;
}

export interface CursorMcpConnection {
  tools: CursorMcpListedTool[];
  call(name: string, args: JsonObject): Promise<{ content?: unknown; isError?: boolean }>;
  close(): Promise<void>;
}

export interface CursorMcpTransport {
  /** `token` is absent for a research server, which takes no credential. */
  connect(
    url: string,
    token: string | undefined,
    signal?: AbortSignal,
  ): Promise<CursorMcpConnection>;
}

export interface HostedOrkestratorTools {
  customTools: Record<string, SDKCustomTool>;
  toolNames: string[];
  close(): Promise<void>;
}

export function setCursorMcpTransportForTests(transport?: CursorMcpTransport): void {
  testTransport = transport;
}

export function setCursorMcpTimeoutsForTests(options?: {
  connectMs?: number;
  toolCallMs?: number;
}): void {
  connectTimeoutMs = options?.connectMs ?? CONNECT_TIMEOUT_MS;
  toolCallTimeoutMs = options?.toolCallMs ?? TOOL_CALL_TIMEOUT_MS;
}

export const WORKFLOW_RESULT_CALL_REFUSAL =
  "This call is not part of this turn's own workflow result: name one of the turn's own result tools and its resultKey.";

/**
 * Why a hosted Orkestrator call must not run, or undefined when it may. Only a
 * graph activation's turn (one that declared slots) is gated, and only its
 * result-family tools: a submission or validation tool must name its own
 * slot's key, status and `report_progress` one of the turn's keys, and
 * `read_artifact` / `ask_human` must be listed for the turn. Every other tool
 * (mail, artifacts) and every other turn behaves as before; the attempt's
 * capability still decides on the backend.
 */
export function workflowResultCallRefusal(
  turn: WorkflowResultTurn | undefined,
  toolName: string,
  args: unknown,
): string | undefined {
  // Only a graph activation's turn (one with slots) is held here; a kind
  // tool's turn keeps today's behaviour, where the backend's refusal names
  // the attempt's own key.
  if (!turn?.slots || !isWorkflowResultAttemptTool(toolName)) return undefined;
  return workflowResultTurnAllows(turn, toolName, args) ? undefined : WORKFLOW_RESULT_CALL_REFUSAL;
}

/**
 * Host Orkestrator MCP tools in-process for a sandboxed coordinator attach.
 *
 * Cursor's SDK rejects HTTP MCP calls on a provider-sandbox + approvals-deny
 * session: the deny policy installs no approval callback, so those calls fail closed. Custom
 * tools run in this process and do not need that approval. Agent MCP down is
 * a notice, not a failed attach — the session can still inspect the checkout.
 */
export async function hostOrkestratorCustomTools(
  agentMcp?: AgentMcpConnection,
  health?: SessionState["health"],
  options?: {
    httpFallback?: boolean;
    /** The turn's declared workflow-result attempt, read at call time. */
    workflowResultTurn?: () => WorkflowResultTurn | undefined;
  },
): Promise<HostedOrkestratorTools | undefined> {
  const url = agentMcp?.url.trim() || process.env.ORKESTRATOR_AGENT_MCP_URL?.trim();
  const token = agentMcp?.token.trim() || process.env.ORKESTRATOR_AGENT_MCP_TOKEN?.trim();
  if (!url || !token) return undefined;
  return hostServerTools({
    url,
    token,
    name: (tool) => tool,
    describe: (tool, description) =>
      orkestratorDescription(description, `Orkestrator Control MCP tool ${tool}`),
    health,
    ...(options?.workflowResultTurn
      ? {
          refuse: (tool: string, args: JsonObject) =>
            workflowResultCallRefusal(options.workflowResultTurn?.(), tool, args),
        }
      : {}),
    failure: options?.httpFallback
      ? "Orkestrator MCP failed to connect in-process; this session will try the HTTP MCP client"
      : "Orkestrator MCP failed to connect; this coordinator session will continue without delegation tools",
  });
}

/**
 * Separates a research server's name from its tool's in a hosted tool name.
 * Orkestrator's own tools never contain it, and research server names cannot
 * (letters, digits and hyphens only), so the split is unambiguous.
 */
export const RESEARCH_TOOL_SEPARATOR = "__";

export interface HostedResearchTools extends HostedOrkestratorTools {
  serverNames: string[];
}

/**
 * Host a coordinator's research servers in-process, beside Orkestrator's tools.
 *
 * The launcher names them as process authority (Settings → Coordinator web
 * research), so they are read only in a coordinator process, never from a
 * request or a file. They are remote HTTPS servers that take no credential.
 * Each tool is offered as `<server>__<tool>`; a server that does not connect
 * is a notice, not a failed attach.
 */
export async function hostResearchCustomTools(
  health?: SessionState["health"],
  env: NodeJS.ProcessEnv = process.env,
): Promise<HostedResearchTools | undefined> {
  if (env.ORKESTRATOR_BRIDGE_EXECUTION_POLICY !== "coordinator-read-only") return undefined;
  const servers = coordinatorResearchMcpServersFromEnv(env);
  const hosted = await Promise.all(
    servers.map(async (server) => ({
      server,
      tools: await hostServerTools({
        url: server.url,
        name: (tool) => `${server.name}${RESEARCH_TOOL_SEPARATOR}${tool}`,
        describe: (tool, description) =>
          boundedText(description?.trim() || `Research MCP tool ${tool} from ${server.name}`),
        health,
        failure: `Research MCP server ${server.name} failed to connect; this coordinator session will continue without it`,
      }),
    })),
  );
  const connected = hosted.filter(
    (entry): entry is { server: (typeof servers)[number]; tools: HostedOrkestratorTools } =>
      entry.tools !== undefined,
  );
  if (connected.length === 0) return undefined;
  return {
    customTools: Object.assign({}, ...connected.map((entry) => entry.tools.customTools)),
    toolNames: connected.flatMap((entry) => entry.tools.toolNames),
    serverNames: connected.map((entry) => entry.server.name),
    close: async () => {
      await Promise.allSettled(connected.map((entry) => entry.tools.close()));
    },
  };
}

/**
 * The server and tool a hosted (`custom-user-tools`) call belongs to: a
 * research server's when the name carries the separator, else Orkestrator's.
 */
export function hostedToolOwner(tool: string): { server: string; tool: string } {
  const separator = tool.indexOf(RESEARCH_TOOL_SEPARATOR);
  return separator > 0
    ? {
        server: tool.slice(0, separator),
        tool: tool.slice(separator + RESEARCH_TOOL_SEPARATOR.length),
      }
    : { server: AGENT_MCP_SERVER, tool };
}

async function hostServerTools(input: {
  url: string;
  token?: string;
  name: (tool: string) => string;
  describe: (tool: string, description: string | undefined) => string;
  health?: SessionState["health"];
  failure: string;
  /** A fixed reason to refuse a call before it leaves this process. */
  refuse?: (remoteName: string, args: JsonObject) => string | undefined;
}): Promise<HostedOrkestratorTools | undefined> {
  let connection: CursorMcpConnection | undefined;
  try {
    connection = await connectWithTimeout(
      testTransport ?? defaultTransport,
      input.url,
      input.token,
    );
  } catch (error) {
    input.health?.recordNotice({
      message: input.failure,
      method: "mcp/connect",
      severity: "warning",
      source: "bridge",
      detail: publicMcpError(error),
    });
    return undefined;
  }
  const customTools: Record<string, SDKCustomTool> = {};
  const toolNames: string[] = [];
  for (const listed of connection.tools.slice(0, MAX_MCP_TOOLS)) {
    const remoteName = listed.name.trim();
    if (!remoteName || remoteName.length > MAX_MCP_NAME_LENGTH) continue;
    const name = input.name(remoteName);
    const inputSchema = toolInputSchema(listed.inputSchema);
    customTools[name] = {
      description: input.describe(remoteName, listed.description),
      ...(inputSchema ? { inputSchema } : {}),
      execute: async (args) => {
        const forwardedArgs = args === undefined || args === null ? {} : args;
        if (!isObject(forwardedArgs)) {
          return {
            content: [
              {
                type: "text" as const,
                text: "Invalid tool arguments: expected an object. When using CallDynamicTool, pass arguments as a raw object, never as quoted or JSON-stringified JSON.",
              },
            ],
            isError: true as const,
          };
        }
        const refusal = input.refuse?.(remoteName, forwardedArgs);
        if (refusal) {
          return { content: [{ type: "text" as const, text: refusal }], isError: true as const };
        }
        const result = await connection.call(remoteName, forwardedArgs);
        return {
          content: [{ type: "text" as const, text: formatMcpContent(result) }],
          ...(result.isError === true ? { isError: true } : {}),
        };
      },
    };
    toolNames.push(name);
  }
  if (toolNames.length === 0) {
    await connection.close().catch(() => undefined);
    return undefined;
  }
  return {
    customTools,
    toolNames,
    close: () => connection.close(),
  };
}

async function connectWithTimeout(
  transport: CursorMcpTransport,
  url: string,
  token: string | undefined,
): Promise<CursorMcpConnection> {
  const controller = new AbortController();
  try {
    // A connection that arrives after the deadline is closed on arrival
    // rather than left open and unowned.
    return await boundedWaitOrThrow(
      transport.connect(url, token, controller.signal),
      connectTimeoutMs,
      () => new Error("Orkestrator MCP timed out"),
      { onLate: (late) => late.close() },
    );
  } catch (error) {
    // Timed out or failed: abort whatever the attempt still has in flight.
    if (!controller.signal.aborted) controller.abort();
    throw error;
  }
}

const defaultTransport: CursorMcpTransport = {
  async connect(url, token, signal) {
    const client = new McpClient(
      { name: "orkestrator-cursor-bridge", version: "1.0.0" },
      { versionNegotiation: { mode: "auto" } },
    );
    const lifetime = new AbortController();
    let transport: StreamableHTTPClientTransport | undefined;
    const closeClient = async () => {
      if (!lifetime.signal.aborted) lifetime.abort();
      await Promise.allSettled([client.close(), transport?.close() ?? Promise.resolve()]);
    };
    if (signal?.aborted) {
      await closeClient();
      throw new Error("Orkestrator MCP timed out");
    }
    const onAbort = () => {
      void closeClient();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    transport = new StreamableHTTPClientTransport(new URL(url), {
      ...(token ? { requestInit: { headers: { Authorization: `Bearer ${token}` } } } : {}),
      fetch: globalThis.fetch,
    });
    try {
      await client.connect(transport, { signal: lifetime.signal, timeout: connectTimeoutMs });
      const listed = await client.listTools(undefined, {
        signal: lifetime.signal,
        timeout: connectTimeoutMs,
      });
      return {
        tools: (listed.tools ?? []).map((tool) => ({
          name: tool.name,
          ...(tool.description ? { description: tool.description } : {}),
          ...(tool.inputSchema ? { inputSchema: tool.inputSchema } : {}),
        })),
        call: async (name, args) => {
          const controller = new AbortController();
          const abortCall = () => controller.abort();
          if (lifetime.signal.aborted) abortCall();
          lifetime.signal.addEventListener("abort", abortCall, { once: true });
          const timer = setTimeout(() => controller.abort(), toolCallTimeoutMs);
          timer.unref();
          try {
            const result = await client.callTool(
              { name, arguments: args },
              { signal: controller.signal, timeout: toolCallTimeoutMs },
            );
            return {
              content: result.content,
              ...(result.isError === true ? { isError: true } : {}),
            };
          } finally {
            clearTimeout(timer);
            lifetime.signal.removeEventListener("abort", abortCall);
          }
        },
        close: closeClient,
      };
    } catch (error) {
      await closeClient();
      throw error;
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  },
};

function orkestratorDescription(value: string | undefined, fallback: string): string {
  const text = value?.trim() || fallback;
  return boundedText(text.startsWith("Orkestrator") ? text : `Orkestrator: ${text}`);
}

function boundedText(text: string): string {
  return text.length > MAX_MCP_DESCRIPTION_BYTES ? text.slice(0, MAX_MCP_DESCRIPTION_BYTES) : text;
}

function toolInputSchema(schema: unknown): Record<string, SDKJsonValue> | undefined {
  if (!isObject(schema)) return undefined;
  try {
    if (Buffer.byteLength(JSON.stringify(schema), "utf8") > MAX_MCP_SCHEMA_BYTES) return undefined;
  } catch {
    return undefined;
  }
  return schema as Record<string, SDKJsonValue>;
}

/**
 * Format an MCP tool result for the model, stopping once the UTF-8 budget is
 * spent so remaining content blocks are never joined or encoded.
 */
export function formatMcpContent(result: { content?: unknown }): string {
  if (Array.isArray(result.content)) {
    let out = "";
    let bytes = 0;
    let hadText = false;
    for (const item of result.content) {
      if (!isObject(item) || typeof item.text !== "string") continue;
      hadText = true;
      const remaining = MAX_MCP_RESULT_BYTES - bytes;
      if (remaining <= 0) break;
      const addition = out.length > 0 ? `\n${item.text}` : item.text;
      const additionBytes = Buffer.byteLength(addition, "utf8");
      if (additionBytes <= remaining) {
        out += addition;
        bytes += additionBytes;
        continue;
      }
      out += sliceToUtf8Budget(addition, remaining);
      break;
    }
    if (hadText) return out;
  }
  try {
    return sliceToUtf8Budget(JSON.stringify(result), MAX_MCP_RESULT_BYTES);
  } catch {
    return "(empty MCP result)";
  }
}

/** Cap UTF-16 units first so a multi-megabyte block never becomes a Buffer. */
function sliceToUtf8Budget(value: string, limit: number): string {
  if (limit <= 0) return "";
  const capped = value.length > limit ? value.slice(0, limit) : value;
  return sliceToBytes(capped, limit);
}

function publicMcpError(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.replace(/Bearer\s+\S+/gi, "Bearer [redacted]").slice(0, 500);
}

/** Hosted calls are published under the server that owns them, not the SDK's carrier. */
function canonicalMcpTool(server: string, tool: string): { server: string; tool: string } {
  return server === CURSOR_CUSTOM_USER_TOOLS_SERVER ? hostedToolOwner(tool) : { server, tool };
}

export function publicCursorMcpServers(state: SessionState): NativeAgentMcpServer[] {
  const configured = new Set(state.mcpServerNames ?? []);
  const inventory = new Map<string, Set<string>>(
    [...configured].map((name) => [name, new Set<string>()]),
  );
  // Longest-first, so a configured id that itself contains `__` still beats
  // the generic split below. Sorted once here rather than per name.
  const configuredByLength = [...configured].sort((left, right) => right.length - left.length);
  // The system message is Cursor's advertised tool inventory, so counts from
  // it are exact. Some runtimes expose only the generic `mcp` tool there; the
  // observed call names below can still reveal those server names, but seeing
  // one call must not pretend that one tool is the server's complete inventory.
  const reportedInventory = new Set<string>();
  // A run inventory advertised before the last configuration reattach says
  // nothing about the servers the current agent loaded.
  const liveRunTools =
    state.runTools !== undefined && state.runTools !== state.retiredRunTools ? state.runTools : [];
  for (const toolName of liveRunTools) {
    const parsed = parseMcpToolName(toolName, configuredByLength, false);
    if (!parsed) continue;
    const tools = ensureServer(inventory, parsed.server);
    if (!tools) continue;
    if (tools.size < MAX_MCP_TOOLS) tools.add(parsed.tool);
    reportedInventory.add(parsed.server);
  }
  for (const toolName of state.observedMcpTools) {
    const parsed = parseMcpToolName(toolName, configuredByLength, true);
    if (!parsed) continue;
    const tools = ensureServer(inventory, parsed.server);
    if (tools && tools.size < MAX_MCP_TOOLS) tools.add(parsed.tool);
  }
  // History only: the server stays listed (it was real, and may still be) but
  // contributes no tools, so without fresh evidence it reads as `unknown`.
  for (const [names, canonical] of [
    [state.retiredMcpTools ?? [], true],
    [
      state.retiredRunTools !== undefined && state.retiredRunTools === state.runTools
        ? state.retiredRunTools
        : [],
      false,
    ],
  ] as const) {
    for (const toolName of names) {
      const parsed = parseMcpToolName(toolName, configuredByLength, canonical);
      if (parsed) ensureServer(inventory, parsed.server);
    }
  }

  return [...inventory].map(([name, toolSet]) => {
    const tools = [...toolSet];
    return {
      id: name,
      name,
      status: tools.length > 0 ? "connected" : "unknown",
      // Research servers are configured in Orkestrator's settings, not a file.
      ...(name === "orkestrator" ||
      name === COORDINATOR_SKILLS_SERVER ||
      state.researchMcpServerNames?.includes(name)
        ? { scope: "orkestrator" as const }
        : configured.has(name)
          ? { scope: "project" as const }
          : {}),
      ...(reportedInventory.has(name) ? { toolCount: tools.length, tools } : {}),
      actions: [],
    };
  });
}

/**
 * Remember one MCP call by name, outside the transcript.
 *
 * The inventory used to be recovered by scanning `state.messages`, but that is
 * a display buffer `boundTranscript` trims: a server left the panel the moment
 * its last card was evicted, which reads as the server having gone away rather
 * than the card having scrolled off. Only the qualified name is kept — a
 * call's arguments and results never come near this.
 */
export function recordObservedMcpTool(state: SessionState, toolName: string | undefined): void {
  if (toolName === undefined || !toolName.startsWith("mcp__")) return;
  if (state.observedMcpTools.size >= MAX_OBSERVED_MCP_TOOLS) return;
  state.observedMcpTools.add(toolName.slice(0, MAX_MCP_QUALIFIED_NAME_LENGTH));
}

/**
 * Retire this configuration generation's MCP evidence.
 *
 * Called when a saved MCP configuration change detaches the agent. The server
 * that answered a call before the edit may be the one the edit removed, so the
 * names move to history: still listed, never again proof of a connection. The
 * next call or run inventory under the new configuration is fresh evidence.
 */
export function retireMcpObservations(state: SessionState): void {
  const retired = state.retiredMcpTools ?? new Set<string>();
  for (const toolName of state.observedMcpTools) {
    if (retired.size >= MAX_OBSERVED_MCP_TOOLS) break;
    retired.add(toolName);
  }
  state.retiredMcpTools = retired;
  state.observedMcpTools.clear();
  if (state.runTools !== undefined) state.retiredRunTools = state.runTools;
}

/**
 * Keep the MCP servers a recovered transcript called listed, as history.
 *
 * The accumulators are runtime state, like `runTools`, so a new process starts
 * with nothing. The persisted transcript is the only surviving record of what
 * the previous process called, so read it once here instead of leaving the
 * panel short a server until the next turn happens to use it again (Cursor's
 * SDK may advertise only a generic `mcp` tool, which names no server).
 *
 * Those calls are not evidence of what the restarted agent loaded: the
 * configuration may have renamed or removed their server since, so they seed
 * the retired set, which lists the server as `unknown` until a fresh call or
 * advertised tool says it is connected (docs/todo/mcp/0039, task 15).
 */
export function seedRetiredMcpTools(state: SessionState): void {
  const retired = state.retiredMcpTools ?? new Set<string>();
  for (const message of state.messages) {
    for (const part of message.parts) {
      if (retired.size >= MAX_OBSERVED_MCP_TOOLS) break;
      if (part.type !== "tool-invocation") continue;
      const toolName = part.toolName;
      if (toolName === undefined || !toolName.startsWith("mcp__")) continue;
      retired.add(toolName.slice(0, MAX_MCP_QUALIFIED_NAME_LENGTH));
    }
  }
  if (retired.size > 0) state.retiredMcpTools = retired;
}

function ensureServer(
  inventory: Map<string, Set<string>>,
  server: string,
): Set<string> | undefined {
  const existing = inventory.get(server);
  if (existing) return existing;
  if (inventory.size >= MAX_MCP_SERVERS) return undefined;
  const tools = new Set<string>();
  inventory.set(server, tools);
  return tools;
}

/**
 * Cursor exposes MCP calls as `mcp__<server>__<tool>` names. Prefer an exact
 * configured-server prefix (server ids may themselves contain `__`), then use
 * the first separator for servers loaded from Cursor's user/team settings.
 * Both segments are bounded: a provider names its own tools, and the published
 * inventory is not the place to discover how long one of those names can get.
 */
function parseMcpToolName(
  value: string,
  configuredByLength: readonly string[],
  canonical: boolean,
): { server: string; tool: string } | undefined {
  if (!value.startsWith("mcp__")) return undefined;
  for (const server of configuredByLength) {
    const prefix = `mcp__${server}__`;
    if (!value.startsWith(prefix)) continue;
    const tool = value.slice(prefix.length, prefix.length + MAX_MCP_NAME_LENGTH);
    if (nonBlank(tool)) return canonical ? { server, tool } : canonicalMcpTool(server, tool);
  }
  const separator = value.indexOf("__", "mcp__".length);
  if (separator < 0) return undefined;
  const server = value.slice("mcp__".length, separator);
  const tool = value.slice(separator + 2, separator + 2 + MAX_MCP_NAME_LENGTH);
  return nonBlank(server) && nonBlank(tool) && server.length <= MAX_MCP_NAME_LENGTH
    ? canonical
      ? { server, tool }
      : canonicalMcpTool(server, tool)
    : undefined;
}

function readProjectMcpServers(): Promise<Record<string, McpServerConfig>> {
  return readMcpServersFile(resolve(workingDirectory, ".cursor", "mcp.json"));
}

async function readMcpServersFile(path: string): Promise<Record<string, McpServerConfig>> {
  try {
    const stat = await fs.stat(path);
    if (stat.size > MAX_MCP_CONFIG_BYTES) return {};
    const parsed: unknown = JSON.parse(await fs.readFile(path, "utf8"));
    if (!isObject(parsed) || !isObject(parsed.mcpServers)) return {};
    return Object.fromEntries(
      Object.entries(parsed.mcpServers)
        .flatMap(([name, value]) => {
          const config = normalizeMcpConfig(value);
          return nonBlank(name) && name.length <= 128 && config ? [[name, config] as const] : [];
        })
        .slice(0, MAX_MCP_SERVERS),
    );
  } catch {
    return {};
  }
}

function normalizeMcpConfig(value: unknown): McpServerConfig | undefined {
  if (!isObject(value)) return undefined;
  if (
    nonBlank(value.url) &&
    (value.type === undefined || value.type === "http" || value.type === "sse")
  ) {
    return {
      ...(value.type === "sse" ? { type: "sse" as const } : { type: "http" as const }),
      url: value.url,
      ...(isStringRecord(value.headers) ? { headers: value.headers } : {}),
    };
  }
  if (!nonBlank(value.command) || (value.type !== undefined && value.type !== "stdio")) return;
  return {
    type: "stdio",
    command: value.command,
    ...(Array.isArray(value.args) && value.args.every((entry) => typeof entry === "string")
      ? { args: value.args.slice(0, 128) }
      : {}),
    ...(isStringRecord(value.env) ? { env: value.env } : {}),
    ...(nonBlank(value.cwd) ? { cwd: value.cwd } : {}),
  };
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return (
    isObject(value) &&
    Object.keys(value).length <= 128 &&
    Object.values(value).every((entry) => typeof entry === "string")
  );
}
