import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  SCHEDULED_JOB_LIMITS,
  type ScheduleAction,
  type ScheduledJob,
  type ScheduleFire,
  type ScheduleOwner,
} from "@orkestrator/protocol/scheduled-jobs";
import { newAutomationWatchState } from "@orkestrator/protocol/automation-events";
import { StorageService } from "../storage/service.js";
import type { ScheduledJobExecutor } from "./executor.js";
import { SCHEDULE_RECEIPTS_STORE } from "./layout.js";
import type { FireResult } from "./model.js";
import { finishedToRemove, isRemovable } from "./retention.js";
import { ScheduledJobService, type ScheduledJobWarning } from "./service.js";
import { ScheduleConflictError, ScheduledJobCapacityError } from "./store.js";
import { storageDatabase } from "../storage/test-support.js";

/**
 * What counts towards the limits, which finished schedules leave on their
 * own, and that the request behind a removed one still cannot run twice.
 */

const OPERATOR: ScheduleOwner = { kind: "operator" };
const COORDINATOR: ScheduleOwner = {
  kind: "coordinator",
  projectId: "p1",
  coordinatorId: "c1",
  conversationId: "main",
  role: "main",
};
const SIDE: ScheduleOwner = { ...COORDINATOR, conversationId: "side-1", role: "side" };
const AGENT: ScheduleOwner = {
  kind: "agent",
  projectId: "p1",
  environmentId: "env-1",
  tabId: "t1",
};
const MAIL: ScheduleAction = {
  kind: "action",
  action: "send_message",
  input: { toEnvironmentId: "env-9", toTabId: "t9", body: "look" },
};
const T0 = Date.parse("2026-10-25T10:00:00Z");
const DAY = 24 * 60 * 60_000;
const { maxPerOwner, maxFinishedPerOwner, finishedRetentionMs } = SCHEDULED_JOB_LIMITS;

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function backend() {
  const root = await mkdtemp(path.join(os.tmpdir(), "ork-schedule-retention-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const storage = new StorageService(root);
  await storage.init();
  cleanups.push(() => storage.close());
  const clock = { now: T0 };
  const fired: string[] = [];
  const warnings: ScheduledJobWarning[] = [];
  const outcome: { next: FireResult } = { next: { ok: true, outcome: {} } };
  const service = new ScheduledJobService({
    store: storage.scheduledJobStore(),
    executor: {
      validate: async () => {},
      execute: async (_job: ScheduledJob, fire: ScheduleFire) => {
        fired.push(fire.fireId);
        return outcome.next;
      },
    } as unknown as ScheduledJobExecutor,
    now: () => clock.now,
    defaultTimeZone: () => "UTC",
    log: (warning) => warnings.push(warning),
  });
  const tick = async () => {
    await service.tick();
    await service.idle();
  };
  return {
    storage,
    store: storage.scheduledJobStore(),
    service,
    clock,
    fired,
    outcome,
    tick,
    warnings,
  };
}

let serial = 0;
/** A stored record; a finished one-shot that worked unless `patch` says otherwise. */
function job(patch: Partial<ScheduledJob> = {}): ScheduledJob {
  const at = new Date(T0).toISOString();
  serial += 1;
  return {
    version: 1,
    id: `sch_${serial}`,
    name: "n",
    owner: COORDINATOR,
    ownerKey: "coordinator:c1",
    ownerLabel: "Coordinator",
    trigger: { kind: "once", at },
    timeZone: "UTC",
    action: MAIL,
    catchUpMinutes: 15,
    state: "completed",
    nextFireAt: null,
    fires: [fire("succeeded")],
    fireCount: 1,
    revision: 1,
    createdAt: at,
    updatedAt: at,
    ...patch,
  };
}

function fire(state: ScheduleFire["state"]): ScheduleFire {
  return {
    fireId: `f-${state}`,
    kind: "scheduled",
    scheduledFor: new Date(T0).toISOString(),
    state,
    attempts: 1,
  };
}

function seed(store: ReturnType<StorageService["scheduledJobStore"]>, value: ScheduledJob) {
  store.mutate(value.id, () => ({ result: undefined, value }));
  return value;
}

describe("what counts towards the limits", () => {
  test("a coordinator whose stored schedules are mostly finished can set another", async () => {
    const { store, service } = await backend();
    for (let index = 0; index < maxPerOwner - 3; index += 1) seed(store, job());
    for (let index = 0; index < 3; index += 1) {
      await service.create(COORDINATOR, { at: "+1h", action: MAIL });
    }
    expect(service.list(COORDINATOR)).toHaveLength(maxPerOwner);
    const { job: created } = await service.create(COORDINATOR, { at: "+1h", action: MAIL }, "more");
    expect(created.state).toBe("active");
    expect(service.list(COORDINATOR)).toHaveLength(maxPerOwner + 1);
  });

  test("active and paused ones all count, and the refusal says what to do", async () => {
    const { service } = await backend();
    for (let index = 0; index < maxPerOwner; index += 1) {
      await service.create(COORDINATOR, {
        cron: "0 3 * * *",
        action: MAIL,
        paused: index % 2 === 0,
      });
    }
    const refused = service.create(COORDINATOR, { at: "+1h", action: MAIL });
    await expect(refused).rejects.toThrow(ScheduledJobCapacityError);
    await expect(refused).rejects.toThrow(
      /already has 50 active or paused schedules.*cancel one you no longer need with cancel_schedule/,
    );
    // Another owner has its own room.
    await service.create(SIDE, { at: "+1h", action: MAIL });
  });

  test("a finished schedule given a new time needs room like a new one", async () => {
    const { store, service } = await backend();
    const finished = seed(store, job());
    for (let index = 0; index < maxPerOwner; index += 1) {
      await service.create(COORDINATOR, { at: "+1h", action: MAIL });
    }
    await expect(service.update(COORDINATOR, finished.id, { at: "+2h" })).rejects.toThrow(
      ScheduledJobCapacityError,
    );
    expect(service.get(COORDINATOR, finished.id).state).toBe("completed");
    // What already counts stays editable at the limit, and a finished one can be renamed.
    const active = service.list(COORDINATOR).find((item) => item.state === "active")!;
    await service.update(COORDINATOR, active.id, { at: "+3h" });
    await service.update(COORDINATOR, finished.id, { name: "renamed" });
  });

  test("competing creates cannot pass the limit together", async () => {
    const { service } = await backend();
    for (let index = 0; index < maxPerOwner - 1; index += 1) {
      await service.create(COORDINATOR, { at: "+1h", action: MAIL });
    }
    const results = await Promise.allSettled([
      service.create(COORDINATOR, { at: "+1h", action: MAIL }),
      service.create(COORDINATOR, { at: "+1h", action: MAIL }),
    ]);
    expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
  });

  test("failed ones are kept, up to a bound on stored rows", async () => {
    const { store, service } = await backend();
    for (let index = 0; index < SCHEDULED_JOB_LIMITS.maxStoredPerOwner; index += 1) {
      seed(store, job({ fires: [fire("failed")] }));
    }
    await expect(service.create(COORDINATOR, { at: "+1h", action: MAIL })).rejects.toThrow(
      /300 stored schedules.*cancel_schedule/,
    );
    await service.create(SIDE, { at: "+1h", action: MAIL });
  });
});

describe("which finished schedules may go", () => {
  const event = (repeat: boolean, watch: Partial<ScheduledJob["watch"] & object> = {}) => ({
    version: 2 as const,
    trigger: {
      kind: "event",
      on: [],
      wait: "any",
      repeat,
      labels: {},
    } as unknown as ScheduledJob["trigger"],
    watch: { ...newAutomationWatchState(), finished: "fired" as const, ...watch },
  });
  const cases: Array<[string, Partial<ScheduledJob>, boolean]> = [
    ["a one-shot that worked", {}, true],
    ["one that failed", { fires: [fire("failed")] }, false],
    ["one that was missed", { fires: [fire("skipped")] }, false],
    ["one run again and failed", { fires: [fire("succeeded"), fire("failed")] }, false],
    ["one being run again", { fires: [fire("succeeded"), fire("pending")] }, false],
    ["an active one", { state: "active" }, false],
    ["a paused one", { state: "paused" }, false],
    ["a finished repeating one", { trigger: { kind: "cron", expression: "0 3 * * *" } }, false],
    ["a one-time event that fired", event(false), true],
    [
      "a one-time event that was called off",
      { ...event(false, { finished: "until" }), fires: [] },
      true,
    ],
    ["a repeating event", event(true), false],
    [
      "an event with something left to tell",
      event(false, {
        notices: [
          { id: "n", kind: "result", channel: "alerts", title: "t", body: "b", at: "" },
        ] as unknown as NonNullable<ScheduledJob["watch"]>["notices"],
      }),
      false,
    ],
  ];
  for (const [name, patch, expected] of cases) {
    test(`${name}: ${expected ? "yes" : "no"}`, () => {
      const value = job(patch);
      expect(isRemovable(value)).toBe(expected);
      expect(finishedToRemove([value], T0 + 10 * finishedRetentionMs)).toEqual(
        expected ? [value.id] : [],
      );
    });
  }

  test("the newest are kept for each owner and in all", () => {
    const at = (index: number) => new Date(T0 + index * 1000).toISOString();
    const mine = Array.from({ length: maxFinishedPerOwner + 2 }, (_, index) =>
      job({ updatedAt: at(index) }),
    );
    const other = job({ ownerKey: "env:env-1", updatedAt: at(0) });
    expect(finishedToRemove([...mine, other], T0 + DAY)).toEqual([mine[0]!.id, mine[1]!.id]);

    const many = Array.from({ length: SCHEDULED_JOB_LIMITS.maxFinished + 1 }, (_, index) =>
      job({ ownerKey: `env:env-${index}`, updatedAt: at(index) }),
    );
    expect(finishedToRemove(many, T0 + DAY)).toEqual([many[0]!.id]);
  });
});

describe("removal by the scheduler", () => {
  test("a finished timer is listed with its outcome for a week, then goes on its own", async () => {
    const { storage, service, clock, tick } = await backend();
    const { job: timer } = await service.create(COORDINATOR, { at: "+1m", action: MAIL }, "r1");
    const { job: repeating } = await service.create(COORDINATOR, {
      cron: "0 3 * * *",
      action: MAIL,
    });
    const { job: paused } = await service.create(COORDINATOR, {
      at: "+1h",
      action: MAIL,
      paused: true,
    });
    clock.now += 60_000;
    await tick();
    clock.now += finishedRetentionMs;
    await tick();
    expect(service.list(COORDINATOR).find((item) => item.id === timer.id)).toMatchObject({
      state: "completed",
      lastFire: { state: "succeeded" },
    });
    const changed: string[] = [];
    storage.addResourceChangeListener((event) => {
      if (event.resource === "scheduled-job") changed.push(event.id!);
    });
    clock.now += 1;
    await tick();
    expect(changed).toContain(timer.id);
    expect(
      service
        .list(COORDINATOR)
        .map((item) => item.id)
        .sort(),
    ).toEqual([repeating.id, paused.id].sort());
  });

  test("a failed timer stays", async () => {
    const { service, clock, outcome, tick } = await backend();
    outcome.next = { ok: false, error: { code: "gone", message: "No such tab" } };
    const { job: timer } = await service.create(COORDINATOR, { at: "+1m", action: MAIL });
    clock.now += 60_000;
    await tick();
    clock.now += 10 * finishedRetentionMs;
    await tick();
    expect(service.get(COORDINATOR, timer.id)).toMatchObject({
      state: "completed",
      fires: [{ state: "failed" }],
    });
  });

  test("months of use leave a bounded list", async () => {
    const { service, clock, fired, tick } = await backend();
    const perDay = 9;
    for (let day = 0; day < 30; day += 1) {
      for (let index = 0; index < perDay; index += 1) {
        const owner = index % 3 === 0 ? SIDE : COORDINATOR;
        await service.create(owner, { at: "+1h", action: MAIL }, `d${day}-${index}`);
      }
      clock.now += 60 * 60_000;
      // At most four fires start in one tick.
      for (let round = 0; round < 3; round += 1) await tick();
      clock.now += DAY - 60 * 60_000;
    }
    await tick();
    expect(new Set(fired).size).toBe(30 * perDay);
    expect(fired).toHaveLength(30 * perDay);
    // The side agent's go by age, the main coordinator's by number or age.
    expect(service.list(SIDE).length).toBeLessThanOrEqual(3 * 7);
    expect(service.list(OPERATOR).length).toBeLessThanOrEqual(perDay * 7);
    expect(service.list(OPERATOR).length).toBeGreaterThan(perDay * 5);
  });

  test("one that cannot be removed is reported and does not stop the others", async () => {
    const { store, service, clock, tick, warnings } = await backend();
    const [first, second] = [seed(store, job()), seed(store, job())];
    clock.now += 2 * finishedRetentionMs;
    const removal = spyOn(store, "removeFinished").mockImplementationOnce(() => {
      throw new Error("storage unavailable");
    });
    await tick();
    removal.mockRestore();
    const failed = warnings[0]!.jobId!;
    expect(warnings).toEqual([{ event: "job.remove-failed", jobId: failed }]);
    expect(service.list(OPERATOR).map((item) => item.id)).toEqual([failed]);
    expect([first.id, second.id]).toContain(failed);
    await tick();
    expect(service.list(OPERATOR)).toHaveLength(0);
  });

  test("one given a new time after it was picked is not removed", async () => {
    const { store, service } = await backend();
    const finished = seed(store, job());
    await service.update(COORDINATOR, finished.id, { at: "+1h" });
    expect(store.removeFinished(finished.id)).toBe(false);
    expect(service.get(COORDINATOR, finished.id).state).toBe("active");
  });
});

describe("a repeated request after its schedule was removed", () => {
  async function removed(owner: ScheduleOwner) {
    const bench = await backend();
    const input = { at: "+1m", action: MAIL };
    const { job: timer } = await bench.service.create(owner, input, "wake-1");
    bench.clock.now += 60_000;
    await bench.tick();
    bench.clock.now += finishedRetentionMs + 1;
    await bench.tick();
    expect(bench.service.list(OPERATOR)).toHaveLength(0);
    return { ...bench, input, timer, receipts: () => receiptIds(bench.storage) };
  }
  const receiptIds = (storage: StorageService) =>
    storageDatabase(storage)
      .rows(SCHEDULE_RECEIPTS_STORE)
      .list({ values: false })
      .map((row) => row.key);

  test("creates and fires nothing, however late, and says why", async () => {
    const { store, service, input, timer, clock, fired, tick, storage } =
      await removed(COORDINATOR);
    clock.now += 365 * DAY;
    await expect(service.create(COORDINATOR, input, "wake-1")).rejects.toThrow(
      /already used.*finished.*new requestId/,
    );
    // Also where the check before the insert was passed already.
    expect(() =>
      store.mutate(timer.id, () => ({ result: undefined, value: { ...timer } })),
    ).toThrow(ScheduleConflictError);
    clock.now += DAY;
    await tick();
    expect(fired).toHaveLength(1);
    expect(service.list(OPERATOR)).toHaveLength(0);
    // The receipt holds nothing of what was scheduled.
    const row = storageDatabase(storage).rows(SCHEDULE_RECEIPTS_STORE).get(timer.id)!;
    expect(JSON.parse(row)).toEqual({ ownerKey: "coordinator:c1", projectId: "p1" });
    // Another key, or the same key of another owner, is another request.
    await service.create(COORDINATOR, input, "wake-2");
    await service.create(SIDE, input, "wake-1");
  });

  test("the receipt and the removal are written together", async () => {
    const { storage, store, service, clock, tick } = await backend();
    const { job: timer } = await service.create(COORDINATOR, { at: "+1m", action: MAIL }, "w");
    clock.now += 60_000;
    await tick();
    const database = storageDatabase(storage);
    const original = database.updateStoreRow.bind(database);
    const write = spyOn(database, "updateStoreRow").mockImplementation(((
      ...args: Parameters<typeof original>
    ) => {
      const result = original(...args);
      if (args[0] === SCHEDULE_RECEIPTS_STORE) throw new Error("disk full");
      return result;
    }) as typeof database.updateStoreRow);
    expect(() => store.removeFinished(timer.id)).toThrow("disk full");
    write.mockRestore();
    expect(store.get(timer.id)).not.toBeNull();
    expect(receiptIds(storage)).toEqual([]);
  });

  test("receipts leave with their owner", async () => {
    const agent = await removed(AGENT);
    expect(agent.receipts()).toEqual([agent.timer.id]);
    agent.service.environmentDeleted("env-2");
    expect(agent.receipts()).toHaveLength(1);
    agent.service.environmentDeleted("env-1");
    expect(agent.receipts()).toEqual([]);

    const side = await removed(SIDE);
    side.service.coordinatorConversationClosed("c1", "side-1");
    expect(side.receipts()).toEqual([]);

    const main = await removed(COORDINATOR);
    main.service.projectRemoved("p2");
    expect(main.receipts()).toHaveLength(1);
    main.service.projectRemoved("p1");
    expect(main.receipts()).toEqual([]);
  });
});
