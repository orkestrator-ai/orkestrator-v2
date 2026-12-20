import { afterEach, describe, expect, test } from "bun:test";
import {
  AGENT_INTERACTION_CONTRACT_VERSION,
  type AgentInteractionResolution,
} from "@orkestrator/protocol/agent-interactions";
import { FakeOpenCode2Server } from "./fake-server.test-support.js";
import { OpenCode2Provider } from "./provider.js";
import {
  exclusiveOpenCode2Reload,
  openCode2ReloadGateKey,
  withinOpenCode2Dispatch,
} from "./reload-gate.js";

/**
 * The always-run half of to-do 7905 (retired) tasks 2 and 3, on the fake server: the
 * provider's own bookkeeping when sessions share one server, and a steer sent
 * while the run waits on a card. What the real 2.2.6 server does with them
 * (overlapping runs, delivery order behind a card) is pinned by
 * `opencode2-concurrency.live.test.ts` and `opencode2-steer-cards.live.test.ts`.
 */

let server: FakeOpenCode2Server | undefined;
const providers: OpenCode2Provider[] = [];
afterEach(async () => {
  for (const provider of providers.splice(0)) await provider.dispose();
  server?.stop();
  server = undefined;
});

function provider(fake: FakeOpenCode2Server, client = fake.client()): OpenCode2Provider {
  const created = new OpenCode2Provider(client, { monitorEvents: false, stopSettleMs: 250 });
  providers.push(created);
  return created;
}

async function steer(
  on: OpenCode2Provider,
  sessionId: string,
  text: string,
  requestId: string,
  origin?: "user",
) {
  const run = await on.activeSteerRun(sessionId);
  expect(run.state).toBe("running");
  return on.performSessionAction(sessionId, {
    kind: "steer",
    text,
    requestId,
    expectedRunId: (run as { runId: string }).runId,
    ...(origin ? { origin } : {}),
  });
}

/** User texts of a session's history, oldest first, and where its runs ended. */
function timeline(fake: FakeOpenCode2Server, sessionId: string): string[] {
  return fake.sessions.get(sessionId)!.rows.flatMap((row) => {
    if (row.type === "user") return [`user:${String(row.text)}`];
    if (row.type === "idle") return [`idle:${String(row.outcome)}`];
    return [];
  });
}

describe("concurrent sessions on one server (to-do 7905 (retired) task 2)", () => {
  test("two providers and two sessions each settle their own turn, and a steer reaches only its session", async () => {
    server = new FakeOpenCode2Server();
    const tab = provider(server);
    const pipeline = provider(server);
    const gate = openCode2ReloadGateKey({ baseUrl: "http://fake.invalid", generation: "g1" });
    const [one, two, three] = await Promise.all([
      tab.createSession("build", "tab one"),
      tab.createSession("build", "tab two"),
      pipeline.createSession("build", "pipeline"),
    ]);
    const owner = (id: string) => (id === three ? pipeline : tab);
    const sessions = [one, two, three];
    await Promise.all(
      sessions.map((id, index) =>
        withinOpenCode2Dispatch(gate, () =>
          owner(id).send(id, `work ${index}`, { requestId: `concurrent-${index}` }),
        ),
      ),
    );
    expect(await tab.activityBatch([one, two])).toEqual(
      new Map([
        [one, "working"],
        [two, "working"],
      ]),
    );
    expect(await pipeline.status(three)).toBe("running");

    // A reload asked for while a dispatch holds the shared gate is refused.
    let release!: () => void;
    const holding = withinOpenCode2Dispatch(
      gate,
      () => new Promise<void>((resolve) => (release = resolve)),
    );
    expect(await exclusiveOpenCode2Reload(gate, async () => "reloaded")).toBe("busy");
    release();
    await holding;

    expect(
      await withinOpenCode2Dispatch(gate, () => steer(tab, one, "only one", "concurrent-steer")),
    ).toEqual({ outcome: "applied", requestId: "concurrent-steer" });

    // The runs settle in another order than they started.
    for (const id of [three, one, two]) server.finishRun(id);
    for (const [index, id] of sessions.entries()) {
      expect(await owner(id).status(id)).toBe("idle");
      expect(await owner(id).dispatchStatus(id, `concurrent-${index}`)).toBe("dispatched");
      expect(await owner(id).settleTurn(id, `concurrent-${index}`)).toBe(true);
    }
    expect(await tab.steerStatus(one, "concurrent-steer")).toBe("dispatched");
    expect(await tab.steerStatus(two, "concurrent-steer")).toBe("unknown");
    expect(await pipeline.steerStatus(three, "concurrent-steer")).toBe("unknown");
    expect(timeline(server, one)).toEqual(["user:work 0", "user:only one", "idle:succeeded"]);
    expect(timeline(server, two)).toEqual(["user:work 1", "idle:succeeded"]);
    expect(timeline(server, three)).toEqual(["user:work 2", "idle:succeeded"]);
  });
});

function resolution(
  sessionId: string,
  interactionId: string,
  action: AgentInteractionResolution["action"],
): AgentInteractionResolution {
  return {
    version: AGENT_INTERACTION_CONTRACT_VERSION,
    interactionId,
    sessionId,
    action,
    // Allowing a permission answers it with no questions.
    ...(action === "answer"
      ? {
          answer: {
            version: AGENT_INTERACTION_CONTRACT_VERSION,
            interactionId,
            sessionId,
            answers: [],
          },
        }
      : {}),
    resolvedAt: Date.now() + 1_000,
  };
}

describe("a steer sent while a card is parked (to-do 7905 (retired) task 3)", () => {
  for (const decision of ["allowed"] as const) {
    test(`waits behind a permission card and joins the same run once it is ${decision}`, async () => {
      server = new FakeOpenCode2Server();
      const p = provider(server);
      const id = await p.createSession("build", "card");
      await p.send(id, "run a command", { requestId: "card-turn" });
      server.sessions.get(id)!.permissions.push({
        id: "per_1",
        sessionID: id,
        action: "shell",
        resources: ["echo parked"],
      });
      expect(await p.activity(id)).toBe("waiting");
      const [card] = (await p.interactions.listPendingInteractions(id)).requests;
      expect(card?.kind).toBe("permission");

      expect(await steer(p, id, "behind the card", "card-steer")).toEqual({
        outcome: "applied",
        requestId: "card-steer",
      });
      expect(await p.steerStatus(id, "card-steer")).toBe("dispatched");
      // Held in the inbox; the card is still the run's pending request.
      expect(server.sessions.get(id)!.inbox).toHaveLength(1);
      expect((await p.interactions.listPendingInteractions(id)).requests.map((r) => r.id)).toEqual([
        card!.id,
      ]);
      expect(await p.activity(id)).toBe("waiting");

      expect(
        (
          await p.interactions.resolveInteraction(
            id,
            card!.id,
            resolution(id, card!.id, decision === "allowed" ? "answer" : "deny"),
          )
        ).result,
      ).toBe("applied");
      expect(server.sessions.get(id)!.replies).toEqual([
        { kind: "permission", id: "per_1", decision: decision === "allowed" ? "once" : "reject" },
      ]);
      expect(await p.activity(id)).toBe("working");
      server.stepBoundary(id);
      expect(server.sessions.get(id)!.inbox).toEqual([]);
      server.finishRun(id);
      expect(await p.status(id)).toBe("idle");
      expect(timeline(server, id)).toEqual([
        "user:run a command",
        "user:behind the card",
        "idle:succeeded",
      ]);
      expect(await p.settleTurn(id, "card-steer")).toBe(true);
    });
  }

  // 2.5.0 (anomalyco/opencode#68079): declining a permission ends the run as a
  // user stop, so the held steer follows the stop rule (to-do 8100 (retired)).
  test("a declined permission stops the run and withdraws the user's held steer", async () => {
    server = new FakeOpenCode2Server();
    const p = provider(server);
    const id = await p.createSession("build", "card-decline");
    await p.send(id, "run a command", { requestId: "decline-turn" });
    parkOnCard(server, id);
    const [card] = (await p.interactions.listPendingInteractions(id)).requests;
    expect(await steer(p, id, "held", "decline-steer", "user")).toMatchObject({
      outcome: "applied",
    });
    expect(
      (await p.interactions.resolveInteraction(id, card!.id, resolution(id, card!.id, "deny")))
        .result,
    ).toBe("applied");
    expect(server.sessions.get(id)!.replies).toEqual([
      { kind: "permission", id: "per_1", decision: "reject" },
    ]);
    expect(await p.activity(id)).toBe("idle");
    expect(server.sessions.get(id)!.inbox).toEqual([]);
    expect(server.withdrawals).toHaveLength(1);
    expect(await p.steerStatus(id, "decline-steer")).toBe("absent");

    await p.send(id, "the next prompt", { requestId: "after-decline" });
    server.finishRun(id);
    expect(timeline(server, id)).toEqual([
      "user:run a command",
      "idle:interrupted",
      "user:the next prompt",
      "idle:succeeded",
    ]);
  });

  test("a declined permission keeps a mail steer, which the next run delivers first", async () => {
    server = new FakeOpenCode2Server();
    const p = provider(server);
    const id = await p.createSession("build", "card-decline-mail");
    await p.send(id, "run a command", { requestId: "decline-turn" });
    parkOnCard(server, id);
    const [card] = (await p.interactions.listPendingInteractions(id)).requests;
    expect(await steer(p, id, "mail", "decline-mail")).toMatchObject({ outcome: "applied" });
    expect(
      (await p.interactions.resolveInteraction(id, card!.id, resolution(id, card!.id, "deny")))
        .result,
    ).toBe("applied");
    expect(server.sessions.get(id)!.inbox).toHaveLength(1);
    expect(server.withdrawals).toEqual([]);
    expect(await p.steerStatus(id, "decline-mail")).toBe("dispatched");

    await p.send(id, "the next prompt", { requestId: "after-decline" });
    server.finishRun(id);
    expect(timeline(server, id)).toEqual([
      "user:run a command",
      "idle:interrupted",
      "user:mail",
      "user:the next prompt",
      "idle:succeeded",
    ]);
  });

  test("a prompt submitted during a decline waits for user-steer withdrawal", async () => {
    server = new FakeOpenCode2Server();
    const client = server.client({ inProcess: true });
    const p = provider(server, client);
    const id = await p.createSession("build", "overlapping-decline");
    await p.send(id, "run a command", { requestId: "decline-turn" });
    parkOnCard(server, id);
    const [card] = (await p.interactions.listPendingInteractions(id)).requests;
    await steer(p, id, "held user steer", "decline-steer", "user");
    await steer(p, id, "held mail", "decline-mail");

    const stopped = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const replyPermission = client.replyPermission.bind(client);
    client.replyPermission = async (...args) => {
      await replyPermission(...args);
      stopped.resolve();
      await release.promise;
    };
    const deny = p.interactions.resolveInteraction(id, card!.id, resolution(id, card!.id, "deny"));
    await Promise.race([stopped.promise, deny]);
    const next = p.send(id, "the next prompt", { requestId: "after-decline" });
    try {
      // All fake HTTP calls are in-process. Give a dispatch without the lock
      // time to reach the fake while the denial response is still paused.
      await Promise.race([next, Bun.sleep(0)]);
      expect(timeline(server, id)).toEqual(["user:run a command", "idle:interrupted"]);
    } finally {
      release.resolve();
      await Promise.all([deny, next]);
    }
    expect((await deny).result).toBe("applied");
    expect(timeline(server, id)).toEqual([
      "user:run a command",
      "idle:interrupted",
      "user:held mail",
      "user:the next prompt",
    ]);
  });

  test("failed denial read-back and withdrawal leave cleanup to be retried before dispatch", async () => {
    server = new FakeOpenCode2Server();
    const client = server.client();
    const p = provider(server, client);
    const id = await p.createSession("build", "unreadable-decline");
    await p.send(id, "run a command", { requestId: "decline-turn" });
    parkOnCard(server, id);
    const [card] = (await p.interactions.listPendingInteractions(id)).requests;
    await steer(p, id, "held user steer", "decline-steer", "user");

    const replyPermission = client.replyPermission.bind(client);
    const listForms = client.listForms.bind(client);
    client.replyPermission = async (...args) => {
      await replyPermission(...args);
      client.listForms = async () => {
        client.listForms = listForms;
        throw new Error("temporary forms outage");
      };
    };
    server.failNextWithdraw = 500;
    const deny = () =>
      p.interactions.resolveInteraction(id, card!.id, resolution(id, card!.id, "deny"));
    expect((await deny()).result).toBe("provider-unavailable");
    expect((await deny()).result).toBe("stale");
    expect(server.sessions.get(id)!.inbox).toHaveLength(1);

    server.failNextWithdraw = 500;
    await expect(p.send(id, "the next prompt", { requestId: "after-decline" })).rejects.toThrow(
      "OpenCode is still withdrawing a declined turn's steers",
    );
    expect(timeline(server, id)).toEqual(["user:run a command", "idle:interrupted"]);
    await p.send(id, "the next prompt", { requestId: "after-decline" });
    expect(await p.steerStatus(id, "decline-steer")).toBe("absent");
    expect(timeline(server, id)).toEqual([
      "user:run a command",
      "idle:interrupted",
      "user:the next prompt",
    ]);
  });

  function parkOnCard(fake: FakeOpenCode2Server, id: string) {
    fake.sessions.get(id)!.permissions.push({
      id: "per_1",
      sessionID: id,
      action: "shell",
      resources: ["echo parked"],
    });
  }

  test("a stop withdraws the user's held steer, so the next prompt runs alone (to-do 8100 (retired))", async () => {
    server = new FakeOpenCode2Server();
    const p = provider(server);
    const id = await p.createSession("build", "card-stop");
    await p.send(id, "run a command", { requestId: "stop-turn" });
    parkOnCard(server, id);
    expect(await steer(p, id, "held", "stop-steer", "user")).toMatchObject({ outcome: "applied" });
    expect(server.sessions.get(id)!.inbox).toHaveLength(1);
    await p.abort(id);
    expect((await p.interactions.listPendingInteractions(id)).requests).toEqual([]);
    expect(await p.activity(id)).toBe("idle");
    expect(server.sessions.get(id)!.inbox).toEqual([]);
    expect(server.withdrawals).toHaveLength(1);
    // Positive evidence it was removed, so the backend never reports it delivered.
    expect(await p.steerStatus(id, "stop-steer")).toBe("absent");
    expect(timeline(server, id)).toEqual(["user:run a command", "idle:interrupted"]);

    await p.send(id, "the next prompt", { requestId: "after-stop" });
    server.finishRun(id);
    expect(timeline(server, id)).toEqual([
      "user:run a command",
      "idle:interrupted",
      "user:the next prompt",
      "idle:succeeded",
    ]);
  });

  test("a stop keeps a mail or queued steer, which the next run delivers first", async () => {
    server = new FakeOpenCode2Server();
    const p = provider(server);
    const id = await p.createSession("build", "card-stop-mail");
    await p.send(id, "run a command", { requestId: "stop-turn" });
    parkOnCard(server, id);
    expect(await steer(p, id, "mail", "mail-steer")).toMatchObject({ outcome: "applied" });
    await p.abort(id);
    expect(server.sessions.get(id)!.inbox).toHaveLength(1);
    expect(server.withdrawals).toEqual([]);
    expect(await p.steerStatus(id, "mail-steer")).toBe("dispatched");

    await p.send(id, "the next prompt", { requestId: "after-stop" });
    server.finishRun(id);
    expect(timeline(server, id)).toEqual([
      "user:run a command",
      "idle:interrupted",
      "user:mail",
      "user:the next prompt",
      "idle:succeeded",
    ]);
  });

  test("a withdraw that fails leaves the steer as 2.2.6 does and still stops the turn", async () => {
    server = new FakeOpenCode2Server();
    const p = provider(server);
    const id = await p.createSession("build", "card-stop-fail");
    await p.send(id, "run a command", { requestId: "stop-turn" });
    parkOnCard(server, id);
    await steer(p, id, "held", "stop-steer", "user");
    server.failNextWithdraw = 500;
    await p.abort(id);
    expect(await p.activity(id)).toBe("idle");
    expect((await p.interactions.listPendingInteractions(id)).requests).toEqual([]);
    expect(server.sessions.get(id)!.inbox).toHaveLength(1);
    // Still in the inbox, so still withdrawable: not yet delivered.
    expect(await p.steerStatus(id, "stop-steer")).toBe("unknown");
    // The next run takes it, and only then is it delivered.
    await p.send(id, "the next prompt", { requestId: "after-stop" });
    server.finishRun(id);
    expect(await p.steerStatus(id, "stop-steer")).toBe("dispatched");
  });
});

describe("the run a view shows (to-do 8107 (retired))", () => {
  for (const read of ["sessionState", "interactiveState"] as const) {
    test(`a run that ends while ${read} is read is not the run its snapshot names`, async () => {
      server = new FakeOpenCode2Server();
      const p = provider(server);
      const id = await p.createSession("build", `boundary-${read}`);
      await p.send(id, "first", { requestId: "edge-1" });

      // The first run settles after the snapshot read the status, before it
      // read the session, so the snapshot still shows the first run running.
      let armed = true;
      server.onRequest = (method, path) => {
        if (armed && method === "GET" && path === `/api/session/${id}`) {
          armed = false;
          server!.finishRun(id);
        }
      };
      const stale = await p[read](id);
      server.onRequest = undefined;
      expect(armed).toBe(false);
      expect(stale.status).toBe("running");
      expect(stale.turnRunId).toBeString();

      await p.send(id, "second", { requestId: "edge-2" });
      const current = await p.activeSteerRun(id);
      expect(current.state).toBe("running");
      expect(current).not.toEqual({ state: "running", runId: stale.turnRunId! });

      // A steer written from the stale view cannot join the second run.
      expect(
        await p.performSessionAction(id, {
          kind: "steer",
          text: "for the first",
          requestId: `edge-steer-${read}`,
          expectedRunId: stale.turnRunId!,
        }),
      ).toEqual({ outcome: "mismatch" });
      server.finishRun(id);
      expect(timeline(server, id)).toEqual([
        "user:first",
        "idle:succeeded",
        "user:second",
        "idle:succeeded",
      ]);
    });
  }

  test("the state snapshot names the same run the steer check does, and a new one after a turn ends", async () => {
    server = new FakeOpenCode2Server();
    const p = provider(server);
    const id = await p.createSession("build", "bound");
    expect((await p.sessionState(id)).turnRunId).toBeUndefined();

    await p.send(id, "first", { requestId: "bound-1" });
    const first = await p.sessionState(id);
    const firstRun = await p.activeSteerRun(id);
    expect(firstRun).toEqual({ state: "running", runId: first.turnRunId! });

    // Parked on a card the run is still the same one, and still named.
    server.sessions.get(id)!.permissions.push({
      id: "per_1",
      sessionID: id,
      action: "shell",
      resources: ["echo parked"],
    });
    expect((await p.sessionState(id)).turnRunId).toBe(first.turnRunId);
    server.sessions.get(id)!.permissions = [];

    server.finishRun(id);
    expect((await p.sessionState(id)).turnRunId).toBeUndefined();
    await p.send(id, "second", { requestId: "bound-2" });
    const second = await p.sessionState(id);
    expect(second.turnRunId).toBeString();
    expect(second.turnRunId).not.toBe(first.turnRunId);

    // A steer written for the first run is refused as a miss, never delivered.
    expect(
      await p.performSessionAction(id, {
        kind: "steer",
        text: "for the first",
        requestId: "late-steer",
        expectedRunId: first.turnRunId!,
      }),
    ).toEqual({ outcome: "mismatch" });
    server.finishRun(id);
    expect(timeline(server, id)).toEqual([
      "user:first",
      "idle:succeeded",
      "user:second",
      "idle:succeeded",
    ]);
  });
});
