import { afterEach, describe, expect, test } from "bun:test";
import type { ScheduleAction } from "@orkestrator/protocol/scheduled-jobs";
import { claimDueFire, parseScheduledJob } from "./model.js";
import { AGENT, OPERATOR, T0, useBenches, type Bench } from "./events-test-support.js";

/**
 * Event automations from saved state to firing: when they fire, that they
 * fire once, what stops them, and what they do about it.
 */

const benches = useBenches();
afterEach(() => benches.cleanup());

const TELL: ScheduleAction = {
  kind: "tell",
  to: { kind: "event", role: "potter" },
  message: "Have a look.",
};
const MINUTE = 60_000;

const fires = (bench: Bench, id: string) => bench.job(id).fires.map((fire) => fire.cause?.reason);
const alerts = (bench: Bench, id: string) =>
  bench.job(id).watch!.notices.filter((notice) => notice.channel === "alerts");

async function watching(
  bench: Bench,
  on: Record<string, unknown>,
  action: ScheduleAction = TELL,
  owner = OPERATOR,
): Promise<string> {
  const { job } = await bench.service.create(owner, { on: on as never, action });
  await bench.step();
  return job.id;
}

describe("firing", () => {
  test("a repeating automation fires for each new event and says what happened", async () => {
    const bench = await benches.open();
    bench.source.set("k1", null);
    const id = await watching(bench, { events: [{ event: "kiln.done" }], repeat: true });
    expect(bench.job(id)).toMatchObject({
      version: 2,
      state: "active",
      nextFireAt: null,
      fires: [],
    });

    bench.source.set("k1", "kiln.done", "a");
    await bench.step();
    await bench.step();
    expect(fires(bench, id)).toEqual(["event"]);
    expect(bench.mail).toHaveLength(1);
    expect(bench.mail[0]).toMatchObject({
      toEnvironmentId: "env-9",
      toTabId: "t9",
      requestId: `sched:${id}@event-1`,
    });
    expect(bench.mail[0]!.body).toContain("Have a look.");
    expect(bench.mail[0]!.body).toContain("kiln.done in k1");
    expect(bench.mail[0]!.body).toContain("not typed by the user");

    bench.source.set("k1", "kiln.done", "b");
    await bench.step();
    expect(fires(bench, id)).toEqual(["event", "event"]);
    expect(bench.job(id).state).toBe("active");
  });

  test("filters by any declared field, and by a list of values", async () => {
    const bench = await benches.open();
    const id = await watching(bench, {
      events: [{ event: "kiln.cracked", where: { size: "large", kiln: ["k1", "k2"] } }],
      repeat: true,
    });
    bench.source.set("k1", "kiln.cracked", "a", { eventFacts: { size: "small" } });
    bench.source.set("k2", "kiln.cracked", "a", { eventFacts: { size: "large" } });
    bench.source.set("k3", "kiln.cracked", "a", { eventFacts: { size: "large" } });
    await bench.step();
    expect(bench.job(id).fires.map((fire) => fire.cause!.events[0]!.facts.kiln)).toEqual(["k2"]);
    expect(bench.job(id).trigger).toMatchObject({
      labels: {
        "kiln.cracked": "Pot cracked",
        "role:potter": "The potter",
        large: "Large",
        k1: "Kiln 1",
      },
    });
  });

  test("a burst is worked through one firing at a time, with nothing merged or lost", async () => {
    const bench = await benches.open();
    const id = await watching(bench, { events: [{ event: "kiln.done" }], repeat: true });
    for (const kiln of ["k1", "k2", "k3"]) bench.source.set(kiln, "kiln.done");
    await bench.step();
    expect(bench.job(id).fires.map((fire) => fire.cause!.events[0]!.facts.kiln)).toEqual([
      "k1",
      "k2",
      "k3",
    ]);
  });

  test("a one-time automation whose condition already holds fires at once; a repeating one waits", async () => {
    const bench = await benches.open();
    bench.source.set("k1", "kiln.done", "a");
    const on = { events: [{ event: "kiln.done", where: { kiln: "k1" } }] };
    const once = await watching(bench, on);
    expect(fires(bench, once)).toEqual(["already-true"]);
    expect(bench.job(once).state).toBe("completed");
    const repeating = await watching(bench, { ...on, repeat: true });
    expect(fires(bench, repeating)).toEqual([]);
    // The whole condition counts, also one that names nothing in particular.
    const broad = await watching(bench, {
      events: [{ event: "kiln.done", where: { project: "p1" } }],
    });
    expect(fires(bench, broad)).toEqual(["already-true"]);
    const elsewhere = await watching(bench, {
      events: [{ event: "kiln.done", where: { project: "p2" } }],
    });
    expect(fires(bench, elsewhere)).toEqual([]);
  });

  test("waiting for all fires once, when the last one has happened", async () => {
    const bench = await benches.open();
    bench.source.set("k1", "kiln.done", "a");
    bench.source.set("k2", null);
    bench.source.set("k3", null);
    const id = await watching(bench, {
      events: [{ event: "kiln.done", where: { kiln: ["k1", "k2", "k3"] } }],
      wait: "all",
    });
    expect(bench.job(id).watch!.done).toHaveLength(1);
    bench.source.set("k2", "kiln.done", "a");
    await bench.step();
    bench.source.set("k2", "kiln.done", "b");
    await bench.step();
    expect(fires(bench, id)).toEqual([]);
    bench.source.set("k3", "kiln.done", "a");
    await bench.step();
    await bench.step();
    expect(fires(bench, id)).toEqual(["event"]);
    expect(bench.job(id).fires[0]!.cause!.events.map((event) => event.facts.kiln)).toEqual([
      "k1",
      "k2",
      "k3",
    ]);
    expect(bench.job(id).state).toBe("completed");
  });

  test("a count waits for that many of the things listed", async () => {
    const bench = await benches.open();
    const id = await watching(bench, {
      events: [{ event: "kiln.done", where: { kiln: ["k1", "k2", "k3"] } }],
      wait: 2,
    });
    bench.source.set("k3", "kiln.done", "a");
    await bench.step();
    bench.source.set("k3", "kiln.done", "b");
    await bench.step();
    expect(fires(bench, id)).toEqual([]);
    bench.source.set("k1", "kiln.done", "a");
    await bench.step();
    expect(fires(bench, id)).toEqual(["event"]);
  });

  test("a deadline that passes first fires with that reason and what had not happened", async () => {
    const bench = await benches.open();
    const id = await watching(bench, {
      events: [{ event: "kiln.done", where: { kiln: ["k1", "k2"] } }],
      wait: "all",
      deadlineMinutes: 30,
    });
    bench.source.set("k1", "kiln.done", "a");
    bench.clock.now += 20 * MINUTE;
    await bench.step();
    bench.clock.now += 11 * MINUTE;
    await bench.step();
    const [fire] = bench.job(id).fires;
    expect(fire!.cause).toMatchObject({
      reason: "deadline",
      outstanding: ["Kiln finished: Kiln 2"],
      events: [{ facts: { kiln: "k1" } }],
    });
    expect(bench.job(id).state).toBe("completed");
    const alert = alerts(bench, id);
    expect(bench.mail.length + alert.length).toBe(1);
    expect(bench.mail[0]!.body).toContain("Time ran out");
    expect(bench.mail[0]!.body).toContain("Had not happened: Kiln finished: Kiln 2");
  });

  test("until ends the automation, after firing for the same event if it was asked to", async () => {
    const bench = await benches.open();
    const id = await watching(bench, {
      events: [{ event: "kiln.cracked" }, { event: "kiln.mended" }],
      repeat: true,
      until: [{ event: "kiln.mended", where: { kiln: "k1" } }],
    });
    bench.source.set("k1", "kiln.cracked");
    await bench.step();
    bench.source.set("k1", "kiln.mended");
    await bench.step();
    bench.source.set("k1", "kiln.cracked", "2");
    await bench.step();
    expect(fires(bench, id)).toEqual(["event", "event"]);
    expect(bench.job(id)).toMatchObject({ state: "completed", watch: { finished: "until" } });
  });
});

describe("once only", () => {
  test("a restarted backend does not repeat an event, and finds the ones it missed", async () => {
    const first = await benches.open();
    const id = await watching(first, { events: [{ event: "kiln.done" }], repeat: true });
    first.source.set("k1", "kiln.done", "a");
    await first.step();
    await first.service.stop();
    first.storage.close();

    first.source.set("k2", "kiln.done", "a");
    const second = await benches.open({
      dir: first.dir,
      clock: first.clock,
      source: first.source,
    });
    await second.step();
    await second.step();
    expect(second.job(id).fires.map((fire) => fire.cause!.events[0]!.facts.kiln)).toEqual([
      "k1",
      "k2",
    ]);
    expect(second.mail).toHaveLength(1);
  });

  test("something that happened before the deadline while stopped is not reported as late", async () => {
    const bench = await benches.open();
    const id = await watching(bench, {
      events: [{ event: "kiln.done", where: { kiln: "k1" } }],
      deadlineMinutes: 10,
    });
    bench.clock.now += 20 * MINUTE;
    // The deadline has passed, but nothing has been read since.
    await bench.service.tick();
    await bench.service.idle();
    expect(fires(bench, id)).toEqual([]);
    bench.source.set("k1", "kiln.done", "1", {
      occurredAt: new Date(T0 + 5 * MINUTE).toISOString(),
    });
    await bench.step();
    expect(fires(bench, id)).toEqual(["event"]);
  });

  test("the event and the place read up to are written together", async () => {
    const bench = await benches.open();
    const id = await watching(bench, { events: [{ event: "kiln.done" }], repeat: true });
    bench.source.set("k1", "kiln.done");
    await bench.events.sweep();
    const feed = {
      types: bench.events.types(),
      head: bench.events.head(),
      since: (cursor: number) => bench.events.since(cursor),
      sweptAt: () => bench.clock.now,
      unread: () => [],
      readSince: () => true,
      chainOf: () => [],
      changedSince: () => false,
    };
    const claimed = claimDueFire(bench.job(id), bench.clock.now, "a", feed);
    expect(claimed.fire?.cause?.events).toHaveLength(1);
    // Whoever reads the row next finds the event already accounted for.
    const settled = { ...claimed.job!, fires: [] };
    expect(claimDueFire(settled, bench.clock.now, "b", feed).fire).toBeNull();
  });

  test("two backends on one data directory fire once", async () => {
    const first = await benches.open();
    const id = await watching(first, { events: [{ event: "kiln.done" }], repeat: true });
    const second = await benches.open({ dir: first.dir, clock: first.clock, source: first.source });
    first.source.set("k1", "kiln.done");
    await Promise.all([first.step(), second.step()]);
    expect(first.job(id).fireCount).toBe(1);
    expect(first.mail.length + second.mail.length).toBe(1);
  });
});

describe("limits and loops", () => {
  test("is not set off by a turn its own message started, nor by an environment it launched", async () => {
    const bench = await benches.open();
    const id = await watching(bench, { events: [{ event: "kiln.done" }], repeat: true });
    bench.source.set("k1", "kiln.done", "a");
    await bench.step();
    bench.source.set("k1", "kiln.done", "b", { causes: ["request:mail-inject-msg-1"] });
    await bench.step();
    expect(fires(bench, id)).toHaveLength(1);

    const launching = await watching(
      bench,
      { events: [{ event: "kiln.cracked" }], repeat: true },
      { kind: "launch", projectId: "p1", agent: "claude", prompt: "Mend it" },
    );
    bench.source.set("k2", "kiln.cracked", "a");
    await bench.step();
    expect(bench.calls).toHaveLength(1);
    bench.source.set("k3", "kiln.cracked", "a", { environmentId: "env-new" });
    await bench.step();
    expect(fires(bench, launching)).toHaveLength(1);
  });

  test("two automations that set each other off stop at the first repeat", async () => {
    const bench = await benches.open();
    const ids = [
      await watching(bench, { events: [{ event: "kiln.done" }], repeat: true }),
      await watching(bench, { events: [{ event: "kiln.done" }], repeat: true }),
    ];
    bench.source.set("k1", "kiln.done", "0");
    await bench.step();
    for (let round = 1; round <= 5; round += 1) {
      bench.source.set("k1", "kiln.done", String(round), {
        causes: bench.mail.map((_mail, index) => `request:mail-inject-msg-${index + 1}`),
      });
      await bench.step();
    }
    expect(ids.map((id) => fires(bench, id).length)).toEqual([1, 1]);
  });

  test("firing without progress reaches the limit, pauses and tells the owner why", async () => {
    const bench = await benches.open();
    const id = await watching(bench, {
      events: [{ event: "kiln.cracked" }],
      repeat: true,
      limits: { withoutProgress: 3, perHour: 50 },
    });
    for (let round = 0; round < 3; round += 1) {
      bench.source.set("k1", "kiln.cracked", String(round));
      await bench.step();
    }
    // Progress on the same thing starts the count again.
    bench.source.set("k1", "kiln.mended");
    await bench.step();
    for (let round = 3; round < 9; round += 1) {
      bench.source.set("k1", "kiln.cracked", String(round));
      await bench.step();
    }
    expect(bench.job(id)).toMatchObject({ state: "paused", pausedReason: "limit-reached" });
    expect(fires(bench, id)).toHaveLength(6);
    expect(alerts(bench, id).at(-1)).toMatchObject({ kind: "paused" });
    expect(alerts(bench, id).at(-1)!.body).toContain("3 times in a row");
  });

  test("the hourly limit pauses it, and an agent is told in its own inbox", async () => {
    const bench = await benches.open();
    const id = await watching(
      bench,
      { events: [{ event: "kiln.done" }], repeat: true, limits: { perHour: 2 } },
      { kind: "tell", to: { kind: "owner" }, message: "Done" },
      AGENT,
    );
    for (const kiln of ["k1", "k2", "k3"]) bench.source.set(kiln, "kiln.done");
    await bench.step();
    expect(bench.job(id)).toMatchObject({ state: "paused", pausedReason: "limit-reached" });
    expect(bench.mail.map((mail) => [mail.source, mail.toEnvironmentId, mail.toTabId])).toEqual(
      Array.from({ length: 3 }, () => ["self-reminder", "env-1", "t1"]),
    );
    expect(bench.mail.at(-1)!.body).toContain("2 times within an hour");
    expect(bench.job(id).watch!.notices).toEqual([]);
    // An hour later it can be resumed, from now on only.
    bench.clock.now += 61 * MINUTE;
    bench.service.resume(AGENT, id);
    await bench.step();
    expect(fires(bench, id)).toHaveLength(2);
  });

  test("says so when nothing more happens after a firing", async () => {
    const bench = await benches.open();
    const id = await watching(bench, {
      events: [{ event: "kiln.cracked" }],
      repeat: true,
      limits: { quietMinutes: 15 },
    });
    bench.source.set("k1", "kiln.cracked", "a");
    bench.source.set("k2", "kiln.cracked", "a");
    await bench.step();
    bench.clock.now += 16 * MINUTE;
    await bench.step();
    await bench.step();
    expect(alerts(bench, id).map((notice) => notice.kind)).toEqual(["quiet"]);

    bench.source.set("k3", "kiln.cracked", "a");
    await bench.step();
    // It moved, even though no event came of it.
    bench.clock.now += MINUTE;
    bench.source.set("k3", null, "being mended");
    await bench.step();
    bench.clock.now += 20 * MINUTE;
    await bench.step();
    expect(alerts(bench, id)).toHaveLength(1);
  });
});

describe("health", () => {
  test("an unreadable source is shown, does not lose events, and can pause it", async () => {
    const bench = await benches.open();
    const patient = await watching(bench, { events: [{ event: "kiln.done" }], repeat: true });
    const strict = await watching(bench, {
      events: [{ event: "kiln.done" }],
      repeat: true,
      limits: { failedReads: 2 },
    });
    bench.source.unreadable = "Nobody is at the kilns";
    bench.source.set("k1", "kiln.done");
    await bench.step();
    expect(bench.job(patient).watch!.health).toMatchObject({
      state: "unreadable",
      message: "Kilns: Nobody is at the kilns",
      failures: 1,
    });
    bench.clock.now += MINUTE;
    await bench.step();
    expect(bench.job(strict)).toMatchObject({ state: "paused", pausedReason: "source-unreadable" });
    expect(alerts(bench, strict).at(-1)!.body).toContain("2 times in a row");
    bench.source.unreadable = undefined;
    await bench.step();
    expect(bench.job(patient).watch!.health).toEqual({ state: "ok" });
    expect(fires(bench, patient)).toEqual(["event"]);
  });

  test("a source that throws or hangs counts as unreadable and holds nothing up", async () => {
    const bench = await benches.open();
    const id = await watching(bench, { events: [{ event: "kiln.done" }], repeat: true });
    bench.source.fail = new Error("secret text from outside");
    await bench.step();
    expect(JSON.stringify(bench.job(id).watch!.health)).toContain("could not be read");
    expect(JSON.stringify(bench.job(id))).not.toContain("secret text");
    bench.source.fail = null;
    let release = () => {};
    bench.source.hang = new Promise((resolve) => {
      release = resolve;
    });
    const timed = await bench.service.create(OPERATOR, {
      at: "+5m",
      action: { kind: "action", action: "ticket.comment", input: {} },
    });
    bench.clock.now += 5 * MINUTE;
    const sweep = bench.events.sweep();
    await bench.service.tick();
    await bench.service.idle();
    expect(bench.job(timed.job.id).state).toBe("completed");
    await sweep;
    expect(bench.job(id).watch!.health.state).toBe("unreadable");
    release();
  });

  test("waiting for something that is gone is not shown as healthy", async () => {
    const bench = await benches.open();
    const id = await watching(bench, {
      events: [{ event: "kiln.done", where: { kiln: "gone-1" } }],
      limits: { failedReads: 1 },
    });
    expect(bench.job(id).watch!.health).toMatchObject({ state: "unreadable", failures: 0 });
    expect(bench.job(id).state).toBe("active");
  });

  test("what somebody else is already dealing with is held back, not dropped", async () => {
    const bench = await benches.open();
    const id = await watching(bench, { events: [{ event: "kiln.cracked" }], repeat: true });
    bench.source.set("k1", "kiln.cracked", "a", { deferred: true });
    await bench.step();
    expect(fires(bench, id)).toEqual([]);
    bench.source.set("k1", "kiln.cracked", "a");
    await bench.step();
    expect(fires(bench, id)).toEqual(["event"]);
  });
});

describe("switching it off", () => {
  test("nothing fires while off, and nothing from then fires afterwards", async () => {
    const bench = await benches.open();
    const repeating = await watching(bench, { events: [{ event: "kiln.done" }], repeat: true });
    const once = await watching(bench, {
      events: [{ event: "kiln.done", where: { kiln: "k5" } }],
    });
    bench.flags.enabled = false;
    await bench.step();
    bench.source.set("k1", "kiln.done");
    bench.source.set("k5", "kiln.done");
    await bench.step();
    expect(fires(bench, repeating)).toEqual([]);
    bench.flags.enabled = true;
    await bench.step();
    await bench.step();
    expect(fires(bench, repeating)).toEqual([]);
    // A one-time automation asks how things are now, as when it was made.
    expect(fires(bench, once)).toEqual(["already-true"]);
  });

  test("only the backend that holds the writer lease reads sources and fires", async () => {
    const bench = await benches.open();
    bench.flags.writer = false;
    bench.source.set("k1", "kiln.done");
    const id = await watching(bench, { events: [{ event: "kiln.done", where: { kiln: "k1" } }] });
    expect(bench.source.reads).toBe(0);
    expect(bench.job(id).watch!.armedAt).toBeNull();
    bench.flags.writer = true;
    await bench.step();
    expect(fires(bench, id)).toEqual(["already-true"]);
  });
});

describe("records", () => {
  test("an older backend skips an event automation; timed schedules keep their version", async () => {
    const bench = await benches.open();
    const id = await watching(bench, { events: [{ event: "kiln.done" }] });
    const timed = await bench.service.create(OPERATOR, {
      at: "+5m",
      action: { kind: "action", action: "ticket.comment", input: {} },
    });
    expect(bench.job(timed.job.id).version).toBe(1);
    // What an older parser checks first: `version !== 1` means "not mine".
    const stored = bench.storage.scheduledJobStore().get(id)!;
    expect(stored.version).toBe(2);
    // The two are never mixed up in this version either.
    expect(parseScheduledJob({ ...stored, version: 1 })).toBeNull();
    expect(parseScheduledJob({ ...timed.job, version: 2 })).toBeNull();
    expect(parseScheduledJob({ ...stored, version: 3 })).toBeNull();
  });

  test("changing what it waits for starts it over; time and event do not mix", async () => {
    const bench = await benches.open();
    const id = await watching(bench, { events: [{ event: "kiln.done" }], repeat: true });
    await expect(bench.service.update(OPERATOR, id, { at: "+5m" })).rejects.toThrow(/create a new/);
    await expect(
      bench.service.create(OPERATOR, {
        at: "+5m",
        on: { events: [{ event: "kiln.done" }] },
        action: TELL,
      }),
    ).rejects.toThrow(/not both/);
    await bench.service.update(OPERATOR, id, { on: { events: [{ event: "kiln.cracked" }] } });
    expect(bench.job(id).watch!.armedAt).toBeNull();
    bench.source.set("k1", "kiln.done");
    await bench.step();
    bench.source.set("k1", "kiln.cracked");
    await bench.step();
    expect(bench.job(id).fires.map((fire) => fire.cause!.events[0]!.type)).toEqual([
      "kiln.cracked",
    ]);
  });

  test("refuses what the catalogue does not declare, naming what it does", async () => {
    const bench = await benches.open();
    const create = (on: unknown, action = TELL) =>
      bench.service.create(OPERATOR, { on: on as never, action });
    await expect(create({ events: [{ event: "kiln.exploded" }] })).rejects.toThrow(/kiln\.done/);
    await expect(
      create({ events: [{ event: "kiln.done", where: { colour: "red" } }] }),
    ).rejects.toThrow(/Fields: kiln, project/);
    await expect(
      create({ events: [{ event: "kiln.cracked", where: { size: "huge" } }] }),
    ).rejects.toThrow(/small, large/);
    await expect(
      create(
        { events: [{ event: "kiln.done" }] },
        { kind: "tell", to: { kind: "event", role: "mayor" }, message: "x" },
      ),
    ).rejects.toThrow(/It has: potter/);
  });

  test("a saved clock keeps running schedules made before events existed", async () => {
    const bench = await benches.open({ clock: { now: T0 } });
    const { job } = await bench.service.create(OPERATOR, {
      everySeconds: 3_600,
      action: { kind: "action", action: "ticket.comment", input: { ticketId: "t", body: "hi" } },
    });
    expect(Object.keys(job).sort()).not.toContain("watch");
    bench.clock.now += 60 * MINUTE;
    await bench.step();
    expect(bench.job(job.id)).toMatchObject({
      version: 1,
      nextFireAt: new Date(T0 + 120 * MINUTE).toISOString(),
      fires: [{ kind: "scheduled", state: "succeeded" }],
    });
    expect(bench.calls[0]!.input).toEqual({ ticketId: "t", body: "hi" });
    expect(bench.source.reads).toBe(0);
  });
});
