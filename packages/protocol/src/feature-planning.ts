/**
 * Feature-planning workflow contract.
 *
 * The planning conversation — refresh the checkout, start a read-only bridge,
 * create a session, dispatch the prompt, wait for the reply, parse it, apply it
 * to the plan — is owned by the backend. This module holds the durable record
 * it advances plus the pure prompt/parse helpers both sides need, so the guard
 * the renderer projects through cannot drift from the one the backend writes.
 *
 * Everything here is pure. No I/O, no clocks, no randomness: the backend stamps
 * timestamps and ids, and the renderer only reads.
 */

import { isAgentPlatform, type AgentPlatform } from "./agent-platforms.js";
import { isWorkflowResultSubmissionState } from "./workflow-results.js";
import { ACCEPTANCE_CRITERIA_RULE } from "./ticket-sections.js";

/* ------------------------------------------------------------------ *
 * Structural plan shapes
 *
 * Declared here rather than imported so the prompt builders can be shared by
 * the renderer's `FeaturePlan` and the backend's, which are separate
 * declarations of the same persisted record.
 * ------------------------------------------------------------------ */

export interface FeaturePlannerMessage {
  id: string;
  role: "user" | "assistant" | "system";
  content: string;
  createdAt: string;
  modelId?: string;
  stateApplication?: "pending" | "applied" | "superseded";
}

export interface FeaturePlannerStory {
  ticketId?: string;
  id: string;
  title: string;
  description: string;
  acceptanceCriteria: string[];
  messages: FeaturePlannerMessage[];
  createdAt: string;
  updatedAt: string;
}

export interface FeaturePlannerFeature {
  id: string;
  title: string;
  summary: string;
  messages: FeaturePlannerMessage[];
  stories: FeaturePlannerStory[];
}

/* ------------------------------------------------------------------ *
 * Prompt construction and state-block parsing
 * ------------------------------------------------------------------ */

const FEATURE_STATE_BLOCK_RE = /<feature_planner_state>\s*([\s\S]*?)\s*<\/feature_planner_state>/i;
const STORY_STATE_BLOCK_RE = /<story_refinement>\s*([\s\S]*?)\s*<\/story_refinement>/i;

function singleTerminalStatePayload(content: string, pattern: RegExp): string | null {
  const match = content.match(pattern);
  if (!match?.[1] || match.index === undefined) return null;
  // The model contract requires exactly one state block at the end. Applying
  // the first of several blocks, or a block followed by more prose, would make
  // an ambiguous provider response mutate durable planning state.
  if (content.slice(match.index + match[0].length).trim().length > 0) return null;
  if (content.slice(0, match.index).match(pattern)) return null;
  return match[1];
}

export interface ParsedFeaturePlannerState {
  phase?: "collecting" | "confirming" | "stories";
  title?: string;
  summary?: string;
  stories?: Array<{
    id?: string;
    title: string;
    description: string;
    acceptanceCriteria: string[];
  }>;
}

export interface ParsedStoryRefinement {
  storyId?: string;
  title?: string;
  description?: string;
  acceptanceCriteria?: string[];
}

/**
 * A story with a Kanban ticket is edited through that ticket (story
 * refinement or the board). The feature chat may add and remove stories, but
 * the backend keeps a linked story's text as it is and tells the user so.
 */
const LINKED_STORY_RULE =
  "A story that already has a Kanban ticket cannot be edited in this chat. Keep its id, title, description and acceptance criteria exactly as they are when you include it, and tell the user to refine it from the story's own tab instead.";

export const FEATURE_PLANNER_SYSTEM_PROMPT = `You are the Orkestrator feature discovery agent.

Your job is to collect enough information to create implementable user stories.

Rules:
- Start from the user's feature description and ask concise follow-up questions until the feature is clear enough to split into user stories.
- Ask no more than 3 questions in one response.
- Use read-only codebase inspection tools when existing implementation details would clarify the feature, such as searching or reading files.
- When you have enough information, describe the feature exactly as the user has described it and ask for confirmation before generating user stories.
- When the user confirms, generate user story cards with a title, one-paragraph description, and acceptance criteria.
- Acceptance criteria: ${ACCEPTANCE_CRITERIA_RULE}
- Do not write code, edit files, or run mutating commands in this planning chat.
- When you regenerate or revise stories that already appeared in an earlier state block, reuse that story's exact "id" value. Only omit "id" for brand-new stories you are introducing for the first time.
- ${LINKED_STORY_RULE}
- Every assistant response must end with exactly one machine-readable state block.

State block format:
<feature_planner_state>
{"phase":"collecting","title":"short feature name","summary":""}
</feature_planner_state>

When asking for confirmation, use:
<feature_planner_state>
{"phase":"confirming","title":"short feature name","summary":"confirmed feature summary"}
</feature_planner_state>

When generating cards, use (include "id" only when reusing a story from a previous state block):
<feature_planner_state>
{"phase":"stories","title":"short feature name","summary":"confirmed feature summary","stories":[{"id":"existing-story-id-if-any","title":"story title","description":"one paragraph","acceptanceCriteria":["criterion"]}]}
</feature_planner_state>`;

export const FEATURE_PLANNER_TOOL_SYSTEM_PROMPT = `You are the Orkestrator feature discovery agent.

Your job is to collect enough information to create implementable user stories.

Rules:
- Start from the user's feature description and ask concise follow-up questions until the feature is clear enough to split into user stories.
- Ask no more than 3 questions in one response.
- Use read-only codebase inspection tools when existing implementation details would clarify the feature, such as searching or reading files.
- When you have enough information, describe the feature exactly as the user has described it and ask for confirmation before generating user stories.
- When the user confirms, generate user story cards with a title, one-paragraph description, and acceptance criteria.
- Acceptance criteria: ${ACCEPTANCE_CRITERIA_RULE}
- Do not write code, edit files, or run mutating commands in this planning chat.
- When you regenerate or revise stories from an earlier accepted state, reuse each story's exact "id" value. Only omit "id" for brand-new stories.
- ${LINKED_STORY_RULE}
- Submit the complete current planning state through the assigned workflow result tool, then respond conversationally without a state block.`;

export function createFeaturePlannerInitialPrompt(
  userMessage: string,
  options: { toolMode?: boolean } = {},
): string {
  return `${options.toolMode ? FEATURE_PLANNER_TOOL_SYSTEM_PROMPT : FEATURE_PLANNER_SYSTEM_PROMPT}

The user has started describing a new feature. Continue the discovery conversation.

User message:
${userMessage}`;
}

export function createFeaturePlannerResumePrompt(
  feature: FeaturePlannerFeature,
  userMessage: string,
  options: { toolMode?: boolean } = {},
): string {
  const transcript = feature.messages
    .map(
      (message) =>
        `${message.role.toUpperCase()}: ${stripFeaturePlannerStateBlocks(message.content)}`,
    )
    .join("\n\n");

  const existingStories = feature.stories.length
    ? `\n\nExisting stories (reuse the exact id when you regenerate or revise any of these):\n${feature.stories
        .map((story) =>
          story.ticketId
            ? `- id: ${story.id} | title: ${story.title} | has a Kanban ticket, keep exactly:\n  description: ${story.description}\n  acceptance criteria: ${JSON.stringify(story.acceptanceCriteria)}`
            : `- id: ${story.id} | title: ${story.title}`,
        )
        .join("\n")}`
    : "";

  return `${options.toolMode ? FEATURE_PLANNER_TOOL_SYSTEM_PROMPT : FEATURE_PLANNER_SYSTEM_PROMPT}

This is a resumed planning session. Use the persisted transcript below as the full source of conversation history, then respond to the latest user message.${existingStories}

Persisted transcript:
${transcript}

Latest user message:
${userMessage}`;
}

/**
 * Decides which planner prompt to send. When the agent session is the same one
 * already in use we rely on its retained context and send only the raw message.
 * Otherwise we either bootstrap (first user message) or rebuild the
 * conversation from the persisted transcript (resumed/recreated session).
 */
export function selectFeaturePlannerPrompt(params: {
  feature: FeaturePlannerFeature;
  userMessage: string;
  previousSessionId: string | null | undefined;
  sessionId: string;
  toolMode?: boolean;
}): string {
  const { feature, userMessage, previousSessionId, sessionId } = params;
  const isContinuingSameSession = !!previousSessionId && previousSessionId === sessionId;
  if (isContinuingSameSession) return userMessage;

  const userMessageCount = feature.messages.filter((message) => message.role === "user").length;
  return userMessageCount <= 1
    ? createFeaturePlannerInitialPrompt(userMessage, { toolMode: params.toolMode })
    : createFeaturePlannerResumePrompt(feature, userMessage, { toolMode: params.toolMode });
}

export function createStoryRefinementPrompt(
  story: FeaturePlannerStory,
  userMessage: string,
  options: { toolMode?: boolean } = {},
): string {
  const transcript = story.messages
    .map(
      (message) =>
        `${message.role.toUpperCase()}: ${stripStoryRefinementStateBlocks(message.content)}`,
    )
    .join("\n\n");

  return `You are refining one user story for an Orkestrator feature plan.

Acceptance criteria: ${ACCEPTANCE_CRITERIA_RULE}

Current story:
Title: ${story.title}
Description: ${story.description}
Acceptance criteria:
${story.acceptanceCriteria.map((criterion) => `- ${criterion}`).join("\n") || "- None yet"}

Refinement chat so far:
${transcript || "No refinement messages yet."}

${
  options.toolMode
    ? "Apply the user's requested refinement. Submit the complete updated story through the assigned workflow result tool, then respond conversationally without a state block."
    : `Apply the user's requested refinement. Respond conversationally, then end with exactly one updated story block:

<story_refinement>
{"storyId":"${story.id}","title":"updated title","description":"updated one paragraph description","acceptanceCriteria":["updated criterion"]}
</story_refinement>`
}

User message:
${userMessage}`;
}

export function parseFeaturePlannerStateValue(value: unknown): ParsedFeaturePlannerState | null {
  try {
    const parsed = value as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    if (
      parsed.phase !== undefined &&
      parsed.phase !== "collecting" &&
      parsed.phase !== "confirming" &&
      parsed.phase !== "stories"
    ) {
      return null;
    }
    if (parsed.title !== undefined && typeof parsed.title !== "string") {
      return null;
    }
    if (parsed.summary !== undefined && typeof parsed.summary !== "string") {
      return null;
    }
    if (parsed.phase === "stories" && !Array.isArray(parsed.stories)) {
      return null;
    }
    if (parsed.stories !== undefined) {
      if (!Array.isArray(parsed.stories)) return null;
      for (const story of parsed.stories) {
        if (!story || typeof story !== "object" || Array.isArray(story)) {
          return null;
        }
        const candidate = story as Record<string, unknown>;
        if (candidate.id !== undefined && typeof candidate.id !== "string") {
          return null;
        }
        if (typeof candidate.title !== "string" || typeof candidate.description !== "string") {
          return null;
        }
        if (
          !Array.isArray(candidate.acceptanceCriteria) ||
          !candidate.acceptanceCriteria.every((criterion) => typeof criterion === "string")
        ) {
          return null;
        }
      }
    }
    return parsed as ParsedFeaturePlannerState;
  } catch {
    return null;
  }
}

export function parseStoryRefinement(content: string): ParsedStoryRefinement | null {
  const payload = singleTerminalStatePayload(content, STORY_STATE_BLOCK_RE);
  if (payload === null) return null;
  try {
    return parseStoryRefinementValue(JSON.parse(payload));
  } catch {
    return null;
  }
}

export function parseFeaturePlannerState(content: string): ParsedFeaturePlannerState | null {
  const payload = singleTerminalStatePayload(content, FEATURE_STATE_BLOCK_RE);
  if (payload === null) return null;
  try {
    return parseFeaturePlannerStateValue(JSON.parse(payload));
  } catch {
    return null;
  }
}

export function parseStoryRefinementValue(value: unknown): ParsedStoryRefinement | null {
  try {
    const parsed = value as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    if (parsed.storyId !== undefined && typeof parsed.storyId !== "string") {
      return null;
    }
    if (parsed.title !== undefined && typeof parsed.title !== "string") {
      return null;
    }
    if (parsed.description !== undefined && typeof parsed.description !== "string") {
      return null;
    }
    if (
      parsed.acceptanceCriteria !== undefined &&
      (!Array.isArray(parsed.acceptanceCriteria) ||
        !parsed.acceptanceCriteria.every((criterion) => typeof criterion === "string"))
    ) {
      return null;
    }
    return parsed as ParsedStoryRefinement;
  } catch {
    return null;
  }
}

export function stripFeaturePlannerStateBlocks(content: string): string {
  return content.replace(new RegExp(FEATURE_STATE_BLOCK_RE.source, "gi"), "").trim();
}

export function stripStoryRefinementStateBlocks(content: string): string {
  return content.replace(new RegExp(STORY_STATE_BLOCK_RE.source, "gi"), "").trim();
}

/**
 * Reconciles a parsed state block against the stories already on the plan.
 *
 * `newStoryId` supplies ids for brand-new cards. The backend passes a UUID
 * factory; keeping it a parameter is what lets this stay pure and therefore
 * shared.
 */
export function createStoryCardsFromParsedState(
  parsed: ParsedFeaturePlannerState,
  existingStories: FeaturePlannerStory[],
  options: { now: string; newStoryId: () => string },
): FeaturePlannerStory[] {
  const { now, newStoryId } = options;
  const existingById = new Map(existingStories.map((story) => [story.id, story]));
  const existingByTitle = new Map(
    existingStories.map((story) => [story.title.toLowerCase(), story]),
  );

  return (parsed.stories ?? []).map((story) => {
    // Prefer matching by the round-tripped id so a renamed story keeps its
    // refinement history; fall back to title for stories the model emits
    // without an id (e.g. brand-new cards or models that drop the id).
    const existing =
      (story.id ? existingById.get(story.id) : undefined) ??
      existingByTitle.get(story.title.toLowerCase());
    return {
      id: existing?.id ?? story.id ?? newStoryId(),
      ...(existing?.ticketId ? { ticketId: existing.ticketId } : {}),
      title: story.title,
      description: story.description,
      acceptanceCriteria: Array.isArray(story.acceptanceCriteria) ? story.acceptanceCriteria : [],
      messages: existing?.messages ?? [
        {
          id: newStoryId(),
          role: "assistant" as const,
          content: "What would you like to refine on this user story?",
          createdAt: now,
        },
      ],
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
  });
}

export function formatFeatureStoriesForBuild(feature: FeaturePlannerFeature): {
  title: string;
  description: string;
} {
  const title = feature.title.trim() || "Feature plan";
  const storySections = feature.stories.map((story, index) =>
    [
      `### ${index + 1}. ${story.title}`,
      story.description,
      "Acceptance criteria:",
      ...story.acceptanceCriteria.map((criterion) => `- ${criterion}`),
    ]
      .filter(Boolean)
      .join("\n"),
  );

  return {
    title,
    description: [
      feature.summary ? `Feature summary:\n${feature.summary}` : "",
      "Implementation instruction: Build all user stories below. Use parallel threads or sub-agents when available for independent stories, then integrate the work and validate the complete result.",
      "User stories:",
      storySections.join("\n\n"),
    ]
      .filter(Boolean)
      .join("\n\n"),
  };
}

/* ------------------------------------------------------------------ *
 * Durable planning record
 * ------------------------------------------------------------------ */

/**
 * The transcript-artifact conversation a planning exchange's publications
 * belong to: the feature's planning chat, or one story's refinement chat.
 * Both run in the feature's one agent session, but each chat is its own
 * transcript, so each owns its own artifacts. Chosen by the backend from the
 * planning record, never by the model.
 */
export function featurePlanningConversationKey(featureId: string, storyId?: string): string {
  return storyId
    ? `feature-planning:${featureId}:story:${storyId}`
    : `feature-planning:${featureId}`;
}

/**
 * Version 1 is the first backend-owned planning record. Conversations driven by
 * the previous React controller carried no record at all; they are adopted from
 * their unanswered persisted message on startup (see the backend service).
 */
export const FEATURE_PLANNING_RECORD_VERSION = 1 as const;

/**
 * Explicit bounds for every field a provider or a user can grow (invariant 11).
 * The record is stored inline on the plan, which storage rejects above 32 MB —
 * so an unbounded raw reply would make the plan unwritable rather than trimmed.
 */
export const FEATURE_PLANNING_LIMITS = {
  maxIdLength: 512,
  maxTimestampLength: 64,
  maxUserMessageLength: 100_000,
  maxRawResponseLength: 512 * 1024,
  maxBaselineAssistantIds: 512,
  maxFailureMessageLength: 2_048,
} as const;

export const FEATURE_PLANNING_PHASES = [
  "dispatching",
  "running",
  "persisting",
  "cancelling",
  "complete",
  "failed",
] as const;
export type FeaturePlanningPhase = (typeof FEATURE_PLANNING_PHASES)[number];

/** Phases the backend advances on its own. */
export const FEATURE_PLANNING_ACTIVE_PHASES = [
  "dispatching",
  "running",
  "persisting",
  "cancelling",
] as const;
export type ActiveFeaturePlanningPhase = (typeof FEATURE_PLANNING_ACTIVE_PHASES)[number];

export const FEATURE_PLANNING_FAILURE_CODES = [
  "environment",
  "bridge",
  "dispatch",
  "provider",
  "parse",
  "persistence",
] as const;
export type FeaturePlanningFailureCode = (typeof FEATURE_PLANNING_FAILURE_CODES)[number];

export interface FeaturePlanningFailure {
  code: FeaturePlanningFailureCode;
  message: string;
  occurredAt: string;
  /** Phase a retry re-enters. */
  retryPhase: ActiveFeaturePlanningPhase;
}

export type FeaturePlanningKind = "feature" | "story";

export interface FeaturePlanningRecord {
  /**
   * A story refinement's linked Kanban ticket as dispatch read it, and that
   * ticket's version. Persistence writes back only to this ticket at this
   * version; absent means the story had no ticket when the turn was sent.
   */
  ticketId?: string;
  ticketVersion?: string;
  agent?: AgentPlatform;
  version: typeof FEATURE_PLANNING_RECORD_VERSION;
  /** Identity of this one request/response exchange. */
  operationId: string;
  featureId: string;
  projectId: string;
  kind: FeaturePlanningKind;
  /** Set when `kind` is `story`. */
  storyId?: string;
  /**
   * The user's text, retained verbatim so a retry can re-dispatch without a
   * renderer being present to supply it again.
   */
  userMessage: string;
  /** Persisted user message this exchange answers. */
  userMessageId?: string;
  environmentId?: string;
  providerSessionId?: string;
  /**
   * Stamped before the prompt is handed to the bridge. Its presence means the
   * turn may already be running, so the same exchange must never re-send under
   * a new id — an ambiguous dispatch reconciles by reading the transcript.
   */
  dispatchId?: string;
  requestId?: string;
  /** Result channel selected when this attempt was admitted. */
  resultTransport?: import("./workflow-results.js").WorkflowResultTransport;
  /** Bounded backend-projected delivery state for the tool-mode result slot. */
  resultSubmission?: import("./workflow-results.js").WorkflowResultSubmissionState;
  dispatchState?: "prepared" | "sent";
  /**
   * Assistant message ids present before dispatch. The reply is the newest
   * assistant message not in this set, which is what makes "which message
   * answered me" survive a reload.
   */
  baselineAssistantIds?: string[];
  phase: FeaturePlanningPhase;
  /**
   * The assistant's answer, written to the record before anything is applied to
   * the plan. This is the field that stops a reload or a parse failure from
   * destroying the reply.
   */
  rawResponse?: string;
  responseModelId?: string;
  /** Set once the reply has been appended to the plan, before it is applied. */
  responseMessageId?: string;
  /** Domain state was applied; ticket linking and result consumption may remain. */
  resultAppliedAt?: string;
  failure?: FeaturePlanningFailure;
  /** Start of the current retry attempt; reset whenever a failed exchange retries. */
  attemptStartedAt?: string;
  /** Time the provider accepted this exchange for dispatch. */
  dispatchedAt?: string;
  startedAt: string;
  updatedAt: string;
  /** Monotonic per-record revision; the renderer projection rejects stale writes. */
  backendRevision: number;
}

export interface StartFeaturePlanningInput {
  agent?: AgentPlatform;
  operationId?: string;
  featureId: string;
  kind: FeaturePlanningKind;
  storyId?: string;
  userMessage: string;
}

export function isFeaturePlanningPhase(value: unknown): value is FeaturePlanningPhase {
  return FEATURE_PLANNING_PHASES.includes(value as FeaturePlanningPhase);
}

export function isActiveFeaturePlanningPhase(value: unknown): value is ActiveFeaturePlanningPhase {
  return FEATURE_PLANNING_ACTIVE_PHASES.includes(value as ActiveFeaturePlanningPhase);
}

export function isTerminalFeaturePlanningPhase(phase: FeaturePlanningPhase): boolean {
  return phase === "complete" || phase === "failed";
}

function isBoundedString(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length <= max;
}

function isBoundedId(value: unknown, max: number): value is string {
  return isBoundedString(value, max) && value.length > 0;
}

function isOptionalBoundedString(value: unknown, max: number): boolean {
  return value === undefined || isBoundedString(value, max);
}

function isOptionalBoundedId(value: unknown, max: number): boolean {
  return value === undefined || isBoundedId(value, max);
}

function isIsoTimestamp(value: unknown): value is string {
  if (!isBoundedString(value, FEATURE_PLANNING_LIMITS.maxTimestampLength)) {
    return false;
  }
  // `Date.parse` alone accepts locale-like strings. Require the date-time
  // separator and an explicit UTC/offset suffix so persisted wall-clock values
  // have unambiguous ordering across backend and renderer timezones.
  return (
    /^\d{4}-\d{2}-\d{2}T.+(?:Z|[+-]\d{2}:\d{2})$/i.test(value) && Number.isFinite(Date.parse(value))
  );
}

function isOptionalIsoTimestamp(value: unknown): boolean {
  return value === undefined || isIsoTimestamp(value);
}

function isFeaturePlanningFailure(value: unknown): value is FeaturePlanningFailure {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (
    FEATURE_PLANNING_FAILURE_CODES.includes(candidate.code as FeaturePlanningFailureCode) &&
    isBoundedString(candidate.message, FEATURE_PLANNING_LIMITS.maxFailureMessageLength) &&
    isIsoTimestamp(candidate.occurredAt) &&
    isActiveFeaturePlanningPhase(candidate.retryPhase)
  );
}

/**
 * Validates a record before it is trusted.
 *
 * The renderer drops a record it rejects, so this must accept exactly what the
 * backend writes — that is the whole reason it lives here rather than being
 * restated on each side.
 */
export function isFeaturePlanningRecord(value: unknown): value is FeaturePlanningRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  if (candidate.agent !== undefined && !isAgentPlatform(candidate.agent)) return false;
  const { maxIdLength } = FEATURE_PLANNING_LIMITS;
  if (candidate.version !== FEATURE_PLANNING_RECORD_VERSION) return false;
  if (
    !isBoundedId(candidate.operationId, maxIdLength) ||
    !isBoundedId(candidate.featureId, maxIdLength) ||
    !isBoundedId(candidate.projectId, maxIdLength)
  ) {
    return false;
  }
  if (candidate.kind !== "feature" && candidate.kind !== "story") return false;
  if (candidate.kind === "story" && !isBoundedId(candidate.storyId, maxIdLength)) {
    return false;
  }
  if (candidate.kind === "feature" && candidate.storyId !== undefined) return false;
  if (!isBoundedString(candidate.userMessage, FEATURE_PLANNING_LIMITS.maxUserMessageLength)) {
    return false;
  }
  if (
    !isOptionalBoundedId(candidate.userMessageId, maxIdLength) ||
    !isOptionalBoundedId(candidate.environmentId, maxIdLength) ||
    !isOptionalBoundedId(candidate.providerSessionId, maxIdLength) ||
    !isOptionalBoundedId(candidate.dispatchId, maxIdLength) ||
    !isOptionalBoundedId(candidate.requestId, maxIdLength) ||
    !isOptionalBoundedId(candidate.responseMessageId, maxIdLength) ||
    !isOptionalBoundedId(candidate.responseModelId, maxIdLength) ||
    !isOptionalBoundedId(candidate.ticketId, maxIdLength) ||
    !isOptionalBoundedId(candidate.ticketVersion, maxIdLength)
  ) {
    return false;
  }
  if (
    candidate.resultTransport !== undefined &&
    candidate.resultTransport !== "tool-v1" &&
    candidate.resultTransport !== "structured-output-v1" &&
    candidate.resultTransport !== "planner-block-v1"
  ) {
    return false;
  }
  if (
    candidate.resultSubmission !== undefined &&
    !isWorkflowResultSubmissionState(candidate.resultSubmission)
  ) {
    return false;
  }
  if (
    candidate.dispatchState !== undefined &&
    candidate.dispatchState !== "prepared" &&
    candidate.dispatchState !== "sent"
  ) {
    return false;
  }
  if (candidate.baselineAssistantIds !== undefined) {
    const ids = candidate.baselineAssistantIds;
    if (
      !Array.isArray(ids) ||
      ids.length > FEATURE_PLANNING_LIMITS.maxBaselineAssistantIds ||
      !ids.every((id) => isBoundedId(id, maxIdLength))
    ) {
      return false;
    }
  }
  if (!isFeaturePlanningPhase(candidate.phase)) return false;
  if (
    !isOptionalBoundedString(candidate.rawResponse, FEATURE_PLANNING_LIMITS.maxRawResponseLength)
  ) {
    return false;
  }
  if (candidate.failure !== undefined && !isFeaturePlanningFailure(candidate.failure)) {
    return false;
  }
  return (
    isOptionalIsoTimestamp(candidate.attemptStartedAt) &&
    isOptionalIsoTimestamp(candidate.dispatchedAt) &&
    isOptionalIsoTimestamp(candidate.resultAppliedAt) &&
    isIsoTimestamp(candidate.startedAt) &&
    isIsoTimestamp(candidate.updatedAt) &&
    typeof candidate.backendRevision === "number" &&
    Number.isSafeInteger(candidate.backendRevision) &&
    candidate.backendRevision >= 0
  );
}

export function isStartFeaturePlanningInput(value: unknown): value is StartFeaturePlanningInput {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  if (candidate.agent !== undefined && !isAgentPlatform(candidate.agent)) return false;
  const { maxIdLength, maxUserMessageLength } = FEATURE_PLANNING_LIMITS;
  if (!isBoundedId(candidate.featureId, maxIdLength)) return false;
  if (!isOptionalBoundedId(candidate.operationId, maxIdLength)) return false;
  if (candidate.kind !== "feature" && candidate.kind !== "story") return false;
  if (candidate.kind === "story" && !isBoundedId(candidate.storyId, maxIdLength)) {
    return false;
  }
  if (candidate.kind === "feature" && candidate.storyId !== undefined) return false;
  return (
    isBoundedString(candidate.userMessage, maxUserMessageLength) &&
    candidate.userMessage.trim().length > 0
  );
}

/**
 * Truncates a provider-supplied reply to the persisted bound.
 *
 * Truncation is preferable to rejection: a reply too large to store is still
 * the user's answer, and dropping it entirely is the failure mode this whole
 * workstream exists to remove.
 */
export function boundRawResponse(content: string): string {
  const { maxRawResponseLength } = FEATURE_PLANNING_LIMITS;
  if (content.length <= maxRawResponseLength) return content;

  const boundedPrefix = (length: number): string => {
    // Do not split a UTF-16 surrogate pair when the cut happens inside emoji
    // or another supplementary-plane character.
    const lastCodeUnit = content.charCodeAt(length - 1);
    const safeLength = lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff ? length - 1 : length;
    return content.slice(0, safeLength);
  };

  // The state block is the machine-readable result of a planning turn. When a
  // provider exceeds the storage bound with conversational prose, retain that
  // terminal result rather than truncating it into invalid JSON and turning a
  // successful turn into an unrecoverable parse failure.
  const stateBlocks = Array.from(
    content.matchAll(
      /<feature_planner_state>\s*[\s\S]*?\s*<\/feature_planner_state>|<story_refinement>\s*[\s\S]*?\s*<\/story_refinement>/gi,
    ),
  );
  const terminalMatch = stateBlocks.at(-1);
  const trailingContent =
    terminalMatch?.index === undefined
      ? ""
      : content.slice(terminalMatch.index + terminalMatch[0].length);
  const terminalStateBlock =
    terminalMatch && trailingContent.trim().length === 0
      ? `${terminalMatch[0]}${trailingContent}`
      : undefined;
  const separator = "…\n\n";
  if (terminalStateBlock && terminalStateBlock.length + separator.length <= maxRawResponseLength) {
    const prefixLength = maxRawResponseLength - separator.length - terminalStateBlock.length;
    return `${boundedPrefix(prefixLength)}${separator}${terminalStateBlock}`;
  }

  return `${boundedPrefix(maxRawResponseLength - 1)}…`;
}
