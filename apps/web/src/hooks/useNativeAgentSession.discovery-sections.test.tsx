/**
 * Discovery reads by section and one at a time (network-bytes 2011): a view
 * sends its token per section and merges an answer that holds only the
 * sections that moved, and a discovery read that would start while another is
 * in flight joins it.
 */
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { act, cleanup, waitFor } from "@testing-library/react";
import type {
  NativeAgentDiscoverySectionTokens,
  NativeAgentDiscoveryUpdate,
  NativeAgentDiscoveryView,
  NativeAgentSessionStateUpdate,
  NativeAgentTranscriptUpdate,
  NativeAgentViewIdentity,
} from "@orkestrator/protocol/native-agent";
import { nativeAgentCapabilities } from "@orkestrator/protocol/native-agent";
import * as realBackend from "@/lib/backend";
import { renderHookInAppCommandScope } from "@/test/render-in-node-scope";
import { appCommandStore } from "@/test/app-command-store";
import { nativeAgentProjectionStore } from "@/stores/nativeAgentProjectionStore";

interface TestMessage {
  id: string;
  text: string;
}

interface DiscoveryCall {
  knownToken?: string;
  forceSnapshot?: boolean;
  sectionTokens?: NativeAgentDiscoverySectionTokens;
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

let discoveryCalls: DiscoveryCall[] = [];
let discoveryAnswers: Array<
  (input: DiscoveryCall) => NativeAgentDiscoveryUpdate | Promise<NativeAgentDiscoveryUpdate>
> = [];

const getNativeAgentDiscoveryUpdateMock = mock(async (input: DiscoveryCall) => {
  discoveryCalls.push({
    knownToken: input.knownToken,
    forceSnapshot: input.forceSnapshot,
    sectionTokens: input.sectionTokens,
  });
  const next = discoveryAnswers.shift();
  if (!next) {
    return {
      viewVersion: 1,
      status: "unchanged",
      token: input.knownToken ?? "discovery-unscripted",
      identity,
    } satisfies NativeAgentDiscoveryUpdate;
  }
  return next(input);
});

mock.module("@/lib/backend", () => ({
  ...realBackendSnapshot,
  getNativeAgentSyncCapabilities: async () => ({
    historyPagingVersions: [1],
    progressiveViewVersions: [1],
  }),
  getNativeAgentTranscriptUpdate: async (): Promise<NativeAgentTranscriptUpdate<TestMessage>> => ({
    viewVersion: 1,
    status: "snapshot",
    token: "t1",
    value: {
      identity,
      freshness: "current",
      messages: [{ id: "m1", text: "one" }],
      historyEpoch: "epoch-1",
      historyComplete: true,
    },
  }),
  getNativeAgentSessionStateUpdate: async (): Promise<NativeAgentSessionStateUpdate> => ({
    viewVersion: 1,
    status: "snapshot",
    token: "s1",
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

const commands = Array.from({ length: 3 }, (_, index) => ({
  name: `command-${index}`,
  description: `Command ${index}`,
  source: "builtin" as const,
}));

function sections(runtimeState: string): NativeAgentDiscoveryView["sections"] {
  return {
    models: { availability: "ready", value: [], revision: 1 },
    commands: { availability: "ready", value: commands, revision: 1 },
    mcp: { availability: "ready", value: [], revision: 1 },
    runtime: {
      availability: "ready",
      value: { summary: { state: runtimeState } as never, notices: [] },
      revision: 1,
    },
  };
}

const tokens = (runtime: string): NativeAgentDiscoverySectionTokens => ({
  models: "models-1",
  commands: "commands-1",
  mcp: "mcp-1",
  runtime,
});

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

beforeEach(() => {
  resetNativeAgentSyncCapabilityForTests();
  discoveryCalls = [];
  discoveryAnswers = [];
  getNativeAgentDiscoveryUpdateMock.mockClear();
  appCommandStore(nativeAgentProjectionStore).getState().reset();
});

afterEach(() => {
  cleanup();
  appCommandStore(nativeAgentProjectionStore).getState().reset();
});

test("reads issued together result in one discovery read, and a section answer merges", async () => {
  let deliver!: (update: NativeAgentDiscoveryUpdate) => void;
  discoveryAnswers.push(
    () =>
      new Promise((resolve) => {
        deliver = resolve;
      }),
  );
  const { result } = renderSession();
  await waitFor(() => expect(discoveryCalls).toHaveLength(1));
  expect(discoveryCalls[0]?.sectionTokens).toEqual({});

  // Two explicit reads while the first is in flight join it.
  await act(async () => {
    await Promise.all([result.current.refresh(), result.current.refresh()]);
  });
  expect(discoveryCalls).toHaveLength(1);

  await act(async () => {
    deliver({
      viewVersion: 1,
      status: "snapshot",
      token: "d1",
      value: { identity, sections: sections("ready") },
      sectionTokens: tokens("runtime-1"),
    });
  });
  await waitFor(() =>
    expect(result.current.projection?.slashCommands?.map((command) => command.name)).toEqual(
      commands.map((command) => command.name),
    ),
  );
  // No cause arrived after the read started: no trailing read.
  expect(discoveryCalls).toHaveLength(1);

  // A runtime-only change: the answer holds that section alone.
  discoveryAnswers.push(() => ({
    viewVersion: 1,
    status: "snapshot",
    token: "d2",
    value: { identity, sections: { runtime: sections("detached").runtime } },
    sectionTokens: tokens("runtime-2"),
  }));
  await act(async () => {
    await result.current.refresh();
  });
  await waitFor(() => expect(discoveryCalls).toHaveLength(2));
  expect(discoveryCalls[1]).toEqual({
    knownToken: "d1",
    forceSnapshot: undefined,
    sectionTokens: tokens("runtime-1"),
  });
  await waitFor(() => expect(result.current.projection?.runtime?.state).toBe("detached"));
  // The held catalogue stayed.
  expect(result.current.projection?.slashCommands?.map((command) => command.name)).toEqual(
    commands.map((command) => command.name),
  );
  const cache = appCommandStore(nativeAgentProjectionStore)
    .getState()
    .progressiveCaches.get(identity.logicalSessionKey);
  expect(cache?.discoverySectionTokens).toEqual({ token: "d2", sections: tokens("runtime-2") });
});

test("an answer that leaves out a section the view cannot supply makes the next read whole", async () => {
  discoveryAnswers.push(() => ({
    viewVersion: 1,
    status: "snapshot",
    token: "d1",
    value: { identity, sections: sections("ready") },
    sectionTokens: tokens("runtime-1"),
  }));
  const { result } = renderSession();
  await waitFor(() => expect(result.current.projection?.slashCommands?.length).toBe(3));

  // Claims the commands section is held under a token the view never had.
  discoveryAnswers.push(() => ({
    viewVersion: 1,
    status: "snapshot",
    token: "d2",
    value: { identity, sections: { runtime: sections("detached").runtime } },
    sectionTokens: { ...tokens("runtime-2"), commands: "commands-9" },
  }));
  await act(async () => {
    await result.current.refresh();
  });
  await waitFor(() => expect(discoveryCalls).toHaveLength(2));
  // Not applied: the projection still shows the earlier runtime.
  expect(result.current.projection?.runtime?.state).toBe("ready");
  await act(async () => {
    await result.current.refresh();
  });
  await waitFor(() => expect(discoveryCalls).toHaveLength(3));
  expect(discoveryCalls[2]?.sectionTokens).toEqual({});
});

test("an older backend's whole answer replaces the view as before", async () => {
  discoveryAnswers.push(() => ({
    viewVersion: 1,
    status: "snapshot",
    token: "d1",
    value: { identity, sections: sections("ready") },
  }));
  const { result } = renderSession();
  await waitFor(() => expect(result.current.projection?.runtime?.state).toBe("ready"));
  discoveryAnswers.push(() => ({
    viewVersion: 1,
    status: "snapshot",
    token: "d2",
    value: { identity, sections: sections("detached") },
  }));
  await act(async () => {
    await result.current.refresh();
  });
  await waitFor(() => expect(result.current.projection?.runtime?.state).toBe("detached"));
  expect(discoveryCalls[1]?.sectionTokens).toEqual({});
});
