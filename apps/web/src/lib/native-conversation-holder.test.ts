import { describe, expect, test } from "bun:test";
import type { PaneNode, TabInfo } from "@/types/paneLayout";
import {
  findTabHoldingConversation,
  isConversationOpenElsewhereError,
} from "./native-conversation-holder";

const agentTab = (id: string, platform: "claude" | "codex", sessionId?: string): TabInfo => ({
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
