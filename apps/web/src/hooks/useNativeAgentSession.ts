import { inheritAnswerSize, visit, updateCounter } from "@/lib/open-timing";
import { NativeInlineTranscript } from "./native-inline-transcript";
import { NativeReadBackoff } from "./native-read-backoff";
import type { EstablishedNativeAgentSession } from "@orkestrator/protocol/contract/domains/native-sessions";
import { environmentStore, useEnvironmentStore } from "@/stores/environmentStore";
import { unreadResultActivityAt, type UnreadResultRead } from "@/lib/unread-result-view";
import { hostTimeZone } from "@orkestrator/protocol/schedule-time";
import { toast } from "sonner";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import { INTERACTIVE_AGENT_INTERACTION_POLICY } from "@orkestrator/protocol/agent-interactions";
import type {
  AgentInteractionApplyOutcome,
  AgentInteractionResolution,
} from "@orkestrator/protocol/agent-interactions";
import type {
  AgentModel,
  NativeAsyncQuestionSelections,
  NativeAgentCommandIntent,
  NativeAgentComposerState,
  NativeAgentControlUpdate,
  NativeAgentDispatchOutcome,
  NativeAgentMessagePage,
  NativeAgentMessageWindow,
  NativeAgentModelSubstitution,
  NativeAgentSessionProjection,
  NativeAgentSessionAction,
  NativeAgentSessionActionOutcome,
  NativeAgentToolDetails,
  NativeAgentViewIdentity,
  NativeAgentDiscoverySection,
  NativeAgentDiscoverySectionTokens,
  NativeAgentDiscoveryUpdate,
  NativeAgentDiscoveryView,
  NativeAgentPendingUpdate,
  NativeAgentSessionStateUpdate,
  NativeAgentSessionStateView,
  NativeAgentTranscriptUpdate,
  NativeAgentTranscriptView,
} from "@orkestrator/protocol/native-agent";
import { afterNextPaint } from "@/lib/idle-preload";
import { NATIVE_AGENT_TRANSCRIPT_PATCH_VERSION } from "@orkestrator/protocol/native-agent-transcript-patch";
import {
  expandNativeAgentLeanStatePart,
  expandNativeAgentLeanTranscriptPart,
  expandPushedStateDelta,
  expandPushedTranscriptDelta,
  NATIVE_AGENT_LEAN_UPDATE_VERSION,
  type NativeAgentLeanBase,
  type NativeAgentLeanLiveUpdate,
} from "@orkestrator/protocol/native-agent-lean-update";
import {
  applyNativeAgentTranscriptDelta,
  NATIVE_AGENT_FIRST_WINDOW,
  DEFAULT_NATIVE_AGENT_LIVE_WINDOW,
  mergeNativeAgentDiscoveryAnswer,
  NATIVE_AGENT_LIVE_UPDATE_VERSION,
  NATIVE_AGENT_READ_OVERLOADED,
  nativeAgentCapabilities,
  withResolvedNativeComposerModel,
} from "@orkestrator/protocol/native-agent";
import { UnconfirmedComposerControlsError } from "@/lib/native-composer-controls";
import { getNativeAgentLiveUpdate } from "@/lib/backend";
import { AGENT_SEED_WAIT_MS, pendingAgentSeed, type AgentSeed } from "@/lib/open-environment-seed";
import { focusedVisitTrace, type FocusedVisitRead } from "@/lib/focused-visit-trace";
import { backendForScope } from "@/lib/backend/scope-backend";
import type { PromptQueueEditFinish } from "@/lib/prompt-queue-edit";
import { incompatibility } from "@orkestrator/protocol/contract/errors";
import { errorCode, ipcErrorText } from "@orkestrator/protocol/contract/ipc-error";
import {
  disableNativeLiveUpdate,
  invalidateNativeAgentSyncCapability,
  nativeLiveUpdateDisabled,
  nativeObservationEventsSupported,
  nativeTranscriptPatchesSupported,
  requireNativeAgentProgressiveSync,
} from "@/lib/native-agent-sync-capabilities";
import type { PermissionRuleChoiceInput } from "@/lib/backend/permission-rules";
import { encodedValueBytes, retainedHistoryBytes } from "@/lib/native-history-accounting";
import {
  checkHistoryPageFence,
  historyPageSession,
  sameHistoryPageSession,
  type HistoryPageFence,
} from "@/lib/native-history-page-fence";
import { isSlowLink } from "@/lib/link-quality";
import { NativeDiscoveryReads } from "@/lib/native-discovery-reads";
import {
  NativeDiscoveryReadSchedule,
  nativeSessionReadDemand,
} from "@/lib/native-session-read-policy";
import {
  registerNativeSessionView,
  runNativeSessionReadRound,
  type NativeSessionReadRound,
} from "@/lib/native-session-shared-reads";
import {
  nativeObservationInvalidationMatches,
  subscribeNativeObservationInvalidations,
} from "@/lib/native-observation-events";
import { nativeSessionInvalidationNamesDiscovery } from "@orkestrator/protocol/native-agent-observation";
import { onResourceChanged, onResourceResync } from "@/lib/resource-sync";
import { createSessionKey } from "@/lib/utils";
import { usePaneLayoutStore } from "@/stores/paneLayoutStore";
import { useCoordinatedRead } from "@/hooks/useCoordinatedRead";
import {
  evictNativeAgentHistoryCaches,
  nativeAgentHistoryBudgetBytes,
  nativeAgentHistoryBytesExcept,
  nativeAgentProjectionStore,
  useNativeAgentProjectionStore,
  type NativeAgentProjectionState,
  type NativeAgentSyncCacheEntry,
  type NativeAgentRetainedPageState,
  type NativeAgentProgressiveCacheEntry,
} from "@/stores/nativeAgentProjectionStore";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { useNodeScope } from "@/lib/node-scope/providers";
import { readCoordinatorFor } from "@/lib/read-coordinator";
import { pushClientFor, usePushSubscription } from "@/lib/push/push-subscriptions";
import type { PushKeyChange } from "@orkestrator/protocol/push-client";
import {
  NATIVE_SESSION_PUSH_TOPIC,
  formatNativeSessionPushKey,
  type PushInlineLink,
} from "@orkestrator/protocol/push-events";
import type { StoreApi } from "zustand/vanilla";
import type { ToolOutputTailSource } from "@/lib/chat/tool-output-tail";

/** Mirrors the backend ceiling, so the button stops offering what it would clamp. */
const MAX_MESSAGE_WINDOW = 4_096;
import { preferCompleteLiveHead } from "./native-agent-live-head";

export { IDLE_PROJECTION_REFRESH_MS } from "@/lib/native-session-read-policy";
const CLIENT_HISTORY_MAX_MESSAGES = 4_096;
const CLIENT_HISTORY_MAX_BYTES = 8 * 1024 * 1024;
/** Mirrors the backend page ceiling so a request is never silently clamped. */
const HISTORY_PAGE_MAX_MESSAGES = 200;
/** Pages of already-held rows a single "load earlier" may step past. */
const MAX_DUPLICATE_PAGE_SKIPS =
  Math.ceil(CLIENT_HISTORY_MAX_MESSAGES / HISTORY_PAGE_MAX_MESSAGES) + 1;
/**
 * How often a tab re-reads the history it holds while a row too large to travel
 * as a revision keeps changing. A row holding running subagents changes with
 * every tool they call, so this is what bounds the cost of following it.
 */
export const HELD_HISTORY_RECONCILE_INTERVAL_MS = 30_000;

// A stalled status or history response must not disable recovery indefinitely.
// Bound only the wait for a read. A dispatch is always allowed to settle under
// its original request id, and a late read cannot overwrite a newer attempt.
async function waitForManualRead<T>(read: Promise<T>, name: string): Promise<T> {
  const timeout = Promise.withResolvers<never>();
  const timer = window.setTimeout(() => {
    timeout.reject(new Error(`Reading the ${name} timed out. Try again.`));
  }, 15_000);
  try {
    return await Promise.race([read, timeout.promise]);
  } finally {
    window.clearTimeout(timer);
  }
}

function messagePartCount(message: unknown): number {
  const parts = (message as { parts?: unknown })?.parts;
  return Array.isArray(parts) ? parts.length : 0;
}

/**
 * The server's revised rows, by id; the first copy of an id wins because the
 * list is ordered newest change first.
 */
function revisedMessagesById<TMessage>(
  revised: readonly TMessage[] | undefined,
): Map<string, TMessage> | undefined {
  if (!revised?.length) return undefined;
  const byId = new Map<string, TMessage>();
  for (const message of revised) {
    const id = (message as { id?: unknown })?.id;
    if (typeof id === "string" && !byId.has(id)) byId.set(id, message);
  }
  return byId.size > 0 ? byId : undefined;
}

/**
 * Lay the server's revised rows over the copies this tab holds of them.
 *
 * A row is one model response, so a background tool result or a subagent
 * report can land on a row newer ones have already pushed out of the live
 * tail. The copy this tab retained from before that is otherwise never read
 * again, and a card launched there stayed "running" until a reload. A revised
 * row is the server's whole current row, so it replaces the held copy rather
 * than merging into it. Its position is outside the window, so an id this tab
 * does not hold is never inserted; `skip` names rows the same update delivered
 * itself, which stay authoritative. Returns `held` unchanged when nothing
 * differs, so an unchanged revision list keeps object identity (and the
 * cached byte sizes keyed on it).
 */
function withRevisedMessages<TMessage>(
  held: TMessage[],
  revised: ReadonlyMap<string, TMessage> | undefined,
  skip?: ReadonlySet<string>,
): TMessage[] {
  if (!revised || held.length === 0) return held;
  let changed = false;
  const next = held.map((message) => {
    const id = (message as { id?: unknown })?.id;
    if (typeof id !== "string" || skip?.has(id)) return message;
    const replacement = revised.get(id);
    if (
      replacement === undefined ||
      replacement === message ||
      JSON.stringify(replacement) === JSON.stringify(message)
    ) {
      return message;
    }
    changed = true;
    return replacement;
  });
  return changed ? next : held;
}

/**
 * A revision the projection on screen cannot mistake for an older read.
 *
 * `revision` is one ordering within a generation, but the surfaces that mint it
 * do not share a counter: the progressive transport increments locally on every
 * applied view, while the full projections mutations answer with carry the
 * backend's own
 * counter, which only moves when content changes. A tab that has polled for a
 * minute has therefore outrun the server's number, and `applyProjection` would
 * drop the next authoritative projection as stale.
 *
 * Only callers that have already fenced their read on sequence and operation
 * epoch may use this — ordering is established there, not here.
 */
function orderedRevision<TMessage>(
  current: NativeAgentSessionProjection<TMessage> | null,
  next: NativeAgentSessionProjection<TMessage>,
): number {
  return current && current.generation === next.generation && current.revision >= next.revision
    ? current.revision + 1
    : next.revision;
}

/**
 * Whether a click can still widen the window of a full projection (the one a
 * mutation answers with).
 *
 * Predating backends omit `canLoadEarlier`. A count (or reasonless) window
 * still responds to a larger `limit`; whole-message byte drops and part
 * trims do not, and a window already at the backend ceiling cannot grow.
 */
function effectiveCanLoadEarlier(window: NativeAgentMessageWindow): boolean {
  if (!window.truncated) return false;
  if (window.canLoadEarlier === false) return false;
  if (window.limit >= MAX_MESSAGE_WINDOW) return false;
  if (window.canLoadEarlier === true) return true;
  return window.truncationReason !== "bytes";
}

function withEffectiveLoadEarlier<TMessage>(
  projection: NativeAgentSessionProjection<TMessage>,
): NativeAgentSessionProjection<TMessage> {
  const window = projection.messageWindow;
  if (!window) return projection;
  if (!window.truncated) {
    if (window.canLoadEarlier !== true) return projection;
    return { ...projection, messageWindow: { ...window, canLoadEarlier: false } };
  }
  const canLoadEarlier = effectiveCanLoadEarlier(window);
  if (window.canLoadEarlier === canLoadEarlier) return projection;
  return { ...projection, messageWindow: { ...window, canLoadEarlier } };
}

/**
 * The load-earlier control, derived from what this client can actually fetch.
 *
 * A click acts only through a `cursor` this client holds: one click fetches a
 * real page. Every view whose provider pages names one (0232, 8110), and the
 * joined snapshot that once minted a cursor for a view without one is gone
 * (0232 task 4), so without a cursor there is nothing older to load.
 *
 * Driving the button from the server's live-tail boundary alone put an inert
 * action back on screen after every poll: the server keeps reporting that
 * messages exist before the live tail long after this client has paged back to
 * the start of the conversation. After the client budget or message ceiling is
 * exhausted, or a click proved nothing is fetchable, the control is retired
 * rather than left as a repeatable no-op.
 *
 * The window that remains decides which notice the tab shows, so it has to
 * say what is actually missing:
 *
 * - History paged to its start is missing no message. The server's window
 *   still reports the bytes it cut from the live tail, but those rows are on
 *   screen now; repeating its 16 MiB notice told the user that messages were
 *   omitted at the top of a conversation that was all there. A byte omission
 *   in a live or retained row still needs a notice.
 * - A cursor blocked by the client budget or a terminal incomplete page
 *   means some history is unavailable. An outstanding byte omission can be
 *   shown alongside that gap.
 */
function historyMessageWindow(params: {
  messageCount: number;
  retainedCount: number;
  cursor?: string;
  complete: boolean;
  serverWindow?: NativeAgentMessageWindow;
  unpageable?: boolean;
  budgetAvailable: boolean;
  pageState?: NativeAgentRetainedPageState;
}): NativeAgentMessageWindow | undefined {
  const { serverWindow, pageState } = params;
  const pageable =
    params.budgetAvailable &&
    !params.unpageable &&
    params.messageCount < MAX_MESSAGE_WINDOW &&
    Boolean(params.cursor);
  const unavailable = pageState?.unavailable === true || (!pageable && Boolean(params.cursor));
  const omittedMessages = Math.max(0, (serverWindow?.omittedMessages ?? 0) - params.retainedCount);
  const omittedParts = serverWindow?.omittedParts ?? 0;
  const bytesNotice =
    (pageState?.trimmedRowIds?.size ?? 0) > 0 ||
    (serverWindow?.truncationReason === "bytes" &&
      (omittedParts > 0 ||
        (!unavailable &&
          !params.complete &&
          (omittedMessages > 0 || serverWindow.omittedMessages === undefined))));
  if (
    !pageable &&
    !unavailable &&
    !bytesNotice &&
    (params.complete || params.unpageable || !serverWindow?.truncated)
  ) {
    return undefined;
  }
  return {
    limit: params.messageCount,
    truncated: true,
    truncationReason: bytesNotice ? "bytes" : "count",
    ...(omittedMessages > 0 ? { omittedMessages } : {}),
    ...(omittedParts > 0 ? { omittedParts } : {}),
    ...(unavailable && bytesNotice ? { historyUnavailable: true } : {}),
    canLoadEarlier: pageable,
  };
}

/** Retained page metadata follows the rows through replacements and eviction. */
function retainedPageState(
  state: NativeAgentRetainedPageState | undefined,
  messages: readonly unknown[],
): NativeAgentRetainedPageState | undefined {
  if (!state?.trimmedRowIds) return state;
  const trimmedRowIds = new Set<string>();
  for (const message of messages) {
    const id = (message as { id?: unknown })?.id;
    if (typeof id === "string" && state.trimmedRowIds.has(id)) trimmedRowIds.add(id);
  }
  return { ...state, trimmedRowIds };
}

/**
 * An unusable answer (oversized or invalid) reads as both parts `pending`, so
 * each is read on its own this round, and turns the combined read off.
 */
async function readLiveUpdate<TMessage>(
  scope: NodeScope,
  send: <T>(command: string, input: object, run: () => Promise<T>) => Promise<T>,
  input: Parameters<typeof getNativeAgentLiveUpdate>[0],
): Promise<NativeAgentLeanLiveUpdate<TMessage>> {
  try {
    return await send("live-update", input, () =>
      backendForScope(scope).getNativeAgentLiveUpdate<TMessage>(input),
    );
  } catch (error) {
    const invalidResponse =
      error instanceof Error &&
      (error.message === "Native agent live update response exceeded 20 MiB" ||
        error.message === "Invalid native agent live update response");
    if (!invalidResponse) throw error;
    disableNativeLiveUpdate(scope);
    const pending = { viewVersion: NATIVE_AGENT_LIVE_UPDATE_VERSION, status: "pending" } as const;
    return { viewVersion: NATIVE_AGENT_LIVE_UPDATE_VERSION, transcript: pending, state: pending };
  }
}

/**
 * Command rows and their catalogue state for a rebuilt projection.
 *
 * Discovery is read in parallel with transcript and state, so its snapshot can
 * land before any projection exists to carry it; a later read then answers
 * `unchanged`. Falling back to the held discovery view (for the same identity
 * only) keeps that first snapshot instead of losing the menu until it changes.
 */
function retainedCommandFields(
  current: Pick<NativeAgentSessionProjection, "slashCommands" | "slashCommandCatalogue"> | null,
  discovery: NativeAgentDiscoveryView | undefined,
  identity: NativeAgentViewIdentity,
): Pick<NativeAgentSessionProjection, "slashCommands" | "slashCommandCatalogue"> {
  const section = sameProgressiveIdentity(discovery?.identity, identity)
    ? discovery?.sections.commands
    : undefined;
  const commands = current?.slashCommands ?? section?.value;
  const catalogue = current?.slashCommandCatalogue ?? section?.catalogue;
  return {
    ...(commands ? { slashCommands: commands } : {}),
    ...(catalogue ? { slashCommandCatalogue: catalogue } : {}),
  };
}

/**
 * Discovery's models section is the platform catalogue alone. The session's
 * composer can carry a row for its selected model that the catalogue lacks,
 * such as a Codex session-held model the login does not offer. Without that
 * row the picker would fall back to the first catalogue model, which is not
 * the one the next turn runs.
 */
function withRetainedSelectedModelRow(
  models: AgentModel[],
  composer: Pick<NativeAgentComposerState, "models" | "selectedModelId">,
): AgentModel[] {
  const selected = composer.selectedModelId;
  if (!selected || models.some((model) => model.id === selected)) return models;
  const row = composer.models.find((model) => model.id === selected);
  return row ? [...models, row] : models;
}

function sameProgressiveIdentity(
  left: NativeAgentViewIdentity | undefined,
  right: NativeAgentViewIdentity,
): boolean {
  return Boolean(
    left &&
    left.backendInstanceId === right.backendInstanceId &&
    left.environmentId === right.environmentId &&
    left.platform === right.platform &&
    left.logicalSessionKey === right.logicalSessionKey &&
    left.providerSessionId === right.providerSessionId &&
    left.sourceGeneration === right.sourceGeneration,
  );
}

/** A detached thread can answer with a preview before its history is loaded. */
function isPendingTranscriptPreview(view: NativeAgentTranscriptView | null): boolean {
  return (
    view?.freshness === "cached" &&
    !view.historyComplete &&
    !view.historyCursor &&
    view.messages.length === 0
  );
}

/**
 * How many repeat answers of one pending preview (the same identity and token)
 * the tab waits through for its history. The backend's own recovery of that
 * preview gives up after a few attempts within a couple of seconds and then
 * keeps answering the same token; past this many confirmations the view stops
 * claiming history is on its way and offers a retry instead.
 */
export const PENDING_PREVIEW_CONFIRMATION_LIMIT = 4;

function pendingPreviewKey(view: NativeAgentTranscriptView, token: string): string {
  const { identity } = view;
  return [
    identity.backendInstanceId,
    identity.providerSessionId,
    identity.sourceGeneration,
    token,
  ].join("\u0000");
}

/**
 * A transcript token is only meaningful when this tab still holds the body it
 * describes. A state-only placeholder with `messages: []` is not that body
 * unless the transcript surface itself already proved emptiness.
 */
function hasUsableTranscriptBody<TMessage>(
  projection: NativeAgentSessionProjection<TMessage> | null | undefined,
  availability: NativeAgentProgressiveCacheEntry["transcriptAvailability"],
): boolean {
  if (!projection) return false;
  if (availability === "empty") return true;
  return projection.messages.length > 0;
}

/**
 * Rebuild the live transcript view a remount needs to apply deltas.
 *
 * The shared store keeps the projection and the token separately. Without this,
 * a remount restores `knownToken` while `lastTranscriptViewRef` stays null and
 * the first delta is discarded.
 */
function restoreTranscriptViewFromProjection<TMessage>(
  identity: NativeAgentViewIdentity | undefined,
  projection: NativeAgentSessionProjection<TMessage> | null | undefined,
  historyEpoch: string | undefined,
  availability: NativeAgentProgressiveCacheEntry["transcriptAvailability"],
  metadata?: NativeAgentProgressiveCacheEntry["transcriptHistoryMetadata"],
): NativeAgentTranscriptView<TMessage> | null {
  if (!identity || !projection || !historyEpoch) return null;
  if (!hasUsableTranscriptBody(projection, availability)) return null;
  return {
    identity,
    freshness: availability === "empty" ? "empty" : "current",
    messages: projection.messages,
    ...(projection.messageWindow ? { messageWindow: projection.messageWindow } : {}),
    ...(projection.title ? { title: projection.title } : {}),
    historyEpoch,
    historyComplete: projection.messageWindow?.canLoadEarlier !== true,
    ...metadata,
  };
}

/** A merged sync transcript computed ahead of the fence that installs it. */
interface SyncMaterializationPlan<TMessage> {
  materialized: NativeAgentSessionProjection<TMessage>;
  live: NativeAgentSessionProjection<TMessage>;
  /** Absent when the live tail came from the progressive transcript. */
  token?: string;
  /** The paging epoch: that of the view whose direct cursor this tab adopted. */
  historyEpoch?: string;
  historyCursor?: string;
  /** Server-reported first message before the live tail, for recovery. */
  boundaryCursor?: string;
  historyComplete: boolean;
  historyPageState?: NativeAgentRetainedPageState;
  historyMessages: TMessage[];
  historyBytes: number;
  evictionGeneration: number;
}

/**
 * Forget the negotiated backend capability (the command scope's; see
 * `@/lib/native-agent-sync-capabilities`).
 *
 * The answer is cached for the life of the scope because it changes only
 * when the backend itself is replaced, and `onResourceResync` already
 * announces that. Tests are the one caller that swaps backends without an
 * announcement: a suite that advertises a different capability set has to say
 * so, or it inherits — and leaves behind — a protocol its own mocks do not
 * serve.
 */
export function resetNativeAgentSyncCapabilityForTests(): void {
  invalidateNativeAgentSyncCapability();
}

interface UseNativeAgentSessionOptions {
  platform: AgentPlatform;
  environmentId: string;
  tabId: string;
  initialAgentModel?: string;
  initialReasoningEffort?: string;
  defaultAgentModel?: string;
  defaultReasoningEffort?: string;
  initialProviderSessionId?: string;
  requireExistingResumeSession?: boolean;
  onResumeSessionReplaced?: (replacement: {
    requestedProviderSessionId: string;
    replacementProviderSessionId: string;
    logicalSessionKey: string;
  }) => Promise<void>;
  /**
   * Called when the backend created this tab's session on another model
   * because the configured one is unavailable (an OpenCode provider this login
   * has not connected). The configuration itself is unchanged.
   */
  onModelSubstituted?: (substitution: NativeAgentModelSubstitution) => void;
  initialConversationMode?: "build" | "plan";
  initialFastMode?: boolean;
  initialExecutionProfileId?: string;
  defaultFastMode?: boolean;
  /** Generic provider parameters applied only when a fresh session is created. */
  defaultParameterValues?: Record<string, string | boolean>;
  isActive?: boolean;
  /** Setup-gated tabs mount presentation without starting provider I/O. */
  enabled?: boolean;
  /**
   * The owner holds new turns: reads continue, but nothing establishes a
   * session. Adopting or ensuring one resolves a provider, which starts its
   * bridge. Reads answer from saved data while the backend holds the session.
   */
  sendingHeld?: boolean;
}

/**
 * What a Retry or Discard of a parked dispatch came to. `answered` carries the
 * backend's reply; `failed` is a thrown call, whose effect is unknown; `changed`
 * means the parked request was no longer the one the user chose, so nothing was
 * sent. `released` is true only when a fresh, authoritative state read after
 * the attempt no longer holds that request.
 */
export type NativeAgentDispatchRecovery<T> = (
  { status: "answered"; value: T } | { status: "failed"; error: unknown } | { status: "changed" }
) & { released: boolean };

export interface NativeAgentSendOptions {
  asyncQuestionSelections?: NativeAsyncQuestionSelections;
  /** Opaque token of the question card's submission, kept with the selections. */
  asyncQuestionAttempt?: string;
  requestId?: string;
  failureSessionId?: string;
  model?: string;
  reasoningEffort?: string;
  mode?: "build" | "plan";
  fastMode?: boolean;
  subAgent?: string;
  executionAgent?: string;
  includeLocalSettings?: boolean;
  promptSuggestions?: boolean;
  attachments?: Array<{
    type: "image" | "file";
    path: string;
    dataUrl?: string;
    filename?: string;
  }>;
  /** Command intent; absent keeps the legacy (typed) interpretation. */
  command?: NativeAgentCommandIntent;
}

/**
 * Whether adopting a session failed because the provider proved it no longer
 * exists, the one answer that may replace it. A backend that sends the code
 * (`native-agent-provider-session-missing`, over the gateway as `code` and
 * over Electron IPC as the message prefix) is read by the code alone; an older
 * backend, which sends no code, by its message's words.
 */
export function isProviderSessionMissingError(error: unknown): boolean {
  const code = errorCode(error);
  if (code !== undefined) return code === "native-agent-provider-session-missing";
  const message = error instanceof Error ? error.message : String(error);
  return message.includes("provider session was not found");
}

/**
 * Whether adopting the tab's saved provider session failed because the
 * backend's mapping for this tab already names a different one. That mapping
 * is authoritative: a resume made somewhere this tab was not mounted (the
 * public CLI's `session resume`, another window) rebinds the tab in the
 * backend, while the pane keeps the id it was opened with until a projection
 * rewrites it. The tab follows the mapping rather than failing on the stale
 * id at every Retry and reload.
 */
export function isProviderSessionCollisionError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes("Native agent session provider collision");
}

/**
 * Prompt text as it should travel.
 *
 * An ordinary prompt is trimmed as it always was. A command keeps its bytes —
 * trailing spaces, tabs and newlines in its arguments included — with only
 * leading whitespace removed, which is also all the backend trims.
 */
export function nativeSubmissionText(prompt: string, command?: NativeAgentCommandIntent): string {
  return command && command.kind !== "literal" ? prompt.replace(/^\s+/, "") : prompt.trim();
}

/**
 * The session's sync and progressive cache entries, read without subscribing.
 * They only seed the state and refs of `useNativeAgentSession` when it first
 * runs, and a change of session resets from `getState()`. Subscribing would
 * re-render the whole tab for every token that hook writes back, with nothing
 * new to show.
 */
function useSessionCacheSeeds(store: StoreApi<NativeAgentProjectionState>, sessionKey: string) {
  const { syncCaches, progressiveCaches } = store.getState();
  return {
    sharedSyncCache: syncCaches.get(sessionKey),
    sharedProgressiveCache: progressiveCaches.get(sessionKey),
  };
}

/**
 * The shared native-agent lifecycle controller.
 *
 * Long-running authority stays in the backend. This hook only installs full
 * authoritative snapshots, treats resource events as invalidation hints, and
 * keeps transient button state local.
 */
export function useNativeAgentSession<TMessage = unknown>({
  platform,
  environmentId,
  tabId,
  initialAgentModel,
  initialReasoningEffort,
  defaultAgentModel,
  defaultReasoningEffort,
  initialProviderSessionId,
  requireExistingResumeSession = false,
  onResumeSessionReplaced,
  onModelSubstituted,
  initialConversationMode,
  initialFastMode,
  initialExecutionProfileId,
  defaultFastMode,
  defaultParameterValues,
  isActive = true,
  enabled = true,
  sendingHeld = false,
}: UseNativeAgentSessionOptions) {
  const sessionKey = useMemo(() => createSessionKey(environmentId, tabId), [environmentId, tabId]);
  /*
   * The node this tab's session lives on: the nearest node scope (the app's
   * command scope outside a provider). Its projection store, capability
   * answers, shared reads, observation listener, change feed and read
   * coordinator are that node's, and its retained history reserves from the
   * window's shared transcripts budget under that node.
   */
  const scope = useNodeScope();
  const projectionStore = scope.store(nativeAgentProjectionStore);
  const unreadActivityAt = useEnvironmentStore((state) =>
    unreadResultActivityAt(state.getEnvironmentById(environmentId), sessionKey),
  );
  const [unreadRead, setUnreadRead] = useState<UnreadResultRead>();
  const unreadReadRef = useRef<UnreadResultRead>(undefined);
  const initialLaunchOptionsRef = useRef({
    model: initialAgentModel,
    reasoningEffort: initialReasoningEffort,
    mode: initialConversationMode,
    fastMode: initialFastMode,
    executionProfileId: initialExecutionProfileId,
  });
  const initialLaunchOptionsPendingRef = useRef(
    Boolean(
      initialAgentModel ||
      initialReasoningEffort ||
      initialConversationMode ||
      typeof initialFastMode === "boolean" ||
      initialExecutionProfileId,
    ),
  );
  // Saving a seeded session ID and clearing its one-shot launch options
  // feed the result of this very connection back through the tab props.
  const seededEstablishmentRef = useRef<NativeAgentViewIdentity | null>(null);
  const isInitializedRef = useRef(false);
  const lastInitTimeRef = useRef(0);
  const forkInFlightRef = useRef(false);
  // A cold-open tail is presentation only. In particular it must never enter
  // projectionRef, the shared store, the token chain or prompt echo detection.
  const [savedPreview, setSavedPreview] = useState<{
    scope: NodeScope;
    identity: NativeAgentViewIdentity;
    messages: TMessage[];
  } | null>(null);
  const cancelPreview = useRef<(() => void) | null>(null);
  const [runtimeProjection, setRuntimeProjection] =
    useState<NativeAgentSessionProjection<TMessage> | null>(null);
  const sharedProjection = useNativeAgentProjectionStore((state) =>
    state.projections.get(sessionKey),
  ) as NativeAgentSessionProjection<TMessage> | undefined;
  const { sharedSyncCache, sharedProgressiveCache } = useSessionCacheSeeds(
    projectionStore,
    sessionKey,
  );
  const matchingSharedProjection =
    sharedProjection?.platform === platform &&
    sharedProjection.environmentId === environmentId &&
    (!initialProviderSessionId || sharedProjection.sessionId === initialProviderSessionId)
      ? sharedProjection
      : undefined;
  const matchingProgressiveCache =
    sharedProgressiveCache?.identity?.environmentId === environmentId &&
    sharedProgressiveCache.identity.platform === platform &&
    sharedProgressiveCache.identity.logicalSessionKey === sessionKey &&
    (!initialProviderSessionId ||
      sharedProgressiveCache.identity.providerSessionId === initialProviderSessionId)
      ? sharedProgressiveCache
      : undefined;
  const [runtimeError, setRuntimeErrorState] = useState<string | null>(null);
  /*
   * Mirrors of the three failures the connection surface shows. A background
   * poll reads them to tell whether it starts over a failed view, which it
   * must leave on screen until it has an answer of its own (see `refresh`).
   */
  const runtimeErrorRef = useRef<string | null>(null);
  const setRuntimeError = useCallback((value: string | null) => {
    runtimeErrorRef.current = value;
    setRuntimeErrorState(value);
  }, []);
  const [resumeSessionReplacement, setResumeSessionReplacement] = useState<{
    requestedProviderSessionId: string;
    replacementProviderSessionId: string;
  } | null>(null);
  const [isRefreshing, setIsRefreshingState] = useState(enabled);
  /*
   * Mirrors of the two in-flight flags, so a setter that would not change the
   * value schedules no render. Background reads settle several times a second
   * during a turn; each redundant flag write used to cost the whole tab a
   * render.
   */
  const isRefreshingRef = useRef(enabled);
  const setIsRefreshing = useCallback((value: boolean) => {
    if (isRefreshingRef.current === value) return;
    isRefreshingRef.current = value;
    setIsRefreshingState(value);
  }, []);
  /**
   * Whether an authoritative read has finished for the current identity.
   *
   * A projection-less session is ambiguous on its own: an inactive tab has
   * simply never asked, while an active tab whose read came back empty has been
   * told there is nothing there. Only the second is a failure the user can act
   * on, so the connection surface needs to tell them apart rather than treating
   * every absent projection the same way.
   */
  const [hasCompletedRead, setHasCompletedRead] = useState(false);
  const [transcriptAvailability, setTranscriptAvailability] = useState<
    NativeAgentProgressiveCacheEntry["transcriptAvailability"]
  >(
    // Emptiness has to come from the transcript surface, not from an empty
    // message array. A session-state snapshot installs a projection with
    // `messages: []` before its paired transcript read resolves, so counting
    // messages would call a state-only placeholder an authoritative empty
    // transcript and suppress the shimmer for a session that still has history.
    matchingSharedProjection
      ? matchingProgressiveCache?.transcriptAvailability === "empty"
        ? "empty"
        : "cached"
      : "unavailable",
  );
  const transcriptAvailabilityRef = useRef(transcriptAvailability);
  const markTranscriptAvailability = useCallback(
    (availability: NativeAgentProgressiveCacheEntry["transcriptAvailability"]) => {
      transcriptAvailabilityRef.current = availability;
      setTranscriptAvailability(availability);
    },
    [],
  );
  const [transcriptRefreshing, setTranscriptRefreshing] = useState(enabled);
  /*
   * A first-window preview is on screen and the full live window that widens
   * it is pending. The full snapshot puts rows above the preview, so the tab
   * holds a reader who scrolled up across it, as it does for a history page.
   * Owned by the refresh sequence that painted the preview.
   */
  const [transcriptWidening, setTranscriptWidening] = useState(false);
  const transcriptWideningOwnerRef = useRef<number | null>(null);
  /*
   * The pending preview this view is waiting on (see
   * `PENDING_PREVIEW_CONFIRMATION_LIMIT`). Repeat answers of the same preview
   * count towards the limit and never restart it; only a different preview,
   * a settled view or an explicit manual refresh does.
   */
  const pendingPreviewWaitRef = useRef<{ key: string; confirmations: number } | null>(null);
  const [transcriptHistoryStalled, setTranscriptHistoryStalled] = useState(false);
  /** Whether `view` (answered under `token`) still holds the transcript as loading. */
  const holdPendingPreview = useCallback(
    (view: NativeAgentTranscriptView | null, token: string | undefined): boolean => {
      if (!view || token === undefined || !isPendingTranscriptPreview(view)) {
        pendingPreviewWaitRef.current = null;
        setTranscriptHistoryStalled(false);
        return false;
      }
      const key = pendingPreviewKey(view, token);
      const wait = pendingPreviewWaitRef.current;
      if (!wait || wait.key !== key) {
        pendingPreviewWaitRef.current = { key, confirmations: 0 };
        setTranscriptHistoryStalled(false);
        return true;
      }
      if (wait.confirmations < PENDING_PREVIEW_CONFIRMATION_LIMIT) wait.confirmations += 1;
      if (wait.confirmations < PENDING_PREVIEW_CONFIRMATION_LIMIT) return true;
      setTranscriptHistoryStalled(true);
      return false;
    },
    [],
  );
  /*
   * The unread result a transcript read made for it has answered (whatever
   * the answer). An unread result raised after an earlier read started is not
   * covered by that read's answer, so the view keeps loading until one is.
   */
  const [unreadTranscriptSettledAt, setUnreadTranscriptSettledAt] = useState<string>();
  /*
   * The provider session this tab created for itself on this mount, with no
   * view of any earlier conversation to go on. Such a conversation has no
   * history on its way, unlike one the tab resumes or already held.
   */
  const [freshTabSessionId, setFreshTabSessionId] = useState<string>();
  const [transcriptError, setTranscriptErrorState] = useState<string | null>(
    matchingProgressiveCache?.transcriptError ?? null,
  );
  const transcriptErrorRef = useRef<string | null>(transcriptError);
  const setTranscriptError = useCallback((value: string | null) => {
    transcriptErrorRef.current = value;
    setTranscriptErrorState(value);
  }, []);
  /*
   * Action authority is only ever granted by a live session-state read, so a
   * remount starts unavailable even when the shared cache still holds the
   * previous mount's snapshot. The cached *transcript* is readable regardless;
   * that separation is the point of the progressive view.
   */
  const [sessionStateAvailability, setSessionStateAvailability] =
    useState<NativeAgentProgressiveCacheEntry["stateAvailability"]>("unavailable");
  const [sessionStateRefreshing, setSessionStateRefreshingState] = useState(false);
  const sessionStateRefreshingRef = useRef(false);
  const setSessionStateRefreshing = useCallback((value: boolean) => {
    if (sessionStateRefreshingRef.current === value) return;
    sessionStateRefreshingRef.current = value;
    setSessionStateRefreshingState(value);
  }, []);
  const [sessionStateError, setSessionStateErrorState] = useState<string | null>(
    matchingProgressiveCache?.stateError ?? null,
  );
  const sessionStateErrorRef = useRef<string | null>(sessionStateError);
  const setSessionStateError = useCallback((value: string | null) => {
    sessionStateErrorRef.current = value;
    setSessionStateErrorState(value);
  }, []);
  const sessionStateAvailabilityRef = useRef(sessionStateAvailability);
  const markSessionStateAvailability = useCallback(
    (availability: NativeAgentProgressiveCacheEntry["stateAvailability"]) => {
      sessionStateAvailabilityRef.current = availability;
      setSessionStateAvailability(availability);
    },
    [],
  );
  /**
   * Begin a state read without surrendering authority.
   *
   * A refresh is not evidence that the last known state became wrong: the
   * session is still whatever the previous authoritative read said until a new
   * one contradicts it. Dropping to `refreshing` while a snapshot is already
   * held would blank pending approvals and lock the composer on every poll —
   * once every 500 ms during an active turn. Only a tab that has never had an
   * authoritative read shows `refreshing`, which is the genuine first-load
   * case the connecting state exists for.
   */
  const beginSessionStateRefresh = useCallback(
    (options?: { quiet?: boolean }) => {
      if (!options?.quiet) setSessionStateRefreshing(true);
      if (sessionStateAvailabilityRef.current !== "current") {
        markSessionStateAvailability("refreshing");
      }
      return sessionStateAvailabilityRef.current;
    },
    [markSessionStateAvailability, setSessionStateRefreshing],
  );
  const [isDispatching, setIsDispatching] = useState(false);
  /*
   * Dispatching work in flight, counted: a send's trailing refresh can still be
   * running when the next dispatch starts, and the earlier one ending must not
   * clear the flag the later one raised.
   */
  const dispatchesInFlightRef = useRef(0);
  const beginDispatching = useCallback(() => {
    dispatchesInFlightRef.current += 1;
    setIsDispatching(true);
  }, []);
  const endDispatching = useCallback(() => {
    dispatchesInFlightRef.current = Math.max(0, dispatchesInFlightRef.current - 1);
    if (dispatchesInFlightRef.current === 0) setIsDispatching(false);
  }, []);
  /**
   * How much transcript this tab has asked for. Undefined keeps the backend
   * default; `loadEarlierMessages` raises it, and the raised value is resent on
   * every subsequent read so the window cannot silently collapse.
   */
  /** Moves whenever held history is owed a re-read; see `reconcileHeldHistory`. */
  const [heldHistoryReconcileSignal, setHeldHistoryReconcileSignal] = useState(0);
  // Seed the imperative view from the shared renderer cache. Environment
  // switches unmount this hook, but the cache survives; using it here lets the
  // remount start its authoritative transcript read immediately instead of
  // waiting for a redundant provider-adoption probe first.
  const projectionRef = useRef<NativeAgentSessionProjection<TMessage> | null>(
    matchingSharedProjection ?? null,
  );
  const syncTokenRef = useRef<string | undefined>(sharedSyncCache?.token);
  const duplicatePageSkipsRef = useRef(0);
  const matchingTranscriptView = restoreTranscriptViewFromProjection(
    matchingProgressiveCache?.identity,
    matchingSharedProjection,
    matchingProgressiveCache?.transcriptHistoryEpoch,
    matchingProgressiveCache?.transcriptAvailability ?? "unavailable",
    matchingProgressiveCache?.transcriptHistoryMetadata,
  );
  const progressiveTranscriptTokenRef = useRef(
    matchingTranscriptView ? matchingProgressiveCache?.transcriptToken : undefined,
  );
  const lastTranscriptViewRef = useRef<NativeAgentTranscriptView<TMessage> | null>(
    matchingTranscriptView,
  );
  // Restored projections can carry a client-side history window. Lean omission
  // requires the backend view that goes with the token.
  const transcriptViewRestoredRef = useRef(matchingTranscriptView !== null);
  /** The rows on screen when the held view was applied; see `applyPushedTranscript`. */
  const messagesAtTranscriptRef = useRef<TMessage[] | undefined>(undefined);
  /**
   * The history epoch of the last transcript view this session installed,
   * including the one a previous mount installed.
   *
   * `lastTranscriptViewRef` is restored from the cached projection on remount
   * when a matching transcript body is present, so a remounted tab can apply
   * deltas instead of discarding them. The epoch is still cached separately
   * because a rotation must be compared against the messages the store is
   * holding, not only the view this mount has rebuilt.
   */
  const progressiveHistoryEpochRef = useRef<string | undefined>(
    matchingProgressiveCache?.transcriptHistoryEpoch,
  );
  /**
   * The store-side history eviction counter the progressive path has honoured.
   *
   * Kept separate from `historyEvictionRef`: that one is committed by sync
   * materialization, and one transport acknowledging an eviction must not
   * silence it for the other.
   */
  const progressiveHistoryEvictionRef = useRef(
    projectionStore.getState().historyEvictions.get(sessionKey) ?? 0,
  );
  /** Never seeded from the shared cache; see the remount reset below. */
  const progressiveStateTokenRef = useRef<string | undefined>(undefined);
  /**
   * The state view last applied whole, with its token: what a lean state
   * delta (network-bytes 2010) rebuilds from. Used only while its token is the
   * one a request sends, so a reset token or a remount leaves it unused.
   */
  const heldStateViewRef = useRef<{ token: string; value: NativeAgentSessionStateView } | null>(
    null,
  );
  const progressiveDiscoveryTokenRef = useRef(matchingProgressiveCache?.discoveryToken);
  const progressiveIdentityRef = useRef<NativeAgentViewIdentity | undefined>(
    matchingProgressiveCache?.identity,
  );
  const progressiveDiscoveryRef = useRef<NativeAgentDiscoveryView | undefined>(
    matchingProgressiveCache?.discovery,
  );
  const [discoverySchedule] = useState(() => new NativeDiscoveryReadSchedule());
  /** One discovery read in flight, and its section tokens (network-bytes 2011). */
  const [discoveryReads] = useState(
    () => new NativeDiscoveryReads(matchingProgressiveCache?.discoverySectionTokens),
  );
  const [discoveryFollowUpAt, setDiscoveryFollowUpAt] = useState<number | null>(null);
  const syncLiveProjectionRef = useRef<NativeAgentSessionProjection<TMessage> | null>(
    (sharedSyncCache?.liveProjection as NativeAgentSessionProjection<TMessage> | undefined) ?? null,
  );
  const historyEpochRef = useRef<string | undefined>(sharedSyncCache?.historyEpoch);
  const historyCursorRef = useRef<string | undefined>(sharedSyncCache?.historyCursor);
  /**
   * The newest server-reported boundary between retained history and the live
   * tail. Every recovery path — a rotated epoch, a store eviction, a collapse
   * back to the bounded live view — restarts paging from here, so it must
   * survive a page load that reports only its own older cursor.
   */
  const historyBoundaryCursorRef = useRef<string | undefined>(
    sharedSyncCache?.historyBoundaryCursor,
  );
  const historyCompleteRef = useRef(sharedSyncCache?.historyComplete ?? false);
  const historyPageStateRef = useRef(sharedSyncCache?.historyPageState);
  const historyUnpageableRef = useRef(sharedSyncCache?.historyUnpageable === true);
  /** Rows before the live tail may be out of date until a re-read settles. */
  const heldHistoryReconcileOwedRef = useRef(false);
  const heldHistoryReconcileRunRef = useRef<{ superseded: boolean } | null>(null);
  const heldHistoryReconcileStartedAtRef = useRef(0);
  const historyMessagesRef = useRef<TMessage[]>(
    (sharedSyncCache?.historyMessages as TMessage[] | undefined) ?? [],
  );
  /**
   * The store-side history eviction counter this hook has already honoured.
   *
   * The store can only evict its own copy of a retained page; the mounted hook
   * holds the same messages in `historyMessagesRef` and would write them
   * straight back on its next materialization. Observing the counter is what
   * makes a global eviction actually reclaim the bytes.
   */
  const historyEvictionRef = useRef(
    projectionStore.getState().historyEvictions.get(sessionKey) ?? 0,
  );
  /** The newest live-tail read; history pages never move it. */
  const refreshSequenceRef = useRef(0);
  /**
   * The newest history page request; an older one in flight is superseded.
   * Separate from `refreshSequenceRef`, so tail reads and pages never cancel
   * each other (`native-history-page-fence.ts`).
   */
  const historyPageSequenceRef = useRef(0);
  const projectionOperationEpochRef = useRef(0);
  const refreshesInFlightRef = useRef(0);
  /** Those of them whose session state has not been answered yet. */
  const stateReadsInFlightRef = useRef(0);
  /**
   * Ends the wait of each refresh still in flight. A newer refresh supersedes
   * them all: their answers are already fenced off by the sequence, so they
   * stop holding the background gate (and the read coordinator's round) the
   * moment the newer one starts, instead of whenever a stalled part answers.
   */
  const supersedeRefreshesRef = useRef(new Set<() => void>());
  const reconcileAfterInFlightRef = useRef(false);
  // A push frame whose read was deferred behind one in flight: the trailing
  // read it asked for is the one that discovers the change.
  const deferredPushAtRef = useRef<number | null>(null);
  /**
   * How many `connect()` calls are still establishing this tab's provider
   * session — that is, still inside `adopt`/`ensure`.
   *
   * A read taken inside that window is not authoritative. The backend resolves
   * a logical session key to a provider session, and until the adopt or ensure
   * that creates the mapping returns there is nothing to resolve, so the read
   * answers `null`. That is "not created yet", not "this session is gone", and
   * the two are indistinguishable at the call site. Spawning a fresh agent is
   * slow enough — seconds, for a cold ACP bridge — that ordinary background
   * refreshes land squarely in the middle of it, and one of them settling the
   * connection surface is what flashes Connection failed on a tab that goes on
   * to connect perfectly well.
   */
  const establishingSessionRef = useRef(0);
  /**
   * Whether the last `connect()` failed to establish a session and its error is
   * still the truest thing known about this tab.
   *
   * A failed adopt/ensure leaves no provider mapping behind, so every read that
   * follows resolves to `null` — and a read that installs `null` normally clears
   * `runtimeError`, because an authoritative "no session" is not an error state.
   * That combination replaces a message the user can act on ("provider session
   * was not found", an auth failure, a bridge that would not spawn) with the
   * generic connection-failed surface, within one poll interval. The flag keeps
   * the establishment error until a read actually finds a session or a fresh
   * connect supersedes it.
   */
  const establishmentFailureRef = useRef(false);
  /**
   * Which connection attempt owns the establishment state above. Disabling the
   * tab (a backend restart, an inactive tab) abandons the attempt in flight:
   * its later settlement neither releases the successor's hold nor overwrites
   * its state with a stale error.
   */
  const connectionGenerationRef = useRef(0);
  const backgroundRefreshEnabledRef = useRef(enabled && isActive);
  // Published at commit, before the effects that schedule background reads.
  useLayoutEffect(() => {
    backgroundRefreshEnabledRef.current = enabled && isActive;
  }, [enabled, isActive]);
  const changes = useRef<ReturnType<typeof updateCounter> | null>(null);
  useEffect(() => {
    if (!enabled || !isActive) return;
    const counter = updateCounter(scope.nodeId, environmentId, tabId);
    changes.current = counter;
    return () => {
      changes.current = null;
      counter.flush();
    };
  }, [scope, environmentId, tabId, enabled, isActive]);
  const refreshRef =
    useRef<
      (options?: {
        manual?: boolean;
        reconcileAfterInFlight?: boolean;
        discovery?: "push" | "backstop";
        pushReceivedAt?: number;
        round?: NativeSessionReadRound;
      }) => Promise<NativeAgentSessionProjection<TMessage> | null>
    >(null);
  /** Background-read invalidation, owned by the read coordinator below. */
  const coordinatedInvalidateRef = useRef<() => void>(() => {});
  const readBackoff = useRef<NativeReadBackoff | null>(null);
  useLayoutEffect(() => {
    if (!enabled || !isActive) return;
    const backoff = new NativeReadBackoff();
    readBackoff.current = backoff;
    return () => {
      backoff.reset();
      readBackoff.current = null;
    };
  }, [scope, environmentId, platform, sessionKey, enabled, isActive]);
  const pendingDispatchRef = useRef<{
    prompt: string;
    requestId: string;
  } | null>(null);
  const effectiveProjection = matchingSharedProjection ?? runtimeProjection;
  const clearTabInitialAgentOptions = usePaneLayoutStore(
    (state) => state.clearTabInitialAgentOptions,
  );
  const updateTabNativeSessionId = usePaneLayoutStore((state) => state.updateTabNativeSessionId);
  const acknowledgeInitialLaunchOptions = useCallback(() => {
    if (!initialLaunchOptionsPendingRef.current) return;
    initialLaunchOptionsPendingRef.current = false;
    clearTabInitialAgentOptions(tabId, environmentId);
  }, [clearTabInitialAgentOptions, environmentId, tabId]);

  const identity = useMemo(
    () => ({ environmentId, agent: platform, logicalSessionKey: sessionKey }),
    [environmentId, platform, sessionKey],
  );

  const beginProjectionMutation = useCallback(() => {
    projectionOperationEpochRef.current += 1;
    refreshSequenceRef.current += 1;
    progressiveStateTokenRef.current = undefined;
    // The token is dropped so the next read returns a full snapshot, but the
    // state already on screen stays authoritative until that snapshot lands.
    beginSessionStateRefresh();
    return projectionOperationEpochRef.current;
  }, [beginSessionStateRefresh]);

  const applyProjection = useCallback(
    (
      next: NativeAgentSessionProjection<TMessage> | null,
      syncCache?: NativeAgentSyncCacheEntry | null,
    ) => {
      if (!next) {
        projectionRef.current = null;
        setRuntimeProjection(null);
        projectionStore.getState().setProjection(sessionKey, null, null);
        return;
      }
      const current = projectionRef.current;
      if (current && current.generation === next.generation && next.revision < current.revision)
        return;
      next = withEffectiveLoadEarlier(next);
      projectionRef.current = next;
      const stopMarker = projectionStore.getState().turnStopMarkers.get(sessionKey);
      if (stopMarker && stopMarker.sessionId !== next.sessionId) {
        projectionStore.getState().clearTurnStopped(sessionKey);
      }
      setRuntimeProjection(next);
      projectionStore
        .getState()
        .setProjection(sessionKey, next as NativeAgentSessionProjection, syncCache);
      if (next.sessionId) {
        updateTabNativeSessionId(tabId, next.sessionId, environmentId);
      }
    },
    [environmentId, sessionKey, tabId, updateTabNativeSessionId, projectionStore],
  );

  /**
   * Room left for history this tab has not fetched yet.
   *
   * Used to size the page request itself, so the server trims rather than the
   * client: a page the client has to trim on arrival leaves its older half
   * behind a cursor only the server can mint.
   */
  const historyRequestBudget = useCallback((): { messages: number; bytes: number } => {
    const otherHistoryBytes = nativeAgentHistoryBytesExcept(sessionKey, scope);
    const byteCeiling = Math.min(
      CLIENT_HISTORY_MAX_BYTES,
      Math.max(0, nativeAgentHistoryBudgetBytes(scope) - otherHistoryBytes),
    );
    const liveMessages = syncLiveProjectionRef.current?.messages.length ?? 0;
    return {
      messages: Math.max(
        0,
        CLIENT_HISTORY_MAX_MESSAGES - liveMessages - historyMessagesRef.current.length,
      ),
      // Summed from cached per-message sizes; the retained pages were measured
      // when they arrived and are not serialized again here.
      bytes: Math.max(0, byteCeiling - retainedHistoryBytes(historyMessagesRef.current)),
    };
  }, [sessionKey, scope]);

  /**
   * Compute — but do not install — the merged transcript a history page (or a
   * held-history re-read) implies, from the retained rows it supplies.
   *
   * Every ref this reads is left untouched. A read that started before a
   * mutation has to be discarded whole, and a materializer that mutated state
   * on the way to producing its answer would already have clobbered the newer
   * authoritative projection by the time the caller's fence noticed. The
   * caller commits the plan only once it has confirmed the read is still the
   * newest one for this identity.
   */
  const planSyncMaterialization = useCallback(
    (params: {
      live: NativeAgentSessionProjection<TMessage>;
      token?: string;
      historyEpoch?: string;
      /** Server-reported completeness of the backend's own history. */
      historyComplete: boolean;
      /** The retained rows and the cursor behind them, replacing the current refs. */
      retained: {
        messages: TMessage[];
        cursor?: string;
        complete: boolean;
        pageState?: NativeAgentRetainedPageState;
      };
    }): SyncMaterializationPlan<TMessage> => {
      const { live, token, historyEpoch, historyComplete } = params;
      // The live tail's last reported boundary: every recovery path below
      // falls back to it.
      const boundaryCursor = historyBoundaryCursorRef.current;
      const store = projectionStore.getState();
      const evictionGeneration = store.historyEvictions.get(sessionKey) ?? 0;
      const previousLive = syncLiveProjectionRef.current;
      const historyEpochChanged = historyEpochRef.current !== historyEpoch;
      const messageId = (message: TMessage): unknown => (message as { id?: unknown })?.id;

      let retainedMessages = [...params.retained.messages];
      const retainedCursor = params.retained.cursor;
      // Within an epoch, completeness follows the rows we actually retained.
      // An epoch replacement uses the authoritative snapshot's own answer.
      let retainedComplete = !historyEpochChanged ? params.retained.complete : historyComplete;
      let pageState = historyEpochChanged ? undefined : params.retained.pageState;

      const liveIds = new Set(
        live.messages
          .map((message) => messageId(message))
          .filter((id): id is string => typeof id === "string"),
      );
      retainedMessages = retainedMessages.filter(
        (message) => !liveIds.has(messageId(message) as string),
      );

      const headMerge = preferCompleteLiveHead(
        projectionRef.current?.messages ?? previousLive?.messages,
        live.messages,
        live.messageWindow?.omittedParts,
      );
      const displayLive = headMerge.messages;

      const otherHistoryBytes = nativeAgentHistoryBytesExcept(sessionKey, scope);
      const historyTotalMaxBytes = nativeAgentHistoryBudgetBytes(scope);
      let historyBytes = retainedHistoryBytes(retainedMessages);
      let settledCursor = retainedCursor;
      if (
        retainedMessages.length + displayLive.length > CLIENT_HISTORY_MAX_MESSAGES ||
        historyBytes > CLIENT_HISTORY_MAX_BYTES ||
        historyBytes + otherHistoryBytes > historyTotalMaxBytes
      ) {
        // Eviction is an explicit collapse back to the bounded live view. The
        // server-supplied first cursor lets the same history be fetched again.
        retainedMessages = [];
        historyBytes = 0;
        settledCursor = boundaryCursor;
        retainedComplete = false;
        pageState = undefined;
      }
      pageState = retainedPageState(pageState, retainedMessages);

      const seen = new Set<string>();
      const messages = [...retainedMessages, ...displayLive].filter((message) => {
        const id = messageId(message);
        if (typeof id !== "string" || seen.has(id)) return false;
        seen.add(id);
        return true;
      });
      const messageWindow = historyMessageWindow({
        messageCount: messages.length,
        ...(settledCursor ? { cursor: settledCursor } : {}),
        complete: retainedComplete,
        ...(historyUnpageableRef.current ? { unpageable: true } : {}),
        retainedCount: retainedMessages.length,
        pageState,
        budgetAvailable:
          messages.length < CLIENT_HISTORY_MAX_MESSAGES &&
          Math.min(CLIENT_HISTORY_MAX_BYTES, historyTotalMaxBytes - otherHistoryBytes) -
            historyBytes >=
            (pageState?.minimumBytes ?? 1),
        ...(live.messageWindow ? { serverWindow: live.messageWindow } : {}),
      });
      return {
        materialized: {
          ...live,
          messages,
          ...(messageWindow ? { messageWindow } : { messageWindow: undefined }),
        },
        live,
        ...(token ? { token } : {}),
        ...(historyEpoch ? { historyEpoch } : {}),
        ...(settledCursor ? { historyCursor: settledCursor } : {}),
        ...(boundaryCursor ? { boundaryCursor } : {}),
        historyComplete: retainedComplete,
        historyPageState: pageState,
        historyMessages: retainedMessages,
        historyBytes,
        evictionGeneration,
      };
    },
    [sessionKey, scope, projectionStore],
  );

  /** Installs a plan. Callers must have fenced the read that produced it. */
  const commitSyncMaterialization = useCallback(
    (plan: SyncMaterializationPlan<TMessage>) => {
      const materialized: NativeAgentSessionProjection<TMessage> = {
        ...plan.materialized,
        revision: orderedRevision(projectionRef.current, plan.materialized),
      };
      historyEpochRef.current = plan.historyEpoch;
      historyCursorRef.current = plan.historyCursor;
      historyBoundaryCursorRef.current = plan.boundaryCursor;
      historyCompleteRef.current = plan.historyComplete;
      historyPageStateRef.current = plan.historyPageState;
      historyMessagesRef.current = plan.historyMessages;
      historyEvictionRef.current = plan.evictionGeneration;
      syncTokenRef.current = plan.token;
      syncLiveProjectionRef.current = plan.live;
      applyProjection(materialized, {
        ...(plan.token ? { token: plan.token } : {}),
        liveProjection: plan.live as NativeAgentSessionProjection,
        ...(plan.historyEpoch ? { historyEpoch: plan.historyEpoch } : {}),
        ...(plan.historyCursor ? { historyCursor: plan.historyCursor } : {}),
        ...(plan.boundaryCursor ? { historyBoundaryCursor: plan.boundaryCursor } : {}),
        ...(historyUnpageableRef.current ? { historyUnpageable: true } : {}),
        historyComplete: plan.historyComplete,
        historyPageState: plan.historyPageState,
        historyMessages: plan.historyMessages,
        historyBytes: plan.historyBytes,
      });
      return materialized;
    },
    [applyProjection],
  );

  /** The sync cache for a projection whose paging state did not move. */
  const heldHistorySyncCache = useCallback(
    (next: NativeAgentSessionProjection<TMessage>): NativeAgentSyncCacheEntry => ({
      ...(syncTokenRef.current ? { token: syncTokenRef.current } : {}),
      liveProjection: (syncLiveProjectionRef.current ?? next) as NativeAgentSessionProjection,
      ...(historyEpochRef.current ? { historyEpoch: historyEpochRef.current } : {}),
      ...(historyCursorRef.current ? { historyCursor: historyCursorRef.current } : {}),
      ...(historyBoundaryCursorRef.current
        ? { historyBoundaryCursor: historyBoundaryCursorRef.current }
        : {}),
      ...(historyUnpageableRef.current ? { historyUnpageable: true } : {}),
      historyComplete: historyCompleteRef.current,
      historyPageState: historyPageStateRef.current,
      historyMessages: historyMessagesRef.current,
      historyBytes: retainedHistoryBytes(historyMessagesRef.current),
    }),
    [],
  );

  /**
   * Stop offering Load earlier after a click that cannot fetch.
   *
   * `sticky` is for a click that already proved nothing more is recoverable
   * (no cursor to page from): later polls must not put the control back.
   * Budget and ceiling exhaustion are not sticky — another session's eviction
   * can free room, and the next materialization re-derives the flag.
   */
  const retireLoadEarlierControl = useCallback(
    (options?: { sticky?: boolean }) => {
      if (options?.sticky === true) {
        historyUnpageableRef.current = true;
        historyCompleteRef.current = true;
      }
      const current = projectionRef.current;
      if (current?.messageWindow?.canLoadEarlier !== true) return current;
      const next = {
        ...current,
        messageWindow: { ...current.messageWindow, canLoadEarlier: false },
        revision: current.revision + 1,
      };
      applyProjection(next, heldHistorySyncCache(next));
      return next;
    },
    [applyProjection, heldHistorySyncCache],
  );

  /** Forgets every paging assumption, so the next read starts from a snapshot. */
  const resetSyncState = useCallback(() => {
    syncTokenRef.current = undefined;
    syncLiveProjectionRef.current = null;
    historyMessagesRef.current = [];
    historyCursorRef.current = undefined;
    historyBoundaryCursorRef.current = undefined;
    historyEpochRef.current = undefined;
    historyCompleteRef.current = false;
    historyPageStateRef.current = undefined;
    historyUnpageableRef.current = false;
  }, []);

  const updateProgressiveCache = useCallback(
    (patch: Partial<NativeAgentProgressiveCacheEntry>) => {
      const store = projectionStore.getState();
      const previous = store.progressiveCaches.get(sessionKey);
      store.setProgressiveCache(sessionKey, {
        transcriptAvailability: previous?.transcriptAvailability ?? "unavailable",
        transcriptRefreshing: previous?.transcriptRefreshing ?? false,
        stateAvailability: previous?.stateAvailability ?? "unavailable",
        ...previous,
        ...patch,
        // Every response parses a fresh identity. Keep the object an equal one
        // already holds so an unchanged poll does not look like a change.
        ...(patch.identity && sameProgressiveIdentity(previous?.identity, patch.identity)
          ? { identity: previous?.identity }
          : {}),
      });
    },
    [sessionKey, projectionStore],
  );

  /**
   * The provider session `connect` found or created after a collision or
   * missing conversation. Its views belong to this tab although the
   * tab still names the old session. Installing the first one moves the
   * tab onto it (`applyProjection`), after which the tab names it itself.
   */
  const replacedProviderSessionRef = useRef<{ requested: string; replacement: string } | null>(
    null,
  );
  const identityBelongsToView = useCallback(
    (candidate: NativeAgentViewIdentity): boolean => {
      const replaced = replacedProviderSessionRef.current;
      const expected =
        replaced && replaced.requested === initialProviderSessionId
          ? replaced.replacement
          : initialProviderSessionId;
      return (
        candidate.environmentId === environmentId &&
        candidate.platform === platform &&
        candidate.logicalSessionKey === sessionKey &&
        (!expected || candidate.providerSessionId === expected)
      );
    },
    [environmentId, initialProviderSessionId, platform, sessionKey],
  );

  /** Install transcript content without inventing action authority. */
  const applyProgressiveTranscript = useCallback(
    (
      incoming: NativeAgentTranscriptView<TMessage>,
      token: string | undefined,
      messagesAtRequest: TMessage[] | undefined,
      delta?: {
        deletedMessageIds: readonly string[];
        /** Rows the delta upserted or patched; the rest of the view is held. */
        deliveredIds: ReadonlySet<string>;
      },
    ) => {
      if (!identityBelongsToView(incoming.identity)) return null;
      const deletedMessageIds = delta?.deletedMessageIds;
      const revised = revisedMessagesById(incoming.revisedMessages);
      /*
       * A snapshot's rows are all the server's tail. A delta's are only where
       * it upserted or patched: the rest is the view this tab held, which a
       * remount rebuilds from everything on screen, so it can still carry an
       * aged-out row the server has since revised.
       */
      const value =
        delta && revised
          ? {
              ...incoming,
              messages: withRevisedMessages(incoming.messages, revised, delta.deliveredIds),
            }
          : incoming;
      const identityChanged =
        progressiveIdentityRef.current !== undefined &&
        !sameProgressiveIdentity(progressiveIdentityRef.current, value.identity);
      const providerChanged =
        progressiveIdentityRef.current !== undefined &&
        progressiveIdentityRef.current.providerSessionId !== value.identity.providerSessionId;
      if (identityChanged) {
        // This snapshot retires the old generation's state and errors. Keep
        // the connection pending until the paired read settles.
        setIsRefreshing(true);
        progressiveStateTokenRef.current = undefined;
        progressiveDiscoveryTokenRef.current = undefined;
        progressiveDiscoveryRef.current = undefined;
        discoverySchedule.markDue();
        updateProgressiveCache({ discoveryToken: undefined, discovery: undefined });
        markSessionStateAvailability("unavailable");
        setSessionStateError(null);
      }
      const heldProjection = providerChanged ? null : projectionRef.current;
      const current =
        identityChanged && heldProjection
          ? {
              ...heldProjection,
              slashCommands: undefined,
              slashCommandCatalogue: undefined,
              runtime: undefined,
            }
          : heldProjection;
      const hasAuthoritativeState =
        !identityChanged && sessionStateAvailabilityRef.current === "current" && current !== null;
      // A remount after the progressive cache was trimmed has no identity
      // ref, so `identityChanged` stays false; compare generations so a
      // retained projection cannot donate the previous runtime's cards.
      const sameRuntime =
        !identityChanged &&
        (progressiveIdentityRef.current !== undefined ||
          current?.generation === value.identity.sourceGeneration);
      /*
       * Progressive snapshots are the live tail (100 messages / 512 KiB), not
       * the whole conversation. Replacing the rendered list with that tail on
       * every poll — including the refresh that runs when a hidden tab becomes
       * active again — dropped every message that had aged out. Keep them unless
       * the session identity or history epoch actually rotated.
       *
       * An unknown previous epoch counts as a rotation. A mount that holds a
       * cached projection it cannot date has no way to tell aged-out messages
       * from a history the provider rewrote while nothing was watching, and
       * showing deleted messages is the worse of the two failures.
       */
      const previousEpoch =
        lastTranscriptViewRef.current?.historyEpoch ?? progressiveHistoryEpochRef.current;
      /*
       * A moved reconciliation token says a row before the tail changed and was
       * too large to travel with this view. The history itself still stands, so
       * with a direct cursor to re-read it from, the rows stay on screen until
       * the fresh copies replace them (`reconcileHeldHistory`). Dropping them
       * here instead collapsed the transcript on every change to such a row,
       * and a row holding running subagents changes with each tool they call.
       */
      const heldHistoryStale =
        heldHistoryReconcileOwedRef.current ||
        lastTranscriptViewRef.current?.historyReconciliationToken !==
          value.historyReconciliationToken;
      const historyEpochChanged =
        previousEpoch !== value.historyEpoch || (heldHistoryStale && !value.historyCursor);
      // State can already have installed this generation while the cursor
      // and retained rows still belong to the previous transcript.
      const pagingSessionChanged =
        syncLiveProjectionRef.current !== null &&
        !sameHistoryPageSession(syncLiveProjectionRef.current, {
          platform,
          environmentId,
          sessionId: value.identity.providerSessionId || undefined,
          generation: value.identity.sourceGeneration,
        });
      const evictionGeneration = projectionStore.getState().historyEvictions.get(sessionKey) ?? 0;
      const evicted = evictionGeneration !== progressiveHistoryEvictionRef.current;
      const deleted = deletedMessageIds?.length ? new Set(deletedMessageIds) : undefined;
      const liveIds = new Set(
        value.messages
          .map((message) => (message as { id?: unknown })?.id)
          .filter((id): id is string => typeof id === "string"),
      );
      const firstLiveId = value.messages.find(
        (message) => typeof (message as { id?: unknown })?.id === "string",
      ) as { id?: unknown } | undefined;
      const firstLiveIndex =
        current && typeof firstLiveId?.id === "string"
          ? current.messages.findIndex(
              (message) => (message as { id?: unknown })?.id === firstLiveId.id,
            )
          : -1;
      const headMerge = preferCompleteLiveHead(
        current?.messages,
        value.messages,
        value.messageWindow?.omittedParts,
      );
      const displayLive = headMerge.messages;
      const omittedParts = value.messageWindow?.omittedParts ?? 0;
      const partTruncatedHead =
        omittedParts > 0 ||
        headMerge.restoredPrefix ||
        (firstLiveIndex >= 0 &&
          current !== null &&
          messagePartCount(current.messages[firstLiveIndex]) > messagePartCount(value.messages[0]));
      /*
       * Ageing out is a suffix window: keep the prefix before the live tail.
       * A rewind or other prefix window starts at an earlier message we already
       * hold, so that prefix is empty and the omitted suffix must drop.
       *
       * A part-trimmed live head is different. The omitted content sits at the
       * start of the overlapping row, which becomes the middle of the stitched
       * timeline if we keep the prefix. Keep the prefix only when this client
       * already holds the fuller row; otherwise collapse to the contiguous tail.
       */
      const collapsedForPartTruncation =
        partTruncatedHead && !headMerge.restoredPrefix && firstLiveIndex > 0;
      let retained =
        current &&
        !identityChanged &&
        !pagingSessionChanged &&
        !historyEpochChanged &&
        !evicted &&
        firstLiveIndex > 0 &&
        !collapsedForPartTruncation
          ? current.messages.slice(0, firstLiveIndex).filter((message) => {
              const id = (message as { id?: unknown })?.id;
              if (typeof id !== "string") return true;
              // A delta deletes from the live tail it was diffed against, so an
              // id it removes never appears in `liveIds`. Without this the
              // retained prefix would reinstate exactly the messages the
              // provider just deleted.
              if (deleted?.has(id)) return false;
              return !liveIds.has(id);
            })
          : [];
      let needsHistoryReconcile = false;
      if (revised && retained.length > 0 && messagesAtRequest !== current?.messages) {
        const heldAtRequest = new Set(messagesAtRequest);
        for (const message of retained) {
          const id = (message as { id?: unknown })?.id;
          if (typeof id !== "string" || heldAtRequest.has(message)) continue;
          const replacement = revised.get(id);
          if (
            replacement === undefined ||
            JSON.stringify(replacement) === JSON.stringify(message)
          ) {
            continue;
          }
          // A page or history walk installed this copy during the tail read.
          // The responses have no comparable row versions. Preserve the copy
          // on screen and resolve the conflict with a fresh history walk.
          revised.delete(id);
          needsHistoryReconcile = true;
        }
      }
      // Before the byte accounting below, so it measures the copies kept.
      retained = withRevisedMessages(retained, revised, liveIds);
      if (needsHistoryReconcile && heldHistoryReconcileRunRef.current) {
        heldHistoryReconcileRunRef.current.superseded = true;
      }
      /*
       * Retention is a client-side buffer and gets the same explicit ceiling
       * sync materialization applies to its retained pages. Exceeding it
       * collapses back to the bounded live tail rather than growing an array
       * the shared store cannot evict — its trim loop refuses to drop the
       * session it is currently writing, so nothing else would reclaim this.
       */
      // The prefix is made of objects this renderer already holds, so their
      // sizes are cached; only the arriving live tail is ever serialized.
      let retainedBytes = retainedHistoryBytes(retained);
      const retentionCollapsed =
        retained.length > 0 &&
        (retained.length + displayLive.length > CLIENT_HISTORY_MAX_MESSAGES ||
          retainedBytes > CLIENT_HISTORY_MAX_BYTES);
      if (retentionCollapsed) {
        retained = [];
        retainedBytes = 0;
      }
      const heldHistoryReconcileOwed =
        (heldHistoryStale || needsHistoryReconcile) && retained.length > 0;
      /*
       * The live tail no longer starts at any row this tab holds, so nothing
       * on screen can be stitched to it. A single oversized newest row does
       * this: while it streams it is the whole tail, and the next prompt
       * pushes it out of the byte window entirely. The rows on screen drop
       * with it, exactly as in the collapses above.
       */
      const tailJumpedPastHeld =
        current !== null &&
        current.messages.length > 0 &&
        typeof firstLiveId?.id === "string" &&
        firstLiveIndex < 0;
      const messages = [...retained, ...displayLive];
      /*
       * Whether the paging state this hook holds still describes this
       * transcript: its cursors, its epoch and its retained pages, which the
       * view's direct cursor and the message-page endpoint produced.
       *
       * In particular `value.historyEpoch` is the bridge's content epoch and
       * `historyEpochRef` is the backend's paging epoch. They are different
       * identifiers for different things and never compare equal, so comparing
       * them here would discard the cursor on every poll. The transcript's own
       * rotation is already covered by `historyEpochChanged`.
       */
      const pagingCarriesOver =
        !identityChanged &&
        !pagingSessionChanged &&
        !historyEpochChanged &&
        !evicted &&
        syncLiveProjectionRef.current !== null;
      /*
       * Rows this tab had on screen just dropped without the paging state
       * moving with them. Every cursor held from before was minted behind a
       * row that is now gone from the screen — the tail head it was issued
       * for, or the first page a walk already completed — so a click would
       * page past exactly the rows that dropped, and a walk that reached the
       * start would hide the control altogether. Neither describes what is
       * on screen now.
       */
      const prefixDropped = collapsedForPartTruncation || tailJumpedPastHeld;
      if (!pagingCarriesOver || prefixDropped) historyUnpageableRef.current = false;
      /*
       * A direct cursor pages this view's own epoch straight from the
       * provider, and is the only way paging starts. Adopt it whenever this
       * hook holds no cursor of its own for the epoch, or retention just
       * collapsed to the live tail (an older cursor would skip the rows the
       * collapse dropped). Existing paging state otherwise wins: it already
       * points further back.
       */
      const directHistoryCursor = value.historyCursor;
      const adoptDirectCursor =
        directHistoryCursor !== undefined &&
        (!pagingCarriesOver ||
          retentionCollapsed ||
          prefixDropped ||
          (!historyCursorRef.current && !historyBoundaryCursorRef.current));
      // Without a direct cursor the held ones are still stale: forget them, so
      // the control waits for a view that names the tail actually on screen.
      const discardHeldCursors = prefixDropped && !adoptDirectCursor;
      const historyBoundaryCursor = adoptDirectCursor
        ? directHistoryCursor
        : pagingCarriesOver && !discardHeldCursors
          ? historyBoundaryCursorRef.current
          : undefined;
      /*
       * A collapse discards retained pages, so the range they covered has to
       * become fetchable again. The boundary is the only cursor that still
       * describes it; the page cursor pointed further back than anything now
       * on screen.
       */
      const settledHistoryCursor = adoptDirectCursor
        ? directHistoryCursor
        : !pagingCarriesOver || discardHeldCursors
          ? undefined
          : retentionCollapsed
            ? historyBoundaryCursorRef.current
            : historyCursorRef.current;
      // A direct page answers with the view's own epoch, which is therefore
      // the paging epoch the page is checked against.
      const historyPagingEpoch = adoptDirectCursor
        ? value.historyEpoch
        : pagingCarriesOver
          ? historyEpochRef.current
          : undefined;
      /*
       * Completeness is about what this client can show, not about the window
       * the transcript happened to carry. A live tail reports itself truncated
       * for as long as messages have aged out of it, but a client that has
       * already paged those messages back in is showing the whole conversation
       * and must not keep a "not shown" banner on screen for it.
       *
       * Paging having reached the start is exactly "a boundary was resolved and
       * no cursor survived it", and only then does its completeness win.
       */
      const historyComplete = historyUnpageableRef.current
        ? true
        : pagingCarriesOver && historyBoundaryCursor && !settledHistoryCursor
          ? historyCompleteRef.current
          : value.historyComplete;
      const pageState =
        pagingCarriesOver && !prefixDropped && !retentionCollapsed
          ? retainedPageState(historyPageStateRef.current, retained)
          : undefined;
      const remainingBytes =
        Math.min(
          CLIENT_HISTORY_MAX_BYTES,
          nativeAgentHistoryBudgetBytes(scope) - nativeAgentHistoryBytesExcept(sessionKey, scope),
        ) - retainedBytes;
      const messageWindow = historyMessageWindow({
        messageCount: messages.length,
        retainedCount: retained.length,
        pageState,
        ...(settledHistoryCursor ? { cursor: settledHistoryCursor } : {}),
        complete: historyComplete,
        ...(historyUnpageableRef.current ? { unpageable: true } : {}),
        budgetAvailable:
          messages.length < CLIENT_HISTORY_MAX_MESSAGES &&
          remainingBytes >= (pageState?.minimumBytes ?? 1),
        ...(value.messageWindow ? { serverWindow: value.messageWindow } : {}),
      });
      const live: NativeAgentSessionProjection<TMessage> = {
        platform,
        environmentId,
        // An empty provider id is a session the first prompt has not created yet.
        ...(value.identity.providerSessionId
          ? { sessionId: value.identity.providerSessionId }
          : {}),
        ...(value.title || current?.title ? { title: value.title ?? current?.title } : {}),
        connection: hasAuthoritativeState ? current.connection : "connecting",
        turn: hasAuthoritativeState ? current.turn : { phase: "recovering" },
        messages: value.messages,
        ...(value.messageWindow ? { messageWindow: value.messageWindow } : {}),
        interactions: hasAuthoritativeState ? current.interactions : [],
        composerControls: hasAuthoritativeState ? current.composerControls : [],
        ...(hasAuthoritativeState && current.composer ? { composer: current.composer } : {}),
        ...(hasAuthoritativeState && current.readiness ? { readiness: current.readiness } : {}),
        capabilities: hasAuthoritativeState
          ? current.capabilities
          : nativeAgentCapabilities(platform),
        ...(hasAuthoritativeState && current.queue ? { queue: current.queue } : {}),
        ...(hasAuthoritativeState && current.asyncQuestionResponses
          ? { asyncQuestionResponses: current.asyncQuestionResponses }
          : {}),
        ...(hasAuthoritativeState && current.contextUsage
          ? { contextUsage: current.contextUsage }
          : {}),
        ...(hasAuthoritativeState && current.goal ? { goal: current.goal } : {}),
        ...(hasAuthoritativeState && current.planDecisions
          ? { planDecisions: current.planDecisions }
          : {}),
        ...(hasAuthoritativeState && current.policy ? { policy: current.policy } : {}),
        ...(hasAuthoritativeState && current.rateLimits ? { rateLimits: current.rateLimits } : {}),
        ...(current?.runtime ? { runtime: current.runtime } : {}),
        ...(current?.runtimeHealthAuthoritative === undefined
          ? {}
          : { runtimeHealthAuthoritative: current.runtimeHealthAuthoritative }),
        ...(current?.notices ? { notices: current.notices } : {}),
        ...(hasAuthoritativeState && current.recoverableDispatch
          ? { recoverableDispatch: current.recoverableDispatch }
          : {}),
        ...(hasAuthoritativeState && current.waitingSteers
          ? { waitingSteers: current.waitingSteers }
          : {}),
        ...(hasAuthoritativeState && current.retiredDispatch
          ? { retiredDispatch: current.retiredDispatch }
          : {}),
        ...(hasAuthoritativeState && current.usageLimitStop
          ? { usageLimitStop: current.usageLimitStop }
          : {}),
        // Task cards and subork groups are cached presentation, like the
        // transcript itself. A failed state read or remount revokes action
        // authority, not knowledge of the children: removing these makes
        // pinned agents disappear (or fall back to their launch rows), and
        // closes an open subork transcript, until the state read catches up.
        // Only fresh state or a different runtime identity can replace them.
        ...(sameRuntime && current?.backgroundTasks
          ? { backgroundTasks: current.backgroundTasks }
          : {}),
        ...(sameRuntime && current?.suborks ? { suborks: current.suborks } : {}),
        ...(hasAuthoritativeState && current.suggestedPrompt
          ? { suggestedPrompt: current.suggestedPrompt }
          : {}),
        ...(hasAuthoritativeState && current.completionBlockedByBackgroundTasks !== undefined
          ? { completionBlockedByBackgroundTasks: current.completionBlockedByBackgroundTasks }
          : {}),
        // How the last turn ended belongs to session state, like the turn.
        ...(hasAuthoritativeState && current.terminalMessages
          ? { terminalMessages: current.terminalMessages }
          : {}),
        ...(current?.turnBoundaries ? { turnBoundaries: current.turnBoundaries } : {}),
        ...retainedCommandFields(current, progressiveDiscoveryRef.current, value.identity),
        // Ordered after whatever is on screen, not after `current`: a new
        // provider session under the same source generation starts `current`
        // over, and a revision reset to 1 would make `applyProjection` drop
        // the new session's transcript as older than the one it replaces.
        revision: (projectionRef.current?.revision ?? 0) + 1,
        generation: value.identity.sourceGeneration,
      };
      const next: NativeAgentSessionProjection<TMessage> = {
        ...live,
        messages,
        ...(messageWindow ? { messageWindow } : { messageWindow: undefined }),
      };
      historyEpochRef.current = historyPagingEpoch;
      historyCursorRef.current = settledHistoryCursor;
      historyBoundaryCursorRef.current = historyBoundaryCursor;
      historyCompleteRef.current = historyComplete;
      historyPageStateRef.current = pageState;
      historyMessagesRef.current = retained;
      historyEvictionRef.current = evictionGeneration;
      heldHistoryReconcileOwedRef.current = heldHistoryReconcileOwed;
      if (!pagingCarriesOver) syncTokenRef.current = undefined;
      syncLiveProjectionRef.current = live;
      progressiveTranscriptTokenRef.current = token;
      lastTranscriptViewRef.current = value;
      transcriptViewRestoredRef.current = false;
      messagesAtTranscriptRef.current = messages;
      // The provider's transcript replaces any saved preview still held.
      cancelPreview.current?.();
      progressiveHistoryEpochRef.current = value.historyEpoch;
      progressiveHistoryEvictionRef.current = evictionGeneration;
      progressiveIdentityRef.current = value.identity;
      // A held session can only show saved history. No live read will follow it.
      const pendingPreview = holdPendingPreview(sendingHeld ? null : value, token);
      const availability = pendingPreview
        ? "cached"
        : value.freshness === "empty"
          ? "empty"
          : "current";
      markTranscriptAvailability(availability);
      setTranscriptRefreshing(pendingPreview);
      setTranscriptError(null);
      applyProjection(next, {
        ...(syncTokenRef.current ? { token: syncTokenRef.current } : {}),
        liveProjection: live as NativeAgentSessionProjection,
        ...(historyPagingEpoch ? { historyEpoch: historyPagingEpoch } : {}),
        ...(settledHistoryCursor ? { historyCursor: settledHistoryCursor } : {}),
        ...(historyBoundaryCursor ? { historyBoundaryCursor } : {}),
        ...(historyUnpageableRef.current ? { historyUnpageable: true } : {}),
        historyComplete,
        historyPageState: pageState,
        historyMessages: retained,
        historyBytes: retainedBytes,
      });
      updateProgressiveCache({
        identity: value.identity,
        transcriptToken: token,
        transcriptHistoryEpoch: value.historyEpoch,
        transcriptHistoryMetadata: {
          historyCursor: value.historyCursor,
          historyComplete: value.historyComplete,
          historyReconciliationToken: value.historyReconciliationToken,
        },
        heldHistoryReconcileOwed,
        transcriptAvailability: availability,
        transcriptRefreshing: pendingPreview,
        transcriptError: undefined,
        ...(identityChanged
          ? {
              stateToken: undefined,
              discoveryToken: undefined,
              stateAvailability: "unavailable",
              stateError: undefined,
              discovery: undefined,
            }
          : {}),
      });
      if (heldHistoryReconcileOwed) setHeldHistoryReconcileSignal((signal) => signal + 1);
      return next;
    },
    [
      projectionStore,
      applyProjection,
      discoverySchedule,
      environmentId,
      scope,
      holdPendingPreview,
      identityBelongsToView,
      platform,
      markSessionStateAvailability,
      markTranscriptAvailability,
      sendingHeld,
      sessionKey,
      setIsRefreshing,
      setSessionStateError,
      setTranscriptError,
      updateProgressiveCache,
    ],
  );

  /** Applies a delta to the held view, or answers `false` when it is not the delta's base. */
  const applyHeldTranscriptDelta = useCallback(
    (
      update: Extract<NativeAgentTranscriptUpdate<TMessage>, { status: "delta" }>,
      messagesAtRequest: TMessage[] | undefined,
    ): boolean => {
      const current = lastTranscriptViewRef.current;
      if (
        !current ||
        progressiveTranscriptTokenRef.current !== update.baseToken ||
        !sameProgressiveIdentity(current.identity, update.identity)
      ) {
        return false;
      }
      const merged = applyNativeAgentTranscriptDelta(current, update.delta);
      if (!merged) return false;
      applyProgressiveTranscript(merged, update.token, messagesAtRequest, {
        deletedMessageIds: update.delta.deletedMessageIds,
        deliveredIds: new Set(
          [
            ...update.delta.messageUpserts.map((message) => (message as { id?: unknown })?.id),
            ...(update.delta.messagePatches ?? []).map((patch) => patch.id),
          ].filter((id): id is string => typeof id === "string"),
        ),
      });
      return true;
    },
    [applyProgressiveTranscript],
  );

  /**
   * One transcript delta from a push frame (push-events.md, design D4). Its
   * base is the held view, so rows that joined the screen after that view was
   * applied (a history page) count as newer than any copy the delta revises.
   */
  const applyPushedTranscript = useCallback(
    (baseToken: string, link: PushInlineLink): boolean => {
      const view = lastTranscriptViewRef.current;
      const update = view && expandPushedTranscriptDelta(view, baseToken, link);
      return (
        !!update &&
        applyHeldTranscriptDelta(update, messagesAtTranscriptRef.current) &&
        progressiveTranscriptTokenRef.current === link.token
      );
    },
    [applyHeldTranscriptDelta],
  );
  const [inlineTranscript] = useState(() => new NativeInlineTranscript());

  /** Install action-critical state while preserving the transcript array. */
  const applyProgressiveState = useCallback(
    (value: NativeAgentSessionStateView, token: string) => {
      if (!identityBelongsToView(value.identity)) return null;
      const knownIdentity = progressiveIdentityRef.current;
      const identityChanged =
        knownIdentity !== undefined && !sameProgressiveIdentity(knownIdentity, value.identity);
      if (identityChanged) {
        progressiveDiscoveryTokenRef.current = undefined;
        progressiveDiscoveryRef.current = undefined;
        discoverySchedule.markDue();
        updateProgressiveCache({ discoveryToken: undefined, discovery: undefined });
      }
      if (knownIdentity && knownIdentity.providerSessionId !== value.identity.providerSessionId) {
        applyProjection(null);
        markTranscriptAvailability("unavailable");
        progressiveTranscriptTokenRef.current = undefined;
        lastTranscriptViewRef.current = null;
        progressiveHistoryEpochRef.current = undefined;
      }
      const heldProjection = projectionRef.current;
      const current =
        identityChanged && heldProjection
          ? {
              ...heldProjection,
              slashCommands: undefined,
              slashCommandCatalogue: undefined,
              runtime: undefined,
            }
          : heldProjection;
      const next: NativeAgentSessionProjection<TMessage> = {
        platform,
        environmentId,
        // An empty provider id is a session the first prompt has not created yet.
        ...(value.identity.providerSessionId
          ? { sessionId: value.identity.providerSessionId }
          : {}),
        ...(value.title || current?.title ? { title: value.title ?? current?.title } : {}),
        ...(value.shareUrl === undefined ? {} : { shareUrl: value.shareUrl }),
        connection: value.connection,
        turn: value.turn,
        // Messages belong to the provider session they were read from. State
        // for a replacement session must not relabel the old transcript as
        // its own while the new transcript is still on its way.
        ...(current && current.sessionId && current.sessionId !== value.identity.providerSessionId
          ? { messages: [] }
          : {
              messages: current?.messages ?? [],
              ...(current?.messageWindow ? { messageWindow: current.messageWindow } : {}),
            }),
        interactions: value.interactions,
        composerControls: value.composerControls,
        ...(value.composer ? { composer: value.composer } : {}),
        ...(value.readiness ? { readiness: value.readiness } : {}),
        capabilities: value.capabilities,
        ...(value.queue ? { queue: value.queue } : {}),
        ...(value.asyncQuestionResponses
          ? { asyncQuestionResponses: value.asyncQuestionResponses }
          : {}),
        ...(value.contextUsage ? { contextUsage: value.contextUsage } : {}),
        ...(value.goal ? { goal: value.goal } : {}),
        ...(value.planDecisions ? { planDecisions: value.planDecisions } : {}),
        ...(value.suborks ? { suborks: value.suborks } : {}),
        ...(value.policy ? { policy: value.policy } : {}),
        ...(value.rateLimits ? { rateLimits: value.rateLimits } : {}),
        ...(current?.runtime ? { runtime: current.runtime } : {}),
        ...(value.runtimeHealthAuthoritative === undefined
          ? current?.runtimeHealthAuthoritative === undefined
            ? {}
            : { runtimeHealthAuthoritative: current.runtimeHealthAuthoritative }
          : { runtimeHealthAuthoritative: value.runtimeHealthAuthoritative }),
        notices: value.notices,
        ...(value.recoverableDispatch ? { recoverableDispatch: value.recoverableDispatch } : {}),
        ...(value.waitingSteers ? { waitingSteers: value.waitingSteers } : {}),
        ...(value.retiredDispatch ? { retiredDispatch: value.retiredDispatch } : {}),
        ...(value.usageLimitStop ? { usageLimitStop: value.usageLimitStop } : {}),
        ...(value.backgroundTasks ? { backgroundTasks: value.backgroundTasks } : {}),
        ...(value.suggestedPrompt ? { suggestedPrompt: value.suggestedPrompt } : {}),
        ...(value.completionBlockedByBackgroundTasks === undefined
          ? {}
          : { completionBlockedByBackgroundTasks: value.completionBlockedByBackgroundTasks }),
        ...(value.terminalMessages?.length
          ? { terminalMessages: value.terminalMessages as TMessage[] }
          : {}),
        ...(current?.turnBoundaries ? { turnBoundaries: current.turnBoundaries } : {}),
        ...retainedCommandFields(current, progressiveDiscoveryRef.current, value.identity),
        revision: (current?.revision ?? 0) + 1,
        generation: value.identity.sourceGeneration,
      };
      progressiveStateTokenRef.current = token;
      heldStateViewRef.current = { token, value };
      progressiveIdentityRef.current = value.identity;
      markSessionStateAvailability("current");
      setSessionStateError(null);
      applyProjection(next);
      updateProgressiveCache({
        identity: value.identity,
        stateToken: token,
        stateAvailability: "current",
        stateError: undefined,
        ...(knownIdentity && knownIdentity.providerSessionId !== value.identity.providerSessionId
          ? {
              transcriptToken: undefined,
              transcriptHistoryEpoch: undefined,
              transcriptAvailability: "unavailable" as const,
            }
          : {}),
      });
      return next;
    },
    [
      applyProjection,
      discoverySchedule,
      environmentId,
      identityBelongsToView,
      markSessionStateAvailability,
      markTranscriptAvailability,
      platform,
      updateProgressiveCache,
      setSessionStateError,
    ],
  );

  /** One state delta from a push frame; its base is the held state view. */
  const applyPushedState = useCallback(
    (baseToken: string, link: PushInlineLink): boolean => {
      const held = heldStateViewRef.current;
      const value =
        held?.token === baseToken && expandPushedStateDelta(held.value, baseToken, link);
      return !!value && applyProgressiveState(value, link.token) !== null;
    },
    [applyProgressiveState],
  );
  useLayoutEffect(() => {
    inlineTranscript.attach({
      // A restored view can carry more rows than the backend's, as for lean reads.
      heldToken: () =>
        lastTranscriptViewRef.current && !transcriptViewRestoredRef.current
          ? progressiveTranscriptTokenRef.current
          : undefined,
      shownToken: () => progressiveTranscriptTokenRef.current,
      busy: () => refreshesInFlightRef.current > 0 || establishingSessionRef.current > 0,
      stateBusy: () => stateReadsInFlightRef.current > 0 || establishingSessionRef.current > 0,
      apply: applyPushedTranscript,
      state: {
        heldToken: () =>
          heldStateViewRef.current?.token === progressiveStateTokenRef.current
            ? progressiveStateTokenRef.current
            : undefined,
        apply: applyPushedState,
      },
      read: () => coordinatedInvalidateRef.current(),
      applied: (elapsedMs) => {
        const push = pushClientFor(scope);
        push.noteInlineTranscript("applied");
        push.noteTranscriptChange("push");
        push.noteObservationApplied(elapsedMs);
        changes.current?.change("push");
      },
      discarded: () => pushClientFor(scope).noteInlineTranscript("discarded"),
    });
  }, [applyPushedState, applyPushedTranscript, inlineTranscript, scope]);

  const applyProgressiveDiscovery = useCallback(
    (
      value: NativeAgentDiscoveryView,
      token: string,
      sectionTokens: NativeAgentDiscoverySectionTokens = {},
    ) => {
      if (!identityBelongsToView(value.identity)) return;
      const knownIdentity = progressiveIdentityRef.current;
      if (knownIdentity && !sameProgressiveIdentity(knownIdentity, value.identity)) return;
      progressiveDiscoveryTokenRef.current = token;
      discoveryReads.remember(token, sectionTokens);
      progressiveDiscoveryRef.current = value;
      const current = projectionRef.current;
      if (current) {
        const models = value.sections.models?.value;
        const commands = value.sections.commands?.value;
        const commandCatalogue = value.sections.commands?.catalogue;
        const mcp = value.sections.mcp?.value;
        const runtime = value.sections.runtime?.value;
        const next: NativeAgentSessionProjection<TMessage> = {
          ...current,
          ...(models
            ? {
                composer: current.composer
                  ? {
                      ...current.composer,
                      models: withRetainedSelectedModelRow(models, current.composer),
                    }
                  : {
                      models,
                      fastModeEnabled: null,
                      fastModeAvailable: false,
                      modes: [],
                    },
              }
            : {}),
          ...(commands ? { slashCommands: commands } : {}),
          ...(commandCatalogue ? { slashCommandCatalogue: commandCatalogue } : {}),
          ...(runtime || mcp
            ? {
                runtime: {
                  ...current.runtime,
                  // A runtime section is the only source of steer occupancy,
                  // so its absence there retires a retained saturated value.
                  ...(runtime ? { steer: undefined } : {}),
                  ...runtime?.summary,
                  ...(runtime ? { notices: runtime.notices } : {}),
                  ...(mcp ? { mcp, mcpServers: mcp.length } : {}),
                },
              }
            : {}),
          revision: current.revision + 1,
        };
        applyProjection(next);
      }
      updateProgressiveCache({
        identity: value.identity,
        discoveryToken: token,
        discovery: value,
        discoverySectionTokens: discoveryReads.heldFor(token),
      });
    },
    [applyProjection, discoveryReads, identityBelongsToView, updateProgressiveCache],
  );

  /**
   * Install an authoritative projection returned by a mutation.
   *
   * Mutations answer on the legacy full-projection surface, whose transcript
   * window is unrelated to the sync live tail. Applying one verbatim would
   * drop every page this tab had loaded until a later poll happened to rebuild
   * them. Merge it over the retained history instead, and leave the sync token
   * and live projection alone — they describe the base the backend will diff
   * its next delta against, and a legacy window is not that base.
   */
  const applyMutationProjection = useCallback(
    (next: NativeAgentSessionProjection<TMessage> | null) => {
      progressiveStateTokenRef.current = undefined;
      markSessionStateAvailability(next ? "current" : "unavailable");
      setSessionStateRefreshing(false);
      setSessionStateError(null);
      const live = syncLiveProjectionRef.current;
      const retained = historyMessagesRef.current;
      /*
       * A tab with no retained pages still owns a load-earlier decision the
       * legacy window cannot express, so only an identity mismatch short
       * circuits here. The merge below is a no-op when `retained` is empty.
       */
      if (!next || !live || next.platform !== platform || next.environmentId !== environmentId) {
        const ordered = next
          ? { ...next, revision: orderedRevision(projectionRef.current, next) }
          : null;
        applyProjection(ordered);
        return ordered;
      }
      const nextIds = new Set(
        next.messages
          .map((message) => (message as { id?: unknown })?.id)
          .filter((id): id is string => typeof id === "string"),
      );
      const retainedForDisplay = retained.filter(
        (message) => !nextIds.has((message as { id?: unknown })?.id as string),
      );
      const messages = [...retainedForDisplay, ...next.messages];
      const budget = historyRequestBudget();
      const messageWindow = historyMessageWindow({
        messageCount: messages.length,
        ...(historyCursorRef.current ? { cursor: historyCursorRef.current } : {}),
        complete: historyCompleteRef.current,
        ...(historyUnpageableRef.current ? { unpageable: true } : {}),
        retainedCount: retainedForDisplay.length,
        pageState: retainedPageState(historyPageStateRef.current, retainedForDisplay),
        budgetAvailable:
          budget.messages > 0 && budget.bytes >= (historyPageStateRef.current?.minimumBytes ?? 1),
        ...(next.messageWindow ? { serverWindow: next.messageWindow } : {}),
      });
      const merged = {
        ...next,
        messages,
        ...(messageWindow ? { messageWindow } : { messageWindow: undefined }),
        revision: orderedRevision(projectionRef.current, next),
      } as NativeAgentSessionProjection<TMessage>;
      applyProjection(merged);
      return merged;
    },
    [
      applyProjection,
      environmentId,
      historyRequestBudget,
      markSessionStateAvailability,
      platform,
      setSessionStateRefreshing,
      setSessionStateError,
    ],
  );

  /**
   * Run the trailing reconciliation a coalesced invalidation asked for, once
   * nothing is left that would make its read stale or premature.
   */
  const flushPendingReconcile = useCallback(() => {
    if (refreshesInFlightRef.current > 0 || establishingSessionRef.current > 0) return;
    // Text that arrived in push frames meanwhile, now that the read has landed.
    if (backgroundRefreshEnabledRef.current) inlineTranscript.readSettled();
    if (!reconcileAfterInFlightRef.current) return;
    reconcileAfterInFlightRef.current = false;
    if (!backgroundRefreshEnabledRef.current) return;
    // Through the read coordinator, so the trailing read joins/defers like
    // every other background read (e.g. waits for a hidden document).
    queueMicrotask(() => coordinatedInvalidateRef.current());
  }, [inlineTranscript]);

  const refresh = useCallback(
    async (options?: {
      manual?: boolean;
      onStateSettled?: () => void;
      /** Read session state from the provider, never from a read already in flight. */
      freshState?: boolean;
      reconcileAfterInFlight?: boolean;
      discovery?: "push" | "backstop";
      /** When the push frame behind this read arrived; kept if the read is deferred. */
      pushReceivedAt?: number;
      /** A shared background round: identical requests of sibling views join. */
      round?: NativeSessionReadRound;
      coldOpen?: boolean;
      establishedIdentity?: NativeAgentViewIdentity;
      seed?: () => Promise<AgentSeed<TMessage> | null>;
      /**
       * The connection's early transcript read, if it started one. Asked only
       * once the seed has settled: a read started while the seed was pending
       * (the open answer carried no views) is still used.
       */
      earlyTranscript?: () => Promise<NativeAgentTranscriptUpdate<TMessage> | null> | undefined;
      /** The old conversation's saved tail cannot answer for the new mapping. */
      remapped?: boolean;
      tracedEstablishmentAt?: number;
      tracedProjectionAt?: number;
    }) => {
      if (
        !enabled ||
        (initialProviderSessionId &&
          !projectionRef.current &&
          (establishingSessionRef.current > 0 || establishmentFailureRef.current))
      )
        return null;
      const background = options?.manual === false;
      const backoff = readBackoff.current;
      if (background && backoff?.waiting) return projectionRef.current;
      if (!background) backoff?.reset();
      // Sample the badge before issuing any read. A response already in
      // flight when this event arrived cannot cover it.
      const unreadActivityAt = unreadResultActivityAt(
        scope.store(environmentStore).getState().getEnvironmentById(environmentId),
        sessionKey,
      );
      const readUnread =
        backgroundRefreshEnabledRef.current &&
        unreadActivityAt !== undefined &&
        unreadReadRef.current?.activityAt !== unreadActivityAt;
      const round = background && !readUnread ? options.round : undefined;
      const send = <T>(command: string, input: object, run: () => Promise<T>): Promise<T> => {
        if (options?.manual === true && (command === "transcript" || command === "session-state"))
          return waitForManualRead(
            run(),
            command === "transcript" ? "transcript" : "session state",
          );
        return round ? round.request(command, input, run) : run();
      };
      // A background read is never worth issuing while the session is still
      // being established: it cannot resolve to anything but `null`, and the
      // per-environment invalidation that triggers most of them fires for every
      // sibling tab in the environment, so a second agent tab makes this the
      // common case rather than a rare race.
      if (background && (refreshesInFlightRef.current > 0 || establishingSessionRef.current > 0)) {
        if (options.reconcileAfterInFlight) {
          reconcileAfterInFlightRef.current = true;
        }
        if (options.pushReceivedAt !== undefined)
          deferredPushAtRef.current = Math.min(
            deferredPushAtRef.current ?? options.pushReceivedAt,
            options.pushReceivedAt,
          );
        return projectionRef.current;
      }
      for (const supersede of Array.from(supersedeRefreshesRef.current)) supersede();
      refreshesInFlightRef.current += 1;
      stateReadsInFlightRef.current += 1;
      inlineTranscript.readStarted();
      let holdsGate = true;
      let holdsState = true;
      const releaseState = () => {
        if (!holdsState) return false;
        holdsState = false;
        stateReadsInFlightRef.current = Math.max(0, stateReadsInFlightRef.current - 1);
        return true;
      };
      const releaseGate = () => {
        if (!holdsGate) return;
        holdsGate = false;
        releaseState();
        supersedeRefreshesRef.current.delete(supersede);
        refreshesInFlightRef.current = Math.max(0, refreshesInFlightRef.current - 1);
      };
      const superseded = Promise.withResolvers<void>();
      const supersede = () => {
        releaseGate();
        superseded.resolve();
      };
      supersedeRefreshesRef.current.add(supersede);
      const sequence = ++refreshSequenceRef.current;
      const operationEpoch = projectionOperationEpochRef.current;
      // The in-flight flags only feed the connection surface, which ignores
      // them while the tab holds an authoritative session state. A background
      // poll over such a view keeps its in-flight state in the refs above and
      // leaves the flags alone, instead of raising and clearing both on every
      // tick. A read that loses that authority settles the surface itself
      // (projection, availability, `hasCompletedRead`).
      const quiet =
        background &&
        sessionStateAvailabilityRef.current === "current" &&
        projectionRef.current !== null;
      /*
       * A background poll over a view that already shows a failure keeps that
       * failure on screen until the read answers. Clearing it up front dropped
       * the shell to "connecting" for the length of each attempt: while the
       * node stayed unreachable, the error notice vanished and came back on
       * every poll, and the transcript re-inset under it each time. Every
       * outcome below settles the failures itself (success clears them, a
       * missing session clears them, a failure replaces them). A manual
       * refresh or Retry still clears first, so the user sees it start.
       */
      const retainFailure =
        background &&
        (transcriptErrorRef.current !== null ||
          sessionStateErrorRef.current !== null ||
          runtimeErrorRef.current !== null);
      if (!quiet && !retainFailure) setIsRefreshing(true);
      // Background polls confirm a view this tab already holds. Raising the
      // skeleton on every 500–1500 ms tick would flicker the indicator and the
      // live region even when the displayed transcript cannot change. A read
      // for an unread result over a view with no rows is the exception: what it
      // is fetching is the conversation the user came back to see.
      const raisesTranscriptRefresh =
        !background || (readUnread && (projectionRef.current?.messages.length ?? 0) === 0);
      if (raisesTranscriptRefresh) {
        setTranscriptRefreshing(true);
      }
      // A manual refresh (a Retry) gives a stalled preview a fresh wait.
      if (options?.manual === true) {
        pendingPreviewWaitRef.current = null;
        setTranscriptHistoryStalled(false);
      }
      try {
        // The only read path: a backend without it is reported, never read
        // through a full projection (`NativeAgentSyncUnsupportedError`).
        await requireNativeAgentProgressiveSync(scope);
        let retainedStateAvailability = sessionStateAvailabilityRef.current;
        if (!retainFailure) {
          setTranscriptError(null);
          retainedStateAvailability = beginSessionStateRefresh({ quiet });
          setSessionStateError(null);
        }
        updateProgressiveCache({
          ...(raisesTranscriptRefresh ? { transcriptRefreshing: true } : {}),
          ...(retainFailure ? {} : { transcriptError: undefined, stateError: undefined }),
          stateAvailability: retainedStateAvailability,
        });

        const stillCurrent = () =>
          sequence === refreshSequenceRef.current &&
          operationEpoch === projectionOperationEpochRef.current;
        const seed = !readUnread && options?.seed ? await options.seed() : null;
        if (options?.seed && !stillCurrent()) return null;
        // A fallback keeps the establishment marker: the session-ID write-back
        // these reads cause is still this connection's own echo, and
        // `isSeedEcho` refuses any other session or generation.
        const earlyTranscript = readUnread ? undefined : options?.earlyTranscript?.();
        let transcriptMissing = false;
        let stateMissing = false;
        let messagesAtRequest = projectionRef.current?.messages;
        const trace = focusedVisitTrace(environmentId, tabId);
        const traceProjection = (sessionId: string | undefined, read: FocusedVisitRead) => {
          if (!trace || !sessionId || trace.projection?.sessionId === sessionId) return;
          const acceptedAt = performance.now();
          trace.projection = { sessionId, acceptedAt };
          trace.record({ kind: "projection", acceptedAt, ...read });
        };
        let transcriptStartedAt: number | undefined = seed?.startedAt;
        /*
         * An unread confirmation that already holds a token asks the provider
         * with it (network-bytes 2004): a fresh `unchanged` or a non-cached
         * delta acknowledges as well as a snapshot does, without resending the
         * whole live window at every turn end. An answer that cannot
         * acknowledge (an older backend's unmarked `unchanged`, a cached delta)
         * falls back to the forced snapshot below.
         */
        let confirmedWithToken = false;
        const coldRead =
          options?.coldOpen &&
          !earlyTranscript &&
          !readUnread &&
          !progressiveTranscriptTokenRef.current;
        const requestTranscript = (forceSnapshot: boolean) => {
          if (trace) transcriptStartedAt = performance.now();
          messagesAtRequest = projectionRef.current?.messages;
          const confirmWithToken =
            readUnread &&
            !forceSnapshot &&
            options?.manual !== true &&
            progressiveTranscriptTokenRef.current !== undefined &&
            lastTranscriptViewRef.current != null;
          confirmedWithToken = confirmWithToken;
          const input = {
            ...identity,
            viewVersion: 1 as const,
            liveWindow: DEFAULT_NATIVE_AGENT_LIVE_WINDOW,
            ...(coldRead && !forceSnapshot ? { firstWindow: NATIVE_AGENT_FIRST_WINDOW } : {}),
            ...(nativeTranscriptPatchesSupported(scope)
              ? { patchVersion: NATIVE_AGENT_TRANSCRIPT_PATCH_VERSION }
              : {}),
            ...(readUnread ? { freshSource: true } : {}),
            ...(forceSnapshot || (readUnread && !confirmWithToken)
              ? { forceSnapshot: true }
              : progressiveTranscriptTokenRef.current
                ? { knownToken: progressiveTranscriptTokenRef.current }
                : {}),
            ...(options?.manual === true ? { forceSnapshot: true } : {}),
          };
          return send("transcript", input, () =>
            backendForScope(scope).getNativeAgentTranscriptUpdate<TMessage>(input),
          );
        };
        /*
         * A background round over tokens this view already holds asks for both
         * in one request. Everything else (a first read, a manual read, a
         * recovery after a part was lost) reads them apart, so a cold transcript
         * never holds session state back. A part the backend could not answer
         * in time comes back `pending` and is read on its own below, as is
         * everything after an unusable combined answer.
         */
        const liveTranscriptToken = progressiveTranscriptTokenRef.current;
        const liveStateToken = progressiveStateTokenRef.current;
        let stateStartedAt = seed?.startedAt ?? (trace ? performance.now() : 0);
        /*
         * Lean parts (network-bytes 2006, 2010) leave out what the held views
         * already say, so they are asked for only while both are held, and
         * expanded against what was held when the request went out. The token
         * checks in the apply below then refuse a lean delta whose base moved,
         * exactly as for a whole one.
         */
        const leanBase: NativeAgentLeanBase<TMessage> | null =
          liveTranscriptToken &&
          liveStateToken &&
          lastTranscriptViewRef.current &&
          !transcriptViewRestoredRef.current &&
          progressiveIdentityRef.current &&
          heldStateViewRef.current?.token === liveStateToken
            ? {
                transcriptToken: liveTranscriptToken,
                transcriptView: lastTranscriptViewRef.current,
                stateToken: liveStateToken,
                stateIdentity: progressiveIdentityRef.current,
                stateView: heldStateViewRef.current.value,
              }
            : null;
        const liveUpdate =
          background &&
          !readUnread &&
          liveTranscriptToken &&
          liveStateToken &&
          !nativeLiveUpdateDisabled(scope)
            ? readLiveUpdate<TMessage>(scope, send, {
                ...identity,
                viewVersion: NATIVE_AGENT_LIVE_UPDATE_VERSION,
                liveWindow: DEFAULT_NATIVE_AGENT_LIVE_WINDOW,
                transcriptToken: liveTranscriptToken,
                stateToken: liveStateToken,
                ...(nativeTranscriptPatchesSupported(scope)
                  ? { patchVersion: NATIVE_AGENT_TRANSCRIPT_PATCH_VERSION }
                  : {}),
                ...(leanBase ? { leanVersion: NATIVE_AGENT_LEAN_UPDATE_VERSION } : {}),
              })
            : null;
        let unreadTranscriptIdentity: NativeAgentViewIdentity | undefined;
        let unreadStateIdentity: NativeAgentViewIdentity | undefined;
        const applyTranscriptUpdate = (
          update: NativeAgentTranscriptUpdate<TMessage>,
          requestedWithToken: boolean,
        ): "applied" | "retry-snapshot" | "missing" | "failed" => {
          if (update.status === "snapshot") {
            const applied = applyProgressiveTranscript(
              update.value as NativeAgentTranscriptView<TMessage>,
              update.value.firstWindow ? undefined : update.token,
              messagesAtRequest,
            );
            if (transcriptStartedAt !== undefined) {
              traceProjection(applied?.sessionId, {
                command: seed ? "open_environment" : "get_native_agent_transcript_update",
                startedAt: transcriptStartedAt,
                establishedAt: options?.tracedEstablishmentAt,
              });
            }
            if (
              readUnread &&
              update.value.freshness !== "cached" &&
              lastTranscriptViewRef.current?.identity === update.value.identity
            ) {
              unreadTranscriptIdentity = update.value.identity;
            }
            return "applied";
          }
          if (update.status === "delta") {
            if (applyHeldTranscriptDelta(update, messagesAtRequest)) {
              if (readUnread && update.delta.freshness !== "cached") {
                unreadTranscriptIdentity = update.identity;
              }
              return "applied";
            }
            progressiveTranscriptTokenRef.current = undefined;
            lastTranscriptViewRef.current = null;
            markTranscriptAvailability(projectionRef.current ? "cached" : "unavailable");
            return "retry-snapshot";
          }
          if (update.status === "unchanged") {
            const previousAvailability = transcriptAvailabilityRef.current;
            const hasLocalView = lastTranscriptViewRef.current != null;
            const hasBody = hasUsableTranscriptBody(projectionRef.current, previousAvailability);
            if (!hasLocalView && !hasBody) {
              progressiveTranscriptTokenRef.current = undefined;
              lastTranscriptViewRef.current = null;
              // A tokened `unchanged` cannot rehydrate a body we no longer
              // hold. Ask once for a snapshot. An untokened `unchanged` is
              // just "nothing new" and must not start a retry loop.
              if (requestedWithToken) return "retry-snapshot";
              const availability = previousAvailability === "empty" ? "empty" : "unavailable";
              markTranscriptAvailability(availability);
              setTranscriptRefreshing(false);
              setTranscriptError(null);
              updateProgressiveCache({
                transcriptToken: undefined,
                transcriptAvailability: availability,
                transcriptRefreshing: false,
                transcriptError: undefined,
              });
              return "applied";
            }
            progressiveTranscriptTokenRef.current = update.token;
            // Only a provider read made for this request marks `freshness`.
            if (readUnread && update.freshness !== undefined && update.freshness !== "cached") {
              unreadTranscriptIdentity = update.identity;
            }
            // Unchanged can confirm the preview itself while the backend is
            // still fetching its body. A settled view ends that wait, and so
            // do enough repeat confirmations of the same preview. A wait that
            // ran out has settled the view, but its later confirmations must
            // keep counting against it rather than start a new one.
            const pendingPreview = holdPendingPreview(
              (previousAvailability === "cached" || pendingPreviewWaitRef.current !== null) &&
                (update.freshness === undefined || update.freshness === "cached")
                ? lastTranscriptViewRef.current
                : null,
              update.token,
            );
            const availability = pendingPreview
              ? "cached"
              : previousAvailability === "empty" || update.freshness === "empty"
                ? "empty"
                : "current";
            markTranscriptAvailability(availability);
            setTranscriptRefreshing(pendingPreview);
            setTranscriptError(null);
            updateProgressiveCache({
              identity: update.identity,
              transcriptToken: update.token,
              transcriptAvailability: availability,
              transcriptRefreshing: pendingPreview,
              transcriptError: undefined,
            });
            return "applied";
          }
          if (update.status === "missing") {
            transcriptMissing = true;
            setTranscriptRefreshing(false);
            // An answer, not a failure: drop one a background poll retained.
            setTranscriptError(null);
            updateProgressiveCache({ transcriptError: undefined });
            return "missing";
          }
          const message = update.error ?? "Transcript is temporarily unavailable";
          setTranscriptRefreshing(false);
          setTranscriptError(message);
          updateProgressiveCache({
            transcriptRefreshing: false,
            transcriptError: message,
          });
          return "failed";
        };
        const firstTranscript = seed
          ? Promise.resolve(seed.transcript)
          : liveUpdate
            ? liveUpdate.then((response) => {
                const { transcript } = response;
                const part = leanBase
                  ? expandNativeAgentLeanTranscriptPart(transcript, leanBase)
                  : (transcript as
                      NativeAgentTranscriptUpdate<TMessage> | NativeAgentPendingUpdate);
                if (part === null || part.status === "pending") return requestTranscript(false);
                inheritAnswerSize(part, response);
                return part;
              })
            : earlyTranscript
              ? earlyTranscript.then((early) => {
                  if (!stillCurrent()) return null;
                  if (
                    early?.status === "snapshot" &&
                    early.value.freshness === "current" &&
                    identityBelongsToView(early.value.identity)
                  )
                    return early;
                  // An unforced read can return the same cached tail again.
                  // Even "empty" can be a checkpoint from before the first turn.
                  return requestTranscript(true);
                })
              : requestTranscript(options?.remapped === true);
        const transcriptRead = firstTranscript
          .then(async (update) => {
            if (!update || !stillCurrent()) return;
            visit(scope.nodeId, environmentId)?.answer(tabId, update, !!seed);
            const previousToken = progressiveTranscriptTokenRef.current;
            // An empty, incomplete preview cannot paint a row. Keep the
            // existing loading state until the full provider read answers.
            if (
              (coldRead && update.status === "unavailable") ||
              (update.status === "snapshot" &&
                update.value.firstWindow &&
                (isPendingTranscriptPreview(update.value) ||
                  (options?.establishedIdentity &&
                    !sameProgressiveIdentity(options.establishedIdentity, update.value.identity))))
            ) {
              update = await requestTranscript(true);
              if (!stillCurrent()) return;
              visit(scope.nodeId, environmentId)?.answer(tabId, update, false);
            }
            if (update.status === "snapshot" && update.value.firstWindow) {
              const preview = update.value;
              applyTranscriptUpdate(update, false);
              transcriptWideningOwnerRef.current = sequence;
              setTranscriptWidening(true);
              // Give the newest rows a frame. A superseded refresh owns no
              // follow-up and must not wait on a hidden window's frame clock.
              await new Promise<void>((resolve) => {
                const finish = () => {
                  clearTimeout(deadline);
                  cancel();
                  resolve();
                };
                const cancel = afterNextPaint(finish);
                // A hidden document may suspend animation frames indefinitely.
                const deadline = setTimeout(finish, 250);
                void superseded.promise.then(finish);
              });
              if (!stillCurrent()) return;
              update = await requestTranscript(true);
              if (!stillCurrent()) return;
              // An empty preview leaves the widening read to bring the first rows.
              visit(scope.nodeId, environmentId)?.answer(tabId, update, false);
              if (
                update.status === "snapshot" &&
                (!sameProgressiveIdentity(preview.identity, update.value.identity) ||
                  !sameProgressiveIdentity(progressiveIdentityRef.current, preview.identity))
              ) {
                coordinatedInvalidateRef.current();
                return;
              }
            }
            let result = applyTranscriptUpdate(
              update,
              progressiveTranscriptTokenRef.current !== undefined && update.status !== "snapshot",
            );
            if (
              result === "applied" &&
              confirmedWithToken &&
              unreadTranscriptIdentity === undefined
            ) {
              // The tokened confirmation could not acknowledge: read as before.
              result = "retry-snapshot";
            }
            if (result === "retry-snapshot") {
              // A delta that no longer applies (a trimmed long turn, a moved
              // base) is routine mid-turn. The held messages stay on screen
              // until the snapshot replaces them, so a background read must
              // not flash the skeleton under them on every fallback.
              if (raisesTranscriptRefresh) {
                setTranscriptRefreshing(true);
                updateProgressiveCache({ transcriptRefreshing: true });
              }
              const snapshot = await requestTranscript(true);
              if (!stillCurrent()) return;
              // The fallback snapshot may be what first brings rows.
              visit(scope.nodeId, environmentId)?.answer(tabId, snapshot, false);
              result = applyTranscriptUpdate(snapshot, false);
              if (result === "retry-snapshot") {
                setTranscriptRefreshing(false);
                setTranscriptError(null);
                const availability = projectionRef.current ? "cached" : "unavailable";
                markTranscriptAvailability(availability);
                updateProgressiveCache({
                  transcriptToken: undefined,
                  transcriptAvailability: availability,
                  transcriptRefreshing: false,
                  transcriptError: undefined,
                });
              }
            }
            if (
              result === "applied" &&
              options?.discovery &&
              previousToken &&
              progressiveTranscriptTokenRef.current &&
              previousToken !== progressiveTranscriptTokenRef.current &&
              backgroundRefreshEnabledRef.current
            ) {
              changes.current?.change(options.discovery);
              pushClientFor(scope).noteTranscriptChange(options.discovery);
            }
          })
          .catch((error) => {
            if (!stillCurrent()) return;
            const message = error instanceof Error ? error.message : String(error);
            setTranscriptRefreshing(false);
            setTranscriptError(message);
            updateProgressiveCache({ transcriptRefreshing: false, transcriptError: message });
          })
          .then(() => {
            // Cleared after the full snapshot applied (or the read ended), in
            // the same render, so a held place resolves against its rows.
            if (transcriptWideningOwnerRef.current === sequence) {
              transcriptWideningOwnerRef.current = null;
              setTranscriptWidening(false);
            }
            // Answered or failed, this read covered the unread result it
            // sampled; the view no longer waits on it.
            if (readUnread && unreadActivityAt !== undefined && stillCurrent()) {
              setUnreadTranscriptSettledAt(unreadActivityAt);
            }
          });

        const stateInput = {
          ...identity,
          viewVersion: 1 as const,
          ...(progressiveStateTokenRef.current
            ? { knownToken: progressiveStateTokenRef.current }
            : {}),
          ...(readUnread || options?.freshState === true ? { freshSource: true } : {}),
          ...(readUnread || options?.manual === true ? { forceSnapshot: true } : {}),
        };
        let stateCommand: FocusedVisitRead["command"] = seed
          ? "open_environment"
          : "get_native_agent_live_update";
        const requestState = () => {
          if (trace) stateStartedAt = performance.now();
          stateCommand = "get_native_agent_session_state_update";
          return send("session-state", stateInput, () =>
            backendForScope(scope).getNativeAgentSessionStateUpdate(stateInput),
          );
        };
        const firstState = seed
          ? Promise.resolve(seed.state)
          : liveUpdate
            ? liveUpdate.then(({ state }) => {
                const part = leanBase
                  ? expandNativeAgentLeanStatePart(state, leanBase)
                  : (state as NativeAgentSessionStateUpdate | NativeAgentPendingUpdate);
                return part === null || part.status === "pending" ? requestState() : part;
              })
            : requestState();
        const stateRead = firstState
          .then((update) => {
            if (!stillCurrent()) return;
            if (update.status === "snapshot") {
              const applied = applyProgressiveState(update.value, update.token);
              if (trace && applied) {
                const read = {
                  command: stateCommand,
                  startedAt: stateStartedAt,
                  establishedAt: options?.tracedEstablishmentAt,
                };
                traceProjection(applied.sessionId, read);
                if (applied.connection === "connected") {
                  trace.record({
                    kind: "state",
                    ...read,
                    projectionAt: options?.tracedProjectionAt,
                  });
                }
              }
              if (readUnread && applied) unreadStateIdentity = update.value.identity;
            } else if (update.status === "unchanged") {
              progressiveStateTokenRef.current = update.token;
              markSessionStateAvailability("current");
              setSessionStateError(null);
              updateProgressiveCache({
                identity: update.identity,
                stateToken: update.token,
                stateAvailability: "current",
                stateError: undefined,
              });
            } else if (update.status === "missing") {
              stateMissing = true;
              // A quiet read no longer holds authority. Keep the connection
              // pending until the independent transcript read also settles.
              if (quiet) setIsRefreshing(true);
              progressiveStateTokenRef.current = undefined;
              markSessionStateAvailability("unavailable");
              setSessionStateError(null);
              updateProgressiveCache({
                stateToken: undefined,
                stateAvailability: "unavailable",
                stateError: undefined,
              });
            } else {
              const message = update.error ?? "Session state is temporarily unavailable";
              if (quiet) setIsRefreshing(true);
              // Transcript reads may discard action-critical fields while
              // state is unavailable. Recovery must reinstall those fields,
              // not accept an `unchanged` reply against the old token.
              progressiveStateTokenRef.current = undefined;
              markSessionStateAvailability("unavailable");
              setSessionStateError(message);
              updateProgressiveCache({
                stateToken: undefined,
                stateAvailability: "unavailable",
                stateError: message,
              });
            }
          })
          .catch((error) => {
            if (!stillCurrent()) return;
            const message = error instanceof Error ? error.message : String(error);
            if (quiet) setIsRefreshing(true);
            progressiveStateTokenRef.current = undefined;
            markSessionStateAvailability("unavailable");
            setSessionStateError(message);
            updateProgressiveCache({
              stateToken: undefined,
              stateAvailability: "unavailable",
              stateError: message,
            });
          });

        const turnPhase = projectionRef.current?.turn.phase;
        let readDiscovery = true;
        if (background) readDiscovery = discoverySchedule.claim(Date.now(), turnPhase);
        else discoverySchedule.claimExplicit(Date.now(), turnPhase);
        const forcedDiscovery = options?.manual === true;
        // A read in flight answers this cause too (network-bytes 2011).
        const discoveryFlight = readDiscovery
          ? discoveryReads.start(discoverySchedule, forcedDiscovery)
          : null;
        if (discoveryFlight) {
          const requestedSections = [
            "models",
            "commands",
            "mcp",
            "runtime",
          ] satisfies NativeAgentDiscoverySection[];
          const sentDiscoveryToken = progressiveDiscoveryTokenRef.current;
          const sentHeld = forcedDiscovery ? undefined : discoveryReads.heldFor(sentDiscoveryToken);
          const sentSectionTokens = sentHeld?.sections ?? {};
          const heldDiscovery = progressiveDiscoveryRef.current;
          const discoveryInput = {
            ...identity,
            viewVersion: 1 as const,
            sections: requestedSections,
            ...(sentDiscoveryToken ? { knownToken: sentDiscoveryToken } : {}),
            ...(forcedDiscovery ? { forceSnapshot: true } : {}),
            sectionTokens: sentSectionTokens,
          };
          /*
           * Only one read is in flight, so a newer refresh no longer means a
           * newer discovery answer: this one stays current until a mutation
           * moves the operation epoch. Identity is checked when it is applied.
           */
          const discoveryCurrent = () => operationEpoch === projectionOperationEpochRef.current;
          void (async () => {
            let update: NativeAgentDiscoveryUpdate | null = null;
            if (!forcedDiscovery && isSlowLink()) {
              // The conversation and its pending decisions get the link first.
              await Promise.race([
                Promise.allSettled([transcriptRead, stateRead]),
                superseded.promise,
              ]);
            }
            try {
              update = await send("discovery", discoveryInput, () =>
                backendForScope(scope).getNativeAgentDiscoveryUpdate(discoveryInput),
              );
            } catch {
              update = null;
            }
            // Sampled before this answer's own follow-ups mark the schedule due.
            const trailing = discoveryReads.settle(discoveryFlight, discoverySchedule);
            if (!discoveryCurrent()) {
              // Nothing else re-reads a discarded answer soon.
              discoverySchedule.markDue();
              return;
            }
            if (update?.status === "snapshot") {
              const merged = mergeNativeAgentDiscoveryAnswer(
                sentHeld &&
                  heldDiscovery &&
                  progressiveDiscoveryTokenRef.current === sentDiscoveryToken &&
                  progressiveDiscoveryRef.current === heldDiscovery
                  ? { view: heldDiscovery, sectionTokens: sentHeld.sections }
                  : null,
                requestedSections,
                sentSectionTokens,
                update,
              );
              if (merged) {
                applyProgressiveDiscovery(merged.view, update.token, merged.sectionTokens);
                if (progressiveDiscoveryRef.current !== merged.view) discoverySchedule.markDue();
              } else {
                // The answer left out a section this view cannot supply: read
                // the whole view next time.
                discoveryReads.forget();
                discoverySchedule.markDue();
              }
            } else if (update?.status === "unchanged") {
              progressiveDiscoveryTokenRef.current = update.token;
              if (update.sectionTokens && progressiveDiscoveryRef.current) {
                discoveryReads.remember(update.token, update.sectionTokens);
                updateProgressiveCache({
                  discoverySectionTokens: discoveryReads.heldFor(update.token),
                });
              }
            } else {
              discoverySchedule.markDue();
            }
            discoverySchedule.observe(progressiveDiscoveryRef.current);
            setDiscoveryFollowUpAt(discoverySchedule.followUpAt());
            if (trailing && backgroundRefreshEnabledRef.current) {
              // One read for every cause that joined this one after it started.
              discoverySchedule.markDue();
              queueMicrotask(() => coordinatedInvalidateRef.current());
            }
          })();
        }

        // A transcript can take far longer than the state beside it: what frames
        // said about the state meanwhile (an approval, an error) shows now.
        const stateSettled = () => {
          if (releaseState() && backgroundRefreshEnabledRef.current)
            inlineTranscript.stateReadSettled();
        };
        void stateRead.then(stateSettled, stateSettled);
        if (options?.onStateSettled)
          void stateRead.then(options.onStateSettled, options.onStateSettled);
        // A newer refresh ends this wait; both parts' answers are fenced by
        // `stillCurrent`, so one that arrives later changes nothing.
        await Promise.race([Promise.allSettled([transcriptRead, stateRead]), superseded.promise]);
        if (stillCurrent() && backoff && backoff === readBackoff.current) {
          if (
            transcriptErrorRef.current === NATIVE_AGENT_READ_OVERLOADED ||
            sessionStateErrorRef.current === NATIVE_AGENT_READ_OVERLOADED
          ) {
            backoff.retry(() => coordinatedInvalidateRef.current());
          } else {
            backoff.reset();
          }
        }
        if (
          stillCurrent() &&
          unreadActivityAt !== undefined &&
          unreadTranscriptIdentity?.providerSessionId &&
          unreadStateIdentity &&
          sameProgressiveIdentity(unreadTranscriptIdentity, unreadStateIdentity)
        ) {
          const read = {
            activityAt: unreadActivityAt,
            sessionId: unreadTranscriptIdentity.providerSessionId,
          };
          unreadReadRef.current = read;
          setUnreadRead(read);
        }
        // A superseding refresh owns the flag from here on; clearing it would
        // report that tab as settled while its newer read is still running.
        if (stillCurrent()) setSessionStateRefreshing(false);
        if (
          stillCurrent() &&
          transcriptMissing &&
          stateMissing &&
          establishingSessionRef.current === 0
        ) {
          /*
           * The session is gone, so is the history a page in flight was
           * fetched behind. A history page survives an ordinary poll, so this
           * read has to retire it explicitly: invalidate the page and forget
           * the paging state it would otherwise merge into, or its late answer
           * reinstalls the projection this read just removed.
           */
          historyPageSequenceRef.current += 1;
          resetSyncState();
          applyProjection(null);
          markTranscriptAvailability("unavailable");
          setTranscriptRefreshing(false);
          updateProgressiveCache({
            transcriptAvailability: "unavailable",
            transcriptRefreshing: false,
            stateAvailability: "unavailable",
          });
        }
        if (stillCurrent()) {
          if (projectionRef.current) establishmentFailureRef.current = false;
          if (projectionRef.current || !establishmentFailureRef.current) setRuntimeError(null);
        }
        return projectionRef.current;
      } catch (error) {
        if (
          sequence === refreshSequenceRef.current &&
          operationEpoch === projectionOperationEpochRef.current
        ) {
          setRuntimeError(error instanceof Error ? error.message : String(error));
          setTranscriptRefreshing(false);
        }
        return null;
      } finally {
        releaseGate();
        if (
          sequence === refreshSequenceRef.current &&
          operationEpoch === projectionOperationEpochRef.current &&
          // Nothing this read saw is settled while the session it describes is
          // still being created. `connect` owns the connection surface for that
          // window and reads authoritatively once the provider mapping exists.
          establishingSessionRef.current === 0
        ) {
          setIsRefreshing(false);
          // Settled, whatever it returned. A read that resolves to null is an
          // authoritative "no session", not a pending one.
          setHasCompletedRead(true);
        }
        flushPendingReconcile();
      }
    },
    [
      scope,
      applyHeldTranscriptDelta,
      inlineTranscript,
      applyProjection,
      applyProgressiveDiscovery,
      applyProgressiveState,
      applyProgressiveTranscript,
      beginSessionStateRefresh,
      discoverySchedule,
      discoveryReads,
      enabled,
      environmentId,
      sessionKey,
      flushPendingReconcile,
      holdPendingPreview,
      identity,
      identityBelongsToView,
      initialProviderSessionId,
      markSessionStateAvailability,
      markTranscriptAvailability,
      resetSyncState,
      tabId,
      setIsRefreshing,
      setRuntimeError,
      setSessionStateError,
      setSessionStateRefreshing,
      setTranscriptError,
      updateProgressiveCache,
    ],
  );

  useEffect(() => {
    refreshRef.current = refresh;
    return () => {
      if (refreshRef.current === refresh) refreshRef.current = null;
    };
  }, [refresh]);

  const connect = useCallback(async () => {
    if (!enabled) {
      setIsRefreshing(false);
      return null;
    }
    setIsRefreshing(true);
    // Leave the previous identity's failure behind so Retry is not stuck on
    // Connection failed for the whole reconnect, and a later platform cannot
    // inherit a completed read it never made.
    setRuntimeError(null);
    setHasCompletedRead(false);
    establishmentFailureRef.current = false;
    if (sendingHeld) {
      try {
        return await refresh();
      } finally {
        flushPendingReconcile();
      }
    }
    // Held only for as long as the provider mapping is genuinely missing, so
    // the reads that follow the adopt/ensure below still settle normally and a
    // session that really is gone is still reported as one.
    const generation = connectionGenerationRef.current;
    const current = () => generation === connectionGenerationRef.current;
    establishingSessionRef.current += 1;
    let establishing = true;
    const settleEstablishing = () => {
      if (!establishing) return;
      establishing = false;
      // An abandoned attempt's hold was already dropped when it was abandoned.
      if (!current()) return;
      establishingSessionRef.current = Math.max(0, establishingSessionRef.current - 1);
    };
    const cached = projectionRef.current;
    const cachedSessionMatches = Boolean(
      initialProviderSessionId &&
      cached?.platform === platform &&
      cached.sessionId === initialProviderSessionId,
    );
    /*
     * Adopting a saved session with launch options writes those controls in
     * place without moving the view generation, so views read before the
     * adopt would still pass the identity check while showing the previous
     * model, mode or reasoning. Such a connection reads its state afterwards.
     */
    const adoptWritesControls = Boolean(
      initialProviderSessionId &&
      initialLaunchOptionsPendingRef.current &&
      (initialAgentModel ||
        initialReasoningEffort ||
        initialConversationMode ||
        typeof initialFastMode === "boolean" ||
        initialExecutionProfileId),
    );
    const capturedSeed =
      cached === null ? pendingAgentSeed<TMessage>(scope, environmentId, tabId) : undefined;
    const seed = adoptWritesControls ? undefined : capturedSeed;
    const seedEpoch = projectionOperationEpochRef.current;
    let established: EstablishedNativeAgentSession | undefined;
    // An override a previous establishment followed belongs to that one: this
    // attempt finds its own, so a tab that later names the old session again
    // (an explicit resume) is not still redirected to the replacement.
    replacedProviderSessionRef.current = null;
    cancelPreview.current?.();
    // Read only the transcript on a cold open. Show a matching saved tail
    // while adoption runs, without giving it any session authority.
    // When a seed can satisfy refresh, give it the usual head start.
    // Unread confirmation always bypasses the seed, so preview immediately.
    // The read asks for a bounded first window; a full snapshot follows paint.
    let earlyTranscript: Promise<NativeAgentTranscriptUpdate<TMessage> | null> | undefined;
    let earlyTranscriptClosed = false;
    let earlyTranscriptTimer: ReturnType<typeof setTimeout> | undefined;
    /*
     * Stopping the seed timer (closeEarlyTranscript) is not cancelling the
     * preview: adoption can finish just before the cached answer arrives, and
     * that answer still has the provider read to wait for. Only a discard (a
     * failure, a remap, a cancelled or finished establishment) withdraws it.
     */
    let previewOpen = true;
    let keepPreview = false;
    const transcriptViewAtStart = lastTranscriptViewRef.current;
    // Restored with no projection, an "empty" marker can predate rows another
    // client has added since; a saved tail with rows overrules it.
    const restoredEmptyMarker = transcriptAvailabilityRef.current === "empty";
    const startEarlyTranscript = () => {
      clearTimeout(earlyTranscriptTimer);
      earlyTranscriptTimer = undefined;
      if (earlyTranscript || earlyTranscriptClosed) return;
      earlyTranscript = requireNativeAgentProgressiveSync(scope)
        .then(() =>
          backendForScope(scope).getNativeAgentTranscriptUpdate<TMessage>({
            ...identity,
            viewVersion: 1,
            liveWindow: DEFAULT_NATIVE_AGENT_LIVE_WINDOW,
            firstWindow: NATIVE_AGENT_FIRST_WINDOW,
          }),
        )
        .then((update) => {
          const availability = transcriptAvailabilityRef.current;
          if (
            previewOpen &&
            !scope.disposed &&
            seedEpoch === projectionOperationEpochRef.current &&
            // Session state may have landed first; a transcript may not have.
            lastTranscriptViewRef.current === transcriptViewAtStart &&
            !projectionRef.current?.messages.length &&
            (availability === "unavailable" || (availability === "empty" && restoredEmptyMarker)) &&
            update.status === "snapshot" &&
            update.value.freshness === "cached" &&
            update.value.messages.length > 0 &&
            identityBelongsToView(update.value.identity)
          ) {
            // Not acknowledged as anything: the provider read still decides.
            if (availability === "empty") markTranscriptAvailability("unavailable");
            setSavedPreview({
              scope,
              identity: update.value.identity,
              messages: update.value.messages,
            });
          }
          return update;
        })
        .catch(() => null);
    };
    const closeEarlyTranscript = () => {
      earlyTranscriptClosed = true;
      clearTimeout(earlyTranscriptTimer);
      earlyTranscriptTimer = undefined;
    };
    const discardPreview = () => {
      closeEarlyTranscript();
      previewOpen = false;
      if (cancelPreview.current !== discardPreview) return;
      cancelPreview.current = null;
      setSavedPreview(null);
    };
    if (initialProviderSessionId && cached === null) {
      cancelPreview.current = discardPreview;
      const unread = unreadResultActivityAt(
        scope.store(environmentStore).getState().getEnvironmentById(environmentId),
        sessionKey,
      );
      if (!seed || (unread !== undefined && unreadReadRef.current?.activityAt !== unread))
        startEarlyTranscript();
      else {
        earlyTranscriptTimer = setTimeout(startEarlyTranscript, AGENT_SEED_WAIT_MS);
        void seed.offered.then((offered) => {
          if (offered) {
            clearTimeout(earlyTranscriptTimer);
            earlyTranscriptTimer = undefined;
          } else if (seedEpoch === projectionOperationEpochRef.current) startEarlyTranscript();
        });
      }
    }
    const trace = focusedVisitTrace(environmentId, tabId);
    const tracedProjection = trace?.projection;
    const cachedSessionRefresh = cachedSessionMatches
      ? refresh({
          tracedProjectionAt:
            tracedProjection?.sessionId === cached?.sessionId
              ? tracedProjection?.acceptedAt
              : undefined,
        })
      : null;
    let adoptedOriginalSession = false;
    // The backend's session for this tab: the one it maps, or a new one.
    let tracedEstablishmentAt: number | undefined;
    const ensureTabSession = () => {
      const startedAt = trace ? performance.now() : 0;
      const ensured = backendForScope(scope).ensureNativeAgentSession({
        ...identity,
        title:
          platform === "cursor"
            ? "Cursor Agent"
            : platform === "grok"
              ? "Grok Build"
              : platform === "antigravity"
                ? "Antigravity"
                : "Agent Session",
        model: initialAgentModel ?? defaultAgentModel,
        modelSource: initialAgentModel ? "explicit" : "default",
        reasoningEffort: initialReasoningEffort ?? defaultReasoningEffort,
        sessionMode: initialConversationMode,
        fastMode: initialFastMode ?? defaultFastMode,
        executionProfileId: initialExecutionProfileId,
        parameterValues: defaultParameterValues,
      });
      const opening = visit(scope.nodeId, environmentId);
      if (opening)
        void ensured.then(
          () => {
            const pane = opening.panes.get(tabId);
            if (pane) {
              pane.establishedMs = opening.elapsed();
              pane.establishment = "ensure";
              opening.settle();
            }
          },
          () => undefined,
        );
      if (!trace) return ensured;
      return ensured.then((result) => {
        tracedEstablishmentAt = performance.now();
        trace.record({ kind: "ensure", startedAt, answeredAt: tracedEstablishmentAt });
        return result;
      });
    };
    try {
      if (initialProviderSessionId) {
        try {
          const startedAt = trace ? performance.now() : 0;
          const adopted = await backendForScope(scope).adoptNativeAgentSession({
            ...identity,
            providerSessionId: initialProviderSessionId,
            ...(initialAgentModel ? { model: initialAgentModel } : {}),
            ...(initialReasoningEffort ? { reasoningEffort: initialReasoningEffort } : {}),
            ...(initialConversationMode ? { sessionMode: initialConversationMode } : {}),
            ...(typeof initialFastMode === "boolean" ? { fastMode: initialFastMode } : {}),
            ...(initialExecutionProfileId ? { executionProfileId: initialExecutionProfileId } : {}),
          });
          adoptedOriginalSession = adopted?.providerSessionId === initialProviderSessionId;
          if (adoptedOriginalSession) established = adopted;
          else {
            discardPreview();
            if (adopted?.providerSessionId) {
              replacedProviderSessionRef.current = {
                requested: initialProviderSessionId,
                replacement: adopted.providerSessionId,
              };
            }
          }
          const opening = visit(scope.nodeId, environmentId);
          const pane = opening?.panes.get(tabId);
          if (adopted && opening && pane) {
            pane.establishedMs = opening.elapsed();
            pane.establishment = "adopt";
            opening.settle();
          }
          if (trace && adopted) {
            tracedEstablishmentAt = performance.now();
            trace.record({ kind: "adopt", startedAt, answeredAt: tracedEstablishmentAt });
          }
        } catch (error) {
          discardPreview();
          if (requireExistingResumeSession) throw error;
          // A collision follows the backend's existing mapping. Only an
          // authoritative "missing" may replace a deleted conversation.
          const collision = isProviderSessionCollisionError(error);
          if (!collision && !isProviderSessionMissingError(error)) throw error;
          const replacement = await ensureTabSession();
          if (replacement.modelSubstitution) onModelSubstituted?.(replacement.modelSubstitution);
          replacedProviderSessionRef.current = {
            requested: initialProviderSessionId,
            replacement: replacement.providerSessionId,
          };
          if (!collision) {
            await onResumeSessionReplaced?.({
              requestedProviderSessionId: initialProviderSessionId,
              replacementProviderSessionId: replacement.providerSessionId,
              logicalSessionKey: replacement.logicalSessionKey,
            });
            setResumeSessionReplacement({
              requestedProviderSessionId: initialProviderSessionId,
              replacementProviderSessionId: replacement.providerSessionId,
            });
          }
        }
      } else {
        const ensured = await ensureTabSession();
        established = ensured;
        if (ensured.modelSubstitution) onModelSubstituted?.(ensured.modelSubstitution);
        // Nothing on this mount knew of a conversation before the ensure: the
        // tab started one, which has no history to wait for.
        setFreshTabSessionId(cached === null ? ensured.providerSessionId : undefined);
      }
      isInitializedRef.current = true;
      lastInitTimeRef.current = Date.now();
      const expected = established?.viewGeneration && {
        ...established.viewGeneration,
        environmentId,
        platform,
        logicalSessionKey: sessionKey,
        providerSessionId: established.providerSessionId,
      };
      const consumeSeed =
        seed &&
        expected &&
        seedEpoch === projectionOperationEpochRef.current &&
        !projectionRef.current
          ? () => seed.consume(expected)
          : undefined;
      // Mark this first open's own echoes (the session-ID write-back, the
      // launch-option clear) even when its seed is unusable: they name the
      // session just established and must not establish it a second time.
      if (
        capturedSeed &&
        expected &&
        seedEpoch === projectionOperationEpochRef.current &&
        !projectionRef.current &&
        (!initialProviderSessionId || initialLaunchOptionsPendingRef.current)
      ) {
        seededEstablishmentRef.current = expected;
      }
      acknowledgeInitialLaunchOptions();
      establishmentFailureRef.current = false;
      setRuntimeError(null);
      // The provider mapping now exists, so every read from here on is
      // authoritative again — including the two below.
      settleEstablishing();
      if (cachedSessionRefresh) {
        const hydrated = await cachedSessionRefresh;
        if (
          adoptedOriginalSession &&
          (transcriptAvailabilityRef.current === "current" ||
            transcriptAvailabilityRef.current === "empty") &&
          hydrated?.connection === "connected" &&
          hydrated.platform === platform &&
          hydrated.sessionId === initialProviderSessionId
        ) {
          return hydrated;
        }
      }
      const refreshed = await refresh({
        coldOpen: cached === null,
        establishedIdentity: expected,
        seed: consumeSeed,
        remapped: Boolean(initialProviderSessionId && !adoptedOriginalSession),
        earlyTranscript: adoptedOriginalSession
          ? () => {
              const early = earlyTranscript;
              closeEarlyTranscript();
              return early;
            }
          : undefined,
        tracedEstablishmentAt,
      });
      // A newer read can supersede this one before any transcript lands (a
      // poll, a dispatch). The preview then stays until a transcript replaces
      // it (`transcriptPreview` hides it as soon as one is installed), or the
      // next establishment or this effect's cleanup discards it.
      keepPreview =
        adoptedOriginalSession && lastTranscriptViewRef.current === transcriptViewAtStart;
      return refreshed;
    } catch (error) {
      // A failed adopt/ensure is a real, reportable failure: close the window
      // first so this error actually reaches the connection surface, and mark it
      // so the reads that follow — the trailing reconcile below, then the poll
      // loop — report the same failure rather than overwriting it.
      settleEstablishing();
      // A late failure of an abandoned attempt says nothing about its successor.
      if (!current()) return null;
      establishmentFailureRef.current = true;
      // A coded error from desktop IPC leads with `[code] `; show its own text.
      setRuntimeError(ipcErrorText(error instanceof Error ? error.message : String(error)));
      setIsRefreshing(false);
      setTranscriptRefreshing(false);
      markSessionStateAvailability("unavailable");
      setSessionStateRefreshing(false);
      setHasCompletedRead(true);
      return null;
    } finally {
      if (keepPreview) closeEarlyTranscript();
      else discardPreview();
      if (capturedSeed && !projectionRef.current && current())
        seededEstablishmentRef.current = null;
      // Backstop for a path that returned before the settle above, and the
      // point where a reconciliation coalesced during establishment is run.
      settleEstablishing();
      flushPendingReconcile();
    }
  }, [
    scope,
    acknowledgeInitialLaunchOptions,
    sessionKey,
    defaultAgentModel,
    defaultFastMode,
    defaultParameterValues,
    defaultReasoningEffort,
    environmentId,
    identity,
    identityBelongsToView,
    initialAgentModel,
    initialConversationMode,
    initialFastMode,
    markTranscriptAvailability,
    initialExecutionProfileId,
    initialProviderSessionId,
    initialReasoningEffort,
    markSessionStateAvailability,
    requireExistingResumeSession,
    onModelSubstituted,
    onResumeSessionReplaced,
    enabled,
    flushPendingReconcile,
    platform,
    refresh,
    sendingHeld,
    setIsRefreshing,
    setSessionStateRefreshing,
    setRuntimeError,
    tabId,
  ]);

  const isSeedEcho = useCallback(() => {
    const opened = seededEstablishmentRef.current;
    return (
      enabled &&
      opened !== null &&
      opened.environmentId === environmentId &&
      opened.platform === platform &&
      opened.logicalSessionKey === sessionKey &&
      (!initialProviderSessionId ||
        (opened.providerSessionId === initialProviderSessionId &&
          (!progressiveIdentityRef.current ||
            sameProgressiveIdentity(progressiveIdentityRef.current, opened))))
    );
  }, [enabled, environmentId, platform, sessionKey, initialProviderSessionId]);

  // A new identity, or a session this hook is no longer allowed to read, has
  // nothing settled about it yet. Without this reset a completed read would
  // keep vouching for a platform or environment it never covered — a deferred
  // tab resolves its platform after mount, which is exactly that case.
  useEffect(() => {
    if (initialProviderSessionId && isSeedEcho()) return;
    seededEstablishmentRef.current = null;
    // The reset is one unit with the ref and shared projection-cache reads
    // below, which only an effect may touch: the restored availability and
    // errors come from that external cache, so they cannot be derived while
    // rendering, and resetting the state half earlier would split the unit.
    // oxlint-disable-next-line react/set-state-in-effect
    setHasCompletedRead(false);
    setResumeSessionReplacement(null);
    // For the same reason: one identity's creation failure must not keep
    // suppressing another identity's authoritative reads.
    establishmentFailureRef.current = false;
    resetSyncState();
    const store = projectionStore.getState();
    historyEvictionRef.current = store.historyEvictions.get(sessionKey) ?? 0;
    progressiveHistoryEvictionRef.current = store.historyEvictions.get(sessionKey) ?? 0;
    const cached = store.syncCaches.get(sessionKey);
    if (
      cached &&
      cached.liveProjection.platform === platform &&
      cached.liveProjection.environmentId === environmentId
    ) {
      syncTokenRef.current = cached.token;
      syncLiveProjectionRef.current =
        cached.liveProjection as NativeAgentSessionProjection<TMessage>;
      historyEpochRef.current = cached.historyEpoch;
      historyCursorRef.current = cached.historyCursor;
      historyBoundaryCursorRef.current = cached.historyBoundaryCursor;
      historyCompleteRef.current = cached.historyComplete;
      historyPageStateRef.current = cached.historyPageState;
      historyUnpageableRef.current = cached.historyUnpageable === true;
      historyMessagesRef.current = cached.historyMessages as TMessage[];
    }
    const progressive = store.progressiveCaches.get(sessionKey);
    if (
      progressive?.identity?.environmentId === environmentId &&
      progressive.identity.platform === platform &&
      progressive.identity.logicalSessionKey === sessionKey &&
      (!initialProviderSessionId ||
        progressive.identity.providerSessionId === initialProviderSessionId)
    ) {
      progressiveIdentityRef.current = progressive.identity;
      const restoredView = restoreTranscriptViewFromProjection(
        progressive.identity,
        projectionRef.current,
        progressive.transcriptHistoryEpoch,
        progressive.transcriptAvailability,
        progressive.transcriptHistoryMetadata,
      );
      lastTranscriptViewRef.current = restoredView;
      transcriptViewRestoredRef.current = restoredView !== null;
      heldHistoryReconcileOwedRef.current = progressive.heldHistoryReconcileOwed === true;
      // Old cache entries may lack the direct cursor. Owed reads still request
      // a snapshot so recovery also works across cache schema changes.
      progressiveTranscriptTokenRef.current =
        restoredView && !heldHistoryReconcileOwedRef.current
          ? progressive.transcriptToken
          : undefined;
      progressiveHistoryEpochRef.current = progressive.transcriptHistoryEpoch;
      /*
       * The shared cache carries tokens, not the session-state value they
       * validate. Replaying the token would let the backend answer `unchanged`
       * and grant this mount authority over controls it never read, so the
       * first state read after a remount always asks for a full snapshot.
       */
      progressiveStateTokenRef.current = undefined;
      progressiveDiscoveryTokenRef.current = progressive.discoveryToken;
      progressiveDiscoveryRef.current = progressive.discovery;
      discoveryReads.restore(progressive.discoverySectionTokens);
      discoverySchedule.markDue();
      markTranscriptAvailability(
        progressive.transcriptAvailability === "empty"
          ? "empty"
          : projectionRef.current
            ? "cached"
            : "unavailable",
      );
      setTranscriptError(progressive.transcriptError ?? null);
      markSessionStateAvailability("unavailable");
      setSessionStateError(null);
    } else {
      progressiveIdentityRef.current = undefined;
      progressiveTranscriptTokenRef.current = undefined;
      lastTranscriptViewRef.current = null;
      heldHistoryReconcileOwedRef.current = false;
      progressiveHistoryEpochRef.current = undefined;
      progressiveStateTokenRef.current = undefined;
      progressiveDiscoveryTokenRef.current = undefined;
      progressiveDiscoveryRef.current = undefined;
      discoveryReads.restore(undefined);
      discoverySchedule.markDue();
      // No matching transcript metadata, so a retained or foreign projection is
      // only ever `cached` here: its message count cannot prove the transcript
      // read ever came back empty.
      markTranscriptAvailability(projectionRef.current ? "cached" : "unavailable");
      setTranscriptError(null);
      markSessionStateAvailability("unavailable");
      setSessionStateError(null);
    }
  }, [
    projectionStore,
    isSeedEcho,
    discoverySchedule,
    discoveryReads,
    enabled,
    environmentId,
    identity,
    initialProviderSessionId,
    markSessionStateAvailability,
    markTranscriptAvailability,
    platform,
    resetSyncState,
    sessionKey,
    setTranscriptError,
    setSessionStateError,
  ]);

  useEffect(() => {
    if (!enabled || !isActive) {
      seededEstablishmentRef.current = null;
      // Abandon any attempt in flight; the next connect starts clean.
      connectionGenerationRef.current += 1;
      establishingSessionRef.current = 0;
      establishmentFailureRef.current = false;
      // Connecting is the external system this effect owns, and its indicators
      // start and stop with it: `connect()` raises them synchronously, so going
      // inactive clears them here rather than in a separate render-time path.
      setIsRefreshing(false);
      // oxlint-disable-next-line react/set-state-in-effect
      setTranscriptRefreshing(false);
      return;
    }
    if (!sendingHeld && isSeedEcho()) {
      if (initialProviderSessionId) seededEstablishmentRef.current = null;
      return;
    }
    void connect().then(() => undefined);
    return () => cancelPreview.current?.();
  }, [
    connect,
    enabled,
    isActive,
    initialProviderSessionId,
    isSeedEcho,
    sendingHeld,
    setIsRefreshing,
  ]);

  /*
   * Background reads — the 500/1,500 ms cadence, resource-change hints, resync
   * and trailing reconciles — are scheduled by the shared read coordinator:
   * one timer, joined reads with a single dirty flag, paused while the
   * document is hidden, and reconciled first (critical) on return.
   * The key is the session, so every mounted view of it shares that schedule:
   * one coordinated read refreshes each view that wants background reads,
   * and identical requests within it are sent once
   * (`native-session-shared-reads.ts`). Each view still applies answers into
   * its own fenced state (sequence/epoch, conditional tokens). Explicit and
   * post-mutation reads stay direct `refresh()` calls, as do connect/adopt
   * reads, and are never joined.
   */
  const sharedReadTarget = `${environmentId}\u0000${platform}\u0000${sessionKey}`;
  /*
   * Push (docs/architecture/push-events.md): while this view is active the
   * node announces each change of the session, and the view reads only then.
   * While the subscription is healthy the coordinator's cadence falls to the
   * recovery poll; while it is not (no push on this node, a dropped stream, a
   * gap being recovered) the view keeps its old cadence.
   */
  const pushKey = formatNativeSessionPushKey({
    environmentId,
    agent: platform,
    logicalSessionKey: sessionKey,
  });
  const pushFrameReceivedAt = useRef<number | null>(null);
  const onPushChange = useCallback(
    (change: PushKeyChange) => {
      if (inlineTranscript.accept(change)) return;
      if (change.reason === "frame") pushFrameReceivedAt.current ??= performance.now();
      // A new subscription that names its views covers the mount read's race;
      // discovery changes come as invalidations, which the mount already hears.
      const everything =
        change.parts === null && !(change.reason === "subscribed" && change.tokens);
      if (everything || change.parts?.includes("discovery")) discoverySchedule.markDue();
      coordinatedInvalidateRef.current();
    },
    [discoverySchedule, inlineTranscript],
  );
  const pushSubscriptionState = usePushSubscription(
    scope,
    NATIVE_SESSION_PUSH_TOPIC,
    pushKey,
    enabled && isActive,
    onPushChange,
    { inline: true },
  );
  const pushHealthy = pushSubscriptionState === "healthy";
  useEffect(() => {
    if (!pushHealthy || !enabled || !isActive || discoveryFollowUpAt === null) return;
    const timer = setTimeout(
      () => coordinatedInvalidateRef.current(),
      Math.max(0, discoveryFollowUpAt - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [discoveryFollowUpAt, enabled, isActive, pushHealthy]);
  useEffect(
    () => () => {
      pushFrameReceivedAt.current = null;
      deferredPushAtRef.current = null;
      inlineTranscript.reset();
    },
    [inlineTranscript, scope, pushKey, isActive],
  );

  const pushHealthyRef = useRef(pushHealthy);
  useLayoutEffect(() => {
    pushHealthyRef.current = pushHealthy;
  }, [pushHealthy]);
  useEffect(() => {
    if (!enabled) return;
    return registerNativeSessionView(
      sharedReadTarget,
      {
        wantsBackgroundRead: () => backgroundRefreshEnabledRef.current,
        refresh: async (context, round) => {
          // A resume or reconnect may have missed any announcement.
          if (context.reason !== "interval" && context.reason !== "invalidate") {
            discoverySchedule.markDue();
          }
          // A recovery-poll read under a healthy subscription that finds a
          // new projection found a change no frame announced (design D8).
          const recovery = context.reason === "interval" && pushHealthyRef.current;
          const before = recovery ? projectionRef.current : null;
          // While overload backoff holds reads, the frame stays pending: the
          // retry that applies it is the one that records its latency.
          let receivedAt = readBackoff.current?.waiting ? null : pushFrameReceivedAt.current;
          if (receivedAt !== null) pushFrameReceivedAt.current = null;
          // A frame deferred behind an earlier read is consumed by the read
          // that actually starts (deferring again puts it back).
          if (!readBackoff.current?.waiting && deferredPushAtRef.current !== null) {
            receivedAt = Math.min(
              receivedAt ?? deferredPushAtRef.current,
              deferredPushAtRef.current,
            );
            deferredPushAtRef.current = null;
          }
          const pushed = receivedAt !== null;
          const result =
            (await refreshRef.current?.(
              context.reason === "interval"
                ? {
                    manual: false,
                    round,
                    // Only a recovery poll under a healthy subscription can
                    // find a change push missed; ordinary polling while push
                    // is unhealthy is neither.
                    discovery: pushed ? "push" : recovery ? "backstop" : undefined,
                    ...(pushed ? { pushReceivedAt: receivedAt! } : {}),
                  }
                : {
                    manual: false,
                    reconcileAfterInFlight: true,
                    round,
                    discovery: pushed ? "push" : undefined,
                    ...(pushed ? { pushReceivedAt: receivedAt! } : {}),
                  },
            )) ?? null;
          const deferred = pushed && deferredPushAtRef.current !== null;
          if (readBackoff.current?.waiting) {
            // The read was refused as overloaded; nothing was applied. Keep
            // the earliest frame time so the sample includes the wait.
            if (receivedAt !== null) {
              pushFrameReceivedAt.current = Math.min(
                pushFrameReceivedAt.current ?? receivedAt,
                receivedAt,
              );
            }
          } else if (result && receivedAt !== null && !deferred) {
            pushClientFor(scope).noteObservationApplied(performance.now() - receivedAt);
          }
          if (recovery && before && result && result !== before) {
            pushClientFor(scope).noteRecoveryReadFoundChange(NATIVE_SESSION_PUSH_TOPIC);
          }
          return result;
        },
      },
      scope,
    );
  }, [discoverySchedule, enabled, scope, sharedReadTarget]);
  const { invalidate: coordinatedInvalidate } = useCoordinatedRead({
    key: {
      resource: "native-agent-session",
      target: sharedReadTarget,
      view: "session",
    },
    enabled,
    readOnSubscribe: false,
    retainOnDispose: false,
    coordinator: readCoordinatorFor(scope),
    demand: nativeSessionReadDemand(platform, runtimeProjection?.turn.phase, {
      active: enabled && isActive,
      observationEvents: nativeObservationEventsSupported(scope),
      quietObservation: runtimeProjection?.turn.quietObservation === true,
      dispatchReconciling: runtimeProjection?.recoverableDispatch?.status === "reconciling",
      pushHealthy,
    }),
    read: async (context) => {
      await runNativeSessionReadRound(sharedReadTarget, context, scope);
    },
  });
  useLayoutEffect(() => {
    coordinatedInvalidateRef.current = coordinatedInvalidate;
  }, [coordinatedInvalidate]);

  useEffect(() => {
    if (
      enabled &&
      isActive &&
      unreadActivityAt !== undefined &&
      unreadRead?.activityAt !== unreadActivityAt
    ) {
      coordinatedInvalidate();
    }
  }, [enabled, isActive, unreadActivityAt, unreadRead, coordinatedInvalidate]);

  useEffect(() => {
    const unsubscribeChange = onResourceChanged(
      "native-agent-session",
      (change) => {
        if (
          change.id !== environmentId ||
          (change.agent !== undefined &&
            (change.agent !== platform || change.logicalSessionKey !== sessionKey))
        ) {
          return;
        }
        if (nativeSessionInvalidationNamesDiscovery(change.cause)) discoverySchedule.markDue();
        if (enabled && isActive) coordinatedInvalidate();
      },
      scope,
    );
    const unsubscribeResync = onResourceResync(() => {
      invalidateNativeAgentSyncCapability(scope);
      discoverySchedule.markDue();
      if (enabled && isActive) coordinatedInvalidate();
    }, scope);
    /*
     * The backend observer announces every activity transition, stamped: a
     * turn starting or ending, a question or approval parking the turn. This
     * is what lets a qualified idle view read less often — it is told when it
     * must read. A missed announcement (stamp gap) or a new observer lifetime
     * re-reads every view.
     *
     * While this view's push subscription is healthy, a session announcement
     * does not read on its own: the same announcement wakes the backend's
     * observer of this session, and the frame it sends if anything moved is
     * the read. Reading here too cost every announced change two reads per
     * view (docs/architecture/push-events.md, "Measured result"). A stamp gap
     * or reset still re-reads, and an unhealthy view keeps this read.
     */
    const unsubscribeObservation = subscribeNativeObservationInvalidations((invalidation) => {
      if (invalidation.kind === "all") discoverySchedule.markDue();
      if (
        enabled &&
        isActive &&
        !(invalidation.kind === "session" && pushHealthyRef.current) &&
        nativeObservationInvalidationMatches(invalidation, {
          environmentId,
          agent: platform,
          logicalSessionKey: sessionKey,
        })
      ) {
        coordinatedInvalidate();
      }
    }, scope);
    return () => {
      unsubscribeChange();
      unsubscribeResync();
      unsubscribeObservation();
    };
  }, [
    coordinatedInvalidate,
    discoverySchedule,
    enabled,
    environmentId,
    isActive,
    platform,
    scope,
    sessionKey,
  ]);

  const send = useCallback(
    async (
      prompt: string,
      options: NativeAgentSendOptions = {},
    ): Promise<NativeAgentDispatchOutcome> => {
      if (
        projectionRef.current === null &&
        (establishingSessionRef.current > 0 || establishmentFailureRef.current)
      ) {
        return { outcome: "rejected", error: "The agent session is still connecting" };
      }
      const text = nativeSubmissionText(prompt, options.command);
      if (!text.trim()) return { outcome: "rejected", error: "Prompt must not be blank" };
      const pending = pendingDispatchRef.current;
      const requestId =
        options.requestId ?? (pending?.prompt === text ? pending.requestId : crypto.randomUUID());
      pendingDispatchRef.current = { prompt: text, requestId };
      beginProjectionMutation();
      beginDispatching();
      let refreshingAfterOutcome = false;
      try {
        const outcome = await backendForScope(scope).dispatchNativeAgentIntent({
          ...identity,
          origin: "interactive-native",
          interactionPolicy: INTERACTIVE_AGENT_INTERACTION_POLICY,
          title:
            platform === "cursor"
              ? "Cursor Agent"
              : platform === "grok"
                ? "Grok Build"
                : platform === "antigravity"
                  ? "Antigravity"
                  : "Agent Session",
          prompt: text,
          requestId,
          ...(options.failureSessionId ? { failureSessionId: options.failureSessionId } : {}),
          model: options.model,
          reasoningEffort: options.reasoningEffort,
          mode: options.mode,
          fastMode: options.fastMode,
          subAgent: options.subAgent,
          executionAgent: options.executionAgent,
          includeLocalSettings: options.includeLocalSettings,
          promptSuggestions: options.promptSuggestions,
          attachments: options.attachments,
          ...(options.command ? { command: options.command } : {}),
        });
        if (outcome.outcome !== "unknown") pendingDispatchRef.current = null;
        if (outcome.outcome === "accepted" && outcome.deliveredAs === "queued") {
          // The provider hasn't started this turn. Read back the queue just
          // like enqueue does, without treating a failed read as a lost send.
          await refresh().catch(() => undefined);
          return outcome;
        }
        if (outcome.outcome === "accepted") {
          projectionStore.getState().clearTurnStopped(sessionKey);
        }
        /*
         * An accepted prompt is the caller's answer, so it returns now
         * (UI-performance item 2001, FB-1): the composer is released when the
         * dispatch is known, not after the read that follows it. That read
         * still counts as dispatching, so nothing else is sent before it shows
         * the turn. Any other outcome is settled by that read (a parked
         * dispatch's card, a failure), so it is awaited as before.
         */
        if (outcome.outcome === "accepted") {
          refreshingAfterOutcome = true;
          void refresh()
            .catch(() => undefined)
            .finally(endDispatching);
          return outcome;
        }
        await refresh();
        return outcome;
      } catch (error) {
        if (options.failureSessionId && incompatibility(error)?.code === "unsupported-field") {
          pendingDispatchRef.current = null;
          return {
            outcome: "rejected",
            error: "This machine needs an update before it can retry a failed turn.",
          };
        }
        // Keep the stable request id. If the transport failed after acceptance,
        // an explicit retry is deduplicated by the backend/provider journal.
        await refresh();
        return {
          outcome: "unknown",
          requestId,
          // The RPC itself failed, so the backend never opened its at-most-once
          // window and no recoverable record can exist for this request id.
          // Marking it lets the renderer surface the failure instead of leaving
          // the optimistic prompt looking delivered with no feedback at all.
          origin: "transport",
          error: error instanceof Error ? error.message : String(error),
        };
      } finally {
        if (!refreshingAfterOutcome) endDispatching();
      }
    },
    [
      scope,
      beginDispatching,
      beginProjectionMutation,
      endDispatching,
      identity,
      platform,
      refresh,
      sessionKey,
      projectionStore,
    ],
  );

  const stop = useCallback(async () => {
    const operationEpoch = beginProjectionMutation();
    const stoppedSessionId = projectionRef.current?.sessionId;
    const next = await backendForScope(scope).stopNativeAgentSession<TMessage>(identity);
    if (operationEpoch === projectionOperationEpochRef.current) applyMutationProjection(next);
    if (stoppedSessionId) {
      projectionStore.getState().markTurnStopped(sessionKey, stoppedSessionId);
    }
    return next;
  }, [
    scope,
    applyMutationProjection,
    beginProjectionMutation,
    identity,
    sessionKey,
    projectionStore,
  ]);

  const stopBackgroundTask = useCallback(
    async (taskId: string) => {
      const operationEpoch = beginProjectionMutation();
      const next = await backendForScope(scope).stopNativeAgentBackgroundTask<TMessage>({
        ...identity,
        taskId,
      });
      if (operationEpoch === projectionOperationEpochRef.current) applyMutationProjection(next);
      return next;
    },
    [scope, applyMutationProjection, beginProjectionMutation, identity],
  );

  const dismissSuggestedPrompt = useCallback(async () => {
    const operationEpoch = beginProjectionMutation();
    const next = await backendForScope(scope).dismissNativeAgentSuggestedPrompt<TMessage>(identity);
    if (operationEpoch === projectionOperationEpochRef.current) applyMutationProjection(next);
    return next;
  }, [scope, applyMutationProjection, beginProjectionMutation, identity]);

  const updateControls = useCallback(
    async (update: NativeAgentControlUpdate, expectedModelId?: string) => {
      if (expectedModelId !== undefined) {
        const composer = projectionRef.current?.composer;
        const currentModel = withResolvedNativeComposerModel(
          composer?.models ?? [],
          composer?.selectedModelId,
          platform,
        ).selectedModel;
        if (currentModel?.id !== expectedModelId) {
          throw new Error("The model selection changed. Choose a reasoning level again.");
        }
      }
      const operationEpoch = beginProjectionMutation();
      const next = await backendForScope(scope).updateNativeAgentControls<TMessage>({
        ...identity,
        update,
      });
      const current = operationEpoch === projectionOperationEpochRef.current;
      if (current && next?.composer) {
        // A poll that began during the write can still be holding the old settings.
        refreshSequenceRef.current += 1;
        return applyMutationProjection(next);
      }
      if (current && !next) {
        applyMutationProjection(null);
        throw new UnconfirmedComposerControlsError();
      }

      // A newer mutation can fence out the full reply even though the settings
      // write succeeded. Read fresh state before releasing any waiting send.
      const reconciliationEpoch = beginProjectionMutation();
      const state = await backendForScope(scope)
        .getNativeAgentSessionStateUpdate({
          ...identity,
          viewVersion: 1,
          forceSnapshot: true,
          freshSource: true,
        })
        .catch(() => null);
      if (reconciliationEpoch === projectionOperationEpochRef.current) {
        if (
          state?.status === "snapshot" &&
          state.value.composer &&
          state.value.identity.providerSessionId === (next?.sessionId ?? "")
        ) {
          const confirmed = applyProgressiveState(state.value, state.token);
          if (confirmed) return confirmed;
        }
        markSessionStateAvailability("unavailable");
        setSessionStateRefreshing(false);
      }
      throw new UnconfirmedComposerControlsError();
    },
    [
      scope,
      applyMutationProjection,
      applyProgressiveState,
      beginProjectionMutation,
      identity,
      markSessionStateAvailability,
      platform,
      setSessionStateRefreshing,
    ],
  );

  useEffect(() => {
    if (!matchingSharedProjection || matchingSharedProjection === projectionRef.current) return;
    const current = projectionRef.current;
    if (
      current &&
      current.generation === matchingSharedProjection.generation &&
      matchingSharedProjection.revision < current.revision
    )
      return;
    projectionRef.current = matchingSharedProjection;
    setRuntimeProjection(matchingSharedProjection);
  }, [matchingSharedProjection]);

  const resolveInteraction = useCallback(
    async (
      interactionId: string,
      resolution: AgentInteractionResolution,
    ): Promise<AgentInteractionApplyOutcome> => {
      const outcome = await backendForScope(scope).resolveNativeAgentInteraction({
        ...identity,
        interactionId,
        resolution,
      });
      // The backend has answered, so the card is released now (FB-10f). The
      // refresh that drops it runs behind; it settles its own failures.
      void refresh();
      return outcome;
    },
    [scope, identity, refresh],
  );

  const dismissAsyncQuestion = useCallback(
    async (providerSessionId: string, itemId: string) => {
      await backendForScope(scope).dismissNativeAsyncQuestion({
        ...identity,
        providerSessionId,
        itemId,
      });
      await refresh();
    },
    [scope, identity, refresh],
  );

  // A pause moves the deadline where the agent enforces it; the refresh brings
  // the moved deadline back, so every client shows the same state.
  const holdInteraction = useCallback(
    async (interactionId: string, held: boolean): Promise<AgentInteractionApplyOutcome> => {
      const outcome = await backendForScope(scope).holdNativeAgentInteraction({
        ...identity,
        interactionId,
        held,
      });
      await refresh();
      return outcome;
    },
    [scope, identity, refresh],
  );

  // "Approve and remember" (todo 0723 (retired)): one approval, then the rule is saved
  // by the backend. The refresh drops the answered card.
  const approveInteractionAndRemember = useCallback(
    async (
      interactionId: string,
      choice: PermissionRuleChoiceInput,
    ): Promise<AgentInteractionApplyOutcome> => {
      const { outcome, ruleSaveWarning } = await backendForScope(
        scope,
      ).approveNativeAgentInteractionAndRemember({
        ...identity,
        interactionId,
        ...choice,
      });
      if (ruleSaveWarning) toast.warning(ruleSaveWarning);
      void refresh();
      return outcome;
    },
    [scope, identity, refresh],
  );

  const queueKey = useMemo(() => `${platform}\0${sessionKey}`, [platform, sessionKey]);
  const enqueue = useCallback(
    async (prompt: string, options: NativeAgentSendOptions = {}) => {
      const text = nativeSubmissionText(prompt, options.command);
      if (!text.trim()) throw new Error("Prompt must not be blank");
      await backendForScope(scope).enqueuePromptQueueMessage(queueKey, environmentId, {
        id: options.requestId ?? crypto.randomUUID(),
        text,
        ...(options.asyncQuestionSelections
          ? { asyncQuestionSelections: options.asyncQuestionSelections }
          : {}),
        ...(options.asyncQuestionAttempt
          ? { asyncQuestionAttempt: options.asyncQuestionAttempt }
          : {}),
        ...(options.model ? { model: options.model } : {}),
        ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
        ...(options.mode ? { mode: options.mode } : {}),
        ...(options.fastMode === undefined ? {} : { fastMode: options.fastMode }),
        ...(options.subAgent ? { agent: options.subAgent } : {}),
        ...(options.executionAgent ? { executionAgent: options.executionAgent } : {}),
        ...(options.includeLocalSettings === undefined
          ? {}
          : { includeLocalSettings: options.includeLocalSettings }),
        ...(options.promptSuggestions === undefined
          ? {}
          : { promptSuggestions: options.promptSuggestions }),
        ...(options.attachments?.length ? { attachments: options.attachments } : {}),
        // Revalidated by the backend at dequeue, never rebound by name.
        ...(options.command ? { command: options.command } : {}),
        // A coordinator records the user's zone from the prompt the user sent.
        clientTimeZone: hostTimeZone(),
        // A plan this prompt leads to is the person's to answer, not a coordinator's.
        fromPerson: true,
      });
      return refresh();
    },
    [scope, environmentId, queueKey, refresh],
  );
  const removeQueued = useCallback(
    async (messageId: string) => {
      await backendForScope(scope).removePromptQueueMessage(queueKey, environmentId, messageId);
      return refresh();
    },
    [scope, environmentId, queueKey, refresh],
  );
  // Ownership and recovery live in the backend; a lost renderer response must
  // never restore a possibly delivered prompt or abandon its durable source.
  const steerQueued = useCallback(
    async (
      messageId: string,
      options?: { interrupt?: boolean },
    ): Promise<NativeAgentSessionActionOutcome | null> => {
      try {
        return await backendForScope(scope).steerNativeAgentQueuedPrompt({
          ...identity,
          messageId,
          ...(options?.interrupt ? { interrupt: true } : {}),
        });
      } finally {
        await refresh();
      }
    },
    [scope, identity, refresh],
  );
  /** "Interrupt and send" for a message already waiting; `requestId` is its steer's. */
  const interruptWaitingSteer = useCallback(
    async (requestId: string): Promise<NativeAgentSessionActionOutcome | null> => {
      try {
        return await backendForScope(scope).interruptNativeAgentWaitingSteer({
          ...identity,
          requestId,
        });
      } finally {
        // The answer stands on its own; a failed refresh must not replace it.
        await refresh().catch(() => undefined);
      }
    },
    [scope, identity, refresh],
  );
  const moveQueued = useCallback(
    async (messageId: string, direction: "up" | "down") => {
      await backendForScope(scope).movePromptQueueMessage(
        queueKey,
        environmentId,
        messageId,
        direction,
      );
      return refresh();
    },
    [scope, environmentId, queueKey, refresh],
  );
  // In-place edits (`@/lib/prompt-queue-edit`): the backend holds the item
  // back from delivery while the lease stands.
  const beginQueuedEdit = useCallback(
    async (messageId: string, options: { takeOver?: boolean } = {}) => {
      try {
        return await backendForScope(scope).beginPromptQueueMessageEdit({
          queueKey,
          environmentId,
          messageId,
          ...(options.takeOver ? { takeOver: true } : {}),
        });
      } finally {
        await refresh().catch(() => undefined);
      }
    },
    [scope, environmentId, queueKey, refresh],
  );
  const renewQueuedEdit = useCallback(
    (messageId: string, leaseId: string) =>
      backendForScope(scope).renewPromptQueueMessageEdit({
        queueKey,
        environmentId,
        messageId,
        leaseId,
      }),
    [scope, environmentId, queueKey],
  );
  const finishQueuedEdit = useCallback(
    async (messageId: string, leaseId: string, finish: PromptQueueEditFinish) => {
      try {
        return await backendForScope(scope).finishPromptQueueMessageEdit({
          queueKey,
          environmentId,
          messageId,
          leaseId,
          ...finish,
        });
      } finally {
        await refresh().catch(() => undefined);
      }
    },
    [scope, environmentId, queueKey, refresh],
  );
  /**
   * `blocked` is the failure the user is looking at. Its identity goes with the
   * Retry so the backend ignores it if another failure has replaced that one.
   */
  const retryQueue = useCallback(
    async (blocked?: { requestId?: string; messageFingerprint?: string }) => {
      await backendForScope(scope).retryPromptQueueDispatch(
        queueKey,
        blocked?.requestId && blocked.messageFingerprint
          ? { requestId: blocked.requestId, messageFingerprint: blocked.messageFingerprint }
          : undefined,
      );
      return refresh();
    },
    [scope, queueKey, refresh],
  );
  // A lost recovery response can mean the backend already cleared the request.
  // Always read fresh state, even on failure. Never replay a mutation here or
  // infer delivery from the record disappearing. Transcript hydration can finish
  // independently of the state that releases the composer.
  const recoverDispatch = useCallback(
    async <T>(
      requestId: string,
      action: () => Promise<T>,
    ): Promise<NativeAgentDispatchRecovery<T>> => {
      beginProjectionMutation();
      beginDispatching();
      let result:
        | { status: "answered"; value: T }
        | { status: "failed"; error: unknown }
        | { status: "changed" };
      try {
        // Only act on the request shown when the user made their choice.
        result =
          projectionRef.current?.recoverableDispatch?.requestId === requestId
            ? { status: "answered", value: await action() }
            : { status: "changed" };
      } catch (error) {
        result = { status: "failed", error };
      }
      try {
        const state = Promise.withResolvers<void>();
        await Promise.race([
          state.promise,
          refresh({ manual: true, freshState: true, onStateSettled: state.resolve }),
        ]);
      } catch {
        // A failed read reports itself through session state availability.
      } finally {
        endDispatching();
      }
      // Only an authoritative read can say the request no longer blocks the
      // session. A failed read leaves it pending, whatever the transcript shows.
      const released =
        sessionStateAvailabilityRef.current === "current" &&
        projectionRef.current?.recoverableDispatch?.requestId !== requestId;
      return { ...result, released };
    },
    [beginDispatching, beginProjectionMutation, endDispatching, refresh],
  );
  /**
   * Whether this tab's provider session was established (adopted or created)
   * and nothing has since failed it, so a failed read can be retried as a read.
   */
  const sessionEstablished = useCallback(
    () =>
      isInitializedRef.current &&
      !establishmentFailureRef.current &&
      establishingSessionRef.current === 0,
    [],
  );

  const retryRecoverableDispatch = useCallback(
    (requestId: string) =>
      recoverDispatch(requestId, async () => {
        const outcome = await backendForScope(scope).retryNativeAgentDispatch({
          ...identity,
          requestId,
        });
        if (outcome.outcome !== "unknown") pendingDispatchRef.current = null;
        return outcome;
      }),
    [scope, identity, recoverDispatch],
  );
  // Discard releases the session without re-sending a prompt that may have run.
  const discardRecoverableDispatch = useCallback(
    (requestId: string) =>
      recoverDispatch(requestId, async () => {
        const outcome = await backendForScope(scope).discardNativeAgentDispatch({
          ...identity,
          requestId,
        });
        pendingDispatchRef.current = null;
        return outcome;
      }),
    [scope, identity, recoverDispatch],
  );
  const listResumable = useCallback(
    (options?: { includeArchived?: boolean }) =>
      backendForScope(scope).listNativeAgentResumableSessions({ ...identity, ...options }),
    [scope, identity],
  );
  const setResumableArchived = useCallback(
    async (resumableSessionId: string, archived: boolean) => {
      await backendForScope(scope).setNativeAgentResumableSessionArchived({
        ...identity,
        resumableSessionId,
        archived,
      });
    },
    [scope, identity],
  );
  const resume = useCallback(
    async (providerSessionId: string, controls?: NativeAgentControlUpdate) => {
      // An explicit resume supersedes a session an earlier establishment
      // followed in this tab's place; its views are this session's own.
      replacedProviderSessionRef.current = null;
      const operationEpoch = beginProjectionMutation();
      const next = await backendForScope(scope).resumeNativeAgentSession<TMessage>({
        ...identity,
        providerSessionId,
        controls,
      });
      if (operationEpoch === projectionOperationEpochRef.current) applyMutationProjection(next);
      return next;
    },
    [scope, applyMutationProjection, beginProjectionMutation, identity],
  );
  const fork = useCallback(
    (messageId?: string) =>
      backendForScope(scope).forkNativeAgentSession({ ...identity, messageId }),
    [scope, identity],
  );
  const performAction = useCallback(
    async (action: NativeAgentSessionAction) => {
      const outcome = await backendForScope(scope).performNativeAgentSessionAction({
        ...identity,
        action,
      });
      await refresh();
      return outcome;
    },
    [scope, identity, refresh],
  );
  const refreshModels = useCallback(async () => {
    const operationEpoch = beginProjectionMutation();
    const next = await backendForScope(scope).refreshNativeAgentModels<TMessage>(identity);
    if (operationEpoch === projectionOperationEpochRef.current) applyMutationProjection(next);
    return next;
  }, [scope, applyMutationProjection, beginProjectionMutation, identity]);
  /**
   * Ask the backend to re-read (or reload) this session's command list.
   * The outcome says what actually happened; the projection carries the
   * resulting catalogue state, so the menu renders from authority.
   */
  const refreshCommands = useCallback(async () => {
    const operationEpoch = beginProjectionMutation();
    const result = await backendForScope(scope).refreshNativeAgentCommands<TMessage>(identity);
    if (operationEpoch === projectionOperationEpochRef.current && result.projection) {
      applyMutationProjection(result.projection);
    }
    return result;
  }, [scope, applyMutationProjection, beginProjectionMutation, identity]);
  const loadToolDetails = useCallback(
    (detailRef: string, thumbnail?: boolean): Promise<NativeAgentToolDetails> =>
      backendForScope(scope).getNativeAgentToolDetails({
        ...identity,
        detailRef,
        ...(thumbnail ? { thumbnail } : {}),
      }),
    [scope, identity],
  );
  /** What an expanded running tool row reads its bounded output tail through. */
  const toolOutputTail = useMemo<ToolOutputTailSource>(
    () => ({
      scope,
      active: enabled && isActive,
      ...identity,
      read: (input) => backendForScope(scope).getNativeAgentToolOutput(input),
    }),
    [enabled, identity, isActive, scope],
  );
  /**
   * Page older rows in behind the cursor this tab holds, then reconcile.
   *
   * Every cursor is a direct one a view named (or a page continued), so a
   * page reads only its own range from the provider. Without a cursor there is
   * nothing older to load: the click retires the control (0232 task 4).
   *
   * `automatic` is a page nobody clicked for (the tab opening, the reader
   * scrolling near the top). It is served from the same cursor, and resolves
   * null without reading anything when there is none.
   */
  const canLoadEarlierAutomatically = useCallback(() => Boolean(historyCursorRef.current), []);
  /** Rows from before the live tail are held, retained across remounts (network-bytes 2007). */
  const hasRetainedHistory = useCallback(() => historyMessagesRef.current.length > 0, []);
  const loadEarlierMessages = useCallback(
    async function loadEarlierMessagesPage(options?: {
      automatic?: boolean;
    }): Promise<NativeAgentSessionProjection<TMessage> | null> {
      if (options?.automatic && !canLoadEarlierAutomatically()) return null;
      const requestedOperationEpoch = projectionOperationEpochRef.current;
      await requireNativeAgentProgressiveSync(scope);
      if (requestedOperationEpoch !== projectionOperationEpochRef.current) {
        return projectionRef.current;
      }
      if (!sameHistoryPageSession(syncLiveProjectionRef.current, projectionRef.current)) {
        return projectionRef.current;
      }
      const before = historyCursorRef.current;
      if (!before) {
        if (historyUnpageableRef.current || historyPageStateRef.current?.unavailable) {
          return projectionRef.current;
        }
        // Nothing names an older page, and no other read can restore the
        // omitted content, so retire the control on this transcript instead of
        // leaving a repeatable no-op on screen.
        return retireLoadEarlierControl({ sticky: true });
      }
      /*
       * Free room from inactive identities first, then ask for a page that
       * fits what is left. Bounding the request is what keeps acceptance
       * all-or-nothing: a page trimmed on arrival would strand its older half
       * behind a cursor only the server can mint.
       */
      evictNativeAgentHistoryCaches(
        sessionKey,
        retainedHistoryBytes(historyMessagesRef.current),
        nativeAgentHistoryBudgetBytes(scope),
        scope,
      );
      const budget = historyRequestBudget();
      if (budget.messages <= 0 || budget.bytes < (historyPageStateRef.current?.minimumBytes ?? 1)) {
        return retireLoadEarlierControl();
      }
      /*
       * The page's own request identity. It deliberately leaves
       * `refreshSequenceRef` alone: a tail read already in flight still
       * answers for the current tail, and the page merges into whichever tail
       * is current when it lands, so neither has to cancel the other.
       */
      const currentFence = (): HistoryPageFence => ({
        sequence: historyPageSequenceRef.current,
        operationEpoch: projectionOperationEpochRef.current,
        session: historyPageSession(syncLiveProjectionRef.current),
        historyEpoch: historyEpochRef.current,
        cursor: historyCursorRef.current,
      });
      historyPageSequenceRef.current += 1;
      const requestedFence = currentFence();
      const rowIdentity = (message: TMessage): unknown => (message as { id?: unknown }).id;
      // The held rows as this page found them. A poll that lands while the page
      // is in flight can revise one of them (`revisedMessages`); that copy is
      // newer than the page's, which was read before it.
      const heldAtStart = new Map(
        historyMessagesRef.current.map((message) => [rowIdentity(message), message]),
      );
      const page = await backendForScope(scope).getNativeAgentMessagePage<TMessage>({
        ...identity,
        syncVersion: 1,
        before,
        limit: Math.min(budget.messages, HISTORY_PAGE_MAX_MESSAGES),
        targetBytes: budget.bytes,
      });
      /*
       * A mutation that landed while the page was in flight owns the transcript
       * now, and a later page supersedes this one. Installing it would merge
       * history into a live tail it no longer describes. Nor may it land on
       * another session generation, or on a history a read found rewritten.
       *
       * A poll that landed meanwhile does not retire the page. The page is
       * merged below into whatever live tail is current, and a poll keeps the
       * paging state while the history it describes stands; when it does not
       * (a rotated epoch, a new generation, a collapse to the live tail), the
       * poll replaced the epoch, session or cursor this page was fetched
       * against, and that is what fences it (`checkHistoryPageFence`).
       * Retiring the page on every poll lost each page slower than the
       * 500–1500 ms cadence, so on a busy host a click on "Load earlier
       * messages" did nothing and automatic paging stalled (flakes 0483, 1602).
       */
      const syncLive = syncLiveProjectionRef.current;
      const current = projectionRef.current;
      if (
        !current ||
        checkHistoryPageFence(requestedFence, currentFence()) !== "current" ||
        !sameHistoryPageSession(syncLive, current)
      ) {
        return projectionRef.current;
      }
      const token = syncTokenRef.current;
      /*
       * `historyEpochRef` is the epoch of the view that named this cursor, and
       * a direct page answers with it, so a mismatch means the history this
       * cursor described has been rewritten. The token is deliberately not
       * required: a progressive tail pages without ever holding one.
       */
      if (page.historyEpoch !== historyEpochRef.current || !syncLive) {
        resetSyncState();
        await refresh({ manual: true });
        return projectionRef.current;
      }
      const live = {
        ...current,
        messages: syncLive.messages,
        messageWindow: syncLive.messageWindow,
      };
      const pageMessageId = (message: TMessage): unknown => (message as { id?: unknown }).id;
      const liveIds = new Set(live.messages.map(pageMessageId));
      const held = new Map(
        historyMessagesRef.current.map((message) => [pageMessageId(message), message]),
      );
      /*
       * Holding a row's id is not holding the row. A retained copy is
       * whatever this tab last saw before the row left the live tail: a
       * part-trimmed head, or a launch row whose tasks have since settled.
       * Dropping the page's copy as a duplicate froze that copy for good,
       * so lay it over the held one exactly as a live head is laid over
       * its local copy — whichever carries more of the row wins. The live
       * tail itself stays authoritative for the rows it covers.
       */
      let remainingBytes = historyRequestBudget().bytes;
      const refreshed = new Map<unknown, TMessage>();
      const newMessages: TMessage[] = [];
      for (const message of page.messages) {
        const id = pageMessageId(message);
        if (liveIds.has(id)) continue;
        const heldCopy = held.get(id);
        if (heldCopy === undefined) {
          newMessages.push(message);
          continue;
        }
        // Revised (or first held) while the page was in flight: the held copy
        // is the newer one, as `reconcileHeldHistory` also rules.
        if (heldAtStart.get(id) !== heldCopy) continue;
        const merged = preferCompleteLiveHead([heldCopy], [message]).messages[0]!;
        if (merged !== heldCopy && JSON.stringify(merged) !== JSON.stringify(heldCopy)) {
          const growth = encodedValueBytes(merged) - encodedValueBytes(heldCopy);
          if (growth <= remainingBytes) {
            refreshed.set(id, merged);
            remainingBytes -= growth;
          }
        }
      }
      /*
       * A direct cursor adopted after messages aged out of the live tail
       * points at the tail's head, so its first pages can hold only rows
       * this client kept on screen. Step past them instead of spending a
       * click on a page that shows nothing; bounded by what the client can
       * retain, so it cannot loop.
       */
      if (
        newMessages.length === 0 &&
        refreshed.size === 0 &&
        !page.rowsTrimmed &&
        page.nextCursor &&
        page.nextCursor !== before &&
        duplicatePageSkipsRef.current < MAX_DUPLICATE_PAGE_SKIPS
      ) {
        duplicatePageSkipsRef.current += 1;
        historyCursorRef.current = page.nextCursor;
        return loadEarlierMessagesPage();
      }
      duplicatePageSkipsRef.current = 0;
      const retained = historyMessagesRef.current.map(
        (message) => refreshed.get(pageMessageId(message)) ?? message,
      );
      const accepted: TMessage[] = [];
      const messageBudget = Math.max(0, CLIENT_HISTORY_MAX_MESSAGES - live.messages.length);
      let minimumBytes: number | undefined;
      if (retained.length === 0) remainingBytes -= 1; // The retained array adds its second bracket.
      for (let index = newMessages.length - 1; index >= 0; index -= 1) {
        const message = newMessages[index]!;
        const bytes = encodedValueBytes(message) + 1;
        if (accepted.length + retained.length >= messageBudget || bytes > remainingBytes) {
          minimumBytes = bytes + (retained.length === 0 && accepted.length === 0 ? 1 : 0);
          break;
        }
        accepted.unshift(message);
        remainingBytes -= bytes;
      }
      const acceptedWholePage = accepted.length === newMessages.length;
      const trimmedRowIds = new Set(historyPageStateRef.current?.trimmedRowIds);
      for (const row of [...accepted, ...refreshed.values()]) {
        const id = pageMessageId(row);
        if (typeof id !== "string") continue;
        if (page.rowsTrimmed) trimmedRowIds.add(id);
        else trimmedRowIds.delete(id);
      }
      const complete = acceptedWholePage && page.complete;
      /*
       * A partially accepted page keeps the cursor it was fetched with.
       * Advancing to `nextCursor` would acknowledge messages that were never
       * retained, and clearing the cursor entirely — the previous behaviour —
       * made them unreachable until the history epoch rotated.
       */
      const plan = planSyncMaterialization({
        live,
        ...(token ? { token } : {}),
        historyEpoch: page.historyEpoch,
        historyComplete: complete,
        retained: {
          messages: [...accepted, ...retained],
          ...(acceptedWholePage
            ? page.nextCursor
              ? { cursor: page.nextCursor }
              : {}
            : { cursor: before }),
          complete,
          pageState: {
            ...(acceptedWholePage && !page.nextCursor && !page.complete
              ? { unavailable: true }
              : {}),
            ...(minimumBytes !== undefined ? { minimumBytes } : {}),
            ...(trimmedRowIds.size > 0 ? { trimmedRowIds } : {}),
          },
        },
      });
      const projection = commitSyncMaterialization(plan);
      const opening = visit(scope.nodeId, identity.environmentId);
      const pane = opening?.panes.get(tabId);
      if (options?.automatic && opening && pane) pane.historyMs ??= opening.elapsed();
      return projection;
    },
    [
      scope,
      tabId,
      canLoadEarlierAutomatically,
      commitSyncMaterialization,
      historyRequestBudget,
      identity,
      planSyncMaterialization,
      refresh,
      resetSyncState,
      retireLoadEarlierControl,
      sessionKey,
    ],
  );

  /**
   * Re-read the rows held before the live tail and replace the copies that
   * changed, without taking anything off screen.
   *
   * Walks back from the tail's own cursor until every held row was seen. A poll
   * landing meanwhile keeps authority over any held copy it revises. The walk
   * replaces only unchanged held copies outside the live tail. The debt is settled
   * only if the token did not move during the walk; otherwise, and after a
   * failed read, the rows stay as they are and the next interval tries again.
   */
  const reconcileHeldHistory = useCallback(async () => {
    const view = lastTranscriptViewRef.current;
    const held = projectionRef.current?.messages;
    if (heldHistoryReconcileRunRef.current || !view?.historyCursor || !held) return;
    if (progressiveTranscriptTokenRef.current === undefined) return;
    // An owed remount requests a fresh snapshot before walking. Its temporary
    // delta base includes held rows, so it cannot yet identify the live tail.
    const run = { superseded: false };
    heldHistoryReconcileRunRef.current = run;
    heldHistoryReconcileStartedAtRef.current = Date.now();
    const operationEpoch = projectionOperationEpochRef.current;
    const stillCurrent = () =>
      backgroundRefreshEnabledRef.current &&
      heldHistoryReconcileRunRef.current === run &&
      !run.superseded &&
      operationEpoch === projectionOperationEpochRef.current &&
      sameProgressiveIdentity(progressiveIdentityRef.current, view.identity) &&
      lastTranscriptViewRef.current !== null &&
      sameProgressiveIdentity(lastTranscriptViewRef.current.identity, view.identity) &&
      lastTranscriptViewRef.current.historyEpoch === view.historyEpoch;
    const rowId = (message: TMessage): unknown => (message as { id?: unknown })?.id;
    const liveIds = new Set(view.messages.map(rowId));
    const heldAtStart = new Map(held.map((message) => [rowId(message), message]));
    const unseen = new Set(held.map(rowId).filter((id) => !liveIds.has(id)));
    const fresh = new Map<string, TMessage>();
    const visited = new Set<string>();
    let freshBytes = 0;
    let overflow = false;
    try {
      let before: string | undefined = view.historyCursor;
      // A byte-limited page may contain only one row. The held contiguous
      // prefix bounds the walk by rows, rather than assuming 200 per page.
      for (let pages = 0; before && unseen.size > 0 && pages <= held.length; pages++) {
        if (visited.has(before)) break;
        visited.add(before);
        const page: NativeAgentMessagePage<TMessage> = await backendForScope(
          scope,
        ).getNativeAgentMessagePage<TMessage>({
          ...identity,
          syncVersion: 1,
          before,
          limit: HISTORY_PAGE_MAX_MESSAGES,
          targetBytes: CLIENT_HISTORY_MAX_BYTES,
        });
        if (!stillCurrent() || page.historyEpoch !== view.historyEpoch) return;
        for (const message of page.messages) {
          const id = rowId(message);
          if (typeof id !== "string" || !unseen.delete(id)) continue;
          // A truncated page cannot prove which leading parts were removed.
          // Preserve the held copy instead of replacing it with a content tail.
          if (page.truncated) continue;
          freshBytes += encodedValueBytes(message) + 1;
          if (freshBytes > CLIENT_HISTORY_MAX_BYTES) {
            overflow = true;
            break;
          }
          fresh.set(id, message);
        }
        before = page.nextCursor;
        if (overflow) break;
      }
      const current = projectionRef.current;
      const latest = lastTranscriptViewRef.current;
      if (!current || !latest || !stillCurrent()) return;
      const latestLiveIds = new Set(latest.messages.map(rowId));
      const skip = new Set(
        current.messages
          .filter(
            (message) =>
              latestLiveIds.has(rowId(message)) || heldAtStart.get(rowId(message)) !== message,
          )
          .map(rowId)
          .filter((id): id is string => typeof id === "string"),
      );
      // A delivered revision or a page installed during this walk owns its
      // newer copy, even if the reconciliation token stayed unchanged.
      const retained = overflow ? [] : withRevisedMessages(historyMessagesRef.current, fresh, skip);
      const plan = planSyncMaterialization({
        live: {
          ...current,
          messages: current.messages.filter((message) => latestLiveIds.has(rowId(message))),
          messageWindow: syncLiveProjectionRef.current?.messageWindow,
        },
        token: syncTokenRef.current,
        historyEpoch: historyEpochRef.current,
        historyComplete: historyCompleteRef.current,
        retained: {
          messages: retained,
          cursor: overflow ? historyBoundaryCursorRef.current : historyCursorRef.current,
          complete: !overflow && historyCompleteRef.current,
          pageState: overflow ? undefined : historyPageStateRef.current,
        },
      });
      commitSyncMaterialization(plan);
      const settled =
        (plan.historyMessages.length === 0 || !before || unseen.size === 0) &&
        latest.historyReconciliationToken === view.historyReconciliationToken;
      if (settled) {
        heldHistoryReconcileOwedRef.current = false;
        updateProgressiveCache({ heldHistoryReconcileOwed: false });
      }
    } catch {
      // Owed still; the next interval reads again.
    } finally {
      if (heldHistoryReconcileRunRef.current === run) {
        heldHistoryReconcileRunRef.current = null;
        if (heldHistoryReconcileOwedRef.current) {
          setHeldHistoryReconcileSignal((signal) => signal + 1);
        }
      }
    }
  }, [scope, commitSyncMaterialization, identity, planSyncMaterialization, updateProgressiveCache]);

  useEffect(() => {
    if (!enabled || !isActive || !heldHistoryReconcileOwedRef.current) return;
    const timer = setTimeout(
      () => void reconcileHeldHistory(),
      Math.max(
        0,
        heldHistoryReconcileStartedAtRef.current + HELD_HISTORY_RECONCILE_INTERVAL_MS - Date.now(),
      ),
    );
    return () => clearTimeout(timer);
  }, [enabled, heldHistoryReconcileSignal, isActive, reconcileHeldHistory]);

  // A walk begun for a hidden, replaced or unmounted view must not install rows
  // over what its successor has since read.
  useEffect(
    () => () => {
      heldHistoryReconcileRunRef.current = null;
    },
    [enabled, isActive, reconcileHeldHistory],
  );

  return {
    sessionKey,
    projection: effectiveProjection,
    runtimeProjection: effectiveProjection,
    // A state-only snapshot has no transcript yet. Keep the tail in place
    // until its own replacement arrives, whichever read answers first.
    transcriptPreview:
      savedPreview?.scope === scope &&
      enabled &&
      isActive &&
      savedPreview.identity.logicalSessionKey === sessionKey &&
      savedPreview.identity.platform === platform &&
      savedPreview.identity.providerSessionId === initialProviderSessionId &&
      (!effectiveProjection || effectiveProjection.sessionId === initialProviderSessionId) &&
      !effectiveProjection?.messages.length &&
      transcriptAvailability === "unavailable"
        ? savedPreview.messages
        : null,
    runtimeError,
    resumeSessionReplacement,
    isRefreshing,
    hasCompletedRead,
    transcriptAvailability,
    transcriptRefreshing,
    transcriptWidening,
    transcriptError,
    unreadResultPending:
      unreadActivityAt !== undefined &&
      unreadRead?.activityAt !== unreadActivityAt &&
      unreadTranscriptSettledAt !== unreadActivityAt,
    transcriptHistoryStalled,
    freshTabSessionId,
    unreadRead,
    sessionStateAvailability,
    sessionStateRefreshing,
    pushRecovering: pushSubscriptionState === "recovering",
    sessionStateError,
    isDispatching,
    refresh,
    connect,
    sessionEstablished,
    send,
    stop,
    stopBackgroundTask,
    dismissSuggestedPrompt,
    updateControls,
    resolveInteraction,
    dismissAsyncQuestion,
    holdInteraction,
    approveInteractionAndRemember,
    enqueue,
    removeQueued,
    steerQueued,
    interruptWaitingSteer,
    moveQueued,
    beginQueuedEdit,
    renewQueuedEdit,
    finishQueuedEdit,
    retryQueue,
    retryRecoverableDispatch,
    discardRecoverableDispatch,
    listResumable,
    setResumableArchived,
    resume,
    fork,
    performAction,
    refreshModels,
    refreshCommands,
    loadToolDetails,
    toolOutputTail,
    loadEarlierMessages,
    canLoadEarlierAutomatically,
    hasRetainedHistory,
    initialLaunchOptionsRef,
    initialLaunchOptionsPendingRef,
    acknowledgeInitialLaunchOptions,
    isInitializedRef,
    lastInitTimeRef,
    forkInFlightRef,
  };
}
