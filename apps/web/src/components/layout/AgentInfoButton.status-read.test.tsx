/**
 * Opening the agent-information panel refreshes the provider's usage. The
 * mounted tab already holds the transcript, so that read asks for no messages
 * and merges only what it refreshed (network-bytes 1012).
 *
 * Kept apart from `AgentInfoButton.test.tsx`, which is far past the file-size
 * guideline.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { nativeAgentCapabilities } from "@orkestrator/protocol/native-agent";
import type { NativeAgentSessionProjection } from "@orkestrator/protocol/native-agent";
import type { NativeMessage } from "@/lib/chat/native-message-types";
import type { TabInfo } from "@/types/paneLayout";
import { invoke as nativeInvoke } from "@/lib/native/backend";
import { createSessionKey } from "@/lib/utils";
import { nativeAgentProjectionStore } from "@/stores/nativeAgentProjectionStore";
import { AgentInfoButton, preloadAgentInfoPopover } from "./AgentInfoButton";
import { appCommandStore } from "@/test/app-command-store";

await preloadAgentInfoPopover();

const ENVIRONMENT_ID = "env-status-read";
const TAB_ID = "tab-status-read";
const SESSION_KEY = createSessionKey(ENVIRONMENT_ID, TAB_ID);
const SESSION_ID = "claude-status-read";
const nativeInvokeMock = nativeInvoke as ReturnType<typeof mock>;

const claudeTab = {
  id: TAB_ID,
  type: "agent-native",
  nativeAgentData: {
    platform: "claude",
    environmentId: ENVIRONMENT_ID,
    containerId: "container-1",
    isLocal: false,
  },
} as TabInfo;

function message(id: string): NativeMessage {
  return {
    id,
    role: "user",
    content: id,
    parts: [{ type: "text", content: id }],
    createdAt: "2026-12-12T10:00:00.000Z",
  } as NativeMessage;
}

function projection(
  overrides: Partial<NativeAgentSessionProjection> = {},
): NativeAgentSessionProjection {
  return {
    platform: "claude",
    environmentId: ENVIRONMENT_ID,
    sessionId: SESSION_ID,
    connection: "connected",
    turn: { phase: "idle" },
    messages: [message("u1"), message("u2")],
    interactions: [],
    composerControls: [],
    capabilities: nativeAgentCapabilities("claude"),
    revision: 1,
    generation: "generation-1",
    ...overrides,
  };
}

function projectionReads(): Array<Record<string, unknown>> {
  return nativeInvokeMock.mock.calls
    .filter(([command]) => command === "get_native_agent_projection")
    .map(([, args]) => args as Record<string, unknown>);
}

const usage = {
  usedTokens: 1_200,
  contextWindow: 200_000,
} as unknown as NativeAgentSessionProjection["contextUsage"];

beforeEach(() => {
  appCommandStore(nativeAgentProjectionStore).getState().reset();
  nativeInvokeMock.mockClear();
  nativeInvokeMock.mockImplementation(() => Promise.resolve());
});

afterEach(() => {
  cleanup();
  mock.restore();
  appCommandStore(nativeAgentProjectionStore).getState().reset();
});

describe("agent information status read (network-bytes 1012)", () => {
  test("opening the panel asks for no transcript and keeps the held messages", async () => {
    const held = projection();
    appCommandStore(nativeAgentProjectionStore).getState().setProjection(SESSION_KEY, held);
    nativeInvokeMock.mockImplementation(async (command: string) =>
      command === "get_native_agent_projection"
        ? projection({ messages: [], contextUsage: usage, revision: 2 })
        : undefined,
    );

    renderInAppCommandScope(<AgentInfoButton activeTab={claudeTab} />);
    fireEvent.click(screen.getByRole("button", { name: "Open agent information" }));

    await waitFor(() =>
      expect(
        appCommandStore(nativeAgentProjectionStore).getState().projections.get(SESSION_KEY)
          ?.contextUsage,
      ).toEqual(usage),
    );
    const reads = projectionReads();
    expect(reads).toHaveLength(1);
    expect(reads[0]).toMatchObject({ refreshUsage: true, omitMessages: true });
    const after = appCommandStore(nativeAgentProjectionStore)
      .getState()
      .projections.get(SESSION_KEY);
    // The transcript the tab holds is untouched, not replaced by the empty answer.
    expect(after?.messages).toBe(held.messages);
  });

  test("an older backend that still sends messages changes only the usage", async () => {
    const held = projection();
    appCommandStore(nativeAgentProjectionStore).getState().setProjection(SESSION_KEY, held);
    nativeInvokeMock.mockImplementation(async (command: string) =>
      command === "get_native_agent_projection"
        ? projection({ messages: [message("other")], contextUsage: usage })
        : undefined,
    );

    renderInAppCommandScope(<AgentInfoButton activeTab={claudeTab} />);
    fireEvent.click(screen.getByRole("button", { name: "Open agent information" }));

    await waitFor(() =>
      expect(
        appCommandStore(nativeAgentProjectionStore).getState().projections.get(SESSION_KEY)
          ?.contextUsage,
      ).toEqual(usage),
    );
    expect(
      appCommandStore(nativeAgentProjectionStore).getState().projections.get(SESSION_KEY)?.messages,
    ).toBe(held.messages);
  });

  test("the read's share state replaces the held one, its transcript does not", async () => {
    const held = projection({ messageWindow: { limit: 2 } as never });
    appCommandStore(nativeAgentProjectionStore).getState().setProjection(SESSION_KEY, held);
    nativeInvokeMock.mockImplementation(async (command: string) =>
      command === "get_native_agent_projection"
        ? projection({ messages: [], shareUrl: "https://share.example/s", revision: 3 })
        : undefined,
    );

    renderInAppCommandScope(<AgentInfoButton activeTab={claudeTab} />);
    fireEvent.click(screen.getByRole("button", { name: "Open agent information" }));

    await waitFor(() =>
      expect(
        appCommandStore(nativeAgentProjectionStore).getState().projections.get(SESSION_KEY)
          ?.shareUrl,
      ).toBe("https://share.example/s"),
    );
    const after = appCommandStore(nativeAgentProjectionStore)
      .getState()
      .projections.get(SESSION_KEY);
    expect(after?.messages).toBe(held.messages);
    expect(after?.messageWindow).toBe(held.messageWindow);
  });

  test("without a held projection the panel reads in full", async () => {
    nativeInvokeMock.mockImplementation(async () => undefined);
    const tab = {
      ...claudeTab,
      nativeAgentData: { ...claudeTab.nativeAgentData!, sessionId: SESSION_ID },
    } as TabInfo;

    renderInAppCommandScope(<AgentInfoButton activeTab={tab} />);
    fireEvent.click(screen.getByRole("button", { name: "Open agent information" }));

    await waitFor(() => expect(projectionReads()).toHaveLength(1));
    expect(projectionReads()[0]).not.toHaveProperty("omitMessages");
  });
});
