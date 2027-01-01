import type { NextAttention } from "@/lib/next-attention";
import type { StoreApi } from "zustand/vanilla";
import type { AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import type { AgentConversationMode } from "@orkestrator/protocol/native-agent";
import { parseNativeAgentCommandIntent } from "@orkestrator/protocol/agent-command-catalogue";
import { parseCommandToken } from "@orkestrator/protocol/agent-slash-commands";
import type { FileMention } from "@/types";
import type { WorkspaceAttachment } from "@/components/chat/NativeAttachmentMenu";
import {
  isTranscriptAnnotation,
  type TranscriptAnnotation,
} from "@/lib/chat/transcript-annotations";
import type { PromptGuidance } from "@/lib/chat/prompt-guidance";
import { getEnvironmentIdFromSessionKey } from "@/lib/utils";
import { persistableDraftAttachments } from "@/lib/native-draft-attachments";
import { appCommandScope } from "@/lib/node-scope-slots";
import { defineScopedStore } from "@/lib/node-scope/scoped-store";
import { scopedStoreHook } from "@/lib/node-scope/scoped-store";

/**
 * The command a user picked from the `/` menu for this draft.
 *
 * Identity, not a hint: while the leading token is exactly the one inserted,
 * the draft executes this descriptor (argument edits keep it). Editing the
 * token, choosing literal text, or a provider/session change drops it. Only
 * opaque lookup keys are stored, never a binding.
 */
export interface NativeCommandSelection {
  commandId: string;
  bindingRevision?: string;
  /** The leading token exactly as inserted, sigil included. */
  token: string;
  platform?: AgentPlatform;
  /** Provider session the selection was made against, when one was known. */
  sessionId?: string;
}

/**
 * What the composer edits while the draft it last sent is in flight
 * (UI-performance item 2001, FB-1). The sent draft keeps the top-level fields,
 * its request id and its transcript confirmation until the dispatch settles;
 * the user's next prompt lives here meanwhile, so typing it can never take
 * ownership away from the prompt that is still on its way.
 */
export interface NativeComposeFollowUp {
  text: string;
  mentions: FileMention[];
  attachments: WorkspaceAttachment[];
  annotations: TranscriptAnnotation[];
  commandSelection?: NativeCommandSelection;
}

/** The fields the composer shows and edits. */
export type NativeComposerContentUpdate = Partial<NativeComposeFollowUp>;

export interface NativeComposeDraft {
  text: string;
  mentions: FileMention[];
  attachments: WorkspaceAttachment[];
  annotations: TranscriptAnnotation[];
  platform?: AgentPlatform;
  modelId?: string;
  reasoningId?: string;
  /** Stable while one prompt may be between rename and provider acknowledgement. */
  requestId?: string;
  /** A pending file read/write belongs to this draft across visibility changes. Runtime only. */
  uploadId?: string;
  /** In-flight first submission survives tab unmount; never persisted across a restart. */
  submissionPending?: boolean;
  submissionError?: string;
  /** Pending send intent survives visibility unmounts, but never a renderer restart. */
  heldSubmit?: {
    text: string;
    requestId?: string;
    modeOverride?: "build" | "plan";
    literal: boolean;
    draftText: string;
    heldAt: number;
    platform: AgentPlatform;
    sessionId?: string;
    /**
     * Held behind this tab's own send still in flight, not behind session
     * readiness: one dispatch at a time, so a second Send waits its turn.
     */
    behindSend?: boolean;
    /** Sent with "Interrupt and send". */
    interrupt?: boolean;
    /** Sent with "Send and go to next": where to go once it is accepted. */
    next?: NextAttention;
  };
  /**
   * Renderer correlation for a dispatch whose acknowledgement may be lost.
   *
   * This belongs with the draft instead of a mounted tab: environments can
   * unmount while their provider keeps running, and the next mount still has
   * to recognize the authoritative transcript row that owns this draft.
   */
  pendingTranscriptConfirmation?: {
    requestId: string;
    sessionId: string;
    priorMessageIds: readonly string[];
  };
  fastMode: boolean;
  mode: AgentConversationMode;
  /**
   * Provider primary-agent name, so it is not a closed set: OpenCode users can
   * rename or add agents. Bounded like the other free-form ids rather than
   * narrowed to the two the launcher offers by default.
   */
  executionProfileId?: string;
  /** Launcher-only: the approval mode the first prompt creates its session with. */
  approvalMode?: string;
  queuedLiteral?: boolean;
  /**
   * What Orkestrator had wrapped around a queued prompt that came back here to
   * be edited (`transferredComposerDraft`). Sending puts it back. It leaves with
   * that prompt: once the composer is emptied, the next text does not get it.
   */
  guidance?: PromptGuidance;
  promptSuggestions?: boolean;
  includeLocalSettings?: boolean;
  commandSelection?: NativeCommandSelection;
  /**
   * The top-level content was sent and is drawn in the transcript (or as a
   * queue chip), so the composer shows `followUp` instead. A view, never a
   * delete: the sent content stays here until the dispatch settles. Runtime
   * only, like `submissionPending`: a reload shows the unconfirmed draft again.
   */
  composerHidden?: boolean;
  /** The next prompt, typed while the top-level one was in flight. Persisted. */
  followUp?: NativeComposeFollowUp;
}

const EMPTY_DRAFT: NativeComposeDraft = {
  text: "",
  mentions: [],
  attachments: [],
  annotations: [],
  fastMode: false,
  mode: "build",
};

export interface NativeComposeState {
  drafts: Map<string, NativeComposeDraft>;
  updateDraft: (sessionKey: string, update: Partial<NativeComposeDraft>) => void;
  /**
   * Edits what the composer shows: the follow-up while the sent draft is
   * hidden, the draft itself otherwise.
   */
  editComposerDraft: (sessionKey: string, update: NativeComposerContentUpdate) => void;
  /** Hides the draft that was just sent; edits go to the follow-up meanwhile. */
  hideSentDraft: (sessionKey: string) => void;
  /**
   * Shows the sent draft again because its delivery was not confirmed. A
   * follow-up typed meanwhile stays aside: the sent prompt keeps its request
   * id, so a retry of it cannot run twice, and the follow-up returns once it
   * is sent or emptied (or the user joins them, `joinFollowUp`).
   */
  uncoverSentDraft: (sessionKey: string) => void;
  /** The user's choice: append a set-aside follow-up to the shown draft. */
  joinFollowUp: (sessionKey: string) => void;
  /**
   * The sent draft was delivered: drop it and promote any follow-up to be the
   * draft. Returns whether a follow-up took its place.
   */
  clearSentDraft: (sessionKey: string) => boolean;
  clearDraft: (sessionKey: string) => void;
  clearSession: (sessionKey: string) => void;
  consumeBrowserAnnotations: (environmentId: string, annotationIds: readonly string[]) => void;
}

export interface NativeComposePersistenceState {
  draftText: Map<string, string>;
  draftMentions: Map<string, FileMention[]>;
  attachments: Map<string, WorkspaceAttachment[]>;
  annotations?: Map<string, TranscriptAnnotation[]>;
  setDraftText: (sessionKey: string, text: string) => void;
  setDraftMentions: (sessionKey: string, mentions: FileMention[]) => void;
  clearAttachments: (sessionKey: string) => void;
  addAttachment: (sessionKey: string, attachment: WorkspaceAttachment) => void;
  setAnnotations?: (sessionKey: string, annotations: TranscriptAnnotation[]) => void;
  draftMetadata?: Map<string, unknown>;
  setDraftMetadata?: (sessionKey: string, metadata: unknown) => void;
}

const VALID_AGENT_PLATFORMS = new Set<AgentPlatform>([
  "claude",
  "codex",
  "opencode",
  "cursor",
  "grok",
  "pi",
  "antigravity",
]);

const DRAFT_METADATA_CACHE = new WeakMap<NativeComposeDraft, Readonly<Record<string, unknown>>>();

function restorePendingTranscriptConfirmation(
  value: unknown,
): NativeComposeDraft["pendingTranscriptConfirmation"] | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (
    typeof record.requestId !== "string" ||
    record.requestId.length === 0 ||
    record.requestId.length > 200
  ) {
    return undefined;
  }
  if (typeof record.sessionId !== "string" || record.sessionId.length > 200) return undefined;
  if (
    !Array.isArray(record.priorMessageIds) ||
    record.priorMessageIds.some((id) => typeof id !== "string" || id.length > 200)
  ) {
    return undefined;
  }
  return {
    requestId: record.requestId,
    sessionId: record.sessionId,
    priorMessageIds: record.priorMessageIds as string[],
  };
}

const COMMAND_TOKEN_SIGILS = ["/", "$"] as const;
const MAX_COMMAND_TOKEN_LENGTH = 256;

/** True while `text` still leads with exactly the token that was selected. */
export function commandSelectionMatchesText(
  selection: NativeCommandSelection,
  text: string,
): boolean {
  return parseCommandToken(text, [...COMMAND_TOKEN_SIGILS])?.token === selection.token;
}

function restoreCommandSelection(value: unknown): NativeCommandSelection | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const intent = parseNativeAgentCommandIntent({
    kind: "selected",
    commandId: record.commandId,
    ...(record.bindingRevision === undefined ? {} : { bindingRevision: record.bindingRevision }),
  });
  if (intent?.kind !== "selected") return undefined;
  const token = record.token;
  if (
    typeof token !== "string" ||
    token.length < 2 ||
    token.length > MAX_COMMAND_TOKEN_LENGTH ||
    /\s/.test(token) ||
    !COMMAND_TOKEN_SIGILS.includes(token[0] as "/" | "$")
  ) {
    return undefined;
  }
  const platform =
    typeof record.platform === "string" &&
    VALID_AGENT_PLATFORMS.has(record.platform as AgentPlatform)
      ? (record.platform as AgentPlatform)
      : undefined;
  const sessionId =
    typeof record.sessionId === "string" && record.sessionId.length <= 200
      ? record.sessionId
      : undefined;
  return {
    commandId: intent.commandId,
    ...(intent.bindingRevision ? { bindingRevision: intent.bindingRevision } : {}),
    token,
    ...(platform ? { platform } : {}),
    ...(sessionId ? { sessionId } : {}),
  };
}

function persistedDraftMetadata(draft: NativeComposeDraft): Readonly<Record<string, unknown>> {
  const cached = DRAFT_METADATA_CACHE.get(draft);
  if (cached) return cached;
  const metadata = Object.freeze({
    ...(draft.platform ? { platform: draft.platform } : {}),
    ...(draft.modelId ? { modelId: draft.modelId } : {}),
    ...(draft.reasoningId ? { reasoningId: draft.reasoningId } : {}),
    ...(draft.requestId ? { requestId: draft.requestId } : {}),
    ...(draft.pendingTranscriptConfirmation
      ? { pendingTranscriptConfirmation: draft.pendingTranscriptConfirmation }
      : {}),
    fastMode: draft.fastMode,
    mode: draft.mode,
    ...(draft.executionProfileId ? { executionProfileId: draft.executionProfileId } : {}),
    ...(draft.approvalMode ? { approvalMode: draft.approvalMode } : {}),
    ...(typeof draft.promptSuggestions === "boolean"
      ? { promptSuggestions: draft.promptSuggestions }
      : {}),
    ...(typeof draft.includeLocalSettings === "boolean"
      ? { includeLocalSettings: draft.includeLocalSettings }
      : {}),
    ...(draft.queuedLiteral ? { queuedLiteral: true } : {}),
    ...(draft.guidance && !composerContentIsEmpty(draft) ? { guidance: draft.guidance } : {}),
    ...(draft.commandSelection ? { commandSelection: draft.commandSelection } : {}),
    ...(draft.followUp ? { followUp: draft.followUp } : {}),
  });
  DRAFT_METADATA_CACHE.set(draft, metadata);
  return metadata;
}

function hasPersistableDraftMetadata(draft: NativeComposeDraft): boolean {
  return Boolean(
    draft.platform ||
    draft.modelId ||
    draft.reasoningId ||
    draft.requestId ||
    draft.pendingTranscriptConfirmation ||
    draft.executionProfileId ||
    draft.approvalMode ||
    draft.promptSuggestions !== undefined ||
    draft.includeLocalSettings !== undefined ||
    draft.queuedLiteral ||
    draft.guidance ||
    draft.commandSelection ||
    draft.followUp,
  );
}

export interface NativeComposeDraftPersistValue {
  text: string;
  mentions: FileMention[];
  attachments: WorkspaceAttachment[];
  annotations: TranscriptAnnotation[];
  metadata: Readonly<Record<string, unknown>>;
}

export function nativeComposeDraftPersistValue(
  draft: NativeComposeDraft,
): NativeComposeDraftPersistValue {
  return {
    text: draft.text,
    mentions: draft.mentions,
    attachments: persistableDraftAttachments(draft.attachments),
    annotations: draft.annotations,
    metadata: persistedDraftMetadata(draft),
  };
}

/** Bounds a restored guidance part; the largest known block is 24 KiB of command output. */
const MAX_GUIDANCE_LENGTH = 100_000;

function restoreGuidance(value: unknown): PromptGuidance | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const { before, after } = value as Record<string, unknown>;
  if (typeof before !== "string" || typeof after !== "string") return undefined;
  if (before.length > MAX_GUIDANCE_LENGTH || after.length > MAX_GUIDANCE_LENGTH) return undefined;
  return before || after ? { before, after } : undefined;
}

function restoreDraftMetadata(value: unknown): Partial<NativeComposeDraft> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const metadata = value as Record<string, unknown>;
  const platform =
    typeof metadata.platform === "string" &&
    VALID_AGENT_PLATFORMS.has(metadata.platform as AgentPlatform)
      ? (metadata.platform as AgentPlatform)
      : undefined;
  const modelId =
    typeof metadata.modelId === "string" && metadata.modelId.length <= 1_024
      ? metadata.modelId
      : undefined;
  const reasoningId =
    typeof metadata.reasoningId === "string" && metadata.reasoningId.length <= 256
      ? metadata.reasoningId
      : undefined;
  const requestId =
    typeof metadata.requestId === "string" && metadata.requestId.length <= 200
      ? metadata.requestId
      : undefined;
  const fastMode = typeof metadata.fastMode === "boolean" ? metadata.fastMode : undefined;
  const mode = metadata.mode === "build" || metadata.mode === "plan" ? metadata.mode : undefined;
  const executionProfileId =
    typeof metadata.executionProfileId === "string" &&
    metadata.executionProfileId.trim().length > 0 &&
    metadata.executionProfileId.length <= 256
      ? metadata.executionProfileId
      : undefined;
  const approvalMode =
    typeof metadata.approvalMode === "string" &&
    metadata.approvalMode.trim().length > 0 &&
    metadata.approvalMode.length <= 64
      ? metadata.approvalMode
      : undefined;
  const pendingTranscriptConfirmation = restorePendingTranscriptConfirmation(
    metadata.pendingTranscriptConfirmation,
  );
  const commandSelection = restoreCommandSelection(metadata.commandSelection);
  const followUp = restoreFollowUp(metadata.followUp);
  const guidance = restoreGuidance(metadata.guidance);
  if (
    !platform &&
    !modelId &&
    !reasoningId &&
    !requestId &&
    !pendingTranscriptConfirmation &&
    typeof metadata.promptSuggestions !== "boolean" &&
    typeof metadata.includeLocalSettings !== "boolean" &&
    fastMode === undefined &&
    !mode &&
    !executionProfileId &&
    !approvalMode &&
    !commandSelection &&
    !followUp &&
    !guidance
  )
    return undefined;
  return {
    platform,
    modelId,
    reasoningId,
    requestId,
    ...(pendingTranscriptConfirmation ? { pendingTranscriptConfirmation } : {}),
    fastMode,
    mode,
    executionProfileId,
    approvalMode,
    ...(typeof metadata.promptSuggestions === "boolean"
      ? { promptSuggestions: metadata.promptSuggestions }
      : {}),
    ...(typeof metadata.includeLocalSettings === "boolean"
      ? { includeLocalSettings: metadata.includeLocalSettings }
      : {}),
    ...(metadata.queuedLiteral === true ? { queuedLiteral: true } : {}),
    ...(guidance ? { guidance } : {}),
    ...(commandSelection ? { commandSelection } : {}),
    ...(followUp ? { followUp } : {}),
  };
}

const MAX_FOLLOW_UP_TEXT_LENGTH = 1_000_000;
const MAX_FOLLOW_UP_ITEMS = 200;

function isRestorableMention(value: unknown): value is FileMention {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.id === "string" &&
    typeof record.filename === "string" &&
    typeof record.relativePath === "string"
  );
}

function isRestorableAttachment(value: unknown): value is WorkspaceAttachment {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.id === "string" &&
    (record.type === "file" || record.type === "image") &&
    typeof record.path === "string" &&
    record.path.length > 0 &&
    typeof record.name === "string" &&
    (record.previewUrl === undefined || typeof record.previewUrl === "string") &&
    (record.annotationId === undefined || typeof record.annotationId === "string")
  );
}

function restoreFollowUp(value: unknown): NativeComposeFollowUp | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.text !== "string" || record.text.length > MAX_FOLLOW_UP_TEXT_LENGTH) {
    return undefined;
  }
  const list = <T>(candidate: unknown, accept: (item: unknown) => item is T): T[] =>
    Array.isArray(candidate) ? candidate.filter(accept).slice(0, MAX_FOLLOW_UP_ITEMS) : [];
  const followUp: NativeComposeFollowUp = {
    text: record.text,
    mentions: list(record.mentions, isRestorableMention),
    attachments: list(record.attachments, isRestorableAttachment),
    annotations: list(record.annotations, isTranscriptAnnotation),
  };
  const commandSelection = restoreCommandSelection(record.commandSelection);
  if (commandSelection) followUp.commandSelection = commandSelection;
  return composerContentIsEmpty(followUp) ? undefined : followUp;
}

/** Whether nothing would be sent from this content. */
export function composerContentIsEmpty(
  content: Pick<NativeComposeFollowUp, "text" | "mentions" | "attachments" | "annotations">,
): boolean {
  return (
    content.text.trim().length === 0 &&
    content.mentions.length === 0 &&
    content.attachments.length === 0 &&
    content.annotations.length === 0
  );
}

const EMPTY_FOLLOW_UP: NativeComposeFollowUp = {
  text: "",
  mentions: [],
  attachments: [],
  annotations: [],
};

/** What the composer shows of `draft`: the follow-up while the sent draft is hidden. */
export function nativeComposerContent(draft: NativeComposeDraft): NativeComposeFollowUp {
  if (draft.composerHidden) return draft.followUp ?? EMPTY_FOLLOW_UP;
  return draft;
}

function withoutDuplicateIds<T extends { id: string }>(first: T[], second: T[]): T[] {
  if (second.length === 0) return first;
  if (first.length === 0) return second;
  const ids = new Set(first.map(({ id }) => id));
  return [...first, ...second.filter(({ id }) => !ids.has(id))];
}

/** The undelivered draft with the follow-up joined after it; neither text is lost. */
function mergedContent(
  draft: NativeComposeDraft,
  followUp: NativeComposeFollowUp,
): NativeComposerContentUpdate {
  const sentText = draft.text.replace(/\s+$/, "");
  const separator = sentText && followUp.text.trim() ? "\n\n" : "";
  const offset = separator ? sentText.length + separator.length : 0;
  return {
    text: separator ? sentText + separator + followUp.text : sentText || followUp.text,
    mentions: withoutDuplicateIds(
      draft.mentions,
      followUp.mentions.map((mention) =>
        mention.start === undefined ? mention : { ...mention, start: mention.start + offset },
      ),
    ),
    attachments: withoutDuplicateIds(draft.attachments, followUp.attachments),
    annotations: withoutDuplicateIds(draft.annotations, followUp.annotations),
  };
}

/**
 * The draft after a top-level update. Content edits drop dispatch ownership so
 * a late transcript echo cannot delete the next prompt. An in-flight first
 * submission is the exception: clearing requestId there strands settlement
 * and leaves submissionPending stuck after the backend answers.
 */
function applyDraftUpdate(
  existing: NativeComposeDraft | undefined,
  update: Partial<NativeComposeDraft>,
): NativeComposeDraft {
  const contentChanged =
    update.text !== undefined || update.mentions !== undefined || update.attachments !== undefined;
  const annotationContentChanged = update.annotations !== undefined;
  const next = { ...EMPTY_DRAFT, ...existing, ...update };
  if (
    (contentChanged || annotationContentChanged) &&
    update.requestId === undefined &&
    !next.submissionPending
  ) {
    delete next.requestId;
    delete next.pendingTranscriptConfirmation;
  }
  if (update.commandSelection || update.text === "") delete next.queuedLiteral;
  // Guidance belongs to the prompt it came with. Attachments alone do not end
  // that prompt: rebuilding their previews takes them all out for a moment.
  if (
    next.guidance &&
    !update.guidance &&
    (update.text !== undefined ||
      update.mentions !== undefined ||
      update.annotations !== undefined) &&
    (!existing || composerContentIsEmpty(existing) || composerContentIsEmpty(next))
  ) {
    delete next.guidance;
  }
  // A selection lasts exactly as long as its token: argument edits keep
  // it, any edit to the token itself makes the text a different command.
  if (
    update.text !== undefined &&
    !("commandSelection" in update) &&
    next.commandSelection &&
    !commandSelectionMatchesText(next.commandSelection, next.text)
  ) {
    delete next.commandSelection;
  }
  // A follow-up set aside behind an unconfirmed prompt returns once the user
  // empties that prompt: there is nothing left for it to wait behind.
  if (
    (contentChanged || annotationContentChanged) &&
    !next.composerHidden &&
    next.followUp &&
    composerContentIsEmpty(next)
  ) {
    const { followUp } = next;
    delete next.followUp;
    delete next.guidance;
    delete next.requestId;
    delete next.pendingTranscriptConfirmation;
    delete next.commandSelection;
    Object.assign(next, followUp);
  }
  return next;
}

function applyFollowUpUpdate(
  existing: NativeComposeFollowUp | undefined,
  update: NativeComposerContentUpdate,
): NativeComposeFollowUp | undefined {
  const next: NativeComposeFollowUp = { ...EMPTY_FOLLOW_UP, ...existing, ...update };
  if (
    update.text !== undefined &&
    !("commandSelection" in update) &&
    next.commandSelection &&
    !commandSelectionMatchesText(next.commandSelection, next.text)
  ) {
    delete next.commandSelection;
  }
  if (!next.commandSelection) delete next.commandSelection;
  return composerContentIsEmpty(next) && !next.commandSelection ? undefined : next;
}

export function nativeComposeDraft(
  state: NativeComposeState,
  sessionKey: string,
): NativeComposeDraft {
  return state.drafts.get(sessionKey) ?? EMPTY_DRAFT;
}

/**
 * Composer drafts, one instance per node scope: a session key names a tab on
 * its node, and two nodes may both have `env-1:tab-1`.
 */
export const nativeComposeStore = defineScopedStore<NativeComposeState>(
  "native-compose",
  () => (set, get) => ({
    drafts: new Map(),
    updateDraft: (sessionKey, update) =>
      set((state) => {
        const drafts = new Map(state.drafts);
        drafts.set(sessionKey, applyDraftUpdate(drafts.get(sessionKey), update));
        return { drafts };
      }),
    editComposerDraft: (sessionKey, update) =>
      set((state) => {
        const drafts = new Map(state.drafts);
        const existing = drafts.get(sessionKey);
        if (existing?.composerHidden) {
          const followUp = applyFollowUpUpdate(existing.followUp, update);
          const next = { ...existing };
          if (followUp) next.followUp = followUp;
          else delete next.followUp;
          drafts.set(sessionKey, next);
        } else {
          drafts.set(sessionKey, applyDraftUpdate(existing, update));
        }
        return { drafts };
      }),
    hideSentDraft: (sessionKey) =>
      set((state) => {
        const existing = state.drafts.get(sessionKey);
        if (!existing || existing.composerHidden) return state;
        const drafts = new Map(state.drafts);
        drafts.set(sessionKey, { ...existing, composerHidden: true });
        return { drafts };
      }),
    uncoverSentDraft: (sessionKey) =>
      set((state) => {
        const existing = state.drafts.get(sessionKey);
        if (!existing?.composerHidden) return state;
        const drafts = new Map(state.drafts);
        const shown: NativeComposeDraft = { ...existing };
        delete shown.composerHidden;
        drafts.set(sessionKey, shown);
        return { drafts };
      }),
    joinFollowUp: (sessionKey) =>
      set((state) => {
        const existing = state.drafts.get(sessionKey);
        if (!existing?.followUp || existing.composerHidden) return state;
        const drafts = new Map(state.drafts);
        const shown: NativeComposeDraft = { ...existing };
        const followUp = existing.followUp;
        delete shown.followUp;
        // An edit like any other: the joined text is a new prompt, so it drops
        // the shown draft's request id (`applyDraftUpdate`).
        drafts.set(sessionKey, applyDraftUpdate(shown, mergedContent(shown, followUp)));
        return { drafts };
      }),
    clearSentDraft: (sessionKey) => {
      const existing = get().drafts.get(sessionKey);
      const followUp = existing?.followUp;
      if (!followUp) {
        get().clearDraft(sessionKey);
        return false;
      }
      set((state) => {
        const drafts = new Map(state.drafts);
        drafts.set(sessionKey, {
          ...EMPTY_DRAFT,
          ...followUp,
          // A Send pressed for the follow-up while the first was in flight.
          ...(existing.heldSubmit ? { heldSubmit: existing.heldSubmit } : {}),
        });
        return { drafts };
      });
      return true;
    },
    clearDraft: (sessionKey) =>
      set((state) => {
        if (!state.drafts.has(sessionKey)) return state;
        const drafts = new Map(state.drafts);
        drafts.delete(sessionKey);
        return { drafts };
      }),
    clearSession: (sessionKey) => {
      get().clearDraft(sessionKey);
    },
    consumeBrowserAnnotations: (environmentId, annotationIds) =>
      set((state) => {
        if (annotationIds.length === 0) return state;
        const ids = new Set(annotationIds);
        let changed = false;
        const drafts = new Map(state.drafts);
        for (const [sessionKey, draft] of Array.from(drafts)) {
          if (getEnvironmentIdFromSessionKey(sessionKey) !== environmentId) continue;
          // Only genuinely unmigrated legacy copies are consumed. A note the
          // backend imported into a durable thread (`migratedTo`) and anything
          // it owns stay put; new web annotations never enter drafts at all.
          const consumed = new Set(
            draft.annotations
              .filter(
                (annotation) =>
                  annotation.source === "browser" &&
                  !annotation.migratedTo &&
                  ids.has(annotation.id),
              )
              .map((annotation) => annotation.id),
          );
          if (consumed.size === 0) continue;
          const annotations = draft.annotations.filter(
            (annotation) => annotation.source !== "browser" || !consumed.has(annotation.id),
          );
          const attachments = draft.attachments.filter(
            (attachment) => !attachment.annotationId || !consumed.has(attachment.annotationId),
          );
          if (
            annotations.length === draft.annotations.length &&
            attachments.length === draft.attachments.length
          ) {
            continue;
          }
          changed = true;
          drafts.set(sessionKey, { ...draft, annotations, attachments });
        }
        return changed ? { drafts } : state;
      }),
  }),
);

/** Reads the nearest node scope's drafts; other code uses `scope.store(nativeComposeStore)`. */
export const useNativeComposeStore = scopedStoreHook(nativeComposeStore);

type ComposeStoreApi = StoreApi<NativeComposeState>;

function applyRestoredDraftMetadata(
  store: ComposeStoreApi,
  sessionKey: string,
  metadata: unknown,
): void {
  const restored = restoreDraftMetadata(metadata);
  if (restored) store.getState().updateDraft(sessionKey, restored);
}

/**
 * The drafts a persistence view is built from: every draft, or only the one a
 * listener follows. A mounted tab's listener reads its own key alone, so it
 * must not rebuild the field maps over every tab's draft on each write.
 */
function viewedDrafts(
  state: NativeComposeState,
  sessionKey: string | undefined,
): Array<[string, NativeComposeDraft]> {
  if (sessionKey === undefined) return Array.from(state.drafts);
  const draft = state.drafts.get(sessionKey);
  return draft ? [[sessionKey, draft]] : [];
}

function persistableDraftMetadataMap(
  drafts: Array<[string, NativeComposeDraft]>,
): Map<string, unknown> {
  return new Map(
    drafts
      .filter(([, draft]) => hasPersistableDraftMetadata(draft))
      .map(([key, draft]) => [key, persistedDraftMetadata(draft)]),
  );
}

function persistenceState(
  store: ComposeStoreApi,
  drafts: Array<[string, NativeComposeDraft]>,
): NativeComposePersistenceState {
  const updateDraft = (sessionKey: string, update: Partial<NativeComposeDraft>) =>
    store.getState().updateDraft(sessionKey, update);
  return {
    draftText: new Map(drafts.map(([key, draft]) => [key, draft.text])),
    draftMentions: new Map(drafts.map(([key, draft]) => [key, draft.mentions])),
    attachments: new Map(drafts.map(([key, draft]) => [key, draft.attachments])),
    annotations: new Map(drafts.map(([key, draft]) => [key, draft.annotations])),
    setDraftText: (sessionKey, text) => updateDraft(sessionKey, { text }),
    setDraftMentions: (sessionKey, mentions) => updateDraft(sessionKey, { mentions }),
    clearAttachments: (sessionKey) => updateDraft(sessionKey, { attachments: [] }),
    addAttachment: (sessionKey, attachment) => {
      const current = nativeComposeDraft(store.getState(), sessionKey);
      updateDraft(sessionKey, { attachments: [...current.attachments, attachment] });
    },
    setAnnotations: (sessionKey, annotations) => updateDraft(sessionKey, { annotations }),
  };
}

function lockedPersistenceState(
  store: ComposeStoreApi,
  drafts: Array<[string, NativeComposeDraft]>,
): NativeComposePersistenceState {
  return {
    ...persistenceState(store, drafts),
    draftMetadata: persistableDraftMetadataMap(drafts),
    setDraftMetadata: (sessionKey, metadata) =>
      applyRestoredDraftMetadata(store, sessionKey, metadata),
  };
}

function unassignedPersistenceState(
  store: ComposeStoreApi,
  drafts: Array<[string, NativeComposeDraft]>,
): NativeComposePersistenceState {
  return {
    ...persistenceState(store, drafts),
    draftMetadata: new Map(drafts.map(([key, draft]) => [key, persistedDraftMetadata(draft)])),
    setDraftMetadata: (sessionKey, metadata) =>
      applyRestoredDraftMetadata(store, sessionKey, metadata),
  };
}

/** The persistence hook's view of one compose store: `getState` and `subscribe`. */
export interface NativeComposePersistenceStore {
  getState: () => NativeComposePersistenceState;
  /**
   * With `sessionKey`, the listener runs only when that tab's draft changed,
   * and the states it receives hold that draft alone.
   */
  subscribe: (
    listener: (
      state: NativeComposePersistenceState,
      previous: NativeComposePersistenceState,
    ) => void,
    sessionKey?: string,
  ) => () => void;
}

function persistenceView(
  store: ComposeStoreApi,
  view: (
    store: ComposeStoreApi,
    drafts: Array<[string, NativeComposeDraft]>,
  ) => NativeComposePersistenceState,
): NativeComposePersistenceStore {
  return {
    getState: () => view(store, viewedDrafts(store.getState(), undefined)),
    subscribe: (listener, sessionKey) =>
      store.subscribe((state, previous) => {
        // Each draft is replaced, never mutated, so an unchanged object is an
        // unchanged draft and its metadata (cached per object) is unchanged too.
        if (
          sessionKey !== undefined &&
          state.drafts.get(sessionKey) === previous.drafts.get(sessionKey)
        ) {
          return;
        }
        listener(
          view(store, viewedDrafts(state, sessionKey)),
          view(store, viewedDrafts(previous, sessionKey)),
        );
      }),
  };
}

// One adapter per store instance, so a hook that depends on it keeps its
// effect across renders. Keyed by the scope's instance, dropped with it.
const lockedViews = new WeakMap<ComposeStoreApi, NativeComposePersistenceStore>();
const unassignedViews = new WeakMap<ComposeStoreApi, NativeComposePersistenceStore>();

/**
 * Compatibility surface for the existing backend-backed compose-draft hook,
 * over one node's compose store.
 *
 * The consolidated store deliberately keeps all draft fields in one record so
 * provider lock-in is atomic. The persistence hook predates that store and
 * consumes field maps; this adapter exposes those maps without creating a
 * second source of truth.
 */
export function nativeComposePersistence(store: ComposeStoreApi): NativeComposePersistenceStore {
  let view = lockedViews.get(store);
  if (!view) {
    view = persistenceView(store, lockedPersistenceState);
    lockedViews.set(store, view);
  }
  return view;
}

/**
 * Stable persistence for a provider-neutral tab before its first send locks
 * the pane. Provider choice and composer options live alongside the draft so a
 * reload cannot accidentally look under the default provider's namespace.
 */
export function unassignedNativeComposePersistence(
  store: ComposeStoreApi,
): NativeComposePersistenceStore {
  let view = unassignedViews.get(store);
  if (!view) {
    view = persistenceView(store, unassignedPersistenceState);
    unassignedViews.set(store, view);
  }
  return view;
}

const commandComposeStore = () => appCommandScope().store(nativeComposeStore);

/**
 * @deprecated The app command scope's `nativeComposePersistence`, resolved per
 * call. Name the node: `nativeComposePersistence(scope.store(nativeComposeStore))`.
 */
export const nativeComposePersistenceStore: NativeComposePersistenceStore = {
  getState: () => nativeComposePersistence(commandComposeStore()).getState(),
  subscribe: (listener, sessionKey) =>
    nativeComposePersistence(commandComposeStore()).subscribe(listener, sessionKey),
};

/**
 * @deprecated The app command scope's `unassignedNativeComposePersistence`,
 * resolved per call. Name the node instead.
 */
export const unassignedNativeComposePersistenceStore: NativeComposePersistenceStore = {
  getState: () => unassignedNativeComposePersistence(commandComposeStore()).getState(),
  subscribe: (listener, sessionKey) =>
    unassignedNativeComposePersistence(commandComposeStore()).subscribe(listener, sessionKey),
};
