import { describe, expect, test } from "bun:test";
import {
  AmbiguousPromptDispatchError,
  ProviderUnavailableError,
} from "../agent-provider-contract.js";
import type { CommandContext } from "../commands/context.js";
import { createCommandRegistry } from "../commands/registry.js";
import { assertPromptAccepted } from "../http-bridge/prompt-body.js";
import { nativeAgentSessionStorageKey } from "./service.js";
import { collaborators } from "./service-test-collaborators.js";
import { createProviderStub, withService } from "./service-projection-test-support.js";

const identity = {
  environmentId: "env-1",
  agent: "claude" as const,
  logicalSessionKey: "env-env-1:busy",
};
const queueKey = `claude\0${identity.logicalSessionKey}`;
const sessionKey = nativeAgentSessionStorageKey(
  identity.environmentId,
  identity.agent,
  identity.logicalSessionKey,
);
const input = {
  ...identity,
  userInteraction: true,
  origin: "interactive-native",
  prompt: "Check the latest build",
  requestId: "from-composer",
  mode: "plan",
  model: "sonnet",
  reasoningEffort: "high",
  fastMode: false,
  includeLocalSettings: false,
  promptSuggestions: true,
  clientTimeZone: "Europe/London",
  attachments: [{ type: "file", path: "/workspace/build.txt", filename: "build.txt" }],
};
const send = createCommandRegistry().get("dispatch_native_agent_intent")!;
const busy = () =>
  assertPromptAccepted(
    "claude",
    Response.json({ error: "Session is already processing a prompt" }, { status: 409 }),
  );

describe("a turn starts between the composer snapshot and dispatch", () => {
  test("a replay finds the same visible queued item, then the backend alone delivers it once", async () => {
    let running = false;
    let attempts = 0;
    const stub = createProviderStub("claude", {
      status: async () => (running ? "running" : "idle"),
      send: async () => {
        if (++attempts === 1) {
          running = true;
          await busy();
        }
      },
    });
    await withService(
      { prefix: "native-busy-", provider: async () => stub.provider },
      async ({ service, storage }) => {
        const context = { nativeAgents: service, storage } as CommandContext;
        for (let i = 0; i < 2; i++) {
          expect(await send(input, context)).toEqual({
            outcome: "accepted",
            deliveredAs: "queued",
            requestId: input.requestId,
          });
        }
        expect(stub.send).toHaveBeenCalledTimes(1);
        expect((await storage.getNativeAgentSession(sessionKey))?.pendingDispatch).toBeUndefined();
        expect((await storage.getPromptQueue(queueKey))?.messages).toMatchObject([
          {
            id: input.requestId,
            text: input.prompt,
            attachments: input.attachments,
            clientTimeZone: input.clientTimeZone,
            mode: "plan",
            fromPerson: true,
          },
        ]);
        await Promise.all(collaborators(service).promptQueues.pendingDrains());
        running = false;
        await service.drainPromptQueueForSession(identity);
        const delivered = await storage.getNativeAgentSession(sessionKey);
        expect(delivered?.dispatchedRequestIds).toContain(input.requestId);
        // Queued by a person, so its plan is theirs to answer, not a coordinator's.
        expect(delivered?.lastDispatchedTurn).toMatchObject({ userInteraction: true });
        expect(stub.send).toHaveBeenLastCalledWith(
          "provider-session",
          input.prompt,
          expect.objectContaining({
            requestId: input.requestId,
            mode: "plan",
            model: "sonnet",
            effort: "high",
            fastMode: false,
            includeLocalSettings: false,
            promptSuggestions: true,
            attachments: input.attachments,
          }),
        );
        await send(input, context);
        expect(stub.send).toHaveBeenCalledTimes(2);
        expect(await storage.getPromptQueue(queueKey)).toMatchObject({ messages: [] });
      },
    );
  });

  test("repeated busy refusals while draining restore the head without exhausting retries", async () => {
    let accepting = false;
    const stub = createProviderStub("claude", {
      send: async () => {
        if (!accepting) await busy();
      },
    });
    await withService(
      { prefix: "native-queue-race-", provider: async () => stub.provider },
      async ({ service, storage }) => {
        const items = [
          { id: "first", text: "First" },
          { id: "second", text: "Second" },
        ];
        await storage.savePromptQueue(queueKey, identity.environmentId, items);
        for (let i = 0; i < 6; i++) {
          await service.drainPromptQueueForSession(identity);
          const queue = await storage.getPromptQueue(queueKey);
          expect(queue?.messages).toEqual(items);
          expect(queue?.dispatchError).toBeUndefined();
          expect(queue?.inFlight).toBeUndefined();
        }
        accepting = true;
        await service.drainPromptQueueForSession(identity);
        expect(stub.send.mock.calls.map((call) => call[2].requestId)).toEqual(
          Array(7).fill("first"),
        );
        expect((await storage.getPromptQueue(queueKey))?.messages).toEqual([items[1]]);
      },
    );
  });

  test("a missed steer that loses the idle race stays literal and queued", async () => {
    let running = false;
    const stub = createProviderStub("cursor", {
      status: async () => (running ? "running" : "idle"),
      send: async () => {
        running = true;
        await assertPromptAccepted(
          "cursor",
          Response.json({ error: "Session is already running" }, { status: 409 }),
        );
      },
    });
    Object.assign(stub.provider, {
      activeSteerRun: async () => ({ state: "idle" }),
      steerStatus: async () => "unknown",
      performSessionAction: async () => {
        throw new Error("unexpected steer");
      },
    });
    await withService(
      { prefix: "native-steer-race-", provider: async () => stub.provider },
      async ({ service, storage }) => {
        const session = { ...identity, agent: "cursor" as const };
        await service.ensureSession(session);
        const result = await service.performProjectionAction({
          ...session,
          action: { kind: "steer", text: "Keep this narrow", turnRequestId: "next-turn" },
        });
        expect(result).toEqual({
          outcome: "applied",
          deliveredAs: "queued",
          requestId: "next-turn",
        });
        expect(
          (await storage.getPromptQueue(`cursor\0${session.logicalSessionKey}`))?.messages,
        ).toMatchObject([
          {
            id: "next-turn",
            text: "Keep this narrow",
            command: { kind: "literal" },
            preserveSessionMode: true,
          },
        ]);
      },
    );
  });

  test.each([
    [
      "a closing session",
      async () =>
        assertPromptAccepted(
          "claude",
          Response.json({ error: "Session is closing" }, { status: 409 }),
        ),
      "rejected",
    ],
    [
      "a different transient refusal",
      async () => {
        throw new ProviderUnavailableError("unavailable");
      },
      "rejected",
    ],
    [
      "a lost response",
      async () => {
        throw new AmbiguousPromptDispatchError("lost");
      },
      "unknown",
    ],
  ] as const)("does not queue %s", async (_, failure, outcome) => {
    const stub = createProviderStub("claude", { send: failure });
    await withService(
      { prefix: "native-other-refusal-", provider: async () => stub.provider },
      async ({ service, storage }) => {
        expect(
          await send(input, { nativeAgents: service, storage } as CommandContext),
        ).toMatchObject({ outcome });
        expect(await storage.getPromptQueue(queueKey)).toBeNull();
        if (outcome === "unknown")
          expect(
            (await storage.getNativeAgentSession(sessionKey))?.pendingDispatch?.requestId,
          ).toBe(input.requestId);
      },
    );
  });
});
