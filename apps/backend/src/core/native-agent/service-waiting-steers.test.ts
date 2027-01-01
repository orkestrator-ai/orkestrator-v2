/**
 * A steer Claude accepted but has not read (`docs/architecture/native-agent-service.md`,
 * "Steers the agent has not read yet"): what the views show, what becomes of
 * it when it is read, never read or cannot be accounted for, and that its text
 * is delivered once whatever happens.
 */
import { describe, expect, mock, test } from "bun:test";
import {
  NATIVE_AGENT_PROGRESSIVE_VIEW_VERSION,
  type NativeAgentSessionActionOutcome,
} from "@orkestrator/protocol/native-agent";
import type { ProviderSteerDispatchStatus } from "../agent-provider-contract.js";
import { StorageService } from "../storage/service.js";
import { storageInternals } from "../storage/test-support.js";
import type { NativeAgentRuntimeProvider } from "./provider.js";
import { nativeAgentSessionStorageKey } from "./service.js";
import { createProviderStub, withService } from "./service-projection-test-support.js";
import { NativeAgentWaitingSteers } from "./waiting-steers.js";

type SteerAction = Parameters<NonNullable<NativeAgentRuntimeProvider["performSessionAction"]>>[1];
type Agent = "claude" | "cursor";

const item = {
  id: "queued-item",
  requestId: "queued-request",
  text: "Use bun instead",
  model: "model-a",
  mode: "build",
  fromPerson: true,
};
const tail = { id: "tail", text: "Next task", fromPerson: true };

async function until(condition: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
    await Bun.sleep(10);
  }
}

async function fixture(
  run: (context: {
    service: Parameters<Parameters<typeof withService>[1]>[0]["service"];
    storage: StorageService;
    provider: NativeAgentRuntimeProvider;
    identity: { environmentId: string; agent: Agent; logicalSessionKey: string };
    key: string;
    queueKey: string;
    steers: ReturnType<typeof mock>;
    /** "Interrupt and send" for a steer that already waits. */
    interrupts: ReturnType<
      typeof mock<NonNullable<NativeAgentRuntimeProvider["interruptForWaitingSteer"]>>
    >;
    sent: () => Array<{ text: string; requestId: string | undefined }>;
    /** What the provider says of every steer, or only of the one with this text. */
    answer: (status: ProviderSteerDispatchStatus, text?: string) => void;
    turn: (status: "running" | "idle") => void;
    asked: () => number;
  }) => Promise<void>,
  options: {
    agent?: Agent;
    interruptSupported?: boolean;
    waitingInterruptSupported?: boolean;
  } = {},
): Promise<void> {
  const agent = options.agent ?? "claude";
  const identity = { environmentId: "env-1", agent, logicalSessionKey: "env-env-1:waiting" };
  const key = nativeAgentSessionStorageKey(
    identity.environmentId,
    agent,
    identity.logicalSessionKey,
  );
  let reading: ProviderSteerDispatchStatus = "waiting";
  const readings = new Map<string, ProviderSteerDispatchStatus>();
  let status: "running" | "idle" = "running";
  let asked = 0;
  const stub = createProviderStub(agent, {
    status: async () => status,
    send: async () => {
      status = "running";
    },
  });
  const steers = mock(
    async (_sessionId: string, _action: SteerAction): Promise<NativeAgentSessionActionOutcome> => ({
      outcome: "applied",
      reading: "waiting",
    }),
  );
  const interrupts = mock(
    async (
      _sessionId: string,
      requestId: string,
      _expectedRunId: string,
    ): Promise<NativeAgentSessionActionOutcome> => ({
      outcome: "applied",
      requestId,
      reading: "waiting",
      interrupted: true,
    }),
  );
  Object.assign(stub.provider, {
    waitingSteerInterruptSupported: async () => options.waitingInterruptSupported ?? true,
    interruptForWaitingSteer: interrupts,
    activeSteerRun: async () =>
      status === "running" ? { state: "running", runId: "run-1" } : { state: "idle" },
    steerInterruptSupported: async () => options.interruptSupported ?? true,
    steerStatus: async (_sessionId: string, requestId: string) => {
      asked += 1;
      const call = steers.mock.calls.find(
        ([, action]) => action.kind === "steer" && action.requestId === requestId,
      );
      const text = call?.[1].kind === "steer" ? call[1].text : undefined;
      return readings.get(text ?? "") ?? reading;
    },
    performSessionAction: steers,
  });
  await withService(
    { prefix: "waiting-steers-", provider: async () => stub.provider },
    async ({ service, storage }) => {
      await service.ensureSession(identity);
      await run({
        service,
        storage,
        provider: stub.provider,
        identity,
        key,
        queueKey: `${agent}\0${identity.logicalSessionKey}`,
        steers,
        interrupts,
        sent: () =>
          stub.send.mock.calls.map(([, text, sendOptions]) => ({
            text,
            requestId: sendOptions.requestId,
          })),
        answer: (value, text) => {
          if (text === undefined) reading = value;
          else readings.set(text, value);
        },
        turn: (value) => {
          status = value;
        },
        asked: () => asked,
      });
    },
  );
}

describe("a steer the agent has not read yet", () => {
  test("is shown as waiting by both views, and is gone once read", async () => {
    await fixture(async ({ service, storage, identity, key, answer }) => {
      expect(
        await service.performProjectionAction({
          ...identity,
          action: { kind: "steer", text: "Use bun instead" },
        }),
      ).toEqual({ outcome: "applied", reading: "waiting" });
      const waiting = [
        { requestId: expect.any(String), text: "Use bun instead", createdAt: expect.any(String) },
      ];
      expect((await service.getProjection(identity))?.waitingSteers).toEqual(waiting);
      const state = () =>
        service.getSessionStateUpdate({
          ...identity,
          viewVersion: NATIVE_AGENT_PROGRESSIVE_VIEW_VERSION,
        });
      expect(await state()).toMatchObject({ value: { waitingSteers: waiting } });

      answer("dispatched");
      await until(async () => !(await storage.getNativeAgentSession(key))?.waitingSteers);
      await until(async () => !(await service.getProjection(identity))?.waitingSteers);
      expect(await state()).not.toHaveProperty("value.waitingSteers");
      const session = await storage.getNativeAgentSession(key);
      expect(session?.dispatchedRequestIds).toHaveLength(1);
      expect(await storage.getPromptQueue(`claude\0${identity.logicalSessionKey}`)).toBeNull();
    });
  });

  test("goes back to the front of the queue with its settings when the turn ends first, and is sent once", async () => {
    await fixture(async (context) => {
      const { service, storage, identity, key, queueKey, answer, turn, sent, steers } = context;
      await storage.enqueuePromptQueueMessage(queueKey, "env-1", tail);
      await storage.enqueuePromptQueueMessage(queueKey, "env-1", item);
      await service.steerQueuedPrompt({ ...identity, messageId: item.id });
      expect((await storage.getPromptQueue(queueKey))?.messages).toEqual([tail]);

      // The turn is over, but nothing says yet whether the steer was read.
      turn("idle");
      await service.drainPromptQueueForSession(identity);
      expect(sent()).toEqual([]);

      answer("absent");
      await service.drainPromptQueueForSession(identity);
      await until(() => sent().length > 0);
      expect(sent()).toEqual([{ text: item.text, requestId: item.requestId }]);
      await until(async () => (await storage.getPromptQueue(queueKey))?.inFlight === undefined);
      expect((await storage.getPromptQueue(queueKey))?.messages).toEqual([tail]);
      const session = await storage.getNativeAgentSession(key);
      expect(session?.waitingSteers).toBeUndefined();
      expect(session?.dispatchedRequestIds).toEqual([item.requestId]);
      expect(steers).toHaveBeenCalledTimes(1);
    });
  });

  test("a typed steer returns as literal text under the caller's own turn id", async () => {
    await fixture(async ({ service, storage, identity, queueKey, answer, steers }) => {
      const steer = () =>
        service.performProjectionAction({
          ...identity,
          action: { kind: "steer", text: "/clear is literal", turnRequestId: "operation-1" },
        });
      await steer();
      answer("absent");
      await until(async () => Boolean((await storage.getPromptQueue(queueKey))?.messages.length));
      expect((await storage.getPromptQueue(queueKey))?.messages).toEqual([
        {
          id: "operation-1",
          requestId: "operation-1",
          text: "/clear is literal",
          command: { kind: "literal" },
          preserveSessionMode: true,
          // The person who typed it is still its sender when it goes out as a turn.
          fromPerson: true,
        },
      ]);
      // The caller replays its request: the queue already has it.
      expect(await steer()).toMatchObject({ outcome: "applied", deliveredAs: "queued" });
      expect(steers).toHaveBeenCalledTimes(1);
    });
  });

  test("a steer the public CLI sent returns as an automated message", async () => {
    await fixture(async ({ service, storage, identity, queueKey, answer }) => {
      await service.performProjectionAction({
        ...identity,
        action: { kind: "steer", text: "From a script", automated: true },
      });
      answer("absent");
      await until(async () => Boolean((await storage.getPromptQueue(queueKey))?.messages.length));
      const [returned] = (await storage.getPromptQueue(queueKey))!.messages;
      expect(returned).toMatchObject({ text: "From a script", preserveSessionMode: true });
      expect(returned).not.toHaveProperty("fromPerson");
    });
  });

  test("several unread steers keep their order ahead of the queue", async () => {
    await fixture(async ({ service, storage, identity, queueKey, answer }) => {
      await storage.enqueuePromptQueueMessage(queueKey, "env-1", tail);
      for (const text of ["first", "second"])
        await service.performProjectionAction({ ...identity, action: { kind: "steer", text } });
      answer("absent");
      await until(async () => (await storage.getPromptQueue(queueKey))?.messages.length === 3);
      expect(
        (await storage.getPromptQueue(queueKey))?.messages.map((m) => (m as { text: string }).text),
      ).toEqual(["first", "second", tail.text]);
    });
  });

  test("one that cannot be accounted for is parked, not sent again", async () => {
    await fixture(async ({ service, storage, identity, key, queueKey, answer, turn, sent }) => {
      await service.performProjectionAction({
        ...identity,
        action: { kind: "steer", text: "Use bun instead" },
      });
      answer("unknown");
      await until(
        async () => (await storage.getNativeAgentSession(key))?.pendingSteer !== undefined,
      );
      const session = await storage.getNativeAgentSession(key);
      expect(session?.pendingSteer).toMatchObject({ state: "unknown", text: "Use bun instead" });
      expect(session?.waitingSteers).toBeUndefined();
      expect(session?.dispatchedRequestIds ?? []).toEqual([]);
      turn("idle");
      await storage.enqueuePromptQueueMessage(queueKey, "env-1", tail);
      await service.drainPromptQueueForSession(identity);
      expect(sent()).toEqual([]);
      expect((await service.getProjection(identity))?.recoverableDispatch).toMatchObject({
        kind: "steer",
      });
    });
  });

  test("a parked steer confirmed as accepted is followed until it is read", async () => {
    await fixture(async ({ service, storage, identity, key, answer, steers }) => {
      steers.mockImplementationOnce(async () => {
        throw new Error("Response lost after admission");
      });
      answer("unknown");
      const outcome = await service.performProjectionAction({
        ...identity,
        action: { kind: "steer", text: "Use bun instead" },
      });
      expect(outcome.outcome).toBe("unknown");
      answer("waiting");
      await service.getProjection(identity);
      await until(
        async () => (await storage.getNativeAgentSession(key))?.waitingSteers?.length === 1,
      );
      expect((await storage.getNativeAgentSession(key))?.pendingSteer).toBeUndefined();
      answer("dispatched");
      await until(async () => !(await storage.getNativeAgentSession(key))?.waitingSteers);
      expect(steers).toHaveBeenCalledTimes(1);
    });
  });

  test("a full waiting list refuses the next one unsent", async () => {
    await fixture(async ({ service, storage, identity, key, steers }) => {
      const steer = (text: string) =>
        service.performProjectionAction({ ...identity, action: { kind: "steer", text } });
      for (let index = 0; index < 20; index += 1) await steer(`steer ${index}`);
      expect(await steer("one too many")).toMatchObject({
        outcome: "rejected",
        reason: "steer-capacity-exceeded",
      });
      expect(steers).toHaveBeenCalledTimes(20);
      expect((await storage.getNativeAgentSession(key))?.pendingSteer).toBeUndefined();
    });
  });

  test("a full waiting list refuses a queued message too, which keeps its place", async () => {
    await fixture(async ({ service, storage, identity, key, queueKey, steers }) => {
      for (let index = 0; index < 20; index += 1)
        await service.performProjectionAction({
          ...identity,
          action: { kind: "steer", text: `steer ${index}` },
        });
      for (const message of [{ id: "head", text: "Before it" }, item, tail])
        await storage.enqueuePromptQueueMessage(queueKey, "env-1", message);
      expect(await service.steerQueuedPrompt({ ...identity, messageId: item.id })).toMatchObject({
        outcome: "rejected",
        reason: "steer-capacity-exceeded",
      });
      expect(steers).toHaveBeenCalledTimes(20);
      const queue = await storage.getPromptQueue(queueKey);
      expect(queue?.messages.map((message) => (message as { id: string }).id)).toEqual([
        "head",
        item.id,
        tail.id,
      ]);
      expect(queue?.inFlight).toBeUndefined();
      const session = await storage.getNativeAgentSession(key);
      expect(session?.pendingSteer).toBeUndefined();
      expect(session?.waitingSteers).toHaveLength(20);
    });
  });

  test("a parked steer found waiting stays parked until the full list has room", async () => {
    await fixture(async ({ service, storage, identity, key, answer, steers }) => {
      const steer = (text: string) =>
        service.performProjectionAction({ ...identity, action: { kind: "steer", text } });
      for (let index = 0; index < 19; index += 1) await steer(`steer ${index}`);
      answer("unknown", "parked");
      steers.mockImplementationOnce(async () => {
        throw new Error("Response lost after admission");
      });
      const { requestId } = (await steer("parked")) as { requestId: string };
      // The list fills up while the parked one is unaccounted for.
      const session = (await storage.getNativeAgentSession(key))!;
      await storageInternals(storage).repos.nativeAgentSessions.saveNativeAgentSession(key, {
        ...session,
        waitingSteers: [
          ...session.waitingSteers!,
          { ...session.waitingSteers![0]!, requestId: "twentieth", text: "steer 0" },
        ],
      });
      const waiting = async () => "waiting" as const;
      expect(await storage.reconcileNativeAgentSteer(key, requestId, waiting)).toBeUndefined();
      answer("waiting", "parked");
      expect((await service.retryRecoverableDispatch({ ...identity, requestId })).outcome).toBe(
        "unknown",
      );
      const full = await storage.getNativeAgentSession(key);
      expect(full?.pendingSteer?.requestId).toBe(requestId);
      expect(full?.waitingSteers).toHaveLength(20);

      // One is read, and the parked steer takes its place in the list.
      answer("dispatched", "steer 0");
      await until(async () => {
        await storage.reconcileNativeAgentSteer(key, requestId, waiting);
        return (await storage.getNativeAgentSession(key))?.pendingSteer === undefined;
      });
      const moved = (await storage.getNativeAgentSession(key))?.waitingSteers ?? [];
      expect(moved).toHaveLength(20);
      expect(moved.at(-1)).toMatchObject({ requestId, text: "parked" });
    });
  });

  test("steers decided in different passes return in the order they were sent", async () => {
    await fixture(async ({ service, storage, identity, key, queueKey, answer }) => {
      await storage.enqueuePromptQueueMessage(queueKey, "env-1", tail);
      for (const text of ["first", "second", "third"])
        await service.performProjectionAction({ ...identity, action: { kind: "steer", text } });
      const waiting = async () => (await storage.getNativeAgentSession(key))?.waitingSteers;
      answer("absent", "first");
      await until(async () => (await waiting())?.[0]?.unread === true);
      expect((await storage.getPromptQueue(queueKey))?.messages).toEqual([tail]);
      answer("absent", "third");
      await until(async () => (await waiting())?.[2]?.unread === true);
      answer("dispatched", "second");
      await until(async () => (await storage.getPromptQueue(queueKey))?.messages.length === 3);
      expect(
        (await storage.getPromptQueue(queueKey))?.messages.map((m) => (m as { text: string }).text),
      ).toEqual(["first", "third", tail.text]);
      expect(await waiting()).toBeUndefined();
      expect((await storage.getNativeAgentSession(key))?.dispatchedRequestIds).toHaveLength(1);
    });
  });
});

// A bridge that restarted answers `unknown` for good, and its journal never
// sends a request id it already holds a second time.
describe("a steer parked because nothing accounts for it", () => {
  type Context = Parameters<Parameters<typeof fixture>[0]>[0];
  /** Three `unknown` answers park it. */
  const parked = async ({ storage, key, answer }: Context) => {
    answer("unknown");
    await until(async () => (await storage.getNativeAgentSession(key))?.pendingSteer !== undefined);
    return (await storage.getNativeAgentSession(key))!.pendingSteer!;
  };
  const bridgeForgot = ({ steers }: Context) =>
    steers.mockImplementation(async (_sessionId: string, action: SteerAction) => ({
      outcome: "unknown",
      requestId: (action as { requestId: string }).requestId,
    }));

  test("Retry waits for the turn it was sent into, then sends a typed one once", async () => {
    await fixture(async (context) => {
      const { service, storage, identity, key, turn, sent } = context;
      await service.performProjectionAction({
        ...identity,
        action: { kind: "steer", text: "Use bun instead", turnRequestId: "operation-1" },
      });
      const { requestId, ...record } = await parked(context);
      expect(record).toMatchObject({ origin: "user", accepted: true });
      expect(record).not.toHaveProperty("sourceQueue");
      bridgeForgot(context);
      expect(await service.retryRecoverableDispatch({ ...identity, requestId })).toMatchObject({
        outcome: "unknown",
      });
      expect(sent()).toEqual([]);

      turn("idle");
      expect(await service.retryRecoverableDispatch({ ...identity, requestId })).toMatchObject({
        outcome: "accepted",
        deliveredAs: "new-turn",
        requestId: "operation-1",
      });
      expect(sent()).toEqual([{ text: "Use bun instead", requestId: "operation-1" }]);
      expect((await storage.getNativeAgentSession(key))?.pendingSteer).toBeUndefined();
      expect(await service.retryRecoverableDispatch({ ...identity, requestId })).toMatchObject({
        outcome: "rejected",
        stale: true,
      });
      expect(sent()).toHaveLength(1);
    });
  });

  test("Retry returns a queued message whole, and the queue sends it once", async () => {
    await fixture(async (context) => {
      const { service, storage, identity, key, queueKey, turn, sent } = context;
      await storage.enqueuePromptQueueMessage(queueKey, "env-1", item);
      await storage.enqueuePromptQueueMessage(queueKey, "env-1", tail);
      await service.steerQueuedPrompt({ ...identity, messageId: item.id });
      const { requestId, ...record } = await parked(context);
      expect(record).toMatchObject({ sourceQueue: true, accepted: true });
      expect(record).not.toHaveProperty("origin");
      expect(await storage.getPromptQueue(queueKey)).toMatchObject({
        messages: [tail],
        inFlight: { message: item, requestId: item.requestId, steer: true },
      });
      bridgeForgot(context);
      turn("idle");
      expect(await service.retryRecoverableDispatch({ ...identity, requestId })).toMatchObject({
        outcome: "accepted",
        deliveredAs: "queued",
      });
      await service.drainPromptQueueForSession(identity);
      await until(() => sent().length > 0);
      expect(sent()).toEqual([{ text: item.text, requestId: item.requestId }]);
      await until(async () => (await storage.getPromptQueue(queueKey))?.inFlight === undefined);
      expect((await storage.getPromptQueue(queueKey))?.messages).toEqual([tail]);
      expect((await storage.getNativeAgentSession(key))?.dispatchedRequestIds).toEqual([
        item.requestId,
      ]);
    });
  });

  test("Retry returns agent mail to the queue, not to the user's own turn", async () => {
    await fixture(async (context) => {
      const { service, storage, identity, queueKey, turn } = context;
      const mailId = "11111111-1111-4111-8111-111111111111";
      await service.steerMailInject({ ...identity, text: "<mail/>", requestId: mailId });
      const { requestId, ...record } = await parked(context);
      expect(requestId).toBe(mailId);
      expect(record).toMatchObject({ sourceQueue: true });
      expect(record).not.toHaveProperty("origin");
      bridgeForgot(context);
      turn("idle");
      expect(await service.retryRecoverableDispatch({ ...identity, requestId })).toMatchObject({
        outcome: "accepted",
        deliveredAs: "queued",
      });
      expect(JSON.stringify(await storage.getPromptQueue(queueKey))).toContain("<mail/>");
    });
  });

  for (const source of ["typed", "queued"] as const) {
    test(`Discard drops a ${source} one for good and lets the queue go on`, async () => {
      await fixture(async (context) => {
        const { service, storage, identity, key, queueKey, turn, sent } = context;
        await storage.enqueuePromptQueueMessage(queueKey, "env-1", item);
        await storage.enqueuePromptQueueMessage(queueKey, "env-1", tail);
        if (source === "queued")
          await service.steerQueuedPrompt({ ...identity, messageId: item.id });
        else {
          await storage.removePromptQueueMessage(queueKey, "env-1", item.id);
          await service.performProjectionAction({
            ...identity,
            action: { kind: "steer", text: item.text },
          });
        }
        const { requestId } = await parked(context);
        expect(await service.discardRecoverableDispatch({ ...identity, requestId })).toEqual({
          discarded: true,
        });
        turn("idle");
        await service.drainPromptQueueForSession(identity);
        await until(() => sent().length > 0);
        expect(sent().map(({ text }) => text)).toEqual([tail.text]);
        expect((await storage.getNativeAgentSession(key))?.pendingSteer).toBeUndefined();
      });
    });
  }
});

describe("the ended turn's records", () => {
  test("move back to the request before an unread steer", async () => {
    await fixture(async ({ service, storage, identity, key }) => {
      const session = (await storage.getNativeAgentSession(key))!;
      await storage.dispatchNativeAgentPromptOnce(key, "prompt-1", async () => undefined);
      await service.performProjectionAction({
        ...identity,
        action: { kind: "steer", text: "Use bun instead" },
      });
      const [waiting] = (await storage.getNativeAgentSession(key))!.waitingSteers!;
      await storage.recordNativeAgentTurnInterrupt(
        key,
        session.providerSessionId,
        waiting!.requestId,
      );
      await storage.recordNativeAgentTurnOutcome(key, session.providerSessionId, {
        requestId: waiting!.requestId,
        outcome: "failed",
        observedAt: new Date().toISOString(),
      });
      const evidence = { requestId: waiting!.requestId, status: "absent" as const };
      // An answer about another attempt settles nothing.
      expect(
        await storage.settleWaitingNativeAgentSteers(key, [
          { ...evidence, expectedRunId: "run-0" },
        ]),
      ).toEqual({ settled: false, remaining: 1 });
      expect(
        await storage.settleWaitingNativeAgentSteers(key, [
          { ...evidence, expectedRunId: "run-1" },
        ]),
      ).toEqual({ settled: true, remaining: 0 });
      expect(await storage.getNativeAgentSession(key)).toMatchObject({
        dispatchedRequestIds: ["prompt-1"],
        lastDispatchedTurn: { requestId: "prompt-1" },
        interruptedRequestIds: ["prompt-1"],
        turnOutcomes: [{ requestId: "prompt-1", outcome: "failed" }],
      });
    });
  });
});

describe("interrupt and send", () => {
  test("asks the bridge to stop the step, from the composer and from the queue", async () => {
    await fixture(async ({ service, storage, identity, queueKey, steers }) => {
      expect((await service.getProjection(identity))?.capabilities?.actions).toMatchObject({
        steer: true,
        interruptAndSend: true,
      });
      await service.performProjectionAction({
        ...identity,
        action: { kind: "steer", text: "Stop and read this", interrupt: true },
      });
      await storage.enqueuePromptQueueMessage(queueKey, "env-1", item);
      await service.steerQueuedPrompt({ ...identity, messageId: item.id, interrupt: true });
      expect(steers.mock.calls.map((call) => call[1])).toMatchObject([
        { text: "Stop and read this", interrupt: true },
        { text: item.text, interrupt: true },
      ]);
    });
  });

  test("a plain steer, a queued steer and agent mail never ask for it", async () => {
    await fixture(async ({ service, storage, identity, queueKey, steers }) => {
      await service.performProjectionAction({
        ...identity,
        action: { kind: "steer", text: "Use bun instead" },
      });
      await storage.enqueuePromptQueueMessage(queueKey, "env-1", item);
      await service.steerQueuedPrompt({ ...identity, messageId: item.id });
      expect(
        await service.steerMailInject({ ...identity, text: "<mail/>", requestId: "mail-1" }),
      ).toEqual({ outcome: "applied" });
      expect(steers).toHaveBeenCalledTimes(3);
      for (const call of steers.mock.calls) expect(call[1]).not.toHaveProperty("interrupt");
    });
  });

  for (const [name, options] of [
    ["a bridge that predates it", { interruptSupported: false }],
    ["another agent", { agent: "cursor" }],
  ] as const) {
    test(`is neither offered nor sent as a plain steer on ${name}`, async () => {
      await fixture(async ({ service, storage, identity, queueKey, steers }) => {
        const actions = (await service.getProjection(identity))?.capabilities?.actions;
        expect(actions?.steer).toBe(true);
        expect(actions?.interruptAndSend ?? false).toBe(false);
        await expect(
          service.performProjectionAction({
            ...identity,
            action: { kind: "steer", text: "Stop and read this", interrupt: true },
          }),
        ).rejects.toThrow("cannot stop its current step");
        await storage.enqueuePromptQueueMessage(queueKey, "env-1", item);
        await expect(
          service.steerQueuedPrompt({ ...identity, messageId: item.id, interrupt: true }),
        ).rejects.toThrow("cannot stop its current step");
        expect(steers).not.toHaveBeenCalled();
        expect((await storage.getPromptQueue(queueKey))?.messages).toEqual([item]);
      }, options);
    });
  }
});

describe("interrupt and send for a steer that already waits", () => {
  type Context = Parameters<Parameters<typeof fixture>[0]>[0];
  const steer = async ({ service, identity }: Context, ...texts: string[]) => {
    for (const text of texts) {
      await service.performProjectionAction({ ...identity, action: { kind: "steer", text } });
    }
  };
  const waitingIds = async ({ storage, key }: Context) =>
    ((await storage.getNativeAgentSession(key))?.waitingSteers ?? []).map(
      ({ requestId }) => requestId,
    );

  test("names the message and its run to the bridge, and sends no second copy", async () => {
    await fixture(async (context) => {
      const { service, storage, identity, key, steers, interrupts, answer, sent } = context;
      expect((await service.getProjection(identity))?.capabilities?.actions).toMatchObject({
        interruptWaitingSteer: true,
      });
      await steer(context, "Use bun instead");
      const [requestId] = await waitingIds(context);
      expect(await service.interruptWaitingSteer({ ...identity, requestId: requestId! })).toEqual({
        outcome: "applied",
        requestId,
        reading: "waiting",
        interrupted: true,
      });
      const { providerSessionId } = (await storage.getNativeAgentSession(key))!;
      expect(interrupts.mock.calls).toEqual([[providerSessionId, requestId!, "run-1"]]);
      // Still followed as waiting until the provider says it was read.
      expect(await waitingIds(context)).toEqual([requestId!]);
      answer("dispatched");
      await until(async () => (await waitingIds(context)).length === 0);
      // Pressed on a row that has just been read.
      expect(
        await service.interruptWaitingSteer({ ...identity, requestId: requestId! }),
      ).toBeNull();
      expect(interrupts).toHaveBeenCalledTimes(1);
      expect(steers).toHaveBeenCalledTimes(1);
      expect(sent()).toEqual([]);
    });
  });

  test("keeps the others in their order, ahead of what was queued", async () => {
    await fixture(async (context) => {
      const { service, storage, identity, queueKey, interrupts, answer } = context;
      await steer(context, "first", "second", "third");
      await storage.enqueuePromptQueueMessage(queueKey, "env-1", tail);
      const ids = await waitingIds(context);
      interrupts.mockImplementationOnce(async (_session, requestId) => {
        // The bridge withdrew the others for it, and reports them one by one.
        answer("absent", "third");
        answer("absent", "first");
        return { outcome: "applied", requestId, reading: "waiting", interrupted: true };
      });
      await service.interruptWaitingSteer({ ...identity, requestId: ids[1]! });
      answer("dispatched", "second");
      await until(async () => (await waitingIds(context)).length === 0);
      expect((await storage.getPromptQueue(queueKey))?.messages).toMatchObject([
        { text: "first" },
        { text: "third" },
        { id: tail.id },
      ]);
    });
  });

  for (const outcome of ["unknown", "mismatch"] as const) {
    test(`leaves it waiting, unsent, when the answer is ${outcome}`, async () => {
      await fixture(async (context) => {
        const { service, storage, identity, key, queueKey, steers, interrupts, sent } = context;
        await steer(context, "Use bun instead");
        const [requestId] = await waitingIds(context);
        interrupts.mockImplementationOnce(async () => ({ outcome }));
        expect(await service.interruptWaitingSteer({ ...identity, requestId: requestId! })).toEqual(
          { outcome },
        );
        expect(await waitingIds(context)).toEqual([requestId!]);
        expect((await storage.getNativeAgentSession(key))?.pendingSteer).toBeUndefined();
        expect((await storage.getPromptQueue(queueKey))?.messages ?? []).toEqual([]);
        expect(steers).toHaveBeenCalledTimes(1);
        expect(sent()).toEqual([]);
      });
    });
  }

  test("does not interrupt for one already proven unread, which is on its way to the queue", async () => {
    await fixture(async (context) => {
      const { service, storage, identity, key, interrupts, answer } = context;
      await steer(context, "first", "second");
      const [first] = await waitingIds(context);
      answer("absent", "first");
      await until(async () =>
        Boolean((await storage.getNativeAgentSession(key))?.waitingSteers?.[0]?.unread),
      );
      // Its row says so, and offers no interrupt; the other still waits.
      await until(async () =>
        Boolean((await service.getProjection(identity))?.waitingSteers?.[0]?.unread),
      );
      expect((await service.getProjection(identity))?.waitingSteers?.[1]).not.toHaveProperty(
        "unread",
      );
      expect(await service.interruptWaitingSteer({ ...identity, requestId: first! })).toEqual({
        outcome: "idle",
        requestId: first,
      });
      expect(interrupts).not.toHaveBeenCalled();
    });
  });

  for (const [name, options] of [
    ["a bridge that predates it", { waitingInterruptSupported: false }],
    ["another agent", { agent: "cursor" }],
  ] as const) {
    test(`is neither offered nor tried on ${name}`, async () => {
      await fixture(async (context) => {
        const { service, identity, interrupts } = context;
        const actions = (await service.getProjection(identity))?.capabilities?.actions;
        expect(actions?.interruptWaitingSteer ?? false).toBe(false);
        await steer(context, "Use bun instead");
        const [requestId] = await waitingIds(context);
        await expect(
          service.interruptWaitingSteer({ ...identity, requestId: requestId! }),
        ).rejects.toThrow("cannot stop its current step for a waiting message");
        expect(interrupts).not.toHaveBeenCalled();
      }, options);
    });
  }
});

test("agent mail Claude never read is delivered by the queue, and counts as delivered", async () => {
  await fixture(async ({ service, storage, identity, queueKey, answer, turn, sent }) => {
    const requestId = "11111111-1111-4111-8111-111111111111";
    await service.steerMailInject({ ...identity, text: "<mail/>", requestId });
    expect(await service.reconcileMailSteer({ ...identity, requestId })).toBe("dispatched");
    answer("absent");
    await until(async () => Boolean((await storage.getPromptQueue(queueKey))?.messages.length));
    // Reporting it as not delivered would have mail send it a second time.
    expect(await service.reconcileMailSteer({ ...identity, requestId })).toBe("dispatched");
    turn("idle");
    await service.drainPromptQueueForSession(identity);
    expect(sent()).toEqual([{ text: "<mail/>", requestId }]);
  });
});

test("a steer withdrawn before its answer goes out as the next turn, once", async () => {
  await fixture(async ({ service, storage, identity, key, steers, turn, sent }) => {
    // What `http-bridge/steer-delivery.ts` makes of `applied` with `unread`.
    steers.mockImplementationOnce(async () => {
      turn("idle");
      return { outcome: "idle" };
    });
    expect(
      await service.performProjectionAction({
        ...identity,
        action: { kind: "steer", text: "Use bun instead" },
      }),
    ).toMatchObject({ outcome: "applied", deliveredAs: "new-turn" });
    expect(sent().map(({ text }) => text)).toEqual(["Use bun instead"]);
    expect((await storage.getNativeAgentSession(key))?.waitingSteers).toBeUndefined();
  });
});

test("a new backend process follows what the last one left waiting, and stops when told", async () => {
  await fixture(async ({ service, storage, provider, identity, key, queueKey, answer }) => {
    await service.performProjectionAction({
      ...identity,
      action: { kind: "steer", text: "Use bun instead" },
    });
    await service.shutdown();
    const next = new StorageService(storage.getDataDir());
    await next.init();
    const notified: string[] = [];
    const follower = () => {
      const passes: Promise<unknown>[] = [];
      const waiting = new NativeAgentWaitingSteers(
        {
          storage: next,
          isStopped: () => false,
          trackScan: (task) => {
            passes.push(task);
            return task;
          },
          environmentRunning: async () => true,
          provider: async () => provider,
          notifyQueue: (queue) => notified.push(queue),
          refreshProjection: async () => null,
        },
        { firstMs: 5, maxMs: 5, unavailableMs: 5 },
      );
      return { waiting, passes };
    };
    const { waiting, passes } = follower();
    // Polls at the same rate and is never stopped, so its passes measure how
    // long the stopped one has had to ask again.
    const control = follower();
    try {
      await waiting.start();
      await until(() => passes.length > 1);
      waiting.dispose();
      await Promise.all(passes);
      const stoppedAt = passes.length;
      await control.waiting.start();
      await until(() => control.passes.length > 4);
      control.waiting.dispose();
      await Promise.all(control.passes);
      expect(passes).toHaveLength(stoppedAt);

      answer("absent");
      await waiting.start();
      await until(() => notified.length > 0);
      expect(notified).toEqual([queueKey]);
      expect((await next.getPromptQueue(queueKey))?.messages).toMatchObject([
        { text: "Use bun instead" },
      ]);
      expect((await next.getNativeAgentSession(key))?.waitingSteers).toBeUndefined();
    } finally {
      waiting.dispose();
      control.waiting.dispose();
    }
  });
});
