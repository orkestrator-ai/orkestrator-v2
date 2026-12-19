/**
 * Agent mail waits while the person is typing in the tab's composer. Native
 * dispatch checks that hold at admission, again after the provider status
 * probe, and one last time inside the dispatch window immediately before the
 * provider sees the prompt: the pending-record write and change tracking's
 * capture run after admission and can outlast a return to the draft.
 */
import { expect, test } from "bun:test";
import type { NativeAgentChangeTrackingHooks } from "./service-shared.js";
import { createProviderStub, withService } from "./service-projection-test-support.js";

const identity = {
  environmentId: "env-1",
  agent: "claude" as const,
  logicalSessionKey: "env-env-1:tab-mail",
  origin: "interactive-native" as const,
};
const draftKey = `claude:env-1:${encodeURIComponent(identity.logicalSessionKey)}`;

test("focus that returns while the turn is being prepared keeps mail out of the provider", async () => {
  const stub = createProviderStub("claude");
  let pauseCapture: Promise<void> | undefined;
  let captureEntered: (() => void) | undefined;
  const outcomes: string[] = [];
  const hooks: NativeAgentChangeTrackingHooks = {
    prepareTurnStart: async () => {
      captureEntered?.();
      await pauseCapture;
      return { kind: "untracked" };
    },
    markTurnDispatched: (_environmentId, _logicalSessionKey, requestId, outcome) => {
      outcomes.push(`${requestId}:${outcome}`);
    },
    noteProviderObserved: () => undefined,
    noteFork: () => undefined,
  };
  await withService(
    {
      prefix: "orkestrator-native-mail-focus-race-",
      provider: async () => stub.provider,
      changeTracking: () => hooks,
    },
    async ({ storage, service }) => {
      const session = await service.ensureSession(identity);
      const markIdle = () =>
        (
          service as unknown as {
            launches: { observedSessionActivity: Map<string, unknown> };
          }
        ).launches.observedSessionActivity.set(session.key, {
          providerSessionId: session.providerSessionId,
          state: "idle",
        });
      markIdle();

      let releaseCapture: (() => void) | undefined;
      pauseCapture = new Promise<void>((resolve) => {
        releaseCapture = resolve;
      });
      const entered = new Promise<void>((resolve) => {
        captureEntered = resolve;
      });
      const held = service.dispatchMailInject({
        ...identity,
        prompt: "peer mail",
        requestId: "mail-during-capture",
      });
      await entered;
      // Admission passed; the person clicks back into the draft now.
      storage.mailDraftFocus.report("editor", 1, draftKey);
      releaseCapture?.();
      expect(await held).toEqual({ outcome: "held", reason: "draft" });
      expect(stub.send).not.toHaveBeenCalled();
      expect(outcomes).toEqual(["mail-during-capture:rejected"]);
      expect((await storage.getNativeAgentSession(session.key))?.pendingDispatch).toBeUndefined();

      // Releasing focus lets the next pass deliver exactly once.
      pauseCapture = undefined;
      captureEntered = undefined;
      storage.mailDraftFocus.report("editor", 2, null);
      markIdle();
      expect(
        await service.dispatchMailInject({
          ...identity,
          prompt: "peer mail",
          requestId: "mail-after-release",
        }),
      ).toMatchObject({ outcome: "accepted" });
      expect(stub.send).toHaveBeenCalledTimes(1);
      expect(stub.send.mock.calls[0]?.[1]).toBe("peer mail");
      expect(outcomes).toEqual(["mail-during-capture:rejected", "mail-after-release:accepted"]);
    },
  );
});

test("a queued prompt keeps its request id if focus returns just before provider send", async () => {
  const stub = createProviderStub("claude");
  const queueKey = `claude\0${identity.logicalSessionKey}`;
  let focusDuringCapture: (() => void) | undefined;
  const hooks: NativeAgentChangeTrackingHooks = {
    prepareTurnStart: async () => {
      focusDuringCapture?.();
      return { kind: "untracked" };
    },
    markTurnDispatched: () => undefined,
    noteProviderObserved: () => undefined,
    noteFork: () => undefined,
  };
  await withService(
    {
      prefix: "native-queue-focus-race-",
      provider: async () => stub.provider,
      changeTracking: () => hooks,
    },
    async ({ storage, service }) => {
      const session = await service.ensureSession(identity);
      focusDuringCapture = () => storage.mailDraftFocus.report("editor", 1, draftKey);
      await storage.savePromptQueue(queueKey, identity.environmentId, [
        { id: "queued", text: "Queued prompt" },
      ]);
      await service.drainPromptQueueForSession(identity);
      expect(stub.send).not.toHaveBeenCalled();
      expect((await storage.getPromptQueue(queueKey))?.inFlight?.requestId).toBe("queued");
      expect((await storage.getNativeAgentSession(session.key))?.pendingDispatch).toBeUndefined();

      focusDuringCapture = undefined;
      storage.mailDraftFocus.report("editor", 2, null);
      await service.drainPromptQueueForSession(identity);
      await service.drainPromptQueueForSession(identity);
      expect(stub.send).toHaveBeenCalledTimes(1);
      expect(stub.send.mock.calls[0]?.[2].requestId).toBe("queued");
      expect((await storage.getPromptQueue(queueKey))?.inFlight).toBeUndefined();
    },
  );
});
