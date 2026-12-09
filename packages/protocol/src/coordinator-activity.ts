import type { AgentActivityState } from "./agent-activity.js";
import { coordinatorConversationRunnable, type CoordinatorWorkspace } from "./coordinator.js";

/**
 * What a project's coordinator icon shows, the same states an environment
 * row's marker uses: a spinner while any of its open conversations works, a
 * pulsing halo while one waits on the user and none works. Idle is absence.
 */
export type CoordinatorActivityState = Exclude<AgentActivityState, "idle">;

/**
 * Every project on this backend whose coordinator is not idle, keyed by
 * project id. Read from the backend's activity observer, so it is the same
 * observation the environment markers and mail delivery use.
 */
export interface CoordinatorActivitySnapshot {
  projects: Record<string, CoordinatorActivityState>;
  /**
   * When the user last sent a prompt to each project's coordinator, keyed by
   * project id; a project whose coordinator has never had one is absent. For
   * the sidebar's "Most recent" project order. Absent from an older backend.
   */
  lastUserPromptAt?: Record<string, string>;
}

export const COORDINATOR_ACTIVITY_COMMAND = "list_coordinator_activity";

/** The one session an open, assigned conversation is observed through. */
export interface CoordinatorConversationSession {
  conversationId: string;
  agent: NonNullable<CoordinatorWorkspace["conversations"][number]["agent"]>;
  logicalSessionKey: string;
}

/**
 * Reduce each workspace's open conversations to one state. Working outranks
 * waiting, as `aggregateAgentActivityState` does for an environment. A
 * workspace that is not `ready` is not swept by the observer, so whatever it
 * last recorded is stale and is not shown.
 */
export function coordinatorActivityByProject(
  workspaces: readonly CoordinatorWorkspace[],
  observe: (
    workspace: CoordinatorWorkspace,
    session: CoordinatorConversationSession,
  ) => AgentActivityState | "unknown",
): Record<string, CoordinatorActivityState> {
  const projects: Record<string, CoordinatorActivityState> = {};
  for (const workspace of workspaces) {
    if (workspace.lifecycleState !== "ready") continue;
    for (const conversation of workspace.conversations) {
      if (conversation.closedAt || !conversation.agent) continue;
      // A conversation that failed to start is not swept either.
      if (!coordinatorConversationRunnable(workspace, conversation)) continue;
      const state = observe(workspace, {
        conversationId: conversation.id,
        agent: conversation.agent,
        logicalSessionKey: conversation.logicalSessionKey,
      });
      if (state === "working") {
        projects[workspace.projectId] = "working";
        break;
      }
      if (state === "waiting") projects[workspace.projectId] = "waiting";
    }
  }
  return projects;
}

/** The longest timestamp a prompt time may carry (an ISO string is 24 characters). */
const MAX_PROMPT_TIME_LENGTH = 64;

/** A conversation's last user prompt: the dedicated field, else a user-started latest turn. */
function conversationUserPromptAt(
  conversation: CoordinatorWorkspace["conversations"][number],
): number {
  const recorded =
    conversation.lastUserTurnStartedAt ??
    (conversation.lastTurnOrigin === "user" ? conversation.lastTurnStartedAt : undefined);
  const time = recorded ? Date.parse(recorded) : Number.NaN;
  return Number.isFinite(time) ? time : Number.NEGATIVE_INFINITY;
}

export function coordinatorLastUserPromptAt(workspace: CoordinatorWorkspace): string | undefined {
  let newest = Number.NEGATIVE_INFINITY;
  for (const conversation of workspace.conversations) {
    newest = Math.max(newest, conversationUserPromptAt(conversation));
  }
  return Number.isFinite(newest) ? new Date(newest).toISOString() : undefined;
}

/**
 * The newest user prompt to each project's coordinator, across all its
 * conversations (closed ones too: the prompt still happened), keyed by
 * project id. Projects with none are absent. Bounded by the workspace count.
 */
export function coordinatorLastUserPromptByProject(
  workspaces: readonly CoordinatorWorkspace[],
): Record<string, string> {
  const projects: Record<string, string> = {};
  for (const workspace of workspaces) {
    const newest = coordinatorLastUserPromptAt(workspace);
    if (!newest) continue;
    const previous = projects[workspace.projectId];
    if (previous && Date.parse(previous) >= Date.parse(newest)) continue;
    projects[workspace.projectId] = newest;
  }
  return projects;
}

/** Accepts a snapshot from any backend; anything malformed reads as no activity. */
export function parseCoordinatorActivitySnapshot(value: unknown): CoordinatorActivitySnapshot {
  const projects: Record<string, CoordinatorActivityState> = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return { projects };
  const raw = (value as { projects?: unknown }).projects;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    for (const [projectId, state] of Object.entries(raw)) {
      if (projectId && (state === "working" || state === "waiting")) projects[projectId] = state;
    }
  }
  const rawPrompts = (value as { lastUserPromptAt?: unknown }).lastUserPromptAt;
  if (!rawPrompts || typeof rawPrompts !== "object" || Array.isArray(rawPrompts)) {
    return { projects };
  }
  const lastUserPromptAt: Record<string, string> = {};
  for (const [projectId, at] of Object.entries(rawPrompts)) {
    if (
      projectId &&
      typeof at === "string" &&
      at.length <= MAX_PROMPT_TIME_LENGTH &&
      Number.isFinite(Date.parse(at))
    ) {
      lastUserPromptAt[projectId] = at;
    }
  }
  return { projects, lastUserPromptAt };
}

/**
 * The turn keeping a project's checkout from changing: the backend refuses a
 * branch switch or sync while one exists. The project home holds it as well as
 * any coordinator conversation.
 */
export type CoordinatorCheckoutTurn =
  { kind: "conversation"; conversationId: string } | { kind: "project-home" };

export const COORDINATOR_CHECKOUT_TURN_COMMAND = "get_coordinator_checkout_turn";

/** Accepts an answer from any backend; anything malformed reads as no turn. */
export function parseCoordinatorCheckoutTurn(value: unknown): CoordinatorCheckoutTurn | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const turn = value as { kind?: unknown; conversationId?: unknown };
  if (turn.kind === "project-home") return { kind: "project-home" };
  if (turn.kind === "conversation" && typeof turn.conversationId === "string") {
    return { kind: "conversation", conversationId: turn.conversationId };
  }
  return null;
}
