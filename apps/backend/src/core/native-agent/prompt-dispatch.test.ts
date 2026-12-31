import { describe, expect, mock, test } from "bun:test";
import {
  goalContinuationRequestId,
  renderGoalCarrier,
  type NativeAgentGoal,
} from "@orkestrator/protocol/native-agent-goal";
import {
  NativeAgentPromptDispatch,
  hasPendingTabTeardown,
  type NativeAgentPromptDispatchHost,
} from "./prompt-dispatch.js";
import {
  nativeAgentSessionStorageKey,
  type Environment,
  type NativeAgentRuntimeProvider,
  type PersistedNativeAgentPendingSteer,
  type PersistedNativeAgentSession,
  type StorageService,
} from "./service-shared.js";
import { AmbiguousPromptDispatchError } from "../agent-provider-contract.js";
import type { NativeAgentTurnLimits } from "../storage/native-deliveries.js";
import {
  PACKAGED_REVIEWER,
  packagedReviewPipelineRecord,
  pipelineSessionTabKey,
} from "./pipeline-review-turn-test-support.js";

const identity = {
  environmentId: "env-1",
  agent: "codex" as const,
  logicalSessionKey: "workflow-session",
};
const sessionKey = nativeAgentSessionStorageKey(
  identity.environmentId,
  identity.agent,
  identity.logicalSessionKey,
);

/**
 * A fake host whose every fence, lease and provider call appends to `events`,
 * so a test can read the order prompt dispatch takes them in.
 */
function harness(
  input: {
    agent?: "codex" | "pi";
    session?: Partial<PersistedNativeAgentSession>;
    provider?: Record<string, unknown>;
    storage?: Record<string, unknown>;
    environment?: Partial<Environment> | null;
    host?: Partial<NativeAgentPromptDispatchHost>;
  } = {},
) {
  const sessionIdentity = { ...identity, agent: input.agent ?? identity.agent };
  const sessionKey = nativeAgentSessionStorageKey(
    sessionIdentity.environmentId,
    sessionIdentity.agent,
    sessionIdentity.logicalSessionKey,
  );
  const events: string[] = [];
  /** The limits recorded for the turn being sent; null once they are withdrawn. */
  const turns: (NativeAgentTurnLimits | null)[] = [];
  let session = {
    ...sessionIdentity,
    key: sessionKey,
    providerSessionId: "provider-session",
    origin: "workflow",
    // A prompt after the first, so first-prompt naming reads nothing.
    dispatchedRequestIds: ["earlier"],
    ...input.session,
  } as PersistedNativeAgentSession;
  const provider = {
    agent: sessionIdentity.agent,
    status: async () => "idle",
    send: async (_id: string, _prompt: string, options: { requestId: string }) => {
      events.push(`send:${options.requestId}`);
    },
    ...input.provider,
  } as unknown as NativeAgentRuntimeProvider;
  const fence =
    (name: string) =>
    async <T>(_input: unknown, operation: () => Promise<T>) => {
      events.push(`${name}:enter`);
      try {
        return await operation();
      } finally {
        events.push(`${name}:exit`);
      }
    };
  const storage = {
    getEnvironment: async () =>
      input.environment === null
        ? null
        : ({ id: identity.environmentId, ...input.environment } as Environment),
    getNativeAgentSession: async (key: string) => (key === sessionKey ? session : null),
    getPromptQueue: async () => null,
    dispatchNativeAgentPromptOnce: async (
      _key: string,
      requestId: string,
      dispatch: (
        durable: PersistedNativeAgentSession,
        sending: (turn?: NativeAgentTurnLimits) => void,
      ) => Promise<{ dispatched: boolean }>,
      _pending: unknown,
      admit?: (durable: PersistedNativeAgentSession) => Promise<unknown>,
    ) => {
      events.push("lease:enter");
      try {
        await admit?.(session);
        const outcome = await dispatch(session, (turn) => turns.push(turn ?? null));
        if (outcome.dispatched)
          session = {
            ...session,
            dispatchedRequestIds: [...(session.dispatchedRequestIds ?? []), requestId],
          };
        return { session, dispatched: outcome.dispatched };
      } finally {
        events.push("lease:exit");
      }
    },
    dispatchNativeAgentSteerOnce: async (
      _key: string,
      _pending: PersistedNativeAgentPendingSteer,
      dispatch: (durable: PersistedNativeAgentSession) => Promise<unknown>,
    ) => {
      events.push("steer-lease:enter");
      try {
        return await dispatch(session);
      } finally {
        events.push("steer-lease:exit");
      }
    },
    clearPendingNativeAgentDispatch: async (_key: string, requestId: string) => {
      events.push(`clear-dispatch:${requestId}`);
      return true;
    },
    clearPendingNativeAgentSteer: async (_key: string, requestId: string) => {
      events.push(`clear-steer:${requestId}`);
      return true;
    },
    confirmNativeAgentDispatch: async () => true,
    retireNativeAgentDispatch: async () => true,
    ...input.storage,
  } as unknown as StorageService;
  const host: NativeAgentPromptDispatchHost = {
    storage,
    invoke: async () => undefined as never,
    options: {},
    environmentFence: {
      beginAgentWork: () => {
        events.push("environment:enter");
        return () => events.push("environment:exit");
      },
      assertAcceptsAgentWork: () => undefined,
    } as unknown as NativeAgentPromptDispatchHost["environmentFence"],
    catalogs: { readCommandsForDispatch: async () => ({ commands: [] }) } as never,
    projections: {
      invalidateProjection: (key: string) => events.push(`invalidate:${key}`),
      refreshProjectionState: async () => null,
      advanceProjectionEpoch: (key: string) => events.push(`advance:${key}`),
    } as unknown as NativeAgentPromptDispatchHost["projections"],
    promptQueues: {
      withSessionMutationIntent: fence("intent"),
      withSessionMutationFence: fence("mutation"),
      withSteerSend: (input: unknown, requestId: string, run: () => Promise<unknown>) =>
        fence(`send:${requestId}`)(input, run),
      withSessionWorkFence: fence("work"),
      scheduleAmbiguousSteerSettle: () => undefined,
    } as unknown as NativeAgentPromptDispatchHost["promptQueues"],
    observations: {
      beginDispatch: () => {
        events.push("observation:enter");
        return () => events.push("observation:exit");
      },
      recordDispatchAccepted: () => events.push("accepted"),
    } as unknown as NativeAgentPromptDispatchHost["observations"],
    launches: {
      recordObservedActivity: () => undefined,
    } as unknown as NativeAgentPromptDispatchHost["launches"],
    providerRegistry: {
      beginDispatch: () => events.push("registry:enter"),
      endDispatch: () => events.push("registry:exit"),
    } as unknown as NativeAgentPromptDispatchHost["providerRegistry"],
    turnRecovery: {
      appliesTo: () => false,
      claimManualPrompt: async () => undefined,
      releaseManualPrompt: () => undefined,
    } as unknown as NativeAgentPromptDispatchHost["turnRecovery"],
    goals: { command: async () => undefined } as unknown as NativeAgentPromptDispatchHost["goals"],
    handoffs: {
      pending: async () => undefined,
      markConsumed: async () => undefined,
    } as unknown as NativeAgentPromptDispatchHost["handoffs"],
    signInResends: {
      remember: () => undefined,
    } as unknown as NativeAgentPromptDispatchHost["signInResends"],
    now: () => 1_000,
    assertAcceptingWork: () => undefined,
    assertEnvironmentLive: async () => ({ id: identity.environmentId }) as Environment,
    assertProjectionInput: () => undefined,
    beginBridgeWork: () => {
      events.push("bridge:enter");
      return () => events.push("bridge:exit");
    },
    trustedSessionInput: async (value) => value,
    ensureSession: async () => session,
    provider: async () => provider,
    resolveProjectionSession: async () => ({
      key: sessionKey,
      session,
      provider,
      transient: false,
    }),
    applySessionHeldDispatchModel: async () => {
      events.push("admit");
      return undefined;
    },
    sessionTurnIsBusy: () => false,
    recordObservedTurnOutcome: async () => undefined,
    settleArtifactTurn: () => undefined,
    tabMailFor: async () => undefined,
    notifyPromptQueueChanged: () => undefined,
    wakeWaitingSteers: () => undefined,
    ...input.host,
  };
  return { dispatch: new NativeAgentPromptDispatch(host), events, turns, provider };
}

describe("NativeAgentPromptDispatch", () => {
  test("a prompt takes its fences and lease in one fixed order and releases them in reverse", async () => {
    const { dispatch, events } = harness();
    await dispatch.dispatchPrompt({ ...identity, prompt: "hello", requestId: "request-1" });
    expect(events).toEqual([
      "bridge:enter",
      "environment:enter",
      "mutation:enter",
      "registry:enter",
      "lease:enter",
      "admit",
      "observation:enter",
      "send:request-1",
      "accepted",
      "observation:exit",
      "lease:exit",
      "registry:exit",
      "mutation:exit",
      "environment:exit",
      "bridge:exit",
    ]);
  });

  test("a prompt refused at admission reads and changes nothing", async () => {
    const refuse = () => {
      throw new Error("refused");
    };
    const now = mock(() => 1_000);
    const prompt = { ...identity, prompt: "hello", requestId: "request-1" };
    const replaced = harness({ host: { now, beginBridgeWork: refuse } });
    await expect(replaced.dispatch.dispatchPrompt(prompt)).rejects.toThrow("refused");
    expect(replaced.events).toEqual([]);
    const restarting = harness({
      host: {
        now,
        environmentFence: {
          beginAgentWork: refuse,
        } as unknown as NativeAgentPromptDispatchHost["environmentFence"],
      },
    });
    await expect(restarting.dispatch.dispatchPrompt(prompt)).rejects.toThrow("refused");
    expect(restarting.events).toEqual(["bridge:enter", "bridge:exit"]);
    expect(now).not.toHaveBeenCalled();
  });

  // Remote shell access reads these limits while the turn is still being sent.
  test.each([
    ["accepted", null, [{ mode: "plan" }]],
    ["refused", new Error("refused"), [{ mode: "plan" }, null]],
    ["unknown", new AmbiguousPromptDispatchError("lost"), [{ mode: "plan" }]],
  ] as const)(
    "a turn's own mode is recorded before it is sent, and withdrawn only if it never ran (%s)",
    async (_outcome, failure, expected) => {
      let atSend: unknown;
      const { dispatch, turns } = harness({
        provider: {
          send: async () => {
            atSend = turns.slice();
            if (failure) throw failure;
          },
        },
      });
      await dispatch
        .dispatchPrompt({ ...identity, prompt: "hello", requestId: "request-1", mode: "plan" })
        .catch(() => undefined);
      expect(atSend).toEqual([{ mode: "plan" }]);
      expect(turns).toEqual([...expected]);
    },
  );

  test("a prompt admitted before a restart is refused unsent, even after waiting behind the session fence", async () => {
    let generation = 0;
    const gate = Promise.withResolvers<void>();
    const { dispatch, events } = harness({
      host: {
        environmentFence: {
          beginAgentWork: () => () => undefined,
          assertAcceptsAgentWork: () => undefined,
          runtimeGeneration: () => generation,
        } as unknown as NativeAgentPromptDispatchHost["environmentFence"],
        promptQueues: {
          withSessionMutationFence: async <T>(_input: unknown, run: () => Promise<T>) => {
            await gate.promise;
            return run();
          },
          withSessionMutationIntent: async <T>(_input: unknown, run: () => Promise<T>) => run(),
          withSessionWorkFence: async <T>(_input: unknown, run: () => Promise<T>) => run(),
          scheduleAmbiguousSteerSettle: () => undefined,
        } as unknown as NativeAgentPromptDispatchHost["promptQueues"],
      },
    });
    const sent = dispatch.dispatchPrompt({ ...identity, prompt: "hello", requestId: "held" });
    // A complete restart runs while the prompt waits behind earlier work.
    generation += 1;
    gate.resolve();
    await expect(sent).rejects.toThrow("The prompt was not sent");
    expect(events).not.toContain("send:held");
  });

  test("a send acknowledged after its runtime restarted is never published as working", async () => {
    let generation = 0;
    const activity: string[] = [];
    const { dispatch, events } = harness({
      provider: {
        send: async (_id: string, _prompt: string, options: { requestId: string }) => {
          events.push(`send:${options.requestId}`);
          // The restart settles stopped sessions while this send is on the wire.
          generation += 1;
        },
      },
      host: {
        environmentFence: {
          beginAgentWork: () => () => undefined,
          assertAcceptsAgentWork: () => undefined,
          runtimeGeneration: () => generation,
        } as unknown as NativeAgentPromptDispatchHost["environmentFence"],
        launches: {
          recordObservedActivity: (_key: string, value: { state: string }) =>
            activity.push(value.state),
        } as unknown as NativeAgentPromptDispatchHost["launches"],
      },
    });
    const session = await dispatch.dispatchPrompt({
      ...identity,
      prompt: "hello",
      requestId: "late",
    });
    // Recorded once as dispatched, so it is never sent again ...
    expect(session.dispatchedRequestIds).toContain("late");
    expect(events.filter((event) => event === "send:late")).toHaveLength(1);
    // ... but the retired runtime's acceptance is not live activity.
    expect(activity).toEqual([]);
    expect(events).not.toContain("accepted");
  });

  test.each(["queued", "sign-in resend", "changed sign-in session"] as const)(
    "handles a legacy brief goal carrier on %s",
    async (kind) => {
      const goal: NativeAgentGoal = {
        goalId: "goal-1",
        objective: "Restore a missing objective",
        providerSessionId: "provider-session",
        status: "active",
        iterations: 2,
        maxIterations: 5,
        noProgressStreak: 0,
        setAt: "2026-10-31T12:00:00.000Z",
        updatedAt: "2026-10-31T12:00:00.000Z",
        carrierContext: { providerSessionId: "provider-session", generation: "generation.0" },
      };
      const originalId = goalContinuationRequestId(goal.goalId, 1);
      const brief = renderGoalCarrier({ ...goal, iterations: 1 }, { brief: true });
      const resend = kind !== "queued";
      const sent: string[] = [];
      const remembered: string[] = [];
      const { dispatch } = harness({
        session: { goal, dispatchedRequestIds: resend ? [originalId] : ["earlier"] },
        provider: {
          send: async (_id: string, text: string) => {
            sent.push(text);
          },
        },
        host: {
          signInResends: {
            remember: (_session, _input, text) => {
              remembered.push(text);
            },
          },
        },
      });
      const dispatching = dispatch.dispatchPrompt({
        ...identity,
        prompt: resend ? `Previous context\n\n${brief}\n\nInteraction instructions` : brief,
        requestId: resend ? "sign-in-resend:1" : originalId,
        ...(resend
          ? {
              signInResendOf: originalId,
              requireProviderSessionId:
                kind === "changed sign-in session" ? "old-session" : "provider-session",
            }
          : {}),
        command: { kind: "literal" },
      });
      if (kind === "changed sign-in session") {
        await expect(dispatching).rejects.toThrow();
        expect(sent).toEqual([]);
      } else {
        await dispatching;
        expect(sent).toHaveLength(1);
        expect(sent[0]).toContain(goal.objective);
        expect(remembered).toEqual(sent);
        if (resend) {
          expect(sent[0]).toStartWith("Previous context");
          expect(sent[0]).toEndWith("Interaction instructions");
        }
      }
    },
  );

  test("Pi receives its staged capabilities on each turn", async () => {
    const plugins = [{ directory: "/staged/selected", treeDigest: "sha256:test" }];
    const lookups: unknown[][] = [];
    const sent: unknown[] = [];
    const { dispatch } = harness({
      agent: "pi",
      host: {
        options: {
          capabilitySessionPlugins: async (...args) => {
            lookups.push(args);
            return plugins;
          },
        },
      },
      provider: {
        send: async (
          _id: string,
          _prompt: string,
          options: { capabilityPlugins?: typeof plugins },
        ) => {
          sent.push(options.capabilityPlugins);
        },
      },
    });
    for (const requestId of ["pi-1", "pi-2"]) {
      await dispatch.dispatchPrompt({ ...identity, agent: "pi", prompt: "hello", requestId });
    }
    const expected = [identity.logicalSessionKey, identity.environmentId, "pi"];
    expect(lookups).toEqual([expected, expected]);
    expect(sent).toEqual([plugins, plugins]);
  });

  test("a failed Pi capabilities lookup refuses the turn before journaling or submitting", async () => {
    const { dispatch, events } = harness({
      agent: "pi",
      host: {
        options: {
          capabilitySessionPlugins: async () => {
            throw new Error("staging unavailable");
          },
        },
      },
    });
    await expect(
      dispatch.dispatchPrompt({
        ...identity,
        agent: "pi",
        prompt: "hello",
        requestId: "pi-failure",
      }),
    ).rejects.toThrow("capabilities could not be prepared");
    expect(events).not.toContain("lease:enter");
    expect(events).not.toContain("send:pi-failure");
  });

  test("the intent path takes the mutation intent before the same inner order", async () => {
    const { dispatch, events } = harness();
    const outcome = await dispatch.dispatchIntent({
      ...identity,
      prompt: "hello",
      requestId: "request-2",
    });
    expect(outcome).toEqual({ outcome: "accepted", requestId: "request-2" });
    expect(events.slice(0, 4)).toEqual([
      "bridge:enter",
      "environment:enter",
      "intent:enter",
      "bridge:enter",
    ]);
    expect(events.indexOf("mutation:enter")).toBeGreaterThan(events.indexOf("intent:enter"));
    expect(events.at(-1)).toBe("bridge:exit");
    expect(events.at(-3)).toBe("intent:exit");
  });

  test("a refused environment fence rejects the intent and releases the bridge", async () => {
    const { dispatch, events } = harness({
      host: {
        environmentFence: {
          beginAgentWork: () => {
            throw new Error("Environment is being replaced");
          },
          assertAcceptsAgentWork: () => undefined,
        } as unknown as NativeAgentPromptDispatchHost["environmentFence"],
      },
    });
    expect(
      await dispatch.dispatchIntent({ ...identity, prompt: "hello", requestId: "request-3" }),
    ).toEqual({ outcome: "rejected", error: "Environment is being replaced" });
    expect(events).toEqual(["bridge:enter", "bridge:exit"]);
  });

  test("a tab with pending teardown refuses the intent before taking it", async () => {
    const tabIdentity = { ...identity, logicalSessionKey: "env-env-1:tab-1" };
    const { dispatch, events } = harness({
      environment: { tabTeardownIntents: { "tab-1": {} } } as unknown as Partial<Environment>,
    });
    const outcome = await dispatch.dispatchIntent({
      ...tabIdentity,
      prompt: "hello",
      requestId: "request-4",
    });
    expect(outcome.outcome).toBe("rejected");
    expect(events).not.toContain("intent:enter");
  });

  test("a steer's send is marked around its storage lease, and a Retry only fenced", async () => {
    const { dispatch, events, provider } = harness();
    provider.performSessionAction = async () => {
      events.push("steer");
      return { outcome: "applied" };
    };
    const pending = {
      requestId: "steer-1",
      text: "now",
      inputDigest: "0".repeat(64),
      expectedRunId: "run-1",
      state: "prepared",
      createdAt: new Date(0).toISOString(),
    } as PersistedNativeAgentPendingSteer;
    const outcome = await dispatch.dispatchPersistedSteer(
      provider,
      "provider-session",
      sessionKey,
      pending,
    );
    expect(outcome).toEqual({ outcome: "applied" });
    expect(events).toEqual([
      "send:steer-1:enter",
      "steer-lease:enter",
      "steer",
      "steer-lease:exit",
      "send:steer-1:exit",
    ]);
    events.length = 0;
    await dispatch.dispatchPersistedSteer(provider, "provider-session", sessionKey, pending, {
      requirePending: true,
    });
    expect(events[0]).toBe("mutation:enter");
    expect(events.at(-1)).toBe("mutation:exit");
  });

  test("a steer for a replaced provider session is cleared without a provider call", async () => {
    const { dispatch, events, provider } = harness({
      provider: { performSessionAction: async () => ({ outcome: "applied" }) },
    });
    const outcome = await dispatch.dispatchPersistedSteer(
      provider,
      "an-older-session",
      sessionKey,
      { requestId: "steer-2" } as PersistedNativeAgentPendingSteer,
    );
    expect(outcome).toEqual({ outcome: "mismatch" });
    expect(events).toEqual(["clear-steer:steer-2"]);
  });

  test("settling a parked dispatch follows the provider's journal and nothing else", async () => {
    const parked = { pendingDispatch: { requestId: "parked" } } as never;
    for (const [status, expected] of [
      ["dispatched", "confirmed"],
      ["pending", "confirmed"],
      ["lost", "retired"],
      ["absent", undefined],
    ] as const) {
      const { dispatch } = harness({
        session: parked,
        provider: { dispatchStatus: async () => status },
      });
      expect(await dispatch.settleAmbiguousDispatch(identity, sessionKey, "parked")).toBe(expected);
    }
    // A provider with no journal cannot answer, and a different parked id is left alone.
    expect(
      await harness({ session: parked }).dispatch.settleAmbiguousDispatch(
        identity,
        sessionKey,
        "parked",
      ),
    ).toBeUndefined();
    expect(
      await harness({
        session: parked,
        provider: { dispatchStatus: async () => "dispatched" },
      }).dispatch.settleAmbiguousDispatch(identity, sessionKey, "another"),
    ).toBeUndefined();
  });

  test("discard clears the parked steer or dispatch the caller was shown", async () => {
    const steer = harness({ session: { pendingSteer: { requestId: "steer-3" } } as never });
    expect(
      await steer.dispatch.discardRecoverableDispatch({ ...identity, requestId: "steer-3" }),
    ).toEqual({ discarded: true });
    // The epoch moves so no state read that loaded the record can answer.
    expect(steer.events).toEqual(["clear-steer:steer-3", `advance:${sessionKey}`]);
    const prompt = harness({ session: { pendingDispatch: { requestId: "prompt-3" } } as never });
    await prompt.dispatch.discardRecoverableDispatch({ ...identity, requestId: "prompt-3" });
    expect(prompt.events).toEqual(["clear-dispatch:prompt-3", `advance:${sessionKey}`]);
  });

  test.each([
    ["an attached packaged reviewer", true],
    ["an ordinary plan tab", false],
  ] as const)("a follow-up typed into %s", async (_label, attached) => {
    const sent: Array<{ mode?: string; readOnly?: boolean }> = [];
    const prepared: Array<{ readOnly?: boolean }> = [];
    const { dispatch } = harness({
      session: {
        logicalSessionKey: attached
          ? pipelineSessionTabKey(identity.environmentId, PACKAGED_REVIEWER.sessionKey)
          : `env-${identity.environmentId}:agent-tab`,
        providerSessionId: PACKAGED_REVIEWER.sdkSessionId,
        controls: { mode: "plan" },
      } as Partial<PersistedNativeAgentSession>,
      storage: { getBuildPipeline: async () => packagedReviewPipelineRecord() },
      provider: {
        prepareDispatch: async (_id: string, options: { readOnly?: boolean }) => {
          prepared.push(options);
        },
        send: async (_id: string, _prompt: string, options: (typeof sent)[number]) => {
          sent.push(options);
        },
      },
    });
    // The tab shows the session's own Plan selection, or a Build one it can no longer change.
    await dispatch.dispatchPrompt({
      ...identity,
      prompt: "Why?",
      requestId: "follow-up",
      mode: "build",
    });
    expect(sent).toHaveLength(1);
    if (attached) {
      expect(sent[0]).toMatchObject({ mode: "plan", readOnly: true });
      expect(prepared[0]?.readOnly).toBe(true);
    } else {
      expect(sent[0]?.mode).toBe("build");
      expect(sent[0]?.readOnly).toBeUndefined();
      expect(prepared[0]?.readOnly).toBeUndefined();
    }
  });

  test("hasPendingTabTeardown matches only the environment's own tab keys", () => {
    const environment = {
      id: "env-1",
      tabTeardownIntents: { "tab-1": {} },
    } as unknown as Environment;
    expect(hasPendingTabTeardown(environment, "env-env-1:tab-1")).toBe(true);
    expect(hasPendingTabTeardown(environment, "env-env-1:tab-2")).toBe(false);
    expect(hasPendingTabTeardown(environment, "workflow-session")).toBe(false);
    expect(hasPendingTabTeardown(null, "env-env-1:tab-1")).toBe(false);
  });
});
