import { afterEach, describe, expect, test } from "bun:test";
import {
  AUTOMATION_LIMITS,
  type AutomationEventType,
} from "@orkestrator/protocol/automation-events";
import { SCHEDULED_JOB_LIMITS, type ScheduleAction } from "@orkestrator/protocol/scheduled-jobs";
import {
  AGENT,
  KILN_TYPES,
  KilnSource,
  OPERATOR,
  T0,
  useBenches,
  type Bench,
} from "./events-test-support.js";

/**
 * What counts, and when: the starting point, things that are already so,
 * counting towards a number, deadlines, and what cannot be read meanwhile.
 */

const benches = useBenches();
afterEach(() => benches.cleanup());

const TELL: ScheduleAction = {
  kind: "tell",
  to: { kind: "event", role: "potter" },
  message: "Have a look.",
};
const MINUTE = 60_000;
const at = (ms: number) => new Date(ms).toISOString();

const fires = (bench: Bench, id: string) => bench.job(id).fires.map((fire) => fire.cause?.reason);
const alerts = (bench: Bench, id: string) =>
  bench.job(id).watch!.notices.filter((notice) => notice.channel === "alerts");

async function watching(
  bench: Bench,
  on: Record<string, unknown>,
  owner = OPERATOR,
): Promise<string> {
  const { job } = await bench.service.create(owner, { on: on as never, action: TELL });
  await bench.step();
  return job.id;
}

const FORGE_TYPES: AutomationEventType[] = KILN_TYPES.map((type) => ({
  ...type,
  name: type.name.replace("kiln", "forge"),
  label: type.label.replace("Kiln", "Forge"),
  areaLabel: "Forges",
}));

async function twoSources() {
  const kilns = new KilnSource();
  const forges = new KilnSource("forges", FORGE_TYPES);
  return { kilns, forges, bench: await benches.open({ sources: [kilns, forges] }) };
}

describe("the starting point", () => {
  test("something only remembered does not count as being so, until it is known again", async () => {
    const bench = await benches.open();
    bench.source.set("k1", "kiln.done", "a");
    await watching(bench, { events: [{ event: "kiln.done" }], repeat: true });
    // Not confirmed since a restart, or somebody is on it.
    bench.source.set("k1", "kiln.done", "a", { kept: true });
    const on = { events: [{ event: "kiln.done", where: { kiln: "k1" } }] };
    const over = await watching(bench, on);
    const holds = await watching(bench, on);
    expect([...fires(bench, over), ...fires(bench, holds)]).toEqual([]);
    bench.service.pause(OPERATOR, holds);

    bench.source.set("k1", null);
    await bench.step();
    expect(fires(bench, over)).toEqual([]);
    // Nothing is left to ask about, so from here on only events count.
    expect(bench.job(over).watch!.start).toBeUndefined();

    bench.source.set("k1", "kiln.done", "b", { kept: true });
    bench.service.resume(OPERATOR, holds);
    await bench.step();
    expect(fires(bench, holds)).toEqual([]);
    bench.source.set("k1", "kiln.done", "b");
    await bench.step();
    await bench.step();
    expect(fires(bench, holds)).toEqual(["already-true"]);
  });

  test("what is held back at the start is looked at once it settles", async () => {
    const bench = await benches.open();
    bench.source.set("k1", "kiln.done", "a");
    bench.source.set("k2", null);
    await watching(bench, { events: [{ event: "kiln.done" }], repeat: true });
    bench.source.set("k1", "kiln.done", "a", { deferred: true });
    const id = await watching(bench, {
      events: [{ event: "kiln.done", where: { kiln: ["k1", "k2"] } }],
      wait: "all",
    });
    bench.source.set("k2", "kiln.done", "a");
    await bench.step();
    expect(bench.job(id).watch!.done).toHaveLength(1);
    bench.source.set("k1", "kiln.done", "a");
    await bench.step();
    expect(fires(bench, id)).toEqual(["already-true"]);
    expect(bench.job(id).fires[0]!.cause!.total).toBe(2);
  });

  test("events of a readable source count while another could not be read yet", async () => {
    const { bench, kilns, forges } = await twoSources();
    forges.unreadable = "Nobody is at the forges";
    kilns.set("k1", null);
    const id = await watching(bench, {
      events: [{ event: "kiln.done" }, { event: "forge.done" }],
      repeat: true,
    });
    expect(bench.job(id).watch).toMatchObject({
      health: { state: "unreadable" },
      start: { unread: ["forges"] },
    });
    kilns.set("k1", "kiln.done", "a");
    await bench.step();
    expect(fires(bench, id)).toEqual(["event"]);

    // What is found first in the other may be older than the automation.
    forges.unreadable = undefined;
    forges.set("f1", "forge.done", "a");
    kilns.set("k2", "kiln.done", "a");
    await bench.step();
    expect(bench.job(id).fires.map((fire) => fire.cause!.events[0]!.facts.kiln)).toEqual([
      "k1",
      "k2",
    ]);
    expect(bench.job(id).watch!.start).toBeUndefined();
    forges.set("f1", "forge.done", "b");
    await bench.step();
    expect(fires(bench, id)).toHaveLength(3);
  });

  test("a source others follow already does not deliver what it had from before", async () => {
    const { bench, kilns, forges } = await twoSources();
    const other = await watching(bench, { events: [{ event: "forge.done" }], repeat: true });
    forges.unreadable = "Nobody is at the forges";
    const id = await watching(bench, {
      events: [{ event: "kiln.done" }, { event: "forge.done" }],
      repeat: true,
    });
    forges.unreadable = undefined;
    forges.set("f1", "forge.done", "a");
    kilns.set("k1", "kiln.done", "a");
    await bench.step();
    expect(fires(bench, other)).toEqual(["event"]);
    expect(bench.job(id).fires.map((fire) => fire.cause!.events[0]!.type)).toEqual(["kiln.done"]);
  });

  test("a deadline runs from the start, also while a source cannot be read", async () => {
    const { bench, forges } = await twoSources();
    forges.unreadable = "Nobody is at the forges";
    const id = await watching(bench, {
      events: [{ event: "kiln.done" }, { event: "forge.done" }],
      wait: "all",
      deadlineMinutes: 10,
    });
    bench.clock.now += 11 * MINUTE;
    await bench.step();
    expect(bench.job(id).fires[0]!.cause).toMatchObject({
      reason: "deadline",
      outstanding: ["Kiln finished"],
      unchecked: ["Forge finished"],
    });
  });

  test("keeps the automations behind what is already so, and stops at a long chain", async () => {
    const bench = await benches.open();
    const ancestors = Array.from(
      { length: AUTOMATION_LIMITS.maxChainDepth },
      (_item, n) => `a${n}`,
    );
    bench.events.recordCauses(["request:r1"], ancestors.slice(1));
    bench.events.recordCauses(["request:r2"], ancestors);
    bench.source.set("k1", "kiln.done", "a", { causes: ["request:r1"] });
    bench.source.set("k2", "kiln.done", "a", { causes: ["request:r2"] });
    const short = await watching(bench, {
      events: [{ event: "kiln.done", where: { kiln: "k1" } }],
    });
    expect(bench.job(short).fires[0]!.cause!.chain).toEqual([...ancestors.slice(1), short]);
    const long = await watching(bench, {
      events: [{ event: "kiln.done", where: { kiln: "k2" } }],
    });
    expect(fires(bench, long)).toEqual([]);
    expect(bench.job(long)).toMatchObject({ state: "paused", pausedReason: "limit-reached" });
  });
});

describe("counting", () => {
  test("one event counts once, however many conditions it meets", async () => {
    const bench = await benches.open();
    const id = await watching(bench, {
      events: [
        { event: "kiln.cracked", where: { project: "p1" } },
        { event: "kiln.cracked", where: { size: "large" } },
      ],
      wait: 2,
    });
    bench.source.set("k1", "kiln.cracked", "a", { eventFacts: { size: "large" } });
    await bench.step();
    expect(fires(bench, id)).toEqual([]);
    bench.source.set("k1", "kiln.cracked", "b", { eventFacts: { size: "large" } });
    await bench.step();
    expect(bench.job(id).fires[0]!.cause!.total).toBe(2);
  });

  test("also when only some conditions name a thing", async () => {
    const bench = await benches.open();
    const id = await watching(bench, {
      events: [{ event: "kiln.done" }, { event: "kiln.done", where: { kiln: ["k1", "k2"] } }],
      wait: 2,
    });
    bench.source.set("k1", "kiln.done", "a");
    await bench.step();
    expect(fires(bench, id)).toEqual([]);
    // k1 makes room for one that only the other condition can take.
    bench.source.set("k3", "kiln.done", "a");
    await bench.step();
    expect(
      bench
        .job(id)
        .fires[0]!.cause!.events.map((event) => event.facts.kiln)
        .sort(),
    ).toEqual(["k1", "k3"]);
  });

  test("a deadline says how many more it takes", async () => {
    const bench = await benches.open();
    const loose = await watching(bench, {
      events: [{ event: "kiln.done" }],
      wait: 3,
      deadlineMinutes: 10,
    });
    const named = await watching(bench, {
      events: [{ event: "kiln.done", where: { kiln: ["k1", "k2", "k3"] } }],
      wait: 2,
      deadlineMinutes: 10,
    });
    bench.source.set("k1", "kiln.done", "a");
    await bench.step();
    bench.source.set("k1", "kiln.done", "b");
    await bench.step();
    bench.clock.now += 11 * MINUTE;
    await bench.step();
    expect(bench.job(loose).fires[0]!.cause!.outstanding).toEqual(["1 more of: Kiln finished"]);
    expect(bench.job(named).fires[0]!.cause!.outstanding).toEqual([
      "1 more of: Kiln finished: Kiln 2, Kiln finished: Kiln 3",
    ]);
  });
});

describe("a deadline", () => {
  const until = at(T0 + 10 * MINUTE);

  test("comes before what happened after it, which counts for the next round", async () => {
    const bench = await benches.open();
    const on = {
      events: [{ event: "kiln.done", where: { kiln: ["k1", "k2"] } }],
      deadlineMinutes: 10,
    };
    const once = await watching(bench, on);
    const repeating = await watching(bench, { ...on, repeat: true });
    expect(bench.job(once).watch!.deadlineAt).toBe(until);
    bench.clock.now += 12 * MINUTE;
    bench.source.set("k1", "kiln.done", "a", { occurredAt: at(T0 + 11 * MINUTE) });
    await bench.step();
    expect(fires(bench, once)).toEqual(["deadline"]);
    expect(bench.job(once).fires[0]!.cause!.outstanding).toEqual([
      "Kiln finished: Kiln 1",
      "Kiln finished: Kiln 2",
    ]);
    expect(fires(bench, repeating)).toEqual(["deadline", "event"]);
    expect(bench.job(repeating).watch!.later).toBeUndefined();
    await bench.step();
    expect(fires(bench, repeating)).toHaveLength(2);
  });

  test("lets an event from before it through, whichever was saved first", async () => {
    const bench = await benches.open();
    const id = await watching(bench, {
      events: [{ event: "kiln.done" }],
      repeat: true,
      deadlineMinutes: 10,
    });
    bench.clock.now += 12 * MINUTE;
    bench.source.set("k1", "kiln.done", "a", { occurredAt: at(T0 + 11 * MINUTE) });
    bench.source.set("k2", "kiln.done", "a", { occurredAt: at(T0 + 9 * MINUTE) });
    await bench.step();
    // The one in time starts a new round, in which the other is simply next.
    expect(bench.job(id).fires.map((fire) => fire.cause!.events[0]!.facts.kiln)).toEqual([
      "k2",
      "k1",
    ]);
  });

  test("does not claim that something it could not check has not happened", async () => {
    const bench = await benches.open();
    const id = await watching(bench, {
      events: [{ event: "kiln.done", where: { kiln: "k1" } }],
      deadlineMinutes: 10,
    });
    bench.source.unreadable = "Nobody is at the kilns";
    bench.source.set("k1", "kiln.done");
    bench.clock.now += 11 * MINUTE;
    await bench.step();
    expect(bench.job(id).fires[0]!.cause).toMatchObject({
      reason: "deadline",
      unchecked: ["Kiln finished: Kiln 1"],
    });
    expect(bench.job(id).fires[0]!.cause!.outstanding).toBeUndefined();
    const [told] = alerts(bench, id);
    expect(told!.body).toContain("Could not be checked, so it may have happened");
    expect(told!.body).not.toContain("Had not happened");
  });

  test("tells one unreadable thing from the ones that were read", async () => {
    const bench = await benches.open();
    const id = await watching(bench, {
      events: [{ event: "kiln.done", where: { kiln: ["k1", "k2"] } }],
      wait: "all",
      deadlineMinutes: 10,
    });
    bench.source.set("k1", null, "1", { unreadable: "Its door is shut" });
    bench.source.set("k2", null);
    bench.clock.now += 11 * MINUTE;
    await bench.step();
    expect(bench.job(id).fires[0]!.cause).toMatchObject({
      outstanding: ["Kiln finished: Kiln 2"],
      unchecked: ["Kiln finished: Kiln 1"],
    });
  });
});

test("silence is only reported once it was looked at", async () => {
  const bench = await benches.open();
  const id = await watching(bench, {
    events: [{ event: "kiln.cracked" }],
    repeat: true,
    limits: { quietMinutes: 15 },
  });
  bench.source.set("k1", "kiln.cracked", "a");
  await bench.step();
  bench.source.unreadable = "Nobody is at the kilns";
  bench.clock.now += 16 * MINUTE;
  await bench.step();
  expect(alerts(bench, id)).toEqual([]);
  expect(bench.job(id).watch!.quiet).toBeDefined();
  // A failed read is not repeated at once for its sake.
  bench.service.start();
  await bench.service.idle();
  await bench.events.idle();
  await bench.service.idle();
  const { reads } = bench.source;
  bench.service["arm"]();
  await bench.events.idle();
  expect(bench.source.reads).toBe(reads);
  bench.source.unreadable = undefined;
  await bench.step();
  expect(alerts(bench, id).map((notice) => notice.kind)).toEqual(["quiet"]);
});

test("a firing given up after too many restarts is told to whoever made it", async () => {
  const bench = await benches.open();
  const id = await watching(bench, { events: [{ event: "kiln.done" }], repeat: true });
  bench.source.set("k1", "kiln.done");
  await bench.step();
  bench.storage.scheduledJobStore().mutate(id, (job) => {
    const next = structuredClone(job!);
    Object.assign(next.fires[0]!, {
      state: "running",
      heartbeatAt: at(bench.clock.now - SCHEDULED_JOB_LIMITS.fireStaleMs - 1),
      interruptions: SCHEDULED_JOB_LIMITS.maxFireAttempts - 1,
    });
    return { result: undefined, value: next };
  });
  await bench.step();
  expect(bench.job(id).fires[0]).toMatchObject({ state: "failed", error: { code: "interrupted" } });
  expect(alerts(bench, id)).toMatchObject([
    { kind: "result", title: expect.stringMatching(/could not act/) },
  ]);
  expect(alerts(bench, id)[0]!.body).toContain("kiln.done in k1");
});

test("an agent is not told the name of another project's things", async () => {
  const bench = await benches.open();
  bench.source.owned.set("k7", "p2");
  const on = { events: [{ event: "kiln.done", where: { kiln: ["k7", "k8"] } }] };
  const agents = await watching(bench, on, AGENT);
  expect(bench.job(agents).trigger).toMatchObject({ labels: { k8: "Kiln 8" } });
  expect(JSON.stringify(bench.job(agents))).not.toContain("Kiln 7");
  expect(bench.job(agents).watch!.health).toMatchObject({ state: "unreadable" });
  await bench.service.update(AGENT, agents, { on });
  expect(JSON.stringify(bench.job(agents))).not.toContain("Kiln 7");
  const mine = await watching(bench, on);
  expect(bench.job(mine).trigger).toMatchObject({ labels: { k7: "Kiln 7" } });
});

test("an automation that tells a tab is listed with its environment, and outlives it", async () => {
  const bench = await benches.open();
  const { job } = await bench.service.create(OPERATOR, {
    on: { events: [{ event: "kiln.done" }], repeat: true },
    action: { ...TELL, to: { kind: "tab", environmentId: "env-1", tabId: "t1" } },
  });
  const ids = (filter: Parameters<typeof bench.service.list>[1]) =>
    bench.service.list(OPERATOR, filter).map((item) => item.id);
  expect(ids({ environmentId: "env-1" })).toEqual([job.id]);
  expect(ids({ environmentId: "env-2" })).toEqual([]);
  expect(ids({ projectId: "p1", projectEnvironmentIds: new Set(["env-1"]) })).toEqual([job.id]);
  expect(ids({ projectId: "p2", projectEnvironmentIds: new Set(["env-2"]) })).toEqual([]);
  bench.service.environmentDeleted("env-1");
  expect(bench.job(job.id).state).toBe("active");
});
