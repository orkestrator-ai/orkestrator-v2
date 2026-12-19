/**
 * Agent mail waits while the person is typing in the tab's composer. Native
 * dispatch checks that hold at admission, again after the provider status
 * probe, and one last time inside the dispatch window immediately before the
 * provider sees the prompt: the pending-record write and change tracking's
 * capture run after admission and can outlast a return to the draft. A
 * queued Codex answer steered into a running turn is checked the same way,
 * under the session lease just before the provider is asked to steer.
 */
import { expect, mock, test } from "bun:test";
import { nativeAsyncQuestionRequestId } from "@orkestrator/protocol/native-agent";
import type { NativeAgentChangeTrackingHooks } from "./service-shared.js";
import type { NativeAgentRuntimeProvider } from "../agent-provider-contract.js";
import {
  createProviderStub,
  waitForCondition,
  withService,
} from "./service-projection-test-support.js";
import { signInResendRequestId } from "./sign-in-resend.js";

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

test("focus during sign-in resend preparation defers delivery until a background sweep", async () => {
  const stub = createProviderStub("claude", {
    messages: async () => [
      { role: "user", content: "First prompt" },
      { role: "assistant", content: "Not logged in · Please run /login" },
    ],
  });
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
      prefix: "native-sign-in-focus-race-",
      provider: async () => stub.provider,
      changeTracking: () => hooks,
    },
    async ({ storage, service }) => {
      const session = await service.dispatchPrompt({
        ...identity,
        requestId: "first",
        prompt: "First prompt",
      });
      expect(await service.signInResends.status(identity)).toEqual({ pending: true });
      focusDuringCapture = () => storage.mailDraftFocus.report("editor", 1, draftKey);
      expect(await service.signInResends.resendHeldPrompts()).toBe(0);
      expect(stub.send).toHaveBeenCalledTimes(1);
      const held = await storage.getNativeAgentSession(session.key);
      expect(held?.pendingDispatch).toBeUndefined();
      expect(held?.signInResend?.requestId).toBe("first");

      focusDuringCapture = undefined;
      storage.mailDraftFocus.report("editor", 2, null);
      await service.reconcileAgentActivity();
      const resendId = signInResendRequestId("first");
      await waitForCondition(
        async () =>
          (await storage.getNativeAgentSession(session.key))?.dispatchedRequestIds?.at(-1) ===
          resendId,
      );
      await service.reconcileAgentActivity();
      expect(stub.send).toHaveBeenCalledTimes(2);
      expect(stub.send.mock.calls[1]?.[2].requestId).toBe(resendId);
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
      // Nothing was sent, so the item is back at the head, still queued (and
      // so cancellable) under its own identity rather than shown in flight.
      const held = await storage.getPromptQueue(queueKey);
      expect(held?.inFlight).toBeUndefined();
      expect(held?.messages).toMatchObject([{ id: "queued", text: "Queued prompt" }]);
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

test("a queued Codex answer is not steered if focus returns while steering is qualified", async () => {
  const codex = { ...identity, agent: "codex" as const, logicalSessionKey: "env-env-1:tab-answer" };
  const codexDraftKey = `codex:env-1:${encodeURIComponent(codex.logicalSessionKey)}`;
  const queueKey = `codex\0${codex.logicalSessionKey}`;
  const requestId = nativeAsyncQuestionRequestId("question-focus");
  let pause: Promise<void> | undefined;
  let entered: (() => void) | undefined;
  const stub = createProviderStub("codex", { status: async () => "running" });
  // The shared stub has no steering surface; add the three calls steering uses.
  const performSessionAction = mock(
    async (_sessionId: string, action: { kind: string; requestId?: string }) => ({
      outcome: "applied" as const,
      requestId: action.kind === "steer" ? action.requestId : undefined,
    }),
  );
  const provider = Object.assign(stub.provider, {
    activeSteerRun: async () => {
      entered?.();
      await pause;
      return { state: "running" as const, runId: "turn-9" };
    },
    steerStatus: async () => "unknown" as const,
    performSessionAction,
  }) as unknown as NativeAgentRuntimeProvider;
  await withService(
    { prefix: "native-steer-focus-race-", provider: async () => provider },
    async ({ storage, service }) => {
      const session = await service.ensureSession(codex);
      await storage.savePromptQueue(queueKey, codex.environmentId, [
        { id: requestId, text: "Answers to your questions:\n\n- Target: Staging" },
      ]);
      let resume: (() => void) | undefined;
      pause = new Promise<void>((resolve) => {
        resume = resolve;
      });
      const reached = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const drain = service.drainPromptQueueForSession(codex);
      await reached;
      // The answer is reserved and steering is being qualified; the person
      // clicks back into the draft now.
      storage.mailDraftFocus.report("editor", 1, codexDraftKey);
      resume?.();
      await drain;
      expect(performSessionAction).not.toHaveBeenCalled();
      const held = await storage.getNativeAgentSession(session.key);
      expect(held?.pendingSteer).toBeUndefined();
      expect(held?.dispatchedRequestIds ?? []).not.toContain(requestId);
      const queue = await storage.getPromptQueue(queueKey);
      expect(queue?.inFlight).toBeUndefined();
      expect(queue?.messages).toMatchObject([{ id: requestId }]);

      // Released, the same answer is steered exactly once under its own id.
      pause = undefined;
      entered = undefined;
      storage.mailDraftFocus.report("editor", 2, null);
      await service.drainPromptQueueForSession(codex);
      expect(performSessionAction).toHaveBeenCalledTimes(1);
      expect(performSessionAction.mock.calls[0]?.[1]).toMatchObject({
        kind: "steer",
        requestId,
        expectedRunId: "turn-9",
      });
      expect((await storage.getPromptQueue(queueKey))?.messages).toEqual([]);
      expect((await storage.getNativeAgentSession(session.key))?.dispatchedRequestIds).toContain(
        requestId,
      );
    },
  );
});
