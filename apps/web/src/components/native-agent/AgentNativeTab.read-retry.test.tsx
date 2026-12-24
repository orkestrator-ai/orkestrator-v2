/**
 * The red Retry on a failed read, and recovery of a parked request, on the
 * progressive view.
 *
 * Kept apart from `AgentNativeTab.progressive.test.tsx` (at the file-size
 * guideline) with a harness of its own. Retry after a failed read repeats the
 * read, never the session establishment that already succeeded; it waits for
 * capacity, has a deadline, and takes over from a stalled ordinary refresh so
 * automatic updates resume. Recovery of a parked request reads session state
 * from the provider, so a read that loaded the record cannot put it back.
 */
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import type {
  NativeAgentSessionStateUpdate,
  NativeAgentSessionStateView,
  NativeAgentTabData,
  NativeAgentTranscriptUpdate,
  NativeAgentViewIdentity,
} from "@orkestrator/protocol/native-agent";
import { nativeAgentCapabilities } from "@orkestrator/protocol/native-agent";
import type { NativeMessage } from "@/lib/chat/native-message-types";
import * as realBackend from "@/lib/backend";
import * as realVirtualizedMessageList from "@/components/chat/VirtualizedMessageList";
import { environmentStore } from "@/stores/environmentStore";
import { resetReadCoordinatorForTests } from "@/lib/read-coordinator";
import { installFakeReadCoordinator, type FakeClock } from "@/lib/testing/read-coordinator";
import { nativeAgentProjectionStore } from "@/stores/nativeAgentProjectionStore";
import { nativeComposeDraft, nativeComposeStore } from "@/stores/nativeComposeStore";
import { paneLayoutStore } from "@/stores/paneLayoutStore";
import { appCommandStore } from "@/test/app-command-store";
import { holdTimeouts } from "./held-timeouts.test-support";
import { installSessionWaitClock } from "./session-wait-clock.test-support";

interface TestMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  createdAt: string;
  parts: NativeMessage["parts"];
}

const realBackendSnapshot = { ...realBackend };
const realVirtualizedMessageListSnapshot = { ...realVirtualizedMessageList };

// The virtualizer renders nothing in jsdom; render the rows directly.
mock.module("@/components/chat/VirtualizedMessageList", () => ({
  ...realVirtualizedMessageListSnapshot,
  VirtualizedMessageList: (props: {
    messages: NativeMessage[];
    header?: unknown;
    footer?: unknown;
    emptyState?: unknown;
    computeItemKey: (index: number, message: NativeMessage) => string;
    renderMessage: (
      index: number,
      message: NativeMessage,
      previous: NativeMessage | null,
    ) => unknown;
  }) => (
    <div data-testid="progressive-transcript-list">
      {props.header as never}
      {props.messages.length === 0 ? (props.emptyState as never) : null}
      {props.messages.map((entry, index) => (
        <div key={props.computeItemKey(index, entry)} data-message-id={entry.id}>
          {
            props.renderMessage(
              index,
              entry,
              index > 0 ? (props.messages[index - 1] ?? null) : null,
            ) as never
          }
        </div>
      ))}
      {props.footer as never}
    </div>
  ),
}));

const identity: NativeAgentViewIdentity = {
  backendInstanceId: "backend-1",
  environmentId: "env-1",
  platform: "codex",
  logicalSessionKey: "env-env-1:tab-read-retry",
  providerSessionId: "codex-session",
  sourceGeneration: "generation-1",
};

type ReadInput = { freshSource?: boolean; forceSnapshot?: boolean };

let transcriptUpdates: Array<() => Promise<NativeAgentTranscriptUpdate<TestMessage>>> = [];
let fallbackTranscriptRead: (() => Promise<NativeAgentTranscriptUpdate<TestMessage>>) | undefined;
let stateUpdates: Array<() => Promise<NativeAgentSessionStateUpdate>> = [];
let fallbackStateRead: (() => Promise<NativeAgentSessionStateUpdate>) | undefined;
let transcriptInputs: ReadInput[] = [];
let stateInputs: ReadInput[] = [];
let dispatched: string[] = [];
let recoveryFailure: Error | undefined;
/** The backend's answer to Retry, when a test scripts one. */
let retryAnswer: (() => Promise<unknown>) | undefined;
let adoptionFailure: Error | undefined;
const adoptions = mock((input: { providerSessionId: string }) => input);

mock.module("@/lib/backend", () => ({
  ...realBackendSnapshot,
  getNativeAgentSyncCapabilities: async () => ({
    historyPagingVersions: [1],
    progressiveViewVersions: [1],
  }),
  ensureNativeAgentSession: async () => ({
    providerSessionId: identity.providerSessionId,
    logicalSessionKey: identity.logicalSessionKey,
    environmentId: identity.environmentId,
    agent: identity.platform,
  }),
  adoptNativeAgentSession: async (input: { providerSessionId: string }) => {
    adoptions(input);
    if (adoptionFailure) throw adoptionFailure;
    return {
      providerSessionId: input.providerSessionId,
      logicalSessionKey: identity.logicalSessionKey,
      environmentId: identity.environmentId,
      agent: identity.platform,
    };
  },
  getNativeAgentAuthStatus: async () => ({ authenticated: false }),
  getAgentAccountLogin: async () => ({ state: "idle" }),
  listAgentAccounts: async () => ({
    accounts: [],
    active: { claude: "default", codex: "default" },
  }),
  getNativeAgentTranscriptUpdate: async (input: ReadInput) => {
    transcriptInputs.push({ freshSource: input.freshSource, forceSnapshot: input.forceSnapshot });
    const next = transcriptUpdates.shift() ?? fallbackTranscriptRead;
    if (next) return next();
    return {
      viewVersion: 1,
      status: "unchanged",
      token: "transcript-unscripted",
      identity,
    } satisfies NativeAgentTranscriptUpdate<TestMessage>;
  },
  getNativeAgentSessionStateUpdate: async (input: ReadInput) => {
    stateInputs.push({ freshSource: input.freshSource, forceSnapshot: input.forceSnapshot });
    const next = stateUpdates.shift() ?? fallbackStateRead;
    if (next) return next();
    return {
      viewVersion: 1,
      status: "unchanged",
      token: "state-unscripted",
      identity,
    } satisfies NativeAgentSessionStateUpdate;
  },
  getNativeAgentDiscoveryUpdate: async () => ({
    viewVersion: 1,
    status: "snapshot",
    token: "discovery-1",
    value: { identity, sections: {} },
  }),
  getAgentHandoff: async () => null,
  retryNativeAgentDispatch: async () => {
    if (recoveryFailure) throw recoveryFailure;
    if (retryAnswer) return retryAnswer();
    return { outcome: "unknown", requestId: "steer-1", error: "Delivery still unknown" };
  },
  discardNativeAgentDispatch: async () => {
    if (recoveryFailure) throw recoveryFailure;
    return { discarded: true };
  },
  dispatchNativeAgentIntent: async (input: { prompt?: string }) => {
    dispatched.push(input.prompt ?? "");
    return { outcome: "accepted" as const, requestId: "request-1" };
  },
  getNativeAgentModelCatalog: async () => [],
  listNativeAgentResumableSessions: async () => [],
  getFileTree: async () => [],
  getLocalFileTree: async () => [],
}));

const { AgentNativeTab } = await import("./AgentNativeTab");
const { resetNativeAgentSyncCapabilityForTests } = await import("@/hooks/useNativeAgentSession");

afterAll(() => {
  resetNativeAgentSyncCapabilityForTests();
  mock.module("@/lib/backend", () => realBackendSnapshot);
  mock.module("@/components/chat/VirtualizedMessageList", () => realVirtualizedMessageListSnapshot);
});

// A genuine read failure. An overload refusal is not one: it leaves the
// conversation readable and is retried by the read backoff (native-read-delay).
const READ_FAILURE = "Provider read failed";

function message(id: string, content: string): TestMessage {
  return {
    id,
    role: "assistant",
    content,
    createdAt: "2026-09-09T00:00:00.000Z",
    parts: [{ type: "text", content }],
  };
}

function transcriptSnapshot(
  token: string,
  messages: TestMessage[],
): NativeAgentTranscriptUpdate<TestMessage> {
  return {
    viewVersion: 1,
    status: "snapshot",
    token,
    value: {
      identity,
      freshness: messages.length === 0 ? "empty" : "current",
      messages,
      historyEpoch: "epoch-1",
      historyComplete: true,
    },
  };
}

function stateSnapshot(
  token: string,
  extras: Partial<NativeAgentSessionStateView> = {},
): NativeAgentSessionStateUpdate {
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
      capabilities: nativeAgentCapabilities(identity.platform),
      notices: [],
      ...extras,
    },
  };
}

function parkedSteer(
  requestId: string,
  status?: "reconciling",
  phase: "running" | "idle" = "running",
): () => Promise<NativeAgentSessionStateUpdate> {
  return async () =>
    stateSnapshot(`parked-${requestId}-${status ?? "actionable"}`, {
      turn: { phase },
      recoverableDispatch: {
        kind: "steer",
        requestId,
        createdAt: "2026-12-01T00:00:00Z",
        ...(status ? { status } : {}),
      },
    });
}

const failedRead = async () =>
  ({
    viewVersion: 1,
    status: "unavailable",
    retryable: true,
    error: READ_FAILURE,
  }) as never;

function neverSettling<T>(): () => Promise<T> {
  return () => new Promise<T>(() => {});
}

beforeEach(() => {
  resetNativeAgentSyncCapabilityForTests();
  transcriptUpdates = [];
  fallbackTranscriptRead = undefined;
  stateUpdates = [];
  fallbackStateRead = undefined;
  transcriptInputs = [];
  stateInputs = [];
  dispatched = [];
  recoveryFailure = undefined;
  retryAnswer = undefined;
  adoptionFailure = undefined;
  adoptions.mockClear();
  appCommandStore(nativeComposeStore).setState({ drafts: new Map() });
  appCommandStore(environmentStore).setState({
    environments: [
      {
        id: "env-1",
        projectId: "project-1",
        name: "Read retry test",
        order: 0,
        setupPhase: "ready",
      } as never,
    ],
  });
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
  appCommandStore(nativeAgentProjectionStore).getState().reset();
});

/** Advance the read coordinator one running-turn poll at a time until `assertion` holds. */
async function pollUntil(clock: FakeClock, assertion: () => void, polls = 10): Promise<void> {
  for (let poll = 0; ; poll += 1) {
    try {
      assertion();
      return;
    } catch (error) {
      if (poll >= polls) throw error;
    }
    await act(() => clock.advance(500));
  }
}

function renderTab() {
  const data: NativeAgentTabData = {
    platform: identity.platform,
    environmentId: "env-1",
    containerId: "container-1",
    sessionId: identity.providerSessionId,
    isLocal: false,
  };
  return renderInAppCommandScope(<AgentNativeTab tabId="tab-read-retry" data={data} isActive />);
}

function currentDraft() {
  return nativeComposeDraft(
    appCommandStore(nativeComposeStore).getState(),
    identity.logicalSessionKey,
  );
}

function refreshStatuses() {
  return screen
    .queryAllByRole("status")
    .filter((element) => element.textContent?.includes("Refreshing"));
}

describe("AgentNativeTab read Retry", () => {
  test.each(["Retry steer", "Discard"])(
    "%s rechecks delivery after a lost response without submitting the next draft",
    async (action) => {
      installFakeReadCoordinator();
      transcriptUpdates = [async () => transcriptSnapshot("t", [message("m", "Completed")])];
      fallbackStateRead = parkedSteer("steer-1", undefined, "idle");
      renderTab();
      const button = await screen.findByRole("button", { name: action });
      fireEvent.input(screen.getByRole("textbox"), { target: { textContent: "Next request" } });
      expect(screen.getByRole("button", { name: "Send" }).hasAttribute("disabled")).toBe(true);
      expect(screen.getByText(/Send is paused/)).toBeTruthy();
      recoveryFailure = new TypeError("Load failed");
      fallbackStateRead = async () => stateSnapshot("released");
      const before = stateInputs.length;
      fireEvent.click(button);
      await waitFor(() =>
        expect(stateInputs.slice(before)).toContainEqual({
          freshSource: true,
          forceSnapshot: true,
        }),
      );
      const send = await screen.findByRole("button", { name: "Send" });
      await waitFor(() => expect(send.hasAttribute("disabled")).toBe(false));
      expect(screen.queryByRole("button", { name: "Discard" }) === null).toBe(true);
      expect(screen.queryByText(/Could not confirm the (retry|discard)/) === null).toBe(true);
      expect(currentDraft().text).toBe("Next request");
      expect(dispatched).toEqual([]);
      fireEvent.click(send);
      await waitFor(() => expect(dispatched).toEqual(["Next request"]));
    },
  );

  test("a failed recovery stays actionable and its error follows only that request", async () => {
    const { clock } = installFakeReadCoordinator();
    transcriptUpdates = [async () => transcriptSnapshot("t", [message("m", "Completed")])];
    fallbackStateRead = parkedSteer("steer-1", undefined, "idle");
    renderTab();
    const retry = await screen.findByRole("button", { name: "Retry steer" });
    const composer = screen.getByRole("textbox");
    fireEvent.input(composer, { target: { textContent: "Next request" } });
    recoveryFailure = new TypeError("Load failed");
    fireEvent.click(retry);
    await screen.findByText("Could not confirm the retry. Check your connection and try again.");
    expect(retry.hasAttribute("disabled")).toBe(false);
    expect(screen.getByRole("button", { name: "Discard" }).hasAttribute("disabled")).toBe(false);
    expect(screen.getByRole("button", { name: "Send" }).hasAttribute("disabled")).toBe(true);
    fallbackStateRead = parkedSteer("steer-2", "reconciling");
    // How long a dispatch must stay unconfirmed before the tab mentions it.
    const delay = holdTimeouts(2_000);
    try {
      await pollUntil(clock, () =>
        expect(screen.queryByText(/Could not confirm the retry/) === null).toBe(true),
      );
      expect(screen.queryByRole("button", { name: "Retry steer" }) === null).toBe(true);
      expect(screen.queryByText(/Confirming delivery with/) === null).toBe(true);
      // The lock is explained even though the retry before it failed.
      act(() => delay.elapse());
      expect(screen.getByText(/Confirming delivery with/)).toBeTruthy();
    } finally {
      delay.restore();
    }
    fireEvent.keyDown(composer, { key: "Enter" });
    expect(dispatched).toEqual([]);
    expect(currentDraft().text).toBe("Next request");
  });

  test.each(["state failure first", "transcript first"])(
    "a failed recheck after a lost retry keeps Send paused (%s)",
    async (order) => {
      installFakeReadCoordinator();
      transcriptUpdates = [async () => transcriptSnapshot("t", [message("m", "Completed")])];
      fallbackStateRead = parkedSteer("steer-1", undefined, "idle");
      renderTab();
      const retry = await screen.findByRole("button", { name: "Retry steer" });
      fireEvent.input(screen.getByRole("textbox"), { target: { textContent: "Next request" } });
      recoveryFailure = new TypeError("Load failed");
      const state = Promise.withResolvers<NativeAgentSessionStateUpdate>();
      const transcript = Promise.withResolvers<NativeAgentTranscriptUpdate<TestMessage>>();
      stateUpdates = [() => state.promise];
      transcriptUpdates = [() => transcript.promise];
      fallbackStateRead = failedRead;
      const stateBefore = stateInputs.length;
      const transcriptBefore = transcriptInputs.length;
      fireEvent.click(retry);
      await waitFor(() => {
        expect(stateInputs.length).toBeGreaterThan(stateBefore);
        expect(transcriptInputs.length).toBeGreaterThan(transcriptBefore);
      });
      const failure = failedRead();
      const snapshot = transcriptSnapshot("t2", [message("m", "Completed")]);
      await act(async () => {
        if (order === "state failure first") {
          state.resolve(await failure);
          await Promise.resolve();
          transcript.resolve(snapshot);
        } else {
          transcript.resolve(snapshot);
          await Promise.resolve();
          state.resolve(await failure);
        }
      });
      // Nothing authoritative said the steer was released: Send stays visible
      // and paused, and the failed read can be retried.
      const readRetry = await screen.findByRole("button", { name: "Retry" });
      expect(screen.getByRole("button", { name: "Send" }).hasAttribute("disabled")).toBe(true);
      if (order === "state failure first") {
        // The transcript snapshot carries no record, and a transcript grants
        // no Retry or Discard. Only the pause survives it.
        expect(screen.queryByRole("button", { name: "Retry steer" }) === null).toBe(true);
      }
      expect(dispatched).toEqual([]);
      fallbackStateRead = async () => stateSnapshot("released");
      fireEvent.click(readRetry);
      await waitFor(() =>
        expect(screen.getByRole("button", { name: "Send" }).hasAttribute("disabled")).toBe(false),
      );
      expect(currentDraft().text).toBe("Next request");
      expect(dispatched).toEqual([]);
    },
  );

  test("an unconfirmed new turn for a missed steer keeps its explanation", async () => {
    const { clock } = installFakeReadCoordinator();
    transcriptUpdates = [async () => transcriptSnapshot("t", [message("m", "Completed")])];
    fallbackStateRead = parkedSteer("steer-1", undefined, "idle");
    renderTab();
    const retry = await screen.findByRole("button", { name: "Retry steer" });
    const explanation =
      "The steering instruction was sent as a new turn and is still being reconciled.";
    retryAnswer = async () => ({ outcome: "unknown", requestId: "turn-b", error: explanation });
    // The steer settled and its replacement turn is the request parked now.
    fallbackStateRead = async () =>
      stateSnapshot("parked-turn-b", {
        turn: { phase: "running" },
        recoverableDispatch: {
          kind: "prompt",
          requestId: "turn-b",
          createdAt: "2026-12-01T00:00:01Z",
        },
      });
    fireEvent.click(retry);
    await screen.findByText(explanation);
    expect(screen.getByRole("button", { name: "Retry send" })).toBeTruthy();
    fallbackStateRead = async () => stateSnapshot("released", { turn: { phase: "running" } });
    await pollUntil(clock, () => expect(screen.queryByText(explanation) === null).toBe(true));
  });

  test("a refused new turn for a missed steer stays visible once the steer clears", async () => {
    installFakeReadCoordinator();
    transcriptUpdates = [async () => transcriptSnapshot("t", [message("m", "Completed")])];
    fallbackStateRead = parkedSteer("steer-1", undefined, "idle");
    renderTab();
    const retry = await screen.findByRole("button", { name: "Retry steer" });
    fireEvent.input(screen.getByRole("textbox"), { target: { textContent: "Next request" } });
    const refusal =
      "The steering instruction missed its turn and could not be sent as a new turn: bad request";
    retryAnswer = async () => ({ outcome: "rejected", error: refusal });
    fallbackStateRead = async () => stateSnapshot("released");
    fireEvent.click(retry);
    await screen.findByText(refusal);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Send" }).hasAttribute("disabled")).toBe(false),
    );
    expect(currentDraft().text).toBe("Next request");
    expect(dispatched).toEqual([]);
  });

  test("a stale retry answer is dropped once another client resolved the request", async () => {
    installFakeReadCoordinator();
    transcriptUpdates = [async () => transcriptSnapshot("t", [message("m", "Completed")])];
    fallbackStateRead = parkedSteer("steer-1", undefined, "idle");
    renderTab();
    const retry = await screen.findByRole("button", { name: "Retry steer" });
    fireEvent.input(screen.getByRole("textbox"), { target: { textContent: "Next request" } });
    const stale = "There is no recoverable dispatch for this session";
    retryAnswer = async () => {
      // Another client discarded the steer before the backend read it.
      fallbackStateRead = async () => stateSnapshot("released");
      return { outcome: "rejected", error: stale, stale: true };
    };
    fireEvent.click(retry);
    const send = await screen.findByRole("button", { name: "Send" });
    await waitFor(() => expect(send.hasAttribute("disabled")).toBe(false));
    expect(screen.queryByText(stale) === null).toBe(true);
    expect(currentDraft().text).toBe("Next request");
    expect(currentDraft().submissionError).toBeUndefined();
    expect(dispatched).toEqual([]);
  });

  test("Retry refreshes a parked steer without re-adopting or sending the draft", async () => {
    const { clock } = installFakeReadCoordinator();
    const deadline = installSessionWaitClock();
    try {
      transcriptUpdates = [async () => transcriptSnapshot("t", [message("m", "Saved reply")])];
      fallbackStateRead = parkedSteer("steer-1");
      renderTab();
      await screen.findByRole("button", { name: "Retry steer" });
      fallbackStateRead = failedRead;
      await pollUntil(clock, () => expect(screen.getByText(READ_FAILURE)).toBeTruthy());
      const composer = screen.getByRole("textbox");
      fireEvent.input(composer, { target: { textContent: "New draft" } });
      fireEvent.keyDown(composer, { key: "Enter" });
      await screen.findByText(/Resolve the unconfirmed message above/);
      expect(screen.getByText(READ_FAILURE)).toBeTruthy();
      const adoptedBefore = adoptions.mock.calls.length;
      stateUpdates = [neverSettling()];
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      await waitFor(() => expect(deadline.clock.pending).toBe(1));
      await act(() => deadline.clock.advance(15_000));
      await screen.findByText(/Reading the session state timed out/);
      fallbackStateRead = parkedSteer("steer-1");
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      await waitFor(() =>
        expect(screen.queryByRole("button", { name: "Retry" }) === null).toBe(true),
      );
      expect(adoptions.mock.calls.length).toBe(adoptedBefore);
      expect(transcriptInputs.at(-1)?.forceSnapshot).toBe(true);
      transcriptUpdates = [neverSettling(), neverSettling()];
      fireEvent.click(screen.getByRole("button", { name: "Retry steer" }));
      await screen.findByText("Delivery still unknown");
      // Recovery asks the provider: a state read in flight may have loaded
      // the record before it was settled.
      const stateReadsBefore = stateInputs.length;
      fallbackStateRead = async () => stateSnapshot("clear");
      fireEvent.click(screen.getByRole("button", { name: "Discard" }));
      await waitFor(() =>
        expect(screen.queryByRole("button", { name: "Retry steer" }) === null).toBe(true),
      );
      expect(
        stateInputs
          .slice(stateReadsBefore)
          .some((input) => input.freshSource === true && input.forceSnapshot === true),
      ).toBe(true);
      expect(screen.queryByText(/Resolve the unconfirmed message above/) === null).toBe(true);
      expect(currentDraft().text).toBe("New draft");
      expect(dispatched).toEqual([]);
      await act(() => deadline.clock.advance(15_000));
      expect(deadline.clock.pending).toBe(0);
    } finally {
      deadline.restore();
    }
  });

  test("Retry after both first reads fail reads again with a deadline, without re-adopting", async () => {
    installFakeReadCoordinator();
    const deadline = installSessionWaitClock();
    try {
      transcriptUpdates = [failedRead];
      stateUpdates = [failedRead];
      renderTab();
      await screen.findByText(READ_FAILURE);
      expect(adoptions).toHaveBeenCalledTimes(1);
      const transcriptBefore = transcriptInputs.length;
      const stateBefore = stateInputs.length;
      transcriptUpdates = [neverSettling()];
      stateUpdates = [neverSettling()];
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      // Both parts are manual reads: forced, so they wait for capacity, and
      // each has its own deadline.
      await waitFor(() => expect(deadline.clock.pending).toBe(2));
      expect(transcriptInputs.slice(transcriptBefore)).toEqual([
        { freshSource: undefined, forceSnapshot: true },
      ]);
      expect(stateInputs.slice(stateBefore)).toEqual([
        { freshSource: undefined, forceSnapshot: true },
      ]);
      await act(() => deadline.clock.advance(15_000));
      await screen.findByText(/timed out\. Try again\./);
      transcriptUpdates = [async () => transcriptSnapshot("t", [message("m", "Recovered")])];
      fallbackStateRead = async () => stateSnapshot("s");
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      await screen.findByText("Recovered");
      expect(adoptions).toHaveBeenCalledTimes(1);
    } finally {
      deadline.restore();
    }
  });

  test("Retry reconnects when establishing the session failed", async () => {
    installFakeReadCoordinator();
    adoptionFailure = new Error("Bridge unreachable");
    renderTab();
    await screen.findByText(/Bridge unreachable/);
    expect(adoptions).toHaveBeenCalledTimes(1);
    adoptionFailure = undefined;
    transcriptUpdates = [async () => transcriptSnapshot("t", [message("m", "Connected")])];
    fallbackStateRead = async () => stateSnapshot("s");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByText("Connected");
    expect(adoptions).toHaveBeenCalledTimes(2);
  });

  test("a Retry that supersedes a stalled ordinary refresh lets automatic updates resume", async () => {
    const { clock } = installFakeReadCoordinator();
    transcriptUpdates = [async () => transcriptSnapshot("t1", [message("m1", "First reply")])];
    fallbackStateRead = async () => stateSnapshot("s1", { turn: { phase: "running" } });
    renderTab();
    await screen.findByText("First reply");
    // An ordinary poll: its transcript part never answers and its state fails.
    fallbackTranscriptRead = neverSettling();
    fallbackStateRead = failedRead;
    await pollUntil(clock, () => expect(screen.getByText(READ_FAILURE)).toBeTruthy());
    fallbackTranscriptRead = undefined;
    transcriptUpdates = [async () => transcriptSnapshot("t2", [message("m1", "First reply")])];
    fallbackStateRead = async () => stateSnapshot("s2", { turn: { phase: "running" } });
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.queryByText(READ_FAILURE) === null).toBe(true));
    // New session data arrives through the ordinary polls, although the
    // superseded refresh's transcript part never resolves.
    transcriptUpdates = [
      async () =>
        transcriptSnapshot("t3", [message("m1", "First reply"), message("m2", "Fresh reply")]),
    ];
    await pollUntil(clock, () => expect(screen.getByText("Fresh reply")).toBeTruthy());
  });

  test("a slow Retry over an unsettled transcript announces its refresh once", async () => {
    installFakeReadCoordinator();
    fallbackTranscriptRead = async () => {
      throw new Error(READ_FAILURE);
    };
    fallbackStateRead = async () => stateSnapshot("s");
    renderTab();
    await screen.findByText(READ_FAILURE);
    transcriptUpdates = [neverSettling()];
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    // Past the 200 ms delay before the pinned progress row shows.
    await screen.findByText(/Refreshing .+ session…/, { selector: "div" });
    expect(refreshStatuses()).toHaveLength(1);
  });

  test("the waiting notice follows the parked request it refused for", async () => {
    transcriptUpdates = [async () => transcriptSnapshot("t", [message("m", "Saved reply")])];
    fallbackStateRead = parkedSteer("steer-1", "reconciling");
    const { clock } = installFakeReadCoordinator();
    renderTab();
    await screen.findByText("Saved reply");
    const composer = await screen.findByRole("textbox");
    fireEvent.input(composer, { target: { textContent: "Next" } });
    fireEvent.keyDown(composer, { key: "Enter" });
    await screen.findByText(/Waiting for .+ to confirm your last message/);
    // A different parked request did not refuse this draft yet.
    fallbackStateRead = parkedSteer("steer-2", "reconciling");
    await pollUntil(clock, () =>
      expect(screen.queryByText(/Waiting for .+ to confirm your last message/) === null).toBe(true),
    );
    fireEvent.keyDown(composer, { key: "Enter" });
    await screen.findByText(/Waiting for .+ to confirm your last message/);
    expect(dispatched).toEqual([]);
  });
});
