import { afterEach, test, expect } from "bun:test";
import type { BackendId } from "@orkestrator/protocol/federation";
import { WindowScope } from "@/lib/node-scope/window-scope";
import { FakeNodeClient } from "@/test/render-in-node-scope";
import { claudeTmuxStore } from "@/stores/claudeTmuxStore";
import { interruptTmuxTurn, transferTmuxPrompt } from "./prompt-transfer";
import {
  createPromptQueueSources,
  moveAgentPrompt,
  removeAgentPrompt,
} from "./prompt-queue-sources";
import { applyPromptQueueSnapshot, getPromptQueueDispatchError } from "./prompt-queue-persistence";

const sessionKey = "env:env-1:tab:one";
const environmentId = "env-1";
const queueKey = "claude-tmux\0" + sessionKey;
const draftKey = "claude-tmux:env-1:" + encodeURIComponent(sessionKey);
const message = {
  id: "same",
  text: "recover",
  attachments: [
    { id: "a", type: "image" as const, name: "a.png", path: "/a.png", previewUrl: "test" },
  ],
};
const queue = {
  environmentId,
  queueKey,
  messages: [message],
  revision: 1,
  updatedAt: new Date().toISOString(),
};
const review = {
  installationId: "remote",
  namespace: "ns",
  queueRevision: 1,
  draftRevision: 0,
  operation: null,
};
const result = {
  ...review,
  operation: {
    operationId: "op",
    revision: 3,
    state: "succeeded",
    stage: "draft-ready",
    actions: ["resume"],
  },
};
const draft = {
  draftKey,
  ownerType: "environment",
  ownerId: environmentId,
  revision: 1,
  value: { ...message, operationId: "op", mentions: [] },
  updatedAt: queue.updatedAt,
};
let windowScope: WindowScope;
afterEach(() => windowScope.dispose());
function setup(version = 7) {
  windowScope = new WindowScope();
  const first = new FakeNodeClient({ nodeId: "bk_first" as BackendId });
  const second = new FakeNodeClient({
    nodeId: "bk_second" as BackendId,
    domains: { "native-sessions": { min: 1, max: version }, "claude-tmux": { min: 1, max: 1 } },
  });
  const other = windowScope.open({ role: "leaf", client: first });
  const scope = windowScope.open({ role: "leaf", client: second });
  applyPromptQueueSnapshot(createPromptQueueSources(other)[0]!, {
    ...queue,
    revision: 90,
    dispatchError: {
      message: "held",
      requestId: "r",
      messageId: "same",
      messageFingerprint: "f",
      failedAt: queue.updatedAt,
    },
  });
  applyPromptQueueSnapshot(createPromptQueueSources(scope)[0]!, queue);
  second.respond("get_prompt_queue", { ...queue, revision: 2, messages: [] });
  second.respond("get_compose_draft", draft);
  return { other, scope, first, second };
}
test.each([true, false])(
  "tmux transfer stays on its node after a lost reply, interrupt %s",
  async (interrupt) => {
    const { other, scope, first, second } = setup();
    const current = scope.store(claudeTmuxStore).getState();
    expect(current.getQueuedMessages(sessionKey)).toEqual([message]);
    expect(getPromptQueueDispatchError(queueKey, scope)).toBeUndefined();
    expect(getPromptQueueDispatchError(queueKey, other)?.message).toBe("held");
    let requestId: unknown;
    second.respond("get_prompt_transfer", (args: Readonly<Record<string, unknown>>) =>
      args.requestId && args.requestId === requestId ? result : review,
    );
    second.respond("start_prompt_transfer", (args: Readonly<Record<string, unknown>>) => {
      requestId = args.requestId;
      throw new Error("reply lost");
    });
    await transferTmuxPrompt(scope, environmentId, sessionKey, "same", interrupt);
    expect(
      second.invocations.filter((i) => i.command === "start_prompt_transfer").map((i) => i.args),
    ).toEqual([expect.objectContaining({ queueKey, environmentId, interrupt, messageId: "same" })]);
    expect(current.getDraftText(sessionKey)).toBe(message.text);
    expect(current.getAttachments(sessionKey)).toEqual(message.attachments);
    expect(current.getQueuedMessages(sessionKey)).toEqual([]);
    expect(other.store(claudeTmuxStore).getState().getQueuedMessages(sessionKey)).toEqual([
      message,
    ]);
    expect(other.store(claudeTmuxStore).getState().getDraftText(sessionKey)).toBe("");
    second.respond("move_prompt_queue_message", queue);
    second.respond("remove_prompt_queue_message", { removed: null, queue });
    await moveAgentPrompt("claude-tmux", sessionKey, "same", "up", scope);
    await removeAgentPrompt("claude-tmux", sessionKey, "same", scope);
    expect(first.invocations).toEqual([]);
    expect(current.getQueuedMessages(sessionKey)).toEqual([]);
  },
);
test("an older node refuses before a destructive removal", async () => {
  const { scope, second } = setup(6);
  await expect(transferTmuxPrompt(scope, environmentId, sessionKey, "same", false)).rejects.toThrow(
    "update the owning machine",
  );
  expect(
    second.invocations.some(
      (i) => i.command === "remove_prompt_queue_message" || i.command === "start_prompt_transfer",
    ),
  ).toBe(false);
});
test("input arriving during a transfer keeps its local value", async () => {
  const { scope, second } = setup();
  const store = scope.store(claudeTmuxStore).getState();
  second.respond("get_prompt_transfer", (args: Readonly<Record<string, unknown>>) =>
    args.requestId ? result : review,
  );
  second.respond("start_prompt_transfer", () => {
    store.setDraftText(sessionKey, "new input");
    return "op";
  });
  await expect(transferTmuxPrompt(scope, environmentId, sessionKey, "same", false)).rejects.toThrow(
    "draft changed",
  );
  expect(store.getDraftText(sessionKey)).toBe("new input");
});

test.each([
  ["an occupied queue", [message]],
  ["an empty queue", []],
])("an older node still interrupts the tmux turn with %s, leaving it queued", async (_, items) => {
  const { scope, second } = setup(6);
  applyPromptQueueSnapshot(createPromptQueueSources(scope)[0]!, { ...queue, messages: items });
  second.respond("claude_tmux_interrupt", undefined);
  await interruptTmuxTurn(scope, environmentId, sessionKey);
  expect(second.invocations.map((i) => i.command)).toEqual(["claude_tmux_interrupt"]);
  expect(second.invocations[0]!.args).toEqual({ environmentId, tabId: "one" });
  expect(scope.store(claudeTmuxStore).getState().getQueuedMessages(sessionKey)).toEqual(items);
});

test("a current node interrupts through the transfer, keeping typed input and the head", async () => {
  const { scope, second } = setup();
  const store = scope.store(claudeTmuxStore).getState();
  store.setDraftText(sessionKey, "typing");
  let requestId: unknown;
  second.respond("get_prompt_transfer", (args: Readonly<Record<string, unknown>>) =>
    args.requestId && args.requestId === requestId
      ? {
          ...review,
          operation: { ...result.operation, stage: "interrupted", actions: [] },
        }
      : review,
  );
  second.respond("start_prompt_transfer", (args: Readonly<Record<string, unknown>>) => {
    requestId = args.requestId;
    return "op";
  });
  second.respond("get_prompt_queue", queue);
  await interruptTmuxTurn(scope, environmentId, sessionKey);
  expect(
    second.invocations.filter((i) => i.command === "start_prompt_transfer").map((i) => i.args),
  ).toEqual([expect.objectContaining({ messageId: null, interrupt: true })]);
  expect(second.invocations.some((i) => i.command === "claude_tmux_interrupt")).toBe(false);
  expect(store.getDraftText(sessionKey)).toBe("typing");
  expect(store.getQueuedMessages(sessionKey)).toEqual([message]);
});

test("a stale interrupt review asks the user to interrupt again", async () => {
  const { scope, second } = setup();
  let requestId: unknown;
  second.respond("get_prompt_transfer", (args: Readonly<Record<string, unknown>>) =>
    args.requestId && args.requestId === requestId
      ? {
          ...review,
          operation: {
            ...result.operation,
            state: "failed",
            stage: "stale-review",
            actions: ["review"],
          },
        }
      : review,
  );
  second.respond("start_prompt_transfer", (args: Readonly<Record<string, unknown>>) => {
    requestId = args.requestId;
    return "op";
  });
  await expect(interruptTmuxTurn(scope, environmentId, sessionKey)).rejects.toThrow(
    "interrupt again",
  );
});
