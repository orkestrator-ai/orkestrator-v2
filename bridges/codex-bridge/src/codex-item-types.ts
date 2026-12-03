/**
 * The thread-item vocabulary the bridge renders.
 *
 * These were previously imported as types from `@openai/codex-sdk`. That package
 * is gone — the bridge talks to `codex app-server` over JSON-RPC and never
 * spawns `codex exec` for a turn — but the *shapes* are still the right internal
 * model, so they are declared here instead.
 *
 * Keeping snake_case discriminants is deliberate. `app-server/item-adapter.ts`
 * converts app-server's camelCase protocol into these, which is what keeps the
 * renderer, the sub-agent reconciler and their tests independent of protocol
 * churn — app-server is still marked experimental.
 */
import type {
  NativeAgentInterruption,
  NativeAgentModeration,
} from "@orkestrator/protocol/native-agent";

/** Reasoning effort accepted by the CLI. Open-ended: the CLI adds tiers. */
export type ModelReasoningEffort = "minimal" | "low" | "medium" | "high" | "xhigh";

export type CommandExecutionStatus = "in_progress" | "completed" | "failed";

/**
 * Who started a command. `agent` is a classic shell tool call and
 * `unifiedExecStartup` the start of a unified-exec (`exec_command`) process —
 * both are the agent's own commands. `unifiedExecInteraction` is a later write
 * to such a process and `userShell` a command the user ran themselves.
 * Open-ended: app-server is experimental and may add sources.
 */
export type CommandExecutionSource =
  "agent" | "userShell" | "unifiedExecStartup" | "unifiedExecInteraction" | (string & {});

export interface CommandExecutionItem {
  id: string;
  type: "command_execution";
  /** The command line executed by the agent. */
  command: string;
  /** Aggregated stdout and stderr captured while the command was running. */
  aggregated_output: string;
  /** Set when the command exits; omitted while still running. */
  exit_code?: number;
  status: CommandExecutionStatus;
  /** Directory the command ran in, when app-server reported one. */
  cwd?: string;
  source?: CommandExecutionSource;
  /** How long the command ran, as app-server measured it; set once it ends. */
  duration_ms?: number;
  /**
   * Set by the renderer, never by app-server: the command was still
   * `in_progress` when its turn ended. A unified-exec process the model did
   * not wait for (a dev server, a watcher) outlives its `exec_command` call,
   * and app-server reports nothing for it after the turn, so no end will ever
   * settle it (#2064).
   */
  left_running?: true;
}

export type PatchChangeKind = "add" | "delete" | "update";

export interface FileUpdateChange {
  path: string;
  kind: PatchChangeKind;
  /**
   * app-server's own per-change payload (`v2/FileUpdateChange.diff`), kept
   * verbatim: the whole new content for `add`, the whole old content for
   * `delete`, and headerless unified hunks for `update` (followed by
   * `\n\nMoved to: <path>` for a rename). Absent when the source supplied
   * none (older history); the change is then known only by path and kind.
   * See `messages/file-change-diff.ts`.
   */
  diff?: string;
  /** Destination of a renamed `update` (`kind.move_path`). */
  move_path?: string;
}

/**
 * app-server's real patch lifecycle. `in_progress` covers a patch still being
 * written or awaiting approval; `declined` was never applied. Never folded
 * into `completed`.
 */
export type PatchApplyStatus = "in_progress" | "completed" | "failed" | "declined";

export interface FileChangeItem {
  id: string;
  type: "file_change";
  changes: FileUpdateChange[];
  status: PatchApplyStatus;
}

export type McpToolCallStatus = "in_progress" | "completed" | "failed";

export interface McpToolCallItem {
  id: string;
  type: "mcp_tool_call";
  /** Name of the MCP server handling the request. */
  server: string;
  tool: string;
  arguments: unknown;
  result?: {
    content: unknown[];
    structured_content?: unknown;
    _meta?: unknown;
  };
  error?: { message: string };
  status: McpToolCallStatus;
  /** How long the call ran, as app-server measured it; set once it ends. */
  duration_ms?: number;
  /**
   * The environment whose registration of `server` handled the call (Codex
   * 0.173.0 `environmentId`; a registration scope, not necessarily where the
   * server runs). Absent for a thread-wide server.
   */
  environment_id?: string;
}

export interface DynamicToolCallItem {
  id: string;
  type: "dynamic_tool_call";
  namespace?: string;
  tool: string;
  arguments: unknown;
  content_items: unknown[];
  status: McpToolCallStatus;
  /** How long the call ran, as app-server measured it; set once it ends. */
  duration_ms?: number;
}

export interface AgentMessageItem {
  id: string;
  type: "agent_message";
  /** Either natural-language text or JSON when structured output is requested. */
  text: string;
  /**
   * Provider channel; commentary remains user-visible even when schema-shaped.
   * `partial_answer` (codex 0.162) is answer text the model is still adding to:
   * shown like any answer, but never the turn's final output.
   */
  phase?: "commentary" | "partial_answer" | "final_answer";
  /**
   * app-server stopped streaming this message without completing it — a steer
   * cut the response off (`instant_interrupt`, default-on since codex 0.162)
   * or the turn ended first. The text is what had streamed; it is never the
   * turn's final output, and app-server's own history omits it.
   */
  interrupted?: true;
  /**
   * The provider hid or blocked this reply (Codex 0.173.0
   * `agentMessage.moderation`). `text` then holds the notice, never the reply.
   */
  moderation?: NativeAgentModeration;
  /** Non-blocking user input request embedded in the transcript by Codex. */
  delivery?: "async";
  questions?: AsyncUserInputQuestion[];
}

export interface AsyncUserInputQuestion {
  title: string;
  options?: string[];
}

export interface ReasoningItem {
  id: string;
  type: "reasoning";
  text: string;
}

export interface WebSearchItem {
  id: string;
  type: "web_search";
  query: string;
}

export interface ErrorItem {
  id: string;
  type: "error";
  message: string;
}

export interface TodoItem {
  text: string;
  completed: boolean;
  /** The step Codex is working on (`turn/plan/updated` status `inProgress`). */
  inProgress?: true;
}

export interface TodoListItem {
  id: string;
  type: "todo_list";
  items: TodoItem[];
}

/**
 * An image the turn produced or looked at.
 *
 * `path` is where the bytes live; the bridge does not read them, so a large
 * generated image costs a path in the transcript rather than a data URL in it.
 */
export interface ImageItem {
  id: string;
  type: "image";
  /** Alt text or the revised prompt Codex generated the image from. */
  text: string;
  path?: string;
  source: "generated" | "viewed";
  /**
   * Local files a generation read as its inputs (codex 0.164+), in order.
   * Paths only, like `path`; never the bytes or their digests.
   */
  input_paths?: string[];
}

/** A context compaction boundary reported as a thread item. */
export interface CompactionItem {
  id: string;
  type: "compaction";
  text: string;
}

/**
 * A short status line: a hook's injected prompt, a sleep, a rerouted model.
 *
 * One kind rather than three because the transcript treatment is identical and
 * the distinction is carried in the text.
 */
export interface StatusItem {
  id: string;
  type: "status";
  text: string;
  severity?: "info" | "warning" | "error";
  /** Set on the row an interrupted turn ends with (`TurnAccumulator.recordInterruption`). */
  interruption?: NativeAgentInterruption;
}

/**
 * The bridge retrying a turn the model refused for capacity
 * (`sessions/capacity-retry.ts`). Never reported by app-server: the bridge
 * adds it to the turn it is continuing, and `state` is the card's lifecycle.
 */
export interface RetryItem {
  id: string;
  type: "retry";
  text: string;
  state: "pending" | "success" | "failure";
}

/** Canonical union of rendered thread items. */
export type ThreadItem =
  | AgentMessageItem
  | ReasoningItem
  | CommandExecutionItem
  | FileChangeItem
  | McpToolCallItem
  | DynamicToolCallItem
  | WebSearchItem
  | TodoListItem
  | ImageItem
  | CompactionItem
  | StatusItem
  | RetryItem
  | ErrorItem;

/** One element of a user turn's input. */
export type UserInput = { type: "text"; text: string } | { type: "local_image"; path: string };

/** A whole user turn: bare text, or a list of inputs when there are attachments. */
export type Input = string | UserInput[];
