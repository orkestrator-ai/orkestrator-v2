import type {
  BridgeRunDiagnostics,
  CancellationReason,
} from "@orkestrator/protocol/node/bridge-diagnostics";
/**
 * The transcript model this bridge serves, and the per-session state that
 * produces it.
 *
 * The shape is the provider-neutral one Orkestrator's shared renderer already
 * consumes for every agent platform. Keeping it identical is the whole point
 * of the adapter: Pi's event vocabulary is translated here, once, so nothing
 * downstream needs to know which engine produced a transcript.
 */
import type { AgentSession, AgentSessionRuntime } from "@earendil-works/pi-coding-agent";
import type { InteractionDeadline } from "@orkestrator/protocol/agent-interaction-deadline";
import type { AgentInteractionToolHints } from "@orkestrator/protocol/agent-interactions";
import type {
  NativeAgentComposerState,
  NativeAgentCostSource,
  NativeAgentInterruption,
  NativeAgentInterruptionSource,
  NativeAgentRateLimitWindow,
  NativeAgentSlashCommand,
  NativeAgentTurnUsage,
} from "@orkestrator/protocol/native-agent";
import { RuntimeHealthRecorder } from "@orkestrator/protocol/runtime-health";
import type { MeasuredWorkspaceChange } from "@orkestrator/protocol/tool-diff";
import { bridgeGeneration, MAX_STEER_JOURNAL } from "./config.js";
import { stateChanged } from "./observation.js";
import type { ToolInputRendering } from "./tool-rendering.js";
import type { ResponseUsage } from "./turn-usage.js";

export type JsonObject = Record<string, unknown>;
export type SessionStatus = "idle" | "running" | "error";

export const TODO_STATUSES = ["pending", "in_progress", "completed", "cancelled"] as const;
export type TodoStatus = (typeof TODO_STATUSES)[number];

export interface TodoItem {
  content: string;
  status: TodoStatus;
}

export interface BridgeMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  parts: BridgeMessagePart[];
  createdAt: string;
  /**
   * The model that produced this assistant response, as `provider/modelId`:
   * what the provider reported (`AssistantMessage.responseModel`, set when an
   * alias resolved or a fallback answered), else the model Pi asked for. A
   * row opened before Pi named any model, and a row an older bridge wrote,
   * carries the composer selection instead.
   */
  modelId?: string;
}

export interface BridgeTextPart {
  type: "text" | "thinking";
  content: string;
  sourcePartId: string;
  sourceMessageId: string;
  createdAt?: string;
}

/**
 * A prompt attachment as the transcript records it. The bytes go to the agent
 * but are never kept here: the renderer resolves `fileUrl` for its own
 * preview, and inlining a data URL could spend half the transcript budget on
 * one screenshot.
 */
export interface BridgeFilePart {
  type: "file";
  content: string;
  fileUrl?: string;
  sourcePartId: string;
  sourceMessageId: string;
  createdAt?: string;
}

export interface BridgeToolDiff {
  filePath?: string;
  additions?: number;
  deletions?: number;
  before?: string;
  after?: string;
  diff?: string;
}

export interface BridgeToolPart {
  type: "tool-invocation";
  content: string;
  sourcePartId: string;
  sourceMessageId: string;
  toolUseId: string;
  createdAt?: string;
  toolName?: string;
  toolArgs?: JsonObject;
  toolState?: "success" | "failure" | "pending";
  toolTitle?: string;
  toolOutput?: string;
  toolError?: string;
  toolDiff?: BridgeToolDiff;
  /**
   * A bounded line about the result its text may not carry: a truncated
   * `bash` whose full output could not be saved (`fullOutputError`), or a
   * `read` image the model cannot see (`imageUnsupportedByModel`). See
   * `tool-rendering.ts`. Pi-only: no shared tool part field names it.
   */
  toolNotice?: string;
  /**
   * The tool call that made this one, when Pi ran it on that call's behalf
   * (`ctx.executeTool()`, which is how a `codemode` script calls its tools).
   * Named as every other bridge names the same link, so the renderer's
   * grouping needs nothing Pi-specific.
   */
  parentTaskUseId?: string;
  /**
   * How long the call ran, as Pi measured it (`tool_execution_end.durationMs`,
   * Pi 1.1). Only on a settled call, and absent when Pi did not report one —
   * a tool that never ran, or a result restored from an older session.
   */
  toolDurationMs?: number;
  /**
   * What a shell call changed in the worktree, measured around it by
   * `command-changes.ts`. Only set when something changed; persisted with the
   * transcript and journaled so a resumed session gets it back.
   */
  commandChanges?: MeasuredWorkspaceChange;
}

/**
 * A context compaction boundary.
 *
 * Its own kind rather than a tool card: the previous synthetic card dropped
 * both token counts and read as something the agent chose to run, when it is a
 * boundary in the conversation itself.
 */
export interface BridgeCompactionPart {
  type: "compaction";
  /** Pi's own summary of what it compacted, or "" when it produced none. */
  content: string;
  sourcePartId: string;
  sourceMessageId: string;
  createdAt?: string;
  compactedTokensBefore?: number;
  tokenCountText?: string;
}

/**
 * A retry that settles.
 *
 * `toolState` is the lifecycle: `pending` from `auto_retry_start`, settled by
 * `auto_retry_end`. The previous synthetic card was published settled and
 * never updated, so a retry that ultimately failed read as one that worked.
 */
export interface BridgeRetryPart {
  type: "retry";
  content: string;
  sourcePartId: string;
  sourceMessageId: string;
  createdAt?: string;
  toolState?: "success" | "failure" | "pending";
  retryAttempt?: number;
}

/** A short provider status line in the transcript flow. */
export interface BridgeStatusPart {
  type: "status";
  content: string;
  sourcePartId: string;
  sourceMessageId: string;
  createdAt?: string;
  severity?: "info" | "warning" | "error";
  /**
   * On a turn-failure line: the wait the provider's last failed response
   * asked for (`provider-limits.ts`), bounded to a day. The session snapshot
   * carries the same value as `failedTurn.retryAfterMs`.
   */
  retryAfterMs?: number;
  /**
   * On the interruption row: who stopped the turn. `content` is the shared
   * `interruptionNoticeText` of it ("Provider-neutral turn shapes" in
   * docs/architecture/agent-engines.md).
   */
  interruption?: NativeAgentInterruption;
}

/** An image the agent produced or read. Bytes stay behind `fileUrl`. */
export interface BridgeImagePart {
  type: "image";
  content: string;
  sourcePartId: string;
  sourceMessageId: string;
  createdAt?: string;
  fileUrl?: string;
  filename?: string;
  imageSource?: "attachment" | "generated" | "viewed";
}

export type BridgeMessagePart =
  | BridgeTextPart
  | BridgeFilePart
  | BridgeToolPart
  | BridgeCompactionPart
  | BridgeRetryPart
  | BridgeStatusPart
  | BridgeImagePart;

export interface PromptJournalEntry {
  requestId: string;
  state: "prepared" | "accepted" | "completed" | "failed" | "dropped" | "ambiguous";
  acceptedAt: number;
  /** Set when this id answered an idle `/steer` locally. */
  local?: boolean;
}

export interface PiCommandCatalogueState {
  /**
   * `ready` once this process has read the list from an attached session;
   * `stale` for a list restored from disk, never read, or retained across a
   * reload that has not happened yet (or failed).
   */
  status: "ready" | "stale";
  /** Advances whenever the rows or the status change. */
  revision: number;
  truncated?: boolean;
  /**
   * The rows came from a resource-only read (`command-preview.ts`): templates
   * and skills, without the extension commands an attach adds. Always `stale`.
   */
  attachPending?: boolean;
}

/** The resource-only command read for a session that has not attached. */
export interface PiCommandPreview {
  /** The resource policy the read used; a different policy reads again. */
  key: string;
  /** Settles when the read has been published or discarded. Never rejects. */
  settled: Promise<void>;
  /** A discarded result must be read again after an attach fails. */
  discarded?: boolean;
}

/**
 * One extension command in flight.
 *
 * Pi runs an extension command's handler inside `prompt()` and reports its
 * failure only through the extension error listener, and a command may finish
 * without any assistant message at all. This record is what lets the turn end
 * with an explicit outcome rather than a silent success or a stuck user row.
 */
export interface PiCommandRun {
  /** Canonical invocation name, without the leading slash. */
  invocation: string;
  /** The first failure the handler (or work it started) reported. */
  error?: string;
  /** Text of display messages the extension emitted while it ran. */
  output: string[];
  /** The user cancelled; the handler itself may still be running. */
  cancelled?: boolean;
}

export interface SteerJournalEntry {
  requestId: string;
  inputDigest: string;
  expectedRunId: string;
  state: "prepared" | "queued" | "delivered" | "dropped" | "ambiguous";
  createdAt: number;
}

export interface TurnUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
}

export interface PersistedUsage {
  turn: TurnUsage;
  /** Provider-native per-turn rows, newest last and bounded to twenty. */
  turns?: NativeAgentTurnUsage[];
  /** Cumulative counters used to derive the next turn's exact deltas. */
  sessionTokens?: number;
  sessionToolCalls?: number;
  modelId?: string;
  durationMs?: number;
  /** Time the last turn spent waiting on model responses; same scope as `durationMs`. */
  apiDurationMs?: number;
  costUsd?: number;
  /** Whether `costUsd` is billed or a catalogue estimate (`cost-source.ts`). */
  costSource?: NativeAgentCostSource;
  /**
   * Priced session entries and the billed ones among them, when the turn was
   * recorded: the baseline the next turn's source is derived from.
   */
  sessionCostParts?: number;
  sessionProviderCostParts?: number;
  /** Whole-session context occupancy, which Pi reports directly. */
  contextTokens?: number;
  contextWindow?: number;
  /** Pi's own percentage of the window, which accounts for compaction. */
  contextPercent?: number;
  /**
   * True when Pi could not report a real occupancy — it answers `tokens: null`
   * between a compaction and the next model response — so `contextTokens` is
   * absent and the meter is showing the per-turn sum instead.
   */
  estimated?: boolean;
  updatedAt: string;
}

/**
 * One tool call parked on a human decision.
 *
 * Held out of the transcript on purpose: an approval is a live control, and a
 * transcript trim is a display concern that must never resolve one.
 */
export interface PendingApproval {
  id: string;
  toolCallId: string;
  toolName: string;
  input: JsonObject;
  createdAt: number;
  /**
   * For a tool from an MCP server, what that server's `tools/list` declared
   * about it (MCP annotations), read when the call was parked. Display only.
   */
  toolHints?: AgentInteractionToolHints;
  /**
   * The countdown that denies this call unless it is answered, which the user
   * may pause. Its `expiresAt` is the one published. Never persisted: a timer
   * means nothing to the process that would read it back.
   */
  deadline: InteractionDeadline;
  /** Answers the parked tool call exactly once. Never persisted. */
  settle: (decision: "allow" | "deny", reason?: string) => void;
  /**
   * Set when this is an extension's `ctx.ui.confirm()` marked `permission`
   * (Pi 1.6.1 `blockedKind`) rather than a tool call: the card shows the
   * dialog's own words, and approving answers `true`.
   */
  dialog?: { title: string; message?: string };
}

/** Pi 1.6.1's `ExtensionUIDialogOptions.blockedKind` (`pi-tui` `ProgramStatus["kind"]`). */
export type PiDialogBlockedKind = "permission" | "question" | "auth";

/** One extension dialog published as a question card. */
export interface PendingDialog {
  id: string;
  method: "select" | "confirm" | "input";
  blockedKind: PiDialogBlockedKind;
  title: string;
  message?: string;
  /** The choices offered; absent for free text. */
  options?: Array<{ label: string; value?: string }>;
  /** Free text that should not be echoed, such as a key asked for sign-in. */
  secret?: boolean;
  createdAt: number;
  deadline: InteractionDeadline;
  /** Answers the dialog exactly once; `undefined` is "no answer". */
  settle: (answer: string | undefined) => void;
}

/** A tool call's arguments and, once rendered, the card parts derived from them. */
export interface RememberedToolInput {
  input: JsonObject;
  rendering?: ToolInputRendering;
}

export interface SessionState {
  diagnostics?: BridgeRunDiagnostics;
  /**
   * Moves on every compaction, rewind or branch switch this object sees;
   * created with the object, so a restart starts a new one
   * (`context-generation.ts`, network-bytes 2032). Runtime-only. Reported by
   * `/activity`.
   */
  contextGeneration?: import("@orkestrator/protocol/context-generation").ContextGeneration;
  /** Workflow-owned tool restriction, independent of Pi thinking/composer modes. */
  readOnly?: boolean;
  /**
   * Per-tab Agent MCP credentials from create/prompt/resume. Runtime-only:
   * persisting them would write the bearer into `state.json`. Attach falls
   * back to the process env when this is absent after a restart.
   */
  agentMcp?: { url: string; token: string; artifacts?: { token: string } };
  /**
   * The session-private skill directories (Agent Capabilities) the latest
   * prompt named, after validation (`capability-skills.ts`). Runtime-only:
   * every prompt of such a session names them again, and the next turn
   * rebuilds the session when they differ from what it was built with.
   */
  capabilitySkillPaths?: string[];
  /** The private skill directories the attached session was built with. */
  capabilitySkillPathsLoaded?: string[];
  /**
   * The session-private prompt template directories the latest prompt named,
   * held and rebuilt exactly like `capabilitySkillPaths`.
   */
  capabilityPromptPaths?: string[];
  /** The private prompt template directories the attached session was built with. */
  capabilityPromptPathsLoaded?: string[];
  /** Private template bytes captured at admission, never persisted. */
  capabilityTemplates?: import("./capability-skills.js").CapabilityPromptSnapshot;
  capabilityTemplatesLoaded?: SessionState["capabilityTemplates"];
  /**
   * What the latest resource load resolved, for the no-touch
   * `/capability-evidence` route. Names and paths only. Runtime-only.
   */
  capabilityEvidence?: {
    generation: number;
    loadedAt: string;
    loadedSkills: Array<{ name: string; path: string }>;
    loadedSkillsIncomplete?: true;
    loadedPrompts: Array<{ name: string; path: string; treeDigest?: string }>;
    loadedPromptsIncomplete?: true;
  };
  /**
   * The workflow-result attempt the current turn runs for, from its prompt.
   * Runtime-only and replaced by every prompt: it scopes the read-only and
   * approval exemption for that attempt's own tools to this turn.
   */
  workflowResultTurn?: import("@orkestrator/protocol/workflow-results").WorkflowResultTurn;
  id: string;
  policy?: import("@orkestrator/protocol/native-agent").NativeAgentExecutionPolicy;
  /**
   * `policy` is not live yet: a copy restored from disk, or the fallback for a
   * session no request gave a policy. It stays in force, but the next policy a
   * request sends replaces it whatever it is, which is how a wider policy
   * reaches a session after a bridge restart (H4). Set false once a request
   * sets a policy or a prompt starts under this one. Never persisted.
   */
  policyPending?: boolean;
  clientSessionKey?: string;
  /**
   * Pi's own session file. Stable across bridge restarts; what re-attach and
   * resume both take, and the only place the model's context actually lives.
   */
  sessionFile?: string;
  /** Empty file whose context-loss warning has already been published. */
  resumeFallbackFile?: string;
  /**
   * A write to Pi's session file failed and the advisory saying so is in the
   * transcript (`appendLostWriteNotice`); once per session, persisted.
   */
  lostWriteNoticed?: boolean;
  /** Pi's own session id, reported by the SDK once a session exists. */
  piSessionId?: string;
  status: SessionStatus;
  error?: string;
  title?: string;
  messages: BridgeMessage[];
  /** Absolute index of `messages[0]`, so evictions cannot shift client windows. */
  droppedMessages: number;
  /** Parts evicted from retained messages over the lifetime of this window. */
  droppedParts: number;
  transcriptTruncated: boolean;
  revision: number;
  /**
   * Bumped whenever retained history is replaced rather than appended to
   * (branch navigation re-renders a different history from index 0). Part of
   * the transcript read's `contentEpoch`, so a reader's absolute positions —
   * a history cursor, a window's `startIndex` — cannot survive the switch.
   * Process-local: a new bridge process already has a new generation.
   */
  transcriptEpoch?: number;
  structured: Map<string, unknown>;
  promptJournal: Map<string, PromptJournalEntry>;
  /**
   * Whether `promptJournal` still holds every request id this bridge session
   * has ever journaled, in this or any earlier bridge process. Only then can
   * `/dispatch` answer `absent` (see `publicDispatch`).
   *
   * True only for a session `createSession` built fresh, with an empty journal,
   * and for one restored from a record that carried the flag and whose journal
   * loaded without losing an entry. False from the start for a resumed, forked
   * or otherwise adopted session, which Pi may have been prompted in without
   * this journal. Cleared for good the moment an entry is evicted; withdrawing
   * an attempt that provably never reached Pi (`withdrawPromptJournal`) keeps
   * it.
   */
  promptJournalComplete: boolean;
  steerJournal: Map<string, SteerJournalEntry>;
  /** Live FIFO used to correlate Pi's authoritative user delivery event. */
  pendingSteerDeliveries: Array<{ requestId: string; text: string; expectedRunId: string }>;
  /** Tool calls parked on a human decision, newest last. */
  approvals: Map<string, PendingApproval>;
  /**
   * Extension dialogs (`ctx.ui.select`/`confirm`/`input`) published as
   * questions (`extension-dialogs.ts`). A `confirm` whose `blockedKind` is
   * `permission` parks in `approvals` instead. Runtime-only.
   */
  dialogs?: Map<string, PendingDialog>;
  /** Merge source for the next todo update; restored from the newest part. */
  todos: TodoItem[];
  composer: NativeAgentComposerState;
  /** One-shot request from the config route; never persisted. */
  persistComposerDefaults?: boolean;
  /** The attached Pi session, or null when this bridge session is detached. */
  session: AgentSession | null;
  /** Production replacement runtime used for lifecycle-correct forks. Never persisted. */
  runtime?: AgentSessionRuntime;
  /** Releases the SDK event subscription that feeds `translate.ts`. */
  unsubscribe?: () => void;
  /** The in-flight attach, shared by every caller that wants this attached. */
  attaching?: Promise<AgentSession>;
  /** Cancels the turn in flight. Never persisted. */
  cancelTurn?: (reason?: CancellationReason) => Promise<void>;
  /**
   * A turn accepted but not yet handed to the agent. Transient and deliberately
   * not persisted: a restart answers the same question through the prompt
   * journal, which records an unfinished turn as ambiguous.
   */
  dispatching: boolean;
  /**
   * The admitted prompt that owns the turn, from the prompt route's
   * synchronous claim until that turn reaches a terminal state.
   *
   * `dispatching` cannot answer "is there a prompt to cancel?": configuration
   * and compaction claim it too. This token can, and every phase — attachment
   * reads, MCP reconciliation, cold attach, the durability barrier, Pi's own
   * preflight and the accepted run — refers to the same one. Process-local and
   * never persisted: a restart answers the same question from the prompt
   * journal, and a stale token must never attach to a new run.
   */
  promptClaim?: number;
  /**
   * The claim a cancel was requested for, recorded even when no cancel handle
   * existed yet. Keyed by claim, never a bare flag, and cleared by identity, so
   * a cancel for one turn can neither be lost during startup nor stop a later
   * turn.
   */
  cancelRequestedClaim?: number;
  /**
   * The abort path for a prompt Pi has been handed but has not yet accepted.
   *
   * `session.prompt()` runs a preflight (input hooks, auth, then — inside Pi
   * 1.4's `_startRun` — a possible auto-compaction and `before_agent_start`)
   * before it reports acceptance, and only an accepted run has a cancel handle
   * here. `abort()` during that last stage aborts the compaction and pre-empts
   * the run at `agent_start`, so a cancel recorded then is applied through this
   * at once instead of waiting for acceptance. Keyed by claim, process-local,
   * and cleared when the prompt is accepted, refused or its abandoned startup
   * finally settles.
   */
  promptStartup?: PromptStartupHandle;
  /** Monotonic count of turns dispatched in this process. */
  promptSequence: number;
  /**
   * The row of the model response the current turn is writing into.
   *
   * One row per model response, not per turn: Pi's `message_start` for an
   * assistant message clears this, so the next response opens a row of its
   * own. Held by id rather than by reference so a transcript trim that evicts
   * the row cannot leave the translator appending to an orphan that no longer
   * appears in the transcript it is bounding.
   */
  currentAssistantMessageId?: string;
  /**
   * True once the current turn has opened an assistant row.
   *
   * What {@link currentAssistantMessageId} used to answer before rows were
   * split per response: a response boundary clears the id mid-turn, so "did
   * the model answer this turn" needs its own flag. Reset with the turn.
   */
  turnOpenedAssistantRow?: boolean;
  /**
   * The row holding each tool call's card, by tool call id.
   *
   * A frame for a call — a late update, its result images, a nested call
   * naming it as parent — must land on the row that holds the call, which is
   * not necessarily the newest one. Runtime-only and bounded; a row trimmed
   * from the transcript simply fails the lookup.
   */
  toolCallRows?: Map<string, string>;
  /**
   * Calls seen to call `remote_shell` through `ctx.executeTool()`, by tool call
   * id. Every later frame of one is shown without its content. Runtime-only
   * and bounded.
   */
  shellCallers?: Set<string>;
  /** Transient identities awaiting Pi's append; converted to stable ids next frame. */
  historyMessages?: Map<string, object>;
  /** Bounded live row -> Pi entry ids; persisted across detach and bridge restart. */
  historyEntries?: Map<string, string>;
  /** The HTTP prompt awaiting its first Pi user frame (local-only prompts have none). */
  pendingHistoryPromptId?: string;
  /** Completed response waiting for its tool-only row to be created. */
  pendingHistoryResponse?: object;
  /**
   * The leaf a rewind or branch switch chose, with Pi's entry count then.
   *
   * Pi moves its leaf in memory only; reopening the session file puts it back
   * at the newest entry. Until something is appended under the chosen leaf
   * (which persists it), every reopen re-applies it (`restoreHistoryLeaf`).
   * `entryId` is null for a rewind to before the first prompt.
   */
  historyLeaf?: { entryId: string | null; entries: number };
  /**
   * The text and thinking blocks still being appended to, by kind.
   *
   * Pi interleaves reasoning with prose, so "the last part" is not a reliable
   * way to find the block a delta continues. Held by `sourcePartId` rather than
   * by reference so a transcript trim that drops the part simply fails the
   * lookup and starts a new block.
   */
  openTextParts: Map<string, string>;
  /**
   * The arguments each in-flight tool call was started with.
   *
   * Pi's `tool_execution_end` frame carries only `toolCallId`, `toolName`,
   * `result` and `isError` — the arguments are on the start frame and nowhere
   * else. Re-rendering a settled card without them collapsed every title to
   * the bare tool name and dropped the file path off edit and write diffs, so
   * the start frame's input is held here until the call settles. Runtime-only
   * and bounded: `toPersisted` does not carry it, and a restart re-renders
   * from the transcript it already wrote.
   *
   * Each entry also holds the card's title and bounded arguments once
   * rendered, so a streaming `tool_execution_update` re-renders only its
   * result. It lives and dies with the input it was rendered from: every
   * delete or clear of this map frees it.
   */
  toolInputs: Map<string, RememberedToolInput>;
  /**
   * Measured shell changes whose card has not been rendered yet, by tool call
   * id. Pi emits `tool_execution_start` before the pre-tool hook, so the card
   * normally exists first; this only catches a measurement that lands before
   * it. Runtime-only and bounded, like {@link toolInputs}.
   */
  pendingCommandChanges?: Map<string, MeasuredWorkspaceChange>;
  /** Bytes appended since the transcript was last measured against its budget. */
  uncheckedTranscriptBytes: number;
  usage?: PersistedUsage;
  /** Runtime-only accounting for completed assistant frames and their stored equivalents. */
  currentTurnResponses?: ResponseUsage;
  turnEntryOffset?: number;
  /**
   * Sum of `AssistantMessage.durationMs` over the current turn's model
   * responses — the provider-side share of the turn's wall clock. Runtime-only.
   */
  currentTurnApiDurationMs?: number;
  /**
   * The model of the response being written (`provider/modelId`, see
   * `responseModelId`), so a row opened lazily after Pi named it is
   * attributed to it. Runtime-only.
   */
  currentResponseModelId?: string;
  /**
   * Pi's own verdict on the current turn's run: `agent_settled.aborted`
   * (Pi 1.1). True whoever aborted it — this bridge, an extension's
   * `ctx.abort()`, or Pi itself — so the turn ends as cancelled rather than
   * completed. Runtime-only, reset when a turn is dispatched.
   */
  turnAborted?: boolean;
  /**
   * Someone asked this turn to stop, so a failure it then reports is not one,
   * and nor is its process dying before it settles. Not itself persisted
   * (`PersistedSession.stoppedTurn` is written from it).
   */
  turnCancelRequested?: boolean;
  /**
   * The current turn's last response failure, from an assistant message Pi
   * ended with `stopReason: "error"` (a provider error, or a run that threw,
   * such as an OAuth refresh that failed). A retry's later answer replaces it.
   * Runtime-only, reset when a turn is dispatched.
   */
  turnError?: string;
  /**
   * The wait the current turn's latest failed provider response asked for
   * (`retry-after`), from Pi's `after_provider_response` hook. Never persisted.
   */
  turnRetryAfterMs?: number;
  /**
   * Who asked the current run to stop, in the shared interruption vocabulary
   * (`NativeAgentInterruptionSource`): `user` for the bridge's cancel routes, `system` for the
   * bridge's own timeout or turn-end abort, `session` for an extension's
   * `ctx.abort()` (bound `abortHandler`). Unset when Pi reported an aborted
   * run nobody here asked for, which `finishTurn` reads as `provider`.
   */
  turnAbortSource?: "user" | "session" | "system";
  /** The interruption of the last turn that ended cancelled. */
  lastInterruption?: NativeAgentInterruption;
  /**
   * Pi entry id (the turn's last entry) → who interrupted that turn, so a
   * re-render from Pi's file (`hydrateHistory`) writes the same interruption
   * row the live turn did. Persisted, newest last, bounded.
   */
  interruptedEntries?: Map<string, NativeAgentInterruptionSource>;
  /**
   * Identity and provider timing of the turn that set `error`, published as
   * the session snapshot's `failedTurn` (`id`, `occurredAt`, and
   * `retryAfterMs` when the provider asked for a wait) while `error` is still
   * the text it was recorded with. Runtime-only, except for a `lost` turn.
   */
  failedTurn?: {
    id: string;
    occurredAt: string;
    retryAfterMs?: number;
    error: string;
    /**
     * This turn was running when an earlier process of the bridge died
     * (`lostTurn` in persistence.ts). Published as `interruption: "restart"`.
     */
    lost?: LostTurn;
  };
  /** Provider rate-limit windows from response headers, newest last (`provider-limits.ts`). */
  rateLimits?: NativeAgentRateLimitWindow[];
  turnStartedAt?: number;
  /**
   * When the in-flight turn's `PROMPT_TIMEOUT_MS` budget runs out, which denies
   * every approval still parked. Set where that timer is armed (`followRun`),
   * cleared when it settles; a pause never holds an approval past it.
   * Runtime-only.
   */
  turnDeadlineAt?: number;
  /** Steering and follow-up prompts Pi is holding for the running turn. */
  queue: { steering: string[]; followUp: string[] };
  /**
   * Prompt templates, skills and extension commands the session offers.
   *
   * Every row is an enhanced descriptor built by `commands.ts`, and the row
   * *is* the executor's registry: its id names the kind and canonical Pi
   * invocation, so nothing private has to be held beside it.
   */
  slashCommands: NativeAgentSlashCommand[];
  /** Freshness of {@link slashCommands}. */
  commandCatalogue: PiCommandCatalogueState;
  /**
   * A resource reload asked for while the session was busy. Pi's own terminal
   * refuses `/reload` mid-turn, so the bridge runs it once the session is idle.
   * Runtime-only: a restarted process re-reads the list on its next attach.
   */
  commandReloadPending?: boolean;
  /** The resource reload in flight. Prompts wait for it rather than racing it. */
  commandReload?: Promise<unknown>;
  /** The latest resource-only command read; runtime-only. */
  commandPreview?: PiCommandPreview;
  /** The extension command the current turn is running, if it is one. */
  commandRun?: PiCommandRun;
  /** Pi's agent loop is between `agent_start` and `agent_end` (`compaction-notes.ts`). */
  agentLoopRunning?: boolean;
  /** True while Pi is compacting; the tab shows it as still working. */
  compacting: boolean;
  /**
   * The compaction the compact route is running, so a cancel can stop it.
   * Runtime-only (see `compaction-controls.ts`).
   */
  manualCompaction?: import("./compaction-controls.js").ManualCompaction;
  /**
   * The branch switch whose summary Pi is writing, so a cancel can stop it.
   * Reported as running, like a compaction. Runtime-only (`branch-switch.ts`).
   */
  branchSummary?: import("./branch-switch.js").BranchSummaryRun;
  /**
   * The session's own auto-compaction choice, from the composer toggle.
   * Absent means Pi's setting applies. Persisted; never written to Pi's
   * account-wide `settings.json`.
   */
  autoCompaction?: boolean;
  /** Pi's own `compaction.enabled`, as last read. Runtime-only. */
  autoCompactionSetting?: boolean;
  /**
   * The retry row of the compaction in flight, if its summary request has
   * failed and Pi is retrying it. Settled by `compaction_end`. Runtime-only.
   */
  compactionRetry?: { messageId: string; sourcePartId: string };
  /**
   * Wall clock of the last person's action on the session: a write route or a
   * resume (`liveness.ts`). Reads never refresh it, so an open idle tab still
   * lets the session detach.
   */
  lastAccessed: number;
  /**
   * Session requests by route label and whether each touched `lastAccessed`
   * (`liveness.ts`). Runtime-only and bounded by the route vocabulary.
   */
  routeCounts?: Map<string, { requests: number; touches: number }>;
  /**
   * What this bridge saw and did not understand, and what Pi told it.
   *
   * Runtime-only: a restart re-observes whatever is still true, and persisting
   * it would report a dead process's drift against a live one.
   */
  health: RuntimeHealthRecorder;
}

/** A turn the process running it left unfinished. */
export interface LostTurn {
  /** The newest request the turn had taken, when it came with one. */
  requestId?: string;
  /** When the turn started (epoch ms): its end was never seen. */
  startedAt: number;
}

export interface PersistedSession {
  /**
   * The turn in flight when this record was written. Only the next process
   * reads it, and by then the turn is lost; `status` and `error` say the same
   * to a bridge that predates the field.
   */
  lostTurn?: LostTurn;
  /**
   * Who had asked the turn in flight to stop when this record was written. The
   * next process writes the interruption row the turn never got to
   * (`stoppedTurn` in persistence.ts). Never beside `lostTurn`.
   */
  stoppedTurn?: NativeAgentInterruptionSource;
  historyEntries?: Array<[string, string]>;
  readOnly?: boolean;
  id: string;
  historyLeaf?: { entryId: string | null; entries: number };
  policy?: import("@orkestrator/protocol/native-agent").NativeAgentExecutionPolicy;
  clientSessionKey?: string;
  sessionFile?: string;
  /** Empty file whose context-loss warning has already been published. */
  resumeFallbackFile?: string;
  /** The lost-write advisory has been published for this session. */
  lostWriteNoticed?: true;
  piSessionId?: string;
  status: SessionStatus;
  error?: string;
  title?: string;
  messages: BridgeMessage[];
  droppedMessages?: number;
  droppedParts?: number;
  transcriptTruncated?: boolean;
  revision: number;
  structured: Array<[string, unknown]>;
  promptJournal: PromptJournalEntry[];
  /**
   * Written only when true. Older bridges ignore the field and never write it
   * back, so any state file they rewrite restores as incomplete.
   */
  promptJournalComplete?: true;
  steerJournal?: SteerJournalEntry[];
  composer?: NativeAgentComposerState;
  /** The session's auto-compaction choice; absent when it follows Pi's setting. */
  autoCompaction?: boolean;
  usage?: PersistedUsage;
  /** Public descriptors only; restored as `stale` until the next attach. */
  commands?: NativeAgentSlashCommand[];
  commandsTruncated?: boolean;
  /** The persisted rows came from a resource-only read, not an attach. */
  commandsAttachPending?: boolean;
}

export interface PersistedState {
  version: 1;
  provider: "pi";
  sessions: PersistedSession[];
}

export const sessions = new Map<string, SessionState>();
export const clientSessionKeys = new Map<string, string>();
export const sessionCreations = new Map<string, Promise<SessionState>>();

/**
 * Parts and messages whose text already sits at its byte cap.
 *
 * Without this, an agent that keeps streaming into a saturated buffer would
 * make `appendBounded` re-encode and re-copy the whole 2MiB buffer for every
 * remaining chunk only to hand back exactly what it was given. Saturation is
 * recorded once and the append skipped from then on.
 *
 * Weakly held, so a trimmed part or an evicted message takes its entry with it.
 */
export const saturatedText = new WeakSet<BridgeMessage | BridgeMessagePart>();

export function piRunId(state: Pick<SessionState, "promptSequence">): string {
  return `pi:${bridgeGeneration}:${state.promptSequence}`;
}

/** See {@link SessionState.promptStartup}. */
export interface PromptStartupHandle {
  claim: number;
  abort: () => Promise<void>;
  /** The abort currently in flight, so concurrent cancels share one. */
  aborting?: Promise<void>;
}

/** Process-wide so a token can never be reused by another session's turn. */
let promptClaims = 0;

/** Settles when a claim is released, for a close that must wait the turn out. */
const claimReleases = new WeakMap<
  SessionState,
  { claim: number; resolve: () => void; promise: Promise<void> }
>();

/**
 * Reserve the admitted-turn token for a prompt, synchronously, at admission.
 *
 * Stale cancellation is cleared here, at the claim, rather than after an await:
 * a cancel can only be recorded against this token once it exists, so nothing
 * aimed at this turn is erased and nothing left from an earlier one survives.
 */
export function claimPromptTurn(state: SessionState): number {
  promptClaims += 1;
  const claim = promptClaims;
  state.promptClaim = claim;
  state.cancelRequestedClaim = undefined;
  // A claim reports the session running (`publicTurnStatus`).
  stateChanged(state);
  let resolve!: () => void;
  const promise = new Promise<void>((onResolve) => {
    resolve = onResolve;
  });
  claimReleases.set(state, { claim, resolve, promise });
  return claim;
}

/**
 * Reserve a claim at the prompt route's entry, before its body is read.
 *
 * Only when nothing else owns the session: a running turn, configuration,
 * compaction or another prompt's claim mean this request is a follow-up or
 * will be refused, and a cancel arriving meanwhile belongs to that owner. A
 * closed session admits nothing. Returns the claim, or `undefined` when the
 * route must claim (or refuse) later at its ordinary busy check.
 */
export function reservePromptAdmission(state: SessionState, closed: boolean): number | undefined {
  if (
    closed ||
    state.status === "running" ||
    state.dispatching ||
    state.compacting ||
    state.promptClaim !== undefined
  ) {
    return undefined;
  }
  return claimPromptTurn(state);
}

/** Release a claim once its turn is terminal. A newer claim is left alone. */
export function releasePromptClaim(state: SessionState, claim: number | undefined): void {
  if (claim === undefined) return;
  if (state.promptClaim === claim) {
    state.promptClaim = undefined;
    stateChanged(state);
    // Idle time starts after owned work settles, including long preflight or
    // approval waits. A stale release must not refresh a newer turn's clock.
    state.lastAccessed = Date.now();
  }
  if (state.cancelRequestedClaim === claim) state.cancelRequestedClaim = undefined;
  if (state.promptStartup?.claim === claim) state.promptStartup = undefined;
  const release = claimReleases.get(state);
  if (release?.claim === claim) {
    claimReleases.delete(state);
    release.resolve();
  }
}

/** Settles once the current prompt claim (if any) has been released. */
export function promptClaimReleased(state: SessionState): Promise<void> {
  if (state.promptClaim === undefined) return Promise.resolve();
  return claimReleases.get(state)?.promise ?? Promise.resolve();
}

/**
 * The status a reader is told.
 *
 * A claimed prompt Pi has not settled yet — still preparing, in preflight, or
 * abandoned at its startup deadline while Pi could still accept it — is
 * reported as running. `/status`, `/activity`, `/messages` and `GET /session`
 * all answer from this, so the backend's stop ladder never reads idle (or a
 * terminal error) while something can still reach Pi.
 */
export function publicTurnStatus(state: SessionState): SessionState["status"] {
  // A compaction is work the user can stop, so it reports as running: that is
  // what puts a Stop control in front of a manual compaction, which owns no
  // prompt claim and would otherwise read as idle while it rewrote history.
  // A branch summary is the same kind of work: a model call the user can stop.
  return state.promptClaim !== undefined || state.compacting || state.branchSummary
    ? "running"
    : state.status;
}

/** Whether cancellation was requested for exactly this claim. */
export function cancelRequestedFor(state: SessionState, claim: number | undefined): boolean {
  return claim !== undefined && state.cancelRequestedClaim === claim;
}

/** Whether the prompt that currently owns the turn has been asked to stop. */
export function turnCancellationRequested(state: SessionState): boolean {
  return cancelRequestedFor(state, state.promptClaim);
}

/** Sessions whose removal is being published; left out of the state file. */
const pendingRemoval = new WeakSet<SessionState>();

/**
 * Mark a closing session as removed for persistence only.
 *
 * Close keeps the session registered until its removal is on disk, so a retry
 * can never be told `missing` for a close that later rolls back; the state
 * file must meanwhile describe the world *after* the removal, or publishing
 * it would publish nothing.
 */
export function setPendingRemoval(state: SessionState, pending: boolean): void {
  if (pending) pendingRemoval.add(state);
  else pendingRemoval.delete(state);
}

export function isPendingRemoval(state: SessionState): boolean {
  return pendingRemoval.has(state);
}

export function setSteerJournal(state: SessionState, entry: SteerJournalEntry): void {
  state.steerJournal.delete(entry.requestId);
  state.steerJournal.set(entry.requestId, entry);
  while (state.steerJournal.size > MAX_STEER_JOURNAL) {
    const oldest = state.steerJournal.keys().next();
    if (oldest.done) break;
    state.steerJournal.delete(oldest.value);
  }
}

/**
 * Live source state for a tool part, keyed off the part itself.
 *
 * Tool cards are patched in place across start → update → end, and the raw SDK
 * payload that produced them is far larger than what is rendered. Keeping it
 * out of the transcript keeps the display budget honest.
 */
export interface ToolSourceState {
  /**
   * Serialized size of the rendered part the last time it was charged against
   * `uncheckedTranscriptBytes`. Only the delta is new on a patch, so charging
   * the whole part per streaming frame would re-bill a 1MiB diff every frame.
   */
  chargedBytes?: number;
}

export const toolSourceStates = new WeakMap<BridgeToolPart, ToolSourceState>();

export function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function nonBlank(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Whether this session still has work in flight.
 *
 * Compaction counts. It runs after a turn and rewrites the context the next
 * turn reads, so an environment reported idle in the middle of one is an
 * environment a build pipeline will advance past while its history is still
 * being rewritten underneath it.
 */
export function sessionIsWorking(state: SessionState): boolean {
  // An admitted prompt still preparing (cold attach, preflight) is work in
  // flight: reporting idle there would let a stop request read as settled
  // while Pi may still accept the turn.
  return (
    state.status === "running" ||
    state.compacting ||
    state.branchSummary !== undefined ||
    state.promptClaim !== undefined
  );
}

/**
 * Whether this session is waiting on a person.
 *
 * Distinct from working: the backend's activity sweep reports a parked
 * approval as `blocked` so the tab can surface it, rather than as busy work
 * nobody needs to look at.
 */
export function sessionIsBlocked(state: SessionState): boolean {
  return state.approvals.size > 0 || (state.dialogs?.size ?? 0) > 0;
}
