/**
 * "Resume at reset" on the shared native tab: the card comes from the session's
 * own state, so a tab opened or reloaded while a resume is pending shows it too.
 */
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import type {
  NativeAgentSessionProjection,
  NativeAgentTabData,
} from "@orkestrator/protocol/native-agent";
import type { UsageLimitStopView } from "@orkestrator/protocol/usage-limit-resume";
import type { AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import type { NativeMessage } from "@/lib/chat/native-message-types";
import { createNativeAgentSessionBackend } from "@/test/native-agent-session-backend";
import * as realBackend from "@/lib/backend";
import * as realPaneLayoutPersistence from "@/lib/pane-layout-persistence";
import * as realNativeComposeBarPaste from "@/hooks/useNativeComposeBarPaste";
import * as realVirtualizedMessageList from "@/components/chat/VirtualizedMessageList";
import { environmentStore } from "@/stores/environmentStore";
import { paneLayoutStore } from "@/stores/paneLayoutStore";
import { nativeComposeStore } from "@/stores/nativeComposeStore";
import { nativeAgentProjectionStore } from "@/stores/nativeAgentProjectionStore";
import { createSessionKey } from "@/lib/utils";
import { appCommandStore } from "@/test/app-command-store";

const realBackendSnapshot = { ...realBackend };
const realPaneLayoutPersistenceSnapshot = { ...realPaneLayoutPersistence };
const realNativeComposeBarPasteSnapshot = { ...realNativeComposeBarPaste };
const realVirtualizedMessageListSnapshot = { ...realVirtualizedMessageList };

const HOUR = 60 * 60_000;

function stopView(overrides: Partial<UsageLimitStopView> = {}): UsageLimitStopView {
  return {
    requestId: "request-1",
    state: "available",
    resetsAt: new Date(Date.now() + 3 * HOUR).toISOString(),
    stoppedAt: new Date().toISOString(),
    revision: 1,
    ...overrides,
  };
}

let projectionOverrides: Partial<NativeAgentSessionProjection<NativeMessage>> = {};

function projectionFor(agent: AgentPlatform): NativeAgentSessionProjection<NativeMessage> {
  return {
    platform: agent,
    environmentId: "env-1",
    sessionId: `${agent}-session`,
    connection: "connected",
    turn: { phase: "idle" },
    messages: [{ id: "user-1", role: "user", content: "Fix the build", parts: [], timestamp: "" }],
    interactions: [],
    composerControls: [],
    slashCommands: [],
    composer: {
      models: [{ platform: agent, id: "model-a", label: "Model A" }],
      selectedModelId: "model-a",
      fastModeEnabled: false,
      fastModeAvailable: false,
      selectedModeId: "build",
      modes: [{ id: "build", label: "Build" }],
    },
    capabilities: {
      attachments: { files: true, images: true },
      queue: true,
      resume: false,
      fork: false,
      slashCommands: false,
      backgroundTasks: false,
      composer: { provider: true, model: true, reasoning: true, speed: true, mode: true },
      actions: { steer: true },
    },
    revision: 1,
    generation: "generation-1",
    ...projectionOverrides,
  } as unknown as NativeAgentSessionProjection<NativeMessage>;
}

const sessionProjectionMock = mock(async (input: { agent: AgentPlatform }) =>
  projectionFor(input.agent),
);
const resumeMock = mock(
  async (_input: Parameters<typeof realBackend.setNativeAgentUsageLimitResume>[0]) =>
    stopView({ state: "scheduled", revision: 2 }) as UsageLimitStopView | null,
);

mock.module("@/hooks/useNativeComposeBarPaste", () => ({
  useNativeComposeBarPaste: () => {},
}));
mock.module("@/components/chat/VirtualizedMessageList", () => ({
  ...realVirtualizedMessageListSnapshot,
  // The real list renders only what is in its viewport, which a test has none of.
  VirtualizedMessageList: ({ footer }: { footer?: ReactNode }) => <div>{footer}</div>,
}));
// The session as the fake backend holds it; every progressive read answers from it.
const sessionBackend = createNativeAgentSessionBackend({
  readProjection: (input) => sessionProjectionMock(input),
});
mock.module("@/lib/backend", () => ({
  ...realBackendSnapshot,
  getNativeAgentModelCatalog: async () => [],
  awaitBridgeReady: async () => ({ status: "ready" as const, port: 4099, authToken: "token" }),
  adoptNativeAgentSession: async (input: Record<string, unknown>) => ({ ...input }),
  ensureNativeAgentSession: async (input: {
    agent: string;
    logicalSessionKey: string;
    environmentId: string;
  }) => ({ ...input, providerSessionId: `${input.agent}-session` }),
  listNativeAgentResumableSessions: async () => [],
  getAgentHandoff: async () => null,
  deleteAgentHandoff: async () => true,
  renameEnvironmentFromPrompt: async () => {},
  getFileTree: async () => [],
  getLocalFileTree: async () => [],
  ...sessionBackend.api,
  getComposeDraft: async () => null,
  saveComposeDraft: async (
    draftKey: string,
    ownerType: string,
    ownerId: string,
    value: unknown,
  ) => ({ draftKey, ownerType, ownerId, value, updatedAt: "", revision: 1 }),
  deleteComposeDraft: async () => {},
  setNativeAgentUsageLimitResume: resumeMock,
}));
mock.module("@/lib/pane-layout-persistence", () => ({
  ...realPaneLayoutPersistenceSnapshot,
  flushPaneLayoutNow: async () => {},
}));

const { AgentNativeTab } = await import("./AgentNativeTab");

afterAll(() => {
  mock.module("@/lib/backend", () => realBackendSnapshot);
  mock.module("@/lib/pane-layout-persistence", () => realPaneLayoutPersistenceSnapshot);
  mock.module("@/hooks/useNativeComposeBarPaste", () => realNativeComposeBarPasteSnapshot);
  mock.module("@/components/chat/VirtualizedMessageList", () => realVirtualizedMessageListSnapshot);
});

async function renderTab(tabId: string, platform: "claude" | "codex" = "claude") {
  const data: NativeAgentTabData = {
    platform,
    environmentId: "env-1",
    containerId: "container-1",
    sessionId: `${platform}-session`,
    isLocal: false,
  };
  const view = renderInAppCommandScope(<AgentNativeTab tabId={tabId} data={data} isActive />);
  await screen.findByRole("textbox");
  await waitFor(() => expect(sessionProjectionMock).toHaveBeenCalled());
  await act(async () => {
    await Promise.resolve();
  });
  return view;
}

beforeEach(() => {
  appCommandStore(environmentStore).setState({
    environments: [
      {
        id: "env-1",
        projectId: "project-1",
        name: "Native agent test",
        order: 0,
        setupPhase: "ready",
      } as never,
    ],
  });
});

afterEach(() => {
  cleanup();
  projectionOverrides = {};
  sessionProjectionMock.mockClear();
  resumeMock.mockClear();
  appCommandStore(environmentStore).setState({ environments: [] });
  appCommandStore(paneLayoutStore).setState({
    environments: new Map(),
    hydration: new Map(),
    activeEnvironmentId: null,
  });
  appCommandStore(nativeComposeStore).setState({ drafts: new Map() });
  appCommandStore(nativeAgentProjectionStore).getState().reset();
});

describe("a tab a usage limit stopped", () => {
  test.each(["claude", "codex"] as const)(
    "%s offers to resume at the reset and sends the choice",
    async (platform) => {
      projectionOverrides = { usageLimitStop: stopView() };
      const tabId = `tab-limit-${platform}`;
      await renderTab(tabId, platform);
      fireEvent.click(await screen.findByRole("button", { name: "Resume at reset" }));
      await waitFor(() => expect(resumeMock).toHaveBeenCalledTimes(1));
      expect(resumeMock.mock.calls[0]![0]).toMatchObject({
        environmentId: "env-1",
        agent: platform,
        logicalSessionKey: createSessionKey("env-1", tabId),
        requestId: "request-1",
        action: "schedule",
      });
      expect(await screen.findByText(/^Resumes at /)).toBeTruthy();
    },
  );

  test("opened while a resume is pending, it says when and can cancel it", async () => {
    projectionOverrides = { usageLimitStop: stopView({ state: "scheduled" }) };
    resumeMock.mockImplementationOnce(async () => stopView({ revision: 2 }));
    await renderTab("tab-limit-pending");
    expect(await screen.findByText(/^Resumes at /)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(resumeMock.mock.calls[0]![0].action).toBe("cancel"));
    expect(await screen.findByRole("button", { name: "Resume at reset" })).toBeTruthy();
  });

  test("shows nothing while a turn runs, or with no stop", async () => {
    projectionOverrides = {
      usageLimitStop: stopView(),
      turn: { phase: "running" } as never,
    };
    await renderTab("tab-limit-running");
    expect(screen.queryByRole("group", { name: "Usage limit" }) === null).toBe(true);
    cleanup();
    projectionOverrides = {};
    await renderTab("tab-limit-none");
    expect(screen.queryByRole("group", { name: "Usage limit" }) === null).toBe(true);
  });
});
