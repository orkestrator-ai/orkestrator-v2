/**
 * A chat tab's first open this run (ui-performance plan item 2004, NV-4): a
 * tab with a saved provider session and no cached projection reads its
 * transcript beside the adopt instead of after it, and a failed adopt leaves
 * none of that read's rows on screen.
 */
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { useEffect } from "react";
import { act, cleanup, waitFor } from "@testing-library/react";
import { renderHookInAppCommandScope } from "@/test/render-in-node-scope";
import type {
  NativeAgentSessionStateUpdate,
  NativeAgentTranscriptUpdate,
  NativeAgentViewIdentity,
} from "@orkestrator/protocol/native-agent";
import { nativeAgentCapabilities } from "@orkestrator/protocol/native-agent";
import * as realBackend from "@/lib/backend";
import { nativeAgentProjectionStore } from "@/stores/nativeAgentProjectionStore";
import { paneLayoutStore } from "@/stores/paneLayoutStore";
import { appCommandStore } from "@/test/app-command-store";

interface TestMessage {
  id: string;
  text: string;
}

const realBackendSnapshot = { ...realBackend };

const identity: NativeAgentViewIdentity = {
  backendInstanceId: "backend-1",
  environmentId: "env-1",
  platform: "codex",
  logicalSessionKey: "env-env-1:tab-1",
  providerSessionId: "session-1",
  sourceGeneration: "generation-1",
};

const transcriptSnapshot = (): NativeAgentTranscriptUpdate<TestMessage> => ({
  viewVersion: 1,
  status: "snapshot",
  token: "transcript-1",
  value: {
    identity,
    freshness: "current",
    messages: [{ id: "m1", text: "hello" }],
    historyEpoch: "epoch-1",
    historyComplete: true,
  },
});

/** Each adopt waits for the test to settle it. */
let settleAdopt: { resolve: () => void; reject: (error: Error) => void } | null = null;
let transcriptGate: Promise<void> | null = null;
const events: string[] = [];

const getNativeAgentTranscriptUpdateMock = mock(
  async (): Promise<NativeAgentTranscriptUpdate<TestMessage>> => {
    events.push("transcript-read");
    if (transcriptGate) await transcriptGate;
    events.push("transcript-answered");
    return transcriptSnapshot();
  },
);
const getNativeAgentSessionStateUpdateMock = mock(
  async (): Promise<NativeAgentSessionStateUpdate> => ({
    viewVersion: 1,
    status: "snapshot",
    token: "state-1",
    value: {
      identity,
      connection: "connected",
      turn: { phase: "idle" },
      interactions: [],
      composerControls: [],
      capabilities: nativeAgentCapabilities("codex"),
      notices: [],
    },
  }),
);
const dispatchNativeAgentIntentMock = mock(async () => ({ outcome: "rejected", error: "fixture" }));
const adoptNativeAgentSessionMock = mock(() => {
  events.push("adopt-started");
  return new Promise<unknown>((resolve, reject) => {
    settleAdopt = {
      resolve: () => {
        events.push("adopt-resolved");
        resolve({ providerSessionId: identity.providerSessionId });
      },
      reject,
    };
  });
});

mock.module("@/lib/backend", () => ({
  ...realBackendSnapshot,
  getNativeAgentSyncCapabilities: async () => ({
    historyPagingVersions: [1],
    progressiveViewVersions: [1],
  }),
  getNativeAgentTranscriptUpdate: getNativeAgentTranscriptUpdateMock,
  getNativeAgentSessionStateUpdate: getNativeAgentSessionStateUpdateMock,
  getNativeAgentDiscoveryUpdate: async () => ({
    viewVersion: 1,
    status: "unchanged",
    token: "discovery",
    identity,
  }),
  ensureNativeAgentSession: async () => ({
    providerSessionId: "session-1",
    logicalSessionKey: "env-env-1:tab-1",
    environmentId: "env-1",
    agent: "codex",
  }),
  adoptNativeAgentSession: adoptNativeAgentSessionMock,
  dispatchNativeAgentIntent: dispatchNativeAgentIntentMock,
}));

const { useNativeAgentSession, resetNativeAgentSyncCapabilityForTests } =
  await import("./useNativeAgentSession");
const { resetReadCoordinatorForTests } = await import("@/lib/read-coordinator");
const { installFakeReadCoordinator } = await import("@/lib/testing/read-coordinator");

afterAll(() => {
  resetNativeAgentSyncCapabilityForTests();
  mock.module("@/lib/backend", () => realBackendSnapshot);
});

function renderSavedSessionTab(heldPrompt?: string) {
  return renderHookInAppCommandScope(() => {
    const session = useNativeAgentSession<TestMessage>({
      platform: "codex",
      environmentId: "env-1",
      tabId: "tab-1",
      isActive: true,
      enabled: true,
      initialProviderSessionId: "session-1",
    });
    const connection = session.projection?.connection;
    const { sessionStateAvailability, send } = session;
    useEffect(() => {
      if (heldPrompt && connection === "connected" && sessionStateAvailability === "current") {
        void send(heldPrompt);
      }
    }, [connection, send, sessionStateAvailability]);
    return session;
  });
}

beforeEach(() => {
  settleAdopt = null;
  transcriptGate = null;
  events.length = 0;
  resetNativeAgentSyncCapabilityForTests();
  getNativeAgentTranscriptUpdateMock.mockClear();
  getNativeAgentSessionStateUpdateMock.mockClear();
  adoptNativeAgentSessionMock.mockClear();
  dispatchNativeAgentIntentMock.mockClear();
  appCommandStore(paneLayoutStore).setState({
    environments: new Map(),
    hydration: new Map(),
    activeEnvironmentId: null,
  });
  appCommandStore(nativeAgentProjectionStore).getState().reset();
  installFakeReadCoordinator();
});

afterEach(() => {
  cleanup();
  resetReadCoordinatorForTests();
  appCommandStore(nativeAgentProjectionStore).getState().reset();
});

describe("a saved session's first open with nothing cached", () => {
  test("issues the transcript read before the adopt resolves", async () => {
    const { result } = renderSavedSessionTab();
    await waitFor(() => expect(adoptNativeAgentSessionMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(getNativeAgentTranscriptUpdateMock).toHaveBeenCalledTimes(1));
    expect(events).not.toContain("adopt-resolved");

    await act(async () => settleAdopt!.resolve());
    await waitFor(() =>
      expect(result.current.projection?.messages).toEqual([{ id: "m1", text: "hello" }]),
    );
    // The early read answered for the adopted session: no second read follows.
    expect(getNativeAgentTranscriptUpdateMock).toHaveBeenCalledTimes(1);
    expect(result.current.runtimeError).toBeNull();
  });

  test("adoption gates state reads and held sends even when the transcript has answered", async () => {
    const { result } = renderSavedSessionTab("held prompt");
    await waitFor(() => expect(events).toContain("transcript-answered"));
    expect(result.current.projection).toBeNull();
    await act(async () => {
      await result.current.refresh({ manual: true });
    });
    expect(getNativeAgentSessionStateUpdateMock).not.toHaveBeenCalled();
    expect(dispatchNativeAgentIntentMock).not.toHaveBeenCalled();
    await act(async () => settleAdopt!.resolve());
    await waitFor(() => expect(dispatchNativeAgentIntentMock).toHaveBeenCalledTimes(1));
  });

  test("a failed adopt installs neither staged rows nor state and never sends a held prompt", async () => {
    const { result } = renderSavedSessionTab("held prompt");
    await waitFor(() => expect(events).toContain("transcript-answered"));
    expect(settleAdopt).not.toBeNull();

    await act(async () => settleAdopt!.reject(new Error("Bridge unavailable")));
    await waitFor(() => expect(result.current.runtimeError).toBe("Bridge unavailable"));
    expect(result.current.projection).toBeNull();
    expect(result.current.transcriptAvailability).toBe("unavailable");
    expect(getNativeAgentSessionStateUpdateMock).not.toHaveBeenCalled();
    expect(dispatchNativeAgentIntentMock).not.toHaveBeenCalled();
  });

  for (const status of ["missing", "rejected"] as const) {
    test(`retries a ${status} early transcript after adoption`, async () => {
      getNativeAgentTranscriptUpdateMock.mockImplementationOnce(async () => {
        events.push("transcript-answered");
        if (status === "rejected") throw new Error("transcript unavailable");
        return { viewVersion: 1, status: "missing" };
      });
      const { result } = renderSavedSessionTab();
      await waitFor(() => expect(events).toContain("transcript-answered"));
      await act(async () => settleAdopt!.resolve());
      await waitFor(() =>
        expect(result.current.projection?.messages).toEqual([{ id: "m1", text: "hello" }]),
      );
      expect(getNativeAgentTranscriptUpdateMock).toHaveBeenCalledTimes(2);
      expect(getNativeAgentSessionStateUpdateMock).toHaveBeenCalledTimes(1);
    });
  }

  test("an early read that answers after a failed adopt installs nothing", async () => {
    let release!: () => void;
    transcriptGate = new Promise((resolve) => {
      release = resolve;
    });
    const { result } = renderSavedSessionTab();
    await waitFor(() => expect(getNativeAgentTranscriptUpdateMock).toHaveBeenCalledTimes(1));

    await act(async () => settleAdopt!.reject(new Error("Bridge unavailable")));
    await waitFor(() => expect(result.current.runtimeError).toBe("Bridge unavailable"));
    await act(async () => {
      release();
      await Promise.resolve();
    });
    expect(events).toContain("transcript-answered");
    expect(result.current.projection).toBeNull();
    expect(result.current.runtimeError).toBe("Bridge unavailable");
  });
});
