import { afterEach, expect, test } from "bun:test";
import { nativeTabLogicalSessionKey } from "@orkestrator/protocol/public-api-resources";
import { deferred } from "../recurring/test-support.js";
import { cleanupSessionHarnesses, setup, setActivity } from "./test-provider.js";
import {
  reconcileOffline,
  checkColdReaders,
  checkLostAcknowledgement,
  operator,
  type Operator,
} from "./ownership-test-support.js";

afterEach(cleanupSessionHarnesses);

const input = { environmentId: "env-1", agent: "claude", prompt: "fixture" };
async function start() {
  const fixture = await setup();
  const first = operator(fixture.harness);
  const result = await first.call<{ tabId: string; sessionId: string; runId: string }>(
    "session.start",
    input,
    { requestId: "start" },
  );
  if (!result.ok) throw new Error(result.error.code);
  return { ...fixture, ...result.result, first, providerId: fixture.stub.sends[0]!.sessionId };
}

type Started = Awaited<ReturnType<typeof start>>;
// A question the provider asks mid-turn, at a revision no client has seen.
function askQuestion({ stub, service, providerId, tabId }: Started) {
  stub.pending.push({
    version: 1,
    id: "choice",
    provider: "claude",
    kind: "question",
    origin: "interactive-native",
    sessionId: providerId,
    state: "pending",
    revision: 3,
    presentation: {
      title: "Pick",
      questions: [
        {
          id: "q",
          prompt: "Pick",
          required: true,
          multiple: false,
          secret: false,
          allowFreeText: false,
          options: [{ id: "a", label: "A", providerValue: "a" }],
        },
      ],
    },
    createdAt: 1,
    updatedAt: 1,
  });
  setActivity(service, "claude", tabId, providerId, "waiting");
}

async function readControls(client: Operator, runId: string, sessionId: string) {
  const receipt = await client.snapshot(runId);
  const listed = await client.call("session.interactions", { sessionId });
  return { execution: receipt.execution, controls: listed.ok && listed.result };
}

const rendererInput = (started: Started) => ({
  environmentId: "env-1",
  agent: "claude",
  logicalSessionKey: nativeTabLogicalSessionKey("env-1", started.tabId),
});

test("lost acknowledgement replays one dispatch and competing intent conflicts", async () => {
  const { harness, stub } = await setup();
  const replay = await checkLostAcknowledgement(
    harness,
    "session.start",
    input,
    "lost",
    () => stub.sends.length,
  );
  expect(replay.state).toBe("running");
  const conflict = await operator(harness).call(
    "session.start",
    { ...input, prompt: "different" },
    { requestId: "lost" },
  );
  expect(!conflict.ok && conflict.error.code).toBe("request-conflict");
  expect(stub.sends).toHaveLength(1);
});

test("inactive view misses a prompt, late operator and reloaded view recover controls", async () => {
  const started = await start();
  const { first, harness, stub, sessionId, runId } = started;
  expect((await first.snapshot(runId)).state).toBe("running");
  const environment = await harness.storage.getEnvironment("env-1");
  if (!environment) throw new Error("Missing fixture environment");
  await harness.storage.addEnvironment({
    ...environment,
    id: "env-2",
    name: "other",
    branch: "other",
  });
  expect(await first.command("get_environment", { environmentId: "env-2" })).toMatchObject({
    id: "env-2",
  });
  // The view rendered before the provider asked; it holds no prompt.
  await first.render((client) => readControls(client, runId, sessionId));
  askQuestion(started);
  expect((await first.snapshot(runId)).execution?.state).toBe("waiting-for-input");
  first.disconnect();
  await checkColdReaders(
    () => operator(harness),
    (client) => readControls(client, runId, sessionId),
    {
      execution: { state: "waiting-for-input", interactions: [{ id: "choice", revision: 3 }] },
      controls: {
        items: [{ id: "choice", revision: 3, actions: expect.arrayContaining(["answer"]) }],
      },
    },
    first,
  );
  const rendererSnapshot = () =>
    operator(harness).command("get_native_agent_projection", rendererInput(started));
  expect(await rendererSnapshot()).toMatchObject({
    interactions: [{ id: "choice", revision: 3, state: "pending" }],
  });
  expect(stub.provider.abort).not.toHaveBeenCalled();
  const answer = await operator(harness).call(
    "session.interaction.resolve",
    {
      sessionId,
      interactionId: "choice",
      expectedRevision: 3,
      action: "answer",
      answers: [{ questionId: "q", optionIds: ["a"] }],
    },
    { requestId: "answer" },
  );
  expect(answer.ok).toBe(true);
  expect(stub.resolutions).toHaveLength(1);
  expect(await operator(harness).call("session.interactions", { sessionId })).toMatchObject({
    ok: true,
    result: { items: [] },
  });
  expect(await rendererSnapshot()).toMatchObject({ interactions: [] });
});

test("only an explicit stop targeting this run cancels it", async () => {
  const { first, harness, service, stub, providerId, tabId, sessionId, runId } = await start();
  first.disconnect();
  const second = operator(harness);
  expect((await second.snapshot(runId)).state).toBe("running");
  expect(stub.provider.abort).not.toHaveBeenCalled();
  const stop = await second.call(
    "session.stop",
    { sessionId, expectedOperationId: runId },
    { requestId: "stop" },
  );
  expect(stop.ok).toBe(true);
  expect(stub.provider.abort).toHaveBeenCalledTimes(1);
  setActivity(service, "claude", tabId, providerId, "idle");
  expect((await operator(harness).snapshot(runId)).state).toBe("cancelled");
});

test("missing outcome remains unknown on replay, never dispatched again", async () => {
  const { first, harness, service, stub, providerId, tabId, runId } = await start();
  await first.render((client) => client.snapshot(runId));
  first.disconnect();
  stub.setStatus(async () => "missing");
  setActivity(service, "claude", tabId, providerId, "idle");
  await checkColdReaders(
    () => operator(harness),
    (client) => client.snapshot(runId),
    { state: "unknown", execution: { state: "unknown", evidence: "none" } },
    first,
  );
  const replay = await operator(harness).call("session.start", input, { requestId: "start" });
  expect(replay.receipt).toMatchObject({ operationId: runId, replayed: true, state: "unknown" });
  expect(stub.sends).toHaveLength(1);
});

test("two operators race a reserved key while the first provider call is outstanding", async () => {
  const { harness, stub } = await setup();
  const entered = deferred<void>();
  const release = deferred<void>();
  stub.setSend(async () => {
    entered.resolve();
    await release.promise;
  });
  const writer = operator(harness);
  const first = writer.call("session.start", input, { requestId: "race" });
  writer.disconnect();
  try {
    await Promise.race([
      entered.promise,
      first.then(() => {
        throw new Error("Dispatch ended before reaching the provider");
      }),
    ]);
    const conflict = await operator(harness).call(
      "session.start",
      { ...input, prompt: "other" },
      { requestId: "race" },
    );
    expect(!conflict.ok && conflict.error.code).toBe("request-conflict");
  } finally {
    release.resolve();
    expect((await first).ok).toBe(true);
  }
  expect(stub.sends).toHaveLength(1);
});

test.each(["succeeded", "partial", "restart during cleanup"])(
  "monitor evidence settles without readers (%s)",
  async (scenario) => {
    const state = scenario === "partial" ? "partial" : "succeeded";
    const { harness, service } = await setup();
    const environmentId = "env-1";
    const prUrl = "https://github.com/acme/site/pull/7";
    await harness.storage.updateEnvironment(environmentId, {
      prUrl,
      prState: "open",
      cleanupAfterMergeRequestedAt: new Date().toISOString(),
    });
    let merges = 0;
    const merge = () => {
      merges++;
      return { outcome: "pending", cleanupOutcome: "pending" };
    };
    harness.commands.set("merge_environment_pr", merge);
    const writer = operator(harness);
    const accepted = await writer.call("pr.merge", { environmentId }, { requestId: "merge" });
    expect(accepted.receipt?.state).toBe("running");
    const id = accepted.receipt!.operationId;
    writer.disconnect();
    // Inject only the state the PR monitor publishes, never a receipt.
    await harness.storage.updateEnvironment(environmentId, { prState: "merged" });
    expect((await reconcileOffline(harness, id)).result).toMatchObject({
      merged: true,
      cleanup: "pending",
    });
    async function finish(owner: typeof harness) {
      if (state === "partial")
        await owner.storage.updateEnvironment(environmentId, {
          cleanupAfterMergeError: "Worktree busy",
        });
      else await owner.storage.removeEnvironment(environmentId);
      const settled = await reconcileOffline(owner, id);
      expect(settled.state).toBe(state);
      if (state === "partial") {
        expect(settled.error?.code).toBe("partial-failure");
        const detail = await operator(owner).command("get_environment", { environmentId });
        expect(detail).toMatchObject({
          prState: "merged",
          cleanupAfterMergeError: "Worktree busy",
        });
      }
    }
    if (scenario !== "restart during cleanup") await finish(harness);
    await service.shutdown();
    const restarted = await harness.restart();
    try {
      restarted.commands.set("merge_environment_pr", merge);
      if (scenario === "restart during cleanup") {
        const observer = operator(restarted);
        expect(await observer.snapshot(id)).toMatchObject({
          state: "running",
          stage: "cleanup-pending",
        });
        observer.disconnect();
        await finish(restarted);
      }
      await checkColdReaders(
        () => operator(restarted),
        (client) => client.snapshot(id),
        {
          state,
          ...(state === "partial"
            ? {
                error: {
                  code: "partial-failure",
                  message: expect.stringContaining("Worktree busy"),
                },
              }
            : { stage: "completed" }),
        },
      );
      const replay = await operator(restarted).call(
        "pr.merge",
        { environmentId },
        { requestId: "merge" },
      );
      expect(replay.receipt).toMatchObject({ operationId: id, state, replayed: true });
      expect(merges).toBe(1);
    } finally {
      await restarted.cleanup();
    }
  },
);

test("concurrent draft editors recover the winning revision after missing every event", async () => {
  const { harness } = await setup();
  const draftKey = "compose:env-1:tab";
  const save = (text: string) =>
    operator(harness).command("save_compose_draft", {
      draftKey,
      ownerType: "environment",
      ownerId: "env-1",
      expectedRevision: 0,
      value: { text },
    });
  const results = await Promise.allSettled([save("first"), save("second")] as const);
  const winners = results.filter((result) => result.status === "fulfilled");
  expect(winners).toHaveLength(1);
  expect(results.find((result) => result.status === "rejected")?.reason.message).toContain(
    "revision conflict",
  );
  await checkColdReaders(
    () => operator(harness),
    (client) => client.command("get_compose_draft", { draftKey }),
    { revision: 1, value: { text: results[0].status === "fulfilled" ? "first" : "second" } },
  );
});

test("a run settles from the backend's own pass after every client is gone", async () => {
  const { first, harness, service, stub, providerId, tabId, runId } = await start();
  await first.render((client) => client.snapshot(runId));
  first.disconnect();
  // The provider finishes while no client issues any request.
  stub.setStatus(async () => "idle");
  setActivity(service, "claude", tabId, providerId, "idle");
  const settled = await reconcileOffline(harness, runId);
  expect(settled.state).toBe("succeeded");
  expect(stub.provider.abort).not.toHaveBeenCalled();
  expect(stub.sends).toHaveLength(1);
  await checkColdReaders(
    () => operator(harness),
    (client) => client.snapshot(runId),
    {
      state: "succeeded",
    },
    first,
  );
});

test("another authority can neither read, replay nor stop the operator's run", async () => {
  const { harness, stub, sessionId, runId } = await start();
  const other = operator(harness, { authority: "control-mcp:other-client" });
  const read = await other.call("run.get", { operationId: runId });
  expect(!read.ok && read.error.code).toBe("not-found");
  const byKey = await other.call("run.get", { requestId: "start", action: "session.start" });
  expect(byKey.ok).toBe(false);
  const stop = await other.call(
    "session.stop",
    { sessionId, expectedOperationId: runId },
    { requestId: "stop" },
  );
  expect(stop.ok).toBe(false);
  expect(stub.provider.abort).not.toHaveBeenCalled();
  // The operator, starting cold with only the ID, still sees and controls it.
  expect((await operator(harness).snapshot(runId)).state).toBe("running");
  expect(stub.sends).toHaveLength(1);
});

test("renderer and public entry points share the interaction's controls and answer once", async () => {
  const started = await start();
  const { first, harness, stub, sessionId, runId, providerId } = started;
  askQuestion(started);
  first.disconnect();
  const publicView = await readControls(operator(harness), runId, sessionId);
  const renderer = operator(harness);
  const projection = (await renderer.command(
    "get_native_agent_projection",
    rendererInput(started),
  )) as { interactions: Array<{ id: string; revision: number; state: string }> };
  // Both entry points describe the same request at the same revision.
  expect(projection.interactions).toMatchObject([{ id: "choice", revision: 3, state: "pending" }]);
  expect(publicView.controls).toMatchObject({
    items: [{ id: "choice", revision: 3, actions: expect.arrayContaining(["answer"]) }],
  });
  const answer = { version: 1, interactionId: "choice", sessionId: providerId };
  const outcome = await renderer.command("resolve_native_agent_interaction", {
    ...rendererInput(started),
    interactionId: "choice",
    resolution: {
      ...answer,
      action: "answer",
      answer: { ...answer, answers: [{ questionId: "q", optionIds: ["a"] }] },
      resolvedAt: 2,
    },
  });
  expect(outcome).toMatchObject({ result: "applied" });
  // A public caller still holding revision 3 is refused; nothing reaches the provider twice.
  const late = await operator(harness).call(
    "session.interaction.resolve",
    {
      sessionId,
      interactionId: "choice",
      expectedRevision: 3,
      action: "answer",
      answers: [{ questionId: "q", optionIds: ["a"] }],
    },
    { requestId: "late-answer" },
  );
  expect(late.ok).toBe(false);
  expect(stub.applied).toHaveLength(1);
  expect(
    await operator(harness).command("get_native_agent_projection", rendererInput(started)),
  ).toMatchObject({ interactions: [] });
});
