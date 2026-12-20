/**
 * Retry and Discard of a parked dispatch (`recoverDispatch`).
 *
 * Each acts only on the request the user chose, never replays a mutation, and
 * always ends with a fresh state read. `released` is the only evidence the
 * renderer gets that the request stopped blocking the session, so it must come
 * from an authoritative read: a failed read after a lost response says nothing.
 */
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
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
  logicalSessionKey: "env-env-1:tab-recovery",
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

function stateSnapshot(parkedRequestId?: string): NativeAgentSessionStateUpdate {
  return {
    viewVersion: 1,
    status: "snapshot",
    token: `state-${parkedRequestId ?? "clear"}`,
    value: {
      identity,
      connection: "connected",
      turn: { phase: "idle" },
      interactions: [],
      composerControls: [],
      capabilities: nativeAgentCapabilities("codex"),
      notices: [],
      ...(parkedRequestId
        ? {
            recoverableDispatch: {
              kind: "steer" as const,
              requestId: parkedRequestId,
              createdAt: "2026-12-01T00:00:00Z",
            },
          }
        : {}),
    },
  };
}

const failedStateRead = async (): Promise<NativeAgentSessionStateUpdate> =>
  ({
    viewVersion: 1,
    status: "unavailable",
    retryable: true,
    error: "Provider read failed",
  }) as never;

let stateRead: () => Promise<NativeAgentSessionStateUpdate> = async () => stateSnapshot();
const stateInputs: Array<{ freshSource?: boolean }> = [];
const retryMock = mock(async (_input: { requestId: string }): Promise<unknown> => {
  throw new TypeError("Load failed");
});
const discardMock = mock(async (_input: { requestId: string }): Promise<unknown> => {
  throw new TypeError("Load failed");
});

mock.module("@/lib/backend", () => ({
  ...realBackendSnapshot,
  getNativeAgentSyncCapabilities: async () => ({
    historyPagingVersions: [1],
    progressiveViewVersions: [1],
  }),
  ensureNativeAgentSession: async () => ({
    viewGeneration: identity,
    providerSessionId: identity.providerSessionId,
    logicalSessionKey: identity.logicalSessionKey,
    environmentId: identity.environmentId,
    agent: identity.platform,
  }),
  adoptNativeAgentSession: async () => ({
    viewGeneration: identity,
    providerSessionId: identity.providerSessionId,
    logicalSessionKey: identity.logicalSessionKey,
    environmentId: identity.environmentId,
    agent: identity.platform,
  }),
  getNativeAgentTranscriptUpdate: async () => transcriptSnapshot(),
  getNativeAgentSessionStateUpdate: async (input: { freshSource?: boolean }) => {
    stateInputs.push({ freshSource: input.freshSource });
    return stateRead();
  },
  getNativeAgentDiscoveryUpdate: async () => ({
    viewVersion: 1,
    status: "unchanged",
    token: "discovery",
    identity,
  }),
  retryNativeAgentDispatch: retryMock,
  discardNativeAgentDispatch: discardMock,
}));

const { useNativeAgentSession, resetNativeAgentSyncCapabilityForTests } =
  await import("./useNativeAgentSession");
const { resetReadCoordinatorForTests } = await import("@/lib/read-coordinator");
const { installFakeReadCoordinator } = await import("@/lib/testing/read-coordinator");

afterAll(() => {
  resetNativeAgentSyncCapabilityForTests();
  mock.module("@/lib/backend", () => realBackendSnapshot);
});

beforeEach(() => {
  resetNativeAgentSyncCapabilityForTests();
  stateRead = async () => stateSnapshot("steer-b");
  stateInputs.length = 0;
  retryMock.mockClear();
  discardMock.mockClear();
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

async function renderParked() {
  const rendered = renderHookInAppCommandScope(() =>
    useNativeAgentSession<TestMessage>({
      platform: "codex",
      environmentId: "env-1",
      tabId: "tab-recovery",
      isActive: true,
      enabled: true,
      initialProviderSessionId: identity.providerSessionId,
    }),
  );
  await waitFor(() =>
    expect(rendered.result.current.projection?.recoverableDispatch?.requestId).toBe("steer-b"),
  );
  await waitFor(() => expect(rendered.result.current.sessionStateAvailability).toBe("current"));
  return rendered;
}

describe("recovering a parked dispatch", () => {
  test.each(["retry", "discard"] as const)(
    "a %s chosen for a request that has since been replaced sends nothing",
    async (action) => {
      const { result } = await renderParked();
      const before = stateInputs.length;
      let outcome: { status: string; released: boolean; value?: unknown } | undefined;
      // The card for steer A was on screen when the user chose; B parked since.
      await act(async () => {
        outcome =
          action === "retry"
            ? await result.current.retryRecoverableDispatch("steer-a")
            : await result.current.discardRecoverableDispatch("steer-a");
      });
      expect(outcome).toEqual({ status: "changed", released: true });
      expect(retryMock).not.toHaveBeenCalled();
      expect(discardMock).not.toHaveBeenCalled();
      // The fresh read still runs, and the dispatch flag still settles.
      expect(stateInputs.slice(before)).toContainEqual({ freshSource: true });
      expect(result.current.isDispatching).toBe(false);
      expect(result.current.projection?.recoverableDispatch?.requestId).toBe("steer-b");
    },
  );

  test("a lost response is released once a fresh read no longer holds the request", async () => {
    const { result } = await renderParked();
    stateRead = async () => stateSnapshot();
    let outcome: { status: string; released: boolean; value?: unknown } | undefined;
    await act(async () => {
      outcome = await result.current.discardRecoverableDispatch("steer-b");
    });
    expect(discardMock).toHaveBeenCalledTimes(1);
    expect(outcome?.status).toBe("failed");
    expect(outcome?.released).toBe(true);
    expect(result.current.isDispatching).toBe(false);
  });

  test("a failed fresh read after a lost response never counts as released", async () => {
    const { result } = await renderParked();
    stateRead = failedStateRead;
    let outcome: { status: string; released: boolean; value?: unknown } | undefined;
    await act(async () => {
      outcome = await result.current.retryRecoverableDispatch("steer-b");
    });
    expect(retryMock).toHaveBeenCalledTimes(1);
    expect(outcome?.status).toBe("failed");
    expect(outcome?.released).toBe(false);
    expect(result.current.sessionStateAvailability).toBe("unavailable");
    expect(result.current.isDispatching).toBe(false);
  });

  test("an answered retry passes the backend's outcome through unchanged", async () => {
    const { result } = await renderParked();
    retryMock.mockImplementationOnce(async () => ({
      outcome: "rejected",
      error: "The recoverable dispatch changed; refresh before retrying",
      stale: true,
    }));
    let outcome: { status: string; released: boolean; value?: unknown } | undefined;
    await act(async () => {
      outcome = await result.current.retryRecoverableDispatch("steer-b");
    });
    expect(outcome).toEqual({
      status: "answered",
      value: {
        outcome: "rejected",
        error: "The recoverable dispatch changed; refresh before retrying",
        stale: true,
      },
      released: false,
    });
  });
});
