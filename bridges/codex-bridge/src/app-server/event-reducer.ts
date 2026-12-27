/**
 * Translates app-server notifications into engine events.
 *
 * Pure and synchronous by design. It performs no I/O, holds no locks and awaits
 * nothing, so it is safe to call from the per-thread notification queue without
 * risking back-pressure onto app-server's bounded outbound queue.
 *
 * Unknown notification methods are reported rather than thrown: `app-server` is
 * experimental and a Codex upgrade may add methods mid-rollout. Crashing the
 * bridge on an unrecognised notification would take down every Codex tab in the
 * environment for something purely additive.
 */
import { isCodexReasoningEffort } from "@orkestrator/protocol/codex-model-catalog";
import { adaptAppServerItem, planUpdateToTodoList, userMessageClientId } from "./item-adapter.js";
import { codexErrorInfoHttpStatus, codexErrorInfoToCode } from "./errors.js";
import { rateLimitReachedType, spendControlFromSnapshot } from "./spend-control.js";
import type { InboundNotification } from "./envelope-validation.js";
import type {
  EngineError,
  EngineEvent,
  EngineGeneration,
  EngineRateLimitWindowUpdate,
} from "../engine/types.js";

export interface ReduceResult {
  events: EngineEvent[];
  /** Set when the method is not in the pinned protocol. */
  unknownMethod?: string;
  /** Set when an item was structurally valid but has no rendering. */
  unsupportedItemType?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function nonNegativeNum(value: unknown): number | undefined {
  const parsed = num(value);
  return parsed !== undefined && parsed >= 0 ? parsed : undefined;
}

/**
 * ECMAScript `Date` only represents ±8.64e15 ms around the epoch. `new Date(x)`
 * outside that range yields an Invalid Date and `toISOString()` *throws* — inside
 * a reducer this file's header promises is total, from a value app-server can
 * report as any JSON number. Out-of-range resets are dropped rather than clamped:
 * a fabricated boundary timestamp would be shown to the user as fact.
 */
const MAX_DATE_MS = 8.64e15;

function nonNegativeDateMs(value: unknown): number | undefined {
  const parsed = nonNegativeNum(value);
  return parsed !== undefined && parsed <= MAX_DATE_MS ? parsed : undefined;
}

function epochSecondsToIso(value: unknown): string | undefined {
  const seconds = num(value);
  if (seconds === undefined) return undefined;
  const ms = seconds * 1_000;
  if (!Number.isFinite(ms) || Math.abs(ms) > MAX_DATE_MS) return undefined;
  return new Date(ms).toISOString();
}

/** app-server `TurnError` → engine error, keeping the structured code. */
export function toTurnError(raw: unknown): EngineError {
  if (!isRecord(raw)) {
    return { message: typeof raw === "string" ? raw : "Codex reported an error" };
  }
  const code = codexErrorInfoToCode(raw.codexErrorInfo);
  const httpStatusCode = codexErrorInfoHttpStatus(raw.codexErrorInfo);
  return {
    message: str(raw.message) ?? "Codex reported an error",
    ...(code ? { code } : {}),
    ...(str(raw.additionalDetails) ? { details: str(raw.additionalDetails) } : {}),
    ...(httpStatusCode === undefined ? {} : { httpStatusCode }),
  };
}

/**
 * `turn/completed` carries the whole turn; the status decides how the bridge
 * finalizes. `inProgress` here would be a protocol contradiction, so it is
 * treated as completed rather than leaving the turn forever unresolved.
 */
function turnStatus(value: unknown): "completed" | "interrupted" | "failed" {
  return value === "interrupted" ? "interrupted" : value === "failed" ? "failed" : "completed";
}

/**
 * Notifications that are deliberately ignored.
 *
 * These are real, known methods that carry no information the normalized message
 * model represents. Listing them explicitly means a genuinely *new* method still
 * shows up as `unknownMethod` in metrics instead of hiding in a catch-all.
 */
const IGNORED_METHODS = new Set([
  // Connection/account scope, not thread scope.
  "account/updated",
  "account/gatewayOAuth/changed",
  "account/login/completed",
  "app/list/updated",
  "remoteControl/status/changed",
  "mcpServer/oauthLogin/completed",
  "mcpServer/startupStatus/updated",
  "fs/changed",
  "externalAgentConfig/import/progress",
  "externalAgentConfig/import/completed",
  "fuzzyFileSearch/sessionUpdated",
  "fuzzyFileSearch/sessionCompleted",
  "windows/worldWritableWarning",
  "windowsSandbox/setupCompleted",
  // Advisory only; surfaced through logs rather than the transcript.
  "warning",
  "guardianWarning",
  "deprecationNotice",
  "configWarning",
  "model/verification",
  "model/safetyBuffering/updated",
  "turn/moderationMetadata",
  // Raw response completion is otherwise redundant with the structured item
  // stream. `rawResponseItem/completed` is handled narrowly below for custom
  // apply_patch failures, which app-server does not promote to `fileChange`.
  "rawResponse/completed",
  // Project and thread metadata Orkestrator owns from its own environment
  // record. The bridge is told which workspace it serves at launch and never
  // follows app-server's view of it, so adopting these would let the agent's
  // idea of the project disagree with the environment's.
  "project/changed",
  "thread/project/updated",
  // Codex's own queue of user turns. Orkestrator's queue is backend-owned and
  // is the one the composer shows; mirroring a second one would give the user
  // two lists that can disagree. Plan 05 reconciles the queues that matter.
  "thread/queue/changed",
  // A text prediction derived from a finished turn (codex 0.162). The pinned
  // protocol has no client method that asks for one, so the bridge has no
  // surface it could belong to.
  "thread/prediction/updated",
  // Codex's per-thread unread marker (codex 0.164). Orkestrator keeps its own
  // read state for a tab, so adopting Codex's would give the user two unread
  // markers that can disagree.
  "thread/readState/changed",
  // The review-mode counterpart of the approval flow. Code review is an
  // Orkestrator-owned pipeline (see the plan index), so the strict-review
  // demand has no surface here to raise; the approval itself still arrives as
  // a normal `item/permissions/requestApproval`.
  "autoApprovalReview/strictReviewRequired",
  // Raw pass-through of an MCP server's own notification stream. The tool call
  // it belongs to is already rendered from `item/*`; this is the untyped
  // duplicate underneath it.
  "mcpServer/event/stream/notification",
  // Bookkeeping the bridge tracks itself.
  "thread/status/changed",
  "thread/archived",
  "thread/unarchived",
  "thread/deleted",
  "thread/closed",
  "thread/goal/updated",
  "thread/goal/cleared",
  "thread/environment/connected",
  "thread/environment/disconnected",
  // Thread sections are decided out (0007); 0.167.0 sends this only after a
  // `thread/section/move`, which the bridge never calls.
  "thread/section/changed",
  // Codex's own thread attachments (`thread/attachment/add`) and thread
  // search stream (`thread/search/stream`, 0.173.0). The bridge calls
  // neither, so neither is ever about something it asked for.
  "thread/attachment/updated",
  "thread/search/partial",
  // Provisional text for a `thread/sample` request (0.177.1). The bridge never
  // calls `thread/sample`, so no delta can belong to anything it asked for.
  "thread/sample/textDelta",
  "hook/started",
  "hook/completed",
  "item/autoApprovalReview/started",
  "item/autoApprovalReview/completed",
  "command/exec/outputDelta",
  "process/outputDelta",
  "process/exited",
  // Realtime voice sessions are not part of native chat. All eleven
  // `thread/realtime/*` methods the generated protocol defines are listed, so
  // a realtime session cannot inflate `protocol.unknownNotifications`.
  "thread/realtime/started",
  "thread/realtime/itemAdded",
  "thread/realtime/item/started",
  "thread/realtime/item/completed",
  "thread/realtime/item/transcript/delta",
  "thread/realtime/transcript/delta",
  "thread/realtime/transcript/done",
  "thread/realtime/outputAudio/delta",
  "thread/realtime/sdp",
  "thread/realtime/error",
  "thread/realtime/closed",
]);

export function isIgnoredNotification(method: string): boolean {
  return IGNORED_METHODS.has(method);
}

/**
 * Reduces one notification.
 *
 * `handle` is threaded through so events can be routed to the right thread
 * context even before a `threadId` is known (a `turn/start` response can lose the
 * race with the notifications it triggers).
 */
export function reduceNotification(
  notification: InboundNotification,
  generation: EngineGeneration,
  handle?: string,
): ReduceResult {
  const params = notification.params;
  const base = { engineGeneration: generation, ...(handle ? { handle } : {}) };
  const threadId = isRecord(params) ? (str(params.threadId) ?? null) : null;
  const turnId = isRecord(params) ? str(params.turnId) : undefined;

  switch (notification.method) {
    // Connection-scoped invalidation with an empty payload. Emitting a mark and
    // nothing else keeps this O(1) on the notification path; the command
    // catalogue coalesces a burst into at most one off-loop `skills/list`.
    case "skills/changed":
      return { events: [{ kind: "skills.changed", ...base }] };

    case "thread/settings/updated": {
      const settings =
        isRecord(params) && isRecord(params.threadSettings) ? params.threadSettings : undefined;
      const model = settings ? str(settings.model)?.trim() : undefined;
      const reasoningEffort = settings ? str(settings.effort)?.trim() : undefined;
      if (!threadId || !model) return { events: [] };
      return {
        events: [
          {
            kind: "thread.model.updated",
            threadId,
            model,
            ...(reasoningEffort ? { reasoningEffort } : {}),
            ...base,
          },
        ],
      };
    }

    case "model/rerouted": {
      const model = isRecord(params) ? str(params.toModel)?.trim() : undefined;
      if (!threadId || !turnId || !model) return { events: [] };
      return {
        events: [
          {
            kind: "turn.model.updated",
            threadId,
            turnId,
            model,
            ...base,
          },
        ],
      };
    }

    // Codex re-authenticating a model provider mid-session. Surfaced as the
    // tab's `auth` notice rather than as a transcript row.
    case "modelProvider/authRecoveryStarted":
    case "modelProvider/authRecoveryCompleted": {
      if (!threadId || !isRecord(params)) return { events: [] };
      const message = str(params.message)?.trim().slice(0, 300);
      const provider = str(params.provider)?.trim().slice(0, 64);
      return {
        events: [
          {
            kind: "thread.authRecovery",
            threadId,
            phase:
              notification.method === "modelProvider/authRecoveryStarted" ? "started" : "completed",
            ...(message ? { message } : {}),
            ...(provider ? { provider } : {}),
            ...base,
          },
        ],
      };
    }

    case "thread/tokenUsage/updated": {
      if (!isRecord(params) || !threadId || !turnId || !isRecord(params.tokenUsage)) {
        return { events: [] };
      }
      // Tokens only: `ThreadTokenUsage` carries no price, so this snapshot has
      // no `costUsd` and therefore no `costSource`. The protocol's only dollar
      // figures are `ThreadUsage.estimatedUsageUsdMicros` and
      // `nativeUsageUsdMicros` ("None means unknown, not zero") from a
      // per-thread `account/usage/read`, which this bridge does not request.
      const total = isRecord(params.tokenUsage.total) ? params.tokenUsage.total : {};
      const last = isRecord(params.tokenUsage.last) ? params.tokenUsage.last : {};
      const contextWindow = num(params.tokenUsage.modelContextWindow) ?? 0;
      const usedTokens = num(last.totalTokens) ?? 0;
      return {
        events: [
          {
            kind: "thread.usage.updated",
            threadId,
            turnId,
            usage: {
              usedTokens,
              totalTokens: contextWindow,
              percentUsed:
                contextWindow > 0 ? Math.min(100, (usedTokens / contextWindow) * 100) : 0,
              inputTokens: num(total.inputTokens),
              outputTokens: num(total.outputTokens),
              cacheReadTokens: num(total.cachedInputTokens),
              cacheWriteTokens: num(total.cacheWriteInputTokens),
              reasoningTokens: num(total.reasoningOutputTokens),
              lastTurnTokens: usedTokens,
              sessionTokens: num(total.totalTokens),
              turns: [
                {
                  turnId,
                  at: new Date().toISOString(),
                  inputTokens: num(last.inputTokens),
                  outputTokens: num(last.outputTokens),
                  cacheReadTokens: num(last.cachedInputTokens),
                  cacheWriteTokens: num(last.cacheWriteInputTokens),
                  reasoningTokens: num(last.reasoningOutputTokens),
                  totalTokens: num(last.totalTokens),
                },
              ],
              estimated: false,
              source: "codex",
              updatedAt: new Date().toISOString(),
            },
            ...base,
          },
          // Usage is reported once per model response, so it also closes one.
          { kind: "model.response.completed", threadId, turnId, ...base },
        ],
      };
    }

    /**
     * A **sparse** rolling update, per the generated protocol: only the fields
     * present carry information, and an absent one must not clear the last
     * observed value. The event therefore lists only the windows this update
     * actually carried — merging into the retained snapshot is the consumer's
     * job. The credit balance is not carried: it is not shown anywhere.
     */
    case "account/rateLimits/updated": {
      if (!isRecord(params) || !isRecord(params.rateLimits)) return { events: [] };
      const snapshot = params.rateLimits;
      // A metered feature's own bucket shares these two slots but is not the
      // account's general limit, and must not be read as one.
      const limitId = str(snapshot.limitId);
      if (limitId && limitId !== "codex") return { events: [] };
      const windows: EngineRateLimitWindowUpdate[] = [];
      const limitName =
        typeof snapshot.limitName === "string" && snapshot.limitName.length > 0
          ? snapshot.limitName
          : undefined;
      if (!isRecord(snapshot.primary) && limitName !== undefined) {
        windows.push({ slot: "primary", label: limitName });
      }
      for (const [key, label] of [
        ["primary", "Primary"],
        ["secondary", "Secondary"],
      ] as const) {
        const window = isRecord(snapshot[key]) ? snapshot[key] : undefined;
        if (!window) continue;
        const resetsAt = epochSecondsToIso(window.resetsAt);
        const usedPercent = num(window.usedPercent);
        const windowMinutes = nonNegativeNum(window.windowDurationMins);
        windows.push({
          slot: key,
          ...(key === "secondary"
            ? { label }
            : limitName !== undefined
              ? { label: limitName }
              : {}),
          ...(usedPercent !== undefined ? { usedPercent } : {}),
          ...(resetsAt !== undefined ? { resetsAt } : {}),
          ...(windowMinutes !== undefined ? { windowMinutes } : {}),
        });
      }
      const spendControl = spendControlFromSnapshot(snapshot);
      const reachedType = rateLimitReachedType(snapshot);
      return {
        events: [
          {
            kind: "account.rateLimits.updated",
            rateLimits: windows,
            ...(spendControl ? { spendControl } : {}),
            ...(reachedType ? { rateLimitReachedType: reachedType } : {}),
            ...base,
          },
        ],
      };
    }

    case "thread/started": {
      const thread = isRecord(params) ? params.thread : undefined;
      const id = isRecord(thread) ? str(thread.id) : undefined;
      if (!id) return { events: [] };
      return { events: [{ kind: "thread.started", threadId: id, ...base }] };
    }

    /**
     * A terminal edge for `thread/compact/start`, which returns before the
     * rewrite has happened. Deprecated in Codex 0.169.0, which reports a
     * completed `contextCompaction` item instead and no longer sends this; older
     * Codex still does, so both finish a compaction, once
     * (`app-server-runtime-compaction.ts`).
     *
     * Retain the wire turn ID for correlation. The runtime handles this
     * before the generic turn-scoped event queue.
     */
    case "thread/compacted": {
      if (!threadId || !turnId) return { events: [] };
      return { events: [{ kind: "thread.compacted", threadId, turnId, ...base }] };
    }

    // Another client rewound the thread (our own `thread/revert` reports here
    // too). It names no turn, so the runtime reads which turns remain.
    case "thread/reverted": {
      if (!threadId) return { events: [] };
      return { events: [{ kind: "thread.reverted", threadId, ...base }] };
    }

    case "thread/name/updated": {
      if (!threadId) return { events: [] };
      const name = isRecord(params) ? str(params.threadName) : undefined;
      return { events: [{ kind: "thread.name.updated", threadId, name, ...base }] };
    }

    case "turn/started": {
      const turn = isRecord(params) ? params.turn : undefined;
      const id = isRecord(turn) ? str(turn.id) : undefined;
      if (!id) return { events: [] };
      return { events: [{ kind: "turn.started", threadId, turnId: id, ...base }] };
    }

    case "turn/completed": {
      const turn = isRecord(params) ? params.turn : undefined;
      if (!isRecord(turn)) return { events: [] };
      const id = str(turn.id);
      if (!id) return { events: [] };
      const status = turnStatus(turn.status);
      return {
        events: [
          {
            kind: "turn.completed",
            threadId,
            turnId: id,
            status,
            // Only populated when the turn actually failed.
            ...(status === "failed" && turn.error ? { error: toTurnError(turn.error) } : {}),
            ...base,
          },
        ],
      };
    }

    /**
     * A standalone error. Deliberately *not* terminal: app-server can report a
     * retryable failure and still complete the turn, so treating this as the end
     * would strand a turn that is about to succeed.
     */
    case "error": {
      if (!isRecord(params)) return { events: [] };
      return {
        events: [
          {
            kind: "error",
            threadId,
            turnId: str(params.turnId),
            error: toTurnError(params.error),
            willRetry: params.willRetry === true,
            ...base,
          },
        ],
      };
    }

    case "item/started":
    case "item/completed": {
      if (!isRecord(params) || !turnId) return { events: [] };
      const { item, unsupportedType } = adaptAppServerItem(params.item);
      const completed = notification.method === "item/completed";
      const startedAtMs = completed ? undefined : nonNegativeDateMs(params.startedAtMs);
      if (!item) {
        // Never an item of the reply, but where it arrives says where a steer
        // belongs. An older app-server may leave the client id out.
        const clientId = userMessageClientId(params.item);
        return {
          events: clientId
            ? [
                {
                  kind: "user.message",
                  threadId,
                  turnId,
                  clientId,
                  ...(startedAtMs === undefined ? {} : { startedAtMs }),
                  ...base,
                },
              ]
            : [],
          unsupportedItemType: unsupportedType,
        };
      }
      const completedAtMs = completed ? nonNegativeDateMs(params.completedAtMs) : undefined;
      return {
        events: [
          {
            kind: completed ? "item.completed" : "item.started",
            threadId,
            turnId,
            item,
            ...(startedAtMs === undefined ? {} : { startedAtMs }),
            ...(completedAtMs === undefined ? {} : { completedAtMs }),
            ...base,
          },
        ],
      };
    }

    case "item/agentMessage/delta": {
      if (!isRecord(params) || !turnId) return { events: [] };
      const itemId = str(params.itemId);
      const delta = typeof params.delta === "string" ? params.delta : undefined;
      if (!itemId || delta === undefined) return { events: [] };
      return {
        events: [{ kind: "item.text.delta", threadId, turnId, itemId, delta, ...base }],
      };
    }

    case "item/reasoning/summaryTextDelta":
    case "item/reasoning/textDelta": {
      if (!isRecord(params) || !turnId) return { events: [] };
      const itemId = str(params.itemId);
      const delta = typeof params.delta === "string" ? params.delta : undefined;
      if (!itemId || delta === undefined) return { events: [] };
      const summary = notification.method === "item/reasoning/summaryTextDelta";
      return {
        events: [
          {
            kind: "item.reasoning.delta",
            threadId,
            turnId,
            itemId,
            delta,
            channel: summary ? "summary" : "content",
            index: num(summary ? params.summaryIndex : params.contentIndex) ?? 0,
            ...base,
          },
        ],
      };
    }

    case "item/reasoning/summaryPartAdded":
      // Only a boundary marker; the index on subsequent deltas carries the split.
      return { events: [] };

    case "serverRequest/resolved": {
      // Another client answered a request this bridge may still be showing a
      // card for. Withdrawing it is what stops the user staring at a question
      // that has already been decided until it times out.
      if (!isRecord(params)) return { events: [] };
      const requestId = params.requestId;
      if (typeof requestId !== "string" && typeof requestId !== "number") return { events: [] };
      return {
        events: [{ kind: "serverRequest.resolved", threadId, requestId, ...base }],
      };
    }

    case "item/mcpToolCall/progress":
    case "item/fileChange/outputDelta":
    case "item/plan/delta": {
      // Three shapes, one meaning: "this item is still working, and here is
      // what it is doing". They carry different field names — `message` for an
      // MCP call, `delta` for a file change or a streaming plan — so they are
      // normalized here rather than three times downstream.
      if (!isRecord(params) || !turnId) return { events: [] };
      const itemId = str(params.itemId);
      const message = str(params.message) ?? str(params.delta);
      if (!itemId || !message) return { events: [] };
      return {
        events: [{ kind: "item.progress", threadId, turnId, itemId, message, ...base }],
      };
    }

    case "item/commandExecution/outputDelta": {
      if (!isRecord(params) || !turnId) return { events: [] };
      const itemId = str(params.itemId);
      const delta = typeof params.delta === "string" ? params.delta : undefined;
      if (!itemId || delta === undefined) return { events: [] };
      return {
        events: [{ kind: "item.command.outputDelta", threadId, turnId, itemId, delta, ...base }],
      };
    }

    case "item/commandExecution/terminalInteraction": {
      if (!threadId || !turnId) return { events: [] };
      return { events: [{ kind: "model.tool.called", threadId, turnId, ...base }] };
    }

    case "rawResponseItem/completed": {
      if (!isRecord(params) || !threadId || !turnId || !isRecord(params.item)) {
        return { events: [] };
      }
      const rawItem = params.item;
      const payloadType = str(rawItem.type);
      if (payloadType === "configuration_update") {
        const reasoning = isRecord(rawItem.reasoning) ? rawItem.reasoning : undefined;
        const reasoningEffort = reasoning ? str(reasoning.effort)?.trim() : undefined;
        // Raw inference values are not necessarily app-server effort ids.
        if (!reasoningEffort || !isCodexReasoningEffort(reasoningEffort)) return { events: [] };
        return {
          events: [
            {
              kind: "turn.configuration.updated",
              threadId,
              turnId,
              reasoningEffort,
              ...base,
            },
          ],
        };
      }
      const callId = str(rawItem.call_id);
      if (!callId) return { events: [] };
      const boundary =
        payloadType === "function_call" ||
        payloadType === "custom_tool_call" ||
        payloadType === "local_shell_call"
          ? [{ kind: "model.tool.called" as const, threadId, turnId, ...base }]
          : [];

      if (payloadType === "custom_tool_call" && str(rawItem.name) === "apply_patch") {
        const startedAtMs = nonNegativeDateMs(params.startedAtMs);
        return {
          events: [
            {
              kind: "item.dynamic.started",
              threadId,
              turnId,
              item: {
                id: callId,
                type: "dynamic_tool_call",
                tool: "apply_patch",
                arguments: rawItem.input,
                content_items: [],
                status: "in_progress",
              },
              ...(startedAtMs === undefined ? {} : { startedAtMs }),
              ...base,
            },
          ],
        };
      }

      if (payloadType === "custom_tool_call_output") {
        return {
          events: [
            {
              kind: "item.dynamic.output",
              threadId,
              turnId,
              itemId: callId,
              output: rawItem.output,
              ...base,
            },
          ],
        };
      }

      return { events: boundary };
    }

    /**
     * In-progress patch content. Re-emitted as an `item.updated` so the diff the
     * agent is building is visible before the patch is applied.
     */
    case "item/fileChange/patchUpdated": {
      if (!isRecord(params) || !turnId) return { events: [] };
      const itemId = str(params.itemId);
      if (!itemId) return { events: [] };
      const { item } = adaptAppServerItem({
        id: itemId,
        type: "fileChange",
        changes: params.changes,
        status: "inProgress",
      });
      if (!item) return { events: [] };
      return { events: [{ kind: "item.updated", threadId, turnId, item, ...base }] };
    }

    case "turn/plan/updated": {
      if (!isRecord(params) || !turnId) return { events: [] };
      const item = planUpdateToTodoList(turnId, params.plan);
      if (!item) return { events: [] };
      return { events: [{ kind: "item.updated", threadId, turnId, item, ...base }] };
    }

    case "turn/diff/updated": {
      if (!isRecord(params) || !turnId) return { events: [] };
      const diff = typeof params.diff === "string" ? params.diff : undefined;
      if (diff === undefined) return { events: [] };
      return { events: [{ kind: "turn.diff", threadId, turnId, diff, ...base }] };
    }

    default: {
      if (isIgnoredNotification(notification.method)) return { events: [] };
      // Additive protocol change. Counted, never fatal.
      return {
        events: [{ kind: "unknown.protocol", method: notification.method, ...base }],
        unknownMethod: notification.method,
      };
    }
  }
}

/**
 * Reduces the turns returned by `thread/resume` / `thread/read` into the same
 * events a live stream would have produced.
 *
 * Sharing one path means a rehydrated transcript and a streamed one cannot drift:
 * resume-after-restart renders identically to the original turn.
 */
export function reduceHistoricalTurns(
  turns: unknown,
  generation: EngineGeneration,
  threadId: string,
  handle?: string,
): { events: EngineEvent[]; unsupportedItemTypes: string[] } {
  const events: EngineEvent[] = [];
  const unsupportedItemTypes: string[] = [];
  if (!Array.isArray(turns)) return { events, unsupportedItemTypes };

  const base = { engineGeneration: generation, ...(handle ? { handle } : {}) };

  for (const turn of turns) {
    if (!isRecord(turn)) continue;
    const turnId = str(turn.id);
    if (!turnId) continue;

    events.push({ kind: "turn.started", threadId, turnId, ...base });

    for (const rawItem of Array.isArray(turn.items) ? turn.items : []) {
      const { item, unsupportedType } = adaptAppServerItem(rawItem);
      if (!item) {
        if (unsupportedType) unsupportedItemTypes.push(unsupportedType);
        continue;
      }
      // Historical items are final by definition.
      events.push({ kind: "item.completed", threadId, turnId, item, ...base });
    }

    // A turn still `inProgress` in persisted history is genuinely still running
    // (we are resuming into it), so it must not be finalized here.
    if (turn.status === "inProgress") continue;

    const status = turnStatus(turn.status);
    events.push({
      kind: "turn.completed",
      threadId,
      turnId,
      status,
      ...(status === "failed" && turn.error ? { error: toTurnError(turn.error) } : {}),
      ...base,
    });
  }

  return { events, unsupportedItemTypes };
}
