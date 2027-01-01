/**
 * The pane's conversation boundary: which session's scroll state a failure
 * clears, and that switching conversations during a failed or pending
 * recovery starts the next one clean (no stale preview rows, no retry timer).
 */
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { useContext, useLayoutEffect } from "react";
import { act, cleanup, screen } from "@testing-library/react";
import {
  coordinatorRuntimeId,
  type CoordinatorConversation,
  type CoordinatorSnapshot,
} from "@orkestrator/protocol/coordinator";
import * as realNativeAgent from "@/components/native-agent";
import { ConversationPreviewContext } from "@/components/chat/ConversationBoundary";
import { persistedStates, PERSISTED_LAYOUT_VERSION } from "@/hooks/virtuoso-persisted-state";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { createSessionKey } from "@/lib/utils";
import {
  installControlledTimeout,
  type ControlledTimeout,
} from "../../../../../tests/helpers/controlled-timeout";

const nativeAgentSnapshot = { ...realNativeAgent };
/** Tabs whose agent view throws on render, standing in for a broken update. */
const broken = new Set<string>();

mock.module("@/components/native-agent", () => ({
  ...nativeAgentSnapshot,
  // Supplies its recovery preview the way NativeChatShell does: from a
  // committed render only, so a view that throws first has none to offer.
  AgentNativeTab: (props: Parameters<typeof realNativeAgent.AgentNativeTab>[0]) => {
    const remember = useContext(ConversationPreviewContext);
    useLayoutEffect(() => {
      remember?.(() => [{ role: "assistant", text: `Reply in ${props.tabId}` }]);
    }, [remember, props.tabId]);
    if (broken.has(props.tabId)) throw new Error("failed update");
    return <div>{`Live ${props.tabId}`}</div>;
  },
}));

import { CoordinatorConversationPane } from "./CoordinatorConversationPane";

const conversationA: CoordinatorConversation = {
  id: "conversation-a",
  tabId: "tab-a",
  logicalSessionKey: "coordinator-1:conversation-a",
  agent: "codex",
  title: "Coordinator",
  role: "main",
  createdAt: new Date(0).toISOString(),
  mailboxIncarnationId: "incarnation-a",
};
const conversationB: CoordinatorConversation = {
  ...conversationA,
  id: "conversation-b",
  tabId: "tab-b",
  logicalSessionKey: "coordinator-1:conversation-b",
  title: "Side 1",
  role: "side",
  sideOrdinal: 1,
  mailboxIncarnationId: "incarnation-b",
};

const snapshot: CoordinatorSnapshot = {
  workspace: {
    version: 1,
    id: "coordinator-1",
    projectId: "project-1",
    executionPolicy: "coordinator-read-only",
    lifecycleState: "ready",
    conversations: [conversationA, conversationB],
    selectedConversationId: conversationA.id,
    repositoryContextRevision: 1,
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
  },
  projectPath: "/checkout",
  providerAvailability: { codex: { tier: "enforced", available: true, delegation: true } },
  controlMcp: { enabled: true, running: true, error: null },
  workflows: [],
};

/** The key the agent tab persists its scroll state under. */
function scrollKey(conversation: CoordinatorConversation): string {
  return createSessionKey(
    coordinatorRuntimeId(snapshot.workspace.id, conversation.id),
    conversation.tabId,
  );
}

function seedScrollState(key: string): void {
  persistedStates.set(key, {
    layout: "test",
    version: PERSISTED_LAYOUT_VERSION,
    widthPx: 600,
    snapshot: { ranges: [], scrollTop: 50 },
    wantsStick: false,
    anchor: null,
  });
}

function pane(
  conversation: CoordinatorConversation,
  onClearStandingInstruction: (conversationId: string, instructionId: string) => void = () => {},
) {
  return (
    <CoordinatorConversationPane
      conversation={conversation}
      paneFocused
      hostsPanelNotices
      projectId="project-1"
      snapshot={snapshot}
      availablePlatforms={["codex"]}
      platformNotes={{}}
      platformBadges={{}}
      launch={undefined}
      claimLaunch={() => false}
      clearLaunchError={() => {}}
      settleLaunch={() => {}}
      startConversation={async () => {}}
      confirmUpstreamMerge={async () => undefined}
      conversationBusy={false}
      newConversationLabel="New conversation"
      onCreateConversation={() => {}}
      onRetry={() => {}}
      onRetryConversation={() => {}}
      onCloseConversation={() => {}}
      onClearStandingInstruction={onClearStandingInstruction}
    />
  );
}

let timer: ControlledTimeout;

beforeEach(() => {
  broken.clear();
  timer = installControlledTimeout(2500, { label: "conversation recovery retry" });
});
afterEach(() => {
  cleanup();
  timer.restore();
  persistedStates.delete(scrollKey(conversationA));
  persistedStates.delete(scrollKey(conversationB));
});
afterAll(() => {
  mock.module("@/components/native-agent", () => nativeAgentSnapshot);
});

test("a failure clears only the failed conversation's scroll state and keeps its preview", async () => {
  const { rerender } = renderInAppCommandScope(pane(conversationA));
  expect(await screen.findByText("Live tab-a")).toBeTruthy();
  seedScrollState(scrollKey(conversationA));
  seedScrollState(scrollKey(conversationB));

  broken.add("tab-a");
  rerender(pane({ ...conversationA }));
  expect(screen.getByText(/Restoring chat/)).toBeTruthy();
  expect(screen.getByText("Reply in tab-a")).toBeTruthy();
  expect(persistedStates.has(scrollKey(conversationA))).toBe(false);
  expect(persistedStates.has(scrollKey(conversationB))).toBe(true);
  expect(timer.pendingCount()).toBe(1);
});

test("switching conversations during a failed recovery starts the next one clean", async () => {
  const { rerender } = renderInAppCommandScope(pane(conversationA));
  expect(await screen.findByText("Live tab-a")).toBeTruthy();
  broken.add("tab-a");
  rerender(pane({ ...conversationA }));
  expect(screen.getByText("Reply in tab-a")).toBeTruthy();
  expect(timer.pendingCount()).toBe(1);

  // The pending retry belongs to the failed conversation and goes with it.
  seedScrollState(scrollKey(conversationB));
  rerender(pane(conversationB));
  expect(screen.getByText("Live tab-b")).toBeTruthy();
  expect(screen.queryByText(/Restoring chat|Reply in tab-a/) === null).toBe(true);
  timer.assertDrained();
  expect(persistedStates.has(scrollKey(conversationB))).toBe(true);

  // Back on the still-broken conversation: a fresh boundary, with its own
  // retry, never shows the other conversation's rows as this one's preview.
  rerender(pane(conversationA));
  expect(screen.getByText(/Restoring chat/)).toBeTruthy();
  expect(screen.queryByText(/Reply in tab-b|Live tab-b/) === null).toBe(true);
  expect(timer.pendingCount()).toBe(1);
  expect(persistedStates.has(scrollKey(conversationB))).toBe(true);
  broken.delete("tab-a");
  act(() => {
    expect(timer.advance()).toBe(1);
  });
  expect(await screen.findByText("Live tab-a")).toBeTruthy();
});

const standingInstruction = {
  id: "instruction-1",
  text: "Build every ticket.",
  summary: "Build all tickets",
  savedAt: "2027-01-01T00:10:00.000Z",
  sourceTurnStartedAt: "2027-01-01T00:10:00.000Z",
};

test("the main coordinator's view shows its standing instruction with a Clear button; a side agent's does not", async () => {
  const cleared: string[][] = [];
  const { rerender } = renderInAppCommandScope(
    pane({ ...conversationA, standingInstruction }, (...ids) => void cleared.push(ids)),
  );
  expect(await screen.findByText("Live tab-a")).toBeTruthy();
  expect(screen.getByText("Build all tickets")).toBeTruthy();
  act(() => {
    screen.getByRole("button", { name: "Clear" }).click();
  });
  expect(cleared).toEqual([["conversation-a", "instruction-1"]]);
  rerender(pane({ ...conversationB, standingInstruction }));
  expect(await screen.findByText("Live tab-b")).toBeTruthy();
  expect(screen.queryByText("Build all tickets") === null).toBe(true);
});
