import { describe, expect, test } from "bun:test";
import type { PaneNode, TabInfo } from "@/types/paneLayout";
import {
  conversationHolderTabId,
  findTabHoldingConversation,
  isConversationOpenElsewhereError,
} from "./native-conversation-holder";

const agentTab = (
  id: string,
  platform: "claude" | "codex" | "opencode",
  sessionId?: string,
): TabInfo => ({
  id,
  type: "agent-native",
  nativeAgentData: { platform, environmentId: "env-1", sessionId, isLocal: true },
});

const root: PaneNode = {
  kind: "split",
  id: "split",
  direction: "horizontal",
  sizes: [50, 50],
  depth: 1,
  children: [
    { kind: "leaf", id: "left", activeTabId: "a", tabs: [agentTab("a", "claude", "conv-a")] },
    {
      kind: "leaf",
      id: "right",
      activeTabId: "b",
      tabs: [agentTab("b", "codex", "conv-shared"), agentTab("c", "claude", "conv-shared")],
    },
  ],
};

describe("findTabHoldingConversation", () => {
  test("finds the tab of the same platform showing the conversation, in any pane", () => {
    expect(findTabHoldingConversation(root, "claude", "conv-shared")).toEqual({
      paneId: "right",
      tabId: "c",
    });
    expect(findTabHoldingConversation(root, "codex", "conv-shared")).toEqual({
      paneId: "right",
      tabId: "b",
    });
  });

  test("skips the asking tab and answers null when no other tab holds it", () => {
    expect(findTabHoldingConversation(root, "claude", "conv-a", "a")).toBeNull();
    expect(findTabHoldingConversation(root, "claude", "conv-missing")).toBeNull();
    expect(findTabHoldingConversation(undefined, "claude", "conv-a")).toBeNull();
  });
});

test("recognizes the backend's refusal by its words", () => {
  expect(
    isConversationOpenElsewhereError(new Error("This conversation is already open in another tab")),
  ).toBe(true);
  expect(isConversationOpenElsewhereError(new Error("Bridge unavailable"))).toBe(false);
});

test("resolves OpenCode history IDs and explicit holder IDs from wrapped errors", () => {
  const openCodePane: PaneNode = {
    kind: "leaf",
    id: "right",
    activeTabId: "open code",
    tabs: [agentTab("open code", "opencode", "ses_1")],
  };
  expect(findTabHoldingConversation(openCodePane, "opencode", "opencode2:ses_1")).toEqual({
    paneId: "right",
    tabId: "open code",
  });
  const holder = conversationHolderTabId(
    new Error(
      "Error invoking resume: This conversation is already open in another tab [tab=open%20code]",
    ),
  );
  expect(holder).toBe("open code");
  expect(
    findTabHoldingConversation(openCodePane, "opencode", "vendor-alias", undefined, holder),
  ).toEqual({ paneId: "right", tabId: "open code" });
});
