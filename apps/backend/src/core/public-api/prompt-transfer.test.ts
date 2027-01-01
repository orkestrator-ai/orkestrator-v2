import { operator, checkColdReaders, type Operator } from "./ownership-test-support.js";
import { buildPromptWithTranscriptAnnotations } from "@orkestrator/protocol/transcript-annotations";
import { fakePid } from "@orkestrator/protocol/testing/fake-pids";
import { afterEach, beforeEach, test, expect } from "bun:test";
import { createPublicApiHarness, type PublicApiHarness } from "./test-support.js";

let h: PublicApiHarness;
const environmentId = "env-1";
const key = "env:env-1:tab:one";
const queueKey = "claude-tmux\0" + key;
const draftKey = "claude-tmux:env-1:" + encodeURIComponent(key);
const message = {
  id: "m",
  text: "private text",
  attachments: [{ id: "a", type: "image", path: "/workspace/test.png", name: "test.png" }],
};
const target = { queueKey, environmentId };
beforeEach(async () => {
  h = await createPublicApiHarness();
  await h.storage.addEnvironment({
    id: environmentId,
    projectId: "project-1",
    name: "Environment",
    branch: "main",
    containerId: null,
    status: "running",
    prUrl: null,
    prState: null,
    hasMergeConflicts: null,
    createdAt: new Date(0).toISOString(),
    networkAccessMode: "restricted",
    order: 0,
    environmentType: "local",
  });
  await h.storage.savePromptQueue(queueKey, environmentId, [message]);
});
afterEach(async () => {
  await h.cleanup();
});
async function read(requestId?: string) {
  return (await h.commands.get("get_prompt_transfer")!(
    { ...target, ...(requestId ? { requestId } : {}) },
    h.context,
  )) as {
    operation?: { operationId: string; state: string; stage: string; actions: string[] };
    queueRevision: number;
    draftRevision: number;
    namespace: string;
    installationId: string;
  };
}
async function intent(interrupt = false) {
  const { operation: _operation, ...review } = await read();
  return { ...target, ...review, requestId: "transfer-one", messageId: "m", interrupt };
}
async function start(input: Record<string, unknown>) {
  return h.commands.get("start_prompt_transfer")!(input, h.context);
}
test("lost interrupt acknowledgement, concurrent client and restart retain one copy", async () => {
  const args = await intent(true);
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  let interrupts = 0;
  h.commands.set("claude_tmux_interrupt", async (input) => {
    interrupts++;
    started.resolve();
    expect(input).toEqual({ environmentId, tabId: "one" });
    await gate.promise;
  });
  const running = start(args);
  try {
    await started.promise;
    const snapshot = await read();
    expect(snapshot.operation).toMatchObject({ stage: "interrupting", actions: ["refresh"] });
    expect(JSON.stringify(snapshot)).not.toContain(message.text);
    expect(await start(args)).toEqual(snapshot.operation!.operationId);
    await expect(start({ ...args, requestId: "other" })).rejects.toThrow();
    expect(await h.storage.getComposeDraft(draftKey)).toMatchObject({
      value: messageValue(),
      sourcePromptQueue: { queueKey, messageId: "m" },
    });
    expect((await h.storage.getPromptQueue(queueKey))?.messages).toEqual([]);
  } finally {
    gate.resolve();
    await running;
  }
  expect(interrupts).toBe(1);
  h = await h.restart();
  const recovered = await read(args.requestId);
  expect(recovered.operation).toMatchObject({
    state: "succeeded",
    stage: "draft-ready",
    actions: ["resume"],
  });
  expect(await start(args)).toBe(recovered.operation!.operationId);
  expect(await h.storage.getComposeDraft(draftKey)).toMatchObject({ value: messageValue() });
  await expect(start({ ...args, interrupt: false })).rejects.toThrow();
});
function messageValue() {
  return { text: message.text, attachments: message.attachments };
}
test("a newer draft wins and no dequeue occurs", async () => {
  const args = await intent();
  await h.storage.saveComposeDraft(draftKey, "environment", environmentId, {
    text: "later",
    attachments: [],
    mentions: [],
  });
  await start(args);
  expect((await read()).operation?.state).toBe("failed");
  expect(await h.storage.getComposeDraft(draftKey)).toMatchObject({ value: { text: "later" } });
  expect((await h.storage.getPromptQueue(queueKey))?.messages).toEqual([message]);
});
test("a dispatched head cannot return through an older edit", async () => {
  const args = await intent();
  const reservation = await h.storage.reservePromptQueueHeadForDispatch(queueKey);
  expect(reservation?.message).toEqual(message);
  await start(args);
  expect(await h.storage.getComposeDraft(draftKey)).toBeNull();
  expect((await read()).operation?.state).toBe("failed");
});
test("another editor holds the item even after expiry and takeover", async () => {
  const edit = { ...target, messageId: "m" };
  await h.storage.promptQueueEdits.beginPromptQueueMessageEdit(edit, { now: 0 });
  await start(await intent());
  expect(await h.storage.getComposeDraft(draftKey)).toBeNull();
  expect((await h.storage.promptQueueEdits.beginPromptQueueMessageEdit(edit)).status).toBe(
    "editing",
  );
  await start({ ...(await intent()), requestId: "second" });
  expect(await h.storage.getComposeDraft(draftKey)).toBeNull();
});
test("native command keeps the selected binding and settings on reload", async () => {
  const native = "codex\0env-env-1:one";
  await h.storage.savePromptQueue(native, environmentId, [
    {
      ...message,
      text: "/skill edit",
      model: "model",
      promptSuggestions: false,
      includeLocalSettings: true,
      reasoningEffort: "high",
      command: { kind: "selected", commandId: "skill", bindingRevision: "rev" },
    },
  ]);
  const queue = await h.storage.getPromptQueue(native);
  await start({ ...(await intent()), queueKey: native, queueRevision: queue!.revision });
  h = await h.restart();
  expect(await h.storage.getComposeDraft("codex:env-1:env-env-1%3Aone")).toMatchObject({
    value: {
      text: "/skill edit",
      metadata: {
        modelId: "model",
        promptSuggestions: false,
        includeLocalSettings: true,
        reasoningId: "high",
        commandSelection: { commandId: "skill", token: "/skill", bindingRevision: "rev" },
      },
    },
  });
  expect((await h.storage.getPromptQueue(queueKey))?.messages).toEqual([message]);
});

// Clients released before drafts were taken apart read only `text` and send it
// as it stands, so the quotes must be in it.
test("a prompt with quotes keeps them in the draft text for every client", async () => {
  const native = "codex\0env-env-1:one";
  const quoted = buildPromptWithTranscriptAnnotations("Fix this", [
    { id: "a", text: "First", comment: "Too slow" },
  ]);
  await h.storage.savePromptQueue(native, environmentId, [
    {
      id: message.id,
      text: quoted,
      command: { kind: "literal" },
    },
  ]);
  const queue = await h.storage.getPromptQueue(native);
  await start({ ...(await intent()), queueKey: native, queueRevision: queue!.revision });
  expect(await h.storage.getComposeDraft("codex:env-1:env-env-1%3Aone")).toMatchObject({
    value: { text: quoted, annotations: [] },
  });
});

test("a stale drain cannot claim the next item after an edit installs a draft", async () => {
  await h.storage.savePromptQueue(queueKey, environmentId, [message, { ...message, id: "next" }]);
  const args = await intent();
  await start(args);
  expect(
    await h.storage.reservePromptQueueHeadForDispatch(queueKey, args.queueRevision),
  ).toBeNull();
  expect((await h.storage.getPromptQueue(queueKey))?.messages).toEqual([
    { ...message, id: "next" },
  ]);
});
test("an uncertain interrupt is never repeated and the moved prompt survives", async () => {
  let calls = 0;
  h.commands.set("claude_tmux_interrupt", () => {
    calls++;
    throw new Error("lost");
  });
  const args = await intent(true);
  await start(args);
  await start(args);
  expect(calls).toBe(1);
  expect((await read()).operation).toMatchObject({
    stage: "interrupt-unconfirmed",
    actions: ["review"],
  });
  expect(await h.storage.getComposeDraft(draftKey)).toMatchObject({ value: messageValue() });
});
test("an occupied draft retains the head on interrupt", async () => {
  const occupied = { text: "", mentions: [], attachments: [], annotations: [{ id: "note" }] };
  await h.storage.saveComposeDraft(draftKey, "environment", environmentId, occupied);
  let calls = 0;
  h.commands.set("claude_tmux_interrupt", () => {
    calls++;
  });
  await start(await intent(true));
  expect(calls).toBe(1);
  expect((await h.storage.getComposeDraft(draftKey))?.value).toEqual(occupied);
  expect((await h.storage.getPromptQueue(queueKey))?.messages).toEqual([message]);
});
test("cancellation or a frozen origin cannot be undone by a transfer", async () => {
  const args = await intent();
  await h.storage.removePromptQueueMessage(queueKey, environmentId, message.id);
  await start(args);
  expect(await h.storage.getComposeDraft(draftKey)).toBeNull();
  const frozen = { ...message, origin: { kind: "web-annotation", requestId: "annotation" } };
  await h.storage.savePromptQueue(queueKey, environmentId, [frozen]);
  await start({ ...(await intent()), requestId: "frozen" });
  expect(await h.storage.getComposeDraft(draftKey)).toBeNull();
  expect((await h.storage.getPromptQueue(queueKey))?.messages).toEqual([frozen]);
});

test("an inactive tab and disconnected callers recover the completed owner operation", async () => {
  const first = operator(h);
  const status = (client: Operator) => client.command("get_prompt_transfer", target);
  await first.render(status);
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  h.commands.set("claude_tmux_interrupt", async () => {
    started.resolve();
    await gate.promise;
  });
  const pending = first.command("start_prompt_transfer", await intent(true));
  try {
    await started.promise;
    const other = { queueKey: "claude-tmux\0env:env-2:tab:one", environmentId: "env-2" };
    expect(await first.command("get_prompt_transfer", other)).toMatchObject({ operation: null });
    first.disconnect();
  } finally {
    gate.resolve();
  }
  const id = await pending;
  await checkColdReaders(
    () => operator(h),
    status,
    { operation: { operationId: id, state: "succeeded", actions: ["resume"] } },
    first,
  );
  const unauthorized = operator(h, { authority: "control-mcp:other" });
  const reply = await unauthorized.call("run.get", { operationId: id });
  expect(reply.ok).toBe(false);
  unauthorized.disconnect();
});
test("a restart at the interrupt boundary retains the draft and requires review", async () => {
  const args = await intent(true);
  const ledger = h.storage.publicOperations;
  const update = ledger.updatePublicOperation.bind(ledger);
  h.commands.set("claude_tmux_interrupt", async () => {
    // Lose the final write after the external effect. The ledger must still
    // show the last durable stage when a new process opens the database.
    ledger.updatePublicOperation = async () => {
      throw new Error("simulated crash");
    };
  });
  await expect(start(args)).rejects.toThrow("simulated crash");
  ledger.updatePublicOperation = update;
  const id = (await read()).operation!.operationId;
  await update(id, (row) => ({
    ...row,
    generation: "previous",
    resolved: { ownerPid: fakePid(3) },
  }));
  h = await h.restart();
  let calls = 0;
  h.commands.set("claude_tmux_interrupt", () => {
    calls++;
  });
  expect((await read()).operation).toMatchObject({
    state: "interrupted",
    stage: "interrupt-unconfirmed",
    actions: ["review"],
  });
  expect(await start(args)).toBe(id);
  expect(calls).toBe(0);
  expect(await h.storage.getComposeDraft(draftKey)).toMatchObject({ value: messageValue() });
});

test("a stale client cannot overwrite or delete a transfer into a deleted draft's slot", async () => {
  const native = "codex\0env-env-1:one";
  const nativeDraft = "codex:env-1:env-env-1%3Aone";
  // Draft A, read by a client that keeps revision 1, then deleted elsewhere.
  const a = await h.storage.saveComposeDraft(nativeDraft, "environment", environmentId, {
    text: "A",
    mentions: [],
    attachments: [],
  });
  expect(a.revision).toBe(1);
  await h.storage.deleteComposeDraft(nativeDraft, a.revision);
  await h.storage.savePromptQueue(native, environmentId, [{ ...message, text: "B" }]);
  const review = await h.commands.get("get_prompt_transfer")!(
    { queueKey: native, environmentId },
    h.context,
  );
  const { operation: _operation, ...fresh } = review as Record<string, unknown>;
  expect(fresh.draftRevision).toBe(0);
  await start({
    ...fresh,
    queueKey: native,
    environmentId,
    requestId: "into-slot",
    messageId: "m",
    interrupt: false,
  });
  const b = await h.storage.getComposeDraft(nativeDraft);
  expect(b).toMatchObject({ value: { text: "B" } });
  expect(b!.revision).toBeGreaterThan(a.revision);
  expect((await h.storage.getPromptQueue(native))?.messages).toEqual([]);
  await expect(
    h.storage.saveComposeDraft(nativeDraft, "environment", environmentId, { text: "A2" }, 1),
  ).rejects.toThrow("revision conflict");
  await expect(h.storage.deleteComposeDraft(nativeDraft, 1)).rejects.toThrow("revision conflict");
  expect(await h.storage.getComposeDraft(nativeDraft)).toMatchObject({ value: { text: "B" } });
});

test("an interrupt-only request whose queue advanced after review sends nothing", async () => {
  let calls = 0;
  h.commands.set("claude_tmux_interrupt", () => {
    calls++;
  });
  await h.storage.savePromptQueue(queueKey, environmentId, []);
  const args = { ...(await intent(true)), messageId: null };
  // A new prompt is queued and the drainer starts it as a new turn.
  await h.storage.savePromptQueue(queueKey, environmentId, [message]);
  expect((await h.storage.reservePromptQueueHeadForDispatch(queueKey))?.message).toEqual(message);
  await start(args);
  expect(calls).toBe(0);
  expect((await read()).operation).toMatchObject({
    state: "failed",
    stage: "stale-review",
    actions: ["review"],
  });
  // Reviewed afresh, the same stop goes through once.
  await start({ ...(await intent(true)), messageId: null, requestId: "fresh" });
  expect(calls).toBe(1);
  expect((await read("fresh")).operation).toMatchObject({
    state: "succeeded",
    stage: "interrupted",
  });
});

test("a refused head move still interrupts while the reviewed head is still queued", async () => {
  let calls = 0;
  h.commands.set("claude_tmux_interrupt", () => {
    calls++;
  });
  const args = await intent(true);
  // Another client queues behind the head: the revision is stale, the head is not.
  const behind = { ...message, id: "behind", text: "later" };
  await h.storage.savePromptQueue(queueKey, environmentId, [message, behind]);
  await start(args);
  expect(calls).toBe(1);
  expect((await read()).operation).toMatchObject({ state: "succeeded", stage: "interrupted" });
  expect((await h.storage.getPromptQueue(queueKey))?.messages).toEqual([message, behind]);
  expect(await h.storage.getComposeDraft(draftKey)).toBeNull();
});

test("a refused head move sends no interrupt once the reviewed head was dispatched", async () => {
  let calls = 0;
  h.commands.set("claude_tmux_interrupt", () => {
    calls++;
  });
  await h.storage.savePromptQueue(queueKey, environmentId, [message, { ...message, id: "next" }]);
  const args = await intent(true);
  await h.storage.reservePromptQueueHeadForDispatch(queueKey);
  await start(args);
  await start({ ...args, requestId: "unknown", messageId: "missing" });
  expect(calls).toBe(0);
  expect((await read()).operation).toMatchObject({ state: "failed", stage: "transfer-refused" });
  expect((await h.storage.getPromptQueue(queueKey))?.messages).toEqual([
    { ...message, id: "next" },
  ]);
});

test("a stage write that fails once does not hold the queue busy in a live process", async () => {
  let calls = 0;
  h.commands.set("claude_tmux_interrupt", () => {
    calls++;
  });
  const ledger = h.storage.publicOperations;
  const update = ledger.updatePublicOperation.bind(ledger);
  // The final write is lost, and storage stays down for the review write
  // the executor attempts after it.
  let down = false;
  ledger.updatePublicOperation = async (id, mutate) => {
    if (down) throw new Error("storage unavailable");
    let finalWrite = false;
    const result = await update(id, (row) => {
      const next = mutate(row);
      if (next?.state !== "succeeded") return next;
      finalWrite = true;
      return null;
    });
    if (finalWrite) {
      down = true;
      throw new Error("storage unavailable");
    }
    return result;
  };
  const args = await intent(true);
  await expect(start(args)).rejects.toThrow("storage unavailable");
  expect(calls).toBe(1);
  // Storage recovers; the same process keeps running.
  ledger.updatePublicOperation = update;
  expect((await read()).operation).toMatchObject({
    state: "interrupted",
    stage: "interrupt-unconfirmed",
    actions: ["review"],
  });
  expect(await start(args)).toBe((await read()).operation!.operationId);
  expect(calls).toBe(1);
  // The scope is free for a new request.
  await start({ ...(await intent(true)), requestId: "next", messageId: null });
  expect((await read("next")).operation).toMatchObject({
    state: "succeeded",
    stage: "interrupted",
  });
  expect(calls).toBe(2);
});
