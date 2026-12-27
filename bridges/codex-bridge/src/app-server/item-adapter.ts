/**
 * Adapts app-server `ThreadItem`s onto the SDK's item shape.
 *
 * The two protocols describe the same concepts with different spellings:
 * app-server uses camelCase discriminants (`agentMessage`, `commandExecution`)
 * and richer status enums, while the SDK uses snake_case (`agent_message`,
 * `command_execution`).
 *
 * Adapting *into* the SDK shape — rather than rewriting the renderer — is what
 * keeps `itemToParts`, the subagent timeline reconciler and their existing tests
 * engine-neutral. Both engines then produce byte-identical normalized messages
 * for the same conversation, which is the parity requirement for rollback.
 *
 * Every field is treated as untrusted runtime data: app-server is experimental,
 * so a malformed or unknown item returns null and is counted rather than throwing
 * inside the reducer.
 */
import { isAbsolute } from "node:path";
import type { EngineItem } from "../engine/types.js";
import { moderationNoticeText } from "@orkestrator/protocol/native-agent";
import { codexModeration } from "../messages/moderation.js";
import type { CodexCollabAgentStatus, CodexCollabToolCallItem } from "../codex-collaboration.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** A provider-reported duration; anything but a finite, non-negative number is unknown. */
function durationMs(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** Longest MCP registration `environmentId` the bridge keeps. */
export const MAX_ENVIRONMENT_ID_LENGTH = 128;

/**
 * An MCP registration's `environmentId` (Codex 0.173.0), or undefined when it
 * is null, empty, too long or not a plain single-line string. An id is never
 * truncated: a shortened one would name a different environment.
 */
export function boundedEnvironmentId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const id = value.trim();
  if (!id || id.length > MAX_ENVIRONMENT_ID_LENGTH) return undefined;
  return /[\u0000-\u001f\u007f]/.test(id) ? undefined : id;
}

function strArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
}

/** Input images kept per generation; each one renders and loads as its own row. */
export const MAX_IMAGE_GENERATION_INPUTS = 8;

/** The distinct local paths a generation read (`inputImages`, codex 0.164+). */
function imageGenerationInputPaths(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const paths = new Set<string>();
  for (const entry of value) {
    if (paths.size >= MAX_IMAGE_GENERATION_INPUTS) break;
    const path = isRecord(entry) ? str(entry.path) : undefined;
    if (path && isAbsolute(path)) paths.add(path);
  }
  return [...paths];
}

const MAX_ASYNC_QUESTIONS = 16;
const MAX_ASYNC_OPTIONS = 32;
const MAX_ASYNC_TEXT_LENGTH = 16_384;
const MAX_ASYNC_ITEM_ID_LENGTH = 2_048;

function asyncQuestions(value: unknown): Array<{ title: string; options?: string[] }> | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_ASYNC_QUESTIONS) {
    return undefined;
  }
  const questions: Array<{ title: string; options?: string[] }> = [];
  for (const rawQuestion of value) {
    if (!isRecord(rawQuestion)) return undefined;
    const title = str(rawQuestion.title);
    if (!title || title.length > MAX_ASYNC_TEXT_LENGTH) return undefined;
    if (rawQuestion.options !== undefined && rawQuestion.options !== null) {
      if (!Array.isArray(rawQuestion.options) || rawQuestion.options.length > MAX_ASYNC_OPTIONS) {
        return undefined;
      }
      const options = rawQuestion.options.filter(
        (option): option is string =>
          typeof option === "string" && option.length > 0 && option.length <= MAX_ASYNC_TEXT_LENGTH,
      );
      if (options.length !== rawQuestion.options.length) return undefined;
      questions.push(options.length > 0 ? { title, options } : { title });
    } else {
      questions.push({ title });
    }
  }
  return questions;
}

/** app-server `inProgress` → SDK `in_progress`; `declined` has no SDK peer. */
function commandStatus(value: unknown): "in_progress" | "completed" | "failed" {
  switch (value) {
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    // A declined command did not run and will not; surfacing it as failed is the
    // closest honest mapping — "in progress" would spin forever in the UI.
    case "declined":
      return "failed";
    default:
      return "in_progress";
  }
}

/**
 * app-server `PatchApplyStatus`, kept whole: a patch still being written or
 * awaiting approval is not a completed one, and a declined one never ran. An
 * unrecognised value is treated as still in progress, as for commands.
 */
function patchStatus(value: unknown): "in_progress" | "completed" | "failed" | "declined" {
  switch (value) {
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "declined":
      return "declined";
    default:
      return "in_progress";
  }
}

/** app-server nests the kind in an object; the SDK wants a bare string. */
function changeKind(value: unknown): "add" | "delete" | "update" {
  const type = isRecord(value) ? value.type : value;
  return type === "add" ? "add" : type === "delete" ? "delete" : "update";
}

/** A renamed update's destination (`{ type: "update", move_path }`). */
function changeMovePath(value: unknown): string | undefined {
  return isRecord(value) && value.type === "update"
    ? (str(value.move_path) ?? str(value.movePath))
    : undefined;
}

/**
 * One `v2/FileUpdateChange`, with everything app-server supplied: path, kind,
 * rename destination and the per-change `diff` payload.
 */
function fileUpdateChange(change: Record<string, unknown>): {
  path: string;
  kind: "add" | "delete" | "update";
  diff?: string;
  move_path?: string;
} {
  const movePath = changeMovePath(change.kind);
  return {
    path: str(change.path) ?? "",
    kind: changeKind(change.kind),
    ...(typeof change.diff === "string" ? { diff: change.diff } : {}),
    ...(movePath ? { move_path: movePath } : {}),
  };
}

/** app-server statuses are camelCase; the existing collab code expects snake. */
function collabAgentStatus(value: unknown): CodexCollabAgentStatus | undefined {
  switch (value) {
    case "pendingInit":
      return "pending_init";
    case "running":
      return "running";
    case "interrupted":
      return "interrupted";
    case "completed":
      return "completed";
    case "errored":
      return "errored";
    case "shutdown":
      return "shutdown";
    case "notFound":
      return "not_found";
    default:
      return undefined;
  }
}

function collabToolCallStatus(value: unknown): CodexCollabToolCallItem["status"] {
  switch (value) {
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "inProgress":
      return "in_progress";
    default:
      return undefined;
  }
}

/** `spawnAgent` → `spawn_agent`, matching the tool names the collab code keys on. */
function collabToolName(value: unknown): string | undefined {
  const tool = str(value);
  if (!tool) return undefined;
  return tool.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
}

export interface ItemAdaptationResult {
  item: EngineItem | null;
  /** Set when the item is structurally valid but has no normalized rendering. */
  unsupportedType?: string;
}

/**
 * Converts one app-server item. Returns `{ item: null }` for shapes we cannot
 * render, with `unsupportedType` set so the caller can count it.
 */
export function adaptAppServerItem(raw: unknown): ItemAdaptationResult {
  if (!isRecord(raw)) return { item: null };
  const id = str(raw.id);
  const type = str(raw.type);
  if (!type) return { item: null };
  // `webSearch`/`sleep`/`imageGeneration` are flattened unions in the protocol,
  // so an id is required for everything we render.
  if (!id) return { item: null, unsupportedType: type };

  switch (type) {
    case "agentMessage": {
      const questions =
        raw.delivery === "async" && id.length <= MAX_ASYNC_ITEM_ID_LENGTH
          ? asyncQuestions(raw.questions)
          : undefined;
      // An unrecognised phase becomes "unknown", which downstream treats as a
      // possible final answer — so every real phase must be listed here.
      const phase =
        raw.phase === "commentary" || raw.phase === "partial_answer" || raw.phase === "final_answer"
          ? raw.phase
          : undefined;
      // `moderation.display` (0.173) is `show`, `hide` or `block`. A hidden or
      // blocked reply's text never enters the bridge: the item carries the
      // notice instead, so no renderer, transcript read or structured-output
      // parse can see it, and a completed item replaces any streamed deltas.
      const moderation = codexModeration(raw.moderation);
      if (moderation) {
        return {
          item: {
            id,
            type: "agent_message",
            text: moderationNoticeText(moderation),
            ...(phase ? { phase } : {}),
            moderation,
          } as EngineItem,
        };
      }
      return {
        item: {
          id,
          type: "agent_message",
          text: str(raw.text) ?? "",
          ...(phase ? { phase } : {}),
          ...(questions ? { delivery: "async" as const, questions } : {}),
        } as EngineItem,
      };
    }

    case "reasoning": {
      // The SDK collapses reasoning to one string. Prefer the summary, which is
      // what the UI has always shown, and fall back to raw content.
      const summary = strArray(raw.summary);
      const content = strArray(raw.content);
      const text = (summary.length > 0 ? summary : content).join("\n\n");
      return { item: { id, type: "reasoning", text } as EngineItem };
    }

    case "commandExecution": {
      const exitCode = typeof raw.exitCode === "number" ? raw.exitCode : undefined;
      // Kept for measuring what the command changed in its worktree: `cwd`
      // picks the repository, `source` separates the agent's own commands from
      // user shell commands and writes to an already-running process.
      const cwd = str(raw.cwd);
      const source = str(raw.source);
      const duration = durationMs(raw.durationMs);
      return {
        item: {
          id,
          type: "command_execution",
          command: str(raw.command) ?? "",
          aggregated_output: typeof raw.aggregatedOutput === "string" ? raw.aggregatedOutput : "",
          status: commandStatus(raw.status),
          ...(exitCode === undefined ? {} : { exit_code: exitCode }),
          ...(cwd ? { cwd } : {}),
          ...(source ? { source } : {}),
          ...(duration === undefined ? {} : { duration_ms: duration }),
        } as EngineItem,
      };
    }

    case "fileChange": {
      // The per-change `diff` is what app-server applied (or proposes), so it
      // is the only faithful record of the edit: reconstructing it later from
      // the worktree would show whatever the file holds by then.
      const changes = Array.isArray(raw.changes)
        ? raw.changes
            .filter(isRecord)
            .map(fileUpdateChange)
            .filter((change) => change.path.length > 0)
        : [];
      return {
        item: { id, type: "file_change", changes, status: patchStatus(raw.status) } as EngineItem,
      };
    }

    case "mcpToolCall": {
      const error = isRecord(raw.error) ? str(raw.error.message) : undefined;
      const result = isRecord(raw.result)
        ? {
            content: Array.isArray(raw.result.content) ? raw.result.content : [],
            structured_content: raw.result.structuredContent ?? null,
          }
        : undefined;
      const duration = durationMs(raw.durationMs);
      const environmentId = boundedEnvironmentId(raw.environmentId);
      return {
        item: {
          id,
          type: "mcp_tool_call",
          server: str(raw.server) ?? "",
          tool: str(raw.tool) ?? "",
          arguments: raw.arguments ?? {},
          status: commandStatus(raw.status),
          ...(result ? { result } : {}),
          ...(error ? { error: { message: error } } : {}),
          ...(duration === undefined ? {} : { duration_ms: duration }),
          ...(environmentId ? { environment_id: environmentId } : {}),
        } as EngineItem,
      };
    }

    case "dynamicToolCall": {
      const tool = str(raw.tool);
      if (!tool) return { item: null, unsupportedType: type };
      const duration = durationMs(raw.durationMs);
      return {
        item: {
          id,
          type: "dynamic_tool_call",
          ...(str(raw.namespace) ? { namespace: str(raw.namespace)! } : {}),
          tool,
          arguments: raw.arguments,
          content_items: Array.isArray(raw.contentItems) ? raw.contentItems : [],
          // `success` is authoritative for a call that has finished, but it must
          // not settle one that is still running: reporting a terminal outcome
          // for an in-flight call is the same class of mistake as reporting
          // `idle` for a turn that is still executing.
          status:
            raw.status === "inProgress"
              ? "in_progress"
              : raw.success === false
                ? "failed"
                : commandStatus(raw.status),
          ...(duration === undefined ? {} : { duration_ms: duration }),
        } as EngineItem,
      };
    }

    case "webSearch":
      return { item: { id, type: "web_search", query: str(raw.query) ?? "" } as EngineItem };

    case "plan":
      return { item: { id, type: "plan", text: str(raw.text) ?? "" } };

    /**
     * Multi-agent collaboration. Mapped to the existing snake_case shape so the
     * rollout-based subagent reconciler and its tests keep working while native
     * items are validated against them.
     */
    case "collabAgentToolCall": {
      const tool = collabToolName(raw.tool);
      if (!tool) return { item: null, unsupportedType: type };
      const agentsStates: Record<
        string,
        { status?: CodexCollabAgentStatus; message?: string | null }
      > = {};
      if (isRecord(raw.agentsStates)) {
        for (const [agentId, state] of Object.entries(raw.agentsStates)) {
          if (!isRecord(state)) continue;
          const status = collabAgentStatus(state.status);
          const message = state.message === null ? null : str(state.message);
          if (status || message !== undefined) {
            agentsStates[agentId] = { ...(status ? { status } : {}), message };
          }
        }
      }
      const status = collabToolCallStatus(raw.status);
      const prompt = raw.prompt === null ? null : str(raw.prompt);
      return {
        item: {
          id,
          type: "collab_tool_call",
          tool,
          ...(str(raw.senderThreadId) ? { sender_thread_id: str(raw.senderThreadId) } : {}),
          receiver_thread_ids: strArray(raw.receiverThreadIds),
          ...(prompt !== undefined ? { prompt } : {}),
          ...(status ? { status } : {}),
          agents_states: agentsStates,
        } satisfies CodexCollabToolCallItem,
      };
    }

    case "subAgentActivity": {
      const agentThreadId = str(raw.agentThreadId);
      if (!agentThreadId) return { item: null, unsupportedType: type };
      const kind = raw.kind;
      if (
        kind !== "started" &&
        kind !== "interacted" &&
        kind !== "interrupted" &&
        kind !== "completed"
      ) {
        return { item: null, unsupportedType: type };
      }
      // Resolved at creation, so only a `started` beat carries them (0.162+);
      // older records and other beats report null.
      const model = str(raw.model)?.trim();
      const reasoningEffort = str(raw.reasoningEffort)?.trim();
      return {
        item: {
          id,
          type: "subagent_activity",
          activity: kind,
          agent_thread_id: agentThreadId,
          ...(str(raw.agentPath) ? { agent_path: str(raw.agentPath)! } : {}),
          ...(model ? { model } : {}),
          ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
        },
      };
    }

    case "imageGeneration": {
      // The path, never the bytes: a generated image is a file Codex wrote,
      // and reading it here would put a data URL in every transcript snapshot.
      // Codex 0.164 carries the image either inline (`result`, base64) or as
      // `fileId`, an attachment-store identity no Orkestrator surface can
      // resolve. Neither is read, so without `savedPath` the row is a caption.
      const path = str(raw.savedPath);
      const inputPaths = imageGenerationInputPaths(raw.inputImages);
      return {
        item: {
          id,
          type: "image",
          text: str(raw.revisedPrompt) ?? "Generated image",
          ...(path ? { path } : {}),
          source: "generated",
          ...(inputPaths.length > 0 ? { input_paths: inputPaths } : {}),
        },
      };
    }
    case "imageView": {
      const path = str(raw.path);
      return {
        item: {
          id,
          type: "image",
          text: path ? (path.split(/[\\/]/).pop() ?? "Image") : "Image",
          ...(path ? { path } : {}),
          source: "viewed",
        },
      };
    }
    case "contextCompaction":
      // Codex reports the boundary without a summary. The boundary itself is
      // the information: the model no longer remembers what is above it.
      return { item: { id, type: "compaction", text: "" } };
    case "hookPrompt": {
      // A hook injected text into the model's context. The user did not write
      // it and the model did not say it, so it is a status line rather than a
      // message — but it is not invisible either, because it changes the answer.
      const fragments = Array.isArray(raw.fragments) ? raw.fragments : [];
      const text = fragments
        .filter(isRecord)
        .map((fragment) => str(fragment.text) ?? "")
        .filter(Boolean)
        .join("\n");
      return text
        ? { item: { id, type: "status", text: `Hook added context: ${text}`, severity: "info" } }
        : { item: null, unsupportedType: type };
    }
    case "sleep": {
      const durationMs = typeof raw.durationMs === "number" ? raw.durationMs : undefined;
      return {
        item: {
          id,
          type: "status",
          text:
            durationMs === undefined
              ? "Waited"
              : `Waited ${(durationMs / 1_000).toFixed(durationMs < 1_000 ? 2 : 0)}s`,
          severity: "info",
        },
      };
    }

    /**
     * Structurally understood but intentionally not rendered.
     *
     * `userMessage` is the prompt or a steer — it is used for dispatch
     * reconciliation and for placing a steer (`user.message`) via `clientId`,
     * never drawn as part of the assistant's reply.
     * `enteredReviewMode`/`exitedReviewMode` belong to Codex's own review flow,
     * which Orkestrator deliberately does not surface (code review here is an
     * Orkestrator-owned pipeline). `functionCallOutput` is the raw half of a
     * call whose rendered half is already in the transcript. They are named
     * explicitly so a genuinely new item type is still distinguishable.
     */
    case "userMessage":
    case "enteredReviewMode":
    case "exitedReviewMode":
    case "functionCallOutput":
      return { item: null, unsupportedType: type };

    default:
      return { item: null, unsupportedType: type };
  }
}

/**
 * Builds a `todo_list` item from a `turn/plan/updated` notification.
 *
 * app-server reports the plan as a turn-level notification rather than an item,
 * but the UI has always rendered it as a todo list, so it is synthesized into one
 * under a stable per-turn id.
 */
export function planUpdateToTodoList(turnId: string, plan: unknown): EngineItem | null {
  if (!Array.isArray(plan)) return null;
  const items = plan
    .filter(isRecord)
    .map((step) => ({
      text: str(step.step) ?? "",
      completed: step.status === "completed",
      ...(step.status === "inProgress" ? { inProgress: true as const } : {}),
    }))
    .filter((step) => step.text.length > 0);
  if (items.length === 0) return null;

  // Stable id: successive plan updates replace one another rather than stacking.
  return { id: `plan-${turnId}`, type: "todo_list", items } as EngineItem;
}

/** Extracts `clientId` from a live or persisted `userMessage`. */
export function userMessageClientId(raw: unknown): string | null {
  if (!isRecord(raw) || raw.type !== "userMessage") return null;
  return typeof raw.clientId === "string" ? raw.clientId : null;
}
