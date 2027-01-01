import { describe, expect, mock, setSystemTime, spyOn, test } from "bun:test";
import { buildInitialPromptWithAttachmentReferences } from "@orkestrator/protocol/initial-prompt-attachments";
import type { NativeAgentSessionActionOutcome } from "@orkestrator/protocol/native-agent";
import { recoverableDispatchOf } from "./recoverable-dispatch.js";
import { nativeAgentSessionStorageKey, type NativeAgentService } from "./service.js";
import { createProviderStub, withService } from "./service-projection-test-support.js";
import { StorageService, isPersistedNativeAgentSession } from "../storage/service.js";
import { restoreSteeredQueueItem } from "../storage/native-deliveries.js";
import { storageInternals } from "../storage/test-support.js";
import { CoordinatorService } from "../coordinator/service.js";
import { ORKESTRATOR_WORKSPACE_ID, coordinatorRuntimeId } from "@orkestrator/protocol/coordinator";

const identity = {
  environmentId: "env-1",
  agent: "cursor" as const,
  logicalSessionKey: "env-env-1:queued-steer",
};
const key = nativeAgentSessionStorageKey(
  identity.environmentId,
  identity.agent,
  identity.logicalSessionKey,
);
const queueKey = `${identity.agent}\0${identity.logicalSessionKey}`;
const item = {
  id: "queued-item",
  requestId: "stable-queued-request",
  text: "Keep the changes small",
  model: "model-a",
  mode: "build",
  reasoningEffort: "high",
  fastMode: true,
  includeLocalSettings: false,
  fromPerson: true,
};
const tail = { id: "tail", text: "Next task", fromPerson: true };

type Context = Parameters<Parameters<typeof withService>[1]>[0];
async function fixture(
  run: (
    context: Context & {
      perform: ReturnType<typeof mock>;
      setStatus: (value: "dispatched" | "absent" | "unknown") => void;
      setResponse: (value: NativeAgentSessionActionOutcome | Error) => void;
      setProviderStatus: (value: "running" | "idle" | "error") => void;
      send: ReturnType<typeof createProviderStub>["send"];
    },
  ) => Promise<void>,
  options: { now?: () => number } = {},
) {
  let status: "dispatched" | "absent" | "unknown" = "unknown";
  let response: NativeAgentSessionActionOutcome | Error = { outcome: "applied" };
  let providerStatus: "running" | "idle" | "error" = "running";
  const stub = createProviderStub("cursor", { status: async () => providerStatus });
  const perform = mock(async () => {
    if (response instanceof Error) throw response;
    return response;
  });
  Object.assign(stub.provider, {
    activeSteerRun: async () => ({ state: "running", runId: "run-1" }),
    steerStatus: async () => status,
    performSessionAction: perform,
  });
  await withService(
    { prefix: "queued-steer-", provider: async () => stub.provider, ...options },
    async (context) => {
      await context.service.ensureSession(identity);
      await context.storage.enqueuePromptQueueMessage(queueKey, identity.environmentId, item);
      await context.storage.enqueuePromptQueueMessage(queueKey, identity.environmentId, tail);
      await run({
        ...context,
        perform,
        setStatus: (value) => {
          status = value;
        },
        setResponse: (value) => {
          response = value;
        },
        setProviderStatus: (value) => {
          providerStatus = value;
        },
        send: stub.send,
      });
    },
  );
}

/** The parked request as the tab's state read reports it. */
async function parkedDispatch(service: NativeAgentService) {
  const update = await service.getSessionStateUpdate({ ...identity, viewVersion: 1 });
  if (update.status !== "snapshot") throw new Error(`Unexpected ${update.status}`);
  return update.value.recoverableDispatch;
}

async function reopened(storage: StorageService) {
  const next = new StorageService(storage.getDataDir());
  await next.init();
  return next;
}

describe("durable queue-to-steer handoff", () => {
  test("steering a failed message releases its queue error only when it leaves the queue", async () => {
    await fixture(async ({ service, storage, setResponse }) => {
      await storage.reservePromptQueueHeadForDispatch(queueKey);
      await storage.failPromptQueueDispatch(queueKey, item.requestId);
      setResponse({ outcome: "idle" });
      await service.steerQueuedPrompt({ ...identity, messageId: item.id });
      expect((await storage.getPromptQueue(queueKey))?.dispatchError?.messageId).toBe(item.id);
      setResponse({ outcome: "applied" });
      await service.steerQueuedPrompt({ ...identity, messageId: item.id });
      const queue = await storage.getPromptQueue(queueKey);
      expect(queue?.messages).toEqual([tail]);
      expect(queue?.dispatchError).toBeUndefined();
      expect(await storage.reservePromptQueueHeadForDispatch(queueKey)).toMatchObject({
        message: tail,
      });
    });
  });

  test("a Retry that finds a failed head's steer missed also retries that head, which drains", async () => {
    await fixture(
      async ({ service, storage, setResponse, setStatus, setProviderStatus, perform, send }) => {
        await storage.reservePromptQueueHeadForDispatch(queueKey);
        await storage.failPromptQueueDispatch(queueKey, item.requestId, "The model is at capacity");
        setResponse({ outcome: "unknown" });
        await service.steerQueuedPrompt({ ...identity, messageId: item.id });
        setStatus("absent");
        expect(
          await service.retryRecoverableDispatch({ ...identity, requestId: item.requestId }),
        ).toEqual({ outcome: "accepted", deliveredAs: "queued", requestId: item.requestId });
        const queue = await storage.getPromptQueue(queueKey);
        expect(queue?.messages).toEqual([item, tail]);
        // The reported success is real: the head is no longer parked on its
        // own earlier failure, and only it may run past that failure.
        expect(queue?.dispatchError).toBeUndefined();
        expect(queue?.retryMessage?.messageId).toBe(item.id);
        expect(perform).toHaveBeenCalledTimes(1);

        // The turn ends on the provider's sticky error; the head still goes.
        setProviderStatus("error");
        await service.drainPromptQueueForSession(identity);
        expect(send).toHaveBeenCalledTimes(1);
        expect(send.mock.calls[0]?.[2]?.requestId).toBe(item.requestId);
        expect((await storage.getPromptQueue(queueKey))?.messages).toEqual([tail]);
      },
    );
  });

  test("a Retry whose steer of another message missed leaves the failed head parked", async () => {
    await fixture(async ({ service, storage, setResponse, setStatus }) => {
      await storage.reservePromptQueueHeadForDispatch(queueKey);
      await storage.failPromptQueueDispatch(queueKey, item.requestId);
      setResponse({ outcome: "unknown" });
      await service.steerQueuedPrompt({ ...identity, messageId: tail.id });
      setStatus("absent");
      expect(
        await service.retryRecoverableDispatch({ ...identity, requestId: tail.id }),
      ).toMatchObject({ outcome: "accepted", deliveredAs: "queued" });
      const queue = await storage.getPromptQueue(queueKey);
      expect(queue?.messages).toEqual([item, tail]);
      expect(queue?.dispatchError?.messageId).toBe(item.id);
      expect(queue?.retryMessage).toBeUndefined();
    });
  });

  test("steering a different message preserves the failed head", async () => {
    await fixture(async ({ service, storage }) => {
      await storage.reservePromptQueueHeadForDispatch(queueKey);
      await storage.failPromptQueueDispatch(queueKey, item.requestId);
      await service.steerQueuedPrompt({ ...identity, messageId: tail.id });
      const queue = await storage.getPromptQueue(queueKey);
      expect(queue?.messages).toEqual([item]);
      expect(queue?.dispatchError?.messageId).toBe(item.id);
    });
  });

  test("a steer still being sent is reported as settling, however long the send takes", async () => {
    const start = Date.parse("2026-12-24T12:00:00.000Z");
    let now = start;
    setSystemTime(new Date(start));
    try {
      await fixture(
        async ({ service, perform }) => {
          const sent = Promise.withResolvers<void>();
          const answer = Promise.withResolvers<NativeAgentSessionActionOutcome>();
          perform.mockImplementationOnce(async () => {
            sent.resolve();
            return answer.promise;
          });
          const steer = service.steerQueuedPrompt({ ...identity, messageId: item.id });
          await sent.promise;
          try {
            for (const elapsed of [0, 34_999, 35_000, 120_000]) {
              now = start + elapsed;
              expect(await parkedDispatch(service)).toMatchObject({
                kind: "steer",
                status: "reconciling",
              });
            }
          } finally {
            // A failed check must not leave the send open: cleanup waits for it.
            answer.resolve({ outcome: "applied" });
          }
          await steer;
          expect(await parkedDispatch(service)).toBeUndefined();
        },
        { now: () => now },
      );
    } finally {
      setSystemTime();
    }
  });

  test("a steer whose send was abandoned needs the user once the cutoff passes", async () => {
    const start = Date.parse("2026-12-24T12:00:00.000Z");
    let now = start;
    setSystemTime(new Date(start));
    try {
      await fixture(
        async ({ service, storage }) => {
          // What a backend that stopped mid-send leaves: a record nothing sends.
          await storage.reservePromptQueueSteer(key, item.id, "run-1");
          now = start + 34_999;
          expect(await parkedDispatch(service)).toMatchObject({ status: "reconciling" });
          now = start + 35_000;
          expect(await parkedDispatch(service)).toMatchObject({
            requestId: item.requestId,
            kind: "steer",
            status: "action-required",
          });
        },
        { now: () => now },
      );
    } finally {
      setSystemTime();
    }
  });

  test("an unanswered steer counts from when its send ended, after a reload and a Retry", async () => {
    const reserved = Date.parse("2026-12-24T12:00:00.000Z");
    const lost = reserved + 40_000;
    let now = reserved;
    setSystemTime(new Date(reserved));
    try {
      await fixture(
        async ({ service, storage, perform, setResponse }) => {
          const sent = Promise.withResolvers<void>();
          const answer = Promise.withResolvers<NativeAgentSessionActionOutcome>();
          perform.mockImplementationOnce(async () => {
            sent.resolve();
            return answer.promise;
          });
          const steer = service.steerQueuedPrompt({ ...identity, messageId: item.id });
          await sent.promise;
          now = lost;
          setSystemTime(new Date(lost));
          answer.reject(new Error("Response lost"));
          await steer;

          const unconfirmedAt = new Date(lost).toISOString();
          const stored = {
            state: "unknown",
            createdAt: new Date(reserved).toISOString(),
            unconfirmedAt,
          };
          const reloaded = await (await reopened(storage)).getNativeAgentSession(key);
          expect(reloaded?.pendingSteer).toMatchObject(stored);
          expect(recoverableDispatchOf(reloaded!, lost + 14_999, [])?.status).toBe("reconciling");
          expect(recoverableDispatchOf(reloaded!, lost + 15_000, [])?.status).toBe(
            "action-required",
          );
          now = lost + 14_999;
          expect(await parkedDispatch(service)).toMatchObject({ status: "reconciling" });
          now = lost + 15_000;
          expect(await parkedDispatch(service)).toMatchObject({ status: "action-required" });

          setSystemTime(new Date(now));
          setResponse(new Error("Response lost again"));
          await service.retryRecoverableDispatch({ ...identity, requestId: item.requestId });
          expect((await storage.getNativeAgentSession(key))?.pendingSteer).toMatchObject(stored);
        },
        { now: () => now },
      );
    } finally {
      setSystemTime();
    }
  });

  test("a lost applied response cannot dispatch the item twice", async () => {
    await fixture(async ({ service, storage, perform }) => {
      await service.steerQueuedPrompt({ ...identity, messageId: item.id }); // caller loses this response
      expect((await storage.getPromptQueue(queueKey))?.messages).toEqual([tail]);
      expect(await service.steerQueuedPrompt({ ...identity, messageId: item.id })).toBeNull();
      expect(perform).toHaveBeenCalledTimes(1);
      const action = perform.mock.calls[0] as unknown[];
      expect(action[1]).toMatchObject({ requestId: item.requestId, expectedRunId: "run-1" });
    });
  });

  test("a thrown provider response stays reserved across reload and reconciles delivery", async () => {
    await fixture(async ({ service, storage, perform, setResponse, setStatus }) => {
      setResponse(new Error("Response lost after admission"));
      expect(await service.steerQueuedPrompt({ ...identity, messageId: item.id })).toEqual({
        outcome: "unknown",
        requestId: item.requestId,
      });
      await storage.enqueuePromptQueueMessage(queueKey, identity.environmentId, item); // retry a lost enqueue response
      const next = await reopened(storage);
      expect((await next.getPromptQueue(queueKey))?.messages).toEqual([tail]);
      expect((await next.getPromptQueue(queueKey))?.inFlight?.message).toEqual(item);
      expect(await service.steerQueuedPrompt({ ...identity, messageId: item.id })).toEqual({
        outcome: "unknown",
        requestId: item.requestId,
      });
      expect(perform).toHaveBeenCalledTimes(1);
      setStatus("dispatched");
      await service.drainPromptQueueForSession(identity);
      expect((await next.getPromptQueue(queueKey))?.inFlight).toBeUndefined();
      expect((await next.getPromptQueue(queueKey))?.messages).toEqual([tail]);
      expect((await next.getNativeAgentSession(key))?.dispatchedRequestIds).toContain(
        item.requestId,
      );
    });
  });

  for (const outcome of ["idle", "mismatch", "rejected"] as const) {
    test(`unknown followed by ${outcome} restores all metadata exactly once`, async () => {
      await fixture(async ({ service, storage, setResponse }) => {
        setResponse({ outcome: "unknown" });
        await service.steerQueuedPrompt({ ...identity, messageId: item.id });
        setResponse(
          outcome === "rejected"
            ? { outcome, requestId: item.requestId, reason: "steer-not-recorded" }
            : { outcome },
        );
        const retry = await service.retryRecoverableDispatch({
          ...identity,
          requestId: item.requestId,
        });
        if (outcome !== "rejected") {
          expect(retry).toEqual({
            outcome: "accepted",
            deliveredAs: "queued",
            requestId: item.requestId,
          });
        }
        const next = await reopened(storage);
        await next.recoverPromptQueueSteer(key, item.requestId);
        await next.recoverPromptQueueSteer(key, item.requestId);
        expect((await next.getPromptQueue(queueKey))?.messages).toEqual([item, tail]);
        expect((await next.getNativeAgentSession(key))?.pendingSteer).toBeUndefined();
      });
    });
  }

  test("a queued steer confirmed absent on Retry returns to its slot without a second steer", async () => {
    await fixture(async ({ service, storage, setResponse, setStatus, perform }) => {
      setResponse({ outcome: "unknown" });
      await service.steerQueuedPrompt({ ...identity, messageId: tail.id });
      setStatus("absent");
      expect(await service.retryRecoverableDispatch({ ...identity, requestId: tail.id })).toEqual({
        outcome: "accepted",
        deliveredAs: "queued",
        requestId: tail.id,
      });
      expect((await storage.getPromptQueue(queueKey))?.messages).toEqual([item, tail]);
      expect(perform).toHaveBeenCalledTimes(1);
    });
  });

  test.each([false, true])(
    "Codex startup leaves an unconfirmed steer recoverable without polling or replay (stale=%s)",
    async (stale) => {
      const target = { ...identity, agent: "codex" as const };
      const sessionKey = nativeAgentSessionStorageKey(
        target.environmentId,
        target.agent,
        target.logicalSessionKey,
      );
      const queue = target.agent + "\0" + target.logicalSessionKey;
      const stub = createProviderStub("codex");
      const receipt = Promise.withResolvers<"unknown">();
      const entered = Promise.withResolvers<void>();
      const steerStatus = mock(async () => {
        entered.resolve();
        return receipt.promise;
      });
      const perform = mock(async () => ({ outcome: "unknown" }));
      Object.assign(stub.provider, { steerStatus, performSessionAction: perform });
      await withService(
        {
          prefix: "codex-parked-",
          provider: async () => stub.provider,
          now: () => Date.now() + (stale ? 3 * 60 * 60_000 : 0),
        },
        async ({ service, storage }) => {
          await service.ensureSession(target);
          await storage.enqueuePromptQueueMessage(queue, target.environmentId, item);
          const pending = await storage.reservePromptQueueSteer(sessionKey, item.id, "run-1");
          await storage.dispatchNativeAgentSteerOnce(sessionKey, pending!, async () => ({
            outcome: "unknown",
          }));
          try {
            await service.init();
            if (!stale) await entered.promise;
          } finally {
            receipt.resolve("unknown");
          }
          await service.drainPromptQueueForSession(target);
          expect((await service.getProjection(target))?.recoverableDispatch).toMatchObject({
            requestId: item.requestId,
            kind: "steer",
            status: stale ? "action-required" : "reconciling",
          });
          await service.drainPromptQueueForSession(target);
          expect(steerStatus).toHaveBeenCalledTimes(stale ? 0 : 1);
          expect(perform).not.toHaveBeenCalled();
          expect(stub.send).not.toHaveBeenCalled();
          expect(
            await service.retryRecoverableDispatch({ ...target, requestId: item.requestId }),
          ).toMatchObject({ outcome: "unknown" });
          expect(perform).toHaveBeenCalledTimes(1);
          expect(perform.mock.calls[0]).toContainEqual(
            expect.objectContaining({ requestId: item.requestId }),
          );
          await service.discardRecoverableDispatch({ ...target, requestId: item.requestId });
          expect((await storage.getPromptQueue(queue))?.inFlight).toBeUndefined();
          expect((await storage.getNativeAgentSession(sessionKey))?.pendingSteer).toBeUndefined();
          expect(stub.send).not.toHaveBeenCalled();
        },
      );
    },
  );

  test("a held startup receipt check leaves the session lease to the activity sweep", async () => {
    const target = { ...identity, agent: "codex" as const };
    const sessionKey = nativeAgentSessionStorageKey(
      target.environmentId,
      target.agent,
      target.logicalSessionKey,
    );
    const queue = target.agent + "\0" + target.logicalSessionKey;
    const stub = createProviderStub("codex");
    const receipt = Promise.withResolvers<"dispatched">();
    const entered = Promise.withResolvers<void>();
    const steerStatus = mock(async () => {
      entered.resolve();
      return receipt.promise;
    });
    Object.assign(stub.provider, { steerStatus });
    await withService(
      { prefix: "codex-held-receipt-", provider: async () => stub.provider },
      async ({ service, storage }) => {
        await service.ensureSession(target);
        await storage.enqueuePromptQueueMessage(queue, target.environmentId, item);
        const pending = await storage.reservePromptQueueSteer(sessionKey, item.id, "run-1");
        await storage.dispatchNativeAgentSteerOnce(sessionKey, pending!, async () => ({
          outcome: "unknown",
        }));
        try {
          service.holdPassiveSteerChecks();
          await service.init();
          // The tracked startup drain runs after init resolves. Unheld, it
          // would enter the provider read here, holding the session lease.
          await Promise.race([entered.promise, new Promise((resolve) => setTimeout(resolve, 250))]);
          // The startup sweep records a changed turn state under the same
          // session lease a receipt check holds across its provider read.
          const session = await storage.getNativeAgentSession(sessionKey);
          const recorded = storage.recordNativeAgentActivityTurn(session!, "settled");
          const outcome = await Promise.race([
            recorded.then(() => "recorded" as const),
            new Promise<"blocked">((resolve) => setTimeout(() => resolve("blocked"), 500)),
          ]);
          expect(outcome).toBe("recorded");
          expect(steerStatus).not.toHaveBeenCalled();
          service.releasePassiveSteerChecks();
          await entered.promise;
          expect(steerStatus).toHaveBeenCalledTimes(1);
          receipt.resolve("dispatched");
        } finally {
          receipt.resolve("dispatched");
          service.releasePassiveSteerChecks();
        }
        await service.drainPromptQueueForSession(target);
        expect(steerStatus).toHaveBeenCalledTimes(1);
        expect((await storage.getNativeAgentSession(sessionKey))?.pendingSteer).toBeUndefined();
      },
    );
  });

  test("absent reconciliation restores the reserved item with no mounted renderer", async () => {
    await fixture(async ({ service, storage, setResponse, setStatus, perform }) => {
      setResponse({ outcome: "unknown" });
      await service.steerQueuedPrompt({ ...identity, messageId: item.id });
      setStatus("absent");
      await service.drainPromptQueueForSession(identity);
      const next = await reopened(storage);
      expect((await next.getPromptQueue(queueKey))?.messages).toEqual([item, tail]);
      expect((await next.getNativeAgentSession(key))?.pendingSteer).toBeUndefined();
      expect(perform).toHaveBeenCalledTimes(1);
    });
  });

  test("another pending steer never takes ownership of this item", async () => {
    await fixture(async ({ service, storage, setResponse, perform }) => {
      setResponse({ outcome: "unknown" });
      await service.performProjectionAction({
        ...identity,
        action: { kind: "steer", text: "Composer instruction" },
      });
      await expect(
        service.steerQueuedPrompt({ ...identity, messageId: item.id }),
      ).rejects.toThrow();
      expect((await storage.getPromptQueue(queueKey))?.messages).toEqual([item, tail]);
      expect(perform).toHaveBeenCalledTimes(1);
    });
  });

  test("interruption after queue reservation but before the receipt restores safely", async () => {
    await fixture(async ({ service, storage, perform }) => {
      const internal = storageInternals(storage).repos.nativeAgentSessions as unknown as {
        saveNativeAgentSession: (...args: unknown[]) => Promise<void>;
      };
      const write = spyOn(internal, "saveNativeAgentSession").mockRejectedValueOnce(
        new Error("Interrupted receipt write"),
      );
      try {
        await expect(
          service.steerQueuedPrompt({ ...identity, messageId: item.id }),
        ).rejects.toThrow("Interrupted");
      } finally {
        write.mockRestore();
      }
      const next = await reopened(storage);
      await next.recoverPromptQueueSteer(key, item.requestId);
      expect((await next.getPromptQueue(queueKey))?.messages).toEqual([item, tail]);
      expect(perform).not.toHaveBeenCalled();
    });
  });

  for (const settlement of ["applied", "restore", "discard"] as const) {
    test(`restart finishes durable ${settlement} settlement without resending`, async () => {
      await fixture(async ({ service, storage, perform, setResponse }) => {
        setResponse({ outcome: "unknown" });
        await service.steerQueuedPrompt({ ...identity, messageId: item.id });
        const internal = storageInternals(storage).repos.nativeAgentDeliveries as unknown as {
          settlePromptQueueSteerSource: (...args: unknown[]) => Promise<void>;
        };
        const write = spyOn(internal, "settlePromptQueueSteerSource").mockRejectedValueOnce(
          new Error("Interrupted settlement"),
        );
        try {
          const operation =
            settlement === "applied"
              ? storage.confirmNativeAgentSteer(key, item.requestId)
              : storage.clearPendingNativeAgentSteer(key, item.requestId, settlement === "discard");
          await expect(operation).rejects.toThrow("Interrupted");
        } finally {
          write.mockRestore();
        }
        const next = await reopened(storage);
        await next.recoverPromptQueueSteer(key, item.requestId);
        expect((await next.getPromptQueue(queueKey))?.messages).toEqual(
          settlement === "restore" ? [item, tail] : [tail],
        );
        expect((await next.getNativeAgentSession(key))?.pendingSteer).toBeUndefined();
        expect(perform).toHaveBeenCalledTimes(1);
      });
    });
  }

  test("reconciliation cannot use an absent read taken before an in-flight send", async () => {
    await fixture(async ({ storage }) => {
      const pending = await storage.reservePromptQueueSteer(key, item.id, "run-1");
      let release!: () => void;
      let entered!: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let admitted = false;
      const sending = storage.dispatchNativeAgentSteerOnce(key, pending!, async () => {
        entered();
        await gate;
        admitted = true;
        return { outcome: "unknown" };
      });
      await started;
      const read = mock(async () => (admitted ? ("dispatched" as const) : ("absent" as const)));
      const reconciling = storage.reconcileNativeAgentSteer(key, item.requestId, read);
      try {
        expect(read).not.toHaveBeenCalled();
      } finally {
        release();
      }
      await sending;
      expect(await reconciling).toBe("dispatched");
      expect((await storage.getPromptQueue(queueKey))?.messages).toEqual([tail]);
    });
  });

  test("a retry waiting on the session lease cannot revive a discarded steer", async () => {
    await fixture(async ({ storage, service, setResponse, perform }) => {
      setResponse({ outcome: "unknown" });
      const outcome = await service.performProjectionAction({
        ...identity,
        action: { kind: "steer", text: "Withdraw this" },
      });
      const pending = (await storage.getNativeAgentSession(key))!.pendingSteer!;
      expect(outcome.requestId).toBe(pending.requestId);
      await service.discardRecoverableDispatch({ ...identity, requestId: pending.requestId });
      const retry = mock(async () => ({ outcome: "applied" as const }));
      await expect(
        storage.dispatchNativeAgentSteerOnce(key, pending, retry, { requirePending: true }),
      ).rejects.toThrow("recoverable dispatch changed");
      expect(retry).not.toHaveBeenCalled();
      expect(perform).toHaveBeenCalledTimes(1);
      expect((await storage.getNativeAgentSession(key))?.pendingSteer).toBeUndefined();
    });
  });

  test("a reservation settled absent before handoff cannot be recreated and sent", async () => {
    await fixture(async ({ storage }) => {
      const pending = await storage.reservePromptQueueSteer(key, item.id, "run-1");
      await storage.reconcileNativeAgentSteer(key, item.requestId, async () => "absent");
      const send = mock(async () => ({ outcome: "applied" as const }));
      expect(await storage.dispatchNativeAgentSteerOnce(key, pending!, send)).toEqual({
        outcome: "mismatch",
      });
      expect(send).not.toHaveBeenCalled();
      expect((await storage.getPromptQueue(queueKey))?.messages).toEqual([item, tail]);
    });
  });

  test("malformed settlement data cannot turn a reserved source into a discard", async () => {
    await fixture(async ({ storage }) => {
      await storage.reservePromptQueueSteer(key, item.id, "run-1");
      const session = await storage.getNativeAgentSession(key);
      for (const queueSettlement of [["applied"], ["restore"], ["discard"], {}, null]) {
        expect(
          isPersistedNativeAgentSession(
            { ...session, pendingSteer: { ...session!.pendingSteer, queueSettlement } },
            key,
          ),
        ).toBe(false);
      }
    });
  });

  test("manual steering rejects async answers, attachments, commands, and annotations on the backend", async () => {
    await fixture(async ({ service, storage, perform }) => {
      for (const blocked of [
        { id: "async-question:q", text: "Answer" },
        { id: "command", text: "/test", command: {} },
        { id: "image", text: "See this", attachments: [{}] },
        {
          id: "unreferenced-image",
          text: "See this",
          attachments: [{ type: "image", path: "/workspace/.orkestrator/attachments/shot.png" }],
        },
        {
          id: "annotation",
          text: "Note",
          origin: { kind: "web-annotation", requestId: "req", bodyHash: "hash" },
        },
      ]) {
        await storage.enqueuePromptQueueMessage(queueKey, identity.environmentId, blocked);
        await expect(
          service.steerQueuedPrompt({ ...identity, messageId: blocked.id }),
        ).rejects.toThrow("cannot be steered");
      }
      expect(perform).not.toHaveBeenCalled();
    });
  });
});

describe("steering around an automated Build request", () => {
  const resolve = {
    id: "resolve",
    requestId: "resolve-request",
    text: "Resolve",
    mode: "build",
    preventPlanMode: true,
  };
  /** Records an accepted active turn, the way a real dispatch outcome does. */
  const activeTurn = (storage: StorageService, preventPlanMode: boolean) =>
    storage.dispatchNativeAgentPromptOnce(key, "active-turn", async () => ({
      dispatched: true as const,
      mode: "build" as const,
      ...(preventPlanMode ? { preventPlanMode: true } : {}),
    }));

  test("a guarded Resolve is never consumed by an unguarded turn and drains as its own turn", async () => {
    await fixture(async ({ service, storage, perform }) => {
      await activeTurn(storage, false);
      expect((await storage.getNativeAgentSession(key))?.lastDispatchedTurn).toEqual({
        requestId: "active-turn",
        mode: "build",
      });
      await storage.enqueuePromptQueueMessage(queueKey, identity.environmentId, resolve);
      await expect(
        service.steerQueuedPrompt({ ...identity, messageId: resolve.id }),
      ).rejects.toThrow("runs as its own Build turn");
      expect(perform).not.toHaveBeenCalled();
      // Still queued in its slot, flag intact, for the normal drain.
      expect((await storage.getPromptQueue(queueKey))?.messages).toEqual([item, tail, resolve]);
      expect((await storage.getPromptQueue(queueKey))?.inFlight).toBeUndefined();
      expect((await storage.getNativeAgentSession(key))?.dispatchedRequestIds ?? []).not.toContain(
        resolve.requestId,
      );
    });
  });

  test("a prompt no person sent waits for its own turn too, and goes out guarded", async () => {
    await fixture(async ({ service, storage, perform, send }) => {
      // What the public CLI leaves in the queue behind a person's turn: a
      // Build prompt with no mark of its own.
      const automated = {
        id: "automated",
        requestId: "automated",
        text: "From a script",
        mode: "build",
      };
      await activeTurn(storage, false);
      await storage.savePromptQueue(queueKey, identity.environmentId, [automated]);
      await expect(
        service.steerQueuedPrompt({ ...identity, messageId: automated.id }),
      ).rejects.toThrow("runs as its own Build turn");
      expect(perform).not.toHaveBeenCalled();
      expect((await storage.getPromptQueue(queueKey))?.messages).toEqual([automated]);

      // A person's message in the same place still joins the turn.
      await storage.enqueuePromptQueueMessage(queueKey, identity.environmentId, tail);
      expect(await service.steerQueuedPrompt({ ...identity, messageId: tail.id })).toEqual({
        outcome: "applied",
      });
      expect((await storage.getPromptQueue(queueKey))?.messages).toEqual([automated]);
      expect(send).not.toHaveBeenCalled();
    });
  });

  test("that prompt's own turn carries the guard", async () => {
    await fixture(async ({ service, storage, setProviderStatus, send }) => {
      await storage.savePromptQueue(queueKey, identity.environmentId, [
        { id: "automated", requestId: "automated", text: "From a script", mode: "build" },
      ]);
      setProviderStatus("idle");
      await service.drainPromptQueueForSession(identity);
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0]?.[2]).toMatchObject({ mode: "build", preventPlanMode: true });
    });
  });

  test("where nothing is guarded, a prompt no person sent steers as before", async () => {
    await fixture(async ({ service, storage, perform }) => {
      await storage.updateEnvironment(identity.environmentId, { interactionMode: "interactive" });
      await activeTurn(storage, false);
      await storage.savePromptQueue(queueKey, identity.environmentId, [
        { id: "automated", requestId: "automated", text: "From a script", mode: "build" },
      ]);
      expect(await service.steerQueuedPrompt({ ...identity, messageId: "automated" })).toEqual({
        outcome: "applied",
      });
      expect(perform).toHaveBeenCalledTimes(1);
    });
  });

  test("a turn that ran in Plan is not a guarded one, whatever its record asked for", async () => {
    await fixture(async ({ service, storage, perform }) => {
      // A goal started in a tab a person set to Plan: its turns plan.
      await storage.dispatchNativeAgentPromptOnce(key, "active-turn", async () => ({
        dispatched: true as const,
        mode: "plan" as const,
        preventPlanMode: true,
      }));
      await storage.enqueuePromptQueueMessage(queueKey, identity.environmentId, resolve);
      await expect(
        service.steerQueuedPrompt({ ...identity, messageId: resolve.id }),
      ).rejects.toThrow("runs as its own Build turn");
      expect(perform).not.toHaveBeenCalled();
    });
  });

  test("ordinary text steered into a guarded turn keeps the guard for a resend", async () => {
    await fixture(async ({ service, storage, perform }) => {
      await activeTurn(storage, true);
      expect(await service.steerQueuedPrompt({ ...identity, messageId: tail.id })).toEqual({
        outcome: "applied",
      });
      expect(perform).toHaveBeenCalledTimes(1);
      expect((await storage.getNativeAgentSession(key))?.lastDispatchedTurn).toMatchObject({
        requestId: tail.id,
        modelRequestId: "active-turn",
        preventPlanMode: true,
      });
    });
  });

  test("a guarded Resolve may steer into a turn that already carries the guard", async () => {
    await fixture(async ({ service, storage, perform }) => {
      await activeTurn(storage, true);
      await storage.enqueuePromptQueueMessage(queueKey, identity.environmentId, resolve);
      expect(await service.steerQueuedPrompt({ ...identity, messageId: resolve.id })).toEqual({
        outcome: "applied",
      });
      expect(perform).toHaveBeenCalledTimes(1);
      expect((await storage.getNativeAgentSession(key))?.lastDispatchedTurn).toMatchObject({
        requestId: resolve.requestId,
        preventPlanMode: true,
      });
    });
  });

  test("the next unrelated turn clears the guard", async () => {
    await fixture(async ({ storage }) => {
      await activeTurn(storage, true);
      await storage.dispatchNativeAgentPromptOnce(key, "next-turn", async () => ({
        dispatched: true as const,
        mode: "build" as const,
      }));
      expect((await storage.getNativeAgentSession(key))?.lastDispatchedTurn).toEqual({
        requestId: "next-turn",
        mode: "build",
      });
    });
  });

  test("a confirmed parked dispatch records its guard", async () => {
    await fixture(async ({ storage }) => {
      const pending = {
        requestId: "parked",
        prompt: "Resolve",
        mode: "build" as const,
        preventPlanMode: true,
        createdAt: new Date(0).toISOString(),
      };
      await expect(
        storage.dispatchNativeAgentPromptOnce(
          key,
          "parked",
          async () => {
            throw new Error("Response lost after admission");
          },
          pending,
        ),
      ).rejects.toThrow("Response lost");
      expect(
        (await reopened(storage).then((next) => next.getNativeAgentSession(key)))?.pendingDispatch,
      ).toMatchObject({
        preventPlanMode: true,
      });
      expect(await storage.confirmNativeAgentDispatch(key, "parked")).toBe(true);
      expect((await storage.getNativeAgentSession(key))?.lastDispatchedTurn).toEqual({
        requestId: "parked",
        mode: "build",
        preventPlanMode: true,
      });
    });
  });
});

describe("steering a queued prompt whose attachments are named by path", () => {
  const shotPath = "/workspace/.orkestrator/attachments/a/shot.png";
  const withShot = {
    id: "with-shot",
    text: buildInitialPromptWithAttachmentReferences("See this", [
      { name: "shot.png", path: shotPath },
    ]),
    attachments: [{ type: "image", path: shotPath, filename: "shot.png" }],
    fromPerson: true,
  };

  test("steers the text, path block included", async () => {
    await fixture(async ({ service, storage, perform }) => {
      await storage.enqueuePromptQueueMessage(queueKey, identity.environmentId, withShot);
      expect(await service.steerQueuedPrompt({ ...identity, messageId: withShot.id })).toEqual({
        outcome: "applied",
      });
      const [, action] = perform.mock.calls[0] as unknown[];
      expect(action).toMatchObject({ kind: "steer", text: withShot.text });
      expect((action as { text: string }).text).toContain(shotPath);
      expect((await storage.getPromptQueue(queueKey))?.messages).toEqual([item, tail]);
    });
  });

  test("a refused steer restores the item with its attachments", async () => {
    await fixture(async ({ service, storage, setResponse }) => {
      await storage.enqueuePromptQueueMessage(queueKey, identity.environmentId, withShot);
      setResponse({ outcome: "rejected", requestId: withShot.id, reason: "steer-not-recorded" });
      await service.steerQueuedPrompt({ ...identity, messageId: withShot.id });
      expect((await storage.getPromptQueue(queueKey))?.messages).toEqual([item, tail, withShot]);
    });
  });
});

describe("steering a queued prompt behind the head", () => {
  const later = { id: "later", text: "Then this", fromPerson: true };
  type Run = Parameters<typeof fixture>[0];
  // The fixture queues [item, tail]; add a third so `tail` sits in the middle.
  const withMiddle = (run: Run) =>
    fixture(async (context) => {
      await context.storage.enqueuePromptQueueMessage(queueKey, identity.environmentId, later);
      await run(context);
    });

  test("delivers that prompt as a steer and leaves the others in order", async () => {
    await withMiddle(async ({ service, storage, perform }) => {
      expect(await service.steerQueuedPrompt({ ...identity, messageId: tail.id })).toEqual({
        outcome: "applied",
      });
      expect(perform).toHaveBeenCalledTimes(1);
      const [, action] = perform.mock.calls[0] as unknown[];
      expect(action).toMatchObject({ kind: "steer", text: tail.text, requestId: tail.id });
      expect((await storage.getPromptQueue(queueKey))?.messages).toEqual([item, later]);
      expect((await storage.getNativeAgentSession(key))?.dispatchedRequestIds).toContain(tail.id);
    });
  });

  test("a refused steer goes back to its own slot, not the head", async () => {
    await withMiddle(async ({ service, storage, setResponse }) => {
      setResponse({ outcome: "rejected", requestId: tail.id, reason: "steer-not-recorded" });
      await service.steerQueuedPrompt({ ...identity, messageId: tail.id });
      expect((await storage.getPromptQueue(queueKey))?.messages).toEqual([item, tail, later]);
      expect((await storage.getPromptQueue(queueKey))?.inFlight).toBeUndefined();
    });
  });

  test("an ambiguous dispatch is reconciled, never re-sent", async () => {
    await withMiddle(async ({ service, storage, perform, setResponse, setStatus }) => {
      setResponse(new Error("Response lost after admission"));
      expect(await service.steerQueuedPrompt({ ...identity, messageId: tail.id })).toEqual({
        outcome: "unknown",
        requestId: tail.id,
      });
      // A second press while the first is unresolved replays the receipt.
      expect(await service.steerQueuedPrompt({ ...identity, messageId: tail.id })).toEqual({
        outcome: "unknown",
        requestId: tail.id,
      });
      expect(perform).toHaveBeenCalledTimes(1);
      setStatus("dispatched");
      await service.drainPromptQueueForSession(identity);
      expect(perform).toHaveBeenCalledTimes(1);
      expect((await storage.getPromptQueue(queueKey))?.messages).toEqual([item, later]);
    });
  });

  test("an ambiguous dispatch found absent restores the prompt to its slot after restart", async () => {
    await withMiddle(async ({ service, storage, perform, setResponse, setStatus }) => {
      setResponse({ outcome: "unknown" });
      await service.steerQueuedPrompt({ ...identity, messageId: tail.id });
      expect((await storage.getPromptQueue(queueKey))?.inFlight).toMatchObject({
        restoreAfterId: item.id,
      });
      setStatus("absent");
      await service.drainPromptQueueForSession(identity);
      const next = await reopened(storage);
      expect((await next.getPromptQueue(queueKey))?.messages).toEqual([item, tail, later]);
      expect(perform).toHaveBeenCalledTimes(1);
    });
  });
});

describe("restoreSteeredQueueItem", () => {
  const a = { id: "a", text: "A" };
  const b = { id: "b", text: "B" };
  const c = { id: "c", text: "C" };
  const inFlight = (restoreAfterId?: string) => ({
    message: c,
    requestId: "c",
    reservedAt: new Date(0).toISOString(),
    steer: true as const,
    ...(restoreAfterId === undefined ? {} : { restoreAfterId }),
  });

  test("returns the item after the one that was ahead of it", () => {
    expect(restoreSteeredQueueItem(inFlight("a"), [a, b])).toEqual([a, c, b]);
  });

  test("restores to the head when the item ahead has left, or for older reservations", () => {
    expect(restoreSteeredQueueItem(inFlight("gone"), [a, b])).toEqual([c, a, b]);
    expect(restoreSteeredQueueItem(inFlight(), [a, b])).toEqual([c, a, b]);
  });

  test("never duplicates an item a stale save put back", () => {
    expect(restoreSteeredQueueItem(inFlight("a"), [a, c, b])).toEqual([a, c, b]);
  });
});

describe("steering the home conversation under a machine selection", () => {
  test("a follow-up sent under another selection stays queued; the same selection steers", async () => {
    const stub = createProviderStub("cursor", { status: async () => "running" });
    const perform = mock(async () => ({ outcome: "applied" }) as NativeAgentSessionActionOutcome);
    Object.assign(stub.provider, {
      activeSteerRun: async () => ({ state: "running", runId: "run-1" }),
      steerStatus: async () => "unknown",
      performSessionAction: perform,
    });
    await withService(
      { prefix: "queued-steer-home-", provider: async () => stub.provider },
      async ({ service, storage }) => {
        const config = await storage.loadConfig();
        await storage.updateGlobalConfig({
          ...config.global,
          enabledAgentPlatforms: [...(config.global.enabledAgentPlatforms ?? []), "cursor"],
        });
        const coordinators = new CoordinatorService(storage, () => ({
          enabled: true,
          running: true,
          error: null,
        }));
        const { workspace } = await coordinators.ensure(ORKESTRATOR_WORKSPACE_ID);
        const main = workspace.conversations[0]!;
        await coordinators.assignConversationAgent(ORKESTRATOR_WORKSPACE_ID, main.id, "cursor");
        // The running turn was admitted with machine A selected.
        await storage.coordinators.mutateCoordinatorWorkspace(
          ORKESTRATOR_WORKSPACE_ID,
          (current) =>
            current
              ? {
                  ...current,
                  conversations: current.conversations.map((conversation) =>
                    conversation.id === main.id
                      ? { ...conversation, homeMachineFilter: ["bk_a"] }
                      : conversation,
                  ),
                }
              : current,
        );
        const home = {
          environmentId: coordinatorRuntimeId(workspace.id, main.id),
          agent: "cursor" as const,
          logicalSessionKey: main.logicalSessionKey,
        };
        await service.ensureSession(home);
        const homeQueue = `${home.agent}\0${home.logicalSessionKey}`;
        const switched = { id: "switched", text: "Find bk_a's app", machineFilter: ["bk_b"] };
        const same = { id: "same", text: "And its tests", machineFilter: ["bk_a"] };
        await storage.enqueuePromptQueueMessage(homeQueue, home.environmentId, switched);
        await storage.enqueuePromptQueueMessage(homeQueue, home.environmentId, same);

        await expect(service.steerQueuedPrompt({ ...home, messageId: "switched" })).rejects.toThrow(
          "different machine selection",
        );
        expect(perform).not.toHaveBeenCalled();
        expect((await storage.getPromptQueue(homeQueue))?.messages).toEqual([switched, same]);
        // Queuing never changed the running turn's selection.
        expect(
          (await storage.coordinators.getCoordinatorWorkspace(ORKESTRATOR_WORKSPACE_ID))
            ?.conversations[0]?.homeMachineFilter,
        ).toEqual(["bk_a"]);

        expect(await service.steerQueuedPrompt({ ...home, messageId: "same" })).toMatchObject({
          outcome: "applied",
        });
        expect(perform).toHaveBeenCalledTimes(1);
        expect((await storage.getPromptQueue(homeQueue))?.messages).toEqual([switched]);
      },
    );
  });
});
