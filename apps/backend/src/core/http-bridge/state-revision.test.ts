import { describe, expect, test } from "bun:test";
import type { BridgeConnection } from "../agent-provider-contract.js";
import { resolveUnattendedReviewerInteractions } from "../agent-branch-runner.js";
import {
  observePipelinePass,
  observeUnattendedSession,
} from "../build-pipeline/pass-observation.js";
import { HttpBridgeProvider } from "./provider.js";
import {
  HttpBridgeStateReads,
  STATE_BODY_CACHE_ENTRY_MAX_BYTES,
  STATE_BODY_CACHE_MAX_BYTES,
} from "./state-revision.js";

/**
 * A bridge serving the state route and its side routes, with the state
 * revision contract (push-events.md, design D7) when `revisions` is on.
 */
function fakeBridge(agent: "codex" | "claude" | "pi", options: { revisions: boolean }) {
  const requests: string[] = [];
  const state = {
    revision: 1,
    composerRevision: 1,
    status: { status: "idle", phase: "idle", title: "One" } as Record<string, unknown>,
    approvals: [] as unknown[],
    queue: { items: [] as unknown[] },
    queueUnavailable: false,
    config: { model: "gpt", mode: "build" },
    malformedUnchanged: false,
    beforeState: undefined as (() => Promise<void>) | undefined,
    onSideSample: undefined as (() => void) | undefined,
    malformedApprovals: false,
    decisions: [] as Array<{ id: string; body: string }>,
  };
  const composer = { models: [{ id: "m1", label: "M1" }], modes: [], selectedModelId: "m1" };
  const statePath = agent === "claude" ? "/session/s1" : "/session/s1/status";
  const fetchImpl = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    requests.push(
      `${init.method && init.method !== "GET" ? `${init.method} ` : ""}${url.pathname}${url.search}`,
    );
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
    if (url.pathname === statePath) {
      if (state.beforeState) await state.beforeState();
      if (state.malformedUnchanged) return json({ unchanged: true, stateRevision: "gen:99" });
      const stateRevision = `gen:${state.revision}`;
      if (!options.revisions) return json(state.status);
      if (url.searchParams.get("knownStateRevision") === stateRevision) {
        return json({ unchanged: true, stateRevision });
      }
      const composerRevision = `cgen:${state.composerRevision}`;
      const composerKnown = url.searchParams.get("knownComposerRevision") === composerRevision;
      return json({
        ...state.status,
        stateRevision,
        ...(agent === "pi" ? { composerRevision, ...(composerKnown ? {} : { composer }) } : {}),
      });
    }
    if (url.pathname === "/session/s1/config") {
      const response = json(state.config);
      state.onSideSample?.();
      return response;
    }
    if (url.pathname === "/session/s1/queue") {
      const response = state.queueUnavailable
        ? new Response(null, { status: 503 })
        : json(state.queue);
      state.onSideSample?.();
      return response;
    }
    const answered = /^\/session\/s1\/approvals\/([^/]+)$/.exec(url.pathname);
    if (answered && init.method === "POST") {
      state.decisions.push({ id: decodeURIComponent(answered[1]!), body: String(init.body) });
      state.approvals = state.approvals.filter(
        (approval) => (approval as { approvalId?: string }).approvalId !== answered[1],
      );
      state.revision += 1;
      return json({ status: "resolved" });
    }
    if (url.pathname === "/session/s1/approvals")
      return json(state.malformedApprovals ? {} : { approvals: state.approvals });
    if (url.pathname === "/session/s1/interactions") return json({ interactions: [] });
    if (url.pathname === "/session/s1/questions") return json({ questions: [] });
    if (url.pathname === "/session/s1/plan-approvals") return json({ approvals: [] });
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  const connection: BridgeConnection = {
    agent,
    baseUrl: "http://bridge.invalid",
    authToken: "token",
  };
  const provider = new HttpBridgeProvider(connection, fetchImpl);
  /** One round of the progressive state read: the state and the pending interactions. */
  const round = async () => {
    requests.length = 0;
    const [snapshot, interactions] = await Promise.all([
      provider.sessionStateSnapshot("s1"),
      provider.interactions.listPendingInteractions("s1"),
    ]);
    return {
      snapshot,
      interactions,
      requests: requests.filter((path) => !path.endsWith("/runtime-health")).sort(),
    };
  };
  /**
   * One build-pipeline pass's reads (`observePipelinePass`): the interaction
   * snapshot, denying what it lists as the unattended policy would, and the
   * status beside it.
   */
  const pass = async () => {
    requests.length = 0;
    const seen: string[] = [];
    const result = await observePipelinePass({
      provider,
      sessionId: "s1",
      enforcePendingInteraction: async () => {
        const snapshot = await provider.interactions.listPendingInteractions("s1");
        for (const request of snapshot.requests) {
          seen.push(request.id);
          await provider.interactions.resolveInteraction("s1", request.id, {
            version: 1,
            interactionId: request.id,
            sessionId: "s1",
            action: "deny",
            resolvedAt: Date.now(),
          });
        }
        return snapshot.requests.length > 0;
      },
    });
    return { result, seen, requests: requests.filter((path) => !path.endsWith("/runtime-health")) };
  };
  /**
   * One unattended reviewer poll (`observeUnattendedSession`, efficiency item
   * 2011): the reviewer's own answering of what the session is parked on,
   * then the status.
   */
  const reviewerPoll = async () => {
    requests.length = 0;
    const status = await observeUnattendedSession({
      provider,
      sessionId: "s1",
      answerInteractions: () =>
        resolveUnattendedReviewerInteractions(provider, "s1", async () => {}),
    });
    return { status, requests: requests.filter((path) => !path.endsWith("/runtime-health")) };
  };
  return { provider, state, round, pass, reviewerPoll, composer, requests };
}

function approval(id: string) {
  return {
    approvalId: id,
    threadId: "t1",
    kind: "command",
    command: "ls",
    cwd: "/w",
    requestedAt: 1,
    expiresAt: Date.now() + 60_000,
    actionable: true,
  };
}

describe("HttpBridgeStateReads", () => {
  test("a quiet Codex round is one small unchanged request; a moved revision reads the side routes", async () => {
    const bridge = fakeBridge("codex", { revisions: true });
    const first = await bridge.round();
    expect(first.requests).toEqual([
      "/session/s1/approvals",
      "/session/s1/config",
      "/session/s1/config",
      "/session/s1/interactions",
      "/session/s1/status",
      "/session/s1/status?knownStateRevision=gen%3A1",
    ]);

    await bridge.round(); // Prime the side cache after revision support is known.
    const quiet = await bridge.round();
    expect(quiet.requests).toEqual(["/session/s1/status?knownStateRevision=gen%3A1"]);
    // The reused body maps to the same snapshot.
    expect(quiet.snapshot).toEqual(first.snapshot);
    expect(quiet.interactions.requests).toEqual(first.interactions.requests);

    bridge.state.revision = 2;
    bridge.state.status = { ...bridge.state.status, title: "Two" };
    bridge.state.approvals = [
      {
        approvalId: "a1",
        threadId: "t1",
        kind: "command",
        command: "ls",
        cwd: "/w",
        requestedAt: 1,
        expiresAt: Date.now() + 60_000,
        actionable: true,
      },
    ];
    const moved = await bridge.round();
    expect(moved.requests).toEqual([
      "/session/s1/approvals",
      "/session/s1/config",
      "/session/s1/interactions",
      "/session/s1/status?knownStateRevision=gen%3A1",
      "/session/s1/status?knownStateRevision=gen%3A2",
    ]);
    expect(moved.snapshot).toMatchObject({ title: "Two" });
    expect(bridge.provider.stateReadMetrics()).toMatchObject({
      reads: 6,
      unchanged: 2,
      sideRoutesSkipped: 1,
    });
  });

  test("Claude's side routes are skipped while the revision stands", async () => {
    const bridge = fakeBridge("claude", { revisions: true });
    await bridge.round();
    await bridge.round(); // Prime the side cache after revision support is known.
    const quiet = await bridge.round();
    expect(quiet.requests).toEqual(["/session/s1?knownStateRevision=gen%3A1"]);
  });

  test("a bridge without revisions is read in full every round, with no query", async () => {
    const bridge = fakeBridge("codex", { revisions: false });
    await bridge.round();
    const again = await bridge.round();
    expect(again.requests).toEqual([
      "/session/s1/approvals",
      "/session/s1/config",
      "/session/s1/interactions",
      "/session/s1/status",
    ]);
  });

  test("retries Pi's unavailable queue even when its state revision stays the same", async () => {
    const bridge = fakeBridge("pi", { revisions: true });
    bridge.state.queue.items = [{ id: "waiting-1" }];
    bridge.state.queueUnavailable = true;
    expect((await bridge.round()).snapshot).not.toHaveProperty("providerQueue");

    bridge.state.queueUnavailable = false;
    const recovered = await bridge.round();
    expect(recovered.requests).toContain("/session/s1/queue");
    expect(recovered.snapshot).toMatchObject({ providerQueue: bridge.state.queue });
    expect((await bridge.round()).requests).not.toContain("/session/s1/queue");
  });

  test.each(["codex", "pi"] as const)(
    "discards cold speculative side data for %s",
    async (agent) => {
      const bridge = fakeBridge(agent, { revisions: true });
      const held = Promise.withResolvers<void>();
      const sideSampled = Promise.withResolvers<void>();
      bridge.state.beforeState = () => held.promise;
      bridge.state.onSideSample = sideSampled.resolve;
      const first = bridge.provider.sessionStateSnapshot("s1");
      await sideSampled.promise;
      bridge.state.revision += 1;
      bridge.state.queue.items = [{ id: "new" }];
      bridge.state.config.model = "new";
      bridge.state.beforeState = undefined;
      held.resolve();
      const current = await first;
      if (agent === "pi")
        expect(current).toMatchObject({ providerQueue: { items: [{ id: "new" }] } });
      else expect(current).toMatchObject({ controls: { modelId: "new" } });
      expect(await bridge.provider.sessionStateSnapshot("s1")).toEqual(current);
    },
  );

  test("does not cache side responses if the revision moves after sampling", async () => {
    const bridge = fakeBridge("codex", { revisions: true });
    await bridge.round();
    bridge.state.revision = 2;
    bridge.state.config.model = "intermediate";
    bridge.state.onSideSample = () => {
      bridge.state.onSideSample = undefined;
      bridge.state.revision = 3;
      bridge.state.config.model = "final";
    };
    await bridge.round();
    const refreshed = await bridge.round();
    expect(refreshed.requests).toContain("/session/s1/config");
    expect(refreshed.snapshot).toMatchObject({ controls: { modelId: "final" } });
    expect((await bridge.round()).requests).toEqual([
      "/session/s1/status?knownStateRevision=gen%3A3",
    ]);
  });

  test("does not cache malformed approvals under a current revision", async () => {
    const bridge = fakeBridge("codex", { revisions: true });
    bridge.state.malformedApprovals = true;
    await expect(bridge.round()).rejects.toThrow("malformed interaction snapshot");
    bridge.state.malformedApprovals = false;
    bridge.state.approvals = [
      {
        approvalId: "approval",
        threadId: "t1",
        kind: "command",
        command: "ls",
        cwd: "/w",
        requestedAt: 1,
        expiresAt: Date.now() + 60_000,
        actionable: true,
      },
    ];
    const recovered = await bridge.round();
    expect(recovered.requests).toContain("/session/s1/approvals");
    expect(recovered.interactions.requests).toHaveLength(1);
  });

  test("Pi's composer is sent only when its own revision moved", async () => {
    const bridge = fakeBridge("pi", { revisions: true });
    const first = await bridge.round();
    expect(first.snapshot).toMatchObject({ composer: bridge.composer });

    // The state moved, the composer did not: the bridge leaves it out.
    bridge.state.revision = 2;
    bridge.state.status = { ...bridge.state.status, title: "Two" };
    const moved = await bridge.round();
    expect(moved.requests).toContain(
      "/session/s1/status?knownStateRevision=gen%3A1&knownComposerRevision=cgen%3A1",
    );
    expect(moved.snapshot).toMatchObject({ title: "Two", composer: bridge.composer });
    expect(bridge.provider.stateReadMetrics().composerReused).toBe(1);

    const quiet = await bridge.round();
    expect(quiet.requests).toEqual([
      "/session/s1/status?knownStateRevision=gen%3A2&knownComposerRevision=cgen%3A1",
    ]);
    expect(quiet.snapshot).toEqual(moved.snapshot);
  });
});

describe("HttpBridgeStateReads: build-pipeline passes (efficiency item 2005, L-1)", () => {
  test.each(["claude", "codex"] as const)(
    "a %s pass over an unchanged session is one conditional request",
    async (agent) => {
      const bridge = fakeBridge(agent, { revisions: true });
      bridge.state.status = { status: "running", phase: "running", title: "One" };
      await bridge.pass(); // Discover revision support without blocking interaction reads.
      const first = await bridge.pass();
      expect(first.result).toMatchObject({ handled: false, status: { status: "running" } });
      const statePath = agent === "claude" ? "/session/s1" : "/session/s1/status";
      for (let index = 0; index < 3; index += 1) {
        const quiet = await bridge.pass();
        expect(quiet.requests).toEqual([`${statePath}?knownStateRevision=gen%3A1`]);
        expect(quiet.result).toEqual(first.result);
      }
      expect(bridge.provider.stateReadMetrics()).toMatchObject({
        bodyUnchanged: 4,
        sideRoutesSkipped: 3,
      });
    },
  );

  test.each(["claude", "codex"] as const)(
    "a %s bridge without revisions gets full side-route reads every pass, as before",
    async (agent) => {
      const bridge = fakeBridge(agent, { revisions: false });
      await bridge.pass();
      const again = await bridge.pass();
      expect(again.requests.sort()).toEqual(
        agent === "claude"
          ? [
              "/session/s1",
              "/session/s1/interactions",
              "/session/s1/plan-approvals",
              "/session/s1/questions",
            ]
          : ["/session/s1/approvals", "/session/s1/interactions", "/session/s1/status"],
      );
      expect(again.requests.some((path) => path.includes("knownStateRevision"))).toBe(false);
    },
  );

  test("a legacy bridge pass that handles an approval skips the unused status read", async () => {
    const bridge = fakeBridge("codex", { revisions: false });
    await bridge.pass();
    bridge.state.approvals = [approval("legacy-approval")];
    const pass = await bridge.pass();
    expect(pass.result).toEqual({ handled: true });
    expect(pass.requests).not.toContain("/session/s1/status");
    expect(bridge.state.decisions).toHaveLength(1);
  });

  test.each(["claude", "codex"] as const)(
    "interaction-only %s polls never hit a tab-facing state route after revisions are known",
    async (agent) => {
      const bridge = fakeBridge(agent, { revisions: true });
      await bridge.pass();
      await bridge.pass();
      bridge.requests.length = 0;
      await bridge.provider.interactions.listPendingInteractions("s1");
      expect(bridge.requests.sort()).toEqual(
        agent === "claude"
          ? ["/session/s1/interactions", "/session/s1/plan-approvals", "/session/s1/questions"]
          : ["/session/s1/approvals", "/session/s1/interactions"],
      );
    },
  );

  test("fresh observation does not join or wait for the old HTTP status request", async () => {
    const bridge = fakeBridge("codex", { revisions: true });
    await bridge.pass();
    const held = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    bridge.state.beforeState = () => {
      entered.resolve();
      return held.promise;
    };
    const original = bridge.provider.observeSession("s1");
    try {
      await entered.promise;
      bridge.state.beforeState = undefined;
      bridge.state.status = { status: "idle" };
      expect(await bridge.provider.observeSession("s1", { fresh: true })).toMatchObject({
        status: "idle",
      });
    } finally {
      held.resolve();
      await original;
    }
  });

  test("a moving session costs no more requests than before the gate", async () => {
    const bridge = fakeBridge("codex", { revisions: true });
    await bridge.pass();
    bridge.state.revision += 1;
    bridge.state.status = { ...bridge.state.status, title: "Two" };
    const moved = await bridge.pass();
    // The status read the pass always made, and the two side routes.
    expect(moved.requests.sort()).toEqual([
      "/session/s1/approvals",
      "/session/s1/interactions",
      "/session/s1/status?knownStateRevision=gen%3A1",
    ]);
  });

  test("an approval raised between two passes is seen and denied by the next one, within its budget", async () => {
    const bridge = fakeBridge("codex", { revisions: true });
    bridge.state.status = { status: "running", phase: "running", title: "One" };
    await bridge.pass();
    await bridge.pass(); // Establish the side cache after the cold pass.
    expect((await bridge.pass()).requests).toEqual([
      "/session/s1/status?knownStateRevision=gen%3A1",
    ]);

    // The bridge raises an approval: its state revision moves with it.
    bridge.state.approvals = [approval("approval-1")];
    bridge.state.revision += 1;
    const started = performance.now();
    const raised = await bridge.pass();
    const elapsed = performance.now() - started;
    expect(raised.result).toEqual({ handled: true });
    expect(raised.seen).toHaveLength(1);
    expect(raised.requests).toContain("/session/s1/approvals");
    expect(bridge.state.decisions).toEqual([
      { id: "approval-1", body: expect.stringContaining('"decision":"deny"') },
    ]);
    // One pass, well inside the pipeline's 2 s approval budget (its 1.5 s
    // cadence plus this pass).
    expect(elapsed).toBeLessThan(2_000);

    // The answer moved the revision again; the next pass reads it once more,
    // then settles back to one request.
    const after = await bridge.pass();
    expect(after.seen).toEqual([]);
    expect(after.result).toMatchObject({ handled: false });
    expect((await bridge.pass()).requests).toEqual([
      `/session/s1/status?knownStateRevision=gen%3A${bridge.state.revision}`,
    ]);
  });

  test("a mismatched conditional reply retries once, then interactions use the side routes", async () => {
    const bridge = fakeBridge("codex", { revisions: true });
    await bridge.pass();
    bridge.state.approvals = [approval("approval-1")];
    bridge.state.malformedUnchanged = true;
    const pass = await bridge.pass();
    expect(pass.result).toEqual({ handled: true });
    expect(pass.seen).toHaveLength(1);
    expect(pass.requests.filter((path) => path.startsWith("/session/s1/status"))).toEqual([
      "/session/s1/status?knownStateRevision=gen%3A1",
      "/session/s1/status",
    ]);
  });

  test("a pass and a client round on one provider share the gate without losing a change", async () => {
    const bridge = fakeBridge("codex", { revisions: true });
    await bridge.round();
    await bridge.pass();
    bridge.state.approvals = [approval("approval-2")];
    bridge.state.revision += 1;
    const round = await bridge.round();
    expect(round.interactions.requests).toHaveLength(1);
    const pass = await bridge.pass();
    expect(pass.seen).toHaveLength(1);
  });

  test("a failed status read reaches the pass as the read's own failure", async () => {
    const bridge = fakeBridge("claude", { revisions: true });
    await bridge.pass();
    bridge.state.beforeState = async () => {
      throw new TypeError("connection reset");
    };
    await expect(bridge.pass()).rejects.toThrow();
  });
});

describe("HttpBridgeStateReads: unattended reviewer polls (efficiency item 2011)", () => {
  test.each(["claude", "codex"] as const)(
    "a %s reviewer poll over an unchanged session is one conditional request and no side route",
    async (agent) => {
      const bridge = fakeBridge(agent, { revisions: true });
      bridge.state.status = { status: "running", phase: "running", title: "One" };
      await bridge.reviewerPoll(); // Discover revision support.
      await bridge.reviewerPoll(); // Establish the side cache.
      const statePath = agent === "claude" ? "/session/s1" : "/session/s1/status";
      for (let index = 0; index < 3; index += 1) {
        const quiet = await bridge.reviewerPoll();
        expect(quiet.requests).toEqual([`${statePath}?knownStateRevision=gen%3A1`]);
        expect(quiet.status).toMatchObject({ status: "running" });
      }
    },
  );

  test.each(["claude", "codex"] as const)(
    "a %s bridge without revisions keeps the full read every poll",
    async (agent) => {
      const bridge = fakeBridge(agent, { revisions: false });
      await bridge.reviewerPoll();
      const again = await bridge.reviewerPoll();
      expect(again.requests.sort()).toEqual(
        agent === "claude"
          ? [
              "/session/s1",
              "/session/s1/interactions",
              "/session/s1/plan-approvals",
              "/session/s1/questions",
            ]
          : ["/session/s1/approvals", "/session/s1/interactions", "/session/s1/status"],
      );
      expect(again.requests.some((path) => path.includes("knownStateRevision"))).toBe(false);
    },
  );

  test("an approval raised between polls is denied, and the status is read again after the answer", async () => {
    const bridge = fakeBridge("codex", { revisions: true });
    bridge.state.status = { status: "running", phase: "running", title: "One" };
    await bridge.reviewerPoll();
    await bridge.reviewerPoll();

    bridge.state.approvals = [approval("approval-1")];
    bridge.state.revision += 1;
    const started = performance.now();
    const raised = await bridge.reviewerPoll();
    const elapsed = performance.now() - started;
    expect(bridge.state.decisions).toEqual([
      { id: "approval-1", body: expect.stringContaining('"decision":"deny"') },
    ]);
    const answeredAt = raised.requests.indexOf("POST /session/s1/approvals/approval-1");
    const lastStatus = raised.requests.findLastIndex((path) =>
      path.startsWith("/session/s1/status"),
    );
    expect(answeredAt).toBeGreaterThanOrEqual(0);
    // The status the poll decides on was sampled after its answer.
    expect(lastStatus).toBeGreaterThan(answeredAt);
    expect(raised.requests[lastStatus]).toBe("/session/s1/status");
    expect(raised.status).toMatchObject({ status: "running" });
    // The same budget as a pipeline pass: well inside the 2 s approval window.
    expect(elapsed).toBeLessThan(2_000);

    await bridge.reviewerPoll();
    expect((await bridge.reviewerPoll()).requests).toEqual([
      `/session/s1/status?knownStateRevision=gen%3A${bridge.state.revision}`,
    ]);
  });

  test("interaction-only reads after reviewer polls never hit the tab-facing state route", async () => {
    const bridge = fakeBridge("claude", { revisions: true });
    await bridge.reviewerPoll();
    await bridge.reviewerPoll();
    bridge.requests.length = 0;
    await bridge.provider.interactions.listPendingInteractions("s1");
    expect(bridge.requests.sort()).toEqual([
      "/session/s1/interactions",
      "/session/s1/plan-approvals",
      "/session/s1/questions",
    ]);
  });
});

describe("HttpBridgeStateReads: the body-only cache is bounded", () => {
  /** A Claude bridge with any number of sessions, each answering a body of `bytes`. */
  function sessionsBridge(bytes: number) {
    const requests: string[] = [];
    const filler = "x".repeat(bytes);
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      requests.push(url.pathname + url.search);
      const stateRevision = "gen:1";
      if (url.searchParams.get("knownStateRevision") === stateRevision) {
        return Response.json({ unchanged: true, stateRevision });
      }
      return Response.json({ status: "idle", filler, stateRevision });
    }) as typeof fetch;
    const provider = new HttpBridgeProvider(
      { agent: "claude", baseUrl: "http://bridge.invalid", authToken: "token" },
      fetchImpl,
    );
    return { provider, requests };
  }

  test("a body over the per-entry bound is read in full every time", async () => {
    const bridge = sessionsBridge(STATE_BODY_CACHE_ENTRY_MAX_BYTES + 1);
    await bridge.provider.observeSession("big");
    await bridge.provider.observeSession("big");
    expect(bridge.requests).toEqual(["/session/big", "/session/big"]);
  });

  test("an unchanged response in flight cannot restore an evicted body", async () => {
    const held = Promise.withResolvers<Response>();
    const connection = {
      agent: "claude",
      baseUrl: "http://bridge.invalid",
      authToken: "token",
    } as const;
    const requests: string[] = [];
    const filler = "x".repeat(STATE_BODY_CACHE_ENTRY_MAX_BYTES - 1024);
    const reads = new HttpBridgeStateReads("claude", connection, (async (
      input: RequestInfo | URL,
    ) => {
      const url = new URL(String(input));
      requests.push(url.pathname + url.search);
      if (url.pathname === "/session/held" && url.search) return held.promise;
      return Response.json({ stateRevision: "gen:1", filler });
    }) as typeof fetch);
    await reads.readBody("held");
    const pending = reads.readBody("held");
    try {
      const fits = Math.floor(STATE_BODY_CACHE_MAX_BYTES / STATE_BODY_CACHE_ENTRY_MAX_BYTES);
      for (let index = 0; index < fits; index += 1) await reads.readBody(`other-${index}`);
    } finally {
      held.resolve(Response.json({ unchanged: true, stateRevision: "gen:1" }));
      await pending;
    }
    await reads.readBody("held");
    expect(requests.at(-1)).toBe("/session/held");
  });

  test("the oldest bodies are dropped once the byte bound is passed", async () => {
    const bytes = STATE_BODY_CACHE_ENTRY_MAX_BYTES - 1024;
    const bridge = sessionsBridge(bytes);
    const fit = Math.floor(STATE_BODY_CACHE_MAX_BYTES / STATE_BODY_CACHE_ENTRY_MAX_BYTES);
    const sessions = Array.from({ length: fit + 4 }, (_, index) => `s${index}`);
    for (const session of sessions) await bridge.provider.observeSession(session);
    bridge.requests.length = 0;
    await bridge.provider.observeSession(sessions[0]!);
    await bridge.provider.observeSession(sessions.at(-1)!);
    expect(bridge.requests).toEqual([
      `/session/${sessions[0]}`,
      `/session/${sessions.at(-1)}?knownStateRevision=gen%3A1`,
    ]);
  });
});
