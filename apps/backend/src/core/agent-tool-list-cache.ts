/**
 * The agent MCP endpoint's `tools/list` cache (plans/network-bytes 2036).
 *
 * `/mcp` is stateless: every request builds a whole tool server, and a
 * `tools/list` then converts every tool's input schema to JSON Schema. The
 * answer depends only on the credential's scope and on a handful of
 * decisions the general server takes while building (settings, installed
 * hosts, whether a pipeline owns the environment, ...), so a lone
 * `tools/list` whose scope and decisions match an earlier one is answered
 * from here without building the tools at all.
 *
 * The key carries the whole scope, so one scope's list is never served to
 * another, and every decision, so a settings or capability change selects a
 * different entry at once; the entry it replaced ages out of the LRU.
 *
 * Also here: what a request body asks for (`agentMcpAnnounces`,
 * `isLoneToolList`), which decides how much of the server a request needs.
 */
import { McpServer } from "@modelcontextprotocol/server";
import type { AgentToolScope } from "./agent-tools.js";
import type { AgentMailOffer } from "./agent-tools-messaging.js";
import type {
  BuildPipelineKeyInformationHost,
  BuildPipelineLongCheckHost,
  LongCheckOffer,
} from "./build-pipeline/index.js";
import {
  type KeyInformationOffer,
  keyInformationOffer,
} from "./build-pipeline/key-information-tools.js";

/** Most lists kept. Each general-server list is about 53 KB serialized. */
export const AGENT_TOOL_LIST_CACHE_MAX_ENTRIES = 128;
/** Most UTF-16 bytes kept across every key and serialized list. */
export const AGENT_TOOL_LIST_CACHE_MAX_BYTES = 8 * 1024 * 1024;

/** Every decision of the general server that changes its tool list. */
export type AgentToolListGates = {
  remoteShell: boolean;
  /** Whether the tab has a mailbox, which the mail tools' texts say; false without them. */
  messaging: AgentMailOffer | false;
  scheduling: boolean;
  /** Null without annotation tools; else whether the result diff is advertised. */
  annotations: boolean | null;
  artifacts: boolean;
  goals: boolean;
  interactions: boolean;
  credentials: boolean;
  autoPipeline: boolean;
  suborks: boolean;
  machine: boolean;
  schedules: boolean;
  /** Which of its fields and tools the caller is offered; false when none. */
  keyInformation: KeyInformationOffer | false;
  longChecks: LongCheckOffer | false;
  linearFiles: boolean;
};

export function agentToolListKey(scope: AgentToolScope, gates: AgentToolListGates): string {
  return JSON.stringify([
    scope.environmentId,
    scope.projectId,
    scope.tabId ?? null,
    scope.workflowResultKey ?? null,
    scope.workflowResultKeys ?? null,
    scope.credentialsDisabled === true,
    scope.readOnlyTurn === true,
    gates.remoteShell,
    gates.messaging,
    gates.scheduling,
    gates.annotations,
    gates.artifacts,
    gates.goals,
    gates.interactions,
    gates.credentials,
    gates.autoPipeline,
    gates.suborks,
    gates.machine,
    gates.schedules,
    gates.keyInformation,
    gates.longChecks,
    gates.linearFiles,
  ]);
}

/** JSON-RPC methods whose result carries the server's `instructions`. */
const INSTRUCTION_METHODS = new Set(["initialize", "server/discover"]);

/**
 * Whether a request body (one JSON-RPC message or a batch) asks for the
 * server's instructions. Anything unrecognised counts as asking, so an
 * unexpected shape only costs the lookup it would have cost before.
 */
export function agentMcpAnnounces(body: unknown): boolean {
  const messages = Array.isArray(body) ? body : [body];
  return messages.some((message) => {
    if (!message || typeof message !== "object") return true;
    const method = (message as { method?: unknown }).method;
    if (method === undefined) return false;
    return typeof method !== "string" || INSTRUCTION_METHODS.has(method);
  });
}

/**
 * Whether a request body is one JSON-RPC `tools/list` request, the only shape
 * the cache answers. A batch or any other method builds the server.
 */
export function isLoneToolList(body: unknown): boolean {
  return (
    !!body &&
    typeof body === "object" &&
    !Array.isArray(body) &&
    (body as { method?: unknown }).method === "tools/list"
  );
}

/**
 * A bounded LRU of serialized `tools/list` results. Entries are stored as
 * JSON text and parsed per hit, so nothing downstream can alter a cached list.
 */
export class AgentToolListCache {
  private readonly entries = new Map<string, { text: string; bytes: number }>();
  private heldBytes = 0;

  constructor(
    private readonly limits: { maxEntries: number; maxBytes: number } = {
      maxEntries: AGENT_TOOL_LIST_CACHE_MAX_ENTRIES,
      maxBytes: AGENT_TOOL_LIST_CACHE_MAX_BYTES,
    },
  ) {}

  get(key: string): Record<string, unknown> | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return JSON.parse(entry.text) as Record<string, unknown>;
  }

  set(key: string, result: unknown): void {
    const text = JSON.stringify(result);
    if (typeof text !== "string") return;
    const bytes = 2 * (key.length + text.length);
    this.delete(key);
    if (bytes > this.limits.maxBytes) return;
    this.entries.set(key, { text, bytes });
    this.heldBytes += bytes;
    for (const [oldest] of Array.from(this.entries)) {
      if (this.entries.size <= this.limits.maxEntries && this.heldBytes <= this.limits.maxBytes)
        break;
      this.delete(oldest);
    }
  }

  clear(): void {
    this.entries.clear();
    this.heldBytes = 0;
  }

  stats(): { entries: number; bytes: number } {
    return { entries: this.entries.size, bytes: this.heldBytes };
  }

  private delete(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    this.heldBytes -= entry.bytes;
  }
}

type ListHandler = (request: unknown, context: unknown) => unknown;

/**
 * Hands every `tools/list` result this server produces to `onList`. Install
 * it before the first tool is registered: the SDK sets its list handler then.
 */
export function captureToolList(server: McpServer, onList: (result: unknown) => void): void {
  const protocol = server.server as unknown as {
    setRequestHandler(method: string, handler: ListHandler): void;
  };
  const set = protocol.setRequestHandler.bind(protocol);
  protocol.setRequestHandler = (method, handler) =>
    set(
      method,
      method === "tools/list"
        ? async (request, context) => {
            const result = await handler(request, context);
            onList(result);
            return result;
          }
        : handler,
    );
}

/** A server that answers `tools/list` with a cached result and registers no tools. */
export function cachedToolListServer(name: string, result: Record<string, unknown>): McpServer {
  const server = new McpServer({ name, version: "1.0.0" }, { capabilities: { tools: {} } });
  server.server.setRequestHandler("tools/list", () => result as never);
  return server;
}

/** The decisions a registration helper takes itself, probed before building. */
type HelperGates = Pick<AgentToolListGates, "keyInformation" | "longChecks" | "linearFiles">;

type GateProbe = { environmentId: string; projectId: string };

/**
 * Looks a lone `tools/list` up. `cached` is a server answering it when the
 * scope's decisions match a kept list; otherwise `keep` captures the list the
 * built server answers with, kept only when the helpers registered exactly
 * what the probes predicted (an answer that changed in between describes
 * neither list, so it is served but not kept).
 */
export async function lookUpToolList(
  cache: AgentToolListCache,
  scope: AgentToolScope,
  decided: Omit<AgentToolListGates, keyof HelperGates>,
  probes: {
    keyInformation: Pick<BuildPipelineKeyInformationHost, "read"> | null;
    longChecks: Pick<BuildPipelineLongCheckHost, "offer"> | null;
    linearFiles: { offered(scope: GateProbe): Promise<boolean> } | null;
  },
): Promise<{
  cached: McpServer | null;
  keep(server: McpServer): (registered: HelperGates) => void;
}> {
  const probeScope = { environmentId: scope.environmentId, projectId: scope.projectId };
  // A tab's stage decides what it is offered; see `keyInformationOffer`.
  const caller = scope.tabId ? { ...probeScope, tabId: scope.tabId } : probeScope;
  const predicted: HelperGates = {
    keyInformation: probes.keyInformation
      ? await keyInformationOffer(probes.keyInformation, caller)
      : false,
    longChecks: (await probes.longChecks?.offer(caller).catch(() => false as const)) ?? false,
    linearFiles: !!(await probes.linearFiles?.offered(probeScope).catch(() => false)),
  };
  const key = agentToolListKey(scope, { ...decided, ...predicted });
  const result = cache.get(key);
  if (result) return { cached: cachedToolListServer("orkestrator", result), keep: () => () => {} };
  return {
    cached: null,
    keep(server) {
      let kept = false;
      captureToolList(server, (list) => {
        if (kept) cache.set(key, list);
      });
      return (registered) => {
        kept =
          registered.keyInformation === predicted.keyInformation &&
          registered.longChecks === predicted.longChecks &&
          registered.linearFiles === predicted.linearFiles;
      };
    },
  };
}
