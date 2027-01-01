import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import type { AgentInteractionRequest } from "@orkestrator/protocol/agent-interactions";
import type { PublicReceipt } from "@orkestrator/protocol/public-api";
import type { PublicSessionSummary } from "@orkestrator/protocol/public-api-resources";
import {
  decodePublicSessionId,
  encodePublicSessionId,
  nativeTabLogicalSessionKey,
} from "@orkestrator/protocol/public-api-resources";
import { AmbiguousPromptDispatchError } from "../agent-provider-contract.js";
import type { PersistedNativeAgentSession } from "../models.js";
import { storageInternals } from "../storage/test-support.js";
import { nativeAgentSessionStorageKey } from "../native-agent/service.js";
import { providerCapabilities } from "./providers.js";
import { cleanupSessionHarnesses, setActivity, setup } from "./test-provider.js";
import { intentFingerprint, requestKey } from "./operation-ledger.js";
import { deferred } from "../recurring/test-support.js";
import type { PublicApiHarness } from "./test-support.js";

/**
 * Sessions and runs through the real dispatch journal, the real native-agent
 * service and real storage, with a controlled provider standing in for the
 * bridge. Provider behaviour is scripted per test; nothing here spends tokens.
 */

afterEach(cleanupSessionHarnesses);

async function receipt(harness: PublicApiHarness, operationId: string): Promise<PublicReceipt> {
  const response = await harness.call("run.get", { operationId });
  if (!response.receipt) throw new Error(`run.get failed: ${JSON.stringify(response)}`);
  return response.receipt;
}

async function startSession(harness: PublicApiHarness, requestId: string, prompt = "do the thing") {
  const response = await harness.call<{ sessionId: string; tabId: string; runId: string }>(
    "session.start",
    { environmentId: "env-1", agent: "claude", prompt },
    { requestId },
  );
  if (!response.ok)
    throw new Error(`session.start failed: ${response.error.code} ${response.error.message}`);
  return response;
}

describe("session.get for an unconfirmed dispatch", () => {
  async function parkedSession() {
    const { harness, service } = await setup();
    const { sessionId, tabId } = (await startSession(harness, "park-target")).result;
    const key = nativeAgentSessionStorageKey(
      "env-1",
      "claude",
      nativeTabLogicalSessionKey("env-1", tabId),
    );
    const startedAt = Date.now();
    const at = (ms: number) => new Date(startedAt + ms).toISOString();
    const steer = {
      requestId: "steer-1",
      text: "Keep it small",
      inputDigest: "0".repeat(64),
      expectedRunId: "run-1",
      state: "unknown" as const,
      // A long send: far past every window by its creation time alone.
      createdAt: at(-120_000),
      unconfirmedAt: at(0),
    };
    return {
      service,
      steer,
      at,
      park: async (change: Partial<PersistedNativeAgentSession>) => {
        const session = (await harness.storage.getNativeAgentSession(key))!;
        await storageInternals(harness.storage).repos.nativeAgentSessions.saveNativeAgentSession(
          key,
          { ...session, ...change },
        );
      },
      /** What the summary says once `elapsedMs` has passed since the park. */
      read: async (elapsedMs: number) => {
        const clock = spyOn(Date, "now").mockReturnValue(startedAt + elapsedMs);
        try {
          const response = await harness.call<PublicSessionSummary>("session.get", { sessionId });
          if (!response.ok) throw new Error(response.error.message);
          return response.result.recoverableDispatch;
        } finally {
          clock.mockRestore();
        }
      },
    };
  }

  test("a steer counts from when its send ended, and only public fields are returned", async () => {
    const { steer, park, read } = await parkedSession();
    await park({ pendingSteer: steer });
    expect(await read(14_999)).toEqual({
      requestId: "steer-1",
      kind: "steer",
      status: "reconciling",
    });
    expect(await read(15_000)).toEqual({
      requestId: "steer-1",
      kind: "steer",
      status: "action-required",
    });
  });

  test("a steer still being sent is settling whatever its age; an abandoned one is not", async () => {
    const { service, steer, park, read } = await parkedSession();
    const { unconfirmedAt: _unanswered, ...sending } = steer;
    await park({ pendingSteer: { ...sending, state: "prepared" } });
    expect(await read(0)).toMatchObject({ kind: "steer", status: "action-required" });
    const live = spyOn(service, "sendingSteerIds").mockReturnValue(["steer-1"]);
    try {
      expect(await read(0)).toMatchObject({ kind: "steer", status: "reconciling" });
    } finally {
      live.mockRestore();
    }
  });

  test("an unconfirmed prompt is reported before a steer", async () => {
    const { steer, at, park, read } = await parkedSession();
    await park({
      pendingSteer: steer,
      pendingDispatch: { requestId: "prompt-1", prompt: "later", createdAt: at(-5_000) },
    });
    expect(await read(0)).toEqual({
      requestId: "prompt-1",
      kind: "prompt",
      status: "reconciling",
    });
    expect(await read(10_000)).toMatchObject({ kind: "prompt", status: "action-required" });
  });
});

describe("session.start and request-specific completion", () => {
  test("recovery validates canonical intent and scope before returning any receipt", async () => {
    const { harness } = await setup();
    const original = { environmentId: "env-1", agent: "claude", prompt: "original" };
    const started = await startSession(harness, "recover-intent", "original");
    for (const submittedInput of [
      { ...original, prompt: "changed" },
      { ...original, environmentId: "another-env" },
    ]) {
      const conflict = await harness.call("run.get", {
        requestId: "recover-intent",
        action: "session.start",
        namespace: started.receipt!.namespace,
        submittedInput,
      });
      expect(!conflict.ok && conflict.error.code).toBe(
        submittedInput.environmentId === "env-1" ? "request-conflict" : "not-found",
      );
      expect(conflict.receipt).toBeUndefined();
    }
    const found = await harness.call("run.get", {
      requestId: "recover-intent",
      action: "session.start",
      namespace: started.receipt!.namespace,
      submittedInput: original,
    });
    expect(found.ok).toBe(true);
    expect(found.receipt!.operationId).toBe(started.receipt!.operationId);
    expect(JSON.stringify(found)).not.toContain("original");
    // The same key can legitimately name another environment's operation.
    // Recovery must select its exact scope before checking for ambiguity.
    const otherInput = { ...original, environmentId: "env-other" };
    const other = await harness.storage.publicOperations.admitPublicOperation({
      authority: "operator",
      action: "session.start",
      scope: "environment:env-other",
      requestId: "recover-intent",
      namespace: started.receipt!.namespace,
      requestKey: requestKey(
        "operator",
        "session.start",
        "environment:env-other",
        "recover-intent",
      ),
      fingerprint: intentFingerprint("session.start", otherInput),
      generation: "test",
    });
    for (const [submittedInput, operationId] of [
      [original, started.receipt!.operationId],
      [otherInput, other.record.operationId],
    ] as const) {
      const scoped = await harness.call("run.get", {
        requestId: "recover-intent",
        action: "session.start",
        namespace: started.receipt!.namespace,
        submittedInput,
      });
      expect(scoped.receipt?.operationId).toBe(operationId);
    }
  });

  test("restart during dispatch recovers a journaled turn", async () => {
    const { harness } = await setup();
    const started = await startSession(harness, "journaled-restart");
    await harness.storage.publicOperations.updatePublicOperation(
      started.result.runId,
      (record) => ({
        ...record,
        generation: "previous-generation",
        state: "running",
        stage: "dispatching",
        dispatch: undefined,
      }),
    );
    const restarted = await harness.restart();
    const run = await receipt(restarted, started.result.runId);
    expect(run.dispatch?.state).toBe("accepted");
    expect(run.state).toBe("running");
  });

  for (const stage of ["executing", "dispatching"]) {
    test(`restart during ${stage} without a session settles interrupted`, async () => {
      const { harness } = await setup();
      const admitted = await harness.storage.publicOperations.admitPublicOperation({
        authority: "operator",
        action: "session.start",
        scope: "environment:env-1",
        requestId: "orphan-start",
        requestKey: requestKey("operator", "session.start", "environment:env-1", "orphan-start"),
        fingerprint: "f".repeat(64),
        resources: { environmentId: "env-1", dispatchRequestId: "orphan-dispatch" },
        generation: "previous-generation",
      });
      await harness.storage.publicOperations.updatePublicOperation(
        admitted.record.operationId,
        (record) => ({
          ...record,
          state: "running",
          stage,
          generation: "previous-generation",
        }),
      );
      const restarted = await harness.restart();
      expect(await receipt(restarted, admitted.record.operationId)).toMatchObject({
        state: "interrupted",
        dispatch: { state: "not-sent" },
      });
    });
  }

  test("restart during a parked prompt dispatch stays recoverable", async () => {
    const { harness, service, stub } = await setup();
    const started = await startSession(harness, "parked-restart-start");
    stub.setStatus(async () => "idle");
    setActivity(service, "claude", started.result.tabId, stub.sends[0]!.sessionId, "idle");
    await receipt(harness, started.result.runId);
    stub.setSend(async () => {
      throw new AmbiguousPromptDispatchError("lost response");
    });
    const prompt = await harness.call(
      "session.prompt",
      { sessionId: started.result.sessionId, prompt: "continue" },
      { requestId: "parked-restart-prompt" },
    );
    const operationId = prompt.receipt!.operationId;
    await harness.storage.publicOperations.updatePublicOperation(operationId, (record) => ({
      ...record,
      generation: "previous-generation",
      state: "running",
      stage: "dispatching",
      dispatch: undefined,
    }));
    const restarted = await harness.restart();
    const recovered = await receipt(restarted, operationId);
    expect(recovered.state).toBe("unknown");
    expect(recovered.dispatch?.recoverable).toBe(true);
  });
  test("a run completes only on evidence about its own request", async () => {
    const { harness, service, stub } = await setup();
    const started = await startSession(harness, "job-1");
    const { sessionId, tabId, runId } = started.result;
    expect(decodePublicSessionId(sessionId)).toEqual({ environmentId: "env-1", tabId });
    expect(started.receipt?.dispatch?.state).toBe("accepted");
    expect(stub.sends).toHaveLength(1);
    expect(stub.sends[0]!.requestId).toBe(runId);

    // Accepted and working: not complete.
    expect((await receipt(harness, runId)).execution?.state).toBe("running");

    // The environment going idle elsewhere is not this run's completion:
    // until this session is observed idle the run keeps running.
    stub.setStatus(async () => "idle");
    expect((await receipt(harness, runId)).state).toBe("running");

    setActivity(service, "claude", tabId, stub.sends[0]!.sessionId, "idle");
    const settled = await receipt(harness, runId);
    expect(settled.state).toBe("succeeded");
    expect(settled.execution).toMatchObject({ state: "completed", evidence: "provider-status" });

    // Terminal results never move backwards.
    setActivity(service, "claude", tabId, stub.sends[0]!.sessionId, "working");
    expect((await receipt(harness, runId)).state).toBe("succeeded");
  });

  test("a failed turn settles as failed with its provider error", async () => {
    const { harness, service, stub } = await setup();
    const started = await startSession(harness, "job-fail");
    const { ProviderSessionFailedError } = await import("../native-agent/provider.js");
    stub.setStatus(async () => {
      throw new ProviderSessionFailedError("claude", "model overloaded");
    });
    setActivity(service, "claude", started.result.tabId, stub.sends[0]!.sessionId, "idle");
    const settled = await receipt(harness, started.result.runId);
    expect(settled.state).toBe("failed");
    expect(settled.execution?.error).toContain("model overloaded");
  });

  test("a run whose environment stopped under it settles interrupted, not unknown", async () => {
    const { harness, service, stub } = await setup();
    const started = await startSession(harness, "job-stopped");
    const { tabId, runId } = started.result;
    setActivity(service, "claude", tabId, stub.sends[0]!.sessionId, "waiting");
    expect((await receipt(harness, runId)).state).toBe("running");

    // The bridge is gone, so its status is unreadable from here on.
    stub.setStatus(async () => {
      throw new Error("bridge unreachable");
    });
    await harness.storage.updateEnvironment("env-1", { status: "stopped" });
    await service.environmentRuntimeStopped("env-1");

    const settled = await receipt(harness, runId);
    expect(settled.state).toBe("interrupted");
    expect(settled.execution).toMatchObject({ state: "interrupted", evidence: "none" });
    expect(settled.error?.code).toBe("run-interrupted");
    // And the session is no longer busy for a follow-up.
    const session = await harness.call<{ activity: string }>("session.get", {
      sessionId: started.result.sessionId,
    });
    expect(session.ok && session.result.activity).toBe("idle");
  });

  for (const followUp of [false, true]) {
    test(`runtime interruption survives restart and idle before receipt (follow-up=${followUp})`, async () => {
      const { harness, service, stub } = await setup();
      const started = await startSession(harness, `stop-before-read-${followUp}`);
      await service.reconcileAgentActivity();
      await harness.storage.updateEnvironment("env-1", { status: "stopped" });
      await service.environmentRuntimeStopped("env-1");
      await harness.storage.updateEnvironment("env-1", { status: "running" });
      stub.setStatus(async () => "idle");
      await service.reconcileAgentActivity();
      expect(
        service.sessionStoppedMidTurn(
          "env-1",
          "claude",
          nativeTabLogicalSessionKey("env-1", started.result.tabId),
        ),
      ).toBe(false);
      if (followUp) {
        stub.setStatus(async () => "running");
        const sent = await harness.call(
          "session.prompt",
          {
            sessionId: started.result.sessionId,
            prompt: "a new turn",
          },
          { requestId: "after-runtime-stop" },
        );
        expect(sent.ok).toBe(true);
      }
      const restarted = await harness.restart();
      const settled = await receipt(restarted, started.result.runId);
      expect(settled.state).toBe("interrupted");
      expect(settled.execution).toMatchObject({ state: "interrupted", evidence: "none" });
      expect(settled.error?.code).toBe("run-interrupted");
    });
  }

  test("a sweep with a stopped snapshot preserves a newly accepted public run", async () => {
    const { harness, service, stub } = await setup();
    const started = await startSession(harness, "before-stale-stop");
    stub.setStatus(async () => "idle");
    await service.reconcileAgentActivity();
    await harness.storage.updateEnvironment("env-1", {
      environmentType: "containerized",
      containerId: "old-runtime",
      status: "stopped",
    });
    const entered = deferred<void>();
    const released = deferred<void>();
    const original = harness.storage.getEnvironment.bind(harness.storage);
    const paused = spyOn(harness.storage, "getEnvironment").mockImplementationOnce(async (id) => {
      const stopped = await original(id);
      entered.resolve();
      await released.promise;
      return stopped;
    });
    const sweep = service.reconcileAgentActivity();
    await entered.promise;
    let nextRunId = "";
    try {
      await harness.storage.updateEnvironment("env-1", {
        status: "running",
        containerId: "new-runtime",
      });
      stub.setStatus(async () => "running");
      const sent = await harness.call<{ runId: string }>(
        "session.prompt",
        {
          sessionId: started.result.sessionId,
          prompt: "new runtime work",
        },
        { requestId: "after-stale-stop" },
      );
      expect(sent.ok).toBe(true);
      if (sent.ok) nextRunId = sent.result.runId;
    } finally {
      released.resolve();
    }
    await sweep;
    paused.mockRestore();
    expect((await receipt(harness, nextRunId)).execution?.state).toBe("running");
    expect(
      service.sessionTurnActivitySnapshot(
        "env-1",
        "claude",
        nativeTabLogicalSessionKey("env-1", started.result.tabId),
      ),
    ).toBe("working");
  });

  test("an inherited default model stays a default the runtime may replace", async () => {
    // The shipped Codex default is refused for a ChatGPT login. Pinned as if
    // named, every `session start` on default settings failed its first turn.
    const { harness, service } = await setup();
    const ensure = spyOn(service, "ensureSession");
    await startSession(harness, "job-default-model");
    expect(ensure.mock.calls.at(-1)?.[0]).toMatchObject({ modelSource: "default" });
  });

  test("independent sessions settle independently", async () => {
    const { harness, service, stub } = await setup();
    const first = await startSession(harness, "job-a", "first task");
    const second = await startSession(harness, "job-b", "second task");
    expect(first.result.tabId).not.toBe(second.result.tabId);
    stub.setStatus(async () => "idle");
    setActivity(service, "claude", first.result.tabId, stub.sends[0]!.sessionId, "idle");
    expect((await receipt(harness, first.result.runId)).state).toBe("succeeded");
    expect((await receipt(harness, second.result.runId)).state).toBe("running");
  });

  test("replaying the start key returns the same session and sends nothing twice", async () => {
    const { harness, stub } = await setup();
    const first = await startSession(harness, "job-replay");
    const replay = await startSession(harness, "job-replay");
    expect(replay.receipt?.replayed).toBe(true);
    expect(replay.result.sessionId).toBe(first.result.sessionId);
    expect(stub.sends).toHaveLength(1);
    const conflict = await harness.call(
      "session.start",
      { environmentId: "env-1", agent: "claude", prompt: "other" },
      { requestId: "job-replay" },
    );
    expect(!conflict.ok && conflict.error.code).toBe("request-conflict");
  });

  test("refuses to start in an environment that is not ready", async () => {
    const { harness } = await setup();
    await harness.storage.updateEnvironment("env-1", {
      setupPhase: "running",
      setupScriptsComplete: false,
    });
    const response = await harness.call(
      "session.start",
      { environmentId: "env-1", agent: "claude", prompt: "x" },
      { requestId: "nr" },
    );
    expect(!response.ok && response.error.code).toBe("not-ready");
  });
});

describe("session.prompt", () => {
  test("rejects a busy session and never queues or steers implicitly", async () => {
    const { harness, stub } = await setup();
    const started = await startSession(harness, "busy-1");
    const response = await harness.call(
      "session.prompt",
      { sessionId: started.result.sessionId, prompt: "more" },
      { requestId: "busy-2" },
    );
    expect(!response.ok && response.error.code).toBe("busy");
    expect(stub.sends).toHaveLength(1);
  });

  test("a follow-up to an idle session is its own run", async () => {
    const { harness, service, stub } = await setup();
    const started = await startSession(harness, "follow-1");
    stub.setStatus(async () => "idle");
    setActivity(service, "claude", started.result.tabId, stub.sends[0]!.sessionId, "idle");
    expect((await receipt(harness, started.result.runId)).state).toBe("succeeded");
    const follow = await harness.call<{ runId: string }>(
      "session.prompt",
      { sessionId: started.result.sessionId, prompt: "and now this" },
      { requestId: "follow-2" },
    );
    expect(follow.ok).toBe(true);
    if (!follow.ok) return;
    expect(stub.sends).toHaveLength(2);
    expect(stub.sends[1]!.requestId).toBe(follow.result.runId);
    // The new run is still running even though the previous one completed.
    expect((await receipt(harness, follow.result.runId)).execution?.state).toBe("running");
    expect((await receipt(harness, started.result.runId)).state).toBe("succeeded");
  });

  test("a run seen to end without an outcome stays ended while a later turn runs", async () => {
    const { harness, service, stub } = await setup();
    const started = await startSession(harness, "ended-0");
    const { tabId, sessionId } = started.result;
    const providerSession = stub.sends[0]!.sessionId;
    stub.setStatus(async () => "idle");
    setActivity(service, "claude", tabId, providerSession, "idle");
    expect((await receipt(harness, started.result.runId)).state).toBe("succeeded");
    const prompt = async (requestId: string) => {
      const response = await harness.call<{ runId: string }>(
        "session.prompt",
        { sessionId, prompt: `prompt ${requestId}` },
        { requestId },
      );
      if (!response.ok) throw new Error(`session.prompt failed: ${response.error.code}`);
      return response.result.runId;
    };

    // The turn ends and nothing records how: the run is unknown, not running.
    const runId = await prompt("ended-1");
    stub.setStatus(async () => "missing");
    setActivity(service, "claude", tabId, providerSession, "idle");
    const ended = await receipt(harness, runId);
    expect(ended.state).toBe("unknown");
    expect(ended.execution).toMatchObject({ state: "unknown", evidence: "none" });

    // A later turn keeps the session busy. The first run's turn is not
    // running again, and observing it writes nothing (to-do 7562 (retired): every such
    // run flipped to running and back with each later turn, a write each).
    stub.setStatus(async () => "idle");
    await prompt("ended-2");
    setActivity(service, "claude", tabId, providerSession, "working");
    const records = harness.storage.publicOperations;
    const before = await records.getPublicOperation(runId);
    const during = await receipt(harness, runId);
    expect(during.state).toBe("unknown");
    expect(during.execution?.state).toBe("unknown");
    expect(await records.getPublicOperation(runId)).toEqual(before);
    setActivity(service, "claude", tabId, providerSession, "idle");
    expect((await receipt(harness, runId)).execution?.state).toBe("unknown");
    expect(await records.getPublicOperation(runId)).toEqual(before);
  });

  test("an unsupported run stays unsupported while a later turn runs", async () => {
    // Providers without qualified completion (Pi, Cursor, Grok) report a
    // finished turn as `unsupported`; that, too, is a run seen to end.
    const { harness, service, stub } = await setup("pi");
    await harness.storage.updateGlobalConfig({
      ...(await harness.storage.loadConfig()).global,
      enabledAgentPlatforms: ["claude", "codex", "opencode", "pi"],
    });
    const started = await harness.call<{ sessionId: string; tabId: string; runId: string }>(
      "session.start",
      { environmentId: "env-1", agent: "pi", prompt: "task" },
      { requestId: "pi-ended-0" },
    );
    if (!started.ok) throw new Error(`${started.error.code}: ${started.error.message}`);
    const { tabId, sessionId, runId } = started.result;
    const providerSession = stub.sends[0]!.sessionId;
    stub.setStatus(async () => "idle");
    setActivity(service, "pi", tabId, providerSession, "idle");
    expect((await receipt(harness, runId)).execution?.state).toBe("unsupported");

    const later = await harness.call<{ runId: string }>(
      "session.prompt",
      { sessionId, prompt: "a later turn" },
      { requestId: "pi-ended-1" },
    );
    if (!later.ok) throw new Error(`session.prompt failed: ${later.error.code}`);
    setActivity(service, "pi", tabId, providerSession, "working");
    const records = harness.storage.publicOperations;
    const before = await records.getPublicOperation(runId);
    const during = await receipt(harness, runId);
    expect(during.state).toBe("unknown");
    expect(during.execution?.state).toBe("unsupported");
    expect(await records.getPublicOperation(runId)).toEqual(before);
    // The later turn itself is running.
    expect((await receipt(harness, later.result.runId)).execution?.state).toBe("running");
  });

  test("an unknown dispatch is parked, blocks other prompts, and retries under the same key", async () => {
    const { harness, service, stub } = await setup();
    const started = await startSession(harness, "amb-1");
    stub.setStatus(async () => "idle");
    setActivity(service, "claude", started.result.tabId, stub.sends[0]!.sessionId, "idle");
    await receipt(harness, started.result.runId);
    stub.setSend(async () => {
      throw new AmbiguousPromptDispatchError("socket closed after write");
    });
    const unknown = await harness.call<{ runId: string }>(
      "session.prompt",
      { sessionId: started.result.sessionId, prompt: "maybe delivered" },
      { requestId: "amb-2" },
    );
    expect(unknown.ok).toBe(false);
    if (unknown.ok) return;
    expect(unknown.error).toMatchObject({ code: "dispatch-unknown", exitCode: 7 });
    expect(unknown.receipt?.dispatch).toMatchObject({ state: "unknown", recoverable: true });
    const runId = unknown.receipt!.operationId;

    const blocked = await harness.call(
      "session.prompt",
      { sessionId: started.result.sessionId, prompt: "another" },
      { requestId: "amb-3" },
    );
    expect(!blocked.ok && blocked.error.code).toBe("dispatch-parked");

    stub.setSend(async () => undefined);
    const retried = await harness.call(
      "run.retry",
      { operationId: runId },
      { requestId: "amb-retry" },
    );
    expect(retried.ok).toBe(true);
    const sendsForRun = stub.sends.filter((send) => send.requestId === runId);
    expect(sendsForRun.length).toBe(2);
    expect(new Set(sendsForRun.map((send) => send.prompt)).size).toBe(1);
    expect((await receipt(harness, runId)).dispatch?.state).toBe("accepted");
  });

  test("discarding a parked dispatch leaves the run permanently unknown, not undone", async () => {
    const { harness, service, stub } = await setup();
    const started = await startSession(harness, "disc-1");
    stub.setStatus(async () => "idle");
    setActivity(service, "claude", started.result.tabId, stub.sends[0]!.sessionId, "idle");
    await receipt(harness, started.result.runId);
    stub.setSend(async () => {
      throw new AmbiguousPromptDispatchError("lost");
    });
    const unknown = await harness.call(
      "session.prompt",
      { sessionId: started.result.sessionId, prompt: "x" },
      { requestId: "disc-2" },
    );
    const runId = unknown.receipt!.operationId;
    const discarded = await harness.call(
      "run.discard",
      { operationId: runId },
      { requestId: "disc-3" },
    );
    expect(discarded.ok).toBe(true);
    const final = await receipt(harness, runId);
    expect(final.state).toBe("interrupted");
    expect(final.execution?.reason).toContain("may or may not");
  });
});

describe("controls and interactions", () => {
  test("an applied steer keeps the prompt run targetable by stop", async () => {
    const { harness, service, stub } = await setup();
    Object.assign(stub.provider, {
      activeSteerRun: async () => ({ state: "running", runId: "provider-turn" }),
      steerSupported: async () => true,
      steerStatus: async () => "dispatched",
      performSessionAction: async () => ({ outcome: "applied" }),
    });
    const started = await startSession(harness, "steer-stop");
    const steer = await harness.call(
      "session.steer",
      { sessionId: started.result.sessionId, text: "focus" },
      { requestId: "steer-stop-action" },
    );
    expect(steer.ok).toBe(true);
    const stopped = await harness.call(
      "session.stop",
      { sessionId: started.result.sessionId, expectedOperationId: started.result.runId },
      { requestId: "steer-stop-end" },
    );
    expect(stopped.ok).toBe(true);
    const run = await harness.storage.publicOperations.getPublicOperation(started.result.runId);
    expect(run.status === "found" && run.record.stopRequestedAt).toBeDefined();
    setActivity(service, "claude", started.result.tabId, stub.sends[0]!.sessionId, "idle");
    expect((await receipt(harness, started.result.runId)).state).toBe("cancelled");
  });

  test("a parked steer survives restart and retry settles its own record", async () => {
    const { harness, stub } = await setup();
    let applied = false;
    Object.assign(stub.provider, {
      activeSteerRun: async () => ({ state: "running", runId: "provider-turn" }),
      steerSupported: async () => true,
      steerStatus: async () => "unknown",
      performSessionAction: async (_sessionId: string, action: { requestId: string }) =>
        applied ? { outcome: "applied" } : { outcome: "unknown", requestId: action.requestId },
    });
    const started = await startSession(harness, "steer-park-start");
    const steer = await harness.call(
      "session.steer",
      { sessionId: started.result.sessionId, text: "focus" },
      { requestId: "steer-park" },
    );
    expect(steer.ok).toBe(false);
    const steerId = steer.receipt!.operationId;
    const restarted = await harness.restart();
    const parked = await receipt(restarted, steerId);
    expect(parked.state).toBe("unknown");
    expect(parked.dispatch?.recoverable).toBe(true);
    applied = true;
    const retry = await restarted.call(
      "run.retry",
      { operationId: steerId },
      { requestId: "retry-parked-steer" },
    );
    expect(retry.ok).toBe(true);
    expect((await receipt(restarted, steerId)).state).toBe("succeeded");
  });

  test("a steer that finds the turn over is sent as a new turn under its own operation", async () => {
    const { harness, service, stub } = await setup();
    const started = await startSession(harness, "steer-missed-start");
    Object.assign(stub.provider, {
      activeSteerRun: async () => ({ state: "idle" }),
      steerSupported: async () => true,
      steerStatus: async () => "absent",
      performSessionAction: async () => ({ outcome: "idle" }),
    });
    stub.setStatus(async () => "idle");
    setActivity(service, "claude", started.result.tabId, stub.sends[0]!.sessionId, "idle");
    const secret = "MISSED-STEER-TEXT";
    const steer = await harness.call<{ sessionId: string; deliveredAs?: string }>(
      "session.steer",
      { sessionId: started.result.sessionId, text: secret },
      { requestId: "steer-missed" },
    );
    if (!steer.ok) throw new Error(`steer failed: ${steer.error.code} ${steer.error.message}`);
    expect(steer.result.deliveredAs).toBe("new-turn");
    const steerId = steer.receipt!.operationId;
    expect(steer.receipt).toMatchObject({
      state: "succeeded",
      dispatch: { state: "accepted" },
      // The turn and the operation share one identity, so a replay finds it.
      resources: { dispatchRequestId: steerId },
    });
    expect(stub.sends).toHaveLength(2);
    // The CLI sent it, so the turn is as guarded as any other automated one.
    expect(stub.sends[1]).toMatchObject({ requestId: steerId, preventPlanMode: true });
    expect(stub.sends[1]!.prompt).toContain(secret);
    // Receipts stay content-free.
    expect(JSON.stringify(steer.receipt)).not.toContain(secret);
    const replay = await harness.call(
      "session.steer",
      { sessionId: started.result.sessionId, text: secret },
      { requestId: "steer-missed" },
    );
    expect(replay.receipt?.replayed).toBe(true);
    expect(stub.sends).toHaveLength(2);
  });

  test("a steer that meets another turn is queued as the next turn", async () => {
    const { harness, stub } = await setup();
    const started = await startSession(harness, "steer-queued-start");
    Object.assign(stub.provider, {
      activeSteerRun: async () => ({ state: "running", runId: "provider-turn-2" }),
      steerSupported: async () => true,
      steerStatus: async () => "absent",
      performSessionAction: async () => ({ outcome: "mismatch" }),
    });
    const steer = await harness.call<{ deliveredAs?: string }>(
      "session.steer",
      { sessionId: started.result.sessionId, text: "use the new schema" },
      { requestId: "steer-queued" },
    );
    if (!steer.ok) throw new Error(`steer failed: ${steer.error.code} ${steer.error.message}`);
    expect(steer.result.deliveredAs).toBe("queued");
    const steerId = steer.receipt!.operationId;
    expect(steer.receipt).toMatchObject({
      state: "succeeded",
      dispatch: { state: "pending" },
      resources: { dispatchRequestId: steerId },
    });
    // Never steered into the other turn, and not sent while it runs.
    expect(stub.sends).toHaveLength(1);
    const queues = await harness.storage.listPromptQueues("env-1");
    expect(queues.map((queue) => queue.messages)).toMatchObject([
      [{ id: steerId, text: "use the new schema" }],
    ]);
    expect(queues[0]!.messages[0]).not.toHaveProperty("fromPerson");
  });

  test("a steer bound to its run is still refused once that turn is over", async () => {
    const { harness, stub } = await setup();
    const started = await startSession(harness, "steer-bound-start");
    Object.assign(stub.provider, {
      activeSteerRun: async () => ({ state: "idle" }),
      steerSupported: async () => true,
      steerStatus: async () => "absent",
      performSessionAction: async () => ({ outcome: "idle" }),
    });
    const steer = await harness.call(
      "session.steer",
      {
        sessionId: started.result.sessionId,
        text: "only for this run",
        expectedOperationId: started.result.runId,
      },
      { requestId: "steer-bound" },
    );
    expect(!steer.ok && steer.error.code).toBe("session-idle");
    expect(stub.sends).toHaveLength(1);
    expect(await harness.storage.listPromptQueues("env-1")).toEqual([]);
  });

  test("stop refuses an idle session and a mismatched expected run", async () => {
    const { harness, service, stub } = await setup();
    const started = await startSession(harness, "stop-1");
    stub.setStatus(async () => "idle");
    setActivity(service, "claude", started.result.tabId, stub.sends[0]!.sessionId, "idle");
    await receipt(harness, started.result.runId);
    const idle = await harness.call(
      "session.stop",
      { sessionId: started.result.sessionId },
      { requestId: "stop-idle" },
    );
    expect(!idle.ok && idle.error.code).toBe("session-idle");

    const follow = await harness.call<{ runId: string }>(
      "session.prompt",
      { sessionId: started.result.sessionId, prompt: "next" },
      { requestId: "stop-2" },
    );
    if (!follow.ok) throw new Error("follow-up failed");
    const mismatch = await harness.call(
      "session.stop",
      { sessionId: started.result.sessionId, expectedOperationId: started.result.runId },
      { requestId: "stop-mismatch" },
    );
    expect(!mismatch.ok && mismatch.error.code).toBe("target-mismatch");
  });

  test("interactions: exact answers apply, stale revisions and malformed answers never approve", async () => {
    const { harness, service, stub } = await setup();
    const started = await startSession(harness, "ask-1");
    const providerSessionId = stub.sends[0]!.sessionId;
    stub.pending.push({
      version: 1,
      id: "q-1",
      provider: "claude",
      kind: "question",
      origin: "interactive-native",
      sessionId: providerSessionId,
      state: "pending",
      revision: 3,
      presentation: {
        title: "Which database?",
        questions: [
          {
            id: "db",
            prompt: "Pick one",
            required: true,
            multiple: false,
            secret: false,
            allowFreeText: false,
            options: [
              { id: "pg", label: "Postgres", providerValue: "pg" },
              { id: "sqlite", label: "SQLite", providerValue: "sqlite" },
            ],
          },
        ],
      },
      createdAt: Date.now() - 1000,
      updatedAt: Date.now() - 1000,
    } as AgentInteractionRequest);
    setActivity(service, "claude", started.result.tabId, providerSessionId, "waiting");
    const waiting = await receipt(harness, started.result.runId);
    expect(waiting.execution?.state).toBe("waiting-for-input");
    expect(waiting.execution?.interactions?.[0]).toMatchObject({ id: "q-1", revision: 3 });

    const listed = await harness.call<{ items: Array<{ id: string; actions: string[] }> }>(
      "session.interactions",
      { sessionId: started.result.sessionId },
    );
    expect(listed.ok && listed.result.items[0]?.id).toBe("q-1");

    const stale = await harness.call(
      "session.interaction.resolve",
      {
        sessionId: started.result.sessionId,
        interactionId: "q-1",
        expectedRevision: 2,
        action: "answer",
        answers: [{ questionId: "db", optionIds: ["pg"] }],
      },
      { requestId: "ans-stale" },
    );
    expect(!stale.ok && stale.error.code).toBe("interaction-stale");
    const malformed = await harness.call(
      "session.interaction.resolve",
      {
        sessionId: started.result.sessionId,
        interactionId: "q-1",
        expectedRevision: 3,
        action: "answer",
        answers: [{ questionId: "db", optionIds: ["mysql"] }],
      },
      { requestId: "ans-bad" },
    );
    expect(!malformed.ok && malformed.error.code).toBe("invalid-input");
    expect(stub.resolutions).toHaveLength(0);

    const applied = await harness.call(
      "session.interaction.resolve",
      {
        sessionId: started.result.sessionId,
        interactionId: "q-1",
        expectedRevision: 3,
        action: "answer",
        answers: [{ questionId: "db", optionIds: ["pg"] }],
      },
      { requestId: "ans-ok" },
    );
    expect(applied.ok).toBe(true);
    expect(stub.resolutions).toHaveLength(1);
    // The activity snapshot still says waiting, but the question is answered:
    // the run is resuming, not asking again (no cached pending read).
    const resumed = await receipt(harness, started.result.runId);
    expect(resumed.execution?.state).toBe("running");
    expect(resumed.execution?.interactions).toBeUndefined();
    // Replaying the same answer key does not answer twice.
    const replay = await harness.call(
      "session.interaction.resolve",
      {
        sessionId: started.result.sessionId,
        interactionId: "q-1",
        expectedRevision: 3,
        action: "answer",
        answers: [{ questionId: "db", optionIds: ["pg"] }],
      },
      { requestId: "ans-ok" },
    );
    expect(replay.receipt?.replayed).toBe(true);
    expect(stub.resolutions).toHaveLength(1);
  });

  // The always-run half of to-do 7905 (retired) task 4: the `opencode-steer` CLI
  // scenario qualifies OpenCode steer on a real server but runs only by name.
  test("an OpenCode session is steerable through the public API", async () => {
    expect(providerCapabilities("opencode").steer).toBe(true);
    const { harness, stub } = await setup("opencode");
    await harness.storage.updateGlobalConfig({
      ...(await harness.storage.loadConfig()).global,
      enabledAgentPlatforms: ["claude", "codex", "opencode", "grok"],
    });
    const actions: Array<{ kind: string; requestId: string }> = [];
    Object.assign(stub.provider, {
      activeSteerRun: async () => ({ state: "running", runId: "provider-turn" }),
      steerSupported: async () => true,
      steerStatus: async () => "dispatched",
      performSessionAction: async (
        _sessionId: string,
        action: { kind: string; requestId: string },
      ) => {
        actions.push(action);
        return { outcome: "applied" };
      },
    });
    const started = await harness.call<{ sessionId: string }>(
      "session.start",
      { environmentId: "env-1", agent: "opencode", prompt: "task" },
      { requestId: "steer-opencode-start" },
    );
    if (!started.ok) throw new Error(`start failed: ${started.error.message}`);
    const steer = await harness.call(
      "session.steer",
      { sessionId: started.result.sessionId, text: "change course" },
      { requestId: "steer-opencode" },
    );
    if (!steer.ok) throw new Error(`steer failed: ${steer.error.code} ${steer.error.message}`);
    expect(actions.map((action) => action.kind)).toEqual(["steer"]);
  });

  // Grok is the provider that cannot steer (ACP v1 has no mid-turn input);
  // OpenCode's steer is qualified through the CLI since to-do 7905 (retired) task 4.
  test("steering is refused where the provider cannot steer", async () => {
    const { harness } = await setup("grok");
    await harness.storage.updateGlobalConfig({
      ...(await harness.storage.loadConfig()).global,
      enabledAgentPlatforms: ["claude", "codex", "opencode", "grok"],
    });
    const started = await harness.call<{ sessionId: string }>(
      "session.start",
      { environmentId: "env-1", agent: "grok", prompt: "task" },
      { requestId: "steer-grok" },
    );
    if (!started.ok) throw new Error(`start failed: ${started.error.message}`);
    const steer = await harness.call(
      "session.steer",
      { sessionId: started.result.sessionId, text: "change course" },
      { requestId: "steer-1" },
    );
    expect(!steer.ok && steer.error.code).toBe("capability-unavailable");
  });
});

describe("session discovery", () => {
  test.each([false, true])(
    "reads and lists a promised startup session with snapshot=%s",
    async (hasSnapshot) => {
      const { harness } = await setup();
      await harness.storage.updateEnvironment("env-1", {
        pendingAgentLaunch: true,
        setupPhase: "running",
        setupScriptsComplete: false,
        initialAgentPlatform: "codex",
        startupAgentSession: hasSnapshot
          ? {
              tabId: "startup-agent",
              agent: "codex",
              style: "native",
              status: "starting",
            }
          : undefined,
      });
      const sessionId = encodePublicSessionId("env-1", "startup-agent");
      const read = await harness.call("session.get", { sessionId });
      expect(read.ok).toBe(true);
      const listed = await harness.call<{ items: Array<{ id: string }> }>("session.list", {
        environmentId: "env-1",
      });
      expect(listed.ok && listed.result.items.some((item) => item.id === sessionId)).toBe(true);
      await harness.storage.updateEnvironment("env-1", { pendingAgentLaunch: false });
      const closed = await harness.call("session.get", { sessionId });
      expect(!closed.ok && closed.error.code).toBe("not-found");
    },
  );

  test("lists sessions without reading transcripts and resolves exact handles", async () => {
    const { harness, stub } = await setup();
    const started = await startSession(harness, "list-1");
    const listed = await harness.call<{
      items: Array<{ id: string; latestRequestId: string | null }>;
    }>("session.list", { environmentId: "env-1" });
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;
    const summary = listed.result.items.find((item) => item.id === started.result.sessionId);
    expect(summary?.latestRequestId).toBe(started.result.runId);
    expect(JSON.stringify(listed)).not.toContain("do the thing");
    expect(JSON.stringify(listed)).not.toContain(stub.sends[0]!.sessionId);
    const missing = await harness.call("session.get", { sessionId: "ses_bm9wZQ" });
    expect(!missing.ok && missing.error.code).toBe("not-found");
  });
});

describe("observation cost and privacy", () => {
  test("list/get/run reads never read transcripts, and concurrent waiters share one status read", async () => {
    const { harness, service, stub } = await setup();
    const started = await startSession(harness, "cost-1");
    // Any transcript read would go through the provider's `messages`.
    const messagesSpy = { calls: 0 };
    (stub.provider as unknown as { messages: () => Promise<unknown[]> }).messages = async () => {
      messagesSpy.calls += 1;
      return [];
    };
    await harness.call("session.list", { environmentId: "env-1" });
    await harness.call("session.get", { sessionId: started.result.sessionId });
    await harness.call("environment.list", {});
    await harness.call("run.get", { operationId: started.result.runId });
    expect(messagesSpy.calls).toBe(0);

    stub.setStatus(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return "idle";
    });
    setActivity(service, "claude", started.result.tabId, stub.sends[0]!.sessionId, "idle");
    const statusMock = stub.provider.status as unknown as { mock: { calls: unknown[] } };
    const before = statusMock.mock.calls.length;
    const reads = await Promise.all(
      Array.from({ length: 8 }, () =>
        harness.call("run.get", { operationId: started.result.runId }),
      ),
    );
    expect(reads.every((read) => read.receipt?.state === "succeeded")).toBe(true);
    expect(statusMock.mock.calls.length - before).toBeLessThanOrEqual(1);
    expect(messagesSpy.calls).toBe(0);
  });

  test("routine logs never contain the prompt", async () => {
    const sentinel = "PROMPT-SENTINEL-7f3a9c";
    const logged: string[] = [];
    const originals = {
      log: console.log,
      info: console.info,
      warn: console.warn,
      error: console.error,
    };
    for (const level of ["log", "info", "warn", "error"] as const) {
      console[level] = (...args: unknown[]) => {
        logged.push(args.map(String).join(" "));
      };
    }
    try {
      const { harness, stub } = await setup();
      const started = await startSession(harness, "privacy-1", `please ${sentinel}`);
      stub.setSend(async () => {
        throw new AmbiguousPromptDispatchError("lost");
      });
      await harness.call("run.get", { operationId: started.result.runId });
    } finally {
      Object.assign(console, originals);
    }
    expect(logged.some((line) => line.includes(sentinel))).toBe(false);
  });
});

describe("session.fork", () => {
  test.each([
    ["stored controls", undefined],
    ["stored controls", "message-1"],
    ["composer inference", undefined],
    ["composer inference", "message-1"],
  ] as const)("inherits %s when forking at %s before any prompt", async (selection, messageId) => {
    const { harness, service, stub } = await setup("opencode");
    const models = [
      { platform: "opencode", id: "opencode/mimo-v2.6-pro", label: "MiMo" },
      {
        platform: "opencode",
        id: "opencode-go/deepseek-v4.1-flash",
        label: "DeepSeek",
        reasoning: [{ id: "high", label: "High" }],
      },
    ];
    const forkSession = mock(async (_sessionId: string, _messageId?: string) => ({
      sessionId: "fork-provider-session",
      title: "Fork",
    }));
    Object.assign(stub.provider, {
      // A fresh fork has no evidence of its own, so the provider composer
      // falls back to the first catalogue row.
      interactiveSnapshot: async (sessionId: string) => ({
        status: "idle",
        messages: [],
        composer: {
          models,
          selectedModelId:
            selection === "composer inference" && sessionId !== "fork-provider-session"
              ? "opencode-go/deepseek-v4.1-flash"
              : "opencode/mimo-v2.6-pro",
          ...(selection === "composer inference" && sessionId !== "fork-provider-session"
            ? { selectedReasoningId: "high" }
            : {}),
          fastModeEnabled: false,
          fastModeAvailable: false,
          modes: [],
        },
      }),
      forkSession,
    });
    const sourceTabId = "source-tab";
    const sourceProviderSessionId = "source-provider-session";
    const sourceIdentity = {
      environmentId: "env-1",
      agent: "opencode" as const,
      logicalSessionKey: nativeTabLogicalSessionKey("env-1", sourceTabId),
    };
    stub.setStatus(async () => "idle");
    await harness.storage.ensureNativeAgentJobTab({
      environmentId: "env-1",
      tabId: sourceTabId,
      agent: "opencode",
      providerSessionId: sourceProviderSessionId,
      activate: false,
    });
    await service.adoptSession({ ...sourceIdentity, providerSessionId: sourceProviderSessionId });
    setActivity(service, "opencode", sourceTabId, sourceProviderSessionId, "idle");
    if (selection === "stored controls") {
      // The user picked a model that is not first in the catalogue.
      await service.updateProjectionControls({
        ...sourceIdentity,
        update: { modelId: "opencode-go/deepseek-v4.1-flash", reasoningId: "high" },
      });
    } else {
      const source = await harness.storage.getNativeAgentSession(
        nativeAgentSessionStorageKey(
          sourceIdentity.environmentId,
          sourceIdentity.agent,
          sourceIdentity.logicalSessionKey,
        ),
      );
      expect(source).not.toBeNull();
      expect(source?.controls).toBeUndefined();
      expect((await service.getProjection(sourceIdentity))?.composer).toMatchObject({
        selectedModelId: "opencode-go/deepseek-v4.1-flash",
        selectedReasoningId: "high",
      });
    }
    const forked = await harness.call<{ tabId: string }>(
      "session.fork",
      {
        sessionId: encodePublicSessionId("env-1", sourceTabId),
        ...(messageId ? { messageId } : {}),
      },
      { requestId: "fork-1" },
    );
    if (!forked.ok) throw new Error(`fork failed: ${forked.error.message}`);
    expect(forkSession).toHaveBeenCalledTimes(1);
    expect(forkSession).toHaveBeenCalledWith(sourceProviderSessionId, messageId);
    const identity = {
      environmentId: "env-1",
      agent: "opencode" as const,
      logicalSessionKey: nativeTabLogicalSessionKey("env-1", forked.result.tabId),
    };
    const stored = await harness.storage.getNativeAgentSession(
      nativeAgentSessionStorageKey(
        identity.environmentId,
        identity.agent,
        identity.logicalSessionKey,
      ),
    );
    expect(stored?.providerSessionId).toBe("fork-provider-session");
    expect(stored?.controls).toMatchObject({
      modelId: "opencode-go/deepseek-v4.1-flash",
      reasoningId: "high",
    });
    expect(stub.sends).toHaveLength(0);
    expect((await service.getProjection(identity))?.composer).toMatchObject({
      selectedModelId: "opencode-go/deepseek-v4.1-flash",
      selectedReasoningId: "high",
    });
  });
});
