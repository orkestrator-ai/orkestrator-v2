import { describe, expect, test } from "bun:test";
import {
  COORDINATOR_EXECUTION_POLICY,
  COORDINATOR_WORKSPACE_VERSION,
  coordinatorRuntimeId,
  type CoordinatorConversation,
  type CoordinatorWorkflowAssociation,
  type CoordinatorWorkspace,
} from "@orkestrator/protocol/coordinator";
import { closingDelegationWakeKind } from "./closed-conversations.js";

const at = new Date(0).toISOString();

function conversation(
  id: string,
  extra: Partial<CoordinatorConversation> = {},
): CoordinatorConversation {
  return {
    id,
    tabId: `tab-${id}`,
    logicalSessionKey: `coordinator-coordinator-1:${id}`,
    agent: "codex",
    title: id,
    createdAt: at,
    mailboxIncarnationId: `incarnation-${id}`,
    role: "main",
    ...extra,
  };
}

function workspace(conversations: CoordinatorConversation[]): CoordinatorWorkspace {
  return {
    version: COORDINATOR_WORKSPACE_VERSION,
    id: "coordinator-1",
    projectId: "p1",
    executionPolicy: COORDINATOR_EXECUTION_POLICY,
    lifecycleState: "ready",
    conversations,
    selectedConversationId: conversations[0]!.id,
    repositoryContextRevision: 0,
    createdAt: at,
    updatedAt: at,
  };
}

const association: CoordinatorWorkflowAssociation = {
  id: "delegate-e1",
  projectId: "p1",
  coordinatorId: "coordinator-1",
  conversationId: "fresh",
  kind: "environment",
  resourceId: "e1",
  requestId: "delegation:ask-e1",
  createdAt: at,
  delegation: { requestedAt: at, workerTabId: "agent", state: "completed", completedAt: at },
};

/** Reports held only in the named conversations' mailboxes. */
function heldIn(...conversationIds: string[]) {
  const runtimes = new Set(conversationIds.map((id) => coordinatorRuntimeId("coordinator-1", id)));
  return {
    hasDelegationHeldAgentMail: async (_association: string, environmentId: string) =>
      runtimes.has(environmentId),
  };
}

describe("closingDelegationWakeKind", () => {
  const converted = conversation("former", {
    role: "side",
    sideOrdinal: 1,
    convertedToSideAt: at,
  });
  const owner = workspace([converted, conversation("fresh", { agent: undefined })]);

  test("a report still in a converted main's inbox defers the wake until it moves", async () => {
    // Announcing a bare notice now would wake the new main without the
    // report; the mail move brings the report and its wake with it.
    expect(await closingDelegationWakeKind(heldIn("former"), association, owner)).toBeUndefined();
  });

  test("a report already moved to the new main is the wake", async () => {
    expect(await closingDelegationWakeKind(heldIn("fresh"), association, owner)).toBe("report");
  });

  test("an ordinary side agent's inbox never holds the main's reports", async () => {
    const plain = workspace([
      conversation("side", { role: "side", sideOrdinal: 1 }),
      conversation("fresh", { agent: undefined }),
    ]);
    expect(await closingDelegationWakeKind(heldIn("side"), association, plain)).toBe("notice");
    expect(await closingDelegationWakeKind(heldIn(), association, owner)).toBe("notice");
  });
});
