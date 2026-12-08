/**
 * Command plumbing in the native-agent session hook: catalogue state from
 * progressive discovery, the explicit command refresh, and command intent on
 * dispatch and queue — with a command's argument bytes left alone.
 */
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, waitFor } from "@testing-library/react";
import { renderHookInAppCommandScope } from "@/test/render-in-node-scope";
import type {
  NativeAgentCommandCatalogueState,
  NativeAgentDiscoveryUpdate,
  NativeAgentSessionProjection,
  NativeAgentSessionStateUpdate,
  NativeAgentSlashCommand,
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

const COMMANDS: NativeAgentSlashCommand[] = [
  {
    name: "/review",
    id: "codex:/review",
    source: "project",
    executionKind: "bridge-template",
    bindingRevision: "rev-1",
  },
];
const READY: NativeAgentCommandCatalogueState = { status: "ready", revision: 4, enhanced: true };

let discoveryUpdates: Array<
  () => NativeAgentDiscoveryUpdate | Promise<NativeAgentDiscoveryUpdate>
> = [];
let transcriptUpdates: Array<
  () => NativeAgentTranscriptUpdate<TestMessage> | Promise<NativeAgentTranscriptUpdate<TestMessage>>
> = [];
let stateUpdates: Array<() => NativeAgentSessionStateUpdate> = [];

const unchanged = (token: string) => ({
  viewVersion: 1 as const,
  status: "unchanged" as const,
  token,
  identity,
});
const getNativeAgentDiscoveryUpdateMock = mock(async () => {
  const next = discoveryUpdates.shift();
  return next ? next() : (unchanged("discovery-unscripted") satisfies NativeAgentDiscoveryUpdate);
});
const getNativeAgentTranscriptUpdateMock = mock(async () => {
  const next = transcriptUpdates.shift();
  return next ? next() : unchanged("transcript-unscripted");
});
const getNativeAgentSessionStateUpdateMock = mock(async () => {
  const next = stateUpdates.shift();
  return next ? next() : unchanged("state-unscripted");
});
const refreshNativeAgentCommandsMock = mock(
  async (): Promise<{
    outcome: "reread";
    message?: string;
    projection: NativeAgentSessionProjection<TestMessage> | null;
  }> => ({
    outcome: "reread",
    projection: {
      platform: "codex",
      environmentId: "env-1",
      sessionId: "session-1",
      connection: "connected",
      turn: { phase: "idle" },
      messages: [],
      interactions: [],
      composerControls: [],
      capabilities: nativeAgentCapabilities("codex"),
      slashCommands: COMMANDS,
      slashCommandCatalogue: {
        ...READY,
        revision: 9,
        lastRefresh: { outcome: "reread", at: "2026-09-23T00:00:00.000Z" },
      },
      revision: 50,
      generation: "generation-1",
    },
  }),
);
const dispatchNativeAgentIntentMock = mock(async (input: { requestId: string }) => ({
  outcome: "accepted" as const,
  requestId: input.requestId,
}));
const setResumableArchivedMock = mock(
  async (_input: Parameters<typeof realBackend.setNativeAgentResumableSessionArchived>[0]) => ({
    archived: true,
  }),
);
const enqueuePromptQueueMessageMock = mock(async () => ({}));

mock.module("@/lib/backend", () => ({
  ...realBackendSnapshot,
  getNativeAgentSyncCapabilities: async () => ({
    historyPagingVersions: [1],
    progressiveViewVersions: [1],
  }),
  getNativeAgentTranscriptUpdate: getNativeAgentTranscriptUpdateMock,
  getNativeAgentSessionStateUpdate: getNativeAgentSessionStateUpdateMock,
  getNativeAgentDiscoveryUpdate: getNativeAgentDiscoveryUpdateMock,
  ensureNativeAgentSession: async () => ({
    providerSessionId: "session-1",
    logicalSessionKey: "env-env-1:tab-1",
    environmentId: "env-1",
    agent: "codex",
  }),
  adoptNativeAgentSession: async () => ({}),
  refreshNativeAgentCommands: refreshNativeAgentCommandsMock,
  dispatchNativeAgentIntent: dispatchNativeAgentIntentMock,
  enqueuePromptQueueMessage: enqueuePromptQueueMessageMock,
  setNativeAgentResumableSessionArchived: setResumableArchivedMock,
}));

const { useNativeAgentSession, resetNativeAgentSyncCapabilityForTests, nativeSubmissionText } =
  await import("./useNativeAgentSession");

afterAll(() => {
  resetNativeAgentSyncCapabilityForTests();
  mock.module("@/lib/backend", () => realBackendSnapshot);
});

function transcriptSnapshot(token: string): NativeAgentTranscriptUpdate<TestMessage> {
  return {
    viewVersion: 1,
    status: "snapshot",
    token,
    value: {
      identity,
      freshness: "current",
      messages: [{ id: "m1", text: "hello" }],
      historyEpoch: "epoch-1",
      historyComplete: true,
    },
  };
}

function stateSnapshot(token: string): NativeAgentSessionStateUpdate {
  return {
    viewVersion: 1,
    status: "snapshot",
    token,
    value: {
      identity,
      connection: "connected",
      turn: { phase: "idle" },
      interactions: [],
      composerControls: [],
      capabilities: nativeAgentCapabilities("codex"),
      notices: [],
    },
  };
}

function discoverySnapshot(
  token: string,
  commands: NativeAgentSlashCommand[],
  catalogue?: NativeAgentCommandCatalogueState,
): NativeAgentDiscoveryUpdate {
  return {
    viewVersion: 1,
    status: "snapshot",
    token,
    value: {
      identity,
      sections: {
        commands: {
          availability: "ready",
          value: commands,
          revision: 1,
          ...(catalogue ? { catalogue } : {}),
        },
      },
    },
  };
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

beforeEach(() => {
  resetNativeAgentSyncCapabilityForTests();
  discoveryUpdates = [];
  transcriptUpdates = [];
  stateUpdates = [];
  getNativeAgentDiscoveryUpdateMock.mockClear();
  refreshNativeAgentCommandsMock.mockClear();
  dispatchNativeAgentIntentMock.mockClear();
  enqueuePromptQueueMessageMock.mockClear();
  setResumableArchivedMock.mockClear();
  appCommandStore(paneLayoutStore).setState({
    environments: new Map(),
    hydration: new Map(),
    activeEnvironmentId: null,
  });
  appCommandStore(nativeAgentProjectionStore).getState().reset();
});

afterEach(() => {
  cleanup();
  appCommandStore(nativeAgentProjectionStore).getState().reset();
});

describe("useNativeAgentSession commands", () => {
  test("forwards archive and undo with the tab's identity to the backend", async () => {
    const { result } = renderSession();
    await act(async () => {
      await result.current.setResumableArchived("closed-thread", true);
      await result.current.setResumableArchived("closed-thread", false);
    });
    expect(setResumableArchivedMock.mock.calls.map((call) => call[0])).toEqual([
      {
        environmentId: "env-1",
        agent: "codex",
        logicalSessionKey: "env-env-1:tab-1",
        resumableSessionId: "closed-thread",
        archived: true,
      },
      {
        environmentId: "env-1",
        agent: "codex",
        logicalSessionKey: "env-env-1:tab-1",
        resumableSessionId: "closed-thread",
        archived: false,
      },
    ]);
  });

  test("applies the discovery catalogue state beside the command rows", async () => {
    transcriptUpdates = [() => transcriptSnapshot("t-1")];
    stateUpdates = [() => stateSnapshot("s-1")];
    discoveryUpdates = [() => discoverySnapshot("d-1", COMMANDS, READY)];
    const { result } = renderSession();
    await waitFor(() => expect(result.current.projection?.slashCommandCatalogue).toEqual(READY));
    expect(result.current.projection?.slashCommands).toEqual(COMMANDS);
  });

  test("keeps a discovery snapshot that lands before any projection exists", async () => {
    let releaseTranscript!: () => void;
    const heldTranscript = new Promise<NativeAgentTranscriptUpdate<TestMessage>>((resolve) => {
      releaseTranscript = () => resolve(transcriptSnapshot("t-1"));
    });
    let releaseState!: () => void;
    const heldState = new Promise<NativeAgentSessionStateUpdate>((resolve) => {
      releaseState = () => resolve(stateSnapshot("s-1"));
    });
    transcriptUpdates = [() => heldTranscript as never];
    stateUpdates = [() => heldState as never];
    const loading: NativeAgentCommandCatalogueState = {
      status: "loading",
      revision: 1,
      enhanced: true,
    };
    discoveryUpdates = [() => discoverySnapshot("d-1", [], loading)];
    const { result } = renderSession();
    await waitFor(() => expect(getNativeAgentDiscoveryUpdateMock).toHaveBeenCalled());
    await act(async () => {
      await Promise.resolve();
    });
    releaseTranscript();
    releaseState();
    await waitFor(() => expect(result.current.projection?.slashCommandCatalogue).toEqual(loading));
    expect(result.current.projection?.slashCommands).toEqual([]);
  });

  test("a legacy discovery view leaves the catalogue state absent", async () => {
    transcriptUpdates = [() => transcriptSnapshot("t-1")];
    stateUpdates = [() => stateSnapshot("s-1")];
    discoveryUpdates = [() => discoverySnapshot("d-1", COMMANDS)];
    const { result } = renderSession();
    await waitFor(() => expect(result.current.projection?.slashCommands).toEqual(COMMANDS));
    expect(result.current.projection?.slashCommandCatalogue).toBeUndefined();
  });

  test("refreshCommands asks the backend and installs the projection it returns", async () => {
    transcriptUpdates = [() => transcriptSnapshot("t-1")];
    stateUpdates = [() => stateSnapshot("s-1")];
    const { result } = renderSession();
    await waitFor(() => expect(result.current.projection).toBeTruthy());
    let outcome: Awaited<ReturnType<typeof result.current.refreshCommands>> | undefined;
    await act(async () => {
      outcome = await result.current.refreshCommands();
    });
    expect(outcome?.outcome).toBe("reread");
    expect(refreshNativeAgentCommandsMock).toHaveBeenCalledWith({
      environmentId: "env-1",
      agent: "codex",
      logicalSessionKey: "env-env-1:tab-1",
    });
    expect(result.current.projection?.slashCommandCatalogue?.lastRefresh?.outcome).toBe("reread");
  });

  test("dispatch and queue carry the intent and keep a command's argument bytes", async () => {
    transcriptUpdates = [() => transcriptSnapshot("t-1")];
    stateUpdates = [() => stateSnapshot("s-1")];
    const { result } = renderSession();
    await waitFor(() => expect(result.current.projection).toBeTruthy());
    const intent = {
      kind: "selected" as const,
      commandId: "codex:/review",
      bindingRevision: "rev-1",
    };
    const raw = "  /review\tsrc/a.ts \n  second line  ";
    await act(async () => {
      await result.current.send(raw, { requestId: "req-1", command: intent });
    });
    expect(dispatchNativeAgentIntentMock).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: "/review\tsrc/a.ts \n  second line  ",
        command: intent,
        requestId: "req-1",
      }),
    );

    await act(async () => {
      await result.current.enqueue(raw, { requestId: "req-2", command: intent });
    });
    expect(enqueuePromptQueueMessageMock).toHaveBeenCalledWith(
      "codex\0env-env-1:tab-1",
      "env-1",
      expect.objectContaining({
        id: "req-2",
        text: "/review\tsrc/a.ts \n  second line  ",
        command: intent,
        // A coordinator takes the user's zone from the prompt they queued.
        clientTimeZone: expect.any(String),
      }),
    );

    await act(async () => {
      await result.current.send("  plain text  ", { requestId: "req-3" });
    });
    const plain = dispatchNativeAgentIntentMock.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(plain.prompt).toBe("plain text");
    expect("command" in plain).toBe(false);
  });

  test("an accepted dispatch answers before its trailing read, which still counts as dispatching", async () => {
    transcriptUpdates = [() => transcriptSnapshot("t-1")];
    stateUpdates = [() => stateSnapshot("s-1")];
    const { result } = renderSession();
    await waitFor(() => expect(result.current.projection).toBeTruthy());
    await waitFor(() => expect(result.current.isRefreshing).toBe(false));
    // The read that follows the dispatch answers only when released.
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    transcriptUpdates = [
      async () => {
        await held;
        return transcriptSnapshot("t-2");
      },
    ];

    let outcome: Awaited<ReturnType<typeof result.current.send>> | undefined;
    await act(async () => {
      outcome = await result.current.send("Go", { requestId: "req-early" });
    });
    // UI-performance 2001, FB-1: the caller has its answer while the read runs.
    expect(outcome).toMatchObject({ outcome: "accepted", requestId: "req-early" });
    expect(result.current.isDispatching).toBe(true);

    await act(async () => {
      release();
      await held;
    });
    await waitFor(() => expect(result.current.isDispatching).toBe(false));
  });

  test("literal text is trimmed like any ordinary prompt", () => {
    expect(nativeSubmissionText("  /x y  ", { kind: "literal" })).toBe("/x y");
    expect(nativeSubmissionText("  /x y  ", { kind: "typed" })).toBe("/x y  ");
    expect(nativeSubmissionText("  /x y  ")).toBe("/x y");
  });
});

/*
 * Mixed-version: projections from a backend on either side of the command
 * catalogue (ff4026b4e, #827). Before it, discovery's commands section carried
 * display rows only (`name`, `description`, `source`, …) and no `catalogue`.
 */
describe("mixed-version: command fields from an older or newer backend", () => {
  function rawDiscovery(sections: Record<string, unknown>): NativeAgentDiscoveryUpdate {
    return {
      viewVersion: 1,
      status: "snapshot",
      token: "d-raw",
      value: { identity, sections },
    } as unknown as NativeAgentDiscoveryUpdate;
  }

  test("an older backend's display-only rows arrive without identity or catalogue state", async () => {
    const legacyRows = [
      { name: "/review", description: "Review changes", source: "project" },
      { name: "/skill:lint", source: "skill", scope: "session" },
    ];
    transcriptUpdates = [() => transcriptSnapshot("t-1")];
    stateUpdates = [() => stateSnapshot("s-1")];
    discoveryUpdates = [
      () => rawDiscovery({ commands: { availability: "ready", revision: 1, value: legacyRows } }),
    ];
    const { result } = renderSession();
    await waitFor(() =>
      expect(result.current.projection?.slashCommands).toEqual(legacyRows as never),
    );
    // No catalogue state: the composer keeps the pre-contract path (no intent).
    expect(result.current.projection?.slashCommandCatalogue).toBeUndefined();
    expect(result.current.runtimeError).toBeNull();
  });

  test("a backend without a commands section leaves both command fields absent", async () => {
    transcriptUpdates = [() => transcriptSnapshot("t-1")];
    stateUpdates = [() => stateSnapshot("s-1")];
    discoveryUpdates = [() => rawDiscovery({})];
    const { result } = renderSession();
    await waitFor(() => expect(getNativeAgentDiscoveryUpdateMock).toHaveBeenCalled());
    await waitFor(() => expect(result.current.projection).toBeTruthy());
    expect(result.current.projection?.slashCommands).toBeUndefined();
    expect(result.current.projection?.slashCommandCatalogue).toBeUndefined();
    expect(result.current.runtimeError).toBeNull();
  });

  test("unknown fields from a newer backend ride along without disturbing known ones", async () => {
    const rows = [{ ...COMMANDS[0]!, futureRowField: { anything: true } }];
    const catalogue = { ...READY, futureCatalogueField: "x" };
    transcriptUpdates = [() => transcriptSnapshot("t-1")];
    stateUpdates = [() => stateSnapshot("s-1")];
    discoveryUpdates = [
      () =>
        rawDiscovery({
          commands: {
            availability: "ready",
            revision: 1,
            value: rows,
            catalogue,
            futureSectionField: 1,
          },
        }),
    ];
    const { result } = renderSession();
    await waitFor(() =>
      expect(result.current.projection?.slashCommandCatalogue).toEqual(catalogue),
    );
    expect(result.current.projection?.slashCommands).toEqual(rows as never);
    expect(result.current.runtimeError).toBeNull();
  });
});
