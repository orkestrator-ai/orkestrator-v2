import {
  createContext,
  useContext,
  useEffect,
  useState,
  type ComponentType,
  type ReactNode,
} from "react";
import { MarkdownLink } from "@/components/chat/MessageMarkdown";
import { type Components } from "react-markdown";
import {
  type NativeAgentActivityPart,
  type NativeBackgroundTask,
  type NativeMessage as NativeMessageType,
  type NativeMessagePart,
} from "@/lib/chat/native-message-types";
import type { AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import type { StructuredReviewReport } from "@orkestrator/protocol/structured-review";
import type {
  NativeAgentAsyncQuestionResponse,
  NativeAsyncQuestionSelections,
  NativeAgentToolDetails,
} from "@orkestrator/protocol/native-agent";
import { useMessagePartExpansion } from "@/lib/chat/message-part-expansion";

/** Markdown components config shared by every native transcript part. */
export const markdownComponents: Components = {
  a: MarkdownLink,
};

export const TASK_LIST_SYNTAX_PATTERN = /(^|\n)\s*(?:[-*+]|\d+\.)\s+\[(?: |x|X)\]\s+/m;
export const USER_PROMPT_COLLAPSED_LINE_COUNT = 12;

export interface NativeMessageProps {
  message: NativeMessageType;
  previousMessage?: NativeMessageType | null;
  assistantLabel?: string;
  containerId?: string;
  /** Stable transcript/environment identity used to isolate persisted disclosures. */
  agentExpansionScope?: string;
  /**
   * Provider that produced this transcript. Cursor does not report nested
   * sub-agent tool activity, so its agent rows hide tool/update counts and
   * surface launch metadata instead.
   */
  platform?: AgentPlatform;
  actions?: ReactNode;
  resolveModelLabel?: (modelId: string) => string;
  loadToolDetails?: (detailRef: string, thumbnail?: boolean) => Promise<NativeAgentToolDetails>;
  /**
   * Stops a provider-owned background task. Must be referentially stable, or
   * `memo(NativeMessage)` stops holding for the whole transcript.
   */
  stopBackgroundTask?: (taskId: string) => Promise<boolean>;
  asyncQuestionResponses?: readonly NativeAgentAsyncQuestionResponse[];
  /**
   * Whether `asyncQuestionResponses` comes from a current session-state read.
   * Without one, an absent response means "not known yet", not "unanswered",
   * so a card must not offer its form again. Defaults to true.
   */
  asyncQuestionResponsesCurrent?: boolean;
  dismissAsyncQuestion?: (itemId: string) => Promise<void>;
  respondToAsyncQuestion?: (
    itemId: string,
    response: string,
    selections: NativeAsyncQuestionSelections,
    /** Opaque per-submission token; see `NativeAgentAsyncQuestionResponse.attempt`. */
    attempt: string,
  ) => Promise<void>;
}

export const MessageExpansionScopeContext = createContext("native-message");
export const AgentExpansionScopeContext = createContext("native-message");
export const AgentPlatformContext = createContext<AgentPlatform | undefined>(undefined);
/**
 * The tab's model id → display name lookup, for model ids that appear inside a
 * transcript (a sub-agent's model). Absent means the raw id is shown.
 */
export const ModelLabelResolverContext = createContext<((modelId: string) => string) | undefined>(
  undefined,
);
/**
 * Durable Multi Review report a Fix tab pins above its opening prompt.
 *
 * Absent means the bubble uses whatever framed findings the prompt itself
 * extracted. Present replaces that extracted payload so address prompts, which
 * only carry issues and coverage gaps, still render the complete report.
 */
export const UserPromptEvidenceContext = createContext<StructuredReviewReport | undefined>(
  undefined,
);
/**
 * Stops a provider-owned background task, resolving `true` once the backend
 * accepted the request.
 *
 * Supplied through context rather than threaded down as a prop because the card
 * that offers the control is an ordinary transcript part, nested arbitrarily
 * deep inside grouped activity. Absent means the tab cannot stop tasks, and the
 * card must then not offer a control it cannot honour.
 */
export const BackgroundTaskStopContext = createContext<
  ((taskId: string) => Promise<boolean>) | undefined
>(undefined);
/**
 * Each background task's child tasks — the ones its agent launched — by
 * parent id.
 *
 * Read by whichever card shows the parent, at whatever depth it renders, so it
 * is supplied once around the transcript rather than threaded through parts.
 */
export const BackgroundTaskChildrenContext = createContext<
  ReadonlyMap<string, readonly NativeBackgroundTask[]>
>(new Map());
export const AsyncQuestionResponseContext = createContext<{
  responses: readonly NativeAgentAsyncQuestionResponse[];
  /** False while no current session-state read backs `responses`; default true. */
  current?: boolean;
  dismiss?: NativeMessageProps["dismissAsyncQuestion"];
  respond?: NativeMessageProps["respondToAsyncQuestion"];
  draftScope?: string;
}>({ responses: [] });
export const ToolDetailLoaderContext = createContext<
  ((detailRef: string, thumbnail?: boolean) => Promise<NativeAgentToolDetails>) | undefined
>(undefined);
const TOOL_DETAIL_BROWSER_CACHE_MAX_ENTRIES = 256;
const TOOL_DETAIL_BROWSER_CACHE_MAX_BYTES = 32 * 1024 * 1024;
/**
 * A single detail larger than this is served to the caller but never retained.
 *
 * The backend admits an image detail up to `NATIVE_FILE_DETAIL_MAX_BYTES` (16
 * MiB), so two of them would fill the whole 32 MiB budget and evict every cached
 * tool output, forcing a refetch of each on the next expand. Refusing to hold
 * one oversized payload keeps the small entries that share the cache.
 */
const TOOL_DETAIL_BROWSER_CACHE_MAX_ENTRY_BYTES = 8 * 1024 * 1024;
const toolDetailBrowserCache = new Map<
  string,
  {
    details: NativeAgentToolDetails;
    bytes: number;
  }
>();
let toolDetailBrowserCacheBytes = 0;

export function cachedToolDetails(detailRef: string): NativeAgentToolDetails | undefined {
  const entry = toolDetailBrowserCache.get(detailRef);
  if (!entry) return undefined;
  toolDetailBrowserCache.delete(detailRef);
  toolDetailBrowserCache.set(detailRef, entry);
  return entry.details;
}

export function cacheToolDetails(details: NativeAgentToolDetails): void {
  // A thumbnail's fileDataUrl is a tile preview, never the full detail: a
  // cached one would be served to the next original read of this reference.
  if (details.thumbnail) return;
  const bytes = new TextEncoder().encode(JSON.stringify(details)).byteLength;
  const previous = toolDetailBrowserCache.get(details.detailRef);
  if (previous) {
    toolDetailBrowserCacheBytes -= previous.bytes;
    toolDetailBrowserCache.delete(details.detailRef);
  }
  // An oversized payload is not retained: holding it would evict every other
  // cached detail to make room, and the caller already has the value it just
  // read, so only the next expand pays for a refetch.
  if (details.fileSnapshot?.status === "live" || bytes > TOOL_DETAIL_BROWSER_CACHE_MAX_ENTRY_BYTES)
    return;
  toolDetailBrowserCache.set(details.detailRef, { details, bytes });
  toolDetailBrowserCacheBytes += bytes;
  while (
    toolDetailBrowserCache.size > TOOL_DETAIL_BROWSER_CACHE_MAX_ENTRIES ||
    toolDetailBrowserCacheBytes > TOOL_DETAIL_BROWSER_CACHE_MAX_BYTES
  ) {
    const oldest = toolDetailBrowserCache.keys().next().value;
    if (!oldest) break;
    const entry = toolDetailBrowserCache.get(oldest);
    if (entry) toolDetailBrowserCacheBytes -= entry.bytes;
    toolDetailBrowserCache.delete(oldest);
  }
}

/**
 * The body behind one detail reference, fetched the first time `wanted` is
 * true and shared through the browser cache. `details` is undefined while
 * there is no reference, before it is wanted, and while it loads.
 */
export function useToolDetails(
  detailRef: string | undefined,
  wanted: boolean,
): { details?: NativeAgentToolDetails; error?: string } {
  const loadToolDetails = useContext(ToolDetailLoaderContext);
  const [loaded, setLoaded] = useState<{
    ref: string;
    details?: NativeAgentToolDetails;
    error?: string;
  } | null>(null);
  const details = detailRef
    ? (cachedToolDetails(detailRef) ?? (loaded?.ref === detailRef ? loaded.details : undefined))
    : undefined;
  const error = detailRef && loaded?.ref === detailRef ? loaded.error : undefined;

  useEffect(() => {
    if (!wanted || !detailRef || details || error || !loadToolDetails) return;
    let cancelled = false;
    void loadToolDetails(detailRef)
      .then((result) => {
        if (cancelled) return;
        cacheToolDetails(result);
        setLoaded({ ref: detailRef, details: result });
      })
      .catch((failure) => {
        if (cancelled) return;
        setLoaded({
          ref: detailRef,
          error: failure instanceof Error ? failure.message : "Tool details are unavailable",
        });
      });
    return () => {
      cancelled = true;
    };
  }, [detailRef, details, error, loadToolDetails, wanted]);

  return { ...(details ? { details } : {}), ...(error ? { error } : {}) };
}

/**
 * A tool row's own result, fetched on first expansion when the projection has
 * moved it behind a detail reference.
 *
 * Agent and background-task cards render a launch result inside their own
 * layout rather than as a whole tool row, so they cannot reuse
 * `DeferredToolMessagePart`. Without this they show an empty body for every
 * projected row: `projectionPart` strips `toolOutput` from *every* part it
 * sends, so the inline field survives only on optimistic and bridge-direct
 * messages.
 */
export function useDeferredToolResult(
  source: { toolOutput?: string; toolError?: string; detailRef?: string },
  open: boolean,
): { toolOutput?: string; toolError?: string } {
  const loadToolDetails = useContext(ToolDetailLoaderContext);
  const detailRef = source.detailRef;
  const [details, setDetails] = useState<NativeAgentToolDetails | undefined>(() =>
    detailRef ? cachedToolDetails(detailRef) : undefined,
  );
  const [loadError, setLoadError] = useState<string | null>(null);

  // A different detail reference starts over from the cache, while rendering.
  const [detailsFor, setDetailsFor] = useState(detailRef);
  if (detailsFor !== detailRef) {
    setDetailsFor(detailRef);
    setDetails(detailRef ? cachedToolDetails(detailRef) : undefined);
    setLoadError(null);
  }

  useEffect(() => {
    if (!open || !detailRef || details || loadError || !loadToolDetails) return;
    let cancelled = false;
    void loadToolDetails(detailRef)
      .then((loaded) => {
        if (cancelled) return;
        cacheToolDetails(loaded);
        setDetails(loaded);
      })
      .catch((error) => {
        if (cancelled) return;
        setLoadError(error instanceof Error ? error.message : "Tool details are unavailable");
      });
    return () => {
      cancelled = true;
    };
  }, [detailRef, details, loadError, loadToolDetails, open]);

  // An inline result is already the whole answer; only a deferred one needs
  // anything fetched.
  if (source.toolOutput !== undefined || source.toolError !== undefined) {
    return { toolOutput: source.toolOutput, toolError: source.toolError };
  }
  if (details) {
    return { toolOutput: details.toolOutput, toolError: details.toolError };
  }
  if (loadError) return { toolError: loadError };
  if (detailRef && open) return { toolOutput: "Loading tool details…" };
  return {};
}

export function getAgentExpansionKey(part: NativeAgentActivityPart, partKey: string): string {
  const backgroundTask =
    part.type === "task-group" ? part.task.backgroundTask : part.backgroundTask;
  const backgroundKey = backgroundTask ? `background-task:id:${backgroundTask.id}` : undefined;

  if (part.type === "task-group") {
    const durableId = part.task.toolUseId?.trim() || part.task.subagentId?.trim();
    return durableId ? `task:id:${durableId}` : (backgroundKey ?? `task:part:${partKey}`);
  }

  const durableId = part.subagentId?.trim() || part.toolUseId?.trim();
  return durableId ? `subagent:id:${durableId}` : (backgroundKey ?? `subagent:part:${partKey}`);
}

export function useAgentExpansion(part: NativeAgentActivityPart, partKey: string) {
  const messageScope = useContext(MessageExpansionScopeContext);
  const transcriptScope = useContext(AgentExpansionScopeContext);
  const expansionKey = getAgentExpansionKey(part, partKey);
  // Pinning and coalescing change the host row. A durable child still belongs
  // to its original launch message, within this transcript's isolated scope.
  const sourceMessageId =
    part.sourceMessageId ?? (part.type === "task-group" ? part.task.sourceMessageId : undefined);
  const expansionScope = sourceMessageId
    ? JSON.stringify([transcriptScope, sourceMessageId])
    : messageScope;
  // Active agents live in a virtualized row that can be unmounted while Claude
  // streams or while the reader scrolls. Persist the user's explicit toggle in
  // the same bounded store used by thinking/JSON disclosures so those routine
  // remounts cannot silently collapse the agent again.
  return useMessagePartExpansion(`native-agent:${expansionScope}:${expansionKey}`);
}

export function getToolExpansionKey(
  part: Extract<NativeMessagePart, { type: "tool-invocation" }>,
  partKey: string,
): string {
  const durableId = part.toolUseId?.trim() || part.sourcePartId?.trim();
  return durableId ? `id:${durableId}` : `part:${partKey}`;
}

/**
 * The key a tool call's own disclosure is remembered under.
 *
 * A call with a provider id is keyed by that id within the transcript scope,
 * not the row: the row that holds it is renamed under it. Codex's first
 * replay after live streaming gives every row a new id while the calls inside
 * keep theirs, and coalescing renames a row whenever earlier rows merge in
 * front of it (#2064). The open tool group is keyed the same way. A call
 * without a provider id falls back to its row-scoped part key.
 *
 * No row-scoped alias is kept for an id-keyed call: the store is in memory, so
 * nothing saved under the old key outlives this code, and an alias the reader's
 * fold cannot reach (the row's previous id) would reopen the call when history
 * paging hands the row that id back.
 */
export function toolExpansionKey(
  part: Extract<NativeMessagePart, { type: "tool-invocation" }>,
  partKey: string,
  messageScope: string,
  transcriptScope: string,
): string {
  const toolKey = getToolExpansionKey(part, partKey);
  const scope = toolKey.startsWith("id:") ? JSON.stringify([transcriptScope]) : messageScope;
  return `native-tool:${scope}:${toolKey}`;
}

export interface NativeMessagePartRendererProps {
  part: NativeMessagePart;
  partKey: string;
  showTextCopy?: boolean;
  truncateUserPrompt?: boolean;
  promptPresentation?: NativeMessageType["promptPresentation"];
  promptContinuation?: boolean;
  renderJsonPayload?: boolean;
  containerId?: string;
  eagerImagePreview?: boolean;
  suppressImageReadPreview?: boolean;
  deferredDetails?: boolean;
  embedded?: boolean;
}

export const NativeMessagePartRendererContext = createContext<
  ComponentType<NativeMessagePartRendererProps> | undefined
>(undefined);

export function NativeMessagePartRenderer(props: NativeMessagePartRendererProps) {
  const Renderer = useContext(NativeMessagePartRendererContext);
  // Providers supply a component with a stable identity, declared outside render.
  // oxlint-disable-next-line react/static-components
  return Renderer ? <Renderer {...props} /> : null;
}

export function stringToolArg(
  args: Record<string, unknown> | undefined,
  ...keys: string[]
): string | undefined {
  if (!args) return undefined;
  for (const key of keys) {
    const value = args[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }
  return undefined;
}
