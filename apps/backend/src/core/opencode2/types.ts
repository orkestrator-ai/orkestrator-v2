/**
 * The slice of OpenCode 2.x's wire shapes the 2.x provider reads, from the
 * pinned release's `packages/protocol/openapi.json` (2.2.6; the slice is
 * unchanged at 2.3.0, whose rows add `time.firstToken` on a response and a
 * tool's `native` field, neither read). Fields the
 * provider does not read are left out; unknown variants stay representable so
 * a newer server degrades instead of throwing (the server is a pinned
 * dependency, but a message row from a newer minor must not crash a read).
 */

export type OpenCode2InboxDelivery = "steer" | "queue";
export type OpenCode2PermissionDecision = "once" | "always" | "reject";
export type OpenCode2RunOutcome = "succeeded" | "failed" | "interrupted";

export interface OpenCode2Info {
  version: string;
  pid?: number;
  urls?: string[];
}

export interface OpenCode2ModelRef {
  providerID: string;
  id: string;
  variant?: string;
}

/** `TokenUsage.Info`: cumulative on a session, per response on an assistant row. */
export interface OpenCode2TokenUsage {
  input?: number;
  output?: number;
  reasoning?: number;
  cache?: { read?: number; write?: number };
}

/** `Session.StructuredError`. */
export interface OpenCode2StructuredError {
  type?: string;
  message?: string;
  status?: number;
}

export interface OpenCode2Session {
  id: string;
  projectID?: string;
  parentID?: string;
  agent?: string;
  model?: OpenCode2ModelRef;
  cost?: number;
  tokens?: OpenCode2TokenUsage;
  /** The latest settled run's outcome. */
  outcome?: OpenCode2RunOutcome;
  title?: string;
  metadata?: Record<string, unknown>;
  /** The session's own rules, evaluated after its agent's (last match wins). */
  permissions?: OpenCode2PermissionRule[];
  time?: { created?: number; updated?: number; busy?: number; idle?: number };
}

/** One 2.x permission rule (`Permission.Rule`): wildcard `action` and `resource`. */
export interface OpenCode2PermissionRule {
  action: string;
  resource: string;
  effect: "allow" | "deny" | "ask";
}

/** One MCP server of the server's location (`GET /api/mcp`). */
export interface OpenCode2McpServer {
  name: string;
  status: { status: string; error?: string };
  title?: string;
}

/** `Mcp.RemoteConfigEncoded`, the only kind Orkestrator registers. */
export interface OpenCode2McpRemoteConfig {
  type: "remote";
  url: string;
  headers?: Record<string, string>;
  oauth?: false;
  /** False exposes the server's tools directly, named `<server>_<tool>`. */
  codemode?: boolean;
  timeout?: { startup?: number; catalog?: number; execution?: number };
}

export interface OpenCode2FileInput {
  uri: string;
  name?: string;
  description?: string;
}

export interface OpenCode2UserInput {
  text: string;
  files?: OpenCode2FileInput[];
}

interface MessageBase {
  id: string;
  time: { created: number; streamed?: number; completed?: number };
  metadata?: Record<string, unknown>;
}

export interface OpenCode2UserMessage extends MessageBase {
  type: "user";
  text: string;
}

export interface OpenCode2TextContent {
  type: "text";
  text: string;
}

export interface OpenCode2ReasoningContent {
  type: "reasoning";
  text: string;
}

/** `Tool.Content`: what a settled tool call returned to the model. */
export type OpenCode2ToolResultContent =
  | { type: "text"; text: string }
  | { type: "file"; uri: string; mime: string; name?: string | null };

export interface OpenCode2ToolState {
  status: "streaming" | "running" | "completed" | "error";
  /** A partial JSON string while `streaming`, the decoded input after. */
  input?: unknown;
  content?: OpenCode2ToolResultContent[];
  metadata?: Record<string, unknown>;
  error?: OpenCode2StructuredError;
}

export interface OpenCode2ToolContent {
  type: "tool";
  id: string;
  name: string;
  executed?: boolean;
  state?: OpenCode2ToolState;
  time?: { created?: number; ran?: number; completed?: number };
}

export interface OpenCode2AssistantMessage extends MessageBase {
  type: "assistant";
  agent?: string;
  model?: OpenCode2ModelRef;
  content: Array<OpenCode2TextContent | OpenCode2ReasoningContent | OpenCode2ToolContent>;
  finish?: string;
  cost?: number;
  tokens?: OpenCode2TokenUsage;
  error?: OpenCode2StructuredError;
  retry?: { attempt?: number; at?: number; error?: OpenCode2StructuredError };
}

/** Appended when a run settles: the snapshot's run boundary. */
export interface OpenCode2IdleMessage extends MessageBase {
  type: "idle";
  outcome: OpenCode2RunOutcome;
  error?: OpenCode2StructuredError;
}

/** Any other row kind (synthetic, system, shell, compaction, switches, …). */
export interface OpenCode2OtherMessage extends MessageBase {
  type: string;
}

export type OpenCode2Message =
  OpenCode2UserMessage | OpenCode2AssistantMessage | OpenCode2IdleMessage | OpenCode2OtherMessage;

/** `POST /api/session/:id/synthetic`. */
export interface OpenCode2SyntheticInput {
  id: string;
  text: string;
  description?: string;
  delivery: OpenCode2InboxDelivery;
  resume: boolean;
  metadata?: Record<string, unknown>;
}

/** A pending inbox entry (`GET /api/session/:id/inbox`). */
export interface OpenCode2InboxItem {
  id: string;
  type: string;
  delivery?: OpenCode2InboxDelivery;
  payload?: { text?: string; metadata?: Record<string, unknown> };
}

/** `Job.Kind` at 2.4.4 (`packages/schema/src/job.ts`). */
export const OPENCODE2_BACKGROUND_JOB_KINDS = [
  "shell",
  "subagent",
  "image",
  "video",
  "codemode",
] as const;
export type OpenCode2BackgroundJobKind = (typeof OPENCODE2_BACKGROUND_JOB_KINDS)[number];
export type OpenCode2BackgroundJobStatus = "running" | "completed" | "error" | "cancelled";

/** The fields every `Job.Info` carries. */
interface OpenCode2BackgroundJobBase {
  /** The job's id: a shell's id, a sub-agent's child session id, a `videoID`, `cm_…`. */
  id: string;
  /** The session the job reports to (for a sub-agent, its parent). */
  sessionID: string;
  status: OpenCode2BackgroundJobStatus;
  title?: string;
  /** Milliseconds since the epoch; `completed` once the job settled. */
  time: { started: number; completed?: number };
}

/**
 * A background job, as `GET /api/experimental/job` lists it and the
 * ephemeral `experimental.job.updated` event carries it (`Job.Info`, 2.4.4;
 * `video` joined the union in 2.4.0). Listed from the moment the work moves
 * to the background until its report has been admitted to the owning
 * session's inbox, whatever its `status`.
 */
export type OpenCode2BackgroundJob =
  | (OpenCode2BackgroundJobBase & {
      kind: "shell";
      /** The command's id under `/api/shell/{id}`. */
      shellID: string;
      command: string;
    })
  | (OpenCode2BackgroundJobBase & {
      kind: "subagent";
      childSessionID: string;
      agent: string;
      description: string;
    })
  | (OpenCode2BackgroundJobBase & { kind: "image"; path: string; model: string })
  | (OpenCode2BackgroundJobBase & { kind: "video"; path: string })
  | (OpenCode2BackgroundJobBase & { kind: "codemode" });

export interface OpenCode2PermissionRequest {
  id: string;
  sessionID: string;
  action: string;
  resources: string[];
  /** Patterns an `always` reply would save; never used (owner decision 1, 2026-11-09). */
  save?: string[];
  /** Tool-specific detail, e.g. `{ files: [FileDiff] }` for an edit. */
  metadata?: Record<string, unknown>;
  source?: { type: "tool"; messageID: string; id: string };
  message?: string;
}

export interface OpenCode2Form {
  id: string;
  sessionID: string;
  title: string;
  /** `{ kind: "question", tool }` for the question tool. */
  metadata?: Record<string, unknown>;
  /** `Form.Fields`, validated by `forms.ts` (a newer server's field kind degrades). */
  fields: unknown;
}

export function isOpenCode2UserMessage(message: OpenCode2Message): message is OpenCode2UserMessage {
  return message.type === "user" && typeof (message as { text?: unknown }).text === "string";
}

export function isOpenCode2IdleMessage(message: OpenCode2Message): message is OpenCode2IdleMessage {
  return message.type === "idle";
}
