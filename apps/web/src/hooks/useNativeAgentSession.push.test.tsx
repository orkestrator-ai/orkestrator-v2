/**
 * The native session view over push (docs/architecture/push-events.md): while
 * its subscription is healthy the view reads when a frame names its session
 * and otherwise only on the 30 s recovery poll; when push is unavailable or
 * the stream drops it keeps its old cadence.
 */
import { afterAll, afterEach, beforeEach, describe, expect, mock, test, type Mock } from "bun:test";
import { act, cleanup, waitFor } from "@testing-library/react";
import { renderHookInAppCommandScope } from "@/test/render-in-node-scope";
import type {
  NativeAgentDiscoveryUpdate,
  NativeAgentMessagePage,
  NativeAgentSessionStateUpdate,
  NativeAgentTranscriptUpdate,
  NativeAgentTranscriptView,
  NativeAgentViewIdentity,
} from "@orkestrator/protocol/native-agent";
import {
  NATIVE_AGENT_READ_OVERLOADED,
  nativeAgentCapabilities,
} from "@orkestrator/protocol/native-agent";
import {
  PUSH_CHANGED_EVENT,
  PUSH_RECOVERY_POLL_MS,
  PUSH_RESYNC_EVENT,
  PUSH_STREAM_STATE_EVENT,
  type PushSetSubscriptionsArgs,
  type PushSetSubscriptionsResult,
} from "@orkestrator/protocol/push-events";
import { PUSH_INLINE_ALIGN_MS } from "@orkestrator/protocol/push-inline-transcript";
import { setDataSavingChosen } from "@/lib/link-quality";
import { NATIVE_AGENT_ACTIVITY_EVENT } from "@orkestrator/protocol/native-agent-observation";
import * as realBackend from "@/lib/backend";
import * as events from "@/lib/native/events";
import { nativeAgentProjectionStore } from "@/stores/nativeAgentProjectionStore";
import { paneLayoutStore } from "@/stores/paneLayoutStore";
import { appCommandStore } from "@/test/app-command-store";

interface TestMessage {
  id: string;
  text: string;
}

const realBackendSnapshot = { ...realBackend };
const STREAM = "stream-aaaaaaaaaaaaaaaa";
const SESSION_KEY = "env-env-1:tab-1";
const PUSH_KEY = `env-1/claude/${SESSION_KEY}`;

const identity = (): NativeAgentViewIdentity => ({
  backendInstanceId: "backend-1",
  environmentId: "env-1",
  platform: "claude",
  logicalSessionKey: SESSION_KEY,
  providerSessionId: "session-1",
  sourceGeneration: "generation-1",
});

const getNativeAgentSessionStateUpdateMock = mock(
  async (): Promise<NativeAgentSessionStateUpdate> => ({
    viewVersion: 1,
    status: "snapshot",
    token: "state-running",
    value: {
      identity: identity(),
      connection: "connected",
      turn: { phase: "running" },
      interactions: [],
      composerControls: [],
      capabilities: nativeAgentCapabilities("claude"),
      notices: [],
    },
  }),
);

const setPushSubscriptionsMock = mock(
  async (args: PushSetSubscriptionsArgs): Promise<PushSetSubscriptionsResult> => ({
    status: "applied",
    setRevision: args.setRevision,
    seqBase: 0,
    subscriptions: args.subscriptions.map(({ topic, key }) => ({
      topic,
      key,
      status: "ok" as const,
      generation: "g1",
      revision: 0,
    })),
  }),
);

let transcriptVersion = 1;
let transcriptReads = 0;
let transcriptGate: Promise<void> | null = null;
/** Whether a read that names the current token is answered `unchanged`. */
let answersUnchanged = false;
let lastTranscriptAnswer: string | null = null;
/** What the transcript shows besides its default single message. */
let transcriptExtras: Partial<NativeAgentTranscriptView<TestMessage>> = {};
let messagePages: Array<() => Promise<NativeAgentMessagePage<TestMessage>>> = [];
let messagePageReads = 0;
let discoveryAvailability: "ready" | "stale" = "ready";
const getNativeAgentDiscoveryUpdate = mock(async (): Promise<NativeAgentDiscoveryUpdate> => ({
  viewVersion: 1,
  status: "snapshot",
  token: `catalog-${discoveryAvailability}`,
  value: {
    identity: identity(),
    sections: { commands: { availability: discoveryAvailability, revision: 1, value: [] } },
  },
}));

mock.module("@/lib/backend", () => ({
  ...realBackendSnapshot,
  getNativeAgentSyncCapabilities: async () => ({
    historyPagingVersions: [1],
    progressiveViewVersions: [1],
  }),
  getNativeAgentTranscriptUpdate: async (input: {
    knownToken?: string;
    forceSnapshot?: boolean;
  }): Promise<NativeAgentTranscriptUpdate<TestMessage>> => {
    transcriptReads++;
    // The answer describes the transcript when the read was sent.
    const version = transcriptVersion;
    if (transcriptGate) await transcriptGate;
    const token = `transcript-${version}`;
    if (answersUnchanged && input.knownToken === token && !input.forceSnapshot) {
      lastTranscriptAnswer = "unchanged";
      return { viewVersion: 1, status: "unchanged", token, identity: identity() };
    }
    lastTranscriptAnswer = "snapshot";
    return {
      viewVersion: 1,
      status: "snapshot",
      token,
      value: {
        identity: identity(),
        freshness: "current",
        messages: [{ id: "m1", text: "hello" + version }],
        historyEpoch: "epoch-1",
        historyComplete: true,
        ...transcriptExtras,
      },
    };
  },
  getNativeAgentMessagePage: async () => {
    messagePageReads++;
    const next = messagePages.shift();
    if (!next) throw new Error("No scripted message page remained");
    return next();
  },
  getNativeAgentSessionStateUpdate: getNativeAgentSessionStateUpdateMock,
  getNativeAgentDiscoveryUpdate,
  ensureNativeAgentSession: async () => ({
    providerSessionId: "session-1",
    logicalSessionKey: SESSION_KEY,
    environmentId: "env-1",
    agent: "claude",
  }),
  adoptNativeAgentSession: async () => ({}),
  setPushSubscriptions: setPushSubscriptionsMock,
}));

const { useNativeAgentSession, resetNativeAgentSyncCapabilityForTests } =
  await import("./useNativeAgentSession");
const { resetResourceSync } = await import("@/lib/resource-sync");
const { resetReadCoordinatorForTests } = await import("@/lib/read-coordinator");
const { installFakeReadCoordinator } = await import("@/lib/testing/read-coordinator");
const { resetNativeObservationEventsForTests } = await import("@/lib/native-observation-events");
const { pushClientFor, pushDiagnostics, resetPushSubscriptionsForTests } =
  await import("@/lib/push/push-subscriptions");

const listenMock = events.listen as unknown as Mock<
  (event: string, handler: (event: { payload: unknown }) => unknown) => Promise<() => void>
>;
const handlers = new Map<string, (event: { payload: unknown }) => unknown>();

function emit(event: string, payload: unknown): void {
  const handler = handlers.get(event);
  if (!handler) throw new Error(`no listener for ${event}`);
  handler({ payload });
}

afterAll(() => {
  resetNativeAgentSyncCapabilityForTests();
  resetNativeObservationEventsForTests();
  resetPushSubscriptionsForTests();
  listenMock.mockImplementation(() => Promise.resolve(() => {}));
  mock.module("@/lib/backend", () => realBackendSnapshot);
});

const stateReads = () => getNativeAgentSessionStateUpdateMock.mock.calls.length;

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
  return view;
}

async function connectPush(versions = [1]): Promise<void> {
  await waitFor(() => expect(handlers.has(PUSH_STREAM_STATE_EVENT)).toBe(true));
  await act(async () => {
    emit(PUSH_STREAM_STATE_EVENT, {
      state: "connected",
      offer: { versions, streamId: STREAM },
    });
  });
  await waitFor(() => expect(pushClientFor().isHealthy("native-session", PUSH_KEY)).toBe(true));
}

/** An activity announcement for this view's session (a question parking the turn). */
const announcement = () => ({
  environment_id: "env-1",
  agent: "claude",
  logical_session_key: SESSION_KEY,
  state: "waiting",
});

beforeEach(() => {
  transcriptVersion = 1;
  transcriptReads = 0;
  transcriptGate = null;
  answersUnchanged = false;
  lastTranscriptAnswer = null;
  transcriptExtras = {};
  messagePages = [];
  messagePageReads = 0;
  handlers.clear();
  listenMock.mockImplementation((event, handler) => {
    handlers.set(event, handler);
    return Promise.resolve(() => {
      if (handlers.get(event) === handler) handlers.delete(event);
    });
  });
  resetNativeAgentSyncCapabilityForTests();
  resetNativeObservationEventsForTests();
  resetPushSubscriptionsForTests();
  getNativeAgentSessionStateUpdateMock.mockClear();
  setPushSubscriptionsMock.mockClear();
  discoveryAvailability = "ready";
  getNativeAgentDiscoveryUpdate.mockClear();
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
  resetNativeObservationEventsForTests();
  resetPushSubscriptionsForTests();
  appCommandStore(nativeAgentProjectionStore).getState().reset();
});

describe("useNativeAgentSession over push", () => {
  test("subscribes its session while active", async () => {
    installFakeReadCoordinator();
    await settledSession();
    await connectPush();
    expect(setPushSubscriptionsMock.mock.calls.at(-1)?.[0]).toEqual({
      streamId: STREAM,
      setRevision: 1,
      subscriptions: [{ topic: "native-session", key: PUSH_KEY }],
    });
  });

  test("a healthy running view reads on frames and otherwise only on the recovery poll", async () => {
    const { clock } = installFakeReadCoordinator();
    await settledSession();
    await connectPush();
    // The subscription's first answer reads once (it covers the mount read's race).
    await act(() => clock.advance(10));
    const afterSubscribe = stateReads();

    // A quiet running turn: no reads at the old 500 ms cadence.
    await act(() => clock.advance(10_000));
    expect(stateReads()).toBe(afterSubscribe);

    transcriptVersion++;
    // A frame for this session reads at once.
    await act(async () => {
      emit(PUSH_CHANGED_EVENT, {
        seq: 1,
        changes: [
          {
            topic: "native-session",
            key: PUSH_KEY,
            generation: "g1",
            revision: 1,
            parts: ["state"],
          },
        ],
      });
    });
    await act(() => clock.advance(1));
    await waitFor(() => expect(stateReads()).toBe(afterSubscribe + 1));

    await waitFor(() => expect(pushDiagnostics()?.transcriptPush).toBe(1));
    // Another session's frame does not.
    await act(async () => {
      emit(PUSH_CHANGED_EVENT, {
        seq: 2,
        changes: [
          {
            topic: "native-session",
            key: "env-1/claude/other",
            generation: "g1",
            revision: 1,
            parts: [],
          },
        ],
      });
    });
    await act(() => clock.advance(100));
    expect(stateReads()).toBe(afterSubscribe + 1);

    transcriptVersion++;
    // The recovery poll still runs, at its own slow cadence.
    await act(() => clock.advance(PUSH_RECOVERY_POLL_MS));
    await waitFor(() => expect(stateReads()).toBeGreaterThanOrEqual(afterSubscribe + 2));
    expect(stateReads()).toBeLessThanOrEqual(afterSubscribe + 3);
    await waitFor(() => expect(pushDiagnostics()?.transcriptBackstop).toBe(1));
    expect(pushDiagnostics()?.transcriptPush).toBe(1);
  });

  test("while healthy an activity announcement reads once, through its push frame", async () => {
    const { clock } = installFakeReadCoordinator();
    await settledSession();
    await connectPush();
    await act(() => clock.advance(10));
    const before = stateReads();

    // The announcement alone reads nothing: the backend's observer wakes on it.
    await act(async () => emit(NATIVE_AGENT_ACTIVITY_EVENT, announcement()));
    await act(() => clock.advance(100));
    expect(stateReads()).toBe(before);

    // The frame the observer sends for the change is the one read.
    await act(async () => {
      emit(PUSH_CHANGED_EVENT, {
        seq: 1,
        changes: [
          {
            topic: "native-session",
            key: PUSH_KEY,
            generation: "g1",
            revision: 1,
            parts: ["state"],
          },
        ],
      });
    });
    await act(() => clock.advance(1));
    await waitFor(() => expect(stateReads()).toBe(before + 1));
    await act(() => clock.advance(100));
    expect(stateReads()).toBe(before + 1);
  });

  test("without a healthy subscription an activity announcement still reads at once", async () => {
    const { clock } = installFakeReadCoordinator();
    await settledSession();
    await waitFor(() => expect(handlers.has(PUSH_STREAM_STATE_EVENT)).toBe(true));
    await act(async () => emit(PUSH_STREAM_STATE_EVENT, { state: "connected", offer: null }));
    // Align with the old 500 ms cadence, so the next poll is a whole interval away.
    const polled = stateReads();
    await act(() => clock.advance(500));
    await waitFor(() => expect(stateReads()).toBeGreaterThan(polled));
    const before = stateReads();
    await act(async () => emit(NATIVE_AGENT_ACTIVITY_EVENT, announcement()));
    await act(() => clock.advance(1));
    await waitFor(() => expect(stateReads()).toBe(before + 1));
  });

  test("a stale discovery section retries during quiet healthy push", async () => {
    const { clock } = installFakeReadCoordinator();
    discoveryAvailability = "stale";
    await settledSession();
    await connectPush();
    await act(() => clock.advance(10));
    const reads = getNativeAgentDiscoveryUpdate.mock.calls.length;
    discoveryAvailability = "ready";
    await act(async () => {
      // The hook schedules the discovery deadline independently of coordinator time.
      await Bun.sleep(2_100);
    });
    await act(() => clock.advance(10));
    await waitFor(() =>
      expect(getNativeAgentDiscoveryUpdate.mock.calls.length).toBeGreaterThan(reads),
    );
    expect(pushClientFor().isHealthy("native-session", PUSH_KEY)).toBe(true);
  });

  test("a missed frame marks the view recovering, and a new producer snapshot clears it", async () => {
    const { clock } = installFakeReadCoordinator();
    const view = await settledSession();
    await connectPush();
    await act(() => clock.advance(10));
    const before = stateReads();
    await act(async () => {
      emit(PUSH_RESYNC_EVENT, { seq: 12, reason: "topic-reset", topics: "all" });
      emit(PUSH_STREAM_STATE_EVENT, { state: "disconnected" });
    });
    expect(view.result.current.pushRecovering).toBe(true);
    expect(view.result.current.projection?.turn.phase).toBe("running");
    await act(async () => {
      emit(PUSH_STREAM_STATE_EVENT, {
        state: "connected",
        offer: { versions: [1], streamId: "stream-bbbbbbbbbbbbbbbb" },
      });
    });
    await waitFor(() => expect(view.result.current.pushRecovering).toBe(false));
    await act(() => clock.advance(10));
    await waitFor(() => expect(stateReads()).toBeGreaterThan(before));
    expect(view.result.current.projection?.turn.phase).toBe("running");
  });

  test("a dropped stream returns the view to its old cadence until push is healthy again", async () => {
    const { clock } = installFakeReadCoordinator();
    await settledSession();
    await connectPush();
    await act(() => clock.advance(10));
    await act(async () => emit(PUSH_STREAM_STATE_EVENT, { state: "disconnected" }));
    expect(pushClientFor().isHealthy("native-session", PUSH_KEY)).toBe(false);
    const before = stateReads();
    await act(() => clock.advance(1_000));
    await waitFor(() => expect(stateReads()).toBeGreaterThan(before));
    expect(pushDiagnostics()?.state).toBe("recovering");
  });

  test("a node without push leaves the old cadence in place", async () => {
    const { clock } = installFakeReadCoordinator();
    await settledSession();
    await waitFor(() => expect(handlers.has(PUSH_STREAM_STATE_EVENT)).toBe(true));
    await act(async () => emit(PUSH_STREAM_STATE_EVENT, { state: "connected", offer: null }));
    expect(setPushSubscriptionsMock).not.toHaveBeenCalled();
    const before = stateReads();
    await act(() => clock.advance(1_000));
    await waitFor(() => expect(stateReads()).toBeGreaterThan(before));
  });

  test("ordinary polling while push is unhealthy never counts as a missed push", async () => {
    const { clock } = installFakeReadCoordinator();
    await settledSession();
    await waitFor(() => expect(handlers.has(PUSH_STREAM_STATE_EVENT)).toBe(true));
    await act(async () => emit(PUSH_STREAM_STATE_EVENT, { state: "connected", offer: null }));
    for (let i = 0; i < 3; i++) {
      const before = transcriptReads;
      transcriptVersion++;
      await act(() => clock.advance(1_000));
      await waitFor(() => expect(transcriptReads).toBeGreaterThan(before));
    }
    // Each poll found a new transcript; none of it was a push that went missing.
    await act(() => clock.advance(1));
    expect(pushDiagnostics()?.transcriptBackstop ?? 0).toBe(0);
    expect(pushDiagnostics()?.transcriptPush ?? 0).toBe(0);
  });

  test("a frame deferred behind a read in flight is counted when its trailing read finds the change", async () => {
    const { clock } = installFakeReadCoordinator();
    const view = await settledSession();
    await connectPush();
    await act(() => clock.advance(10));
    // A manual refresh holds the read gate.
    const gate = Promise.withResolvers<void>();
    transcriptGate = gate.promise;
    const before = transcriptReads;
    let manual: Promise<unknown> | undefined;
    await act(async () => {
      manual = view.result.current.refresh({ manual: true });
    });
    await waitFor(() => expect(transcriptReads).toBe(before + 1));
    // The frame arrives while that read is in flight: its read is deferred.
    await act(async () => {
      emit(PUSH_CHANGED_EVENT, {
        seq: 1,
        changes: [
          {
            topic: "native-session",
            key: PUSH_KEY,
            generation: "g1",
            revision: 1,
            parts: ["transcript"],
          },
        ],
      });
    });
    await act(() => clock.advance(1));
    expect(transcriptReads).toBe(before + 1);
    // The held read answers unchanged; the trailing read finds the change.
    transcriptVersion++;
    transcriptGate = null;
    await act(async () => {
      gate.resolve();
      await manual;
    });
    await act(() => clock.advance(1));
    await waitFor(() => expect(pushDiagnostics()?.transcriptPush).toBe(1));
    expect(pushDiagnostics()?.transcriptBackstop).toBe(0);
  });

  test("a frame held by overload backoff records its latency only once a retry applies it", async () => {
    const { clock } = installFakeReadCoordinator();
    const view = await settledSession();
    await connectPush();
    await act(() => clock.advance(10));
    const frame = (seq: number) =>
      act(async () => {
        emit(PUSH_CHANGED_EVENT, {
          seq,
          changes: [
            {
              topic: "native-session",
              key: PUSH_KEY,
              generation: "g1",
              revision: seq,
              parts: ["state"],
            },
          ],
        });
      });
    const samples = () => pushDiagnostics()?.observationSamples ?? 0;
    const baseline = samples();
    const before = stateReads();

    // The frame's read is refused as overloaded: nothing applied, no sample.
    getNativeAgentSessionStateUpdateMock.mockImplementationOnce(async () => ({
      viewVersion: 1,
      status: "unavailable",
      retryable: true,
      error: NATIVE_AGENT_READ_OVERLOADED,
    }));
    await frame(1);
    await act(() => clock.advance(1));
    await waitFor(() =>
      expect(view.result.current.sessionStateError).toBe(NATIVE_AGENT_READ_OVERLOADED),
    );
    expect(stateReads()).toBe(before + 1);
    expect(samples()).toBe(baseline);

    // A frame during the backoff reads nothing and records nothing.
    await frame(2);
    await act(() => clock.advance(1));
    expect(stateReads()).toBe(before + 1);
    expect(samples()).toBe(baseline);

    // The retry applies the change and records one sample spanning the wait.
    await act(() => Bun.sleep(550));
    await act(() => clock.advance(1));
    await waitFor(() => expect(view.result.current.sessionStateError).toBeNull());
    await waitFor(() => expect(samples()).toBe(baseline + 1));
    expect(pushDiagnostics()?.maxObservationMs).toBeGreaterThanOrEqual(500);
  });

  test("unmounting releases the subscription", async () => {
    installFakeReadCoordinator();
    const view = await settledSession();
    await connectPush();
    view.unmount();
    await waitFor(() =>
      expect(setPushSubscriptionsMock.mock.calls.at(-1)?.[0].subscriptions).toEqual([]),
    );
  });
});

describe("transcript deltas in push frames", () => {
  let seq = 0;
  beforeEach(() => {
    seq = 0;
  });
  /** A frame carrying `delta`, from the view of version `from` to that of version `to`. */
  const deltaFrame = (
    from: number,
    to: number,
    delta: Record<string, unknown>,
    parts = ["transcript"],
  ) =>
    act(async () => {
      seq += 1;
      emit(PUSH_CHANGED_EVENT, {
        seq,
        changes: [
          {
            topic: "native-session",
            key: PUSH_KEY,
            generation: "g1",
            revision: seq,
            parts,
            transcript: {
              base: `transcript-${from}`,
              links: [
                {
                  token: `transcript-${to}`,
                  delta: { freshness: "current", ...delta },
                },
              ],
            },
          },
        ],
      });
    });
  /** A frame whose delta makes the message read "hello<to>" in the view of version `to`. */
  const inlineFrame = (from: number, to: number, parts?: string[]) =>
    deltaFrame(from, to, { messageUpserts: [{ id: "m1", text: `hello${to}` }] }, parts);
  async function openView() {
    const { clock } = installFakeReadCoordinator();
    const view = await settledSession();
    await connectPush([1, 2]);
    await act(() => clock.advance(10));
    await waitFor(() => expect(view.result.current.isRefreshing).toBe(false));
    const shown = () => (view.result.current.projection?.messages ?? []).map(({ text }) => text);
    return { clock, view, shown };
  }

  test("are applied to the view without a read, and the next read starts from them", async () => {
    const { clock, shown } = await openView();
    expect(setPushSubscriptionsMock.mock.calls.at(-1)?.[0].subscriptions).toEqual([
      { topic: "native-session", key: PUSH_KEY, inline: true },
    ]);
    const before = { transcript: transcriptReads, state: stateReads() };
    await inlineFrame(1, 2);
    expect(shown()).toEqual(["hello2"]);
    await inlineFrame(2, 3);
    expect(shown()).toEqual(["hello3"]);
    await act(() => clock.advance(5_000));
    expect({ transcript: transcriptReads, state: stateReads() }).toEqual(before);
    expect(pushDiagnostics()).toMatchObject({ inlineApplied: 2, inlineDiscarded: 0 });
    // A state change is still read.
    transcriptVersion = 3;
    await inlineFrame(3, 4, ["transcript", "state"]);
    transcriptVersion = 4;
    await act(() => clock.advance(1));
    await waitFor(() => expect(stateReads()).toBe(before.state + 1));
  });

  test("for another view are discarded, and a read brings the authoritative transcript", async () => {
    const { clock, shown } = await openView();
    const before = transcriptReads;
    transcriptVersion = 9;
    await inlineFrame(8, 9);
    await act(() => clock.advance(1));
    // Just after a read the view first waits for a frame that names what it holds.
    await waitFor(() => expect(shown()).toEqual(["hello9"]), {
      timeout: PUSH_INLINE_ALIGN_MS * 4,
    });
    expect(transcriptReads).toBe(before + 1);
    expect(pushDiagnostics()).toMatchObject({ inlineApplied: 0, inlineDiscarded: 1 });
  });

  test.each([
    // 10,000 bytes in 5,000 characters.
    ["the frame's own bound", "é".repeat(5_000)],
    ["everything the view can queue", "x".repeat(200 * 1024)],
  ])("over %s are an ordinary signal, read once", async (_name, text) => {
    const { clock, shown } = await openView();
    const before = transcriptReads;
    transcriptVersion = 2;
    await deltaFrame(1, 2, { messageUpserts: [{ id: "m1", text }] });
    await act(() => clock.advance(1));
    await waitFor(() => expect(shown()).toEqual(["hello2"]));
    await act(() => clock.advance(PUSH_INLINE_ALIGN_MS * 2));
    expect(transcriptReads).toBe(before + 1);
    expect(pushDiagnostics()).toMatchObject({ inlineChanges: 0, inlineApplied: 0 });
  });

  test("never apply to a view restored from the cache, only to the one a read replaces it with", async () => {
    const { clock, view: first } = await openView();
    first.unmount();
    answersUnchanged = true;
    const view = await settledSession();
    await waitFor(() => expect(pushClientFor().isHealthy("native-session", PUSH_KEY)).toBe(true));
    await act(() => clock.advance(10));
    await waitFor(() => expect(view.result.current.isRefreshing).toBe(false));
    const shown = () => (view.result.current.projection?.messages ?? []).map(({ text }) => text);
    // The backend confirmed the token, but its view was never sent to this mount.
    expect(lastTranscriptAnswer).toBe("unchanged");
    expect(shown()).toEqual(["hello1"]);

    transcriptVersion = 3;
    await inlineFrame(1, 2);
    expect(shown()).not.toEqual(["hello2"]);
    await act(() => clock.advance(1));
    await waitFor(() => expect(shown()).toEqual(["hello3"]));
    expect(lastTranscriptAnswer).toBe("snapshot");
    expect(pushDiagnostics()).toMatchObject({ inlineChanges: 1, inlineApplied: 0 });

    await inlineFrame(3, 4);
    await waitFor(() => expect(shown()).toEqual(["hello4"]));
    expect(pushDiagnostics()).toMatchObject({ inlineApplied: 1 });
  });

  test("revise the rows held with their view, but not a history page loaded since", async () => {
    transcriptExtras = {
      messages: [
        { id: "m3", text: "running" },
        { id: "m4", text: "body" },
      ],
      messageWindow: {
        limit: 2,
        truncated: true,
        truncationReason: "count",
        canLoadEarlier: true,
      },
      historyComplete: false,
      historyCursor: "cursor-before-m3",
    };
    const { view } = await openView();
    const page = (m1: string, ...more: TestMessage[]): NativeAgentMessagePage<TestMessage> => ({
      syncVersion: 1,
      messages: [{ id: "m1", text: m1 }, { id: "m2", text: "body" }, ...more],
      historyEpoch: "epoch-1",
      complete: true,
      truncated: false,
    });
    const reread = Promise.withResolvers<NativeAgentMessagePage<TestMessage>>();
    messagePages = [async () => page("completed"), () => reread.promise];
    await act(async () => {
      await view.result.current.loadEarlierMessages();
    });
    const rows = () =>
      (view.result.current.projection?.messages ?? []).map(({ id, text }) => `${id} ${text}`);
    expect(rows()).toEqual(["m1 completed", "m2 body", "m3 running", "m4 body"]);

    // m3 leaves the live tail. The copy of m1 is older than the page's.
    try {
      await deltaFrame(1, 2, {
        messageUpserts: [{ id: "m5", text: "body" }],
        liveMessageIds: ["m4", "m5"],
        revisedMessages: [
          { id: "m1", text: "running" },
          { id: "m3", text: "completed" },
        ],
      });
      expect(rows()).toEqual(["m1 completed", "m2 body", "m3 completed", "m4 body", "m5 body"]);
      expect(pushDiagnostics()).toMatchObject({ inlineApplied: 1, inlineDiscarded: 0 });
      // The two copies conflict, so the history is read again.
      await waitFor(() => expect(messagePageReads).toBe(2));
    } finally {
      await act(async () => reread.resolve(page("confirmed", { id: "m3", text: "completed" })));
    }
    await waitFor(() => expect(rows()[0]).toBe("m1 confirmed"));
  });

  test("wait for a read in flight, whose older answer never takes text back", async () => {
    const { clock, view, shown } = await openView();
    let release!: () => void;
    transcriptGate = new Promise((resolve) => (release = resolve));
    transcriptVersion = 2;
    const seen: string[][] = [];
    const note = () => {
      if (JSON.stringify(seen.at(-1)) !== JSON.stringify(shown())) seen.push(shown());
    };
    note();
    const readsBefore = transcriptReads;
    await act(async () => {
      void view.result.current.refresh();
    });
    await waitFor(() => expect(transcriptReads).toBe(readsBefore + 1));
    await inlineFrame(1, 2);
    await inlineFrame(2, 3);
    await inlineFrame(3, 4);
    note();
    expect(shown()).toEqual(["hello1"]);
    transcriptGate = null;
    await act(async () => release());
    await waitFor(() => {
      note();
      expect(shown()).toEqual(["hello4"]);
    });
    await act(() => clock.advance(2_000));
    note();
    expect(seen.map(([text]) => Number(text!.slice(5)))).toEqual(
      seen.map(([text]) => Number(text!.slice(5))).sort((a, b) => a - b),
    );
    expect(shown()).toEqual(["hello4"]);
    expect(transcriptReads).toBe(readsBefore + 1);
  });
});

describe("state changes carried by the push", () => {
  /** A backend that names the views a subscription starts from. */
  function namesViews(tokens: Record<string, string>): void {
    setPushSubscriptionsMock.mockImplementationOnce(async (args) => ({
      status: "applied",
      setRevision: args.setRevision,
      seqBase: 0,
      subscriptions: args.subscriptions.map(({ topic, key }) => ({
        topic,
        key,
        status: "ok" as const,
        generation: "g1",
        revision: 0,
        tokens,
      })),
    }));
  }
  const stateFrame = (seq: number, base: string, token: string, set: Record<string, unknown>) =>
    act(async () => {
      emit(PUSH_CHANGED_EVENT, {
        seq,
        changes: [
          {
            topic: "native-session",
            key: PUSH_KEY,
            generation: "g1",
            revision: seq,
            parts: ["state"],
            state: { base, links: [{ token, delta: { set, unset: [] } }] },
          },
        ],
      });
    });
  const totalReads = () => ({
    transcript: transcriptReads,
    state: stateReads(),
    discovery: getNativeAgentDiscoveryUpdate.mock.calls.length,
  });

  test("an opened view that already holds what the subscription names reads nothing again", async () => {
    const { clock } = installFakeReadCoordinator();
    await settledSession();
    const opened = totalReads();
    namesViews({ transcript: "transcript-1", state: "state-running" });
    await connectPush([1, 2, 3]);
    expect(setPushSubscriptionsMock.mock.calls.at(-1)?.[0].subscriptions).toEqual([
      { topic: "native-session", key: PUSH_KEY, inline: true, inlineState: true },
    ]);
    await act(() => clock.advance(5_000));
    expect(totalReads()).toEqual(opened);
  });

  test("an opened view behind what the subscription names reads", async () => {
    const { clock } = installFakeReadCoordinator();
    const view = await settledSession();
    const opened = totalReads();
    transcriptVersion = 2;
    namesViews({ transcript: "transcript-2", state: "state-running" });
    await connectPush([1, 2, 3]);
    await act(() => clock.advance(PUSH_INLINE_ALIGN_MS * 2));
    await waitFor(() =>
      expect(view.result.current.projection?.messages.map(({ text }) => text)).toEqual(["hello2"]),
    );
    // The catalogue did not move, so it is not read again.
    expect(totalReads().discovery).toBe(opened.discovery);
  });

  test("an error and a finished turn show from the frame, without a read, on a slow link too", async () => {
    for (const slow of [false, true]) {
      setDataSavingChosen(slow);
      try {
        const { clock } = installFakeReadCoordinator();
        const view = await settledSession();
        namesViews({ transcript: "transcript-1", state: "state-running" });
        await connectPush([1, 2, 3]);
        await act(() => clock.advance(10));
        const before = totalReads();
        await stateFrame(1, "state-running", "state-2", {
          notices: [{ id: "n1", kind: "error", message: "The turn failed" }],
        });
        expect(view.result.current.projection?.notices).toHaveLength(1);
        await stateFrame(2, "state-2", "state-3", { turn: { phase: "idle" } });
        expect(view.result.current.projection?.turn.phase).toBe("idle");
        expect(totalReads().transcript).toBe(before.transcript);
        expect(totalReads().state).toBe(before.state);
        view.unmount();
      } finally {
        setDataSavingChosen(false);
        cleanup();
        resetPushSubscriptionsForTests();
        resetReadCoordinatorForTests();
        appCommandStore(nativeAgentProjectionStore).getState().reset();
      }
    }
  });

  test("a decision shows while the transcript of the same read is still stalled", async () => {
    const { clock } = installFakeReadCoordinator();
    const view = await settledSession();
    namesViews({ transcript: "transcript-1", state: "state-running" });
    await connectPush([1, 2, 3]);
    await act(() => clock.advance(10));
    const before = totalReads();
    const gate = Promise.withResolvers<void>();
    transcriptGate = gate.promise;
    await act(async () => {
      void view.result.current.refresh();
    });
    await waitFor(() => expect(totalReads().state).toBe(before.state + 1));
    await waitFor(() => expect(transcriptReads).toBe(before.transcript + 1));
    await act(async () => {});
    const pending = [{ id: "approval-1", kind: "approval", title: "Run the command?" }];
    await stateFrame(1, "state-running", "state-2", {
      interactions: pending,
      notices: [{ id: "n1", kind: "error", message: "A tool failed" }],
    });
    // The transcript has not answered: nothing but the frame can have shown it.
    expect(view.result.current.projection?.interactions).toMatchObject([{ id: "approval-1" }]);
    expect(view.result.current.projection?.notices).toHaveLength(1);
    transcriptGate = null;
    await act(async () => gate.resolve());
    await act(() => clock.advance(PUSH_INLINE_ALIGN_MS * 2));
    // The transcript's late answer does not take it back, and nothing was read again.
    expect(view.result.current.projection?.interactions).toMatchObject([{ id: "approval-1" }]);
    expect(totalReads().state).toBe(before.state + 1);
  });

  test("a state change for another view is read", async () => {
    const { clock } = installFakeReadCoordinator();
    await settledSession();
    namesViews({ transcript: "transcript-1", state: "state-running" });
    await connectPush([1, 2, 3]);
    await act(() => clock.advance(10));
    const before = stateReads();
    await stateFrame(1, "state-other", "state-2", { turn: { phase: "idle" } });
    await act(() => clock.advance(PUSH_INLINE_ALIGN_MS * 2));
    await waitFor(() => expect(stateReads()).toBe(before + 1));
  });
});

describe("on a slow link", () => {
  afterEach(() => setDataSavingChosen(false));

  test.each([
    ["the catalogue is read after the conversation and its decisions", true],
    ["a fast one reads them together", false],
  ])("%s", async (_name, slow) => {
    setDataSavingChosen(slow);
    installFakeReadCoordinator();
    const gate = Promise.withResolvers<void>();
    transcriptGate = gate.promise;
    const view = renderHookInAppCommandScope(() =>
      useNativeAgentSession<TestMessage>({
        platform: "claude",
        environmentId: "env-1",
        tabId: "tab-1",
        isActive: true,
        enabled: true,
      }),
    );
    // Session state (questions, approvals, errors) never waits.
    await waitFor(() => expect(view.result.current.sessionStateAvailability).toBe("current"));
    expect(transcriptReads).toBeGreaterThan(0);
    expect(getNativeAgentDiscoveryUpdate.mock.calls.length > 0).toBe(!slow);
    transcriptGate = null;
    await act(async () => gate.resolve());
    await waitFor(() => expect(getNativeAgentDiscoveryUpdate).toHaveBeenCalled());
  });
});
