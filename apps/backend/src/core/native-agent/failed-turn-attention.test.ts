/**
 * The unread reason a turn's end records, per platform: a turn that ended on
 * the provider's terminal error rings `agent_failed`, never "the agent
 * completed its work"; a turn the user stopped, or one that finished, rings
 * `agent_finished`.
 *
 * The bridge platforms run through the real HTTP provider against a stubbed
 * bridge, so each one's activity answer is parsed the way it is in
 * production; each bridge's own suite covers the field it sends. OpenCode's provider reads an SDK client, so it is a stub with
 * the same contract: idle lifecycle, failure kept on the request's answer.
 */
import { describe, expect, mock, spyOn, test } from "bun:test";
import type { BuildPipelineAgent } from "@orkestrator/protocol/build-pipeline";
import {
  claudeConnection,
  codexConnection,
  cursorConnection,
  grokConnection,
  httpProvider,
  piConnection,
} from "../agent-provider-test-support.js";
import {
  ProviderUnavailableError,
  TURN_STOPPED_BY_USER_MESSAGE,
} from "../agent-provider-contract.js";
import { collaborators } from "./service-test-collaborators.js";
import { deferred } from "../recurring/test-support.js";
import type { BridgeConnection, NativeAgentRuntimeProvider } from "./provider.js";
import { ACTIVITY_RETRY_CEILING_MS, nativeAgentSessionStorageKey } from "./service-shared.js";
import {
  OPENCODE2_RUN_CUT_SHORT_MESSAGE,
  OPENCODE2_UNSETTLED_RUN_GRACE_MS,
  OpenCodeEnvironmentProvider,
} from "../opencode2/environment-provider.js";
import type { OpenCode2Provider } from "../opencode2/provider.js";
import type { OpenCode2Message } from "../opencode2/types.js";
import {
  captureWarnings,
  createProviderStub,
  withService,
} from "./service-projection-test-support.js";

const key = (agent: BuildPipelineAgent) => nativeAgentSessionStorageKey("env-1", agent, "tab-1");

/** One turn: `working`, then `idle` with the given session snapshot. */
async function endTurn(
  agent: BuildPipelineAgent,
  provider: NativeAgentRuntimeProvider,
  finish: () => void,
  options: { requestId?: string } = {},
) {
  let reason: unknown;
  await withService(
    { prefix: `orkestrator-failed-turn-${agent}-`, provider: async () => provider },
    async ({ storage, service }) => {
      await storage.adoptNativeAgentSession({
        key: key(agent),
        environmentId: "env-1",
        agent,
        logicalSessionKey: "tab-1",
        providerSessionId: "provider-1",
      });
      if (options.requestId) {
        await storage.dispatchNativeAgentPromptOnce(key(agent), options.requestId, async () => {});
      }
      await service.reconcileAgentActivity();
      expect((await storage.getEnvironment("env-1"))?.hasUnreadWork).not.toBe(true);
      finish();
      await service.reconcileAgentActivity();
      const environment = await storage.getEnvironment("env-1");
      expect(environment?.hasUnreadWork).toBe(true);
      reason = environment?.unreadReason;
    },
  );
  return reason;
}

/**
 * A bridge that answers its no-touch activity route (single and batch) and the
 * dispatch journal, nothing else: only a failed turn may read the session.
 */
function bridge(
  connection: BridgeConnection,
  ended: { turnFailed?: boolean },
  journal?: { status: number; turn?: Record<string, unknown> },
) {
  let observation: Record<string, unknown> = { activity: "working" };
  const { provider, requests } = httpProvider(async (url, init) => {
    const { pathname } = new URL(url);
    if (pathname === "/session/provider-1/activity") return Response.json(observation);
    if (pathname === "/sessions/activity") {
      const { sessionIds } = JSON.parse(String(init.body)) as { sessionIds: string[] };
      return Response.json({
        version: 1,
        observations: Object.fromEntries(sessionIds.map((id) => [id, observation])),
      });
    }
    if (pathname === "/session/provider-1/dispatch" && journal) {
      return Response.json(
        { dispatch: "dispatched", ...(journal.turn ? { turn: journal.turn } : {}) },
        { status: journal.status },
      );
    }
    return new Response("not found", { status: 404 });
  }, connection);
  return {
    provider,
    paths: () => requests.map(({ url }) => new URL(url).pathname),
    finish: () => {
      observation = { activity: "idle", ...ended };
    },
  };
}

const BRIDGE_PLATFORMS = [
  claudeConnection,
  codexConnection,
  cursorConnection,
  grokConnection,
  piConnection,
] as const;

const NO_TOUCH_PATHS = new Set([
  "/session/provider-1/activity",
  "/sessions/activity",
  "/session/provider-1/dispatch",
  "/event/subscribe",
]);

describe("failed turn unread reason", () => {
  for (const connection of BRIDGE_PLATFORMS) {
    test(`${connection.agent}: a turn that ended on an error rings agent_failed`, async () => {
      const { provider, finish, paths } = bridge(connection, { turnFailed: true });
      expect(await endTurn(connection.agent, provider, finish)).toBe("agent_failed");
      // Failed by the no-touch observation. Its cause is one read of the
      // session's own state, which this bridge refuses without losing the mark.
      expect(paths().filter((path) => !NO_TOUCH_PATHS.has(path))).toEqual([
        connection.agent === "claude" ? "/session/provider-1" : "/session/provider-1/status",
      ]);
    });

    test(`${connection.agent}: a finished or user-stopped turn rings agent_finished`, async () => {
      // Every bridge settles a stop the user asked for to idle with no error.
      const { provider, finish } = bridge(connection, {});
      expect(await endTurn(connection.agent, provider, finish)).toBe("agent_finished");
    });
  }

  test("grok: a turn the bridge cut short reads idle and still rings agent_failed", async () => {
    const { provider, finish } = bridge(
      grokConnection,
      {},
      { status: 200, turn: { state: "failed", error: "grok cancelled the turn" } },
    );
    expect(await endTurn("grok", provider, finish, { requestId: "req-1" })).toBe("agent_failed");
  });

  for (const turn of [
    undefined,
    { state: "completed" },
    { state: "failed", error: TURN_STOPPED_BY_USER_MESSAGE },
  ]) {
    test(`grok: a dispatched turn with ${JSON.stringify(turn)} rings agent_finished`, async () => {
      const { provider, finish, paths } = bridge(grokConnection, {}, { status: 200, turn });
      expect(await endTurn("grok", provider, finish, { requestId: "req-1" })).toBe(
        "agent_finished",
      );
      expect(paths()).toContain("/session/provider-1/dispatch");
      expect(paths().every((path) => NO_TOUCH_PATHS.has(path))).toBe(true);
    });
  }

  describe("opencode", () => {
    function openCode(terminalError: string | null) {
      let activity: "working" | "idle" = "working";
      const { provider } = createProviderStub("opencode", {
        activity: async () => activity,
        status: async () => (activity === "working" ? "running" : "idle"),
      });
      Object.assign(provider, { turnTerminalError: async () => terminalError });
      return {
        provider,
        finish: () => {
          activity = "idle";
        },
      };
    }

    test("a failure kept on the request's answer rings agent_failed", async () => {
      const { provider, finish } = openCode("Provider returned 401");
      expect(await endTurn("opencode", provider, finish, { requestId: "req-1" })).toBe(
        "agent_failed",
      );
    });

    test("a turn the user stopped rings agent_finished", async () => {
      const { provider, finish } = openCode(TURN_STOPPED_BY_USER_MESSAGE);
      expect(await endTurn("opencode", provider, finish, { requestId: "req-1" })).toBe(
        "agent_finished",
      );
    });

    test("a turn that answered rings agent_finished", async () => {
      const { provider, finish } = openCode(null);
      expect(await endTurn("opencode", provider, finish, { requestId: "req-1" })).toBe(
        "agent_finished",
      );
    });
  });
});

describe("the next turn of a tab whose turn failed", () => {
  type End = "failed" | "finished" | "stopped";
  type Context = Parameters<Parameters<typeof withService>[1]>[0];

  /** Runs `req-1` to a failure, then hands over a way to run more turns. */
  async function afterFailure(
    agent: "claude" | "codex" | "opencode" | "pi",
    body: (
      context: Context & {
        provider: NativeAgentRuntimeProvider;
        failedAt: string;
        rung: ReturnType<typeof mock>;
        turn: (requestId: string, end: End, during?: () => Promise<void>) => Promise<void>;
      },
    ) => Promise<void>,
  ) {
    let activity: "working" | "waiting" | "idle" = "idle";
    let end: End = "finished";
    const { provider } = createProviderStub(agent);
    provider.observeActivity = async () =>
      activity === "idle" && (agent === "codex" || agent === "pi") && end === "failed"
        ? { state: "idle", turnFailed: true }
        : { state: activity };
    if (agent === "opencode") {
      provider.turnTerminalError = async () =>
        end === "failed"
          ? "Provider failed"
          : end === "stopped"
            ? TURN_STOPPED_BY_USER_MESSAGE
            : null;
    }
    await withService(
      { prefix: "ork-next-turn-", provider: async () => provider },
      async (context) => {
        const { storage, service } = context;
        await storage.adoptNativeAgentSession({
          key: key(agent),
          environmentId: "env-1",
          agent,
          logicalSessionKey: "tab-1",
          providerSessionId: "provider-1",
        });
        const rung = mock();
        const unsubscribe = storage.addEnvironmentAttentionListener(rung);
        const turn = async (requestId: string, how: End, during?: () => Promise<void>) => {
          await storage.dispatchNativeAgentPromptOnce(key(agent), requestId, async () => {});
          activity = "working";
          await service.reconcileAgentActivity();
          await during?.();
          // Claude's turn says how it ended only through the recorded outcome.
          // A stop leaves no error behind, so its turn is recorded as completed.
          if (agent === "claude") {
            await storage.recordNativeAgentTurnOutcome(key(agent), "provider-1", {
              requestId,
              outcome: how === "failed" ? "failed" : "completed",
              observedAt: new Date().toISOString(),
            });
          }
          activity = "idle";
          end = how;
          await service.reconcileAgentActivity();
        };
        await turn("req-1", "failed");
        const [entry] = (await storage.getEnvironment("env-1"))!.unreadSessionEntries!;
        expect(entry).toMatchObject({ sessionKey: "tab-1", reason: "agent_failed" });
        expect(rung).toHaveBeenCalledTimes(1);
        try {
          await body({ ...context, provider, failedAt: entry!.activityAt, rung, turn });
        } finally {
          unsubscribe();
        }
      },
    );
  }
  const entries = async ({ storage }: Pick<Context, "storage">) =>
    (await storage.getEnvironment("env-1"))!.unreadSessionEntries;

  for (const agent of ["claude", "codex", "opencode"] as const) {
    test(`${agent}: a finished turn replaces the failure, and a new failure rings`, async () => {
      await afterFailure(agent, async ({ storage, turn, rung }) => {
        await turn("req-2", "finished");
        expect(await storage.getEnvironment("env-1")).toMatchObject({
          hasUnreadWork: true,
          unreadReason: "agent_finished",
          unreadSessionEntries: [{ sessionKey: "tab-1", reason: "agent_finished" }],
        });
        expect(rung).toHaveBeenCalledTimes(1);
        await turn("req-3", "failed");
        expect((await storage.getEnvironment("env-1"))!.unreadReason).toBe("agent_failed");
        expect(rung).toHaveBeenCalledTimes(2);
      });
    });
  }

  const kept = (failedAt: string) => [
    { sessionKey: "tab-1", reason: "agent_failed" as const, activityAt: failedAt },
  ];

  test("a stopped turn keeps it, at its own time", async () => {
    await afterFailure("codex", async ({ storage, turn, failedAt }) => {
      await turn("req-2", "finished", async () => {
        await storage.recordNativeAgentTurnInterrupt(key("codex"), "provider-1", "req-2");
      });
      expect(await entries({ storage })).toEqual(kept(failedAt));
    });
  });

  test("so does a stopped turn whose recorded outcome says completed", async () => {
    await afterFailure("claude", async ({ storage, turn, failedAt }) => {
      await turn("req-2", "stopped", async () => {
        await storage.recordNativeAgentTurnInterrupt(key("claude"), "provider-1", "req-2");
      });
      const session = await storage.getNativeAgentSession(key("claude"));
      expect(session!.turnOutcomes!.at(-1)).toMatchObject({
        requestId: "req-2",
        outcome: "completed",
      });
      expect(await entries({ storage })).toEqual(kept(failedAt));
      await turn("req-3", "finished");
      expect(await entries({ storage })).toMatchObject([{ reason: "agent_finished" }]);
    });
  });

  for (const [journal, answer] of [
    ["cannot be read", () => Promise.reject(new Error("journal unreadable"))],
    ["does not know the request", async () => "unknown" as const],
  ] as const) {
    test(`so does an idle session whose dispatch journal ${journal}`, async () => {
      await afterFailure("pi", async ({ storage, provider, turn, failedAt }) => {
        provider.dispatchStatus = answer;
        await turn("req-2", "finished");
        expect(await entries({ storage })).toEqual(kept(failedAt));
        provider.dispatchStatus = async () => "dispatched";
        await turn("req-3", "finished");
        expect(await entries({ storage })).toMatchObject([{ reason: "agent_finished" }]);
      });
    });
  }

  test("so does a stop storage has not recorded yet", async () => {
    await afterFailure("codex", async ({ storage, service, turn, failedAt }) => {
      await turn("req-2", "finished", async () => {
        collaborators(service).promptQueues.fenceTurnInterrupt(key("codex"), "provider-1", "req-2");
      });
      expect(await entries({ storage })).toEqual(kept(failedAt));
    });
  });

  test("so does a stop only the provider reports", async () => {
    await afterFailure("opencode", async ({ storage, turn, failedAt }) => {
      await turn("req-2", "stopped");
      expect(await entries({ storage })).toEqual(kept(failedAt));
    });
  });

  test("so does a turn cut off by a stop of its runtime", async () => {
    await afterFailure("codex", async ({ storage, service, turn, failedAt }) => {
      await turn("req-2", "finished", () => service.runtimeStopRequested("env-1"));
      expect(await entries({ storage })).toEqual(kept(failedAt));
    });
  });

  test("a question covers it until the turn is stopped or finishes", async () => {
    await afterFailure("codex", async ({ storage, turn, failedAt }) => {
      const ask = () =>
        storage
          .recordEnvironmentAgentAttention(
            "env-1",
            [`question-${Math.random()}`],
            new Date().toISOString(),
            "agent_question",
            "tab-1",
          )
          .then(async () => {
            expect(await entries({ storage })).toMatchObject([
              { reason: "agent_question", failedAt },
            ]);
          });
      await turn("req-2", "finished", async () => {
        await ask();
        await storage.recordNativeAgentTurnInterrupt(key("codex"), "provider-1", "req-2");
      });
      expect(await entries({ storage })).toEqual(kept(failedAt));
      await turn("req-3", "finished", ask);
      const [entry] = (await entries({ storage }))!;
      expect(entry).toMatchObject({ reason: "agent_finished" });
      expect(entry).not.toHaveProperty("failedAt");
    });
  });
});

describe("completion outcome reconciliation", () => {
  for (const agent of ["opencode", "grok"] as const) {
    test(`${agent}: an unavailable outcome retries the idle edge once evidence settles`, async () => {
      let now = 1_000;
      let activity: "working" | "idle" = "working";
      const journal = { status: 503, turn: { state: "failed", error: "Provider failed" } };
      const http = bridge(grokConnection, {}, journal);
      const stub = createProviderStub(agent, { activity: async () => activity });
      const outcome = mock(async () => {
        if (outcome.mock.calls.length === 1)
          throw new ProviderUnavailableError("Outcome settling", { retryAfterMs: 10_000 });
        return "Provider failed";
      });
      stub.provider.turnTerminalError = outcome;
      const provider = agent === "grok" ? http.provider : stub.provider;
      const providerFactory = mock(async () => provider);
      await captureWarnings(() =>
        withService(
          { prefix: "ork-outcome-retry-", provider: providerFactory, now: () => now },
          async ({ storage, service }) => {
            await storage.adoptNativeAgentSession({
              key: key(agent),
              environmentId: "env-1",
              agent,
              logicalSessionKey: "tab-1",
              providerSessionId: "provider-1",
            });
            await storage.dispatchNativeAgentPromptOnce(key(agent), "req-1", async () => {});
            await service.reconcileAgentActivity();
            const completions = spyOn(storage, "recordEnvironmentSessionCompletion");
            activity = "idle";
            http.finish();
            await service.reconcileAgentActivity();
            expect(completions).not.toHaveBeenCalled();
            expect((await storage.getEnvironment("env-1"))?.hasUnreadWork).not.toBe(true);
            expect(service.sessionActivitySnapshot("env-1", agent, "tab-1")).toBe("working");
            const retryAt = collaborators(service)
              .launches.forTesting()
              .activityRetryAt.get(`env-1\0${agent}`)!;
            expect(retryAt).toBeGreaterThan(now);
            if (agent === "opencode") expect(retryAt).toBe(now + 10_000);
            const reads = agent === "grok" ? http.paths().length : outcome.mock.calls.length;
            now = retryAt - 1;
            await service.reconcileAgentActivity();
            expect(agent === "grok" ? http.paths().length : outcome.mock.calls.length).toBe(reads);
            journal.status = 200;
            now = retryAt;
            await service.reconcileAgentActivity();
            await service.reconcileAgentActivity();
            expect(completions.mock.calls.map((call) => call[2])).toEqual(["agent_failed"]);
            expect((await storage.getEnvironment("env-1"))?.unreadReason).toBe("agent_failed");
            expect(providerFactory).toHaveBeenCalledTimes(1);
            if (agent === "grok")
              expect(http.paths().every((path) => NO_TOUCH_PATHS.has(path))).toBe(true);
          },
        ),
      );
    });
  }

  for (const invalidation of ["runtime stop", "provider generation"] as const) {
    test(`a pending outcome cannot record attention after ${invalidation}`, async () => {
      let activity: "working" | "idle" = "working";
      const entered = deferred<void>();
      const outcome = deferred<string | null>();
      const { provider } = createProviderStub("opencode", { activity: async () => activity });
      provider.turnTerminalError = async () => {
        entered.resolve();
        return outcome.promise;
      };
      await withService(
        { prefix: "ork-outcome-fence-", provider: async () => provider },
        async ({ storage, service }) => {
          await storage.adoptNativeAgentSession({
            key: key("opencode"),
            environmentId: "env-1",
            agent: "opencode",
            logicalSessionKey: "tab-1",
            providerSessionId: "provider-1",
          });
          await storage.dispatchNativeAgentPromptOnce(key("opencode"), "req-1", async () => {});
          await service.reconcileAgentActivity();
          const completions = spyOn(storage, "recordEnvironmentSessionCompletion");
          activity = "idle";
          const sweep = service.reconcileAgentActivity();
          try {
            await entered.promise;
            if (invalidation === "runtime stop") await service.environmentRuntimeStopped("env-1");
            else
              collaborators(service).providerRegistry.evict(
                { environmentId: "env-1", agent: "opencode" },
                provider,
              );
          } finally {
            outcome.resolve("Provider failed");
            await sweep;
          }
          expect(completions).not.toHaveBeenCalled();
          expect((await storage.getEnvironment("env-1"))?.hasUnreadWork).not.toBe(true);
        },
      );
    });
  }

  test("a newly observed peer cannot overwrite a failed session's attention", async () => {
    let activity: "working" | "idle" = "working";
    const { provider } = createProviderStub("codex");
    provider.observeActivity = async () => ({
      state: activity,
      ...(activity === "idle" ? { turnFailed: true as const } : {}),
    });
    await withService(
      { prefix: "ork-outcome-aggregate-", provider: async () => provider },
      async ({ storage, service }) => {
        await storage.adoptNativeAgentSession({
          key: key("codex"),
          environmentId: "env-1",
          agent: "codex",
          logicalSessionKey: "tab-1",
          providerSessionId: "provider-1",
        });
        await service.reconcileAgentActivity();
        await storage.adoptNativeAgentSession({
          key: nativeAgentSessionStorageKey("env-1", "codex", "tab-2"),
          environmentId: "env-1",
          agent: "codex",
          logicalSessionKey: "tab-2",
          providerSessionId: "provider-2",
        });
        activity = "idle";
        await service.reconcileAgentActivity();
        const environment = await storage.getEnvironment("env-1");
        expect(environment?.agentActivitySources?.["native-agent"]?.state).toBe("idle");
        expect(environment?.hasUnreadWork).toBe(true);
        expect(environment?.unreadReason).toBe("agent_failed");
      },
    );
  });

  test("a lifecycle-only error records a failed completion", async () => {
    let failed = false;
    const { provider } = createProviderStub("codex", {
      status: async () => (failed ? "error" : "running"),
    });
    expect(
      await endTurn("codex", provider, () => {
        failed = true;
      }),
    ).toBe("agent_failed");
  });
});

describe("an OpenCode run its killed server never settled", () => {
  // The replacement server reads idle and never writes the run's boundary
  // row. The real provider's grace decides; only its server is a stub.
  test("the bell retries through the grace, then rings agent_failed and the outcome records it", async () => {
    let now = 1_000_000;
    let activity: "working" | "idle" = "working";
    const rows: OpenCode2Message[] = [
      {
        id: "user-1",
        type: "user",
        text: "x",
        time: { created: 1 },
        metadata: { orkestrator: { requestId: "req-1" } },
      } as OpenCode2Message,
    ];
    const server = {
      messages: async () => rows,
      activity: async () => activity,
      registerSession: () => {},
      dispose: async () => {},
    } as unknown as OpenCode2Provider;
    const openCode = new OpenCodeEnvironmentProvider({
      connection: async () => ({
        baseUrl: "http://127.0.0.1:1",
        password: "pw",
        directory: "/work",
        generation: "g1",
      }),
      createProvider: () => server,
      now: () => now,
    });
    const { provider } = createProviderStub("opencode", {
      activity: async () => activity,
      status: async () => (activity === "working" ? "running" : "idle"),
    });
    provider.turnTerminalError = (sessionId, requestId) =>
      openCode.turnTerminalError(sessionId, requestId);
    try {
      await captureWarnings(() =>
        withService(
          { prefix: "ork-opencode-cut-short-", provider: async () => provider, now: () => now },
          async ({ storage, service }) => {
            await storage.adoptNativeAgentSession({
              key: key("opencode"),
              environmentId: "env-1",
              agent: "opencode",
              logicalSessionKey: "tab-1",
              providerSessionId: "provider-1",
            });
            await storage.dispatchNativeAgentPromptOnce(key("opencode"), "req-1", async () => {});
            await service.reconcileAgentActivity();
            const completions = spyOn(storage, "recordEnvironmentSessionCompletion");
            const retryAt = collaborators(service).launches.forTesting().activityRetryAt;
            activity = "idle";
            const idleAt = now;
            await service.reconcileAgentActivity();
            for (let pass = 0; pass < 20 && completions.mock.calls.length === 0; pass += 1) {
              // Unsettled within the grace: still working, never a finished bell.
              expect(now - idleAt).toBeLessThan(OPENCODE2_UNSETTLED_RUN_GRACE_MS);
              expect(service.sessionActivitySnapshot("env-1", "opencode", "tab-1")).toBe("working");
              now = Math.max(now + 1, retryAt.get("env-1\0opencode") ?? now + 1);
              await service.reconcileAgentActivity();
            }
            expect(completions.mock.calls.map((call) => call[2])).toEqual(["agent_failed"]);
            expect(now - idleAt).toBeGreaterThanOrEqual(OPENCODE2_UNSETTLED_RUN_GRACE_MS);
            expect(now - idleAt).toBeLessThan(
              OPENCODE2_UNSETTLED_RUN_GRACE_MS + ACTIVITY_RETRY_CEILING_MS,
            );
            expect((await storage.getEnvironment("env-1"))?.unreadReason).toBe("agent_failed");

            // A turn-outcome reader (the CLI, a pipeline) gets the same verdict
            // at once, without a second grace, and it is recorded durably.
            expect(
              await service.sessionTurnOutcome({
                environmentId: "env-1",
                agent: "opencode",
                logicalSessionKey: "tab-1",
                requestId: "req-1",
              }),
            ).toMatchObject({ outcome: "failed", error: OPENCODE2_RUN_CUT_SHORT_MESSAGE });
            const stored = await storage.getNativeAgentSession(key("opencode"));
            expect(
              stored?.turnOutcomes?.find((entry) => entry.requestId === "req-1"),
            ).toMatchObject({ outcome: "failed", error: OPENCODE2_RUN_CUT_SHORT_MESSAGE });
          },
        ),
      );
    } finally {
      await openCode.dispose();
    }
  });
});
