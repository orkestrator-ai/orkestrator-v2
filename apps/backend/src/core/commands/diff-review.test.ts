import { expect, test } from "bun:test";
import { PANE_LAYOUT_VERSION } from "@orkestrator/protocol/pane-layout";
import type { ReviewMutation } from "@orkestrator/protocol/contract/domains/git";
import { createEnvironment, StorageService } from "../storage/service.js";
import { withTemporaryStorage } from "../storage/test-support.js";
import { nativeAgentSessionStorageKey } from "../native-agent/session-key.js";
import type { CommandContext } from "./context.js";
import { getReview, updateReview, sendReview } from "./diff-review.js";

const add: ReviewMutation = {
  kind: "add",
  id: "first",
  body: "keep the fallback",
  anchor: {
    source: "live",
    diffIdentityId: "diff",
    measurementId: "measurement",
    scope: "environment-net",
    pathId: "file",
    path: "file.ts",
    contentKey: "blob:a|blob:b",
    kind: "line",
    side: "old",
    line: 2,
    hunkHeader: "@@",
    excerpt: [{ type: "remove", text: "return 0;", oldLine: 2, newLine: null }],
    excerptTruncated: false,
  },
};
async function fixture(storage: StorageService) {
  const env = createEnvironment("project");
  await storage.addEnvironment(env);
  const id = env.id;
  const logicalSessionKey = `env-${id}:tab`;
  const key = nativeAgentSessionStorageKey(id, "claude", logicalSessionKey);
  await storage.getOrCreateNativeAgentSession(
    { environmentId: id, key, logicalSessionKey, agent: "claude" },
    async () => "provider",
  );
  await storage.savePaneLayout(
    id,
    {
      version: PANE_LAYOUT_VERSION,
      activePaneId: "pane",
      containerId: null,
      root: {
        kind: "leaf",
        id: "pane",
        tabs: [
          {
            type: "agent-native",
            id: "tab",
            nativeAgentData: { platform: "claude", environmentId: id, sessionId: "provider" },
          },
        ],
        activeTabId: "tab",
      },
    },
    0,
  );
  const ctx = { storage, runtime: {} } as CommandContext;
  const { installationId } = await getReview(ctx, id);
  const target = { environmentId: id, installationId };
  const first = await updateReview(ctx, { ...target, mutation: add, expectedRevision: 0 });
  const send = {
    ...target,
    requestId: "request",
    items: [{ id: add.id, revision: 1 }],
    expectedRevision: first.revision,
    platform: "claude" as const,
    tabId: "tab",
    sessionId: "provider",
  };
  return { id, ctx, target, first, send, queue: "claude\0" + logicalSessionKey };
}
test("concurrent review writers conflict and the original excerpt survives restart", () =>
  withTemporaryStorage(async (storage, dir) => {
    const { id, ctx, target, first } = await fixture(storage);
    const results = await Promise.allSettled(
      ["client A", "client B"].map((body) =>
        updateReview(ctx, {
          ...target,
          expectedRevision: first.revision,
          mutation: { kind: "edit", id: add.id, revision: 1, body },
        }),
      ),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    await expect(
      updateReview(ctx, { ...target, installationId: "wrong", expectedRevision: 2, mutation: add }),
    ).rejects.toThrow("another node");
    storage.close();
    const reopened = new StorageService(dir);
    await reopened.init();
    try {
      const current = await getReview({ ...ctx, storage: reopened }, id);
      expect(current.comments).toMatchObject([{ revision: 2, anchor: add.anchor }]);
    } finally {
      reopened.close();
    }
  }));
test("inactive delivery checks live content, settles only the sent revision and replays after a lost reply and queue drain", () =>
  withTemporaryStorage(async (storage, dir) => {
    const { id, ctx, target, send, queue } = await fixture(storage);
    const started = Promise.withResolvers<void>(),
      resume = Promise.withResolvers<void>();
    Object.assign(ctx.runtime, {
      changeTracking: {
        ensureResource: async () => {},
        diffBodies: {
          resolveLiveDetail: async () => {
            started.resolve();
            await resume.promise;
            return {
              kind: "identity",
              identity: {
                kind: "file",
                before: { state: "present", blobId: "a" },
                after: { state: "present", blobId: "c" },
              },
            };
          },
        },
      },
    });
    const sending = sendReview(ctx, send);
    await started.promise;
    const pending = await getReview(ctx, id);
    expect(pending.delivery?.action).toBe("refresh");
    expect((await sendReview(ctx, send)).delivery).toEqual(pending.delivery);
    await updateReview(ctx, {
      ...target,
      expectedRevision: pending.revision,
      mutation: { kind: "edit", id: add.id, revision: 1, body: "a newer correction" },
    });
    resume.resolve();
    await sending;
    const messages = (await storage.getPromptQueue(queue))!.messages;
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      preserveSessionMode: true,
      requireProviderSessionId: "provider",
    });
    const prompt = (messages[0] as { text: string }).text;
    expect(prompt).toContain("this file has changed");
    expect(prompt).toContain("-return 0;");
    expect(prompt).toContain("keep the fallback");
    expect(prompt).not.toContain("a newer correction");
    await storage.savePromptQueue(queue, id, []);
    storage.close();
    const reopened = new StorageService(dir);
    await reopened.init();
    try {
      const replay = await sendReview({ ...ctx, storage: reopened }, send);
      expect(replay.delivery?.state).toBe("succeeded");
      expect(replay.comments).toMatchObject([{ revision: 2, body: "a newer correction" }]);
      expect((await reopened.getPromptQueue(queue))?.messages ?? []).toHaveLength(0);
    } finally {
      reopened.close();
    }
  }));
test("a stale session leaves a retriable receipt and the original review", () =>
  withTemporaryStorage(async (storage) => {
    const { ctx, send, id, queue } = await fixture(storage);
    await sendReview(ctx, { ...send, sessionId: "old" });
    const failed = await getReview(ctx, id);
    expect(failed.delivery?.state).toBe("failed");
    expect(failed.comments).toHaveLength(1);
    expect(await storage.getPromptQueue(queue)).toBeNull();
    const retry = await sendReview(ctx, {
      ...send,
      requestId: "different-destination",
      expectedRevision: failed.revision,
    });
    expect(retry.comments).toHaveLength(0);
    expect((await storage.getPromptQueue(queue))?.messages).toMatchObject([
      { text: expect.stringContaining("could not be verified") },
    ]);
    storage.close();
  }));

test("a rejected receipt rolls back the queue append and an interrupted admission can be retried", () =>
  withTemporaryStorage(async (storage) => {
    const { ctx, id, send, queue } = await fixture(storage);
    await expect(
      storage.diffReviews.publish(id, queue, { id: "rollback", text: "held" }, () => {
        throw new Error("receipt failure");
      }),
    ).rejects.toThrow("receipt failure");
    expect(await storage.getPromptQueue(queue)).toBeNull();
    await storage.diffReviews.update(id, (row) => ({
      ...row!,
      generation: "prior",
      revision: 2,
      delivery: {
        operationId: "prior-operation",
        requestId: "prior-request",
        tabId: send.tabId,
        items: send.items,
        state: "running",
        stage: "checking",
        action: "refresh",
        error: null,
        revision: 1,
      },
    }));
    const interrupted = await getReview(ctx, id);
    expect(interrupted.delivery).toMatchObject({ state: "interrupted", action: "retry" });
    expect(interrupted.comments).toHaveLength(1);
    const sent = await sendReview(ctx, { ...send, expectedRevision: interrupted.revision });
    expect(sent.delivery?.state).toBe("succeeded");
    expect((await storage.getPromptQueue(queue))!.messages).toHaveLength(1);
    const edited = await updateReview(ctx, {
      environmentId: id,
      installationId: sent.installationId,
      expectedRevision: sent.revision,
      mutation: { ...add, body: "new text" },
    });
    expect(edited.comments[0]?.revision).toBe(2);
    await storage.deletePromptQueuesByEnvironment(id);
    expect((await getReview(ctx, id)).comments).toHaveLength(0);
    storage.close();
  }));
