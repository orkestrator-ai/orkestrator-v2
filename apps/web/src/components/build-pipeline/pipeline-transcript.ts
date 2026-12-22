/**
 * Adapts a build pipeline's persisted provider transcript to the shared native
 * message model, so a build stage renders through exactly the components the
 * Claude, Codex and OpenCode tabs use.
 *
 * The snapshot field is `unknown[]` by contract. Bridge providers already store
 * the flat native shape; OpenCode's `{ info, parts }` envelopes are normalized
 * by the backend when it serves the transcript (`opencode2/display-transcript.ts`),
 * so every entry arrives flat. A pipeline persisted by an older build can still
 * hold a shape this client no longer expects, so everything here is validated
 * rather than cast — an entry that cannot be understood is dropped, not
 * rendered as raw JSON.
 *
 * A whole entry in a shape this renderer does not read at all (`transcript-skew`)
 * is not dropped silently: an older backend's raw OpenCode envelopes, or an
 * entry with no field of a display row, would leave the stage looking silent.
 * Each run of those becomes one notice row saying how many were not shown and
 * what to update.
 *
 * Agent mail reaches a worker as a user prompt holding its delivery envelope,
 * and the stored row is that prompt. It is presented here as the mail tile, so
 * every view of a stored transcript that uses this adapter draws it the same way.
 */

import { BACKGROUND_TASK_ID_MAX_LENGTH } from "@orkestrator/protocol/native-agent";
import type {
  BuildPipelineAgent,
  PipelineInteractionTranscriptEntry,
} from "@orkestrator/protocol/build-pipeline";
import {
  parseTaskSnapshotStatus,
  type TaskListSnapshot,
  type TaskSnapshotItem,
} from "@orkestrator/protocol/task-list";
import {
  coalesceAdjacentToolMessages,
  type CoalescedRowAliases,
  normalizeClaudeMessagesForDisplay,
  normalizeNativeMessages,
} from "@/lib/chat/native-message-adapters";
import { presentPeerMailCarrierRow } from "@/lib/chat/client-only-messages";
import {
  classifyTranscriptEntry,
  transcriptEntryId,
  transcriptSkewNoticeMessage,
  type TranscriptSkewKind,
} from "@/lib/chat/transcript-skew";
import type { ClaudeMessage, ClaudeMessagePart } from "@/lib/claude-types";
import { startsWithAgentHandoffCarrier } from "@orkestrator/protocol/agent-handoff-frame";
import type { TranscriptArtifactRef } from "@orkestrator/protocol/transcript-artifacts";
import type {
  NativeAgentActivityPart,
  NativeAgentState,
  NativeBackgroundTask,
  NativeBackgroundTaskStatus,
  NativeMessage,
  NativeMessagePart,
  NativeToolDiffMetadata,
  NativeToolInvocationPart,
  NativeToolState,
} from "@/lib/chat/native-message-types";

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function asToolState(value: unknown): NativeToolState | undefined {
  return value === "success" || value === "failure" || value === "pending" ? value : undefined;
}

function asAgentState(value: unknown): NativeAgentState | undefined {
  return value === "active" || value === "finished" || value === "failed" || value === "ended"
    ? value
    : undefined;
}

function asRole(value: unknown): NativeMessage["role"] | undefined {
  return value === "user" || value === "assistant" || value === "system" ? value : undefined;
}

const BACKGROUND_TASK_STATUSES = new Set<NativeBackgroundTaskStatus>([
  "pending",
  "running",
  "completed",
  "failed",
  "killed",
  "paused",
]);

function asBackgroundTaskStatus(value: unknown): NativeBackgroundTaskStatus | undefined {
  return typeof value === "string" &&
    BACKGROUND_TASK_STATUSES.has(value as NativeBackgroundTaskStatus)
    ? (value as NativeBackgroundTaskStatus)
    : undefined;
}

function asBoundedId(value: unknown): string | undefined {
  const id = asString(value);
  return id && id.length <= BACKGROUND_TASK_ID_MAX_LENGTH ? id : undefined;
}

function asBackgroundTask(value: unknown): NativeBackgroundTask | undefined {
  const raw = asRecord(value);
  const id = asString(raw?.id);
  if (!raw || !id) return undefined;
  // Validated, not cast: a status outside the union renders as no badge at all
  // today, but the part would carry a value its own type says cannot exist, and
  // the next consumer to switch exhaustively over it inherits the lie.
  const status = asBackgroundTaskStatus(raw.status);
  return {
    id,
    description: asString(raw.description),
    ...(status ? { status } : {}),
  };
}

function asTaskItem(value: unknown): TaskSnapshotItem | undefined {
  const raw = asRecord(value);
  const id = asString(raw?.id);
  // A task can legitimately have an empty subject, so this is not `asString`.
  const subject = typeof raw?.subject === "string" ? raw.subject : undefined;
  // The protocol owns the status vocabulary and the spellings it accepts. A
  // hand-copied set here would still type-check after a status was added there,
  // while silently dropping every snapshot that used the new one.
  const status = parseTaskSnapshotStatus(raw?.status);
  if (!raw || !id || subject === undefined || !status) return undefined;
  return { id, subject, status };
}

/**
 * `TodoToolPart` maps over `items` and dereferences `id`, `subject` and
 * `status` on every element, so the snapshot is rebuilt field by field rather
 * than cast.
 *
 * One unreadable item drops the whole snapshot instead of silently shortening
 * the list: the renderer then falls back to the tool call itself, which is
 * honest, where a partial list would read as the whole of it. `complete`
 * defaults to false for the same reason — a snapshot that never said it was
 * complete must not claim to be.
 */
function asTaskSnapshot(value: unknown): TaskListSnapshot | undefined {
  const raw = asRecord(value);
  if (!raw || !Array.isArray(raw.items)) return undefined;
  const items: TaskSnapshotItem[] = [];
  for (const entry of raw.items) {
    const item = asTaskItem(entry);
    if (!item) return undefined;
    items.push(item);
  }
  const changedTaskId = asString(raw.changedTaskId);
  const truncated = asNumber(raw.truncated);
  return {
    items,
    ...(changedTaskId ? { changedTaskId } : {}),
    complete: raw.complete === true,
    ...(truncated !== undefined ? { truncated } : {}),
  };
}

/**
 * The edit renderer calls `.split()` on `filePath`, `diff`, `before` and
 * `after` with no guard, so every field is validated. Unlike `toolArgs` — raw
 * provider JSON that the native tabs pass through identically — a diff is
 * client-constructed everywhere else, which makes this adapter the only way a
 * non-string could reach those calls.
 */
function asToolDiff(value: unknown): NativeToolDiffMetadata | undefined {
  const raw = asRecord(value);
  if (!raw) return undefined;
  const diff: NativeToolDiffMetadata = {
    filePath: asString(raw.filePath),
    before: asString(raw.before),
    after: asString(raw.after),
    diff: asString(raw.diff),
    additions: asNumber(raw.additions),
    deletions: asNumber(raw.deletions),
    // The body lives behind the part's `detailRef`; the row says so rather
    // than looking like a location-only hint.
    ...(raw.deferred === true ? { deferred: true } : {}),
  };
  // An object every field of which was dropped is not a diff at all.
  return Object.values(diff).some((field) => field !== undefined) ? diff : undefined;
}

const PART_TYPES = new Set([
  "text",
  "thinking",
  "file",
  // OpenCode's normalizer turns an image attachment into an image row and
  // reports compaction and retry boundaries as their own rows.
  "image",
  "compaction",
  "retry",
  "tool-invocation",
  "tool-result",
  "subagent",
  "tool-group",
  "agent-group",
  "task-group",
  // Published transcript artifacts: a reference only, resolved by the renderer
  // against its own authenticated scope.
  "artifact",
]);

const IMAGE_SOURCES = new Set(["attachment", "generated", "viewed"]);

function asImageSource(value: unknown): "attachment" | "generated" | "viewed" | undefined {
  return typeof value === "string" && IMAGE_SOURCES.has(value)
    ? (value as "attachment" | "generated" | "viewed")
    : undefined;
}

function isAgentActivityPart(part: NativeMessagePart): part is NativeAgentActivityPart {
  return part.type === "subagent" || part.type === "task-group";
}

const MAX_DETAIL_REF_LENGTH = 2048;

function asDetailRef(value: unknown): string | undefined {
  const ref = asString(value);
  return ref && ref.length <= MAX_DETAIL_REF_LENGTH ? ref : undefined;
}

function toNativeParts(value: unknown): NativeMessagePart[] {
  if (!Array.isArray(value)) return [];
  return value.map(toNativePart).filter((part): part is NativeMessagePart => part !== null);
}

/**
 * Validate one provider part into a native part.
 *
 * Fields are copied individually rather than spread: a mistyped `subagentActions`
 * or `taskSnapshot.items` would crash the renderer that maps over it, and a
 * pass-through spread is exactly how such a value would reach it.
 */
function toNativePart(value: unknown): NativeMessagePart | null {
  const raw = asRecord(value);
  const type = asString(raw?.type);
  if (!raw || !type || !PART_TYPES.has(type)) return null;

  const createdAt = asString(raw.createdAt) ?? asString(raw.timestamp);
  const base = {
    content: asString(raw.content) ?? "",
    ...(createdAt ? { createdAt } : {}),
    sourcePartId: asString(raw.sourcePartId) ?? asString(raw._messageUuid),
    sourceMessageId: asString(raw.sourceMessageId),
    fileUrl: asString(raw.fileUrl),
    toolName: asString(raw.toolName),
    toolArgs: asRecord(raw.toolArgs) ?? undefined,
    toolState: asToolState(raw.toolState),
    toolLeftRunning: raw.toolLeftRunning === true ? true : undefined,
    agentState: asAgentState(raw.agentState),
    toolTitle: asString(raw.toolTitle),
    toolOutput: asString(raw.toolOutput),
    toolError: asString(raw.toolError),
    toolDiff: asToolDiff(raw.toolDiff),
    toolDurationMs: asNumber(raw.toolDurationMs),
    settledAt: asString(raw.settledAt),
    toolUseCount: asNumber(raw.toolUseCount),
    tokenCount: asNumber(raw.tokenCount),
    tokenCountText: asString(raw.tokenCountText),
    ...(raw.agentUsageDisplay === "token-only" ? { agentUsageDisplay: "token-only" as const } : {}),
    toolUseId: asString(raw.toolUseId),
    parentTaskUseId: asString(raw.parentTaskUseId),
    subagentModelId: asString(raw.subagentModelId),
    subagentReasoningEffort: asString(raw.subagentReasoningEffort),
    isMcpTool: raw.isMcpTool === true ? true : undefined,
    mcpServerName: asString(raw.mcpServerName),
    // The task a launch row started. Without it the stage cannot join the
    // task snapshot onto its launch, and shows the task twice.
    backgroundTaskId: asBoundedId(raw.backgroundTaskId),
    backgroundTask: asBackgroundTask(raw.backgroundTask),
    taskSnapshot: asTaskSnapshot(raw.taskSnapshot),
    // Deferred bodies (lightweight reviewer transcripts): resolved on expand
    // through the view's detail loader. Opaque, bounded, never a path.
    detailRef: asDetailRef(raw.detailRef),
    imageDetailRef: asDetailRef(raw.imageDetailRef),
  };

  switch (type) {
    case "text":
      return { ...base, type, ...(raw.summarized === true ? { summarized: true } : {}) };
    case "thinking":
    case "file":
    case "tool-invocation":
    case "tool-result":
      return { ...base, type };
    case "image": {
      const imageSource = asImageSource(raw.imageSource);
      const filename = asString(raw.filename);
      return {
        ...base,
        type,
        ...(imageSource ? { imageSource } : {}),
        ...(filename ? { filename } : {}),
      };
    }
    case "compaction": {
      const compactedTokensBefore = asNumber(raw.compactedTokensBefore);
      return {
        ...base,
        type,
        ...(compactedTokensBefore !== undefined ? { compactedTokensBefore } : {}),
      };
    }
    case "retry": {
      const retryAttempt = asNumber(raw.retryAttempt);
      return { ...base, type, ...(retryAttempt !== undefined ? { retryAttempt } : {}) };
    }
    case "subagent":
      return {
        ...base,
        type,
        subagentId: asString(raw.subagentId),
        subagentName: asString(raw.subagentName),
        subagentRole: asString(raw.subagentRole),
        subagentPrompt: asString(raw.subagentPrompt),
        subagentActions: toNativeParts(raw.subagentActions),
        subagentActionCount: asNumber(raw.subagentActionCount),
      };
    case "tool-group": {
      const parts = toNativeParts(raw.parts);
      // An empty group still paints its border, so it is not a group at all.
      return parts.length > 0 ? { ...base, type, parts } : null;
    }
    case "agent-group": {
      const parts = toNativeParts(raw.parts).filter(isAgentActivityPart);
      return parts.length > 0 ? { ...base, type, parts } : null;
    }
    case "artifact": {
      const artifact = asRecord(raw.artifact);
      const publishedAt = asString(raw.publishedAt);
      const conversationSequence = asNumber(raw.conversationSequence);
      if (!artifact || !publishedAt || conversationSequence === undefined) return null;
      // The renderer reads this with `readTranscriptArtifactRef`, so an
      // unknown version or kind becomes an honest unsupported card.
      return {
        ...base,
        type,
        artifact: artifact as unknown as TranscriptArtifactRef,
        publishedAt,
        conversationSequence,
      };
    }
    case "task-group": {
      const task = toNativePart(raw.task);
      if (task?.type !== "tool-invocation") return null;
      return {
        ...base,
        type,
        task: task as NativeToolInvocationPart,
        childTools: toNativeParts(raw.childTools),
      };
    }
    default:
      return null;
  }
}

/** The part types `normalizeClaudePart` understands; it drops the rest. */
const CLAUDE_PART_TYPES = new Set([
  "text",
  "thinking",
  "file",
  "tool-invocation",
  "tool-result",
  "artifact",
]);

/**
 * Validate provider parts into the subset accepted by the Claude display
 * normalizer.
 *
 * `toNativePart` guarantees the required `content` string, including when a
 * provider block is empty. Rebuilding here preserves that invariant while
 * omitting `createdAt` and `sourcePartId` when their validated values are absent.
 */
function toClaudeParts(value: unknown): ClaudeMessagePart[] {
  if (!Array.isArray(value)) return [];
  return toNativeParts(value)
    .filter((part) => CLAUDE_PART_TYPES.has(part.type))
    .map(
      ({ createdAt, sourcePartId, content, ...rest }) =>
        ({
          ...rest,
          // `NativeMessagePart.content` is required even when it is empty. In
          // particular, Claude can emit an empty thinking block while moving
          // between streamed blocks, and the shared normalizer trims that
          // value when deciding whether to drop it.
          content,
          ...(createdAt ? { createdAt } : {}),
          ...(sourcePartId ? { sourcePartId } : {}),
        }) as unknown as ClaudeMessagePart,
    );
}

/** `new Date(value).toISOString()` throws beyond the ECMA-262 time clip. */
const MAX_EPOCH_MS = 8.64e15;

/**
 * True for an epoch `new Date(...).toISOString()` can format. Numbers only:
 * passing a string through to `toISOString` could throw `RangeError` from
 * inside a render.
 */
function isRenderableEpochNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= MAX_EPOCH_MS;
}

/**
 * Per-field caps for the auto-decline record.
 *
 * The backend bounds what it writes, but the protocol permits up to 16 KB per
 * field for a snapshot written by an older build, and this renders as a single
 * centred italic block with no expand affordance.
 */
const MAX_INTERACTION_LINE_LENGTH = 512;
const MAX_INTERACTION_BODY_LENGTH = 1_024;
const MAX_INTERACTION_OPTION_LENGTH = 128;
const MAX_INTERACTION_QUESTIONS = 4;
const MAX_INTERACTION_OPTIONS = 8;

function clip(value: string, maximum: number): string {
  return value.length <= maximum ? value : `${value.slice(0, Math.max(0, maximum - 1))}…`;
}

function hasRenderableContent(message: NativeMessage): boolean {
  return message.parts.length > 0 || message.content.trim().length > 0;
}

/**
 * A provider row's parts for display, recording where each viewed `/tmp/`
 * image sits in its stored row before the display split can give it a new
 * message id. The backend reads exactly that row and part to verify a
 * temporary image read, so the indices are the stored ones: `index` counts
 * every stored entry (skipped and hidden ones too), and the part index counts
 * the raw parts, including any this renderer drops. The file name is kept
 * literally, as the provider reported it.
 */
function toPipelineNativeParts(
  rawParts: unknown,
  rowId: string,
  index: number,
): NativeMessagePart[] {
  if (!Array.isArray(rawParts)) return [];
  const parts: NativeMessagePart[] = [];
  rawParts.forEach((value, partIndex) => {
    const part = toNativePart(value);
    if (!part) return;
    const filename = part.type === "image" ? part.filename : undefined;
    if (
      part.type === "image" &&
      part.imageSource === "viewed" &&
      filename?.startsWith("/tmp/") &&
      part.fileUrl === `file://${filename}`
    ) {
      part.pipelineImageRow = { messageId: rowId, messageIndex: index, partIndex, path: filename };
    }
    parts.push(part);
  });
  return parts;
}

function messageId(raw: Record<string, unknown>, index: number): string {
  return asString(raw.id) ?? `pipeline-message-${index}`;
}

/**
 * The fresh address-issues session receives the review history as one large
 * bootstrap prompt. The provider still needs that prompt, but showing it as the
 * first user bubble makes the useful stage output start several screens down.
 *
 * Only the first provider entry is eligible for suppression. That is the sole
 * position where the backend can dispatch this carrier, and keeping the check
 * there prevents a later model/user message that quotes the marker from being
 * hidden. Every provider's entry arrives in the flat shape (OpenCode's is
 * normalized by the backend), so the carrier is in `content` or a part's.
 */
function isInitialPipelineHandoff(raw: Record<string, unknown>): boolean {
  if (raw.role !== "user") return false;
  if (startsWithAgentHandoffCarrier(raw.content)) return true;
  if (!Array.isArray(raw.parts)) return false;
  return raw.parts.some((part) => startsWithAgentHandoffCarrier(asRecord(part)?.content));
}

/** The text of a row that carries it in a part and leaves `content` empty. */
function firstTextPartContent(raw: Record<string, unknown>): string {
  if (!Array.isArray(raw.parts)) return "";
  for (const entry of raw.parts) {
    const part = asRecord(entry);
    if (part?.type === "text" && typeof part.content === "string") return part.content;
  }
  return "";
}

/**
 * A stored transcript as display rows, with adjacent tool-only rows merged the
 * way the agent tabs merge them.
 *
 * The merge runs after the interactions are interleaved: a merged row takes its
 * latest member's time, so merging first would move a decline from inside a
 * tool run to after it. `aliases` keeps a merged row's id across updates; these
 * rows are parsed afresh on every read, so the view that renders them owns it.
 */
export function toPipelineTranscript(
  messages: unknown[] | undefined,
  agentType: BuildPipelineAgent,
  fallbackCreatedAt: string,
  interactions: readonly PipelineInteractionTranscriptEntry[] = [],
  aliases?: CoalescedRowAliases,
): NativeMessage[] {
  return coalesceAdjacentToolMessages(
    toPipelineTranscriptRows(messages, agentType, fallbackCreatedAt, interactions),
    aliases,
  );
}

/**
 * The rows of {@link toPipelineTranscript} before tool runs are merged, for a
 * view that hides rows first. Hiding can leave two runs newly adjacent, and a
 * merge is safest as one pass over the final list: a second pass sharing an
 * alias map would prune the members the first pass recorded.
 */
export interface PipelineTranscriptRowOptions {
  /**
   * Joins Claude's background-task snapshot onto its rows, as the interactive
   * tab does (`useClaudeBackgroundTaskDecorator`). It runs on the whole
   * transcript's Claude rows at once, before they are grouped for display:
   * grouping nests an Agent launch inside its task group, where the join can
   * no longer find it.
   */
  decorateClaude?: (messages: NativeMessage[]) => NativeMessage[];
}

export function toPipelineTranscriptRows(
  messages: unknown[] | undefined,
  agentType: BuildPipelineAgent,
  fallbackCreatedAt: string,
  interactions: readonly PipelineInteractionTranscriptEntry[] = [],
  options: PipelineTranscriptRowOptions = {},
): NativeMessage[] {
  let transcript: NativeMessage[] = [];
  /** Claude rows awaiting the task join and grouping, by their place in `transcript`. */
  const claudeRows: Array<{ at: number; message: ClaudeMessage }> = [];
  const skewNotices = new Set<NativeMessage>();
  let hasSeenProviderEntry = false;
  const shownMailIds = new Set<string>();
  /** The current run of entries this renderer cannot show, awaiting its notice. */
  let skipped: { kind: TranscriptSkewKind; count: number; anchor: string } | null = null;
  const flushSkipped = () => {
    if (!skipped) return;
    const notice = transcriptSkewNoticeMessage({ ...skipped, createdAt: fallbackCreatedAt });
    transcript.push(notice);
    skewNotices.add(notice);
    skipped = null;
  };

  (messages ?? []).forEach((entry, index) => {
    const raw = asRecord(entry);
    if (!raw) return;
    const isFirstProviderEntry = !hasSeenProviderEntry;
    hasSeenProviderEntry = true;
    const shape = classifyTranscriptEntry(raw);
    if (shape !== "display") {
      if (skipped?.kind === shape) {
        skipped.count += 1;
      } else {
        flushSkipped();
        skipped = { kind: shape, count: 1, anchor: transcriptEntryId(raw) ?? String(index) };
      }
      return;
    }
    flushSkipped();
    if (isFirstProviderEntry && isInitialPipelineHandoff(raw)) return;

    const role = asRole(raw.role) ?? "assistant";
    const content = asString(raw.content) ?? "";
    const createdAt = asString(raw.createdAt) ?? asString(raw.timestamp) ?? fallbackCreatedAt;
    const modelId = asString(raw.modelId);

    if (role === "user") {
      // Only this row's display changes: the stored row, and so what the agent
      // received, is left as it is.
      const mail = presentPeerMailCarrierRow({
        id: messageId(raw, index),
        content: content || firstTextPartContent(raw),
        createdAt,
      });
      if (mail) {
        // Rows are keyed on their id, so a delivery echoed twice is one tile.
        for (const row of mail) {
          if (shownMailIds.has(row.id)) continue;
          shownMailIds.add(row.id);
          transcript.push(row);
        }
        return;
      }
    }

    if (agentType === "claude") {
      // Claude parts are grouped into their parent Task/Agent call and split at
      // every text/tool boundary by the same adapter the Claude tab uses.
      const claudeMessage: ClaudeMessage = {
        id: messageId(raw, index),
        role,
        content,
        parts: toClaudeParts(raw.parts),
        createdAt,
        ...(modelId ? { modelId } : {}),
      };
      claudeRows.push({ at: transcript.length, message: claudeMessage });
      return;
    }

    const id = messageId(raw, index);
    const message: NativeMessage = {
      id,
      role,
      content,
      parts: toPipelineNativeParts(raw.parts, id, index),
      createdAt,
      ...(modelId ? { modelId } : {}),
      ...(asString(raw.turnId) ? { turnId: asString(raw.turnId) } : {}),
    };
    const rows = normalizeNativeMessages([message]).filter(hasRenderableContent);
    transcript.push(...rows);
  });
  flushSkipped();
  if (claudeRows.length > 0) transcript = withClaudeRows(transcript, claudeRows, options);
  if (skewNotices.size > 0) {
    // Claude's display blocks can have later clocks than their raw message.
    // Anchor notices after display splitting so the interaction merge keeps them in place.
    let lastCreatedAt = fallbackCreatedAt;
    transcript = transcript.map((row) => {
      if (skewNotices.has(row)) return { ...row, createdAt: lastCreatedAt };
      lastCreatedAt = row.createdAt ?? lastCreatedAt;
      return row;
    });
  }

  if (interactions.length === 0) return transcript;

  const interactionMessages = interactions.map((interaction) => {
    const questionText = interaction.questions
      .slice(0, MAX_INTERACTION_QUESTIONS)
      .map((question) => {
        const options =
          question.options.length > 0
            ? `\nOffered options: ${question.options
                .slice(0, MAX_INTERACTION_OPTIONS)
                .map((option) => clip(option, MAX_INTERACTION_OPTION_LENGTH))
                .join(", ")}`
            : "";
        return `${clip(question.prompt, MAX_INTERACTION_LINE_LENGTH)}${options}`;
      })
      .join("\n\n");
    const details = [
      interaction.body ? clip(interaction.body, MAX_INTERACTION_BODY_LENGTH) : "",
      questionText,
    ]
      .filter(Boolean)
      .join("\n\n");
    const content = [
      `Auto-declined unattended ${interaction.provider} ${interaction.kind} during ${interaction.phase}`,
      `Outcome: ${interaction.outcome}`,
      clip(interaction.title, MAX_INTERACTION_LINE_LENGTH),
      details,
      "No answer was fabricated. The agent was instructed to make and state the safest likely assumption, then continue.",
    ]
      .filter(Boolean)
      .join("\n\n");
    return {
      id: `pipeline-interaction:${interaction.id}`,
      role: "system",
      content,
      parts: [{ type: "text", content }],
      // Persisted snapshots may have been written by an older build or edited
      // by hand. Keep one out-of-range epoch from replacing the whole tab with
      // a render error; the session start is already the stable fallback used
      // for provider messages with invalid timestamps.
      createdAt: isRenderableEpochNumber(interaction.resolvedAt)
        ? new Date(interaction.resolvedAt).toISOString()
        : fallbackCreatedAt,
    } satisfies NativeMessage;
  });

  // Merged by time rather than appended: a decline that happened 30 seconds into
  // a stage belongs beside the work it interrupted, not below the stage's last
  // message with an earlier timestamp than everything above it.
  return mergeByCreatedAt(transcript, interactionMessages);
}

/** Places the Claude rows, task-joined and grouped, back where they were read. */
function withClaudeRows(
  transcript: NativeMessage[],
  claudeRows: ReadonlyArray<{ at: number; message: ClaudeMessage }>,
  options: PipelineTranscriptRowOptions,
): NativeMessage[] {
  const source = claudeRows.map(({ message }) => message);
  const joined = options.decorateClaude
    ? (options.decorateClaude(source as unknown as NativeMessage[]) as unknown as ClaudeMessage[])
    : source;
  const result: NativeMessage[] = [];
  let next = 0;
  for (let index = 0; index <= transcript.length; index += 1) {
    for (; next < claudeRows.length && claudeRows[next]!.at === index; next += 1) {
      result.push(
        ...normalizeClaudeMessagesForDisplay([joined[next] ?? source[next]!]).filter(
          hasRenderableContent,
        ),
      );
    }
    if (index < transcript.length) result.push(transcript[index]!);
  }
  return result;
}

/**
 * Stable merge of two already-ordered transcripts.
 *
 * A provider message whose timestamp is missing or unparseable inherits the
 * position of the one before it, so nothing is reordered on the strength of a
 * timestamp that could not be read. `Array.prototype.sort` is stable, and the
 * interactions are concatenated second, so a tie places the decline after the
 * message it followed.
 */
function mergeByCreatedAt(
  providerMessages: readonly NativeMessage[],
  interactionMessages: readonly NativeMessage[],
): NativeMessage[] {
  let carried = Number.NEGATIVE_INFINITY;
  const keyed = providerMessages.map((message) => {
    const raw =
      (message as { createdAt?: unknown }).createdAt ??
      (message as { timestamp?: unknown }).timestamp;
    const parsed = typeof raw === "string" ? Date.parse(raw) : Number.NaN;
    if (Number.isFinite(parsed)) carried = parsed;
    return { message, key: carried };
  });
  for (const message of interactionMessages) {
    const parsed = Date.parse(message.createdAt ?? "");
    keyed.push({
      message,
      key: Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY,
    });
  }
  return keyed.sort((left, right) => left.key - right.key).map((entry) => entry.message);
}
