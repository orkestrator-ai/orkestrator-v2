/**
 * What a turn cut off by Orkestrator's own update or restart is recorded as
 * (`docs/architecture/unread-attention.md`, "Planned stops"), and every case a
 * planned stop does not explain: a crash, a leftover record, a container's
 * agent, and a turn that failed of itself.
 *
 * A restart is a second service over the same storage. Only what is durable
 * survives, as in production, and local bridges are gone.
 */
import { describe, expect, mock, test } from "bun:test";
import type { BuildPipelineAgent } from "@orkestrator/protocol/build-pipeline";
import { agentConnectionLostMessage } from "@orkestrator/protocol/provider-failures";
import type { PlannedStopExplanation } from "../planned-stop.js";
import type { StorageService } from "../storage/service.js";
import type { NativeAgentRuntimeProvider } from "./provider.js";
import {
  addEnvironment,
  createProviderStub,
  withService,
} from "./service-projection-test-support.js";
import { nativeAgentSessionStorageKey } from "./service-shared.js";
import { collaborators, queueInternals } from "./service-test-collaborators.js";
import { NativeAgentService } from "./service.js";

const key = (agent: BuildPipelineAgent, environmentId = "env-1") =>
  nativeAgentSessionStorageKey(environmentId, agent, "tab-1");

async function startTurn(
  storage: StorageService,
  agent: BuildPipelineAgent,
  environmentId = "env-1",
) {
  await storage.adoptNativeAgentSession({
    key: key(agent, environmentId),
    environmentId,
    agent,
    logicalSessionKey: "tab-1",
    providerSessionId: `provider-${environmentId}`,
  });
  await storage.dispatchNativeAgentPromptOnce(key(agent, environmentId), "req-1", async () => {});
}

const refuse = async (): Promise<never> => {
  throw new Error("Unexpected command");
};

/** The stop explains work seen up to now, as one recorded a moment ago does. */
const update = (at = Date.now()): PlannedStopExplanation => ({
  reason: "interrupted-update",
  at,
  until: at + 60_000,
});

/** Starts turns, drops that service, and sweeps on a fresh one with `stop` behind it. */
async function restart(
  agent: BuildPipelineAgent,
  stop: PlannedStopExplanation | undefined,
  options: {
    environment?: Record<string, unknown>;
    environments?: string[];
    /** The provider the restarted backend finds. Absent: the bridge is gone. */
    after?: NativeAgentRuntimeProvider;
    /** Before the first sweep, where the prompt queue may get to a session first. */
    beforeSweep?: (context: {
      storage: StorageService;
      service: NativeAgentService;
    }) => Promise<void>;
    verify?: (context: {
      storage: StorageService;
      service: NativeAgentService;
      announced: ReturnType<typeof mock>;
    }) => Promise<void>;
  } = {},
) {
  const environments = ["env-1", ...(options.environments ?? [])];
  const { provider } = createProviderStub(agent, { activity: async () => "working" });
  let entries: unknown;
  await withService(
    {
      prefix: `ork-planned-${agent}-`,
      provider: async () => provider,
      ...(options.environment ? { environment: options.environment } : {}),
    },
    async ({ storage, service }) => {
      for (const id of environments) {
        if (id !== "env-1") await addEnvironment(storage, { id, worktreePath: `/tmp/${id}` });
        await startTurn(storage, agent, id);
      }
      await service.reconcileAgentActivity();
      await service.shutdown();
      const announced = mock();
      const unsubscribe = storage.addEnvironmentAttentionListener(announced);
      const restarted = new NativeAgentService(storage, refuse, {
        provider: async () => options.after ?? provider,
        plannedStops: { previous: () => stop, stopping: () => false },
      });
      try {
        if (!options.after) {
          for (const id of environments)
            collaborators(restarted).providerRegistry.markBridgeAbsent(`${id}\0${agent}`);
        }
        await options.beforeSweep?.({ storage, service: restarted });
        await restarted.reconcileAgentActivity();
        await restarted.reconcileAgentActivity();
        entries = (await storage.getEnvironment("env-1"))?.unreadSessionEntries;
        await options.verify?.({ storage, service: restarted, announced });
      } finally {
        unsubscribe();
        await restarted.shutdown();
      }
    },
  );
  return entries;
}

const marked = (failureReason: string) => [
  expect.objectContaining({ sessionKey: "tab-1", reason: "agent_failed", failureReason }),
];

describe("a turn cut off by a planned stop", () => {
  for (const agent of ["claude", "codex", "cursor", "grok", "pi", "opencode"] as const) {
    test(`${agent}: is interrupted, and still unread`, async () => {
      expect(await restart(agent, update())).toEqual(marked("interrupted-update"));
    });

    test(`${agent}: without one, the connection was lost`, async () => {
      expect(await restart(agent, undefined)).toEqual(marked("connection-lost"));
    });
  }

  test("a restarted bridge that reports the cut is explained the same way", async () => {
    const { provider } = createProviderStub("codex");
    provider.observeActivity = async () => ({ state: "idle", turnFailed: true });
    provider.observeSession = async () => ({ status: "error", interruption: "restart" });
    expect(await restart("codex", update(), { after: provider })).toEqual(
      marked("interrupted-update"),
    );
    expect(await restart("codex", undefined, { after: provider })).toEqual(
      marked("connection-lost"),
    );
  });

  test("so is a session the restarted bridge no longer has", async () => {
    const { provider } = createProviderStub("codex");
    provider.observeActivity = async () => ({ state: "missing" });
    expect(await restart("codex", update(), { after: provider })).toEqual(
      marked("interrupted-update"),
    );
  });

  test("a turn that failed of itself keeps its own reason", async () => {
    const { provider } = createProviderStub("opencode", { activity: async () => "idle" });
    provider.turnTerminalError = async () => "You've hit your usage limit";
    expect(await restart("opencode", update(), { after: provider })).toEqual(marked("usage-limit"));
  });

  for (const [error, cause] of [
    ["connect ECONNREFUSED 10.0.0.1:443", "network-problem"],
    ["The service is overloaded, please try again later", "provider-unavailable"],
    ["Something went wrong", undefined],
  ] as const) {
    test(`so does one that ended on "${error}"`, async () => {
      const { provider } = createProviderStub("opencode", { activity: async () => "idle" });
      provider.turnTerminalError = async () => error;
      const [entry] = (await restart("opencode", update(), { after: provider })) as Array<
        Record<string, unknown>
      >;
      expect(entry).toMatchObject({ sessionKey: "tab-1", reason: "agent_failed" });
      expect(entry!.failureReason).toBe(cause);
    });
  }

  describe("with a prompt queued behind it, which the queue reads first", () => {
    const drainQueued = async ({
      storage,
      service,
    }: {
      storage: StorageService;
      service: NativeAgentService;
    }) => {
      await storage.savePromptQueue("opencode\u0000tab-1", "env-1", [
        { id: "queued-1", text: "And then this" },
      ]);
      await queueInternals(service).drainPromptQueues();
      await Promise.all(collaborators(service).promptQueues.pendingDrains());
    };

    /** A server that restarted, and keeps `error` as the cut turn's end. */
    const restartedServer = (error: string, interruption?: "restart") => {
      const stub = createProviderStub("opencode");
      stub.provider.observeActivity = async () =>
        stub.send.mock.calls.length > 0
          ? { state: "working" }
          : { state: "idle", turnFailed: true };
      stub.provider.observeSession = async () => ({
        status: "error",
        error,
        ...(interruption ? { interruption } : {}),
      });
      return stub;
    };

    test("a held prompt leaves the turn interrupted, not failed", async () => {
      const { provider, send } = restartedServer(agentConnectionLostMessage("OpenCode"));
      expect(
        await restart("opencode", update(), {
          after: provider,
          beforeSweep: async (context) => {
            await drainQueued(context);
            // The queue has recorded the turn's end before any sweep read it.
            expect(
              (await context.storage.getNativeAgentSession(key("opencode")))?.turnOutcomes,
            ).toEqual([expect.objectContaining({ requestId: "req-1", outcome: "failed" })]);
          },
        }),
      ).toEqual(marked("interrupted-update"));
      expect(send).not.toHaveBeenCalled();
    });

    test("an error of the turn's own keeps its reason", async () => {
      const { provider } = restartedServer("You've hit your usage limit");
      expect(
        await restart("opencode", update(), { after: provider, beforeSweep: drainQueued }),
      ).toEqual(marked("usage-limit"));
    });

    test("without a planned stop, the connection was lost", async () => {
      const { provider } = restartedServer(agentConnectionLostMessage("OpenCode"));
      expect(
        await restart("opencode", undefined, { after: provider, beforeSweep: drainQueued }),
      ).toEqual(marked("connection-lost"));
    });

    test("a prompt that goes out carries the work on, so nothing is marked", async () => {
      const { provider, send } = restartedServer(agentConnectionLostMessage("OpenCode"), "restart");
      expect(
        (await restart("opencode", update(), { after: provider, beforeSweep: drainQueued })) ?? [],
      ).toEqual([]);
      expect(send).toHaveBeenCalledTimes(1);
    });
  });

  test("a leftover record does not excuse work seen after it", async () => {
    expect(await restart("codex", update(Date.now() - 120_000))).toEqual(marked("connection-lost"));
  });

  test("a container's agent outlives the app, so losing it is a failure", async () => {
    expect(
      await restart("codex", update(), {
        environment: { environmentType: "containerized", containerId: "container-1" },
      }),
    ).toEqual(marked("connection-lost"));
  });

  test("many turns cut off by one stop are announced once", async () => {
    const others = ["env-2", "env-3", "env-4"];
    await restart("codex", update(), {
      environments: others,
      verify: async ({ storage, announced }) => {
        for (const id of others) {
          expect((await storage.getEnvironment(id))?.unreadSessionEntries).toEqual(
            marked("interrupted-update"),
          );
        }
        expect(announced).toHaveBeenCalledTimes(1);
        expect(announced.mock.calls[0]![0]).toMatchObject({
          reason: "agent_failed",
          failureReason: "interrupted-update",
        });
      },
    });
  });

  test("many lost agents are announced one by one", async () => {
    await restart("codex", undefined, {
      environments: ["env-2", "env-3"],
      verify: async ({ announced }) => {
        expect(announced).toHaveBeenCalledTimes(3);
      },
    });
  });

  test("the mark goes once the resumed work finishes", async () => {
    let activity: "working" | "idle" = "idle";
    const { provider } = createProviderStub("codex");
    provider.observeActivity = async () =>
      resent ? { state: activity } : { state: "idle", turnFailed: true };
    let resent = false;
    await restart("codex", update(), {
      after: provider,
      verify: async ({ storage, service }) => {
        await storage.dispatchNativeAgentPromptOnce(key("codex"), "req-2", async () => {});
        resent = true;
        activity = "working";
        await service.reconcileAgentActivity();
        activity = "idle";
        await service.reconcileAgentActivity();
        const [entry] = (await storage.getEnvironment("env-1"))!.unreadSessionEntries!;
        expect(entry).toMatchObject({ sessionKey: "tab-1", reason: "agent_finished" });
        expect(entry).not.toHaveProperty("failureReason");
      },
    });
  });
});

describe("the backend that is stopping leaves its dying agents to the next start", () => {
  for (const [name, dying] of [
    ["a failed turn", { state: "idle", turnFailed: true }],
    ["a session its bridge no longer has", { state: "missing" }],
  ] as const) {
    test(name, async () => {
      let stopping = false;
      const { provider } = createProviderStub("codex", { activity: async () => "working" });
      await withService(
        {
          prefix: "ork-planned-stopping-",
          provider: async () => provider,
          plannedStops: { previous: () => undefined, stopping: () => stopping },
        },
        async ({ storage, service }) => {
          await startTurn(storage, "codex");
          await service.reconcileAgentActivity();
          // The stop, and the bridge dying with it before the drain gets there.
          let release = () => {};
          const reading = new Promise<void>((resolve) => {
            provider.observeActivity = async () => {
              resolve();
              await new Promise<void>((done) => (release = done));
              return dying;
            };
          });
          const sweep = service.reconcileAgentActivity();
          await reading;
          stopping = true;
          release();
          await sweep;
          await service.reconcileAgentActivity();
          const environment = await storage.getEnvironment("env-1");
          expect(environment?.hasUnreadWork).not.toBe(true);
          expect(environment?.agentActivitySources?.["native-agent"]?.state).toBe("working");
          expect((await storage.getNativeAgentSession(key("codex")))?.activityTurn?.state).toBe(
            "active",
          );

          // The next start, with that stop behind it, says what cut the turn off.
          await service.shutdown();
          const restarted = new NativeAgentService(storage, refuse, {
            provider: async () => provider,
            plannedStops: { previous: () => update(), stopping: () => false },
          });
          try {
            collaborators(restarted).providerRegistry.markBridgeAbsent("env-1\0codex");
            await restarted.reconcileAgentActivity();
            expect((await storage.getEnvironment("env-1"))?.unreadSessionEntries).toEqual(
              marked("interrupted-update"),
            );
          } finally {
            await restarted.shutdown();
          }
        },
      );
    });
  }
});
