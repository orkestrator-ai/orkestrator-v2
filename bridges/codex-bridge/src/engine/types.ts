/**
 * Contract between the bridge's HTTP/SSE layer and the Codex engine.
 *
 * There is one implementation — `AppServerEngine`, a persistent
 * `codex app-server --stdio` child per environment. The interface remains because
 * it is the seam the reducer, registry and renderer are written against: they
 * consume `EngineEvent` and `EngineItem`, not the app-server wire protocol, so a
 * protocol change is absorbed in one adapter rather than spread through the bridge.
 *
 * Items use snake_case discriminants (`agent_message`, `command_execution`) even
 * though app-server speaks camelCase. `app-server/item-adapter.ts` converts, which
 * is what keeps `itemToParts`, the sub-agent reconciler and their tests independent
 * of the protocol.
 */
import type { ThreadItem } from "../codex-item-types.js";
import type { CodexCollabToolCallItem } from "../codex-collaboration.js";
import type { JsonSchema } from "@orkestrator/protocol/structured-output";

export type EngineKind = "app-server";

/**
 * A monotonically increasing counter for the underlying execution process.
 *
 * With `runStreamed` a crash rejects one generator. With app-server one child
 * serves every thread in the environment, so every turn, pending request and
 * queued event records the generation it belongs to and anything from an older
 * generation is discarded after a restart.
 */
export type EngineGeneration = number;

export type EngineState =
  "stopped" | "starting" | "ready" | "draining" | "restarting" | "backoff" | "failed";

/**
 * Not every engine can do everything. The bridge gates behaviour on these
 * rather than sniffing the engine kind, so adding an engine does not mean
 * hunting for `=== "app-server"` checks.
 */
export interface EngineCapabilities {
  /** Can rehydrate a persisted transcript via a protocol call. */
  readThread: boolean;
  /** Can enumerate threads natively (otherwise: rollout filesystem scan). */
  listThreads: boolean;
  /** Can push a title into Codex itself. */
  setThreadName: boolean;
  /** Emits collaboration/subagent items on the stream (otherwise: rollout polling). */
  nativeSubagentItems: boolean;
  /** Accepts a client-supplied message id, enabling at-most-once dispatch. */
  clientUserMessageId: boolean;
  /** Interrupt resolves asynchronously via a terminal turn event. */
  asyncInterrupt: boolean;
  /** Emits incremental deltas rather than whole-item snapshots. */
  itemDeltas: boolean;
  /** Reports a turn-level unified diff. */
  turnDiff: boolean;
}

export interface EngineInfo {
  kind: EngineKind;
  capabilities: EngineCapabilities;
  generation: EngineGeneration;
  /** Reported by the running binary, when it can tell us. */
  codexVersion?: string;
  codexHome?: string;
  platformOs?: string;
  pid?: number;
}

/** Structured error that survives the trip from engine to UI without losing its code. */
export interface EngineError {
  message: string;
  /** Protocol/domain code, e.g. `usageLimitExceeded` or `-32001`. */
  code?: string;
  /** True only when the engine explicitly said the request was not executed. */
  retryable?: boolean;
  details?: string;
  /**
   * The upstream HTTP status app-server forwarded on the error's
   * `codexErrorInfo` variant (`httpConnectionFailed`,
   * `responseStreamDisconnected`, …), when it had one.
   */
  httpStatusCode?: number;
  /**
   * How long the provider asked to wait before retrying. Codex 0.173.0 reports
   * none (`TurnError` has no such field), so nothing sets it yet; the capacity
   * backoff honours it when something does (`capacityRetryWaitMs`).
   */
  retryAfterMs?: number;
}

export type EngineTurnStatus = "completed" | "interrupted" | "failed";

/**
 * Superset of the SDK item union plus the item kinds only app-server reports.
 * `itemToParts` switches on this; unknown `type` values fall through to an empty
 * part list and are counted as unknown-item metrics rather than crashing.
 */
export type EngineItem =
  ThreadItem | CodexCollabToolCallItem | EngineSubagentActivityItem | EnginePlanItem;

/** app-server `subAgentActivity`: lifecycle beats for a child agent thread. */
export interface EngineSubagentActivityItem {
  id: string;
  type: "subagent_activity";
  activity: "started" | "interacted" | "interrupted" | "completed";
  agent_thread_id: string;
  agent_path?: string;
  /** Model the child was created on (codex 0.162+, `started` beats only). */
  model?: string;
  /** Reasoning effort the child was created with, when known. */
  reasoning_effort?: string;
}

/** app-server `plan`: free-text plan the agent is drafting, streamed via deltas. */
export interface EnginePlanItem {
  id: string;
  type: "plan";
  text: string;
}

export interface EngineThreadTurn {
  id: string;
  status: EngineTurnStatus | "inProgress";
  items: EngineItem[];
  /** `clientUserMessageId` echoed back on the turn's user message, when present. */
  clientId?: string | null;
  /** Every user-message client id in the turn, including steering additions. */
  clientIds?: string[];
  /**
   * Minimal wire-order projection retained for exact request reconciliation.
   * Unlike `items`, this includes user messages, which are transcript
   * boundaries rather than renderable assistant items.
   *
   * Always a projection of what app-server has persisted, never of what is
   * live: see `itemsView`. Consumers must treat a missing id as unknown rather
   * than as proof of absence.
   */
  reconciliationItems?: Array<{ type?: string; id?: string; clientId?: string | null }>;
  /**
   * How much of the turn's item list app-server actually loaded. `summary` and
   * `notLoaded` mean `reconciliationItems` is a partial view.
   */
  itemsView?: "notLoaded" | "summary" | "full";
  startedAt?: string;
  completedAt?: string;
  error?: EngineError;
}

export interface EngineThread {
  /**
   * Codex thread id, or null when the engine defers creating a persisted thread
   * until the first turn. Lazy creation is deliberate: an abandoned Orkestrator
   * session must not leave an empty thread in the resume dialog.
   */
  id: string | null;
  /** Opaque engine-side address for this thread. */
  handle: string;
  cwd?: string;
  model?: string;
  reasoningEffort?: string;
  name?: string | null;
  preview?: string;
  source?: string;
  /** Provider-reported client that created the thread, for resume diagnostics. */
  originator?: string;
  parentThreadId?: string | null;
  updatedAt?: string;
  createdAt?: string;
  /** Populated only by `readThread`/`resumeThread` when history was requested. */
  turns?: EngineThreadTurn[];
}

export interface EngineTurn {
  threadId: string | null;
  turnId: string;
  engineGeneration: EngineGeneration;
  /** True when the engine recognised the request id as already dispatched. */
  duplicate?: boolean;
}

export interface EngineRateLimitWindow {
  /**
   * Which of the account's two windows this is.
   *
   * `account/rateLimits/updated` is a sparse rolling update, so a snapshot must
   * be merged per window rather than replaced. The label cannot be that key: for
   * the primary window it is the account's plan name and changes independently.
   */
  slot: "primary" | "secondary" | "spend";
  label: string;
  usedPercent?: number;
  resetsAt?: string;
  windowMinutes?: number;
  /** The `spend` window's ceiling and what is left of it, in the account's currency. */
  limit?: number;
  remaining?: number;
}

/**
 * One sparse window from `account/rateLimits/updated`.
 *
 * Unlike a retained snapshot, a rolling update may omit the display label.
 * Treating the slot fallback as newly observed metadata would overwrite the
 * provider label retained from the last complete snapshot.
 */
export interface EngineRateLimitWindowUpdate {
  slot: EngineRateLimitWindow["slot"];
  label?: string;
  usedPercent?: number;
  resetsAt?: string;
  windowMinutes?: number;
  limit?: number;
  remaining?: number;
}

export interface EngineTurnUsage {
  turnId: string;
  /** When this turn was last accounted, ISO-8601; what dates recorded usage. */
  at?: string;
  cacheAccessNotBefore?: string;
  modelId?: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  totalTokens?: number;
}

export interface EngineAccountUsageWindow {
  window: string;
  label?: string;
  usedPercent?: number;
  resetsAt?: string;
  /** Length of the quota period, carried through for the period marker. */
  windowMinutes?: number;
  creditsRemaining?: number;
  /** Preserve the exact decimal representation reported by app-server. */
  creditBalance?: string;
  /** Account token activity reported by `account/usage/read`. */
  tokens?: number;
}

/**
 * The account's spend control (Codex 0.173.0 `RateLimitSnapshot.individualLimit`
 * and `spendControlReached`): amounts parsed from app-server's decimal
 * strings, `usedPercent` from its `remainingPercent`. `limit`, `remaining`,
 * `usedPercent` and `resetsAt` are the provider-neutral window's names.
 */
export interface EngineSpendControl {
  limit?: number;
  /**
   * The provider has no spend cap (Codex 0.177.1 `limit: "unlimited"`). Its
   * `remainingPercent` is then a fixed 100, so no percentage or remaining
   * amount is kept.
   */
  unlimited?: boolean;
  used?: number;
  remaining?: number;
  usedPercent?: number;
  resetsAt?: string;
  reached?: boolean;
}

export interface EngineUsageSnapshot {
  usedTokens: number;
  occupancyUnknown?: true;
  contextCompacted?: true;
  totalTokens: number;
  percentUsed: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  lastTurnTokens?: number;
  sessionTokens?: number;
  rateLimits?: EngineRateLimitWindow[];
  /** Which limit stopped the account (`RateLimitSnapshot.rateLimitReachedType`). */
  rateLimitReachedType?: string;
  turns?: EngineTurnUsage[];
  account?: EngineAccountUsageWindow[];
  estimated: false;
  source: "codex";
  updatedAt: string;
}

export interface EngineModelReasoningOption {
  effort: string;
  description?: string;
}

export interface EngineModel {
  id: string;
  displayName: string;
  description?: string;
  hidden?: boolean;
  /** Server-provided order is authoritative — never re-sort by name. */
  supportedReasoningEfforts: EngineModelReasoningOption[];
  defaultReasoningEffort?: string;
  serviceTiers?: string[];
  isDefault?: boolean;
}

export type EngineConversationMode = "build" | "plan";

/** Per-turn execution policy. Passed explicitly on every turn, never inherited. */
export interface EngineTurnConfig {
  /** Backend-owned normalized policy this vendor config implements. */
  policy?: import("@orkestrator/protocol/native-agent").NativeAgentExecutionPolicy;
  mode: EngineConversationMode;
  model?: string;
  reasoningEffort?: string;
  /** `fast` service tier, or null to explicitly clear a previously set tier. */
  serviceTier?: string | null;
  cwd?: string;
  sandbox?: "read-only" | "workspace-write" | "danger-full-access";
  approvalPolicy?: import("../app-server/generated/typescript/v2/AskForApproval.js").AskForApproval;
  /** A reporter may write its workspace without the ambient temporary directories. */
  excludeTemporaryWriteRoots?: boolean;
  /** Who answers approvals; absent means the user. */
  approvalsReviewer?: "user" | "auto_review";
  networkAccessEnabled?: boolean;
  /**
   * Trusted process-level permission profile. When set, legacy sandbox
   * overrides must be omitted or Codex will discard the profile's restricted
   * read rules.
   */
  permissionProfile?: string;
  /** In-memory only: never persisted or logged with the bridge session record. */
  agentMcp?: {
    url: string;
    token: string;
    design?: boolean;
    /**
     * A backend workflow turn's artifact-only connection: an
     * `orkestrator-artifacts` server at this connection's origin
     * (`/artifact-mcp`), authenticated by the turn's artifact grant.
     */
    artifacts?: { token: string };
  };
  /**
   * Backend-selected tool on an attempt-scoped result MCP connection. Its
   * presence permits that narrow server to bypass Codex's MCP approval gate.
   */
  workflowResultTool?: string;
  /**
   * A read-only turn that runs without Codex's command sandbox, because the
   * sandbox cannot run here (`codexReadOnlyCommandSandboxOff`): the reason.
   * Such a turn is still read-only in every other respect; only the sandbox
   * mode and approval policy differ. Per turn, never persisted.
   */
  readOnlyCommandSandboxOff?: string;
}

export interface StartThreadOptions {
  config: EngineTurnConfig;
}

export interface ResumeThreadOptions {
  config: EngineTurnConfig;
}

export interface ReadThreadOptions {
  includeTurns?: boolean;
}

export interface ListThreadsOptions {
  cwd?: string;
  limit?: number;
  cursor?: string;
  /** true returns archived threads only; false/absent returns active threads. */
  onlyArchived?: boolean;
  /**
   * Only these threads (Codex 0.173.0 `includedThreadIds`): at most
   * {@link MAX_INCLUDED_THREAD_IDS}, repeated on every page; empty matches
   * nothing. An older app-server rejects the request.
   */
  includedThreadIds?: readonly string[];
}

/** app-server's limit on `ThreadListParams.includedThreadIds`. */
export const MAX_INCLUDED_THREAD_IDS = 100;

export interface ListThreadsResult {
  threads: EngineThread[];
  nextCursor?: string | null;
  /** False when the engine could not answer and the caller should fall back. */
  supported: boolean;
}

/**
 * One input item for `turn/start` / `turn/steer`.
 *
 * `skill` carries a private binding resolved by the bridge's own skill
 * inventory (see `commands/skill-inventory.ts`). A browser never supplies the
 * path: it only names an opaque catalogue id the bridge looks up.
 */
export type EngineUserInput =
  | { type: "text"; text: string }
  | { type: "local_image"; path: string }
  | { type: "skill"; name: string; path: string };

export interface StartTurnOptions {
  /** Engine-side thread address from `startThread`/`resumeThread`. */
  handle: string;
  input: EngineUserInput[];
  config: EngineTurnConfig;
  /**
   * Stable per-prompt id from the browser. Forwarded as `clientUserMessageId`
   * so a lost response can be reconciled instead of blindly retried.
   */
  requestId?: string;
  /** Optional JSON Schema constraining only the final assistant message. */
  outputSchema?: JsonSchema;
}

export interface EngineEventMeta {
  engineGeneration: EngineGeneration;
  /** Engine handle, so events can be routed before a thread id exists. */
  handle?: string;
}

export type EngineEvent = EngineEventMeta &
  (
    | { kind: "thread.started"; threadId: string }
    | { kind: "thread.model.updated"; threadId: string; model: string; reasoningEffort?: string }
    | { kind: "turn.model.updated"; threadId: string; turnId: string; model: string }
    | {
        /** `modelProvider/authRecovery{Started,Completed}`; thread-scoped. */
        kind: "thread.authRecovery";
        threadId: string;
        phase: "started" | "completed";
        /** Codex's own wording, bounded; never a credential. */
        message?: string;
        provider?: string;
      }
    | {
        kind: "turn.configuration.updated";
        threadId: string;
        turnId: string;
        reasoningEffort: string;
      }
    | { kind: "model.tool.called"; threadId: string | null; turnId: string }
    /**
     * One model response of the turn finished sampling. app-server reports
     * token usage once per Responses API completion, tool-only responses
     * included, so this is the only response boundary it names on the stable
     * surface (`TurnAccumulator.noteModelResponseCompleted`).
     */
    | { kind: "model.response.completed"; threadId: string | null; turnId: string }
    | { kind: "turn.started"; threadId: string | null; turnId: string }
    /**
     * The model picked a user message up: its prompt, or a steer. app-server
     * streams it after everything the response before it produced and before
     * the first item of the reply, so its place in the stream is the message's
     * place in the turn. Sent for `item/started` and `item/completed` alike.
     * `clientId` is the `clientUserMessageId` the message was sent with.
     */
    | {
        kind: "user.message";
        threadId: string | null;
        turnId: string;
        clientId: string;
        startedAtMs?: number;
      }
    | {
        kind: "item.started";
        threadId: string | null;
        turnId: string;
        item: EngineItem;
        /** App-server's backend clock for the item's lifecycle start. */
        startedAtMs?: number;
      }
    | {
        kind: "item.updated" | "item.completed";
        threadId: string | null;
        turnId: string;
        item: EngineItem;
        /** App-server's backend clock for the item's lifecycle end (completed only). */
        completedAtMs?: number;
      }
    | {
        /**
         * Raw apply_patch call retained silently as a recovery candidate.
         * It becomes visible only if the raw output fails, no structured
         * `fileChange` arrives before turn completion, or final rendering needs
         * the fallback.
         */
        kind: "item.dynamic.started";
        threadId: string | null;
        turnId: string;
        item: EngineItem;
        /** Present when the upstream event carries an item start clock. */
        startedAtMs?: number;
      }
    | {
        kind: "item.text.delta";
        threadId: string | null;
        turnId: string;
        itemId: string;
        delta: string;
      }
    | {
        kind: "item.reasoning.delta";
        threadId: string | null;
        turnId: string;
        itemId: string;
        delta: string;
        channel: "summary" | "content";
        index: number;
      }
    | {
        kind: "item.command.outputDelta";
        threadId: string | null;
        turnId: string;
        itemId: string;
        delta: string;
      }
    | {
        /**
         * A server request another client already answered.
         *
         * app-server will not wait for a second answer, so any card this bridge
         * is showing for it is asking about something already decided.
         */
        kind: "serverRequest.resolved";
        threadId: string | null;
        requestId: string | number;
      }
    | {
        /**
         * A live progress report for one item.
         *
         * A hint over the item's authoritative state, never a substitute: the
         * accumulator attaches the newest one to the matching row and drops it
         * once the item settles, so a missed report costs a sub-line rather
         * than correctness.
         */
        kind: "item.progress";
        threadId: string | null;
        turnId: string;
        itemId: string;
        message: string;
      }
    | {
        /**
         * Raw custom-tool result used only when app-server has no structured
         * item for the call. The accumulator pairs it with the call by item id.
         */
        kind: "item.dynamic.output";
        threadId: string | null;
        turnId: string;
        itemId: string;
        output: unknown;
      }
    | { kind: "turn.diff"; threadId: string | null; turnId: string; diff: string }
    | {
        kind: "turn.completed";
        threadId: string | null;
        turnId: string;
        status: EngineTurnStatus;
        error?: EngineError;
      }
    | {
        kind: "error";
        threadId: string | null;
        turnId?: string;
        error: EngineError;
        willRetry: boolean;
      }
    | { kind: "thread.name.updated"; threadId: string; name?: string }
    /**
     * The thread was rewound, by this bridge or another client. Thread-scoped
     * like compaction: the notification names no turn.
     */
    | { kind: "thread.reverted"; threadId: string }
    /**
     * Background context compaction finished.
     *
     * Deliberately carries no `turnId` even though the notification does: the
     * runtime parks turn-scoped events against the active turn, and compaction's
     * turn is never the active one, so it would be dropped as stale.
     */
    | { kind: "thread.compacted"; threadId: string; turnId: string }
    | {
        kind: "thread.usage.updated";
        threadId: string;
        turnId: string;
        usage: EngineUsageSnapshot;
      }
    | {
        kind: "account.rateLimits.updated";
        rateLimits: EngineRateLimitWindowUpdate[];
        spendControl?: EngineSpendControl;
        rateLimitReachedType?: string;
      }
    | { kind: "engine.state"; state: EngineState; detail?: string }
    /**
     * `skills/changed`: watched skill files moved. An invalidation mark only —
     * it carries no inventory, and consumers must re-read `skills/list`
     * off the notification path rather than per event.
     */
    | { kind: "skills.changed" }
    /**
     * A replacement child is ready. Every loaded thread must be re-subscribed and
     * every in-flight turn reconciled before the thread can accept work again —
     * otherwise sessions stay stuck in `recovering` forever.
     */
    | { kind: "engine.generation"; generation: EngineGeneration; previous: EngineGeneration }
    | { kind: "unknown.protocol"; method: string }
    /**
     * The app-server reports the account signed out, yet the login stored in
     * `CODEX_HOME` looks usable — another process rotated the token. The
     * runtime owns turn tracking, so it decides when the child can be replaced.
     */
    | { kind: "account.reload.requested" }
    /**
     * A sign-in finished on app-server, through this bridge or another client.
     * The credential a thread's `auth` notice was about has been replaced, and
     * that notice locks the tab's composer, so it must not wait for a turn.
     */
    | { kind: "account.signedIn" }
    /**
     * `account/read` reported a different kind of login. A refused-login
     * notice raised before the answer names the login it was about.
     */
    | { kind: "account.loginKind"; login: CodexLoginKind }
  );

/** The login `account/read` reports: an API key or a ChatGPT sign-in. */
export type CodexLoginKind = "apiKey" | "chatgpt";

export type EngineEventListener = (event: EngineEvent) => void;

export interface CodexEngine {
  readonly kind: EngineKind;
  readonly capabilities: EngineCapabilities;

  start(): Promise<EngineInfo>;
  stop(): Promise<void>;
  info(): EngineInfo;

  listModels(): Promise<EngineModel[]>;

  /** Account-wide token activity, loaded only when the usage panel asks. */
  readAccountUsage?(): Promise<EngineAccountUsageWindow[]>;

  startThread(options: StartThreadOptions): Promise<EngineThread>;
  resumeThread(threadId: string, options: ResumeThreadOptions): Promise<EngineThread>;
  readThread(threadId: string, options?: ReadThreadOptions): Promise<EngineThread | null>;
  listThreads(options?: ListThreadsOptions): Promise<ListThreadsResult>;

  /**
   * Dispatches a turn. Resolves once the engine has *accepted* the turn, not
   * when it finishes — completion arrives as a `turn.completed` event.
   */
  startTurn(options: StartTurnOptions): Promise<EngineTurn>;

  /**
   * Requests interruption. For engines with `asyncInterrupt` this only asks;
   * the caller must wait for a terminal `turn.completed` with status
   * `interrupted` before treating the thread as idle.
   */
  interruptTurn(handle: string, turnId: string): Promise<void>;

  setThreadName(threadId: string, name: string): Promise<boolean>;
  /**
   * Takes a thread out of (or back into) the resume list, keeping its rollout.
   * There is deliberately no delete: `thread/delete` destroys the user's
   * history and its descendants.
   */
  archiveThread(threadId: string): Promise<void>;
  unarchiveThread(threadId: string): Promise<void>;
  unsubscribeThread(handle: string): Promise<void>;

  /** Reconfigure a thread without starting a turn (e.g. plan↔build switch). */
  configureThread(handle: string, config: EngineTurnConfig): Promise<void>;

  subscribe(listener: EngineEventListener): () => void;
}

/** Thrown when the underlying execution process died with work in flight. */
export class EngineProcessExitError extends Error {
  readonly generation: EngineGeneration;
  readonly code: number | null;
  readonly signal: string | null;

  constructor(
    message: string,
    options: { generation: EngineGeneration; code?: number | null; signal?: string | null },
  ) {
    super(message);
    this.name = "EngineProcessExitError";
    this.generation = options.generation;
    this.code = options.code ?? null;
    this.signal = options.signal ?? null;
  }
}

/** Thrown for capability gaps so callers can fall back deliberately. */
export class EngineUnsupportedError extends Error {
  constructor(operation: string, kind: EngineKind) {
    super(`${operation} is not supported by the ${kind} engine`);
    this.name = "EngineUnsupportedError";
  }
}

export const APP_SERVER_CAPABILITIES: EngineCapabilities = {
  readThread: true,
  listThreads: true,
  setThreadName: true,
  nativeSubagentItems: true,
  clientUserMessageId: true,
  asyncInterrupt: true,
  itemDeltas: true,
  turnDiff: true,
};
