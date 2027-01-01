/**
 * A steer that misses its turn starts a new turn (todo 0005, task 10). `idle`
 * and `mismatch` are definitive "not sent" answers, so the text goes out once
 * more under a request id of its own: as an ordinary turn now when nothing is
 * running, or through the prompt queue when something else is. A caller that
 * bound the steer to one run is still told instead, and nothing is sent.
 */
import { describe, expect, mock, test } from "bun:test";
import type { NativeAgentSessionActionOutcome } from "@orkestrator/protocol/native-agent";
import type { ProviderStatus } from "../agent-provider-contract.js";
import type { NativeAgentRuntimeProvider } from "./provider.js";
import { PromptRejectedError } from "./provider.js";
import { nativeAgentSessionStorageKey } from "./service.js";
import { createProviderStub, withService } from "./service-projection-test-support.js";

type SteerAction = Parameters<NonNullable<NativeAgentRuntimeProvider["performSessionAction"]>>[1];

function steerProvider(options: {
  active: "running" | "idle";
  steer?: (requestId: string) => Promise<NativeAgentSessionActionOutcome>;
  status?: () => ProviderStatus;
}) {
  const stub = createProviderStub("cursor", {
    status: async () => options.status?.() ?? "idle",
  });
  const performSessionAction = mock(async (_sessionId: string, action: SteerAction) =>
    options.steer
      ? options.steer(action.kind === "steer" ? action.requestId : "")
      : ({ outcome: "applied" } as NativeAgentSessionActionOutcome),
  );
  Object.assign(stub.provider, {
    activeSteerRun: async () =>
      options.active === "running"
        ? { state: "running", runId: "cursor-run-1" }
        : { state: "idle" },
    steerStatus: async () => "unknown",
    performSessionAction,
  });
  return { ...stub, performSessionAction };
}

function identityFor(tab: string) {
  return {
    environmentId: "env-1",
    agent: "cursor" as const,
    logicalSessionKey: `env-env-1:${tab}`,
  };
}

function keyFor(identity: ReturnType<typeof identityFor>) {
  return nativeAgentSessionStorageKey(
    identity.environmentId,
    identity.agent,
    identity.logicalSessionKey,
  );
}

function queueKeyFor(identity: ReturnType<typeof identityFor>) {
  return `${identity.agent}\0${identity.logicalSessionKey}`;
}

describe("a steer that misses its turn", () => {
  test("is sent as a new turn when no turn is running", async () => {
    const stub = steerProvider({ active: "idle" });
    await withService(
      { prefix: "orkestrator-native-missed-steer-idle-", provider: async () => stub.provider },
      async ({ service, storage }) => {
        const identity = identityFor("tab-missed-idle");
        await service.ensureSession(identity);

        const outcome = await service.performProjectionAction({
          ...identity,
          action: { kind: "steer", text: "  Keep the change narrow  " },
        });

        expect(outcome).toMatchObject({ outcome: "applied", deliveredAs: "new-turn" });
        expect(outcome.requestId).toBeString();
        // The backend's own idle pre-check sent nothing as a steer.
        expect(stub.performSessionAction).not.toHaveBeenCalled();
        expect(stub.send).toHaveBeenCalledTimes(1);
        expect(stub.send.mock.calls[0]![1]).toContain("Keep the change narrow");
        const session = await storage.getNativeAgentSession(keyFor(identity));
        expect(session?.dispatchedRequestIds).toContain(outcome.requestId);
        expect(session?.pendingDispatch).toBeUndefined();
        expect(await storage.getPromptQueue(queueKeyFor(identity))).toBeNull();
      },
    );
  });

  test("a missed steer starts a new turn even if the previous turn still reports an error", async () => {
    const stub = steerProvider({ active: "idle", status: () => "error" });
    await withService(
      { prefix: "ork-missed-steer-error-", provider: async () => stub.provider },
      async ({ service, storage }) => {
        const identity = identityFor("after-error");
        await service.ensureSession(identity);
        const outcome = await service.performProjectionAction({
          ...identity,
          action: { kind: "steer", text: "Continue", turnRequestId: "retry-turn" },
        });
        expect(outcome).toEqual({
          outcome: "applied",
          deliveredAs: "new-turn",
          requestId: "retry-turn",
        });
        expect(stub.send).toHaveBeenCalledTimes(1);
        expect(await storage.getPromptQueue(queueKeyFor(identity))).toBeNull();
      },
    );
  });

  test("is sent as a new turn when the provider answers that its turn ended", async () => {
    const stub = steerProvider({ active: "running", steer: async () => ({ outcome: "idle" }) });
    await withService(
      { prefix: "orkestrator-native-missed-steer-late-idle-", provider: async () => stub.provider },
      async ({ service, storage }) => {
        const identity = identityFor("tab-missed-late-idle");
        await service.ensureSession(identity);

        const outcome = await service.performProjectionAction({
          ...identity,
          action: { kind: "steer", text: "Check the parser" },
        });

        expect(outcome).toMatchObject({ outcome: "applied", deliveredAs: "new-turn" });
        const steerRequestId = (
          stub.performSessionAction.mock.calls[0]![1] as { requestId: string }
        ).requestId;
        // The turn has its own id: the bridge has already seen the steer's.
        expect(outcome.requestId).not.toBe(steerRequestId);
        expect(stub.send).toHaveBeenCalledTimes(1);
        const session = await storage.getNativeAgentSession(keyFor(identity));
        expect(session?.pendingSteer).toBeUndefined();
        expect(session?.dispatchedRequestIds).toContain(outcome.requestId);
        expect(session?.dispatchedRequestIds ?? []).not.toContain(steerRequestId);
      },
    );
  });

  test("is queued, never steered, when a different turn is running", async () => {
    const stub = steerProvider({
      active: "running",
      steer: async () => ({ outcome: "mismatch" }),
      status: () => "running",
    });
    await withService(
      { prefix: "orkestrator-native-missed-steer-mismatch-", provider: async () => stub.provider },
      async ({ service, storage }) => {
        const identity = identityFor("tab-missed-mismatch");
        await service.ensureSession(identity);

        const outcome = await service.performProjectionAction({
          ...identity,
          action: { kind: "steer", text: "Use the new schema" },
        });

        expect(outcome).toMatchObject({ outcome: "applied", deliveredAs: "queued" });
        expect(stub.performSessionAction).toHaveBeenCalledTimes(1);
        expect(stub.send).not.toHaveBeenCalled();
        const queue = await storage.getPromptQueue(queueKeyFor(identity));
        expect(queue?.messages).toEqual([
          {
            id: outcome.requestId,
            requestId: outcome.requestId,
            text: "Use the new schema",
            command: { kind: "literal" },
            preserveSessionMode: true,
            fromPerson: true,
          },
        ]);
        expect(
          (await storage.getNativeAgentSession(keyFor(identity)))?.pendingSteer,
        ).toBeUndefined();
      },
    );
  });

  test("one no person typed becomes a guarded turn, sent now or queued", async () => {
    for (const missed of ["idle", "mismatch"] as const) {
      const options: Parameters<typeof steerProvider>[0] = {
        active: missed === "idle" ? "idle" : "running",
        steer: async () => ({ outcome: missed }),
        status: () => (missed === "idle" ? "idle" : "running"),
      };
      const stub = steerProvider(options);
      await withService(
        { prefix: `ork-missed-automated-${missed}-`, provider: async () => stub.provider },
        async ({ service, storage }) => {
          const identity = identityFor(`automated-${missed}`);
          await service.ensureSession(identity);
          const outcome = await service.performProjectionAction({
            ...identity,
            action: { kind: "steer", text: "From a script", automated: true },
          });
          expect(outcome).toMatchObject({
            outcome: "applied",
            deliveredAs: missed === "idle" ? "new-turn" : "queued",
          });
          if (missed === "mismatch") {
            const [queued] = (await storage.getPromptQueue(queueKeyFor(identity)))!.messages;
            expect(queued).toMatchObject({ id: outcome.requestId, text: "From a script" });
            expect(queued).not.toHaveProperty("fromPerson");
            options.status = () => "idle";
            await service.drainPromptQueueForSession(identity);
          }
          expect(stub.send).toHaveBeenCalledTimes(1);
          expect(stub.send.mock.calls[0]![2]).toMatchObject({ preventPlanMode: true });
          const turn = (await storage.getNativeAgentSession(keyFor(identity)))?.lastDispatchedTurn;
          expect(turn).toMatchObject({ requestId: outcome.requestId, preventPlanMode: true });
          expect(turn?.userInteraction).toBeUndefined();
        },
      );
    }
  });

  test("an automated one keeps a guard its turn had for itself; a person's does not", async () => {
    for (const automated of [true, false]) {
      const stub = steerProvider({ active: "idle" });
      await withService(
        {
          prefix: "ork-missed-own-guard-",
          provider: async () => stub.provider,
          // Nothing is guarded here unless its sender asks for it, as Resolve does.
          environment: { interactionMode: "interactive" },
        },
        async ({ service }) => {
          const identity = identityFor("own-guard");
          await service.dispatchPrompt({
            ...identity,
            prompt: "Resolve the conflicts",
            requestId: "resolve",
            mode: "build",
            preventPlanMode: true,
          });
          await service.performProjectionAction({
            ...identity,
            action: { kind: "steer", text: "Skip the docs", ...(automated ? { automated } : {}) },
          });
          expect(stub.send).toHaveBeenCalledTimes(2);
          expect(
            (stub.send.mock.calls[1]![2] as { preventPlanMode?: boolean }).preventPlanMode,
          ).toBe(automated ? true : undefined);
        },
      );
    }
  });

  test("is queued when a turn starts between the miss and the new turn", async () => {
    const stub = steerProvider({ active: "idle", status: () => "running" });
    await withService(
      { prefix: "orkestrator-native-missed-steer-raced-", provider: async () => stub.provider },
      async ({ service, storage }) => {
        const identity = identityFor("tab-missed-raced");
        await service.ensureSession(identity);

        const outcome = await service.performProjectionAction({
          ...identity,
          action: { kind: "steer", text: "Rename the flag" },
        });

        expect(outcome).toMatchObject({ outcome: "applied", deliveredAs: "queued" });
        expect(stub.send).not.toHaveBeenCalled();
        const session = await storage.getNativeAgentSession(keyFor(identity));
        // The held admission opened nothing: the id is unsent and only queued.
        expect(session?.pendingDispatch).toBeUndefined();
        expect(session?.dispatchedRequestIds ?? []).not.toContain(outcome.requestId);
        expect((await storage.getPromptQueue(queueKeyFor(identity)))?.messages).toMatchObject([
          { id: outcome.requestId, text: "Rename the flag" },
        ]);
      },
    );
  });

  test("waits behind prompts the user queued first", async () => {
    const stub = steerProvider({ active: "idle", status: () => "running" });
    await withService(
      { prefix: "orkestrator-native-missed-steer-backlog-", provider: async () => stub.provider },
      async ({ service, storage }) => {
        const identity = identityFor("tab-missed-backlog");
        await service.ensureSession(identity);
        await storage.savePromptQueue(queueKeyFor(identity), "env-1", [
          { id: "queued-first", text: "Run the tests" },
        ]);

        const outcome = await service.performProjectionAction({
          ...identity,
          action: { kind: "steer", text: "Then update the docs" },
        });

        expect(outcome).toMatchObject({ outcome: "applied", deliveredAs: "queued" });
        expect(stub.send).not.toHaveBeenCalled();
        expect(
          (await storage.getPromptQueue(queueKeyFor(identity)))?.messages.map(
            (message) => (message as { id: string }).id,
          ),
        ).toEqual(["queued-first", outcome.requestId!]);
      },
    );
  });

  test("goes out once under a caller's turn id, however often it is replayed", async () => {
    const options: Parameters<typeof steerProvider>[0] = { active: "idle" };
    const stub = steerProvider(options);
    await withService(
      { prefix: "orkestrator-native-missed-steer-replay-", provider: async () => stub.provider },
      async ({ service }) => {
        const identity = identityFor("tab-missed-replay");
        await service.ensureSession(identity);
        const action = {
          kind: "steer" as const,
          text: "Keep the change narrow",
          turnRequestId: "op-turn-1",
        };

        const first = await service.performProjectionAction({ ...identity, action });
        options.active = "running";
        const second = await service.performProjectionAction({ ...identity, action });

        expect(first).toEqual({
          outcome: "applied",
          deliveredAs: "new-turn",
          requestId: "op-turn-1",
        });
        expect(second).toEqual(first);
        expect(stub.performSessionAction).not.toHaveBeenCalled();
        expect(stub.send).toHaveBeenCalledTimes(1);
      },
    );
  });

  test.each(["idle", "mismatch"] as const)(
    "is refused with %s and sends nothing when the caller bound it to its run",
    async (missed) => {
      const stub = steerProvider({
        active: "running",
        steer: async () => ({ outcome: missed }),
        status: () => "running",
      });
      await withService(
        {
          prefix: `orkestrator-native-missed-steer-refuse-${missed}-`,
          provider: async () => stub.provider,
        },
        async ({ service, storage }) => {
          const identity = identityFor(`tab-missed-refuse-${missed}`);
          await service.ensureSession(identity);

          const outcome = await service.performProjectionAction({
            ...identity,
            action: { kind: "steer", text: "Only for this run", onMissedTurn: "refuse" },
          });

          expect(outcome).toEqual({ outcome: missed });
          expect(stub.send).not.toHaveBeenCalled();
          expect(await storage.getPromptQueue(queueKeyFor(identity))).toBeNull();
        },
      );
    },
  );

  test("two clients retrying a withdrawn steer enqueue it once behind a different turn", async () => {
    const stub = steerProvider({
      active: "running",
      status: () => "running",
      steer: async (requestId) => ({ outcome: "unknown", requestId }),
    });
    await withService(
      { prefix: "ork-steer-withdrawn-", provider: async () => stub.provider },
      async ({ service, storage }) => {
        const identity = identityFor("retry-withdrawn");
        await service.ensureSession(identity);
        const parked = await service.performProjectionAction({
          ...identity,
          action: { kind: "steer", text: "Only once" },
        });
        expect(parked.outcome).toBe("unknown");
        stub.provider.steerStatus = async () => "absent" as const;
        expect(await service.promptReadiness(identity)).toBe("unavailable");
        const retry = () =>
          service.retryRecoverableDispatch({ ...identity, requestId: parked.requestId! });
        const results = await Promise.all([retry(), retry()]);
        // Whichever retry sees the record handed off delivers the same
        // replacement id; a later one may find the record already gone.
        const accepted = results.filter((r) => r.outcome === "accepted");
        expect(accepted.length).toBeGreaterThan(0);
        expect(new Set(accepted.map((r) => r.requestId)).size).toBe(1);
        for (const result of accepted) expect(result).toMatchObject({ deliveredAs: "queued" });
        for (const result of results.filter((r) => r.outcome !== "accepted"))
          expect(result).toEqual({
            outcome: "rejected",
            error: "The recoverable dispatch changed; refresh before retrying",
          });
        expect(stub.performSessionAction).toHaveBeenCalledTimes(1);
        expect(stub.send).not.toHaveBeenCalled();
        expect((await storage.getPromptQueue(queueKeyFor(identity)))?.messages).toEqual([
          expect.objectContaining({ text: "Only once", command: { kind: "literal" } }),
        ]);
      },
    );
  });

  test("a parked steer whose retry finds the turn over becomes a new turn", async () => {
    let lose = true;
    const stub = steerProvider({
      active: "running",
      steer: async () => {
        if (lose) throw new Error("socket hang up");
        return { outcome: "idle" };
      },
    });
    await withService(
      { prefix: "orkestrator-native-missed-steer-retry-", provider: async () => stub.provider },
      async ({ service, storage }) => {
        const identity = identityFor("tab-missed-retry");
        await service.ensureSession(identity);
        const parked = await service.performProjectionAction({
          ...identity,
          action: { kind: "steer", text: "Keep the change narrow" },
        });
        expect(parked.outcome).toBe("unknown");
        // The ambiguous steer stays parked: its text may already be in a turn.
        expect(stub.send).not.toHaveBeenCalled();

        lose = false;
        const retried = await service.retryRecoverableDispatch({
          ...identity,
          requestId: parked.requestId!,
        });

        expect(retried).toMatchObject({ outcome: "accepted", deliveredAs: "new-turn" });
        if (retried.outcome !== "accepted") throw new Error("expected acceptance");
        expect(retried.requestId).not.toBe(parked.requestId);
        expect(stub.send).toHaveBeenCalledTimes(1);
        const session = await storage.getNativeAgentSession(keyFor(identity));
        expect(session?.pendingSteer).toBeUndefined();
        expect(session?.dispatchedRequestIds).toContain(retried.requestId);
        expect(session?.dispatchedRequestIds ?? []).not.toContain(parked.requestId);
      },
    );
  });

  test("a refused new turn answers the retry as rejected instead of throwing", async () => {
    let lose = true;
    const stub = steerProvider({
      active: "running",
      steer: async () => {
        if (lose) throw new Error("socket hang up");
        return { outcome: "idle" };
      },
    });
    stub.send.mockImplementation(async () => {
      throw new PromptRejectedError("bad request");
    });
    await withService(
      { prefix: "orkestrator-native-missed-steer-refused-", provider: async () => stub.provider },
      async ({ service, storage }) => {
        const identity = identityFor("tab-missed-refused");
        await service.ensureSession(identity);
        const parked = await service.performProjectionAction({
          ...identity,
          action: { kind: "steer", text: "Keep the change narrow" },
        });
        expect(parked.outcome).toBe("unknown");

        lose = false;
        // A thrown retry reads as a lost response in the renderer, which hides
        // it once the parked record is gone. The refusal is the retry's answer.
        const retried = await service.retryRecoverableDispatch({
          ...identity,
          requestId: parked.requestId!,
        });

        expect(retried.outcome).toBe("rejected");
        if (retried.outcome !== "rejected") throw new Error("expected a refusal");
        expect(retried.error).toContain("The steering instruction is kept");
        expect(retried.stale).toBeUndefined();
        // A user's redirect stays parked until its replacement turn exists.
        const session = await storage.getNativeAgentSession(keyFor(identity));
        expect(session?.pendingSteer?.requestId).toBe(parked.requestId);
      },
    );
  });
});

test("replaying a queued fallback never steers it again", async () => {
  const stub = steerProvider({
    active: "running",
    steer: async () => ({ outcome: "mismatch" }),
    status: () => "running",
  });
  await withService(
    { prefix: "ork-missed-queue-replay-", provider: async () => stub.provider },
    async ({ service, storage }) => {
      const identity = identityFor("queue-replay");
      await service.ensureSession(identity);
      const action = {
        kind: "steer" as const,
        text: "One delivery",
        turnRequestId: "queue-replay-id",
      };
      const first = await service.performProjectionAction({ ...identity, action });
      const second = await service.performProjectionAction({ ...identity, action });
      expect(second).toEqual(first);
      expect(stub.performSessionAction).toHaveBeenCalledTimes(1);
      expect(stub.send).not.toHaveBeenCalled();
      expect((await storage.getPromptQueue(queueKeyFor(identity)))?.messages).toHaveLength(1);
    },
  );
});

test.each(["idle", "mismatch"] as const)(
  "a parked refuse-on-miss steer stays refused on %s recovery",
  async (missed) => {
    let ambiguous = true;
    const stub = steerProvider({
      active: "running",
      steer: async () => {
        if (ambiguous) throw new Error("ambiguous send");
        return { outcome: missed };
      },
    });
    await withService(
      { prefix: "ork-missed-refuse-recovery-", provider: async () => stub.provider },
      async ({ service, storage }) => {
        const identity = identityFor(`refuse-recover-${missed}`);
        await service.ensureSession(identity);
        const parked = await service.performProjectionAction({
          ...identity,
          action: { kind: "steer", text: "Only this run", onMissedTurn: "refuse" },
        });
        expect(parked.outcome).toBe("unknown");
        expect(
          (await storage.getNativeAgentSession(keyFor(identity)))?.pendingSteer?.onMissedTurn,
        ).toBe("refuse");
        ambiguous = false;
        const result = await service.retryRecoverableDispatch({
          ...identity,
          requestId: parked.requestId!,
        });
        expect(result).toMatchObject({ outcome: "rejected" });
        expect(stub.send).not.toHaveBeenCalled();
        expect(await storage.getPromptQueue(queueKeyFor(identity))).toBeNull();
        expect(
          (await storage.getNativeAgentSession(keyFor(identity)))?.pendingSteer,
        ).toBeUndefined();
      },
    );
  },
);

describe("a steer bound to the turn the view showed (to-do 8107 (retired))", () => {
  test("is queued, never steered, when another turn has started since", async () => {
    const stub = steerProvider({ active: "running", status: () => "running" });
    await withService(
      { prefix: "ork-bound-steer-replaced-", provider: async () => stub.provider },
      async ({ service, storage }) => {
        const identity = identityFor("bound-replaced");
        await service.ensureSession(identity);

        const outcome = await service.performProjectionAction({
          ...identity,
          action: { kind: "steer", text: "For the first turn", expectedRunId: "cursor-run-0" },
        });

        expect(outcome).toMatchObject({ outcome: "applied", deliveredAs: "queued" });
        // The running turn never saw it.
        expect(stub.performSessionAction).not.toHaveBeenCalled();
        expect(stub.send).not.toHaveBeenCalled();
        expect((await storage.getPromptQueue(queueKeyFor(identity)))?.messages).toMatchObject([
          { id: outcome.requestId, text: "For the first turn" },
        ]);
        expect(
          (await storage.getNativeAgentSession(keyFor(identity)))?.pendingSteer,
        ).toBeUndefined();
      },
    );
  });

  test("joins the turn it was written for, marked as the user's own", async () => {
    const stub = steerProvider({ active: "running", status: () => "running" });
    await withService(
      { prefix: "ork-bound-steer-same-", provider: async () => stub.provider },
      async ({ service, storage }) => {
        const identity = identityFor("bound-same");
        await service.ensureSession(identity);

        const outcome = await service.performProjectionAction({
          ...identity,
          action: { kind: "steer", text: "Narrow it", expectedRunId: "cursor-run-1" },
        });

        expect(outcome).toEqual({ outcome: "applied" });
        expect(stub.performSessionAction).toHaveBeenCalledTimes(1);
        expect(stub.performSessionAction.mock.calls[0]![1]).toMatchObject({
          kind: "steer",
          text: "Narrow it",
          expectedRunId: "cursor-run-1",
          // A stop before it lands may withdraw it (to-do 8100 (retired)).
          origin: "user",
        });
        expect(await storage.getPromptQueue(queueKeyFor(identity))).toBeNull();
      },
    );
  });

  test("with refuse-on-miss is refused and sends nothing", async () => {
    const stub = steerProvider({ active: "running", status: () => "running" });
    await withService(
      { prefix: "ork-bound-steer-refuse-", provider: async () => stub.provider },
      async ({ service, storage }) => {
        const identity = identityFor("bound-refuse");
        await service.ensureSession(identity);

        const outcome = await service.performProjectionAction({
          ...identity,
          action: {
            kind: "steer",
            text: "Only that run",
            expectedRunId: "cursor-run-0",
            onMissedTurn: "refuse",
          },
        });

        expect(outcome).toEqual({ outcome: "mismatch" });
        expect(stub.performSessionAction).not.toHaveBeenCalled();
        expect(stub.send).not.toHaveBeenCalled();
        expect(await storage.getPromptQueue(queueKeyFor(identity))).toBeNull();
      },
    );
  });
});
