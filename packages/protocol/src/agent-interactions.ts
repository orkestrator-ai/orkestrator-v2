/**
 * Provider-neutral coordination contract for blocking agent interactions.
 *
 * This is deliberately a presentation and policy contract, not a replacement
 * for provider wire formats. Bridges retain the exact upstream payload,
 * generation identity and response mapper in {@link AgentInteractionAdapterRequest}.
 */

import { parsePermissionRuleOffer, type PermissionRuleOffer } from "./permission-rules.js";
import { wrapSystemInstructions } from "./review-evidence-frames.js";

export const AGENT_INTERACTION_CONTRACT_VERSION = 1 as const;
export const AGENT_INTERACTION_POLICY_VERSION = 1 as const;
export const AGENT_INTERACTION_JOURNAL_VERSION = 1 as const;
export const AGENT_INTERACTION_SUMMARY_VERSION = 1 as const;

/** Product-owned deadline used unless a provider publishes a shorter one. */
export const AGENT_INTERACTION_DEFAULT_TIMEOUT_MS = 5 * 60 * 1_000;

/**
 * The longest a user's pause holds a request before it expires anyway.
 *
 * Long enough to read as "until I come back", short enough that a forgotten
 * card cannot pin a turn — and its CLI child — open for the life of the bridge.
 * A provider with a shorter limit of its own caps it further.
 */
export const AGENT_INTERACTION_HOLD_CEILING_MS = 24 * 60 * 60 * 1_000;

/**
 * Claude's AskUserQuestion boundary accepts one string per question. JSON is
 * used for multi-select so labels containing commas remain unambiguous.
 */
export function serializeClaudeQuestionAnswer(
  values: readonly string[],
  multiple: boolean,
): string {
  // Claude's UI deliberately permits a single-select option and an additional
  // custom answer. Preserve that long-standing pair instead of silently
  // dropping everything after the first value. JSON is also the only lossless
  // representation when a value itself contains commas, quotes, or unicode.
  return multiple || values.length > 1 ? JSON.stringify(values) : (values[0] ?? "");
}

/**
 * Whether a Markdown path is plausibly an implementation plan.
 *
 * Claude normally writes plans under `.claude/plans/`, while projects may
 * deliberately keep reviewed plans under `plans/` or `docs/plans/`. Outside
 * those directories, require a plan-shaped filename so an unrelated README or
 * release note cannot become the authorization body for ExitPlanMode.
 */
export function isPlanMarkdownPath(path: string): boolean {
  const normalized = path.replaceAll("\\", "/").toLowerCase();
  if (!normalized.endsWith(".md")) return false;
  const segments = normalized.split("/").filter(Boolean);
  const filename = segments.at(-1) ?? "";
  return (
    /(^|[-_])plan\.md$/.test(filename) ||
    /plan[-_].*\.md$/.test(filename) ||
    segments.slice(0, -1).includes("plans")
  );
}

export const AGENT_INTERACTION_LIMITS = Object.freeze({
  maxPendingRequests: 64,
  maxQuestionsPerRequest: 16,
  maxOptionsPerQuestion: 32,
  maxTextLength: 16_384,
  maxAnswerCount: 16,
  maxFreeTextBytes: 16_384,
  maxSerializedPayloadBytes: 256 * 1024,
  maxIdLength: 512,
  maxProviderValueLength: 4_096,
  /** An {@link AgentInteractionSource} name; the Claude bridge bounds it the same. */
  maxSourceNameLength: 256,
  maxJournalEntries: 512,
  maxWorkflowSummaries: 64,
  /** File changes one approval card shows; the rest are counted in `fileChangesOmitted`. */
  maxFileChanges: 20,
  /** One file change's path. */
  maxFileChangePathLength: 4_096,
  /** One file change's `diff`, `oldText` or `newText`, in UTF-16 code units. */
  maxFileChangeTextLength: 64 * 1024,
  /**
   * Every file change's text together (`agentInteractionFileChanges` counts
   * serialized bytes against it). Leaves room in the 256 KiB request for the
   * rest of the presentation; the mapper drops changes past it and counts them
   * as omitted rather than failing the request.
   */
  maxFileChangesTotalLength: 160 * 1024,
} as const);

/** Terminal journal records are retained for seven days during normal cleanup. */
export const AGENT_INTERACTION_JOURNAL_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;

/**
 * Unfinished claims are reclaimed as `stale` after one day.
 *
 * A blocking interaction is answered, declined, denied or abandoned in seconds;
 * one that is still unfinished a day later belongs to a workflow, generation or
 * process that no longer exists. Without this the only entries that ever expire
 * are the terminal ones, so a single crash between claiming and recording leaks
 * a permanent record and enough leaks make the journal unreadable forever.
 */
export const AGENT_INTERACTION_CLAIM_RETENTION_MS = 24 * 60 * 60 * 1_000;

/**
 * Longest processing lease a resolver may assert, one hour.
 *
 * A lease extends the life of an unfinished claim, so without a ceiling a
 * single far-future `expiresAt` — from a forward clock jump during acquisition,
 * or a hand-edited journal — pins its entry past
 * {@link AGENT_INTERACTION_CLAIM_RETENTION_MS} forever. Enough pinned entries
 * saturate the journal and every subsequent claim is dropped, which is the
 * permanent, unrecoverable failure that retention exists to prevent. The real
 * lease is two minutes; an hour is generous headroom that still expires.
 */
export const AGENT_INTERACTION_MAX_PROCESSING_LEASE_MS = 60 * 60 * 1_000;

export const AGENT_INTERACTION_PROVIDERS = [
  "claude",
  "opencode",
  "codex",
  "cursor",
  "grok",
  "pi",
  "antigravity",
] as const;
export type AgentInteractionProvider = (typeof AGENT_INTERACTION_PROVIDERS)[number];

export const AGENT_INTERACTION_KINDS = [
  "question",
  "plan-approval",
  "command-approval",
  "file-approval",
  "permission",
  "mcp-form",
  "mcp-url",
  "elicitation",
  "terminal-selection",
] as const;
export type AgentInteractionKind = (typeof AGENT_INTERACTION_KINDS)[number];

export const AGENT_INTERACTION_ORIGINS = [
  "interactive-native",
  "interactive-tmux",
  "coordinator",
  "build-pipeline",
  /** Unattended reviewer, consolidation and fix sessions of Multi Review and review fan-out. */
  "automated-review",
] as const;
export type AgentInteractionOrigin = (typeof AGENT_INTERACTION_ORIGINS)[number];

export const AGENT_INTERACTION_STATES = [
  "pending",
  "answering",
  "resolved",
  "declined",
  "denied",
  "cancelled",
  "withdrawn",
  "expired",
  "failed",
] as const;
export type AgentInteractionState = (typeof AGENT_INTERACTION_STATES)[number];

export const AGENT_INTERACTION_RESOLUTION_ACTIONS = [
  "answer",
  "approve-for-session",
  "decline",
  "deny",
  "cancel",
] as const;
export type AgentInteractionResolutionAction =
  (typeof AGENT_INTERACTION_RESOLUTION_ACTIONS)[number];

export const AGENT_INTERACTION_APPLY_RESULTS = [
  "applied",
  "stale",
  "already-resolved",
  "rejected",
  "provider-unavailable",
] as const;
export type AgentInteractionApplyResult = (typeof AGENT_INTERACTION_APPLY_RESULTS)[number];

/**
 * A broader authorization an option carries beyond this one request.
 *
 * Providers offer these as their own concept — Codex's execpolicy and network
 * amendments, Claude's `canUseTool` suggestions — and each would otherwise need
 * a provider-shaped button. Expressed as one more option instead, so the card
 * stays generic and the user sees "approve" and "approve and remember" side by
 * side rather than in two different places.
 *
 * `detail` is what the amendment actually grants, in the provider's own words,
 * bounded like every other presented string. A card must not offer an
 * amendment it cannot describe: an unexplained "and remember this" is exactly
 * the click a user should not be asked to make.
 */
export interface AgentInteractionAmendment {
  kind: "exec-policy" | "network-policy" | "permission-grant";
  detail: string;
}

export interface AgentInteractionOption {
  /** Stable identity submitted by clients. */
  id: string;
  label: string;
  /** Exact value supplied to the provider by its adapter; never inferred from label. */
  providerValue: string;
  description?: string;
  /**
   * Plain-text preview of what the option would produce (a Claude
   * AskUserQuestion option's `preview`, Markdown/ASCII). Shown verbatim in a
   * monospace block; never rendered as Markdown or HTML.
   */
  preview?: string;
  amendment?: AgentInteractionAmendment;
}

export interface AgentInteractionQuestion {
  id: string;
  prompt: string;
  description?: string;
  required: boolean;
  multiple: boolean;
  /** Secret values may only travel in a live provider response. */
  secret: boolean;
  allowFreeText: boolean;
  options: AgentInteractionOption[];
}

/**
 * One change an approval would make, shown as its own compact diff. An agent
 * that edits several hunks sends one each (ACP `diff` content items;
 * Antigravity 1.5.22+). File contents: presentation only, like `url`. The
 * content-free serializers (transcript events, workflow summaries, telemetry)
 * are allow-lists and never carry it, and nothing derives approval eligibility
 * from it.
 */
export interface AgentInteractionFileChange {
  path: string;
  /** A rendered unified diff of this change (`---`/`+++`/`@@` lines). */
  diff?: string;
  /** Whole text before the change, when the provider sent states rather than a diff. */
  oldText?: string;
  /** Whole text after the change; required when `diff` is absent. */
  newText?: string;
  additions?: number;
  deletions?: number;
}

export interface AgentInteractionPresentation {
  title: string;
  body?: string;
  questions: AgentInteractionQuestion[];
  /** Presented only to the user. Content-free serializers always omit it. */
  url?: string;
  confirmLabel?: string;
  declineLabel?: string;
  /** Fail closed when an authorization request lacks enough detail to approve. */
  confirmDisabled?: boolean;
  /** For plan approvals, whether `body` is provider-supplied plan Markdown. */
  planAvailable?: boolean;
  /** Optional broader authorization supported by the provider. */
  approveForSessionLabel?: string;
  /**
   * "Approve and remember" as an Orkestrator rule (todo 0723 (retired)): the patterns
   * the user may save, or why this request can't be remembered. Absent when
   * the request is not one a rule could answer at all. The backend re-derives
   * the offer before saving; a pattern the client sends that is not in it is
   * refused.
   */
  ruleOffer?: PermissionRuleOffer;
  /**
   * The changes a file approval would make, one compact diff each, bounded
   * by `AGENT_INTERACTION_LIMITS.maxFileChanges` and the text limits. File
   * contents: presented only to the user, never copied by a content-free
   * serializer. Absent from a bridge that predates it.
   */
  fileChanges?: AgentInteractionFileChange[];
  /** Changes the provider sent that were left out of `fileChanges` to stay bounded. */
  fileChangesOmitted?: number;
}

/**
 * Why pausing a request's countdown is limited or unavailable.
 *
 * - `provider-limit`: the provider stops waiting at a time it publishes (Grok's
 *   own question timeout and turn limit, a Codex question's auto-resolution,
 *   Pi's turn limit). A pause holds only until then; `expiresAt` says when.
 * - `upstream-may-expire`: someone behind the provider keeps a deadline nobody
 *   publishes — the MCP server that asked — and may stop waiting first.
 * - `no-extension`: the provider's own limit is already the countdown, so a
 *   pause would buy nothing.
 * - `bridge-outdated`: the bridge serving this session predates pausing; it
 *   updates when the environment restarts.
 */
export const AGENT_INTERACTION_HOLD_REASONS = [
  "provider-limit",
  "upstream-may-expire",
  "no-extension",
  "bridge-outdated",
] as const;
export type AgentInteractionHoldReason = (typeof AGENT_INTERACTION_HOLD_REASONS)[number];

/** Reasons that leave a pause available, only limited. */
const LIMITED_HOLD_REASONS = new Set<AgentInteractionHoldReason>([
  "provider-limit",
  "upstream-may-expire",
]);

/**
 * Whether the user may pause a request's countdown, and whether it is paused.
 *
 * The authority that owns the deadline publishes this beside `expiresAt`. A
 * pause is enforced there, never in a client: while `heldAt` is present the
 * timer that would decline the request is stopped, and `expiresAt` is the hard
 * ceiling the pause still ends at ({@link AGENT_INTERACTION_HOLD_CEILING_MS}, or
 * the provider's own shorter limit). Absent means the authority predates
 * pausing or publishes no deadline at all.
 */
export interface AgentInteractionHold {
  /** Whether a pause (or, while paused, a resume) can be requested now. */
  available: boolean;
  /** When the user paused the countdown; present only while paused. */
  heldAt?: number;
  /** Why the pause is limited, or why it is unavailable. */
  reason?: AgentInteractionHoldReason;
}

/**
 * Kinds of {@link AgentInteractionSource}. Only MCP servers today; the field is
 * a union so a provider can name another kind of requester later without a new
 * top-level key.
 */
export const AGENT_INTERACTION_SOURCE_KINDS = ["mcp-server"] as const;
export type AgentInteractionSourceKind = (typeof AGENT_INTERACTION_SOURCE_KINDS)[number];

/**
 * Where a provider says the definition of a source came from, as a short
 * lowercase token (Claude: `user`, `project`, `local`, `dynamic`, `plugin`,
 * `managed`, `enterprise`, `claudeai`, `agent`, `sdk`). An open set: a client
 * shows an unknown value as an unrecognised configured source.
 */
const SOURCE_SCOPE_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;

/**
 * Who asked, when the provider reports it: today the MCP server serving the
 * tool a permission request is for. Optional and provenance only — it never
 * changes how a request is answered, and requests without it render as they
 * did before the field existed.
 */
export interface AgentInteractionSource {
  kind: AgentInteractionSourceKind;
  /** The server's name as configured: untrusted display text. */
  name: string;
  /** Where its definition came from; see {@link agentInteractionSourceScopeLabel}. */
  scope?: string;
}

const SOURCE_SCOPE_LABELS: Readonly<Record<string, string>> = Object.freeze({
  user: "user settings",
  project: "project settings",
  local: "local settings",
  dynamic: "session settings",
  plugin: "a plugin",
  managed: "managed settings",
  enterprise: "enterprise settings",
  claudeai: "a claude.ai connector",
  agent: "an agent definition",
  sdk: "the agent host",
});

/**
 * Builds a source from provider-reported values, or `undefined` when the name
 * is missing or too long to show exactly. A scope that is not a short
 * lowercase token is dropped rather than shown.
 */
export function mcpServerInteractionSource(
  name: unknown,
  scope?: unknown,
): AgentInteractionSource | undefined {
  if (!isBoundedString(name, AGENT_INTERACTION_LIMITS.maxSourceNameLength)) return undefined;
  return {
    kind: "mcp-server",
    name,
    ...(typeof scope === "string" && SOURCE_SCOPE_PATTERN.test(scope) ? { scope } : {}),
  };
}

/**
 * Human wording for a source's scope, or `undefined` when there is none. An
 * unknown scope reads as configuration, never as the agent host itself: the
 * host scope (`sdk`) is the one a configured server cannot claim.
 */
export function agentInteractionSourceScopeLabel(scope: string | undefined): string | undefined {
  if (!scope) return undefined;
  return Object.hasOwn(SOURCE_SCOPE_LABELS, scope)
    ? SOURCE_SCOPE_LABELS[scope]
    : "other configuration";
}

/** The one-line text form, for consumers that show a request as text only. */
export function agentInteractionSourceLine(source: AgentInteractionSource): string {
  const scope = agentInteractionSourceScopeLabel(source.scope);
  return `MCP server: ${source.name}${scope ? ` (from ${scope})` : ""}`;
}

/**
 * What an MCP server says about the tool a request is for, in MCP's own tool
 * annotation vocabulary (`readOnlyHint`, `destructiveHint`, `idempotentHint`,
 * `openWorldHint`). Each member is present only when the server declared it.
 *
 * The server declares these itself and nothing verifies them, so they are
 * presentation only: they never make a request rule-eligible, never answer
 * one, and never change how it is answered.
 */
export interface AgentInteractionToolHints {
  readOnly?: boolean;
  destructive?: boolean;
  idempotent?: boolean;
  openWorld?: boolean;
}

const TOOL_HINT_KEYS = ["readOnly", "destructive", "idempotent", "openWorld"] as const;
const TOOL_HINT_KEY_SET = new Set<string>(TOOL_HINT_KEYS);
/** MCP's annotation member for each hint. */
const MCP_TOOL_ANNOTATION_KEYS: Readonly<Record<(typeof TOOL_HINT_KEYS)[number], string>> =
  Object.freeze({
    readOnly: "readOnlyHint",
    destructive: "destructiveHint",
    idempotent: "idempotentHint",
    openWorld: "openWorldHint",
  });

function toolHintsFrom(
  value: unknown,
  keyFor: (key: (typeof TOOL_HINT_KEYS)[number]) => string,
): AgentInteractionToolHints | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const source = value as Record<string, unknown>;
  const hints: AgentInteractionToolHints = {};
  for (const key of TOOL_HINT_KEYS) {
    const declared = source[keyFor(key)];
    if (typeof declared === "boolean") hints[key] = declared;
  }
  return Object.keys(hints).length > 0 ? hints : undefined;
}

/**
 * Tool hints from an MCP `ToolAnnotations` object as a server sent it, or
 * `undefined` when it declares none. A member that is not a boolean is
 * dropped, never guessed; MCP's defaults are not filled in.
 */
export function agentInteractionToolHintsFromMcpAnnotations(
  annotations: unknown,
): AgentInteractionToolHints | undefined {
  return toolHintsFrom(annotations, (key) => MCP_TOOL_ANNOTATION_KEYS[key]);
}

/**
 * Tool hints a bridge forwarded in the shared shape, keeping only boolean
 * members; `undefined` when none survive. Malformed input is absent, never an
 * error: hints are optional context for the card.
 */
export function parseAgentInteractionToolHints(
  value: unknown,
): AgentInteractionToolHints | undefined {
  return toolHintsFrom(value, (key) => key);
}

/**
 * The one tag a card shows for a tool's hints: `read-only` or `destructive`,
 * or `undefined` when the server declared neither. MCP reads `destructiveHint`
 * only when `readOnlyHint` is false, so a server claiming both gets no tag
 * rather than the reassuring one.
 */
export function agentInteractionToolHintTag(
  hints: AgentInteractionToolHints | undefined,
): "read-only" | "destructive" | undefined {
  if (!hints) return undefined;
  if (hints.readOnly === true) return hints.destructive === true ? undefined : "read-only";
  return hints.destructive === true ? "destructive" : undefined;
}

/** Text a card shows on a request a person must answer themselves. */
export const AGENT_INTERACTION_HUMAN_REQUIRED_TEXT =
  "You need to answer this yourself: a saved rule can't approve it.";

function toolHintLine(hints: AgentInteractionToolHints): string | undefined {
  const tag = agentInteractionToolHintTag(hints);
  return tag ? `The MCP server describes this tool as ${tag}.` : undefined;
}

/**
 * A request's body for consumers that show it as text only (the public CLI,
 * workflow summaries): the source line, the tool hint and the human-required
 * line when there are any, then the body.
 */
export function agentInteractionTextBody(request: {
  presentation: { body?: string };
  source?: AgentInteractionSource;
  toolHints?: AgentInteractionToolHints;
  humanRequired?: true;
}): string | undefined {
  const lines = [
    ...(request.source ? [agentInteractionSourceLine(request.source)] : []),
    ...(request.toolHints ? [toolHintLine(request.toolHints)].filter(isDefined) : []),
    ...(request.humanRequired === true ? [AGENT_INTERACTION_HUMAN_REQUIRED_TEXT] : []),
    ...(request.presentation.body ? [request.presentation.body] : []),
  ];
  return lines.length > 0 ? lines.join("\n") : undefined;
}

function isDefined<T>(value: T | undefined): value is T {
  return value !== undefined;
}

export interface AgentInteractionRequest {
  version: typeof AGENT_INTERACTION_CONTRACT_VERSION;
  /** Opaque, stable for this upstream request's lifetime. */
  id: string;
  provider: AgentInteractionProvider;
  kind: AgentInteractionKind;
  origin: AgentInteractionOrigin;
  sessionId: string;
  state: AgentInteractionState;
  revision: number;
  presentation: AgentInteractionPresentation;
  /** Authority-owned absolute epoch milliseconds. */
  createdAt: number;
  updatedAt: number;
  /** Absent only when the authority publishes no deadline. */
  expiresAt?: number;
  /** Pause state of the deadline; only meaningful alongside `expiresAt`. */
  hold?: AgentInteractionHold;
  /** Who asked, when the provider reports it. */
  source?: AgentInteractionSource;
  /**
   * Set when the provider says only a person may answer this request (Claude's
   * `suppressAlwaysAllowRule`, `matchedAskRule` or ask-rule decision reason,
   * Codex's `humanCommand`).
   * Such a request is never answered by, or offered as, an Orkestrator rule
   * and offers no session-wide approval. `ruleEligible` on the bridge payload
   * stays the enforcement gate; this is what lets the card say why.
   */
  humanRequired?: true;
  /** What the serving MCP server declares about the tool; presentation only. */
  toolHints?: AgentInteractionToolHints;
  /**
   * Whether the turn is waiting on this request.
   *
   * Defaults to `true`, which is what every request predating this field was.
   * A non-blocking request is still shown and still answerable, but it must not
   * hold the session's activity at `waiting` — a build pipeline that reads a
   * non-blocking question as a stall parks a turn that is in fact still
   * running.
   */
  blocking?: boolean;
}

export interface AgentInteractionSnapshot {
  version: typeof AGENT_INTERACTION_CONTRACT_VERSION;
  revision: number;
  requests: AgentInteractionRequest[];
}

export interface AgentInteractionQuestionAnswer {
  questionId: string;
  optionIds?: string[];
  freeText?: string;
}

export interface AgentInteractionAnswer {
  version: typeof AGENT_INTERACTION_CONTRACT_VERSION;
  interactionId: string;
  sessionId: string;
  answers: AgentInteractionQuestionAnswer[];
}

export interface AgentInteractionResolution {
  version: typeof AGENT_INTERACTION_CONTRACT_VERSION;
  interactionId: string;
  sessionId: string;
  action: AgentInteractionResolutionAction;
  answer?: AgentInteractionAnswer;
  /** Optional live-only plan revision feedback; never written to summaries. */
  feedback?: string;
  resolvedAt: number;
}

export interface AgentInteractionApplyOutcome {
  result: AgentInteractionApplyResult;
  interactionId: string;
  sessionId: string;
  revision: number;
}

/**
 * Adapter-only identity and exact upstream payload. It must not be copied into
 * presentation snapshots, workflow summaries, logs, telemetry, or journals.
 */
export interface AgentInteractionAdapterRequest<TPayload = unknown> {
  interactionId: string;
  provider: AgentInteractionProvider;
  providerRequestId: string;
  providerSessionId: string;
  generation?: string | number;
  threadId?: string;
  itemId?: string;
  payload: TPayload;
}

export type AgentInteractionPolicyMode = "interactive" | "unattended";
export type AgentInteractionPolicyAction = "await-user" | "decline-and-continue" | "deny-and-fail";

export interface AgentInteractionPolicy {
  version: typeof AGENT_INTERACTION_POLICY_VERSION;
  mode: AgentInteractionPolicyMode;
  input: AgentInteractionPolicyAction;
  authorization: AgentInteractionPolicyAction;
  unknown: "deny-and-fail";
  /**
   * Per-kind overrides, for kinds the input/authorization split answers badly.
   *
   * The two coarse buckets are still the default. This exists because some
   * kinds are neither: an MCP elicitation is a *server* asking for input rather
   * than the agent asking the user, and declining one lets the turn continue,
   * while denying a command approval must fail the turn. Absent means "use the
   * bucket", which is what every policy predating this field did.
   */
  kinds?: Partial<Record<AgentInteractionKind, AgentInteractionPolicyAction>>;
}

/**
 * Told to every unattended workflow turn (build stages, graph agent nodes):
 * nobody can answer a provider input request, and silence is not consent.
 */
export const UNATTENDED_POLICY_INSTRUCTION =
  "This is a non-interactive build session: no user can answer a provider input request. " +
  "If input is unavailable or declined, choose the safest likely assumption yourself, " +
  "state that assumption, and continue. Never treat the absence of a person as authorization.";

/** The unattended policy as one system-instructions frame. */
export function unattendedPolicyFrame(): string {
  return wrapSystemInstructions(UNATTENDED_POLICY_INSTRUCTION);
}

/** Append the unattended policy frame to a workflow prompt. */
export function withUnattendedPolicy(prompt: string): string {
  return `${prompt}\n\n${unattendedPolicyFrame()}`;
}

export const INTERACTIVE_AGENT_INTERACTION_POLICY: AgentInteractionPolicy = Object.freeze({
  version: AGENT_INTERACTION_POLICY_VERSION,
  mode: "interactive",
  input: "await-user",
  authorization: "await-user",
  unknown: "deny-and-fail",
});

export const UNATTENDED_AGENT_INTERACTION_POLICY: AgentInteractionPolicy = Object.freeze({
  version: AGENT_INTERACTION_POLICY_VERSION,
  mode: "unattended",
  input: "decline-and-continue",
  authorization: "deny-and-fail",
  unknown: "deny-and-fail",
  kinds: Object.freeze({
    /**
     * An MCP *server* asking for input, not the agent asking the user.
     *
     * These are already in the `input` bucket and so already decline; they are
     * named explicitly because the reason is different and worth keeping: the
     * MCP spec defines `decline` as an outcome the server is expected to
     * handle, so refusing one fails the tool call on its own terms rather than
     * failing the turn around it.
     *
     * `permission` is deliberately **not** listed. It looks like the natural
     * candidate — "the agent asked to widen what it may do, so refuse and let
     * it carry on" — but the kind is overloaded across providers. Codex uses it
     * for a genuine capability escalation, while OpenCode maps a per-tool
     * approval onto it: an unattended OpenCode session refused permission to
     * edit files would continue as an agent that cannot write, burning the rest
     * of the pipeline to produce nothing. Failing there is the better outcome,
     * and the ambiguity is not something a per-kind default can resolve — plan
     * 12's execution policy is where that distinction belongs.
     */
    "mcp-form": "decline-and-continue",
    "mcp-url": "decline-and-continue",
    elicitation: "decline-and-continue",
    // Running a command or writing a file with nobody watching is the case the
    // unattended policy exists to prevent. Unchanged, and stated here so it
    // cannot be softened by a later change to the `authorization` bucket.
    "command-approval": "deny-and-fail",
    "file-approval": "deny-and-fail",
  }) as Partial<Record<AgentInteractionKind, AgentInteractionPolicyAction>>,
});

export const AGENT_INTERACTION_JOURNAL_STATES = [
  "claimed",
  "provider-resolved",
  "workflow-recorded",
] as const;
export type AgentInteractionJournalState = (typeof AGENT_INTERACTION_JOURNAL_STATES)[number];

export const AGENT_INTERACTION_OUTCOMES = [
  "answered",
  "auto-declined",
  "denied",
  "cancelled",
  "withdrawn",
  "expired",
  "failed",
  "stale",
] as const;
export type AgentInteractionOutcome = (typeof AGENT_INTERACTION_OUTCOMES)[number];

export interface AgentInteractionResolutionClaim {
  workflowType: "build-pipeline";
  workflowId: string;
  phase: string;
  /** Pipeline/review revision or generation fencing this claim. */
  fence: string | number;
  claimedAt: number;
}

/**
 * Exclusive, renewable ownership of provider resolution work.
 *
 * This lease is deliberately distinct from the durable workflow claim: a
 * crashed resolver may be replaced after `expiresAt`, while the journal entry
 * continues to fence duplicate workflow resolution by interaction identity.
 */
export interface AgentInteractionResolutionProcessingLease {
  ownerId: string;
  token: string;
  acquiredAt: number;
  expiresAt: number;
}

export interface AgentInteractionResolutionJournalEntry {
  id: string;
  interactionId: string;
  provider: AgentInteractionProvider;
  kind: AgentInteractionKind;
  sessionId: string;
  state: AgentInteractionJournalState;
  claim: AgentInteractionResolutionClaim;
  /** Present only while a resolver exclusively owns a `claimed` entry. */
  processing?: AgentInteractionResolutionProcessingLease;
  outcome?: AgentInteractionOutcome;
  providerResolvedAt?: number;
  workflowRecordedAt?: number;
}

export interface AgentInteractionResolutionJournal {
  version: typeof AGENT_INTERACTION_JOURNAL_VERSION;
  entries: AgentInteractionResolutionJournalEntry[];
}

export interface AgentInteractionWorkflowSummaryEntry {
  provider: AgentInteractionProvider;
  kind: AgentInteractionKind;
  phase: string;
  sessionId: string;
  firstSeenAt: number;
  lastResolvedAt?: number;
  outcome: AgentInteractionOutcome;
  count: number;
}

export interface AgentInteractionWorkflowSummary {
  version: typeof AGENT_INTERACTION_SUMMARY_VERSION;
  entries: AgentInteractionWorkflowSummaryEntry[];
}

/**
 * Kinds routed by {@link AgentInteractionPolicy.input}. Together with
 * {@link AGENT_INTERACTION_AUTHORIZATION_KINDS} these must partition
 * {@link AGENT_INTERACTION_KINDS}; a kind in neither list falls through to
 * `policy.unknown`, which denies. A test pins the partition so a kind added
 * without being classified fails loudly instead of silently denying.
 */
export const AGENT_INTERACTION_INPUT_KINDS = [
  "question",
  "mcp-form",
  "mcp-url",
  "elicitation",
  "terminal-selection",
] as const satisfies readonly AgentInteractionKind[];

/** Kinds routed by {@link AgentInteractionPolicy.authorization}. */
export const AGENT_INTERACTION_AUTHORIZATION_KINDS = [
  "plan-approval",
  "command-approval",
  "file-approval",
  "permission",
] as const satisfies readonly AgentInteractionKind[];

const INPUT_KINDS = new Set<AgentInteractionKind>(AGENT_INTERACTION_INPUT_KINDS);
const AUTHORIZATION_KINDS = new Set<AgentInteractionKind>(AGENT_INTERACTION_AUTHORIZATION_KINDS);
const PROVIDERS = new Set<string>(AGENT_INTERACTION_PROVIDERS);
const KINDS = new Set<string>(AGENT_INTERACTION_KINDS);
const ORIGINS = new Set<string>(AGENT_INTERACTION_ORIGINS);
const STATES = new Set<string>(AGENT_INTERACTION_STATES);
const RESOLUTION_ACTIONS = new Set<string>(AGENT_INTERACTION_RESOLUTION_ACTIONS);
const APPLY_RESULTS = new Set<string>(AGENT_INTERACTION_APPLY_RESULTS);
const JOURNAL_STATES = new Set<string>(AGENT_INTERACTION_JOURNAL_STATES);
const OUTCOMES = new Set<string>(AGENT_INTERACTION_OUTCOMES);
const POLICY_ACTIONS = new Set<string>(["await-user", "decline-and-continue", "deny-and-fail"]);
const TERMINAL_JOURNAL_STATE: AgentInteractionJournalState = "workflow-recorded";

const REQUEST_KEYS = new Set([
  "version",
  "id",
  "provider",
  "kind",
  "origin",
  "sessionId",
  "state",
  "revision",
  "presentation",
  "blocking",
  "createdAt",
  "updatedAt",
  "expiresAt",
  "hold",
  "source",
  "humanRequired",
  "toolHints",
]);
const SOURCE_KEYS = new Set(["kind", "name", "scope"]);
const SOURCE_KINDS = new Set<string>(AGENT_INTERACTION_SOURCE_KINDS);
const HOLD_KEYS = new Set(["available", "heldAt", "reason"]);
const HOLD_REASONS = new Set<string>(AGENT_INTERACTION_HOLD_REASONS);
const PRESENTATION_KEYS = new Set([
  "title",
  "body",
  "questions",
  "url",
  "confirmLabel",
  "declineLabel",
  "confirmDisabled",
  "planAvailable",
  "approveForSessionLabel",
  "ruleOffer",
  "fileChanges",
  "fileChangesOmitted",
]);
const FILE_CHANGE_KEYS = new Set(["path", "diff", "oldText", "newText", "additions", "deletions"]);
const QUESTION_KEYS = new Set([
  "id",
  "prompt",
  "description",
  "required",
  "multiple",
  "secret",
  "allowFreeText",
  "options",
]);
const OPTION_KEYS = new Set([
  "id",
  "label",
  "providerValue",
  "description",
  "preview",
  "amendment",
]);
const AMENDMENT_KEYS = new Set(["kind", "detail"]);
const ANSWER_KEYS = new Set(["version", "interactionId", "sessionId", "answers"]);
const QUESTION_ANSWER_KEYS = new Set(["questionId", "optionIds", "freeText"]);
const RESOLUTION_KEYS = new Set([
  "version",
  "interactionId",
  "sessionId",
  "action",
  "answer",
  "feedback",
  "resolvedAt",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, keys: Set<string>): boolean {
  return Object.keys(value).every((key) => keys.has(key));
}

function isBoundedString(
  value: unknown,
  max: number = AGENT_INTERACTION_LIMITS.maxTextLength,
): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max;
}

function isOptionalBoundedString(value: unknown, max?: number): value is string | undefined {
  return value === undefined || isBoundedString(value, max);
}

function isId(value: unknown): value is string {
  return isBoundedString(value, AGENT_INTERACTION_LIMITS.maxIdLength);
}

function isEpochMilliseconds(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function isNonNegativeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function serializedBytes(value: unknown): number {
  try {
    return new TextEncoder().encode(JSON.stringify(value)).byteLength;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

function isWithinSerializedLimit(value: unknown): boolean {
  return serializedBytes(value) <= AGENT_INTERACTION_LIMITS.maxSerializedPayloadBytes;
}

/**
 * A string's UTF-16 code-unit length is never greater than its UTF-8 byte
 * length, so these sums are a lower bound on the serialized size.
 *
 * The per-field maximums alone permit a structurally valid request of roughly
 * 19 MB (16 questions x 32 options x ~37 KB of text). Serializing that just to
 * discover it overflows a 256 KB budget is exactly the amplification these
 * guards exist to prevent, and the payload arrives from a provider. Checking
 * the lower bound first rejects it without ever building the string, and can
 * never reject a value that would have passed: for anything within the byte
 * limit the lower bound is within it too.
 */
function presentationTextLength(presentation: AgentInteractionPresentation): number {
  let total =
    presentation.title.length +
    (presentation.body?.length ?? 0) +
    (presentation.url?.length ?? 0) +
    (presentation.confirmLabel?.length ?? 0) +
    (presentation.declineLabel?.length ?? 0) +
    (presentation.approveForSessionLabel?.length ?? 0) +
    (presentation.ruleOffer?.patterns.reduce((sum, pattern) => sum + pattern.length, 0) ?? 0) +
    (presentation.ruleOffer?.unavailableReason?.length ?? 0) +
    fileChangesTextLength(presentation.fileChanges ?? []);
  for (const question of presentation.questions) {
    total += question.id.length + question.prompt.length + (question.description?.length ?? 0);
    for (const option of question.options) {
      total +=
        option.id.length +
        option.label.length +
        option.providerValue.length +
        (option.description?.length ?? 0) +
        (option.preview?.length ?? 0) +
        (option.amendment?.detail.length ?? 0);
    }
  }
  return total;
}

/** The text every file change carries, summed; see `maxFileChangesTotalLength`. */
export function fileChangesTextLength(changes: readonly AgentInteractionFileChange[]): number {
  let total = 0;
  for (const change of changes) {
    total +=
      change.path.length +
      (change.diff?.length ?? 0) +
      (change.oldText?.length ?? 0) +
      (change.newText?.length ?? 0);
  }
  return total;
}

function isFileChange(value: unknown): value is AgentInteractionFileChange {
  if (!isRecord(value) || !hasOnlyKeys(value, FILE_CHANGE_KEYS)) return false;
  const max = AGENT_INTERACTION_LIMITS.maxFileChangeTextLength;
  return (
    isBoundedString(value.path, AGENT_INTERACTION_LIMITS.maxFileChangePathLength) &&
    isOptionalBoundedString(value.diff, max) &&
    isOptionalBoundedString(value.oldText, max) &&
    // An empty new text is a real state (a file emptied), unlike an empty diff.
    (value.newText === undefined ||
      (typeof value.newText === "string" && value.newText.length <= max)) &&
    (value.diff !== undefined || value.newText !== undefined) &&
    (value.additions === undefined || isNonNegativeInteger(value.additions)) &&
    (value.deletions === undefined || isNonNegativeInteger(value.deletions))
  );
}

function isFileChangeList(value: unknown): value is AgentInteractionFileChange[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= AGENT_INTERACTION_LIMITS.maxFileChanges &&
    value.every(isFileChange) &&
    fileChangesTextLength(value) <= AGENT_INTERACTION_LIMITS.maxFileChangesTotalLength
  );
}

/**
 * A provider's per-change diffs as bounded presentation fields, for a mapper
 * reading a bridge's approval. Accepts `path` or `filePath`, `diff`, and
 * `oldText`/`newText` (or `before`/`after`). A change that is malformed or
 * past a bound is left out and counted, with any count the bridge already
 * reported, in `fileChangesOmitted`. Nothing reported gives `{}`, so an older
 * bridge's approval keeps its previous presentation.
 */
export function agentInteractionFileChanges(
  values: unknown,
  reportedOmitted?: unknown,
): Pick<AgentInteractionPresentation, "fileChanges" | "fileChangesOmitted"> {
  const changes: AgentInteractionFileChange[] = [];
  let omitted = isNonNegativeInteger(reportedOmitted) ? reportedOmitted : 0;
  let total = 0;
  for (const candidate of Array.isArray(values) ? values : []) {
    const record = isRecord(candidate) ? candidate : undefined;
    const path = record?.path ?? record?.filePath;
    const oldText = record?.oldText ?? record?.before;
    const newText = record?.newText ?? record?.after;
    const change: AgentInteractionFileChange | undefined =
      record && typeof path === "string"
        ? {
            path,
            ...(typeof record.diff === "string" && record.diff ? { diff: record.diff } : {}),
            ...(typeof oldText === "string" && oldText ? { oldText } : {}),
            ...(typeof newText === "string" ? { newText } : {}),
            ...(isNonNegativeInteger(record.additions) ? { additions: record.additions } : {}),
            ...(isNonNegativeInteger(record.deletions) ? { deletions: record.deletions } : {}),
          }
        : undefined;
    // A diff makes the whole-file states redundant; keep only what renders.
    if (change?.diff !== undefined) {
      delete change.oldText;
      delete change.newText;
    }
    if (!change || !isFileChange(change)) {
      omitted += 1;
      continue;
    }
    // Counted as serialized bytes, not characters: JSON escaping and UTF-8
    // can make a change larger on the wire than its text length, and the
    // whole request must still fit `maxSerializedPayloadBytes`.
    const length = serializedBytes(change);
    if (
      changes.length >= AGENT_INTERACTION_LIMITS.maxFileChanges ||
      total + length > AGENT_INTERACTION_LIMITS.maxFileChangesTotalLength
    ) {
      omitted += 1;
      continue;
    }
    total += length;
    changes.push(change);
  }
  return {
    ...(changes.length > 0 ? { fileChanges: changes } : {}),
    ...(omitted > 0 ? { fileChangesOmitted: Math.min(omitted, 1_000_000) } : {}),
  };
}

function answerTextLength(answers: readonly AgentInteractionQuestionAnswer[]): number {
  let total = 0;
  for (const answer of answers) {
    total += answer.questionId.length + (answer.freeText?.length ?? 0);
    for (const optionId of answer.optionIds ?? []) total += optionId.length;
  }
  return total;
}

/**
 * Cheap pre-check for any structure whose text is bounded per field.
 *
 * Exported so workflow-owned payloads (the build pipeline's interaction
 * transcript) can apply the same lower bound before serializing, rather than
 * allocating a multi-hundred-megabyte string only to discover it overflows.
 */
export function isWithinTextLowerBound(length: number): boolean {
  return length <= AGENT_INTERACTION_LIMITS.maxSerializedPayloadBytes;
}

function hasUniqueStrings(values: readonly string[]): boolean {
  return new Set(values).size === values.length;
}

function isOption(value: unknown): value is AgentInteractionOption {
  if (!isRecord(value) || !hasOnlyKeys(value, OPTION_KEYS)) return false;
  return (
    isId(value.id) &&
    isBoundedString(value.label) &&
    isBoundedString(value.providerValue, AGENT_INTERACTION_LIMITS.maxProviderValueLength) &&
    isOptionalBoundedString(value.description) &&
    isOptionalBoundedString(value.preview) &&
    (value.amendment === undefined || isAmendment(value.amendment))
  );
}

function isAmendment(value: unknown): value is AgentInteractionAmendment {
  return (
    isRecord(value) &&
    hasOnlyKeys(value, AMENDMENT_KEYS) &&
    (value.kind === "exec-policy" ||
      value.kind === "network-policy" ||
      value.kind === "permission-grant") &&
    isBoundedString(value.detail)
  );
}

function isQuestion(value: unknown): value is AgentInteractionQuestion {
  if (!isRecord(value) || !hasOnlyKeys(value, QUESTION_KEYS)) return false;
  if (
    !isId(value.id) ||
    !isBoundedString(value.prompt) ||
    !isOptionalBoundedString(value.description) ||
    typeof value.required !== "boolean" ||
    typeof value.multiple !== "boolean" ||
    typeof value.secret !== "boolean" ||
    typeof value.allowFreeText !== "boolean" ||
    !Array.isArray(value.options) ||
    value.options.length > AGENT_INTERACTION_LIMITS.maxOptionsPerQuestion ||
    !value.options.every(isOption)
  ) {
    return false;
  }
  const optionIds = value.options.map((option) => option.id);
  return hasUniqueStrings(optionIds) && (value.options.length > 0 || value.allowFreeText);
}

function isPresentation(
  value: unknown,
  kind: AgentInteractionKind,
): value is AgentInteractionPresentation {
  if (!isRecord(value) || !hasOnlyKeys(value, PRESENTATION_KEYS)) return false;
  if (
    !isBoundedString(value.title) ||
    !isOptionalBoundedString(value.body) ||
    !isOptionalBoundedString(value.url) ||
    !isOptionalBoundedString(value.confirmLabel) ||
    !isOptionalBoundedString(value.declineLabel) ||
    (value.confirmDisabled !== undefined && typeof value.confirmDisabled !== "boolean") ||
    (value.planAvailable !== undefined && typeof value.planAvailable !== "boolean") ||
    !isOptionalBoundedString(value.approveForSessionLabel) ||
    (value.ruleOffer !== undefined && parsePermissionRuleOffer(value.ruleOffer) === null) ||
    (value.fileChanges !== undefined && !isFileChangeList(value.fileChanges)) ||
    (value.fileChangesOmitted !== undefined &&
      (!isNonNegativeInteger(value.fileChangesOmitted) || value.fileChangesOmitted === 0)) ||
    !Array.isArray(value.questions) ||
    value.questions.length > AGENT_INTERACTION_LIMITS.maxQuestionsPerRequest ||
    !value.questions.every(isQuestion)
  ) {
    return false;
  }
  const questionIds = value.questions.map((question) => question.id);
  if (!hasUniqueStrings(questionIds)) return false;
  if (kind !== "plan-approval" && value.planAvailable !== undefined) return false;
  // Only a file approval shows what it would change.
  if (
    kind !== "file-approval" &&
    (value.fileChanges !== undefined || value.fileChangesOmitted !== undefined)
  ) {
    return false;
  }
  if (kind === "mcp-url" && !isBoundedString(value.url)) return false;
  if (
    (kind === "question" || kind === "mcp-form" || kind === "terminal-selection") &&
    value.questions.length === 0
  ) {
    return false;
  }
  return true;
}

/**
 * Validates a published hold against the request it belongs to.
 *
 * A hold without a deadline is meaningless, a paused request must still carry
 * the ceiling it ends at, and an unavailable pause must say why — the card
 * shows that reason instead of a button.
 */
export function isAgentInteractionHold(
  value: unknown,
  request: { createdAt: number; expiresAt?: number },
): value is AgentInteractionHold {
  if (!isRecord(value) || !hasOnlyKeys(value, HOLD_KEYS)) return false;
  if (typeof value.available !== "boolean" || request.expiresAt === undefined) return false;
  const reason = value.reason;
  if (reason !== undefined && (typeof reason !== "string" || !HOLD_REASONS.has(reason))) {
    return false;
  }
  const limited =
    reason === undefined || LIMITED_HOLD_REASONS.has(reason as AgentInteractionHoldReason);
  if (value.available !== limited) return false;
  if (value.heldAt === undefined) return true;
  return (
    value.available &&
    isEpochMilliseconds(value.heldAt) &&
    value.heldAt >= request.createdAt &&
    request.expiresAt > value.heldAt
  );
}

function isSource(value: unknown): value is AgentInteractionSource {
  return (
    isRecord(value) &&
    hasOnlyKeys(value, SOURCE_KEYS) &&
    typeof value.kind === "string" &&
    SOURCE_KINDS.has(value.kind) &&
    isBoundedString(value.name, AGENT_INTERACTION_LIMITS.maxSourceNameLength) &&
    (value.scope === undefined ||
      (typeof value.scope === "string" && SOURCE_SCOPE_PATTERN.test(value.scope)))
  );
}

function isToolHints(value: unknown): value is AgentInteractionToolHints {
  return (
    isRecord(value) &&
    Object.keys(value).length > 0 &&
    hasOnlyKeys(value, TOOL_HINT_KEY_SET) &&
    Object.values(value).every((hint) => typeof hint === "boolean")
  );
}

export function isAgentInteractionRequest(value: unknown): value is AgentInteractionRequest {
  if (!isRecord(value) || !hasOnlyKeys(value, REQUEST_KEYS)) return false;
  if (
    value.version !== AGENT_INTERACTION_CONTRACT_VERSION ||
    !isId(value.id) ||
    typeof value.provider !== "string" ||
    !PROVIDERS.has(value.provider) ||
    typeof value.kind !== "string" ||
    !KINDS.has(value.kind) ||
    typeof value.origin !== "string" ||
    !ORIGINS.has(value.origin) ||
    !isId(value.sessionId) ||
    typeof value.state !== "string" ||
    !STATES.has(value.state) ||
    !isNonNegativeInteger(value.revision) ||
    (value.blocking !== undefined && typeof value.blocking !== "boolean") ||
    (value.source !== undefined && !isSource(value.source)) ||
    (value.humanRequired !== undefined && value.humanRequired !== true) ||
    (value.toolHints !== undefined && !isToolHints(value.toolHints)) ||
    !isEpochMilliseconds(value.createdAt) ||
    !isEpochMilliseconds(value.updatedAt) ||
    value.updatedAt < value.createdAt ||
    (value.expiresAt !== undefined &&
      (!isEpochMilliseconds(value.expiresAt) || value.expiresAt <= value.createdAt)) ||
    (value.hold !== undefined &&
      !isAgentInteractionHold(value.hold, {
        createdAt: value.createdAt,
        expiresAt: value.expiresAt as number | undefined,
      }))
  ) {
    return false;
  }
  const presentation = value.presentation;
  if (!isPresentation(presentation, value.kind as AgentInteractionKind)) return false;
  return (
    isWithinTextLowerBound(presentationTextLength(presentation)) && isWithinSerializedLimit(value)
  );
}

export function isAgentInteractionSnapshot(value: unknown): value is AgentInteractionSnapshot {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, new Set(["version", "revision", "requests"])) ||
    value.version !== AGENT_INTERACTION_CONTRACT_VERSION ||
    !isNonNegativeInteger(value.revision) ||
    !Array.isArray(value.requests) ||
    value.requests.length > AGENT_INTERACTION_LIMITS.maxPendingRequests ||
    !value.requests.every(
      (request) =>
        isAgentInteractionRequest(request) &&
        (request.state === "pending" || request.state === "answering"),
    )
  ) {
    return false;
  }
  return (
    hasUniqueStrings(value.requests.map((request) => request.id)) && isWithinSerializedLimit(value)
  );
}

function isQuestionAnswer(value: unknown): value is AgentInteractionQuestionAnswer {
  if (!isRecord(value) || !hasOnlyKeys(value, QUESTION_ANSWER_KEYS)) return false;
  return (
    isId(value.questionId) &&
    (value.optionIds === undefined ||
      (Array.isArray(value.optionIds) &&
        value.optionIds.length <= AGENT_INTERACTION_LIMITS.maxOptionsPerQuestion &&
        value.optionIds.every(isId) &&
        hasUniqueStrings(value.optionIds))) &&
    (value.freeText === undefined ||
      (typeof value.freeText === "string" &&
        new TextEncoder().encode(value.freeText).byteLength > 0 &&
        new TextEncoder().encode(value.freeText).byteLength <=
          AGENT_INTERACTION_LIMITS.maxFreeTextBytes)) &&
    ((value.optionIds?.length ?? 0) > 0 || value.freeText !== undefined)
  );
}

/**
 * The answer half of {@link isAgentInteractionAnswer}, for callers that have
 * already validated `request`. Re-validating it would re-walk and re-serialize
 * a payload of up to the full 256 KB budget on every nested guard.
 */
function isAnswerForValidatedRequest(
  value: unknown,
  request: AgentInteractionRequest,
): value is AgentInteractionAnswer {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, ANSWER_KEYS) ||
    value.version !== AGENT_INTERACTION_CONTRACT_VERSION ||
    value.interactionId !== request.id ||
    value.sessionId !== request.sessionId ||
    !Array.isArray(value.answers) ||
    value.answers.length > AGENT_INTERACTION_LIMITS.maxAnswerCount ||
    !value.answers.every(isQuestionAnswer)
  ) {
    return false;
  }

  const answers = value.answers as AgentInteractionQuestionAnswer[];
  if (!hasUniqueStrings(answers.map((answer) => answer.questionId))) return false;
  const answerByQuestion = new Map(answers.map((answer) => [answer.questionId, answer]));
  for (const question of request.presentation.questions) {
    const answer = answerByQuestion.get(question.id);
    if (!answer) {
      if (question.required) return false;
      continue;
    }
    if (!question.allowFreeText && answer.freeText !== undefined) return false;
    if (!question.multiple && (answer.optionIds?.length ?? 0) > 1) return false;
    const optionIds = new Set(question.options.map((option) => option.id));
    if (answer.optionIds?.some((id) => !optionIds.has(id))) return false;
  }
  if (
    answers.some(
      (answer) =>
        !request.presentation.questions.some((question) => question.id === answer.questionId),
    )
  ) {
    return false;
  }
  return isWithinTextLowerBound(answerTextLength(answers)) && isWithinSerializedLimit(value);
}

/** Validates identity, option references, required answers, and all size bounds. */
export function isAgentInteractionAnswer(
  value: unknown,
  request: AgentInteractionRequest,
): value is AgentInteractionAnswer {
  return isAgentInteractionRequest(request) && isAnswerForValidatedRequest(value, request);
}

export function isAgentInteractionResolution(
  value: unknown,
  request: AgentInteractionRequest,
): value is AgentInteractionResolution {
  if (
    !isAgentInteractionRequest(request) ||
    !isRecord(value) ||
    !hasOnlyKeys(value, RESOLUTION_KEYS) ||
    value.version !== AGENT_INTERACTION_CONTRACT_VERSION ||
    value.interactionId !== request.id ||
    value.sessionId !== request.sessionId ||
    typeof value.action !== "string" ||
    !RESOLUTION_ACTIONS.has(value.action) ||
    !isEpochMilliseconds(value.resolvedAt) ||
    value.resolvedAt < request.createdAt
  ) {
    return false;
  }
  if (value.action === "answer") {
    return (
      value.feedback === undefined &&
      isAnswerForValidatedRequest(value.answer, request) &&
      isWithinSerializedLimit(value)
    );
  }
  if (value.feedback !== undefined) {
    if (
      request.kind !== "plan-approval" ||
      (value.action !== "decline" && value.action !== "deny") ||
      !isBoundedString(value.feedback)
    )
      return false;
  }
  return value.answer === undefined && isWithinSerializedLimit(value);
}

export function isAgentInteractionApplyOutcome(
  value: unknown,
): value is AgentInteractionApplyOutcome {
  return (
    isRecord(value) &&
    hasOnlyKeys(value, new Set(["result", "interactionId", "sessionId", "revision"])) &&
    typeof value.result === "string" &&
    APPLY_RESULTS.has(value.result) &&
    isId(value.interactionId) &&
    isId(value.sessionId) &&
    isNonNegativeInteger(value.revision)
  );
}

export function isAgentInteractionPolicy(value: unknown): value is AgentInteractionPolicy {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(
      value,
      new Set(["version", "mode", "input", "authorization", "unknown", "kinds"]),
    ) ||
    value.version !== AGENT_INTERACTION_POLICY_VERSION ||
    (value.mode !== "interactive" && value.mode !== "unattended") ||
    typeof value.input !== "string" ||
    !POLICY_ACTIONS.has(value.input) ||
    typeof value.authorization !== "string" ||
    !POLICY_ACTIONS.has(value.authorization) ||
    value.unknown !== "deny-and-fail" ||
    !isInteractionPolicyKindMap(value.kinds)
  ) {
    return false;
  }
  return value.mode === "interactive"
    ? value.input === "await-user" && value.authorization === "await-user"
    : value.input === "decline-and-continue" && value.authorization === "deny-and-fail";
}

/**
 * The optional per-kind override map.
 *
 * Absent is valid — that is every policy predating the field. Present but
 * naming an unknown kind or an unknown action is not: a policy is a
 * fail-closed authority, so an override it cannot interpret must invalidate
 * the whole policy rather than be quietly ignored.
 */
function isInteractionPolicyKindMap(value: unknown): boolean {
  if (value === undefined) return true;
  if (!isRecord(value)) return false;
  return Object.entries(value).every(
    ([kind, action]) => KINDS.has(kind) && typeof action === "string" && POLICY_ACTIONS.has(action),
  );
}

export function agentInteractionPolicyAction(
  policy: AgentInteractionPolicy,
  kind: unknown,
): AgentInteractionPolicyAction {
  if (!isAgentInteractionPolicy(policy) || typeof kind !== "string" || !KINDS.has(kind)) {
    return "deny-and-fail";
  }
  // A per-kind override wins over the coarse bucket. The two buckets answer
  // most kinds correctly, but not all: an MCP elicitation is a *server* asking
  // for input rather than the agent asking the user, and declining one lets
  // the turn continue while denying a command approval must fail it.
  const override = policy.kinds?.[kind as AgentInteractionKind];
  if (override && POLICY_ACTIONS.has(override)) return override;
  if (INPUT_KINDS.has(kind as AgentInteractionKind)) return policy.input;
  if (AUTHORIZATION_KINDS.has(kind as AgentInteractionKind)) {
    return policy.authorization;
  }
  return policy.unknown;
}

function isResolutionClaim(value: unknown): value is AgentInteractionResolutionClaim {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, new Set(["workflowType", "workflowId", "phase", "fence", "claimedAt"]))
  )
    return false;
  return (
    value.workflowType === "build-pipeline" &&
    isId(value.workflowId) &&
    isBoundedString(value.phase, 256) &&
    ((typeof value.fence === "string" && isId(value.fence)) || isNonNegativeInteger(value.fence)) &&
    isEpochMilliseconds(value.claimedAt)
  );
}

function isResolutionProcessingLease(
  value: unknown,
  claim: AgentInteractionResolutionClaim,
): value is AgentInteractionResolutionProcessingLease {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, new Set(["ownerId", "token", "acquiredAt", "expiresAt"]))
  )
    return false;
  return (
    isId(value.ownerId) &&
    isId(value.token) &&
    isEpochMilliseconds(value.acquiredAt) &&
    isEpochMilliseconds(value.expiresAt) &&
    value.acquiredAt >= claim.claimedAt &&
    value.expiresAt > value.acquiredAt &&
    value.expiresAt >= claim.claimedAt &&
    // Without a ceiling, one far-future deadline pins this entry past claim
    // retention permanently. See AGENT_INTERACTION_MAX_PROCESSING_LEASE_MS.
    value.expiresAt - value.acquiredAt <= AGENT_INTERACTION_MAX_PROCESSING_LEASE_MS
  );
}

function isJournalEntry(value: unknown): value is AgentInteractionResolutionJournalEntry {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(
      value,
      new Set([
        "id",
        "interactionId",
        "provider",
        "kind",
        "sessionId",
        "state",
        "claim",
        "processing",
        "outcome",
        "providerResolvedAt",
        "workflowRecordedAt",
      ]),
    )
  )
    return false;
  if (
    !isId(value.id) ||
    !isId(value.interactionId) ||
    typeof value.provider !== "string" ||
    !PROVIDERS.has(value.provider) ||
    typeof value.kind !== "string" ||
    !KINDS.has(value.kind) ||
    !isId(value.sessionId) ||
    typeof value.state !== "string" ||
    !JOURNAL_STATES.has(value.state) ||
    !isResolutionClaim(value.claim) ||
    (value.outcome !== undefined &&
      (typeof value.outcome !== "string" || !OUTCOMES.has(value.outcome))) ||
    (value.providerResolvedAt !== undefined && !isEpochMilliseconds(value.providerResolvedAt)) ||
    (value.workflowRecordedAt !== undefined && !isEpochMilliseconds(value.workflowRecordedAt))
  )
    return false;

  if (value.state === "claimed") {
    return (
      value.outcome === undefined &&
      value.providerResolvedAt === undefined &&
      value.workflowRecordedAt === undefined &&
      (value.processing === undefined || isResolutionProcessingLease(value.processing, value.claim))
    );
  }
  if (value.processing !== undefined) return false;
  if (value.outcome === undefined || value.providerResolvedAt === undefined) return false;
  if (value.providerResolvedAt < value.claim.claimedAt) return false;
  if (value.state === "provider-resolved") return value.workflowRecordedAt === undefined;
  return (
    value.workflowRecordedAt !== undefined && value.workflowRecordedAt >= value.providerResolvedAt
  );
}

export function isAgentInteractionResolutionJournal(
  value: unknown,
): value is AgentInteractionResolutionJournal {
  return (
    isAgentInteractionResolutionJournalStructure(value) &&
    value.entries.length <= AGENT_INTERACTION_LIMITS.maxJournalEntries &&
    isWithinSerializedLimit(value)
  );
}

function hasUniqueInteractionPairs(
  entries: readonly AgentInteractionResolutionJournalEntry[],
): boolean {
  const bySession = new Map<string, Set<string>>();
  for (const entry of entries) {
    const interactionIds = bySession.get(entry.sessionId) ?? new Set<string>();
    if (interactionIds.has(entry.interactionId)) return false;
    interactionIds.add(entry.interactionId);
    bySession.set(entry.sessionId, interactionIds);
  }
  return true;
}

function isAgentInteractionResolutionJournalStructure(
  value: unknown,
): value is AgentInteractionResolutionJournal {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, new Set(["version", "entries"])) ||
    value.version !== AGENT_INTERACTION_JOURNAL_VERSION ||
    !Array.isArray(value.entries) ||
    value.entries.length > AGENT_INTERACTION_LIMITS.maxJournalEntries + 1 ||
    !value.entries.every(isJournalEntry)
  )
    return false;
  const entries = value.entries as AgentInteractionResolutionJournalEntry[];
  return hasUniqueStrings(entries.map((entry) => entry.id)) && hasUniqueInteractionPairs(entries);
}

function isWorkflowSummaryEntry(value: unknown): value is AgentInteractionWorkflowSummaryEntry {
  return (
    isRecord(value) &&
    hasOnlyKeys(
      value,
      new Set([
        "provider",
        "kind",
        "phase",
        "sessionId",
        "firstSeenAt",
        "lastResolvedAt",
        "outcome",
        "count",
      ]),
    ) &&
    typeof value.provider === "string" &&
    PROVIDERS.has(value.provider) &&
    typeof value.kind === "string" &&
    KINDS.has(value.kind) &&
    isBoundedString(value.phase, 256) &&
    isId(value.sessionId) &&
    isEpochMilliseconds(value.firstSeenAt) &&
    (value.lastResolvedAt === undefined ||
      (isEpochMilliseconds(value.lastResolvedAt) && value.lastResolvedAt >= value.firstSeenAt)) &&
    typeof value.outcome === "string" &&
    OUTCOMES.has(value.outcome) &&
    Number.isSafeInteger(value.count) &&
    (value.count as number) > 0
  );
}

export function isAgentInteractionWorkflowSummary(
  value: unknown,
): value is AgentInteractionWorkflowSummary {
  return (
    isRecord(value) &&
    hasOnlyKeys(value, new Set(["version", "entries"])) &&
    value.version === AGENT_INTERACTION_SUMMARY_VERSION &&
    Array.isArray(value.entries) &&
    value.entries.length <= AGENT_INTERACTION_LIMITS.maxWorkflowSummaries &&
    value.entries.every(isWorkflowSummaryEntry) &&
    isWithinSerializedLimit(value)
  );
}

/** The moment an unfinished entry last made progress. */
function unfinishedProgressAt(entry: AgentInteractionResolutionJournalEntry): number {
  return Math.max(
    entry.providerResolvedAt ?? entry.claim.claimedAt,
    // An unexpired processing lease is active work even when the original
    // claim is old. Counting the lease deadline keeps cleanup from destroying
    // the token fence while a bounded provider response is still in flight.
    //
    // Clamped to one lease window past the claim so that a lease acquired with
    // a skewed clock can only ever delay reclamation by that bounded window,
    // never defeat AGENT_INTERACTION_CLAIM_RETENTION_MS outright.
    entry.processing
      ? Math.min(
          entry.processing.expiresAt,
          entry.claim.claimedAt + AGENT_INTERACTION_MAX_PROCESSING_LEASE_MS,
        )
      : 0,
  );
}

/**
 * Turns an unfinished claim into a terminal record instead of dropping it.
 *
 * Whenever there is room, the `(sessionId, interactionId)` pair stays in the
 * journal, so the exact-once uniqueness check still rejects a second claim on
 * the same interaction — which dropping the entry outright would silently
 * allow. Only a journal already saturated with live claims evicts the record
 * as well, and at that point every bound is being enforced at once.
 */
function abandonUnfinishedEntry(
  entry: AgentInteractionResolutionJournalEntry,
  now: number,
): AgentInteractionResolutionJournalEntry {
  const providerResolvedAt = entry.providerResolvedAt ?? entry.claim.claimedAt;
  return {
    ...entry,
    processing: undefined,
    state: TERMINAL_JOURNAL_STATE,
    outcome: entry.outcome ?? "stale",
    providerResolvedAt,
    // Clock skew can leave a claim stamped ahead of `now`; the guard requires a
    // non-decreasing sequence, so never record before the resolve it follows.
    workflowRecordedAt: Math.max(now, providerResolvedAt),
  };
}

const JOURNAL_ENVELOPE_BYTES = serializedBytes({
  version: AGENT_INTERACTION_JOURNAL_VERSION,
  entries: [],
});

/**
 * Bounds the journal without ever refusing to produce one.
 *
 * Unfinished claims are the exact-once fences, so recent ones are kept ahead of
 * terminal history. The ones that age out — and, in the pathological case where
 * recent claims alone would overflow the bound, the oldest of those — are
 * reclaimed as terminal `stale` records rather than retained forever or
 * dropped. Throwing here instead would turn a leaked claim into a permanent
 * read outage for the whole journal, which is strictly worse than recording
 * that a long-dead claim was abandoned.
 */
export function pruneAgentInteractionResolutionJournal(
  journal: AgentInteractionResolutionJournal,
  now = Date.now(),
): AgentInteractionResolutionJournal {
  if (!isAgentInteractionResolutionJournalStructure(journal) || !isEpochMilliseconds(now)) {
    throw new Error("Invalid interaction resolution journal cleanup input");
  }
  const terminalCutoff = now - AGENT_INTERACTION_JOURNAL_RETENTION_MS;
  const claimCutoff = now - AGENT_INTERACTION_CLAIM_RETENTION_MS;
  const normalizedEntries = journal.entries.map((entry) =>
    entry.state === "claimed" && entry.processing !== undefined && entry.processing.expiresAt <= now
      ? { ...entry, processing: undefined }
      : entry,
  );
  const unfinished = normalizedEntries
    .filter((entry) => entry.state !== TERMINAL_JOURNAL_STATE)
    .sort((a, b) => unfinishedProgressAt(b) - unfinishedProgressAt(a));

  const kept: AgentInteractionResolutionJournalEntry[] = [];
  const reclaimed: AgentInteractionResolutionJournalEntry[] = [];
  let usedBytes = JOURNAL_ENVELOPE_BYTES;
  for (const entry of unfinished) {
    // `+ 1` covers the separator this entry adds, keeping the running total at
    // or above what the finished array actually serializes to.
    const entryBytes = serializedBytes(entry) + 1;
    if (
      unfinishedProgressAt(entry) >= claimCutoff &&
      kept.length < AGENT_INTERACTION_LIMITS.maxJournalEntries &&
      usedBytes + entryBytes <= AGENT_INTERACTION_LIMITS.maxSerializedPayloadBytes
    ) {
      kept.push(entry);
      usedBytes += entryBytes;
      continue;
    }
    reclaimed.push(abandonUnfinishedEntry(entry, now));
  }

  const terminal = [
    ...normalizedEntries.filter((entry) => entry.state === TERMINAL_JOURNAL_STATE),
    ...reclaimed,
  ]
    .filter((entry) => (entry.workflowRecordedAt ?? 0) >= terminalCutoff)
    .sort((a, b) => (b.workflowRecordedAt ?? 0) - (a.workflowRecordedAt ?? 0));

  const entries = [...kept];
  for (const entry of terminal) {
    if (entries.length >= AGENT_INTERACTION_LIMITS.maxJournalEntries) break;
    const entryBytes = serializedBytes(entry) + 1;
    if (usedBytes + entryBytes > AGENT_INTERACTION_LIMITS.maxSerializedPayloadBytes) {
      break;
    }
    entries.push(entry);
    usedBytes += entryBytes;
  }

  const pruned: AgentInteractionResolutionJournal = {
    version: AGENT_INTERACTION_JOURNAL_VERSION,
    entries,
  };
  if (!isAgentInteractionResolutionJournal(pruned)) {
    throw new Error("Interaction resolution journal cleanup produced an invalid journal");
  }
  return pruned;
}

function assertSerializable(value: unknown, label: string): string {
  const bytes = serializedBytes(value);
  if (bytes > AGENT_INTERACTION_LIMITS.maxSerializedPayloadBytes) {
    throw new Error(`${label} exceeds the serialized interaction payload limit`);
  }
  return JSON.stringify(value);
}

/**
 * The only app-owned answer persistence format. Secret-bearing answers are
 * categorically rejected rather than relying on callers to remember to redact.
 */
export function serializeAgentInteractionDraft(
  request: AgentInteractionRequest,
  answer: AgentInteractionAnswer,
): string {
  if (!isAgentInteractionAnswer(answer, request)) {
    throw new Error("Invalid interaction draft answer");
  }
  const secretQuestionIds = new Set(
    request.presentation.questions
      .filter((question) => question.secret)
      .map((question) => question.id),
  );
  if (answer.answers.some((item) => secretQuestionIds.has(item.questionId))) {
    throw new Error("Secret interaction answers cannot be persisted as drafts");
  }
  return assertSerializable(answer, "Interaction draft");
}

/** Content-free transcript marker; exact answer content remains provider-owned. */
export function serializeAgentInteractionTranscriptEvent(
  request: AgentInteractionRequest,
  resolution: AgentInteractionResolution,
): string {
  if (!isAgentInteractionResolution(resolution, request)) {
    throw new Error("Invalid interaction transcript resolution");
  }
  return assertSerializable(
    {
      version: AGENT_INTERACTION_CONTRACT_VERSION,
      interactionId: request.id,
      provider: request.provider,
      kind: request.kind,
      origin: request.origin,
      sessionId: request.sessionId,
      action: resolution.action,
      resolvedAt: resolution.resolvedAt,
    },
    "Interaction transcript event",
  );
}

/** Content-free workflow/failure serializer. */
export function serializeAgentInteractionWorkflowSummary(
  summary: AgentInteractionWorkflowSummary,
): string {
  if (!isAgentInteractionWorkflowSummary(summary)) {
    throw new Error("Invalid interaction workflow summary");
  }
  return assertSerializable(summary, "Interaction workflow summary");
}

/** Content-free telemetry record: never add presentation, URL, or answer fields. */
export function serializeAgentInteractionTelemetry(
  request: AgentInteractionRequest,
  outcome: AgentInteractionOutcome,
): string {
  if (!isAgentInteractionRequest(request) || !OUTCOMES.has(outcome)) {
    throw new Error("Invalid interaction telemetry input");
  }
  return assertSerializable(
    {
      version: AGENT_INTERACTION_CONTRACT_VERSION,
      provider: request.provider,
      kind: request.kind,
      origin: request.origin,
      state: request.state,
      outcome,
    },
    "Interaction telemetry",
  );
}
