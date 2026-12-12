/**
 * Lean live-update parts (network-bytes 2006, 2009): a round over held views
 * asks for them, expands them against what it held, and falls back to a
 * snapshot when a lean delta does not line up. A backend that ignores the
 * request (answers whole) is read as before.
 */
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, waitFor } from "@testing-library/react";
import { renderHookInAppCommandScope } from "@/test/render-in-node-scope";
import type { NativeAgentLeanLiveUpdate } from "@orkestrator/protocol/native-agent-lean-update";
import type {
  NativeAgentDiscoveryUpdate,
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
  platform: "claude",
  logicalSessionKey: "env-env-1:tab-1",
  providerSessionId: "session-1",
  sourceGeneration: "generation-1",
};

let phase: "idle" | "running" = "running";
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
const stateSnapshot = (): NativeAgentSessionStateUpdate => ({
  viewVersion: 1,
  status: "snapshot",
  token: `state-${phase}`,
  value: {
    identity,
    connection: "connected",
    turn: { phase },
    interactions: [],
    composerControls: [],
    capabilities: nativeAgentCapabilities("claude"),
    notices: [],
  },
});
const transcriptUnchanged: NativeAgentTranscriptUpdate<TestMessage> = {
  viewVersion: 1,
  status: "unchanged",
  token: "transcript-1",
  identity,
};
const stateUnchanged = (): NativeAgentSessionStateUpdate => ({
  viewVersion: 1,
  status: "unchanged",
  token: `state-${phase}`,
  identity,
});
const discoveryReady = (
  availability: "ready" | "loading" = "ready",
): NativeAgentDiscoveryUpdate => ({
  viewVersion: 1,
  status: "snapshot",
  token: `discovery-${availability}`,
  value: {
    identity,
    sections: { models: { availability, value: [], revision: 1 } },
  },
});

const getNativeAgentTranscriptUpdateMock = mock(
  async (input: { knownToken?: string }): Promise<NativeAgentTranscriptUpdate<TestMessage>> =>
    input.knownToken ? transcriptUnchanged : transcriptSnapshot(),
);
const getNativeAgentSessionStateUpdateMock = mock(
  async (input: { knownToken?: string }): Promise<NativeAgentSessionStateUpdate> =>
    input.knownToken === `state-${phase}` ? stateUnchanged() : stateSnapshot(),
);
const getNativeAgentDiscoveryUpdateMock = mock(
  async (_input: { knownToken?: string; forceSnapshot?: boolean }) =>
    discoveryReady() as NativeAgentDiscoveryUpdate,
);
const getNativeAgentLiveUpdateMock = mock(
  async (input: {
    transcriptToken?: string;
    stateToken?: string;
    leanVersion?: number;
  }): Promise<NativeAgentLeanLiveUpdate<TestMessage>> => ({
    viewVersion: 1,
    transcript: input.transcriptToken ? transcriptUnchanged : transcriptSnapshot(),
    state: input.stateToken === `state-${phase}` ? stateUnchanged() : stateSnapshot(),
  }),
);

mock.module("@/lib/backend", () => ({
  ...realBackendSnapshot,
  getNativeAgentSyncCapabilities: async () => ({
    historyPagingVersions: [1],
    progressiveViewVersions: [1],
  }),
  getNativeAgentTranscriptUpdate: getNativeAgentTranscriptUpdateMock,
  getNativeAgentSessionStateUpdate: getNativeAgentSessionStateUpdateMock,
  getNativeAgentDiscoveryUpdate: getNativeAgentDiscoveryUpdateMock,
  getNativeAgentLiveUpdate: getNativeAgentLiveUpdateMock,
  ensureNativeAgentSession: async () => ({
    providerSessionId: "session-1",
    logicalSessionKey: "env-env-1:tab-1",
    environmentId: "env-1",
    agent: "claude",
  }),
  adoptNativeAgentSession: async () => ({}),
}));

const { useNativeAgentSession, resetNativeAgentSyncCapabilityForTests } =
  await import("./useNativeAgentSession");
const { resetResourceSync } = await import("@/lib/resource-sync");
const { resetReadCoordinatorForTests } = await import("@/lib/read-coordinator");
const { installFakeReadCoordinator } = await import("@/lib/testing/read-coordinator");

afterAll(() => {
  resetNativeAgentSyncCapabilityForTests();
  mock.module("@/lib/backend", () => realBackendSnapshot);
});

const discoveryReads = () => getNativeAgentDiscoveryUpdateMock.mock.calls.length;
const stateReads = () => getNativeAgentSessionStateUpdateMock.mock.calls.length;
const transcriptReads = () => getNativeAgentTranscriptUpdateMock.mock.calls.length;
const liveReads = () => getNativeAgentLiveUpdateMock.mock.calls.length;
const realTick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function settledSession() {
  const view = renderHookInAppCommandScope(() =>
    useNativeAgentSession<TestMessage>({
      platform: "claude",
      environmentId: "env-1",
      tabId: "tab-1",
      isActive: true,
      enabled: true,
    }),
  );
  await waitFor(() => expect(view.result.current.sessionStateAvailability).toBe("current"));
  await waitFor(() => expect(view.result.current.isRefreshing).toBe(false));
  await waitFor(() => expect(discoveryReads()).toBeGreaterThan(0));
  await act(() => realTick(0));
  return view;
}

beforeEach(() => {
  phase = "running";
  resetNativeAgentSyncCapabilityForTests();
  getNativeAgentTranscriptUpdateMock.mockClear();
  getNativeAgentSessionStateUpdateMock.mockClear();
  getNativeAgentDiscoveryUpdateMock.mockClear();
  getNativeAgentLiveUpdateMock.mockClear();
  getNativeAgentLiveUpdateMock.mockImplementation(async (input) => ({
    viewVersion: 1,
    transcript: input.transcriptToken ? transcriptUnchanged : transcriptSnapshot(),
    state: input.stateToken === `state-${phase}` ? stateUnchanged() : stateSnapshot(),
  }));
  appCommandStore(paneLayoutStore).setState({
    environments: new Map(),
    hydration: new Map(),
    activeEnvironmentId: null,
  });
  appCommandStore(nativeAgentProjectionStore).getState().reset();
});

afterEach(() => {
  cleanup();
  resetReadCoordinatorForTests();
  resetResourceSync();
  appCommandStore(nativeAgentProjectionStore).getState().reset();
});

const lean = { viewVersion: 1, status: "unchanged", lean: 1 } as const;
const liveCalls = () => getNativeAgentLiveUpdateMock.mock.calls.map(([input]) => input);

describe("lean live-update parts", () => {
  test("a round over held views asks for lean parts, and lean unchanged keeps the view", async () => {
    const { clock } = installFakeReadCoordinator();
    const view = await settledSession();
    getNativeAgentLiveUpdateMock.mockImplementation(async () => ({
      viewVersion: 1,
      transcript: lean,
      state: lean,
    }));
    const beforeTranscript = transcriptReads();
    const beforeState = stateReads();

    await act(() => clock.advance(500));
    await waitFor(() => expect(liveReads()).toBe(1));
    await act(() => realTick(0));
    await act(() => clock.advance(500));
    await waitFor(() => expect(liveReads()).toBe(2));
    await act(() => realTick(0));

    expect(liveCalls().at(-1)).toMatchObject({
      transcriptToken: "transcript-1",
      stateToken: "state-running",
      leanVersion: 1,
    });
    // The lean answers stood for the tokens sent: nothing was read again.
    expect(transcriptReads()).toBe(beforeTranscript);
    expect(stateReads()).toBe(beforeState);
    expect(view.result.current.projection?.messages.map((message) => message.id)).toEqual(["m1"]);
    expect(view.result.current.sessionStateAvailability).toBe("current");
  });

  test("a lean delta with a splice adds the row it names", async () => {
    const { clock } = installFakeReadCoordinator();
    const view = await settledSession();
    getNativeAgentLiveUpdateMock.mockImplementationOnce(async () => ({
      viewVersion: 1,
      transcript: {
        viewVersion: 1,
        status: "delta",
        lean: 1,
        token: "transcript-2",
        delta: {
          messageUpserts: [{ id: "m2", text: "world" }],
          liveMessageSplice: { baseLength: 1, drop: 0, append: ["m2"] },
        },
      },
      state: lean,
    }));
    const beforeTranscript = transcriptReads();

    await act(() => clock.advance(500));
    await waitFor(() =>
      expect(view.result.current.projection?.messages.map((message) => message.id)).toEqual([
        "m1",
        "m2",
      ]),
    );
    expect(transcriptReads()).toBe(beforeTranscript);
    // The next round sends the delta's token.
    await act(() => realTick(0));
    await act(() => clock.advance(500));
    await waitFor(() => expect(liveReads()).toBe(2));
    expect(liveCalls().at(-1)).toMatchObject({ transcriptToken: "transcript-2", leanVersion: 1 });
  });

  test("a splice whose base length differs is refused and a snapshot is read", async () => {
    const { clock } = installFakeReadCoordinator();
    const view = await settledSession();
    getNativeAgentLiveUpdateMock.mockImplementationOnce(async () => ({
      viewVersion: 1,
      transcript: {
        viewVersion: 1,
        status: "delta",
        lean: 1,
        token: "transcript-2",
        delta: {
          messageUpserts: [{ id: "m2", text: "world" }],
          liveMessageSplice: { baseLength: 5, drop: 0, append: ["m2"] },
        },
      },
      state: lean,
    }));
    const beforeTranscript = transcriptReads();

    await act(() => clock.advance(500));
    await waitFor(() => expect(transcriptReads()).toBe(beforeTranscript + 1));
    expect(getNativeAgentTranscriptUpdateMock.mock.calls.at(-1)?.[0]).toMatchObject({
      forceSnapshot: true,
    });
    await waitFor(() =>
      expect(view.result.current.projection?.messages.map((message) => message.id)).toEqual(["m1"]),
    );
  });

  test("a backend that ignores the request answers whole, which still applies", async () => {
    const { clock } = installFakeReadCoordinator();
    const view = await settledSession();
    phase = "idle";
    await act(() => clock.advance(500));
    await waitFor(() => expect(view.result.current.projection?.turn.phase).toBe("idle"));
    expect(liveCalls().at(-1)).toMatchObject({ leanVersion: 1 });
    expect(view.result.current.sessionStateAvailability).toBe("current");
  });

  test("a lean state delta changes the field it names (2010)", async () => {
    const { clock } = installFakeReadCoordinator();
    const view = await settledSession();
    getNativeAgentLiveUpdateMock.mockImplementationOnce(async () => ({
      viewVersion: 1,
      transcript: lean,
      state: {
        viewVersion: 1,
        status: "delta",
        lean: 1,
        token: "state-idle",
        set: { turn: { phase: "idle" } },
      },
    }));
    const beforeState = stateReads();

    await act(() => clock.advance(500));
    await waitFor(() => expect(view.result.current.projection?.turn.phase).toBe("idle"));
    expect(stateReads()).toBe(beforeState);
    expect(view.result.current.sessionStateAvailability).toBe("current");
  });

  test("a remount needs a backend transcript view as well as whole state before negotiating lean", async () => {
    const { clock } = installFakeReadCoordinator();
    const first = await settledSession();
    first.unmount();
    getNativeAgentSessionStateUpdateMock.mockClear();
    getNativeAgentLiveUpdateMock.mockClear();

    await settledSession();
    expect(stateReads()).toBeGreaterThan(0);
    expect(getNativeAgentSessionStateUpdateMock.mock.calls[0]?.[0].knownToken).toBeUndefined();
    expect(liveCalls().every((input) => input.leanVersion === undefined)).toBe(true);
    await act(() => clock.advance(500));
    await waitFor(() => expect(liveReads()).toBeGreaterThan(0));
    expect(liveCalls().at(-1)).toMatchObject({
      transcriptToken: "transcript-1",
      stateToken: "state-running",
    });
    expect(liveCalls().at(-1)?.leanVersion).toBeUndefined();

    getNativeAgentLiveUpdateMock.mockImplementationOnce(async () => ({
      viewVersion: 1,
      transcript: transcriptSnapshot(),
      state: stateUnchanged(),
    }));
    const afterUnchanged = liveReads();
    await act(() => realTick(0));
    await act(() => clock.advance(500));
    await waitFor(() => expect(liveReads()).toBe(afterUnchanged + 1));
    expect(liveCalls().at(-1)?.leanVersion).toBeUndefined();

    await act(() => realTick(0));
    await act(() => clock.advance(500));
    await waitFor(() => expect(liveReads()).toBe(afterUnchanged + 2));
    expect(liveCalls().at(-1)).toMatchObject({ leanVersion: 1 });
  });
});
