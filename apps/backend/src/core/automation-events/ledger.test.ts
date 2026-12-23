import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AUTOMATION_LIMITS } from "@orkestrator/protocol/automation-events";
import { StorageService } from "../storage/service.js";
import { EventCapacityError, EventLedger } from "./ledger.js";
import { AutomationEventService } from "./service.js";
import type { EventReading, EventSource } from "./types.js";

/** Saved events: what is published, what is remembered, and the bounds on both. */

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function ledger(): Promise<EventLedger> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ork-event-ledger-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const storage = new StorageService(dir);
  await storage.init();
  cleanups.push(() => storage.close());
  return storage.automationEventLedger();
}

const NOW = Date.parse("2026-12-23T10:00:00Z");
const reading = (subject: string, key: string | null, more: Partial<EventReading> = {}) => ({
  subject,
  projectId: "p1",
  facts: { thing: subject },
  state: String(key),
  events: key === null ? [] : [{ type: "thing.happened", key, summary: `${subject} happened` }],
  ...more,
});

describe("EventLedger", () => {
  test("publishes a difference once, whoever reads it, and nothing on the first reading", async () => {
    const saved = await ledger();
    expect(saved.apply("s", { readings: [reading("a", "1")] }, NOW)).toEqual({
      head: 0,
      published: 0,
    });
    expect(saved.apply("s", { readings: [reading("a", "1")] }, NOW).published).toBe(0);
    expect(
      saved.apply("s", { readings: [reading("a", "2"), reading("b", "1")] }, NOW).published,
    ).toBe(2);
    expect(
      saved.apply("s", { readings: [reading("a", "2"), reading("b", "1")] }, NOW).published,
    ).toBe(0);
    // Not true any more, then true again: that is a new occurrence.
    saved.apply("s", { readings: [reading("a", null), reading("b", "1")] }, NOW);
    expect(
      saved.apply("s", { readings: [reading("a", "2"), reading("b", "1")] }, NOW).published,
    ).toBe(1);
    expect(saved.since(1).events.map((event) => event.seq)).toEqual([2, 3]);
  });

  test("a source that was let go starts over without publishing what it missed", async () => {
    const saved = await ledger();
    saved.apply("s", { readings: [reading("a", "1")] }, NOW);
    expect(saved.following("s")).toBe(true);
    saved.unfollow(["s", "never-followed"], NOW);
    expect(saved.apply("s", { readings: [reading("a", "2")] }, NOW).published).toBe(0);
    expect(saved.following("s")).toBe(true);
  });

  test("something that disappears for a while does not repeat its events; memory is kept", async () => {
    const saved = await ledger();
    saved.apply("s", { readings: [reading("a", "1", { memory: { by: "tab-1" } })] }, NOW);
    saved.apply("s", { readings: [] }, NOW);
    expect(saved.previous("s", "a")?.memory).toEqual({ by: "tab-1" });
    expect(saved.apply("s", { readings: [reading("a", "1")] }, NOW).published).toBe(0);
    saved.apply("s", { readings: [] }, NOW);
    saved.apply("s", { readings: [] }, NOW + 8 * 24 * 60 * 60_000);
    expect(saved.previous("s", "a")).toBeNull();
    // An unreadable source says nothing about what is gone.
    saved.apply("s", { readings: [reading("b", "1")] }, NOW);
    saved.apply("s", { readings: [], unreadable: "no" }, NOW + 9 * 24 * 60 * 60_000);
    expect(saved.previous("s", "b")).not.toBeNull();
  });

  test("keeps a bounded number of events and says how many a slow reader lost", async () => {
    const saved = await ledger();
    saved.apply("s", { readings: [] }, NOW);
    const many = AUTOMATION_LIMITS.maxSavedEvents + 25;
    const readings = Array.from({ length: many }, (_item, index) => reading(`n${index}`, "1"));
    saved.apply("s", { readings }, NOW);
    expect(saved.since(0).events).toHaveLength(AUTOMATION_LIMITS.maxSavedEvents);
    expect(saved.since(0).missed).toBe(25);
    expect(saved.since(many).missed).toBe(0);
  });

  test("refuses to follow more than it can remember instead of forgetting some", async () => {
    const saved = await ledger();
    const readings = Array.from({ length: AUTOMATION_LIMITS.maxSubjects + 1 }, (_item, index) =>
      reading(`n${index}`, null),
    );
    expect(() => saved.apply("s", { readings }, NOW)).toThrow(EventCapacityError);
    expect(saved.following("s")).toBe(false);
  });

  test("something replaced while full does not leave it stuck", async () => {
    const saved = await ledger();
    const full = Array.from({ length: AUTOMATION_LIMITS.maxSubjects }, (_item, index) =>
      reading(`n${index}`, "1"),
    );
    saved.apply("s", { readings: full }, NOW);
    // One more than fits: refused whole, with nothing published or forgotten.
    const over = { readings: [...full, reading("new", "1")] };
    expect(() => saved.apply("s", over, NOW)).toThrow(EventCapacityError);
    expect(saved.head()).toBe(0);
    // Replacing one makes room at once.
    const replaced = { readings: [...full.slice(1), reading("new", "1")] };
    expect(saved.apply("s", replaced, NOW).published).toBe(1);
    expect(saved.previous("s", "n0")).toBeNull();
  });

  test("a refused reading still notes what is gone, so it fits later", async () => {
    const saved = await ledger();
    const half = AUTOMATION_LIMITS.maxSubjects / 2;
    const many = (name: string, count: number) => ({
      readings: Array.from({ length: count }, (_item, index) => reading(`${name}${index}`, null)),
    });
    saved.apply("s", many("a", half), NOW);
    saved.apply("t", many("b", half), NOW);
    expect(() => saved.apply("s", many("c", half + 1), NOW)).toThrow(EventCapacityError);
    // What nobody follows any more is let go as well.
    saved.unfollow(["t"], NOW);
    expect(saved.apply("s", many("c", half + 1), NOW).published).toBe(0);
    saved.apply("s", many("c", 1), NOW + 8 * 24 * 60 * 60_000);
    expect(saved.previous("t", "b0")).toBeNull();
    expect(saved.previous("s", "a0")).toBeNull();
  });

  test("an event only kept is remembered and never published", async () => {
    const saved = await ledger();
    const kept = reading("a", "1");
    kept.events[0] = { ...kept.events[0]!, kept: true } as never;
    saved.apply("s", { readings: [reading("a", null)] }, NOW);
    expect(saved.apply("s", { readings: [kept] }, NOW).published).toBe(0);
    expect(saved.apply("s", { readings: [reading("a", "1")] }, NOW).published).toBe(0);
    expect(saved.apply("s", { readings: [reading("a", "2")] }, NOW).published).toBe(1);
  });

  test("attributes an event to the automations behind its request and its environment", async () => {
    const saved = await ledger();
    saved.apply("s", { readings: [] }, NOW);
    saved.recordCauses(["request:r1"], ["one"], NOW);
    saved.recordCauses(["environment:e1"], ["one", "two"], NOW);
    const caused = reading("a", "1", { environmentId: "e1" });
    caused.events[0] = { ...caused.events[0]!, causes: ["request:r1"] } as never;
    saved.apply("s", { readings: [caused, reading("b", "1")] }, NOW);
    expect(saved.since(0).events.map((event) => event.chain)).toEqual([["one", "two"], undefined]);
  });
});

describe("AutomationEventService", () => {
  test("a hint refreshes soon, and stop ends every timer and watch", async () => {
    let reads = 0;
    let changed = () => {};
    let watching = 0;
    const second = Promise.withResolvers<void>();
    const source: EventSource = {
      id: "s",
      types: [
        {
          name: "thing.happened",
          area: "things",
          areaLabel: "Things",
          label: "Happened",
          description: "",
          about: "thing",
          fields: [],
          targets: [],
          signal: "neutral",
          check: "",
        },
      ],
      read: async () => {
        reads += 1;
        if (reads === 2) second.resolve();
        return { readings: [] };
      },
      watch: (callback) => {
        changed = callback;
        watching += 1;
        return () => {
          watching -= 1;
        };
      },
    };
    const service = new AutomationEventService({
      ledger: await ledger(),
      sources: [source],
      isWriter: () => true,
      enabled: () => true,
    });
    let interested = true;
    service.attach(
      () => new Set(interested ? ["thing.happened"] : []),
      () => undefined,
    );
    service.start();
    await service.idle();
    expect({ reads, watching }).toEqual({ reads: 1, watching: 1 });
    changed();
    changed();
    await second.promise;
    await service.idle();
    expect(reads).toBe(2);
    // Nothing is read for its own sake.
    interested = false;
    service.refresh();
    await service.idle();
    expect(reads).toBe(2);
    changed();
    await service.stop();
    changed();
    expect(watching).toBe(0);
    expect(service["hintTimer"]).toBeNull();
    expect(service["sweepTimer"]).toBeNull();
    expect(
      () => new AutomationEventService({ ...service["options"], sources: [source, source] }),
    ).toThrow(/declared twice/);
  });
});
