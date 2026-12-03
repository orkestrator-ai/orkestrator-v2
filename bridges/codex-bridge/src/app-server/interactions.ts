import {
  agentInteractionToolHintsFromMcpAnnotations,
  type AgentInteractionHold,
  type AgentInteractionToolHints,
} from "@orkestrator/protocol/agent-interactions";
import type { EngineGeneration } from "../engine/types.js";
import { boundedEnvironmentId } from "./item-adapter.js";

export type InteractionMethod = "item/tool/requestUserInput" | "mcpServer/elicitation/request";

export type InteractionResolution =
  | "answered"
  | "withdrawn"
  | "declined"
  | "cancelled"
  | "timed-out"
  | "engine-restarted"
  | "session-closed";

export interface InteractionOption {
  label: string;
  description?: string;
}

export interface InteractionQuestion {
  id: string;
  header: string;
  question: string;
  isOther: boolean;
  isSecret: boolean;
  options?: InteractionOption[];
}

export interface InteractionRequest {
  interactionId: string;
  kind: "question" | "mcp-form" | "mcp-url";
  method: InteractionMethod;
  threadId: string;
  turnId: string | null;
  itemId: string | null;
  generation: EngineGeneration;
  requestedAt: number;
  /**
   * Whether the turn waits on this request: always true for a parked RPC.
   *
   * Codex 0.164.0 sends a Default-mode question with the wire's
   * `isBlocking: false`, yet its core awaits the answer with no timeout of its
   * own; the flag only lets a client auto-resolve the question (its TUI sends
   * an empty answer after two minutes). So the wire hint chooses the deadline,
   * not this field: `true` waits indefinitely, anything else gets the bounded,
   * pausable one. Transcript async questions are not RPCs and keep running.
   * Bridges before #1326 published the wire hint here, which the backend
   * still reads as blocking for a question.
   */
  isBlocking: true;
  /** Absent for a question that waits indefinitely; moves on pause and resume. */
  expiresAt?: number;
  /** Pause state of the deadline; present exactly when `expiresAt` is. */
  hold?: AgentInteractionHold;
  autoResolutionMs?: number;
  questions?: InteractionQuestion[];
  serverName?: string;
  /**
   * For an MCP elicitation, the environment whose registration of `serverName`
   * asked (Codex 0.173.0; a registration scope, not necessarily where the
   * server runs). Absent for a thread-wide server.
   */
  environmentId?: string;
  message?: string;
  schema?: unknown;
  url?: string;
  elicitationId?: string;
  /**
   * For an MCP tool approval, what the tool's server declares about it, from
   * the elicitation's `_meta.tool_annotations` (Codex 0.167.0). Display only.
   */
  toolHints?: AgentInteractionToolHints;
}

/** Codex's own discriminator for the approval it raises before an MCP tool call. */
const CODEX_APPROVAL_KIND_KEY = "codex_approval_kind";
const CODEX_MCP_TOOL_CALL_APPROVAL = "mcp_tool_call";

/**
 * True when an `mcpServer/elicitation/request` is Codex's approval before an
 * MCP tool call rather than a server's own question.
 */
export function isMcpToolApprovalElicitation(params: unknown): boolean {
  return record(record(params)._meta)[CODEX_APPROVAL_KIND_KEY] === CODEX_MCP_TOOL_CALL_APPROVAL;
}

/**
 * The tool hints of an MCP tool approval, or `undefined`.
 *
 * Codex 0.167.0 sends the approval as a form elicitation whose `_meta` has
 * `codex_approval_kind: "mcp_tool_call"`, `tool_name` and, when the server
 * declared any, `tool_annotations` in MCP's camelCase (`readOnlyHint`, …).
 * Only that discriminator, which Codex keeps servers from forwarding, opens
 * the hints: an MCP server's own elicitation cannot describe a tool here.
 */
function mcpToolApprovalHints(meta: unknown): AgentInteractionToolHints | undefined {
  const fields = record(meta);
  if (fields[CODEX_APPROVAL_KIND_KEY] !== CODEX_MCP_TOOL_CALL_APPROVAL) return undefined;
  return agentInteractionToolHintsFromMcpAnnotations(fields.tool_annotations);
}

export type InteractionAnswer =
  | {
      action: "accept";
      answers?: Record<string, string[]>;
      content?: unknown;
      meta?: unknown;
    }
  | { action: "decline" | "cancel"; meta?: unknown };

/**
 * True when `value` is the exact `Record<string, string[]>` the question
 * response shape requires.
 *
 * This must be checked *before* anything calls `.some()` on the map's values.
 * `answers?.[id]?.some(...)` guards nullish, not non-callable: a client sending
 * `{"answers":{"q":"TypeScript"}}` would throw a `TypeError` deep inside the
 * runtime and surface as a 500 while the interaction stayed parked until its
 * auto-cancel.
 */
export function isInteractionAnswerMap(value: unknown): value is Record<string, string[]> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.values(value as Record<string, unknown>).every(
    (entry) =>
      Array.isArray(entry) &&
      entry.length > 0 &&
      entry.every((item) => typeof item === "string" && item.length > 0),
  );
}

/**
 * Validates an untrusted request body into an `InteractionAnswer`.
 *
 * Returns null for anything malformed so the route can answer 400 rather than
 * handing an unchecked shape to the runtime.
 */
export function parseInteractionAnswer(body: unknown): InteractionAnswer | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const source = body as Record<string, unknown>;
  const action = source.action;
  if (action === "decline" || action === "cancel") {
    return { action, ...("meta" in source ? { meta: source.meta } : {}) };
  }
  if (action !== "accept") return null;

  // `null`/absent means "no answers supplied", which is a legitimate accept for
  // an MCP form. Anything present but not a `Record<string, string[]>` is a
  // malformed request, not an empty one.
  let answers: Record<string, string[]> | undefined;
  if (source.answers !== undefined && source.answers !== null) {
    if (!isInteractionAnswerMap(source.answers)) return null;
    answers = source.answers;
  }

  return {
    action: "accept",
    ...(answers ? { answers } : {}),
    ...("content" in source ? { content: source.content } : {}),
    ...("meta" in source ? { meta: source.meta } : {}),
  };
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function describeInteraction(options: {
  interactionId: string;
  method: InteractionMethod;
  params: unknown;
  generation: EngineGeneration;
  requestedAt: number;
  defaultExpiresAt: number;
}): InteractionRequest | null {
  const params = record(options.params);
  const threadId = text(params.threadId);
  if (!threadId) return null;
  const turnId = text(params.turnId) ?? null;

  if (options.method === "item/tool/requestUserInput") {
    // Current app-server versions always send this boolean; it picks the
    // deadline (see `InteractionRequest.isBlocking`). Legacy recordings omitted
    // it: their `autoResolutionMs` still shortens the deadline when present.
    if (params.isBlocking !== undefined && typeof params.isBlocking !== "boolean") return null;
    const autoResolutionMs =
      typeof params.autoResolutionMs === "number" && params.autoResolutionMs > 0
        ? params.autoResolutionMs
        : undefined;
    const waitsIndefinitely = params.isBlocking === true;
    const questions = Array.isArray(params.questions)
      ? params.questions.flatMap((raw) => {
          const question = record(raw);
          const id = text(question.id);
          const prompt = text(question.question);
          if (!id || !prompt) return [];
          const rawOptions = Array.isArray(question.options) ? question.options : [];
          const parsedOptions = rawOptions.flatMap((rawOption) => {
            const option = record(rawOption);
            const label = text(option.label);
            return label
              ? [
                  {
                    label,
                    ...(text(option.description) ? { description: text(option.description) } : {}),
                  },
                ]
              : [];
          });
          return [
            {
              id,
              header: text(question.header) ?? "Question",
              question: prompt,
              isOther: question.isOther === true,
              isSecret: question.isSecret === true,
              ...(parsedOptions.length > 0 ? { options: parsedOptions } : {}),
            },
          ];
        })
      : [];
    if (questions.length === 0) return null;
    return {
      interactionId: options.interactionId,
      kind: "question",
      method: options.method,
      threadId,
      turnId,
      itemId: text(params.itemId) ?? null,
      generation: options.generation,
      requestedAt: options.requestedAt,
      isBlocking: true,
      ...(waitsIndefinitely
        ? {}
        : {
            expiresAt: autoResolutionMs
              ? Math.min(options.defaultExpiresAt, options.requestedAt + autoResolutionMs)
              : options.defaultExpiresAt,
          }),
      ...(autoResolutionMs ? { autoResolutionMs } : {}),
      questions,
    };
  }

  // `openaiForm` is the same payload as `openai/form` under a second spelling
  // the generated protocol also defines. The handshake advertises
  // `mcpServerOpenaiFormElicitation`, so app-server can send either; omitting
  // one auto-cancelled a form the user was meant to fill in.
  const mode = params.mode;
  if (mode !== "form" && mode !== "openai/form" && mode !== "openaiForm" && mode !== "url") {
    return null;
  }
  const toolHints = mode === "url" ? undefined : mcpToolApprovalHints(params._meta);
  const environmentId = boundedEnvironmentId(params.environmentId);
  return {
    interactionId: options.interactionId,
    kind: mode === "url" ? "mcp-url" : "mcp-form",
    method: options.method,
    threadId,
    turnId,
    itemId: null,
    generation: options.generation,
    requestedAt: options.requestedAt,
    isBlocking: true,
    expiresAt: options.defaultExpiresAt,
    serverName: text(params.serverName),
    ...(environmentId ? { environmentId } : {}),
    message: text(params.message),
    ...(mode === "url"
      ? {
          url: text(params.url),
          elicitationId: text(params.elicitationId),
        }
      : { schema: params.requestedSchema }),
    ...(toolHints ? { toolHints } : {}),
  };
}

export function buildInteractionResponse(
  request: InteractionRequest,
  answer: InteractionAnswer,
): unknown {
  if (request.kind === "question") {
    if (answer.action !== "accept") return { answers: {} };
    return {
      answers: Object.fromEntries(
        Object.entries(answer.answers ?? {}).map(([id, answers]) => [id, { answers }]),
      ),
    };
  }
  return {
    action: answer.action,
    content: answer.action === "accept" ? (answer.content ?? {}) : null,
    _meta: answer.meta ?? null,
  };
}
