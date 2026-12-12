/**
 * Unread confirmation (network-bytes 2004): a view that already holds the
 * transcript token confirms unread work with that token and `freshSource`,
 * and a fresh `unchanged` or a non-cached delta acknowledges the badge without
 * resending the live window. An answer that cannot acknowledge (an older
 * backend's unmarked `unchanged`, a cached delta) falls back to the forced
 * snapshot read every release made before.
 */
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { act, cleanup, waitFor } from "@testing-library/react";
import type {
  NativeAgentDiscoveryUpdate,
  NativeAgentSessionStateUpdate,
  NativeAgentTranscriptUpdate,
  NativeAgentTranscriptView,
  NativeAgentViewIdentity,
} from "@orkestrator/protocol/native-agent";
import { nativeAgentCapabilities } from "@orkestrator/protocol/native-agent";
import * as realBackend from "@/lib/backend";
import { renderHookInAppCommandScope } from "@/test/render-in-node-scope";
import { appCommandStore } from "@/test/app-command-store";
import { environmentStore } from "@/stores/environmentStore";
import { nativeAgentProjectionStore } from "@/stores/nativeAgentProjectionStore";
import type { Environment } from "@/types";

interface TestMessage {
  id: string;
  text: string;
}

interface TranscriptCall {
  knownToken?: string;
  forceSnapshot?: boolean;
  freshSource?: boolean;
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

let transcriptUpdates: Array<(input: TranscriptCall) => NativeAgentTranscriptUpdate<TestMessage>> =
  [];
let transcriptCalls: TranscriptCall[] = [];
let stateToken = 0;

const getNativeAgentTranscriptUpdateMock = mock(async (input: TranscriptCall) => {
  transcriptCalls.push({
    knownToken: input.knownToken,
    forceSnapshot: input.forceSnapshot,
    freshSource: input.freshSource,
  });
  const next = transcriptUpdates.shift();
  if (!next) {
    return {
      viewVersion: 1,
      status: "unchanged",
      token: input.knownToken ?? "transcript-unscripted",
      identity,
    } satisfies NativeAgentTranscriptUpdate<TestMessage>;
  }
  return next(input);
});
const getNativeAgentSessionStateUpdateMock = mock(
  async (): Promise<NativeAgentSessionStateUpdate> => ({
    viewVersion: 1,
    status: "snapshot",
    token: `state-${++stateToken}`,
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
const getNativeAgentDiscoveryUpdateMock = mock(async (): Promise<NativeAgentDiscoveryUpdate> => ({
  viewVersion: 1,
  status: "unchanged",
  token: "discovery",
  identity,
}));

mock.module("@/lib/backend", () => ({
  ...realBackendSnapshot,
  getNativeAgentSyncCapabilities: async () => ({
    historyPagingVersions: [1],
    progressiveViewVersions: [1],
  }),
  getNativeAgentTranscriptUpdate: getNativeAgentTranscriptUpdateMock,
  getNativeAgentSessionStateUpdate: getNativeAgentSessionStateUpdateMock,
  getNativeAgentDiscoveryUpdate: getNativeAgentDiscoveryUpdateMock,
  getNativeAgentMessagePage: async () => {
    throw new Error("Unexpected history page request");
  },
  ensureNativeAgentSession: async () => ({
    providerSessionId: "session-1",
    logicalSessionKey: "env-env-1:tab-1",
    environmentId: "env-1",
    agent: "codex",
  }),
  adoptNativeAgentSession: async () => ({}),
  getNativeAgentProjection: async () => null,
}));

const { useNativeAgentSession, resetNativeAgentSyncCapabilityForTests } =
  await import("./useNativeAgentSession");

afterAll(() => {
  resetNativeAgentSyncCapabilityForTests();
  mock.module("@/lib/backend", () => realBackendSnapshot);
});

function view(
  messages: TestMessage[],
  freshness: NativeAgentTranscriptView["freshness"] = "current",
): NativeAgentTranscriptView<TestMessage> {
  return { identity, freshness, messages, historyEpoch: "epoch-1", historyComplete: true };
}

function snapshot(
  token: string,
  messages: TestMessage[],
  freshness: NativeAgentTranscriptView["freshness"] = "current",
): NativeAgentTranscriptUpdate<TestMessage> {
  return { viewVersion: 1, status: "snapshot", token, value: view(messages, freshness) };
}

function renderSession() {
  return renderHookInAppCommandScope(() =>
    useNativeAgentSession<TestMessage>({
      platform: "codex",
      environmentId: "env-1",
      tabId: "tab-1",
      isActive: true,
      enabled: true,
    }),
  );
}

function markUnread(activityAt: string) {
  appCommandStore(environmentStore).setState({
    environments: [
      {
        id: identity.environmentId,
        hasUnreadWork: true,
        unreadSessionKeys: [identity.logicalSessionKey],
        lastActivityAt: activityAt,
      } as Environment,
    ],
  });
}

/** Opens the tab on a held view (token `t1`), then marks the session unread. */
async function openHeldView(activityAt: string) {
  transcriptUpdates.push(() => snapshot("t1", [{ id: "m1", text: "one" }]));
  const session = renderSession();
  await waitFor(() => expect(session.result.current.projection?.messages.length).toBe(1));
  transcriptCalls = [];
  markUnread(activityAt);
  return session;
}

beforeEach(() => {
  resetNativeAgentSyncCapabilityForTests();
  transcriptUpdates = [];
  transcriptCalls = [];
  stateToken = 0;
  getNativeAgentTranscriptUpdateMock.mockClear();
  appCommandStore(nativeAgentProjectionStore).getState().reset();
});

afterEach(() => {
  cleanup();
  appCommandStore(environmentStore).setState({ environments: [] });
  appCommandStore(nativeAgentProjectionStore).getState().reset();
});

test("a current token confirms with a fresh `unchanged` and the badge clears", async () => {
  const activityAt = "2026-12-12T09:00:00.000Z";
  const { result } = await openHeldView(activityAt);
  transcriptUpdates.push((input) => ({
    viewVersion: 1,
    status: "unchanged",
    token: input.knownToken!,
    identity,
    freshness: "current",
  }));
  await act(async () => {
    await result.current.refresh({ manual: false });
  });
  expect(transcriptCalls).toEqual([
    { knownToken: "t1", forceSnapshot: undefined, freshSource: true },
  ]);
  expect(result.current.unreadRead).toEqual({ activityAt, sessionId: identity.providerSessionId });
});

test("a non-cached delta acknowledges and is applied", async () => {
  const activityAt = "2026-12-12T09:05:00.000Z";
  const { result } = await openHeldView(activityAt);
  transcriptUpdates.push(() => ({
    viewVersion: 1,
    status: "delta",
    baseToken: "t1",
    token: "t2",
    identity,
    delta: {
      messageUpserts: [{ id: "m2", text: "two" }],
      liveMessageIds: ["m1", "m2"],
      deletedMessageIds: [],
      freshness: "current",
      historyEpoch: "epoch-1",
      historyComplete: true,
    },
  }));
  await act(async () => {
    await result.current.refresh({ manual: false });
  });
  expect(transcriptCalls).toHaveLength(1);
  expect(result.current.projection?.messages.map((message) => message.id)).toEqual(["m1", "m2"]);
  expect(result.current.unreadRead).toEqual({ activityAt, sessionId: identity.providerSessionId });
});

test("an older backend's unmarked `unchanged` falls back to the forced snapshot", async () => {
  const activityAt = "2026-12-12T09:10:00.000Z";
  const { result } = await openHeldView(activityAt);
  transcriptUpdates.push((input) => ({
    viewVersion: 1,
    status: "unchanged",
    token: input.knownToken!,
    identity,
  }));
  transcriptUpdates.push(() => snapshot("t1", [{ id: "m1", text: "one" }]));
  await act(async () => {
    await result.current.refresh({ manual: false });
  });
  expect(transcriptCalls).toEqual([
    { knownToken: "t1", forceSnapshot: undefined, freshSource: true },
    { knownToken: undefined, forceSnapshot: true, freshSource: true },
  ]);
  expect(result.current.unreadRead).toEqual({ activityAt, sessionId: identity.providerSessionId });
});

test("an older backend's cached snapshot falls back to a fresh forced snapshot", async () => {
  const activityAt = "2026-12-12T09:12:00.000Z";
  const { result } = await openHeldView(activityAt);
  transcriptUpdates.push(() => snapshot("t2", [{ id: "m1", text: "one" }], "cached"));
  transcriptUpdates.push(() => snapshot("t2", [{ id: "m1", text: "one" }]));
  await act(async () => {
    await result.current.refresh({ manual: false });
  });
  expect(transcriptCalls).toEqual([
    { knownToken: "t1", forceSnapshot: undefined, freshSource: true },
    { knownToken: undefined, forceSnapshot: true, freshSource: true },
  ]);
  expect(result.current.unreadRead).toEqual({ activityAt, sessionId: identity.providerSessionId });
});

test("a cached answer never clears the badge", async () => {
  const activityAt = "2026-12-12T09:15:00.000Z";
  const { result } = await openHeldView(activityAt);
  transcriptUpdates.push(() => ({
    viewVersion: 1,
    status: "delta",
    baseToken: "t1",
    token: "t2",
    identity,
    delta: {
      messageUpserts: [{ id: "m2", text: "two" }],
      liveMessageIds: ["m1", "m2"],
      deletedMessageIds: [],
      freshness: "cached",
      historyEpoch: "epoch-1",
      historyComplete: true,
    },
  }));
  transcriptUpdates.push(() => snapshot("t2", [{ id: "m1", text: "one" }], "cached"));
  await act(async () => {
    await result.current.refresh({ manual: false });
  });
  expect(transcriptCalls).toHaveLength(2);
  expect(transcriptCalls[1]).toEqual({
    knownToken: undefined,
    forceSnapshot: true,
    freshSource: true,
  });
  expect(result.current.unreadRead).toBeUndefined();

  // A cached `unchanged` marker does not acknowledge either.
  transcriptUpdates.push((input) => ({
    viewVersion: 1,
    status: "unchanged",
    token: input.knownToken!,
    identity,
    freshness: "cached",
  }));
  transcriptUpdates.push(() => snapshot("t2", [{ id: "m1", text: "one" }], "cached"));
  await act(async () => {
    await result.current.refresh({ manual: false });
  });
  expect(result.current.unreadRead).toBeUndefined();
});

test("a stale token's snapshot answer still acknowledges, and no token reads a snapshot", async () => {
  const activityAt = "2026-12-12T09:20:00.000Z";
  const { result } = await openHeldView(activityAt);
  transcriptUpdates.push(() => snapshot("t9", [{ id: "m9", text: "nine" }]));
  await act(async () => {
    await result.current.refresh({ manual: false });
  });
  expect(transcriptCalls).toEqual([
    { knownToken: "t1", forceSnapshot: undefined, freshSource: true },
  ]);
  expect(result.current.unreadRead).toEqual({ activityAt, sessionId: identity.providerSessionId });
});

test("a view with no token confirms with a forced snapshot, as before", async () => {
  const activityAt = "2026-12-12T09:25:00.000Z";
  markUnread(activityAt);
  transcriptUpdates.push(() => snapshot("t1", [{ id: "m1", text: "one" }]));
  const { result } = renderSession();
  await waitFor(() =>
    expect(result.current.unreadRead).toEqual({
      activityAt,
      sessionId: identity.providerSessionId,
    }),
  );
  expect(transcriptCalls[0]).toEqual({
    knownToken: undefined,
    forceSnapshot: true,
    freshSource: true,
  });
});
