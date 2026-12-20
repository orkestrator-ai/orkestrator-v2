/**
 * Retry and Discard of a parked user steer. The parked record is the only copy
 * of the steer's text, so nothing may release it before the text is somewhere
 * else: in its turn, in the journal under a replacement turn's id, or in the
 * queue. And while it is parked, it holds the queue rather than failing it.
 */
import { describe, expect, mock, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NativeAgentSessionActionOutcome } from "@orkestrator/protocol/native-agent";
import {
  AmbiguousPromptDispatchError,
  PromptRejectedError,
  type ProviderStatus,
} from "../agent-provider-contract.js";
import type { NativeAgentRuntimeProvider } from "./provider.js";
import { NativeAgentService, nativeAgentSessionStorageKey } from "./service.js";
import {
  addEnvironment,
  createProviderStub,
  createStorage,
  refusingInvoke,
  withService,
} from "./service-projection-test-support.js";
import { queueInternals } from "./service-test-collaborators.js";
import { MAX_QUEUE_DISPATCH_ATTEMPTS } from "./service-shared.js";

type SteerAction = Parameters<NonNullable<NativeAgentRuntimeProvider["performSessionAction"]>>[1];

const identity = {
  environmentId: "env-1",
  agent: "cursor" as const,
  logicalSessionKey: "env-env-1:steer-recovery",
};
const key = nativeAgentSessionStorageKey(
  identity.environmentId,
  identity.agent,
  identity.logicalSessionKey,
);
const queueKey = `${identity.agent}\0${identity.logicalSessionKey}`;
const CHANGED = "The recoverable dispatch changed; refresh before retrying";

/** A provider whose first steer loses its answer, then reports `steerStatus`. */
function parkingProvider(options: {
  steerStatus: () => "dispatched" | "absent" | "unknown";
  status?: () => ProviderStatus;
  send?: (prompt: string) => Promise<void>;
  steer?: () => Promise<NativeAgentSessionActionOutcome>;
}) {
  const stub = createProviderStub("cursor", {
    status: async () => options.status?.() ?? "idle",
    ...(options.send ? { send: async (_id, prompt) => options.send!(prompt) } : {}),
  });
  const performSessionAction = mock(async (_sessionId: string, action: SteerAction) => {
    if (options.steer) return options.steer();
    throw new Error(`lost answer for ${action.kind}`);
  });
  Object.assign(stub.provider, {
    activeSteerRun: async () => ({ state: "running", runId: "run-1" }),
    steerStatus: async () => options.steerStatus(),
    performSessionAction,
  });
  return { ...stub, performSessionAction };
}

async function parkSteer(
  service: NativeAgentService,
  text: string,
  extra: { onMissedTurn?: "refuse" } = {},
): Promise<string> {
  await service.ensureSession(identity);
  const parked = await service.performProjectionAction({
    ...identity,
    action: { kind: "steer", text, ...extra },
  });
  expect(parked.outcome).toBe("unknown");
  return parked.requestId!;
}

describe("a withdrawn user steer handed to a new turn", () => {
  test("a refused replacement keeps the steer, and a Retry after a restart sends it once", async () => {
    let refuse = true;
    const stub = parkingProvider({
      steerStatus: () => "absent",
      send: async () => {
        if (refuse) throw new PromptRejectedError("The provider refused the prompt");
      },
    });
    const dataDir = await mkdtemp(join(tmpdir(), "ork-steer-handoff-refused-"));
    const storage = await createStorage(dataDir);
    await addEnvironment(storage);
    const first = new NativeAgentService(storage, refusingInvoke, {
      provider: async () => stub.provider,
    });
    let second: NativeAgentService | undefined;
    try {
      const steerId = await parkSteer(first, "Use the smaller fix");
      const refused = await first.retryRecoverableDispatch({ ...identity, requestId: steerId });
      expect(refused.outcome).toBe("rejected");
      if (refused.outcome !== "rejected") throw new Error("expected a refusal");
      expect(refused.error).toContain("The steering instruction is kept");
      const kept = (await storage.getNativeAgentSession(key))?.pendingSteer;
      expect(kept).toMatchObject({ requestId: steerId, text: "Use the smaller fix" });
      const replacement = kept!.replacementRequestId!;
      expect(replacement).toBeString();
      expect((await first.getProjection(identity))?.recoverableDispatch?.requestId).toBe(steerId);

      await first.shutdown();
      const reopened = await createStorage(dataDir);
      second = new NativeAgentService(reopened, refusingInvoke, {
        provider: async () => stub.provider,
      });
      expect((await reopened.getNativeAgentSession(key))?.pendingSteer?.replacementRequestId).toBe(
        replacement,
      );
      refuse = false;
      const sent = await second.retryRecoverableDispatch({ ...identity, requestId: steerId });
      expect(sent).toEqual({
        outcome: "accepted",
        requestId: replacement,
        deliveredAs: "new-turn",
      });
      const session = await reopened.getNativeAgentSession(key);
      expect(session?.pendingSteer).toBeUndefined();
      expect(session?.dispatchedRequestIds).toContain(replacement);
      expect(session?.dispatchedRequestIds ?? []).not.toContain(steerId);
      // One refused attempt and one delivery, both under the same id; the
      // withdrawn steer was never posted to the provider again.
      expect(stub.send).toHaveBeenCalledTimes(2);
      expect(stub.send.mock.calls.map((call) => call[2]?.requestId)).toEqual([
        replacement,
        replacement,
      ]);
      expect(stub.performSessionAction).toHaveBeenCalledTimes(1);
      // A further Retry finds nothing left to recover.
      await expect(
        second.retryRecoverableDispatch({ ...identity, requestId: steerId }),
      ).resolves.toMatchObject({ outcome: "rejected" });
      expect(stub.send).toHaveBeenCalledTimes(2);
    } finally {
      await first.shutdown();
      await second?.shutdown();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  test("an ambiguous replacement becomes its own recoverable prompt and releases the steer", async () => {
    const stub = parkingProvider({
      steerStatus: () => "absent",
      send: async () => {
        throw new AmbiguousPromptDispatchError("The provider's answer was lost");
      },
    });
    await withService(
      { prefix: "ork-steer-handoff-ambiguous-", provider: async () => stub.provider },
      async ({ service, storage }) => {
        const steerId = await parkSteer(service, "Keep the text");
        const outcome = await service.retryRecoverableDispatch({ ...identity, requestId: steerId });
        const session = await storage.getNativeAgentSession(key);
        // The text now lives in the parked prompt, under the replacement id.
        expect(session?.pendingSteer).toBeUndefined();
        expect(session?.pendingDispatch?.prompt).toContain("Keep the text");
        expect(outcome).toMatchObject({
          outcome: "unknown",
          requestId: session?.pendingDispatch?.requestId,
        });
      },
    );
  });
});

describe("a parked steer bound to its own turn", () => {
  test("a background read still clears it once the provider proves it absent", async () => {
    let status: "unknown" | "absent" = "unknown";
    const stub = parkingProvider({ steerStatus: () => status });
    await withService(
      { prefix: "ork-steer-refuse-background-", provider: async () => stub.provider },
      async ({ service, storage }) => {
        await parkSteer(service, "Only this run", { onMissedTurn: "refuse" });
        status = "absent";
        await service.promptReadiness(identity);
        expect((await storage.getNativeAgentSession(key))?.pendingSteer).toBeUndefined();
        expect(stub.send).not.toHaveBeenCalled();
      },
    );
  });

  test("a Retry that proves it absent clears it and reports the refusal", async () => {
    const stub = parkingProvider({ steerStatus: () => "absent" });
    await withService(
      { prefix: "ork-steer-refuse-retry-", provider: async () => stub.provider },
      async ({ service, storage }) => {
        const steerId = await parkSteer(service, "Only this run", { onMissedTurn: "refuse" });
        await expect(
          service.retryRecoverableDispatch({ ...identity, requestId: steerId }),
        ).resolves.toEqual({
          outcome: "rejected",
          error: "The steering instruction missed its turn and was refused.",
        });
        expect((await storage.getNativeAgentSession(key))?.pendingSteer).toBeUndefined();
        expect(stub.send).not.toHaveBeenCalled();
        expect(await storage.getPromptQueue(queueKey)).toBeNull();
      },
    );
  });
});

describe("the queue behind a parked steer", () => {
  test("holds instead of failing, and drains once the steer is discarded", async () => {
    const stub = parkingProvider({ steerStatus: () => "absent" });
    await withService(
      { prefix: "ork-steer-queue-hold-", provider: async () => stub.provider },
      async ({ service, storage }) => {
        const steerId = await parkSteer(service, "Withdrawn by Stop");
        await storage.enqueuePromptQueueMessage(queueKey, identity.environmentId, {
          id: "queued-1",
          text: "Queued before the stop",
        });
        for (let pass = 0; pass <= MAX_QUEUE_DISPATCH_ATTEMPTS + 1; pass += 1) {
          // A passive read keeps the withdrawn steer for the user's choice.
          await service.promptReadiness(identity);
          await service.drainPromptQueueForSession(identity);
          queueInternals(service).queueRetryAt.delete(queueKey);
        }
        const held = await storage.getPromptQueue(queueKey);
        expect(held?.dispatchError).toBeUndefined();
        expect(held?.inFlight).toBeUndefined();
        expect(held?.messages).toEqual([expect.objectContaining({ id: "queued-1" })]);
        expect(stub.send).not.toHaveBeenCalled();
        expect((await storage.getNativeAgentSession(key))?.pendingSteer?.requestId).toBe(steerId);

        await service.discardRecoverableDispatch({ ...identity, requestId: steerId });
        await service.drainPromptQueueForSession(identity);
        expect(stub.send).toHaveBeenCalledTimes(1);
        expect(stub.send.mock.calls[0]?.[2]?.requestId).toBe("queued-1");
        expect((await storage.getPromptQueue(queueKey))?.messages ?? []).toEqual([]);
      },
    );
  });
});

describe("a Retry racing another client's Discard", () => {
  test("answers rejected when the steer is discarded before the retry's own send", async () => {
    const stub = parkingProvider({ steerStatus: () => "unknown" });
    await withService(
      { prefix: "ork-steer-retry-discard-", provider: async () => stub.provider },
      async ({ service, storage }) => {
        const steerId = await parkSteer(service, "Discard me");
        const original = storage.dispatchNativeAgentSteerOnce.bind(storage);
        const send = spyOn(storage, "dispatchNativeAgentSteerOnce").mockImplementation(
          async (...args) => {
            // The other client's Discard lands after this Retry checked the
            // record and before it takes the session lease to resend it.
            await service.discardRecoverableDispatch({ ...identity, requestId: steerId });
            return original(...args);
          },
        );
        try {
          await expect(
            service.retryRecoverableDispatch({ ...identity, requestId: steerId }),
          ).resolves.toEqual({ outcome: "rejected", error: CHANGED });
        } finally {
          send.mockRestore();
        }
        expect(stub.performSessionAction).toHaveBeenCalledTimes(1);
        expect((await storage.getNativeAgentSession(key))?.pendingSteer).toBeUndefined();
        expect(stub.send).not.toHaveBeenCalled();
      },
    );
  });
});

describe("a queued message retried past the provider's sticky error", () => {
  test("keeps its permission across a restart, and a second failure parks it again", async () => {
    const stub = createProviderStub("cursor", {
      status: async () => "error" as ProviderStatus,
      send: async () => {
        throw new PromptRejectedError("The model is still at capacity");
      },
    });
    const dataDir = await mkdtemp(join(tmpdir(), "ork-queue-retry-restart-"));
    const storage = await createStorage(dataDir);
    await addEnvironment(storage);
    let service: NativeAgentService | undefined;
    try {
      const row = { id: "row-1", requestId: "send-1", text: "Try once more" };
      await storage.savePromptQueue(queueKey, identity.environmentId, [row]);
      await storage.reservePromptQueueHeadForDispatch(queueKey);
      await storage.failPromptQueueDispatch(queueKey, row.requestId, "The model is at capacity");
      const failure = (await storage.getPromptQueue(queueKey))!.dispatchError!;
      await storage.retryPromptQueueDispatch(queueKey, {
        requestId: failure.requestId,
        messageFingerprint: failure.messageFingerprint,
      });
      storage.close();

      const reopened = await createStorage(dataDir);
      service = new NativeAgentService(reopened, refusingInvoke, {
        provider: async () => stub.provider,
      });
      await service.ensureSession(identity);
      await service.drainPromptQueueForSession(identity);
      expect(stub.send).toHaveBeenCalledTimes(1);
      expect(stub.send.mock.calls[0]?.[2]?.requestId).toBe(row.requestId);
      const parked = await reopened.getPromptQueue(queueKey);
      expect(parked?.retryMessage).toBeUndefined();
      expect(parked?.dispatchError).toMatchObject({ messageId: row.id });

      // The permission was for one attempt; the queue stays parked now.
      await service.drainPromptQueueForSession(identity);
      expect(stub.send).toHaveBeenCalledTimes(1);
    } finally {
      await service?.shutdown();
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});
