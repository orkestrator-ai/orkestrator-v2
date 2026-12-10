import { expect, test } from "bun:test";
import { observeUnattendedSession } from "../build-pipeline/pass-observation.js";
import {
  createNativeAgentProvider,
  trackRunningTurns,
  type BridgeConnection,
  type NativeAgentRuntimeProvider,
} from "./provider.js";

test("the running-turn tracker forwards observeSession's options to the provider", async () => {
  const calls: unknown[][] = [];
  const provider = {
    status: async () => "idle",
    observeSession: async (...args: unknown[]) => {
      calls.push(args);
      return { status: "running" as const };
    },
  } as unknown as NativeAgentRuntimeProvider;
  const running = trackRunningTurns(provider);

  await provider.observeSession!("session", { fresh: true });
  await provider.observeSession!("session");

  // A plain read keeps its arity; a fresh one reaches the provider intact.
  expect(calls).toEqual([["session", { fresh: true }], ["session"]]);
  expect(running()).toBe(true);
});

test("a workflow provider's post-answer read samples the bridge anew instead of joining a stale read", async () => {
  const statePath = "/session/s1/status";
  const bridge = { status: "running", revision: 1 };
  const stateReads: string[] = [];
  let hold: Promise<void> | undefined;
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.pathname !== statePath) return new Response(null, { status: 404 });
    stateReads.push(`${url.pathname}${url.search}`);
    // What the bridge held when the read arrived: a held read answers with it later.
    const sampled = { status: bridge.status, stateRevision: `gen:${bridge.revision}` };
    const gate = hold;
    if (gate) await gate;
    if (url.searchParams.get("knownStateRevision") === sampled.stateRevision) {
      return Response.json({ unchanged: true, stateRevision: sampled.stateRevision });
    }
    return Response.json(sampled);
  }) as typeof fetch;
  const connection: BridgeConnection = {
    agent: "codex",
    baseUrl: "http://bridge.invalid",
    authToken: "token",
  };
  // A pipeline provider: `refreshConnection` installs the running-turn tracker.
  const provider = createNativeAgentProvider(connection, {
    bridgeEnvironmentId: "fresh-post-answer-read",
    refreshConnection: async () => connection,
    fetch: fetchImpl,
  });
  try {
    // Learn that the bridge reports revisions, so polls start their status read early.
    expect(await provider.observeSession!("s1")).toMatchObject({ status: "running" });
    expect(provider.canJoinInteractionObservation?.()).toBe(true);

    const held = Promise.withResolvers<void>();
    hold = held.promise;
    const poll = observeUnattendedSession({
      provider,
      sessionId: "s1",
      answerInteractions: async () => {
        // The answer lets the turn finish; the read already in flight predates it.
        bridge.status = "idle";
        bridge.revision += 1;
        hold = undefined;
        return 1;
      },
    });
    const outcome = await Promise.race([
      poll,
      Bun.sleep(2_000).then(() => "joined the earlier read" as const),
    ]);
    held.resolve();
    await poll;

    expect(outcome).toMatchObject({ status: "idle" });
    // The early conditional read, then an unconditional read of its own.
    expect(stateReads).toEqual([statePath, `${statePath}?knownStateRevision=gen%3A1`, statePath]);
  } finally {
    provider.dispose?.();
  }
});
