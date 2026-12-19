/**
 * Edge cases of queue-on-busy: overlapping same-id retries, a Codex settings
 * update a running turn refuses, inherited models, recency, failed saves,
 * queue order, and a composer draft left behind by a renderer that stopped.
 */
import { describe, expect, test } from "bun:test";
import {
  AmbiguousPromptDispatchError,
  ProviderUnavailableError,
} from "../agent-provider-contract.js";
import { waitUntil } from "../agent-provider-test-support.js";
import type { CommandContext } from "../commands/context.js";
import { createCommandRegistry } from "../commands/registry.js";
import { assertPromptAccepted } from "../http-bridge/prompt-body.js";
import { nativeAgentSessionStorageKey } from "./service.js";
import { collaborators } from "./service-test-collaborators.js";
import { createProviderStub, withService } from "./service-projection-test-support.js";

const identity = {
  environmentId: "env-1",
  agent: "claude" as const,
  logicalSessionKey: "env-env-1:busy-races",
};
const queueKey = `claude\0${identity.logicalSessionKey}`;
const sessionKey = nativeAgentSessionStorageKey(
  identity.environmentId,
  identity.agent,
  identity.logicalSessionKey,
);
const draftKey = `claude:${identity.environmentId}:${encodeURIComponent(identity.logicalSessionKey)}`;
const input = {
  ...identity,
  userInteraction: true,
  origin: "interactive-native" as const,
  prompt: "Check the latest build",
  requestId: "from-composer",
};
const send = createCommandRegistry().get("dispatch_native_agent_intent")!;
const busy = () =>
  assertPromptAccepted(
    "claude",
    Response.json({ error: "Session is already processing a prompt" }, { status: 409 }),
  );

describe("overlapping retries of one request id", () => {
  test("a replay waiting behind a busy refusal joins the queued copy and sends nothing", async () => {
    let releaseFirst!: () => void;
    const firstHeld = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let attempts = 0;
    const stub = createProviderStub("claude", {
      send: async () => {
        if (++attempts === 1) {
          await firstHeld;
          await busy();
        }
        // Any overlapping second send loses its acknowledgement.
        throw new AmbiguousPromptDispatchError("lost");
      },
    });
    await withService(
      { prefix: "native-busy-overlap-", provider: async () => stub.provider },
      async ({ service, storage }) => {
        const context = { nativeAgents: service, storage } as CommandContext;
        const first = send(input, context);
        await waitUntil(() => stub.send.mock.calls.length === 1, 5_000);
        const replay = send(input, context);
        // Let the replay get as far as it can while the first call is held.
        await new Promise((resolve) => setTimeout(resolve, 50));
        releaseFirst();
        const queued = { outcome: "accepted", deliveredAs: "queued", requestId: input.requestId };
        expect(await first).toEqual(queued);
        expect(await replay).toEqual(queued);
        expect(stub.send).toHaveBeenCalledTimes(1);
        expect((await storage.getNativeAgentSession(sessionKey))?.pendingDispatch).toBeUndefined();
        expect((await storage.getPromptQueue(queueKey))?.messages).toMatchObject([
          { id: input.requestId, text: input.prompt },
        ]);
      },
    );
  });

  test("a replay of a queued copy the drain has reserved returns queued without sending", async () => {
    let running = true;
    const stub = createProviderStub("claude", {
      send: async () => {
        if (running) await busy();
      },
    });
    await withService(
      { prefix: "native-busy-inflight-", provider: async () => stub.provider },
      async ({ service, storage }) => {
        const context = { nativeAgents: service, storage } as CommandContext;
        expect(await send(input, context)).toMatchObject({ deliveredAs: "queued" });
        await Promise.all(collaborators(service).promptQueues.pendingDrains());
        // A draft being written keeps the background drain off the
        // reservation below, so only the replay could send it.
        storage.mailDraftFocus.report("editor", 1, draftKey);
        const queue = await storage.getPromptQueue(queueKey);
        await storage.reservePromptQueueHeadForDispatch(queueKey, queue!.revision);
        expect((await storage.getPromptQueue(queueKey))?.inFlight?.requestId).toBe(input.requestId);
        running = false;
        const before = stub.send.mock.calls.length;
        expect(await send(input, context)).toEqual({
          outcome: "accepted",
          deliveredAs: "queued",
          requestId: input.requestId,
        });
        expect(stub.send).toHaveBeenCalledTimes(before);
      },
    );
  });
});

describe("Codex settings a running turn refuses", () => {
  test("a send that needs a model update waits in the queue and applies it once idle", async () => {
    const codex = { ...identity, agent: "codex" as const };
    const codexQueueKey = `codex\0${codex.logicalSessionKey}`;
    let running = false;
    const stub = createProviderStub("codex", {
      status: async () => (running ? "running" : "idle"),
      updateInteractiveControls: async () => {
        if (running) {
          throw new ProviderUnavailableError(
            "Codex session config update is temporarily unavailable (HTTP 409)",
            { sessionBusy: true },
          );
        }
        return undefined;
      },
    });
    await withService(
      { prefix: "native-busy-codex-config-", provider: async () => stub.provider },
      async ({ service, storage }) => {
        await service.ensureSession({ ...codex, model: "gpt-5" });
        running = true;
        const context = { nativeAgents: service, storage } as CommandContext;
        expect(
          await send({ ...input, ...codex, model: "gpt-5-mini", mode: "plan" }, context),
        ).toEqual({ outcome: "accepted", deliveredAs: "queued", requestId: input.requestId });
        expect(stub.send).not.toHaveBeenCalled();
        expect((await storage.getPromptQueue(codexQueueKey))?.messages).toMatchObject([
          { id: input.requestId, model: "gpt-5-mini", mode: "plan" },
        ]);
        await Promise.all(collaborators(service).promptQueues.pendingDrains());
        running = false;
        await service.drainPromptQueueForSession(codex);
        expect(stub.send).toHaveBeenCalledTimes(1);
        expect(stub.send.mock.calls[0]![2]).toMatchObject({
          requestId: input.requestId,
          mode: "plan",
        });
        expect(stub.updateInteractiveControls!.mock.calls.at(-1)?.[1]).toMatchObject({
          modelId: "gpt-5-mini",
        });
        expect((await storage.getPromptQueue(codexQueueKey))?.messages).toEqual([]);
      },
    );
  });
});

describe("what the queued copy keeps", () => {
  test("an inherited model stays inherited: the drain runs the session's model, as the refused send did", async () => {
    let running = false;
    const stub = createProviderStub("claude", {
      status: async () => (running ? "running" : "idle"),
      send: async () => {
        // Only the first send loses the race; the drain's send is accepted.
        if (stub.send.mock.calls.length === 1) {
          running = true;
          await busy();
        }
      },
    });
    await withService(
      { prefix: "native-busy-inherited-", provider: async () => stub.provider },
      async ({ service, storage }) => {
        await service.ensureSession({ ...identity, model: "opus" });
        const sessionModel = (await storage.getNativeAgentSession(sessionKey))?.controls?.modelId;
        expect(sessionModel).toBeDefined();
        const context = { nativeAgents: service, storage } as CommandContext;
        expect(
          await send({ ...input, model: "stale-default", modelSource: "default" }, context),
        ).toMatchObject({ deliveredAs: "queued" });
        expect(stub.send.mock.calls[0]![2].model).toBe(sessionModel);
        const [queued] = (await storage.getPromptQueue(queueKey))!.messages as Array<
          Record<string, unknown>
        >;
        expect(queued!.model).toBeUndefined();
        await Promise.all(collaborators(service).promptQueues.pendingDrains());
        running = false;
        await service.drainPromptQueueForSession(identity);
        expect(stub.send).toHaveBeenCalledTimes(2);
        expect(stub.send.mock.calls[1]![2]).toMatchObject({
          requestId: input.requestId,
          model: sessionModel,
        });
      },
    );
  });

  test("the user's action is recorded once, at enqueue, not on replay or delivery", async () => {
    let clock = Date.parse("2026-12-18T10:00:00.000Z");
    let running = false;
    const stub = createProviderStub("claude", {
      status: async () => (running ? "running" : "idle"),
      send: async () => {
        // Only the first send loses the race; the drain's send is accepted.
        if (stub.send.mock.calls.length === 1) {
          running = true;
          await busy();
        }
      },
    });
    await withService(
      {
        prefix: "native-busy-recency-",
        provider: async () => stub.provider,
        now: () => clock,
      },
      async ({ service, storage }) => {
        const context = { nativeAgents: service, storage } as CommandContext;
        const enqueuedAt = new Date(clock).toISOString();
        expect(await send(input, context)).toMatchObject({ deliveredAs: "queued" });
        expect((await storage.getEnvironment(identity.environmentId))?.lastUserInteractionAt).toBe(
          enqueuedAt,
        );
        clock += 60_000;
        expect(await send(input, context)).toMatchObject({ deliveredAs: "queued" });
        await Promise.all(collaborators(service).promptQueues.pendingDrains());
        clock += 60_000;
        running = false;
        await service.drainPromptQueueForSession(identity);
        expect(stub.send).toHaveBeenCalledTimes(2);
        expect((await storage.getEnvironment(identity.environmentId))?.lastUserInteractionAt).toBe(
          enqueuedAt,
        );
      },
    );
  });

  test("a queued copy that cannot be saved is reported rejected with nothing left parked", async () => {
    const stub = createProviderStub("claude", { send: busy });
    await withService(
      { prefix: "native-busy-save-failed-", provider: async () => stub.provider },
      async ({ service, storage }) => {
        Object.assign(storage, {
          enqueuePromptQueueMessageIfAbsent: async () => {
            throw new Error("Prompt queue is unavailable while the environment is being removed");
          },
        });
        const outcome = await send(input, { nativeAgents: service, storage } as CommandContext);
        expect(outcome).toMatchObject({ outcome: "rejected" });
        expect((outcome as { deliveredAs?: string }).deliveredAs).toBeUndefined();
        expect((await storage.getNativeAgentSession(sessionKey))?.pendingDispatch).toBeUndefined();
        expect(await storage.getPromptQueue(queueKey)).toBeNull();
      },
    );
  });

  test("a refused send joins the end of the queue, behind waiting and parked items", async () => {
    const stub = createProviderStub("claude", { send: busy });
    await withService(
      { prefix: "native-busy-order-", provider: async () => stub.provider },
      async ({ service, storage }) => {
        const context = { nativeAgents: service, storage } as CommandContext;
        const ahead = [
          { id: "ahead-1", text: "First" },
          { id: "ahead-2", text: "Second" },
        ];
        await storage.savePromptQueue(queueKey, identity.environmentId, ahead);
        expect(await send(input, context)).toMatchObject({ deliveredAs: "queued" });
        expect(
          (await storage.getPromptQueue(queueKey))?.messages.map(
            (message) => (message as { id: string }).id,
          ),
        ).toEqual(["ahead-1", "ahead-2", input.requestId]);

        await Promise.all(collaborators(service).promptQueues.pendingDrains());
        const queue = await storage.getPromptQueue(queueKey);
        await storage.reservePromptQueueHeadForDispatch(queueKey, queue!.revision);
        await storage.failPromptQueueDispatch(queueKey, "ahead-1", "Model unavailable");
        expect(await send({ ...input, requestId: "later" }, context)).toMatchObject({
          deliveredAs: "queued",
        });
        const parked = await storage.getPromptQueue(queueKey);
        expect(parked?.dispatchError?.requestId).toBe("ahead-1");
        expect(parked?.messages.map((message) => (message as { id: string }).id)).toEqual([
          "ahead-1",
          "ahead-2",
          input.requestId,
          "later",
        ]);
      },
    );
  });
});

describe("a composer draft left behind after the busy fallback", () => {
  const draftValue = (text: string, requestId?: string) => ({
    text,
    mentions: [],
    attachments: [],
    annotations: [],
    metadata: requestId ? { requestId } : {},
  });

  test("a focused submitted copy does not hold its own queued copy; new focused text still holds", async () => {
    let running = false;
    const stub = createProviderStub("claude", {
      status: async () => (running ? "running" : "idle"),
      send: async () => {
        // Only the first send loses the race; the drain's send is accepted.
        if (stub.send.mock.calls.length === 1) {
          running = true;
          await busy();
        }
      },
    });
    await withService(
      { prefix: "native-busy-draft-", provider: async () => stub.provider },
      async ({ service, storage }) => {
        const context = { nativeAgents: service, storage } as CommandContext;
        // A stopped renderer can leave both its submitted draft and an
        // unexpired focus report naming the copy it showed.
        storage.mailDraftFocus.report("editor", 1, draftKey, input.requestId);
        await storage.saveComposeDraft(
          draftKey,
          "environment",
          identity.environmentId,
          draftValue(input.prompt, input.requestId),
        );
        expect(await send(input, context)).toMatchObject({ deliveredAs: "queued" });
        await Promise.all(collaborators(service).promptQueues.pendingDrains());
        running = false;
        await service.drainPromptQueueForSession(identity);
        expect(stub.send).toHaveBeenCalledTimes(2);
        expect(stub.send.mock.calls[1]![2].requestId).toBe(input.requestId);
        expect((await storage.getPromptQueue(queueKey))?.messages).toEqual([]);
        // The draft itself is left for the user; it is not deleted.
        expect((await storage.getComposeDraft(draftKey))?.value).toMatchObject({
          text: input.prompt,
        });

        // The same unchanged copy keeps not holding later items: its id was delivered.
        await storage.savePromptQueue(queueKey, identity.environmentId, [
          { id: "after", text: "After" },
        ]);
        await service.drainPromptQueueForSession(identity);
        expect(stub.send).toHaveBeenCalledTimes(3);

        const stillHeld = async () => {
          const before = stub.send.mock.calls.length;
          await storage.savePromptQueue(queueKey, identity.environmentId, [
            { id: `held-${before}`, text: "Held" },
          ]);
          await service.drainPromptQueueForSession(identity);
          expect(stub.send).toHaveBeenCalledTimes(before);
        };
        // A second editor typing new text holds, whatever the first one shows.
        storage.mailDraftFocus.report("other-editor", 1, draftKey);
        await stillHeld();
        storage.mailDraftFocus.report("other-editor", 2, null);
        // A copy the editor says it submitted but no queue or session knows of.
        storage.mailDraftFocus.report("editor", 2, draftKey, "never-submitted");
        await stillHeld();
        // A follow-up typed after the send: the saved draft still names the
        // delivered request (saves are debounced), but the editor's own report
        // carries no submitted id, so it holds.
        storage.mailDraftFocus.report("editor", 3, draftKey);
        await stillHeld();
        storage.mailDraftFocus.report("editor", 4, null);
        await service.drainPromptQueueForSession(identity);
        expect((await storage.getPromptQueue(queueKey))?.messages).toEqual([]);
      },
    );
  });
});

describe("which composer sends may wait in the queue", () => {
  async function dispatched(args: Record<string, unknown>) {
    let received: Record<string, unknown> | undefined;
    const context = {
      nativeAgents: {
        dispatchIntent: async (value: Record<string, unknown>) => {
          received = value;
          return { outcome: "accepted", requestId: input.requestId };
        },
      },
      storage: { resetAgentMailBudgetForSession: async () => undefined },
    } as unknown as CommandContext;
    await send({ ...input, ...args }, context);
    return received!;
  }

  test("plain interactive text and path attachments opt in", async () => {
    expect(
      (
        await dispatched({
          attachments: [{ type: "file", path: "/workspace/a.txt", filename: "a.txt" }],
        })
      ).queueOnBusy,
    ).toBe(true);
  });

  test.each([
    ["inline images", { images: [{ filename: "shot.png", data: "aGVsbG8=" }] }],
    ["a structured output schema", { schema: { type: "object" } }],
    ["a failed-turn retry", { failureSessionId: "failed-session" }],
    ["a non-interactive send", { userInteraction: false }],
  ])("%s keep the busy refusal", async (_name, args) => {
    expect((await dispatched(args)).queueOnBusy).toBeUndefined();
  });

  test("without the opt-in a busy refusal is rejected and nothing is queued", async () => {
    const stub = createProviderStub("claude", { send: busy });
    await withService(
      { prefix: "native-busy-no-opt-in-", provider: async () => stub.provider },
      async ({ service, storage }) => {
        expect(await service.dispatchIntent({ ...input, userInteraction: true })).toMatchObject({
          outcome: "rejected",
        });
        expect(await storage.getPromptQueue(queueKey)).toBeNull();
        expect((await storage.getNativeAgentSession(sessionKey))?.pendingDispatch).toBeUndefined();
      },
    );
  });
});
