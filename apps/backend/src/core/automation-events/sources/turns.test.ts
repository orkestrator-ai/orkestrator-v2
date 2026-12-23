import { afterEach, describe, expect, test } from "bun:test";
import type { PersistedPromptQueue } from "../../models.js";
import { nativePromptQueueKey } from "../../public-api/index.js";
import { ended, environment, Machine, session, types, useLedgers } from "./sources-test-support.js";
import { TurnsSource } from "./turns.js";

const ledgers = useLedgers();
const stops: Array<() => void> = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) stop();
  await ledgers.cleanup();
});

async function start(machine = new Machine()) {
  if (machine.environments.length === 0) machine.environments = [environment("e1")];
  const source = new TurnsSource(machine.host);
  const followed = await ledgers.follow(source);
  return { machine, source, ...followed };
}

describe("agent finished", () => {
  test("is published once per turn, with the outcome and who it was", async () => {
    const { machine, sweep } = await start();
    machine.sessions = [session("e1", "t1", { dispatchedRequestIds: ["r1"] })];
    machine.activities.set("env-e1:t1", "working");
    expect(await sweep()).toEqual([]);

    machine.activities.set("env-e1:t1", "idle");
    machine.sessions = [session("e1", "t1", ended("r1"))];
    const [event] = await sweep();
    expect(event).toMatchObject({
      type: "turn.ended",
      environmentId: "e1",
      facts: { session: "e1/t1", agent: "codex", outcome: "completed", project: "p1" },
      summary: "Codex in “env e1” finished",
    });
    expect(await sweep()).toEqual([]);

    machine.sessions = [session("e1", "t1", ended("r2", "failed"))];
    expect((await sweep())[0]!.facts.outcome).toBe("failed");
  });

  test("is found after a restart, when nobody saw the turn end", async () => {
    const { machine, sweep } = await start();
    machine.sessions = [session("e1", "t1", { dispatchedRequestIds: ["r1"] })];
    await sweep();
    machine.sessions = [session("e1", "t1", ended("r1"))];
    // Nothing has been observed since the restart: activity is unknown.
    expect(types(await sweep())).toEqual(["turn.ended"]);
  });

  test("waits for queued prompts, a running goal and background work", async () => {
    const { machine, sweep } = await start();
    await sweep();
    const done = session("e1", "t1", ended("r1"));
    machine.sessions = [done];
    machine.queues.set(nativePromptQueueKey("codex", "env-e1:t1"), {
      messages: [{}],
    } as unknown as PersistedPromptQueue);
    expect(await sweep()).toEqual([]);
    machine.queues.clear();
    machine.sessions = [{ ...done, goal: { status: "active" } } as typeof done];
    expect(await sweep()).toEqual([]);
    machine.sessions = [done];
    machine.activities.set("env-e1:t1", "working");
    expect(await sweep()).toEqual([]);
    machine.activities.set("env-e1:t1", "idle");
    expect(types(await sweep())).toEqual(["turn.ended"]);
  });

  test("is not so any more while the agent works on, and not said twice", async () => {
    const { machine, sweep, read } = await start();
    await sweep();
    const done = session("e1", "t1", ended("r1"));
    machine.sessions = [done];
    expect(types(await sweep())).toEqual(["turn.ended"]);
    const kept = async () =>
      (await read()).readings[0]!.events.find((event) => event.type === "turn.ended")?.kept;
    expect(await kept()).toBeUndefined();

    for (const busy of [
      () => machine.activities.set("env-e1:t1", "working"),
      () => {
        machine.sessions = [{ ...done, goal: { status: "active" } } as typeof done];
      },
      () => {
        machine.queues.set(nativePromptQueueKey("codex", "env-e1:t1"), {
          messages: [{}],
        } as unknown as PersistedPromptQueue);
      },
      () => {
        machine.sessions = [{ ...done, dispatchedRequestIds: ["r1", "r2"] }];
      },
      () => {
        machine.environments[0]!.pendingUserRequests = [
          { id: "card:1", kind: "card", tabId: "t1", since: "2026-12-23T10:00:00.000Z" },
        ];
      },
    ]) {
      busy();
      expect(await kept()).toBe(true);
      expect(await sweep()).toEqual([]);
      machine.activities.clear();
      machine.queues.clear();
      machine.sessions = [done];
      delete machine.environments[0]!.pendingUserRequests;
      expect(await kept()).toBeUndefined();
      expect(await sweep()).toEqual([]);
    }
  });

  test("says when it ended only when that was seen as it happened", async () => {
    const { machine, sweep } = await start();
    machine.sessions = [session("e1", "t1", { dispatchedRequestIds: ["r1"] })];
    await sweep();
    machine.now += 60_000;
    const observedAt = new Date(machine.now - 5_000).toISOString();
    const turn = (requestId: string, at: string) =>
      session("e1", "t1", {
        dispatchedRequestIds: [requestId],
        turnOutcomes: [{ requestId, outcome: "completed", observedAt: at }],
      });
    machine.sessions = [turn("r1", observedAt)];
    expect((await sweep())[0]!.occurredAt).toBe(observedAt);
    machine.sessions = [turn("r2", "2026-12-23T09:00:00.000Z")];
    expect((await sweep())[0]!.occurredAt).toBeUndefined();
  });

  test("says when someone stopped it, and when the outcome was never recorded", async () => {
    const { machine, sweep } = await start();
    await sweep();
    machine.sessions = [
      session("e1", "t1", { dispatchedRequestIds: ["r1"], interruptedRequestIds: ["r1"] }),
      session("e1", "t2", {
        dispatchedRequestIds: ["r2"],
        activityTurn: { providerSessionId: "s1", requestId: "r2", state: "settled" },
        updatedAt: new Date(machine.now - 1_000).toISOString(),
      }),
    ];
    expect((await sweep()).map((event) => event.facts.outcome)).toEqual(["stopped"]);
    machine.now += 120_000;
    expect((await sweep()).map((event) => event.facts.outcome)).toEqual(["unknown"]);
  });

  test("names the request that started the turn, so an automation knows its own", async () => {
    const { machine, sweep, ledger } = await start();
    machine.sessions = [session("e1", "t1")];
    await sweep();
    ledger.recordCauses(["request:r1"], ["job-1"], machine.now);
    machine.sessions = [session("e1", "t1", ended("r1"))];
    expect((await sweep())[0]!.chain).toEqual(["job-1"]);
  });

  test("leaves out coordinators, workflow workers and deleted environments", async () => {
    const { machine, sweep } = await start();
    await sweep();
    machine.sessions = [
      session("e1", "t1", {
        ...ended("r1"),
        owner: { kind: "coordinator", projectId: "p1", coordinatorId: "c1" },
      }),
      session("e1", "t2", { ...ended("r2"), logicalSessionKey: "build:1:review" }),
      session("gone", "t3", ended("r3")),
    ];
    expect(await sweep()).toEqual([]);
  });

  test("says it cannot tell when the environment stopped during a turn", async () => {
    const { machine, read } = await start();
    machine.environments = [
      environment("e1", { environmentType: "containerized", status: "stopped" }),
    ];
    machine.sessions = [session("e1", "t1", { dispatchedRequestIds: ["r1"] })];
    expect((await read()).readings[0]!.unreadable).toContain("not running");
  });
});

describe("agent waits", () => {
  test("is published only after it has waited, and once per wait", async () => {
    const { machine, source, sweep } = await start();
    let looks = 0;
    stops.push(source.watch(() => (looks += 1)));
    machine.sessions = [session("e1", "t1", { dispatchedRequestIds: ["r1"] })];
    await sweep();
    machine.activities.set("env-e1:t1", "waiting");
    expect(await sweep()).toEqual([]);
    machine.now += 16_000;
    expect(types(await sweep())).toEqual(["turn.waiting"]);
    machine.now += 60_000;
    expect(await sweep()).toEqual([]);
    // Unknown after a restart: the wait is neither over nor new.
    machine.activities.clear();
    expect(await sweep()).toEqual([]);
    machine.activities.set("env-e1:t1", "waiting");
    expect(await sweep()).toEqual([]);

    machine.activities.set("env-e1:t1", "working");
    await sweep();
    machine.activities.set("env-e1:t1", "waiting");
    await sweep();
    machine.now += 16_000;
    expect(types(await sweep())).toEqual(["turn.waiting"]);
    expect(looks).toBe(0);
  });

  test("counts a secret or a card the agent left with the user", async () => {
    const { machine, sweep } = await start();
    machine.sessions = [session("e1", "t1", ended("r1"))];
    await sweep();
    machine.environments[0]!.pendingUserRequests = [
      { id: "card:1", kind: "card", tabId: "t1", since: "2026-12-23T10:00:00.000Z" },
    ];
    await sweep();
    machine.now += 16_000;
    const [waiting] = await sweep();
    expect(waiting).toMatchObject({
      type: "turn.waiting",
      occurredAt: "2026-12-23T10:00:15.000Z",
    });
    // Answered: the turn before it was reported already.
    delete machine.environments[0]!.pendingUserRequests;
    expect(await sweep()).toEqual([]);
  });
});

describe("what the screens and tools ask", () => {
  test("offers agents with readable names, and knows which exist", async () => {
    const { machine, source } = await start();
    machine.environments.push(environment("e2", { projectId: "p2" }));
    machine.sessions = [session("e1", "t1"), session("e2", "t2")];
    expect(await source.choices("session", { projectId: "p1" })).toEqual([
      { value: "e1/t1", label: "env e1 · Codex", detail: "Widgets" },
    ]);
    expect(await source.choices("environment", { projectId: "p2" })).toHaveLength(1);
    expect(await source.label("session", "e1/t1")).toBe("env e1 · Codex");
    expect(await source.exists("session", "e1/t1")).toBe(true);
    expect(await source.exists("session", "e1/t9")).toBe(false);
    expect(await source.exists("environment", "e9")).toBe(false);
    expect(await source.label("session", "e2/t2", { projectId: "p1" })).toBeNull();
    expect(await source.exists("session", "e2/t2", { projectId: "p1" })).toBe(false);
    expect(await source.exists("session", "e2/t2", { projectId: "p2" })).toBe(true);
  });

  test("the agent itself can be told", async () => {
    const { source } = await start();
    expect(await source.resolveTarget({ facts: { session: "e1/a/b" } })).toEqual({
      environmentId: "e1",
      tabId: "a/b",
    });
  });

  test("watching follows activity and stops", async () => {
    const { machine, source } = await start();
    let changes = 0;
    const stop = source.watch(() => (changes += 1));
    for (const nudge of machine.nudges) nudge();
    expect(changes).toBe(1);
    stop();
    expect(machine.nudges.size + machine.listeners.size).toBe(0);
  });
});
