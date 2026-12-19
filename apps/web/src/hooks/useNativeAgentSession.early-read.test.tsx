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
import { environmentStore } from "@/stores/environmentStore";
import type { Environment } from "@/types";
import { nativeAgentProjectionStore } from "@/stores/nativeAgentProjectionStore";
import { paneLayoutStore, usePaneLayoutStore } from "@/stores/paneLayoutStore";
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

const transcriptSnapshot = (
  freshness: "cached" | "current" = "current",
  viewIdentity = identity,
): NativeAgentTranscriptUpdate<TestMessage> => ({
  viewVersion: 1,
  status: "snapshot",
  token: "transcript-1",
  value: {
    identity: viewIdentity,
    freshness,
    messages: [{ id: "m1", text: freshness === "cached" ? "saved" : "hello" }],
    historyEpoch: "epoch-1",
    historyComplete: true,
  },
});

/** Each adopt waits for the test to settle it. */
let settleAdopt: { resolve: () => void; reject: (error: Error) => void } | null = null;
let transcriptGate: Promise<void> | null = null;
const events: string[] = [];
let seedAnswer: unknown;

const defaultTranscriptRead = async (_input: {
  forceSnapshot?: boolean;
  freshSource?: boolean;
}): Promise<NativeAgentTranscriptUpdate<TestMessage>> => {
  events.push("transcript-read");
  if (transcriptGate) await transcriptGate;
  events.push("transcript-answered");
  return transcriptSnapshot();
};
const getNativeAgentTranscriptUpdateMock = mock(defaultTranscriptRead);
const stateSnapshot = (viewIdentity = identity): NativeAgentSessionStateUpdate => ({
  viewVersion: 1,
  status: "snapshot",
  token: "state-1",
  value: {
    identity: viewIdentity,
    connection: "connected",
    turn: { phase: "idle" },
    interactions: [],
    composerControls: [],
    capabilities: nativeAgentCapabilities("codex"),
    notices: [],
  },
});
const defaultStateRead = async (): Promise<NativeAgentSessionStateUpdate> => stateSnapshot();
const getNativeAgentSessionStateUpdateMock = mock(defaultStateRead);
const dispatchNativeAgentIntentMock = mock(async () => ({ outcome: "rejected", error: "fixture" }));
/** Settles with `adoptedSessionId` when the test resolves it. */
let adoptedSessionId = identity.providerSessionId;
const defaultAdopt = (_input?: { providerSessionId?: string }) => {
  events.push("adopt-started");
  return new Promise<unknown>((resolve, reject) => {
    settleAdopt = {
      resolve: () => {
        events.push("adopt-resolved");
        resolve({
          providerSessionId: adoptedSessionId,
          viewGeneration: { ...identity, providerSessionId: adoptedSessionId },
        });
      },
      reject,
    };
  });
};
const adoptNativeAgentSessionMock = mock(defaultAdopt);
const defaultEnsure = async () => {
  events.push("ensure");
  return {
    viewGeneration: identity,
    providerSessionId: "session-1",
    logicalSessionKey: "env-env-1:tab-1",
    environmentId: "env-1",
    agent: "codex",
  };
};
const ensureNativeAgentSessionMock = mock(defaultEnsure);
const resumeNativeAgentSessionMock = mock(async (input: { providerSessionId: string }) => ({
  platform: "codex" as const,
  environmentId: "env-1",
  sessionId: input.providerSessionId,
  connection: "connected" as const,
  turn: { phase: "idle" as const },
  messages: [],
  interactions: [],
  composerControls: [],
  capabilities: nativeAgentCapabilities("codex"),
  revision: 1,
  generation: "generation-1",
}));

mock.module("@/lib/backend", () => ({
  ...realBackendSnapshot,
  openEnvironment: async () => seedAnswer,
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
  ensureNativeAgentSession: ensureNativeAgentSessionMock,
  resumeNativeAgentSession: resumeNativeAgentSessionMock,
  adoptNativeAgentSession: adoptNativeAgentSessionMock,
  dispatchNativeAgentIntent: dispatchNativeAgentIntentMock,
}));

const { getWindowScope } = await import("@/lib/node-scope/app-window-scope");
const {
  startOpenEnvironmentSeed,
  setOpenEnvironmentSeedClockForTests,
  OPEN_ENVIRONMENT_SEED_TTL_MS,
} = await import("@/lib/open-environment-seed");
const { useNativeAgentSession, resetNativeAgentSyncCapabilityForTests } =
  await import("./useNativeAgentSession");
const { resetReadCoordinatorForTests } = await import("@/lib/read-coordinator");
const { installFakeReadCoordinator } = await import("@/lib/testing/read-coordinator");

afterAll(() => {
  resetNativeAgentSyncCapabilityForTests();
  mock.module("@/lib/backend", () => realBackendSnapshot);
});

function renderSavedSessionTab(heldPrompt?: string, saved = true, isActive = () => true) {
  return renderHookInAppCommandScope(() => {
    const tab = usePaneLayoutStore((state) => state.getActivePane("env-1")?.tabs[0]);
    const session = useNativeAgentSession<TestMessage>({
      platform: "codex",
      environmentId: "env-1",
      tabId: "tab-1",
      isActive: isActive(),
      enabled: true,
      initialAgentModel: tab?.initialAgentModel,
      initialProviderSessionId: saved ? "session-1" : tab?.nativeAgentData?.sessionId,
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

// A seed no connection consumed stays held until it ages out; each test starts
// past the previous test's seeds.
let seedClockOffset = 0;

beforeEach(() => {
  seedClockOffset += 2 * OPEN_ENVIRONMENT_SEED_TTL_MS;
  const offset = seedClockOffset;
  setOpenEnvironmentSeedClockForTests(getWindowScope().commandScope(), () => Date.now() + offset);
  settleAdopt = null;
  transcriptGate = null;
  events.length = 0;
  resetNativeAgentSyncCapabilityForTests();
  adoptedSessionId = identity.providerSessionId;
  getNativeAgentTranscriptUpdateMock.mockClear();
  getNativeAgentTranscriptUpdateMock.mockImplementation(defaultTranscriptRead);
  getNativeAgentSessionStateUpdateMock.mockClear();
  getNativeAgentSessionStateUpdateMock.mockImplementation(defaultStateRead);
  adoptNativeAgentSessionMock.mockClear();
  adoptNativeAgentSessionMock.mockImplementation(defaultAdopt);
  ensureNativeAgentSessionMock.mockClear();
  ensureNativeAgentSessionMock.mockImplementation(defaultEnsure);
  resumeNativeAgentSessionMock.mockClear();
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
  appCommandStore(environmentStore).setState({ environments: [] });
  resetReadCoordinatorForTests();
  appCommandStore(nativeAgentProjectionStore).getState().reset();
});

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

describe("a saved session's first open with nothing cached", () => {
  test.each(["adopt", "ensure", "generation"])(
    "widens a %s first window without carrying its token or blanking rows",
    async (mode) => {
      const first = transcriptSnapshot();
      const full = transcriptSnapshot();
      if (first.status !== "snapshot" || full.status !== "snapshot")
        throw new Error("expected snapshots");
      first.value.firstWindow = true;
      first.value.historyComplete = false;
      first.token = "small";
      full.value.messages.unshift({ id: "m0", text: "earlier" });
      if (mode === "generation")
        full.value.identity = { ...identity, sourceGeneration: "replaced" };
      const gate = Promise.withResolvers<void>();
      getNativeAgentTranscriptUpdateMock.mockImplementationOnce(async () => first);
      getNativeAgentTranscriptUpdateMock.mockImplementationOnce(async () => {
        await gate.promise;
        return full;
      });
      const { result } = renderSavedSessionTab(undefined, mode !== "ensure");
      if (mode !== "ensure") {
        await waitFor(() => expect(getNativeAgentTranscriptUpdateMock).toHaveBeenCalledTimes(1));
        await act(async () => settleAdopt!.resolve());
      }
      await waitFor(() => expect(getNativeAgentTranscriptUpdateMock).toHaveBeenCalledTimes(2));
      const [initial, next] = getNativeAgentTranscriptUpdateMock.mock.calls.map(
        (call) => (call as unknown as [Record<string, unknown>])[0],
      );
      expect(initial?.firstWindow).toEqual({ messages: 20, targetBytes: 65536 });
      expect(next).toMatchObject({
        forceSnapshot: true,
        liveWindow: { messages: 100, targetBytes: 524288 },
      });
      expect(next).not.toHaveProperty("knownToken");
      expect(next).not.toHaveProperty("firstWindow");
      expect(result.current.projection?.messages).toEqual(first.value.messages);
      expect(result.current.transcriptRefreshing).toBe(false);
      // The tab holds a reader who scrolls up while the preview widens.
      expect(result.current.transcriptWidening).toBe(true);
      await act(async () => gate.resolve());
      await waitFor(() =>
        expect(result.current.projection?.messages).toEqual(
          mode === "generation" ? first.value.messages : full.value.messages,
        ),
      );
      await waitFor(() => expect(result.current.transcriptWidening).toBe(false));
    },
  );

  test("a cold direct first window over its budget falls back to the full read", async () => {
    // A single newest row larger than the first window's budget: the backend
    // refuses to split it and answers retryable `unavailable`.
    getNativeAgentTranscriptUpdateMock.mockImplementationOnce(async () => ({
      viewVersion: 1,
      status: "unavailable",
      retryable: true,
      error: "First transcript window exceeded its budget",
    }));
    const { result } = renderSavedSessionTab(undefined, false);
    await waitFor(() => expect(result.current.projection?.messages).toHaveLength(1));
    const [initial, next, ...rest] = getNativeAgentTranscriptUpdateMock.mock.calls.map(
      (call) => (call as unknown as [Record<string, unknown>])[0],
    );
    expect(initial?.firstWindow).toEqual({ messages: 20, targetBytes: 65536 });
    expect(next).toMatchObject({
      forceSnapshot: true,
      liveWindow: { messages: 100, targetBytes: 524288 },
    });
    expect(next).not.toHaveProperty("firstWindow");
    expect(next).not.toHaveProperty("knownToken");
    // The fallback answered; no later read repeats the small window.
    for (const call of rest) expect(call).not.toHaveProperty("firstWindow");
    expect(result.current.projection?.messages).toEqual(
      (transcriptSnapshot() as { value: { messages: TestMessage[] } }).value.messages,
    );
    expect(result.current.transcriptError).toBeNull();
    expect(result.current.transcriptRefreshing).toBe(false);
    expect(result.current.transcriptWidening).toBe(false);
  });

  test("an empty incomplete first view never settles the loading transcript", async () => {
    const preview = transcriptSnapshot();
    if (preview.status !== "snapshot") throw new Error("expected a snapshot");
    preview.value = {
      ...preview.value,
      firstWindow: true,
      freshness: "cached",
      messages: [],
      historyComplete: false,
    };
    const gate = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    getNativeAgentTranscriptUpdateMock.mockImplementationOnce(async () => preview);
    getNativeAgentTranscriptUpdateMock.mockImplementationOnce(async () => {
      started.resolve();
      await gate.promise;
      return transcriptSnapshot();
    });
    const { result } = renderSavedSessionTab(undefined, false);
    await act(async () => started.promise);
    expect(result.current.transcriptRefreshing).toBe(true);
    await act(async () => gate.resolve());
    await waitFor(() => expect(result.current.projection?.messages).toHaveLength(1));
  });

  for (const unread of [false, true]) {
    test(`paints only saved rows until a provider read confirms them (unread=${unread})`, async () => {
      const activityAt = "2026-12-18T09:00:00.000Z";
      if (unread) markUnread(activityAt);
      getNativeAgentTranscriptUpdateMock.mockImplementationOnce(async () =>
        transcriptSnapshot("cached"),
      );
      let release!: () => void;
      transcriptGate = new Promise((resolve) => {
        release = resolve;
      });
      const { result } = renderSavedSessionTab();
      const saved = [{ id: "m1", text: "saved" }];
      await waitFor(() => expect(result.current.transcriptPreview).toEqual(saved));
      expect(getNativeAgentTranscriptUpdateMock.mock.calls[0]![0].forceSnapshot).toBeUndefined();
      expect(getNativeAgentTranscriptUpdateMock.mock.calls[0]![0].freshSource).toBeUndefined();
      expect(result.current.projection).toBeNull();
      expect(result.current.sessionStateAvailability).toBe("unavailable");
      expect(result.current.sessionEstablished()).toBe(false);
      expect(result.current.unreadRead).toBeUndefined();
      expect(getNativeAgentSessionStateUpdateMock).not.toHaveBeenCalled();
      expect((await result.current.send("too early")).outcome).toBe("rejected");
      expect(dispatchNativeAgentIntentMock).not.toHaveBeenCalled();
      const store = appCommandStore(nativeAgentProjectionStore).getState();
      expect(store.projections.has(identity.logicalSessionKey)).toBe(false);
      expect(store.progressiveCaches.has(identity.logicalSessionKey)).toBe(false);

      await act(async () => settleAdopt!.resolve());
      await waitFor(() => expect(result.current.sessionStateAvailability).toBe("current"));
      const confirmation = getNativeAgentTranscriptUpdateMock.mock.calls[1]![0];
      expect(confirmation.forceSnapshot).toBe(true);
      expect(confirmation.freshSource).toBe(unread ? true : undefined);
      expect(result.current.transcriptPreview).toEqual(saved);
      expect(result.current.unreadRead).toBeUndefined();
      await act(async () => release());
      await waitFor(() =>
        expect(result.current.projection?.messages).toEqual([{ id: "m1", text: "hello" }]),
      );
      expect(result.current.transcriptPreview).toBeNull();
      expect(result.current.unreadRead).toEqual(
        unread ? { activityAt, sessionId: identity.providerSessionId } : undefined,
      );
    });
  }

  test("ignores another conversation's tail and reads the adopted session", async () => {
    getNativeAgentTranscriptUpdateMock.mockImplementationOnce(async () => {
      events.push("transcript-answered");
      return transcriptSnapshot("cached", { ...identity, providerSessionId: "other" });
    });
    const { result } = renderSavedSessionTab();
    await waitFor(() => expect(events).toContain("transcript-answered"));
    expect(result.current.transcriptPreview).toBeNull();
    await act(async () => settleAdopt!.resolve());
    await waitFor(() => expect(result.current.projection?.messages[0]?.text).toBe("hello"));
  });

  test("an empty checkpoint cannot hide a later turn", async () => {
    getNativeAgentTranscriptUpdateMock.mockImplementationOnce(async () => {
      const empty = transcriptSnapshot();
      if (empty.status === "snapshot") {
        empty.value.freshness = "empty";
        empty.value.messages = [];
      }
      events.push("transcript-answered");
      return empty;
    });
    const { result } = renderSavedSessionTab();
    await waitFor(() => expect(events).toContain("transcript-answered"));
    expect(result.current.transcriptPreview).toBeNull();
    await act(async () => settleAdopt!.resolve());
    await waitFor(() => expect(result.current.projection?.messages[0]?.text).toBe("hello"));
    expect(getNativeAgentTranscriptUpdateMock.mock.calls[1]![0].forceSnapshot).toBe(true);
  });

  test("withdraws the saved tail when adoption fails", async () => {
    getNativeAgentTranscriptUpdateMock.mockImplementationOnce(async () =>
      transcriptSnapshot("cached"),
    );
    const { result } = renderSavedSessionTab();
    await waitFor(() => expect(result.current.transcriptPreview?.[0]?.text).toBe("saved"));
    await act(async () => settleAdopt!.reject(new Error("Bridge unavailable")));
    await waitFor(() => expect(result.current.runtimeError).toBe("Bridge unavailable"));
    expect(result.current.transcriptPreview).toBeNull();
    expect(result.current.projection).toBeNull();
  });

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

  test("a cached tail that answers after adoption still shows until the provider read lands", async () => {
    let answerCached!: () => void;
    const cachedGate = new Promise<void>((resolve) => {
      answerCached = resolve;
    });
    let answerProvider!: () => void;
    const providerGate = new Promise<void>((resolve) => {
      answerProvider = resolve;
    });
    getNativeAgentTranscriptUpdateMock
      .mockImplementationOnce(async () => {
        await cachedGate;
        return transcriptSnapshot("cached");
      })
      .mockImplementationOnce(async () => {
        await providerGate;
        return transcriptSnapshot();
      });
    const { result } = renderSavedSessionTab();
    await waitFor(() => expect(getNativeAgentTranscriptUpdateMock).toHaveBeenCalledTimes(1));
    // Adoption wins the race; state lands before any transcript.
    await act(async () => settleAdopt!.resolve());
    await waitFor(() => expect(result.current.sessionStateAvailability).toBe("current"));
    expect(result.current.transcriptPreview).toBeNull();

    await act(async () => answerCached());
    await waitFor(() =>
      expect(result.current.transcriptPreview).toEqual([{ id: "m1", text: "saved" }]),
    );
    await waitFor(() => expect(getNativeAgentTranscriptUpdateMock).toHaveBeenCalledTimes(2));
    expect(getNativeAgentTranscriptUpdateMock.mock.calls[1]![0].forceSnapshot).toBe(true);
    expect(result.current.projection?.messages).toEqual([]);

    await act(async () => answerProvider());
    await waitFor(() =>
      expect(result.current.projection?.messages).toEqual([{ id: "m1", text: "hello" }]),
    );
    expect(result.current.transcriptPreview).toBeNull();
  });

  test("a retained empty marker from an evicted projection does not hide newer saved rows", async () => {
    // Eviction keeps the progressive metadata, availability included, but
    // drops the projection. Another client has added rows since.
    appCommandStore(nativeAgentProjectionStore)
      .getState()
      .setProgressiveCache(identity.logicalSessionKey, {
        identity,
        transcriptAvailability: "empty",
        transcriptRefreshing: false,
        stateAvailability: "unavailable",
      });
    markUnread("2026-12-18T11:00:00.000Z");
    getNativeAgentTranscriptUpdateMock.mockImplementationOnce(async () =>
      transcriptSnapshot("cached"),
    );
    let release!: () => void;
    transcriptGate = new Promise((resolve) => {
      release = resolve;
    });
    const { result } = renderSavedSessionTab();
    await waitFor(() =>
      expect(result.current.transcriptPreview).toEqual([{ id: "m1", text: "saved" }]),
    );
    expect(result.current.transcriptAvailability).toBe("unavailable");
    expect(result.current.unreadRead).toBeUndefined();
    expect(result.current.sessionEstablished()).toBe(false);

    await act(async () => settleAdopt!.resolve());
    await act(async () => release());
    await waitFor(() =>
      expect(result.current.projection?.messages).toEqual([{ id: "m1", text: "hello" }]),
    );
    expect(result.current.transcriptPreview).toBeNull();
    expect(getNativeAgentTranscriptUpdateMock.mock.calls[1]![0].freshSource).toBe(true);
  });

  test("an adoption that answers with another session withdraws the preview and reads the new one", async () => {
    const replacement = { ...identity, providerSessionId: "session-2" };
    adoptedSessionId = "session-2";
    getNativeAgentTranscriptUpdateMock
      .mockImplementationOnce(async () => transcriptSnapshot("cached"))
      .mockImplementationOnce(async () => {
        const update = transcriptSnapshot("current", replacement);
        if (update.status === "snapshot") update.value.messages = [{ id: "r1", text: "remapped" }];
        return update;
      });
    getNativeAgentSessionStateUpdateMock.mockImplementation(async () => stateSnapshot(replacement));
    const { result } = renderSavedSessionTab();
    await waitFor(() => expect(result.current.transcriptPreview?.[0]?.text).toBe("saved"));

    await act(async () => settleAdopt!.resolve());
    await waitFor(() => expect(result.current.transcriptPreview).toBeNull());
    await waitFor(() =>
      expect(result.current.projection?.messages).toEqual([{ id: "r1", text: "remapped" }]),
    );
    expect(result.current.projection?.sessionId).toBe("session-2");
    // The old conversation's answer cannot stand for the remapped one.
    expect(getNativeAgentTranscriptUpdateMock).toHaveBeenCalledTimes(2);
    expect(getNativeAgentTranscriptUpdateMock.mock.calls[1]![0].forceSnapshot).toBe(true);
  });

  test("the preview leaves with the tab when it goes inactive mid-connect", async () => {
    getNativeAgentTranscriptUpdateMock
      .mockImplementationOnce(async () => transcriptSnapshot("cached"))
      .mockImplementationOnce(async () => transcriptSnapshot("cached"));
    let active = true;
    const { result, rerender } = renderSavedSessionTab(undefined, true, () => active);
    await waitFor(() => expect(result.current.transcriptPreview?.[0]?.text).toBe("saved"));
    const firstAdopt = settleAdopt!;
    active = false;
    rerender();
    expect(result.current.transcriptPreview).toBeNull();
    expect(result.current.projection).toBeNull();
    // Coming back starts a new attempt; the stale preview is not revived by it.
    active = true;
    rerender();
    await waitFor(() => expect(adoptNativeAgentSessionMock).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(result.current.transcriptPreview?.[0]?.text).toBe("saved"));
    await act(async () => {
      firstAdopt.resolve();
      settleAdopt!.resolve();
    });
    await waitFor(() =>
      expect(result.current.projection?.messages).toEqual([{ id: "m1", text: "hello" }]),
    );
    expect(result.current.transcriptPreview).toBeNull();
  });

  test("a tab that followed a collision accepts the original session again after resuming it", async () => {
    const original = identity;
    const replacement = { ...identity, providerSessionId: "session-2" };
    let served = replacement;
    const snapshotFor = (view: NativeAgentViewIdentity, text: string) => {
      const update = transcriptSnapshot("current", view);
      if (update.status === "snapshot") update.value.messages = [{ id: text, text }];
      return update;
    };
    appCommandStore(paneLayoutStore).setState({
      activeEnvironmentId: "env-1",
      environments: new Map([
        [
          "env-1",
          {
            activePaneId: "pane",
            backendRevision: 1,
            containerId: null,
            root: {
              kind: "leaf",
              id: "pane",
              activeTabId: "tab-1",
              tabs: [
                {
                  id: "tab-1",
                  type: "agent-native",
                  nativeAgentData: {
                    platform: "codex",
                    environmentId: "env-1",
                    sessionId: original.providerSessionId,
                  },
                },
              ],
            },
          },
        ],
      ]),
    });
    adoptNativeAgentSessionMock.mockImplementation(
      async (input?: { providerSessionId?: string }) => {
        if (input?.providerSessionId === original.providerSessionId && served === replacement)
          throw new Error("Native agent session provider collision");
        return {
          providerSessionId: input?.providerSessionId,
          viewGeneration: { ...identity, providerSessionId: input?.providerSessionId },
        };
      },
    );
    ensureNativeAgentSessionMock.mockImplementation(async () => ({
      viewGeneration: replacement,
      providerSessionId: replacement.providerSessionId,
      logicalSessionKey: identity.logicalSessionKey,
      environmentId: "env-1",
      agent: "codex",
    }));
    getNativeAgentTranscriptUpdateMock.mockImplementation(async () =>
      snapshotFor(served, served === replacement ? "followed B" : "back on A"),
    );
    getNativeAgentSessionStateUpdateMock.mockImplementation(async () => stateSnapshot(served));
    const { result } = renderSavedSessionTab(undefined, false);
    await waitFor(() => expect(result.current.projection?.messages[0]?.text).toBe("followed B"));
    await waitFor(() =>
      expect(
        appCommandStore(paneLayoutStore).getState().getActivePane("env-1")?.tabs[0]?.nativeAgentData
          ?.sessionId,
      ).toBe("session-2"),
    );

    served = original;
    await act(async () => {
      await result.current.resume(original.providerSessionId);
    });
    await waitFor(() => expect(result.current.projection?.messages[0]?.text).toBe("back on A"));
    expect(result.current.projection?.sessionId).toBe(original.providerSessionId);
    expect(result.current.sessionStateAvailability).toBe("current");
  });
});

for (const scenario of [
  "match",
  "small",
  "unread",
  "ensure",
  "revision",
  "generation",
  "older",
  "switched",
  "timeout",
  "controls",
  "ensure-older",
  "ensure-timeout",
] as const) {
  test(`agent seed after establishment, case ${scenario}`, async () => {
    const state = await getNativeAgentSessionStateUpdateMock();
    getNativeAgentSessionStateUpdateMock.mockClear();
    if (scenario === "generation" && state.status === "snapshot")
      state.value.identity = { ...identity, sourceGeneration: "retired" };
    const seededTranscript = transcriptSnapshot();
    if (scenario === "small" && seededTranscript.status === "snapshot")
      seededTranscript.value.firstWindow = true;
    // Views read before an adopt that rewrites the controls must never show.
    if (scenario === "controls" && seededTranscript.status === "snapshot")
      seededTranscript.value.messages = [{ id: "m0", text: "before adoption" }];
    const ensures = scenario === "ensure" || scenario.startsWith("ensure-");
    const saved = !ensures;
    const withTab = scenario === "ensure" || ensures || scenario === "controls";
    const launchModel = scenario === "ensure" || scenario === "controls";
    seedAnswer =
      scenario === "timeout" || scenario === "ensure-timeout"
        ? new Promise(() => {})
        : {
            layout: null,
            focusedTabId: "tab-1",
            focused:
              scenario === "older" || scenario === "ensure-older"
                ? { kind: "none" }
                : {
                    kind: "agent",
                    state,
                    transcript: seededTranscript,
                    layoutRevision: scenario === "revision" ? 2 : 1,
                  },
          };
    appCommandStore(paneLayoutStore).setState({
      activeEnvironmentId: "env-1",
      environments: new Map([
        [
          "env-1",
          {
            activePaneId: "pane",
            backendRevision: 1,
            containerId: null,
            root: {
              kind: "leaf",
              id: "pane",
              activeTabId: "tab-1",
              tabs: withTab
                ? [
                    {
                      id: "tab-1",
                      type: "agent-native",
                      ...(launchModel ? { initialAgentModel: "test-model" } : {}),
                      nativeAgentData: {
                        platform: "codex",
                        environmentId: "env-1",
                        ...(saved ? { sessionId: identity.providerSessionId } : {}),
                      },
                    },
                  ]
                : [],
            },
          },
        ],
      ]),
    });
    expect(startOpenEnvironmentSeed("env-1", getWindowScope().commandScope())).toBe(true);
    if (scenario === "unread") {
      markUnread("2026-12-18T10:00:00.000Z");
      getNativeAgentTranscriptUpdateMock.mockImplementationOnce(async () =>
        transcriptSnapshot("cached"),
      );
    }
    const { result } = renderSavedSessionTab(undefined, saved);
    // An open answer without views, a late one, or one a control-writing adopt
    // makes unusable all leave the transcript read beside the adopt.
    const overlapsAdopt = scenario === "older" || scenario === "timeout" || scenario === "controls";
    if (saved) {
      await waitFor(() => expect(settleAdopt).not.toBeNull());
      expect(result.current.projection).toBeNull();
      if (overlapsAdopt) {
        await waitFor(() => expect(getNativeAgentTranscriptUpdateMock).toHaveBeenCalledTimes(1));
        expect(events).not.toContain("adopt-resolved");
      }
      if (scenario === "unread") {
        await waitFor(() => expect(result.current.transcriptPreview?.[0]?.text).toBe("saved"));
        expect(result.current.unreadRead).toBeUndefined();
      }
      if (scenario === "switched")
        appCommandStore(paneLayoutStore).setState({ activeEnvironmentId: "env-2" });
      await act(async () => settleAdopt!.resolve());
    }
    const seeded = scenario === "match" || scenario === "ensure";
    await waitFor(() => expect(result.current.projection?.connection).toBe("connected"));
    await waitFor(() =>
      expect(result.current.projection?.messages).toEqual([{ id: "m1", text: "hello" }]),
    );
    if (scenario === "small")
      await waitFor(() => expect(getNativeAgentTranscriptUpdateMock).toHaveBeenCalledTimes(1));
    expect(getNativeAgentSessionStateUpdateMock).toHaveBeenCalledTimes(
      seeded || scenario === "small" ? 0 : 1,
    );
    expect(getNativeAgentTranscriptUpdateMock).toHaveBeenCalledTimes(
      scenario === "unread" ? 2 : seeded ? 0 : 1,
    );
    if (scenario === "controls") {
      expect(adoptNativeAgentSessionMock).toHaveBeenCalledWith(
        expect.objectContaining({ model: "test-model" }),
      );
    }
    if (ensures) {
      // The pane's session-ID write-back is this connection's own echo: it
      // must not reconnect and adopt the session that was just ensured. A
      // reconnect calls adopt synchronously from the effect that the
      // write-back's render runs, so flushing that render is enough.
      const tab = appCommandStore(paneLayoutStore).getState().getActivePane("env-1")?.tabs[0];
      expect(tab?.nativeAgentData?.sessionId).toBe(identity.providerSessionId);
      await act(async () => {});
      expect(events.filter((event) => event === "ensure")).toHaveLength(1);
      expect(adoptNativeAgentSessionMock).toHaveBeenCalledTimes(0);
      expect(getNativeAgentSessionStateUpdateMock).toHaveBeenCalledTimes(seeded ? 0 : 1);
      expect(getNativeAgentTranscriptUpdateMock).toHaveBeenCalledTimes(seeded ? 0 : 1);
      expect(result.current.sessionStateAvailability).toBe("current");
      if (launchModel) expect(tab?.initialAgentModel).toBeUndefined();
    } else {
      expect(adoptNativeAgentSessionMock).toHaveBeenCalledTimes(1);
    }
  });
}
