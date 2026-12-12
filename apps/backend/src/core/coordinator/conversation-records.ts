import { randomUUID } from "node:crypto";
import {
  coordinatorConversationSessionKey,
  coordinatorMainConversation,
  coordinatorRuntimeId,
  type CoordinatorConversation,
  type CoordinatorConversationRole,
  type CoordinatorWorkspace,
} from "@orkestrator/protocol/coordinator";
import type { AgentPlatform } from "@orkestrator/protocol/agent-platforms";

/**
 * Pure transformations of a coordinator workspace's conversation list, shared
 * by the `CoordinatorService` writes that open, close and convert
 * conversations. Each runs inside the serialized workspace mutation.
 */

export const CONVERSATION_LIMIT_MESSAGE = "Coordinator conversation limit reached";

/** At most this many conversations are open: the main coordinator and its side agents. */
export const MAX_OPEN_COORDINATOR_CONVERSATIONS = 16;

/** A saved compose draft, as the draft-locked workspace write reads it. */
export interface ConversationComposeDraft {
  ownerType: string;
  ownerId: string;
  value: unknown;
}

/** Whether a saved composer draft holds anything a user wrote or attached. */
export function composeDraftHasContent(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const draft = value as Record<string, unknown>;
  if (typeof draft.text === "string" && draft.text.trim().length > 0) return true;
  return ["mentions", "attachments", "annotations"].some(
    (field) => Array.isArray(draft[field]) && (draft[field] as unknown[]).length > 0,
  );
}

export function conversation(
  workspaceId: string,
  role: CoordinatorConversationRole,
  sideOrdinal?: number,
  agent?: AgentPlatform,
): CoordinatorConversation {
  const id = randomUUID();
  const tabId = `coordinator-${id}`;
  return {
    id,
    tabId,
    logicalSessionKey: coordinatorConversationSessionKey(workspaceId, { id, tabId }),
    title: role === "main" ? "Coordinator" : `Side ${sideOrdinal}`,
    createdAt: new Date().toISOString(),
    mailboxIncarnationId: randomUUID(),
    role,
    ...(role === "side" ? { sideOrdinal } : {}),
    ...(agent ? { agent } : {}),
  };
}

export function nextSideOrdinal(workspace: Pick<CoordinatorWorkspace, "conversations">): number {
  const used = new Set(
    workspace.conversations
      .filter((item) => !item.closedAt && item.role === "side")
      .map((item) => item.sideOrdinal),
  );
  let ordinal = 1;
  while (used.has(ordinal)) ordinal += 1;
  return ordinal;
}

export function retainCoordinatorConversations(
  conversations: CoordinatorConversation[],
): CoordinatorConversation[] {
  const open = conversations.filter((item) => !item.closedAt);
  const closed = conversations.filter((item) => item.closedAt);
  const closedBudget = Math.max(0, 64 - open.length);
  const retainedClosed = new Set(
    (closedBudget > 0 ? closed.slice(-closedBudget) : []).map((item) => item.id),
  );
  return conversations.filter((item) => !item.closedAt || retainedClosed.has(item.id));
}

/**
 * Close the named conversations the caller found unused, re-checked against
 * the record being written: one assigned, or given a draft, since that read is
 * no longer unused. Then refuse when no room is left for one more.
 */
export function closeUnusedConversations(
  current: CoordinatorWorkspace,
  drafts: readonly ConversationComposeDraft[],
  unused: ReadonlySet<string>,
  at: string,
): CoordinatorConversation[] {
  const conversations = current.conversations.map((item) =>
    unused.has(item.id) &&
    !item.closedAt &&
    !item.agent &&
    !item.providerSessionId &&
    item.role === "side" &&
    !drafts.some(
      (draft) =>
        draft.ownerType === "environment" &&
        draft.ownerId === coordinatorRuntimeId(current.id, item.id) &&
        composeDraftHasContent(draft.value),
    )
      ? { ...item, closedAt: at }
      : item,
  );
  if (conversations.filter((item) => !item.closedAt).length >= MAX_OPEN_COORDINATOR_CONVERSATIONS) {
    throw new Error(CONVERSATION_LIMIT_MESSAGE);
  }
  return conversations;
}

/**
 * Keep the assigned main as a side agent and open a fresh, unassigned main,
 * as one workspace record. Validated against that record, so a stale dialog or
 * a retry can never convert the successor, and nothing can see a gap between
 * mains. `convertedToSideAt` marks the side as a former main for mail handover.
 */
export function convertMainToSide(
  current: CoordinatorWorkspace | null,
  drafts: readonly ConversationComposeDraft[],
  conversationId: string,
  unused: ReadonlySet<string>,
): CoordinatorWorkspace {
  const main = current && coordinatorMainConversation(current);
  if (!current || !main?.agent || main.id !== conversationId) {
    throw new Error(
      "Only the current main conversation with an assigned agent can become a side agent.",
    );
  }
  const next = conversation(current.id, "main");
  const remaining = closeUnusedConversations(current, drafts, unused, next.createdAt);
  const sideOrdinal = nextSideOrdinal({ conversations: remaining });
  const conversations = remaining.map((item) =>
    item.id === main.id
      ? {
          ...item,
          role: "side" as const,
          sideOrdinal,
          title: item.title === "Coordinator" ? `Side ${sideOrdinal}` : item.title,
          convertedToSideAt: next.createdAt,
        }
      : item,
  );
  return {
    ...current,
    conversations: retainCoordinatorConversations([...conversations, next]),
    selectedConversationId: next.id,
    updatedAt: next.createdAt,
  };
}
