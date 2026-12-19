/**
 * The push layer's settled-read share (`observeSession`): while a session is
 * observed, the read a viewer sends after a frame takes the observer's answer
 * instead of a second provider read; nothing else changes.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { installControlledTimeout } from "../../../../../tests/helpers/controlled-timeout.js";
import { NativeAgentProgressiveReads, OBSERVED_SETTLED_SHARE_MS } from "./progressive-reads.js";
import { isProgressiveReadCancelled } from "./progressive-admission.js";
import { nativeAgentSessionStorageKey } from "./session-key.js";

const SESSION = "env\u0000claude\u0000tab";
const KEY = `${SESSION}\u0000progressive-v1\u0000state`;

const instances: NativeAgentProgressiveReads[] = [];
afterEach(() => {
  for (const instance of instances.splice(0)) instance.clear();
});

function reads() {
  const projectionEpochs = new Map<string, number>();
  const instance = new NativeAgentProgressiveReads({
    host: {},
    storage: {},
    projectionEpochs,
    invalidateProjection: () => {},
    releaseForgottenProjectionEpochs: () => {},
  } as never);
  instances.push(instance);
  let providerReads = 0;
  const read = async () => {
    providerReads += 1;
    return { value: providerReads };
  };
  return { instance, projectionEpochs, read, providerReads: () => providerReads };
}

describe("forced reads under load", () => {
  test("Retry waits for capacity and equivalent requests share the first free slot", async () => {
    const r = reads();
    const gate = Promise.withResolvers<void>();
    const busy = Array.from({ length: 8 }, (_, i) =>
      r.instance.progressiveRead(String(i), () => gate.promise),
    );
    const refresh = (force: boolean) =>
      r.instance.progressiveReadCovering(KEY, SESSION, 0, force, r.read);
    await expect(refresh(false)).rejects.toThrow("overloaded");
    const retries = Promise.all([refresh(true), refresh(true)]);
    expect(r.providerReads()).toBe(0);
    gate.resolve();
    await Promise.all(busy);
    expect(await retries).toEqual([{ value: 1 }, { value: 1 }]);
    expect(r.providerReads()).toBe(1);
  });

  test("a queued forced read runs in its own open's context, not the one freeing the slot", async () => {
    const { activeRead } = await import("@orkestrator/protocol/node/open-timing");
    const r = reads();
    const gate = Promise.withResolvers<void>();
    const openA = { openId: crypto.randomUUID() };
    const openB: { openId: string; admissionMs?: number } = { openId: crypto.randomUUID() };
    // Open A saturates every slot; its reads' `finally` drains the queue.
    const busy = activeRead.run(openA, () =>
      Promise.all(
        Array.from({ length: 8 }, (_, i) =>
          r.instance.progressiveRead(String(i), () => gate.promise),
        ),
      ),
    );
    let seenBy: string | undefined;
    const forced = activeRead.run(openB, () =>
      r.instance.progressiveReadCovering(KEY, SESSION, 0, true, async () => {
        seenBy = activeRead.getStore()?.openId;
        return { value: 1 };
      }),
    );
    // A read queued with no open runs with none, whoever releases it.
    let unmeasuredSaw: unknown = "unset";
    const unmeasured = r.instance.progressiveReadCovering(
      `${SESSION}\u0000progressive-v1\u0000transcript:x`,
      SESSION,
      0,
      true,
      async () => {
        unmeasuredSaw = activeRead.getStore();
        return { value: 2 };
      },
    );
    await Bun.sleep(5);
    activeRead.run(openA, () => gate.resolve());
    await busy;
    await Promise.all([forced, unmeasured]);
    expect(seenBy).toBe(openB.openId);
    expect(unmeasuredSaw).toBeUndefined();
    // The queued wait is charged to B.
    expect(openB.admissionMs).toBeGreaterThanOrEqual(4);
    expect(openA).not.toHaveProperty("admissionMs");
  });

  test("a forced read can recover from the per-key join limit", async () => {
    const r = reads();
    const gate = Promise.withResolvers<void>();
    const busy = Array.from({ length: 33 }, () =>
      r.instance.progressiveRead(KEY, () => gate.promise, SESSION),
    );
    await expect(r.instance.progressiveRead(KEY, r.read, SESSION)).rejects.toThrow("overloaded");
    const retry = r.instance.progressiveReadCovering(KEY, SESSION, 0, true, r.read);
    gate.resolve();
    await Promise.all(busy);
    expect(await retry).toEqual({ value: 1 });
    expect(r.instance.forTesting().progressiveReadWaiterCount()).toBe(0);
  });

  test("caps the queue and cancels waiting retries on shutdown", async () => {
    const r = reads();
    const gate = Promise.withResolvers<void>();
    const busy = Array.from({ length: 8 }, (_, i) =>
      r.instance.progressiveRead(String(i), () => gate.promise),
    );
    const retry = () => r.instance.progressiveReadCovering(KEY, SESSION, 0, true, r.read);
    const queued = Promise.allSettled(Array.from({ length: 32 }, retry));
    try {
      await expect(retry()).rejects.toThrow("overloaded");
      const settling = r.instance.settle();
      expect((await queued).every((answer) => answer.status === "rejected")).toBe(true);
      gate.resolve();
      await settling;
      expect(r.providerReads()).toBe(0);
    } finally {
      gate.resolve();
      await Promise.all(busy);
    }
  });

  test("a timed out retry never runs later", async () => {
    const r = reads();
    const timeout = installControlledTimeout(2_000);
    const gate = Promise.withResolvers<void>();
    const busy = Array.from({ length: 8 }, (_, i) =>
      r.instance.progressiveRead(String(i), () => gate.promise),
    );
    try {
      const retry = r.instance.progressiveReadCovering(KEY, SESSION, 0, true, r.read);
      expect(timeout.advance()).toBe(1);
      await expect(retry).rejects.toThrow("overloaded");
    } finally {
      gate.resolve();
      await Promise.all(busy);
      timeout.restore();
    }
    expect(r.providerReads()).toBe(0);
  });
});

describe("forced reads, epochs and follow-ups", () => {
  const OTHER = `env\u0000claude\u0000other\u0000progressive-v1\u0000state`;
  const OTHER_SESSION = "env\u0000claude\u0000other";

  /** Seven unrelated sources held open, plus a probe of the live source count. */
  function holdSeven(r: ReturnType<typeof reads>) {
    const gate = Promise.withResolvers<void>();
    const busy = Array.from({ length: 7 }, (_, i) =>
      r.instance.progressiveRead(`held-${i}`, () => gate.promise),
    );
    return {
      release: async () => {
        gate.resolve();
        await Promise.all(busy);
      },
    };
  }

  test("an invalidated read keeps its slot for its follow-up over a queued forced read", async () => {
    const r = reads();
    const held = holdSeven(r);
    let maxSources = 0;
    const sample = () => {
      maxSources = Math.max(maxSources, r.instance.forTesting().sourceReadCount());
    };
    const eighth = Promise.withResolvers<void>();
    let stateReads = 0;
    let otherReads = 0;
    let otherReadsAtFollowUp: number | undefined;
    const stateRead = async () => {
      stateReads += 1;
      sample();
      if (stateReads === 1) await eighth.promise;
      else otherReadsAtFollowUp = otherReads;
      return { state: stateReads };
    };
    try {
      const invalidated = r.instance.progressiveReadCovering(KEY, SESSION, 0, false, stateRead);
      r.projectionEpochs.set(SESSION, 1);
      const queued = r.instance.progressiveReadCovering(OTHER, OTHER_SESSION, 0, true, async () => {
        otherReads += 1;
        sample();
        return { other: otherReads };
      });
      expect(r.instance.forTesting().forcedQueueSize()).toBe(1);
      eighth.resolve();
      // The follow-up reads current data; the queued read waits for a slot
      // rather than taking the one the invalidated read held for it.
      expect(await invalidated).toEqual({ state: 2 });
      expect(otherReadsAtFollowUp).toBe(0);
      expect(r.instance.forTesting().followUpReservations.size).toBe(0);
      expect(await queued).toEqual({ other: 1 });
      expect(maxSources).toBeLessThanOrEqual(8);
    } finally {
      await held.release();
    }
  });

  test("an unused follow-up reservation is released to the queue", async () => {
    const r = reads();
    const held = holdSeven(r);
    const eighth = Promise.withResolvers<void>();
    try {
      // The slot is held for a follow-up when the read settles, but a failed
      // read has none, so the queued read for another key gets it.
      const invalidated = r.instance.progressiveReadCovering(KEY, SESSION, 0, false, async () => {
        await eighth.promise;
        throw new Error("provider failed");
      });
      r.projectionEpochs.set(SESSION, 1);
      const queued = r.instance.progressiveReadCovering(OTHER, OTHER_SESSION, 0, true, r.read);
      eighth.resolve();
      await expect(invalidated).rejects.toThrow("provider failed");
      expect(await queued).toEqual({ value: 1 });
      expect(r.instance.forTesting().followUpReservations.size).toBe(0);
      expect(r.instance.forTesting().sourceReadCount()).toBe(7);
    } finally {
      await held.release();
    }
  });

  test("an epoch change while queued is covered by the read admission starts", async () => {
    const r = reads();
    const gate = Promise.withResolvers<void>();
    const busy = Array.from({ length: 8 }, (_, i) =>
      r.instance.progressiveRead(String(i), () => gate.promise),
    );
    const retry = r.instance.progressiveReadCovering(KEY, SESSION, 0, true, r.read);
    r.projectionEpochs.set(SESSION, 1);
    gate.resolve();
    await Promise.all(busy);
    expect(await retry).toEqual({ value: 1 });
    expect(r.providerReads()).toBe(1);
  });

  test("an epoch change during an admitted read still runs a follow-up", async () => {
    const r = reads();
    const gate = Promise.withResolvers<void>();
    const busy = Array.from({ length: 8 }, (_, i) =>
      r.instance.progressiveRead(String(i), () => gate.promise),
    );
    const running = Promise.withResolvers<void>();
    const hold = Promise.withResolvers<void>();
    let calls = 0;
    const read = async () => {
      calls += 1;
      if (calls === 1) {
        running.resolve();
        await hold.promise;
      }
      return { value: calls };
    };
    const retry = r.instance.progressiveReadCovering(KEY, SESSION, 0, true, read);
    gate.resolve();
    await Promise.all(busy);
    await running.promise;
    r.projectionEpochs.set(SESSION, 1);
    hold.resolve();
    expect(await retry).toEqual({ value: 2 });
    expect(calls).toBe(2);
  });

  test("a read that queues again keeps the deadline of its first arrival", async () => {
    const r = reads();
    const timeout = installControlledTimeout(2_000);
    const gate = Promise.withResolvers<void>();
    const busy = Array.from({ length: 7 }, (_, i) =>
      r.instance.progressiveRead(String(i), () => gate.promise),
    );
    // Discovery reads take no source slot; sixteen of them with 32 joiners
    // each reach the process-wide join limit, which queues the retry.
    const discovery = Array.from({ length: 16 }, () => Promise.withResolvers<void>());
    const joined = discovery.flatMap((held, i) =>
      Array.from({ length: 33 }, () =>
        r.instance.progressiveRead(
          `d${i}\u0000progressive-v1\u0000discovery:x`,
          () => held.promise,
        ),
      ),
    );
    const older = Promise.withResolvers<void>();
    const olderRead = r.instance.progressiveRead(KEY, () => older.promise, SESSION);
    const refill = Promise.withResolvers<void>();
    const refills: Promise<unknown>[] = [];
    try {
      const retry = r.instance.progressiveReadCovering(KEY, SESSION, 0, true, r.read);
      expect(r.instance.forTesting().forcedQueueSize()).toBe(1);
      // While it waits the session moves on, so on admission it must not join
      // the read that started before that.
      r.projectionEpochs.set(SESSION, 1);
      discovery[0]!.resolve();
      await Promise.all(joined.slice(0, 33));
      expect(r.instance.forTesting().forcedQueueSize()).toBe(0);
      // When the older read ends the limit is refilled before the retry
      // re-checks, so it queues a second time.
      void olderRead.then(() => {
        refills.push(r.instance.progressiveRead("refill", () => refill.promise));
      });
      older.resolve();
      await olderRead;
      // The retry resumes once its drain join settles, a few microtasks later.
      for (let i = 0; i < 10 && r.instance.forTesting().forcedQueueSize() === 0; i += 1) {
        await Promise.resolve();
      }
      expect(r.instance.forTesting().forcedQueueSize()).toBe(1);
      // One deadline from first arrival: a second timer at this delay would
      // throw, and advancing the first ends the wait.
      expect(timeout.pendingCount()).toBe(1);
      expect(timeout.advance()).toBe(1);
      await expect(retry).rejects.toThrow("overloaded");
    } finally {
      gate.resolve();
      refill.resolve();
      for (const held of discovery) held.resolve();
      await Promise.all([...busy, ...joined, ...refills]);
      timeout.restore();
    }
    expect(r.providerReads()).toBe(0);
  });

  test("clear and environment deletion cancel queued forced reads", async () => {
    const r = reads();
    const gate = Promise.withResolvers<void>();
    const busy = Array.from({ length: 8 }, (_, i) =>
      r.instance.progressiveRead(String(i), () => gate.promise),
    );
    try {
      r.instance.progressiveRequests.set(SESSION, {
        environmentId: "env",
        readers: 1,
        forgotten: false,
      });
      const deleted = r.instance.progressiveReadCovering(KEY, SESSION, 0, true, r.read);
      const kept = r.instance.progressiveReadCovering(OTHER, OTHER_SESSION, 0, true, r.read);
      r.instance.collectEnvironmentSessions("env", new Set());
      await expect(deleted).rejects.toThrow("overloaded");
      expect(r.instance.forTesting().forcedQueueSize()).toBe(1);
      r.instance.clear();
      await expect(kept).rejects.toThrow("overloaded");
      expect(r.instance.forTesting().forcedQueueSize()).toBe(0);
    } finally {
      gate.resolve();
      await Promise.all(busy);
    }
    expect(r.providerReads()).toBe(0);
  });
});

describe("observed settled reads", () => {
  test("an unobserved session reads the provider every time", async () => {
    const r = reads();
    await r.instance.progressiveReadCovering(KEY, SESSION, 0, false, r.read);
    await r.instance.progressiveReadCovering(KEY, SESSION, 0, false, r.read);
    expect(r.providerReads()).toBe(2);
  });

  test("an observed session answers the next read from the settled one, within the window", async () => {
    const r = reads();
    const stop = r.instance.observeSession(SESSION);
    const first = await r.instance.progressiveReadCovering(KEY, SESSION, 0, false, r.read);
    const second = await r.instance.progressiveReadCovering(KEY, SESSION, 0, false, r.read);
    expect(second).toBe(first);
    expect(r.providerReads()).toBe(1);
    stop();
    await r.instance.progressiveReadCovering(KEY, SESSION, 0, false, r.read);
    expect(r.providerReads()).toBe(2);
  });

  test("the share expires", async () => {
    const r = reads();
    let now = 1_000;
    r.instance.forTesting().setObservedShareClock(() => now);
    r.instance.observeSession(SESSION);
    await r.instance.progressiveReadCovering(KEY, SESSION, 0, false, r.read);
    now += OBSERVED_SETTLED_SHARE_MS - 1;
    await r.instance.progressiveReadCovering(KEY, SESSION, 0, false, r.read);
    expect(r.providerReads()).toBe(1);
    now += 1;
    await r.instance.progressiveReadCovering(KEY, SESSION, 0, false, r.read);
    expect(r.providerReads()).toBe(2);
  });

  test("forced and fresh-source reads, a moved epoch and a wake all go to the provider", async () => {
    const r = reads();
    r.instance.observeSession(SESSION);
    await r.instance.progressiveReadCovering(KEY, SESSION, 0, false, r.read);
    await r.instance.progressiveReadCovering(KEY, SESSION, 0, true, r.read);
    expect(r.providerReads()).toBe(2);
    await r.instance.progressiveReadCovering(KEY, SESSION, 0, false, r.read, true);
    expect(r.providerReads()).toBe(3);

    r.projectionEpochs.set(SESSION, 1);
    await r.instance.progressiveReadCovering(KEY, SESSION, 1, false, r.read);
    expect(r.providerReads()).toBe(4);

    r.instance.forgetObservedSettled(SESSION);
    await r.instance.progressiveReadCovering(KEY, SESSION, 1, false, r.read);
    expect(r.providerReads()).toBe(5);
    // And the identity change itself drops it.
    r.instance.forgetSession(SESSION, 2);
    r.projectionEpochs.set(SESSION, 2);
    await r.instance.progressiveReadCovering(KEY, SESSION, 2, false, r.read);
    expect(r.providerReads()).toBe(6);
  });

  test("observer ticks fetch from the source and share the new value with viewers", async () => {
    const r = reads();
    const stop = r.instance.observeSession(SESSION);
    const observe = () =>
      r.instance.progressiveReadCovering(KEY, SESSION, 0, false, r.read, false, true);
    expect(await observe()).toEqual({ value: 1 });
    expect(await observe()).toEqual({ value: 2 });
    expect(await r.instance.progressiveReadCovering(KEY, SESSION, 0, false, r.read)).toEqual({
      value: 2,
    });
    expect(r.providerReads()).toBe(2);
    stop();
  });

  test("a wake cannot be refilled by an older read, and the observer gets fresh source work", async () => {
    const r = reads();
    const stop = r.instance.observeSession(SESSION);
    const old = Promise.withResolvers<{ value: number }>();
    const first = r.instance.progressiveReadCovering(KEY, SESSION, 0, false, () => old.promise);
    r.instance.forgetObservedSettled(SESSION);
    const observer = r.instance.progressiveReadCovering(
      KEY,
      SESSION,
      0,
      false,
      r.read,
      false,
      true,
    );
    old.resolve({ value: 99 });
    expect(await first).toEqual({ value: 99 });
    expect(await observer).toEqual({ value: 1 });
    expect(await r.instance.progressiveReadCovering(KEY, SESSION, 0, false, r.read)).toEqual({
      value: 1,
    });
    stop();
  });

  test("a bridge hint keeps the observer's answer for the viewers but gives the observer fresh work", async () => {
    const r = reads();
    const stop = r.instance.observeSession(SESSION);
    const observe = (read: () => Promise<{ value: number }> = r.read) =>
      r.instance.progressiveReadCovering(KEY, SESSION, 0, false, read, false, true);
    // The observer's hint-driven read announces a frame...
    expect(await observe()).toEqual({ value: 1 });
    // ...and more hints arrive while the turn streams.
    r.instance.noteObservationHint(SESSION);
    // The viewer reading after that frame takes the observer's answer: no provider read.
    expect(await r.instance.progressiveReadCovering(KEY, SESSION, 0, false, r.read)).toEqual({
      value: 1,
    });
    expect(r.providerReads()).toBe(1);

    // Work that started before a hint is not what the observer's next read joins.
    const old = Promise.withResolvers<{ value: number }>();
    const viewer = r.instance.progressiveReadCovering(KEY, SESSION, 0, true, () => old.promise);
    r.instance.noteObservationHint(SESSION);
    const observer = observe();
    old.resolve({ value: 99 });
    expect(await viewer).toEqual({ value: 99 });
    expect(await observer).toEqual({ value: 2 });
    expect(r.providerReads()).toBe(2);
    stop();
  });

  test("queues ten sessions fairly while reserving source slots for foreground work", async () => {
    const r = reads();
    const gate = Promise.withResolvers<void>();
    const started: number[] = [];
    const stops: Array<() => void> = [];
    const observed = Array.from({ length: 10 }, (_, index) => {
      const key = `${SESSION}-${index}`;
      stops.push(r.instance.observeSession(key));
      return r.instance.progressiveReadCovering(
        `${key}\0progressive-v1\0state`,
        key,
        0,
        false,
        async () => {
          started.push(index);
          await gate.promise;
          return index;
        },
        false,
        true,
      );
    });
    expect(started).toEqual([0, 1, 2, 3, 4, 5]);
    expect(await r.instance.progressiveReadCovering(KEY, SESSION, 0, false, r.read)).toEqual({
      value: 1,
    });
    gate.resolve();
    expect(await Promise.all(observed)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(started).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    for (const stop of stops) stop();
  });

  test("oversized values are not retained and expired values are evicted without a lookup", async () => {
    const r = reads();
    const stop = r.instance.observeSession(SESSION);
    try {
      await r.instance.progressiveReadCovering(KEY, SESSION, 0, false, async () =>
        "x".repeat(9 * 1024 * 1024),
      );
      expect(r.instance.cacheGauges().observedSettled).toBe(0);
      await r.instance.progressiveReadCovering(KEY, SESSION, 0, false, r.read);
      expect(r.instance.cacheGauges().observedSettled).toBe(1);
      const until = Date.now() + OBSERVED_SETTLED_SHARE_MS + 1_000;
      while (r.instance.cacheGauges().observedSettled && Date.now() < until) await Bun.sleep(20);
      expect(r.instance.cacheGauges().observedSettled).toBe(0);
    } finally {
      stop();
    }
  });

  test("a running read is joined in preference to a settled one", async () => {
    const r = reads();
    r.instance.observeSession(SESSION);
    await r.instance.progressiveReadCovering(KEY, SESSION, 0, false, r.read);
    let release!: () => void;
    const slow = () =>
      new Promise<{ value: number }>((resolve) => {
        release = () => resolve({ value: 99 });
      });
    // A forced read starts provider work while the share is still fresh.
    const running = r.instance.progressiveReadCovering(KEY, SESSION, 0, true, slow);
    const joined = r.instance.progressiveReadCovering(KEY, SESSION, 0, false, r.read);
    release();
    expect(await running).toEqual({ value: 99 });
    expect(await joined).toEqual({ value: 99 });
  });

  test("two observers of one session share one count", async () => {
    const r = reads();
    const a = r.instance.observeSession(SESSION);
    const b = r.instance.observeSession(SESSION);
    a();
    await r.instance.progressiveReadCovering(KEY, SESSION, 0, false, r.read);
    await r.instance.progressiveReadCovering(KEY, SESSION, 0, false, r.read);
    expect(r.providerReads()).toBe(1);
    b();
    expect(r.instance.cacheGauges()).toMatchObject({ observedSessions: 0, observedSettled: 0 });
  });
});

describe("progressive read pressure", () => {
  function fill(instance: NativeAgentProgressiveReads) {
    const gate = Promise.withResolvers<void>();
    const active = Array.from({ length: 8 }, (_, i) =>
      instance.progressiveRead(KEY + i, () => gate.promise, SESSION),
    );
    return { gate, active };
  }

  test("visible reads take the first free slot, duplicates join, and diagnostics omit keys", async () => {
    const { instance } = reads();
    const { gate, active } = fill(instance);
    const order: string[] = [];
    const read = (key: string) =>
      instance.progressiveReadCovering(key, key, 0, false, async () => {
        order.push(key);
        return key;
      });
    const cold = read("cold");
    const stop = instance.observeSession("visible");
    const hot = read("visible");
    const joined = read("visible");
    const pressure = instance.progressiveReadPressure();
    expect(pressure.queued).toBe(2);
    expect(pressure.limits.source).toBe(2);
    expect(pressure.slots).toHaveLength(8);
    expect(pressure.recent[0]?.slots[0]).toMatchObject({
      domain: "state",
      ageMs: expect.any(Number),
    });
    expect(JSON.stringify(pressure)).not.toContain("visible");
    expect(JSON.stringify(pressure)).not.toContain("claude");
    expect(order).toEqual([]);
    gate.resolve();
    await Promise.all([...active, cold, hot, joined]);
    expect(order).toEqual(["visible", "cold"]);
    expect(instance.progressiveReadPressure().slots).toEqual([]);
    stop();
  });

  test("fresh transcript confirmation drains queued conditional work and reads again", async () => {
    const { instance } = reads();
    const { gate, active } = fill(instance);
    const key = SESSION + "\0progressive-v1\0transcript:10:1000";
    const conditional = instance.progressiveReadCovering(
      key,
      SESSION,
      0,
      false,
      async () => "conditional",
    );
    const fresh = instance.progressiveReadCovering(
      key,
      SESSION,
      0,
      false,
      async () => "fresh",
      true,
    );
    gate.resolve();
    await Promise.all(active);
    expect(await conditional).toBe("conditional");
    expect(await fresh).toBe("fresh");
  });

  test("bounds the queue and waiter fan-out and releases them on shutdown", async () => {
    const { instance, read } = reads();
    const { gate, active } = fill(instance);
    const queued = Array.from({ length: 64 }, (_, i) =>
      instance.progressiveRead("queued" + i, read, SESSION),
    );
    const joined = Array.from({ length: 512 }, (_, i) =>
      instance.progressiveRead("queued" + Math.floor(i / 32), read, SESSION),
    );
    const settled = Promise.allSettled([...queued, ...joined]);
    await expect(instance.progressiveRead("queued0", read, SESSION)).rejects.toThrow("overloaded");
    await expect(instance.progressiveRead("queued16", read, SESSION)).rejects.toThrow("overloaded");
    await expect(instance.progressiveRead("extra", read, SESSION)).rejects.toThrow("overloaded");
    expect(instance.progressiveReadPressure().limits).toMatchObject({
      queue: 1,
      keyWaiters: 1,
      totalWaiters: 1,
    });
    const shutdown = instance.settle();
    gate.resolve();
    await Promise.all([...active, shutdown]);
    expect((await settled).every((result) => result.status === "rejected")).toBe(true);
    expect(instance.forTesting().progressiveReadWaiterCount()).toBe(0);
    expect(instance.progressiveReadPressure().queued).toBe(0);
  });

  test("a queued forced read replaces the observed answer it supersedes", async () => {
    const { instance, read, providerReads } = reads();
    const stop = instance.observeSession(SESSION);
    // Prime the observed share with answer A.
    expect(await instance.progressiveReadCovering(KEY, SESSION, 0, false, read)).toEqual({
      value: 1,
    });
    const { gate, active } = fill(instance);
    const forced = instance.progressiveReadCovering(KEY, SESSION, 0, true, async () => ({
      value: 99,
    }));
    expect(instance.progressiveReadPressure().queued).toBe(1);
    gate.resolve();
    await Promise.all(active);
    expect(await forced).toEqual({ value: 99 });
    // An immediate ordinary read takes B, never the older A, and costs no read.
    expect(await instance.progressiveReadCovering(KEY, SESSION, 0, false, read)).toEqual({
      value: 99,
    });
    expect(providerReads()).toBe(1);
    stop();
  });

  test("an answer whose generation moved before its queued start is not shared", async () => {
    const { instance, read, providerReads } = reads();
    const stop = instance.observeSession(SESSION);
    await instance.progressiveReadCovering(KEY, SESSION, 0, false, read);
    const { gate, active } = fill(instance);
    let release!: () => void;
    const queued = instance.progressiveReadCovering(
      KEY,
      SESSION,
      0,
      true,
      () =>
        new Promise<{ value: string }>((resolve) => {
          release = () => resolve({ value: "B" });
        }),
    );
    gate.resolve();
    await Promise.all(active);
    // The source has started; a wake after that start invalidates its answer.
    instance.forgetObservedSettled(SESSION);
    release();
    expect(await queued).toEqual({ value: "B" });
    expect(await instance.progressiveReadCovering(KEY, SESSION, 0, false, read)).toEqual({
      value: 2,
    });
    expect(providerReads()).toBe(2);
    stop();
  });

  test("shutdown cancels a fresh confirmation draining queued conditional work", async () => {
    const { instance } = reads();
    const { gate, active } = fill(instance);
    const key = SESSION + "\0progressive-v1\0transcript:10:1000";
    const ran: string[] = [];
    const conditional = instance.progressiveReadCovering(key, SESSION, 0, false, async () => {
      ran.push("conditional");
      return "conditional";
    });
    const fresh = instance.progressiveReadCovering(
      key,
      SESSION,
      0,
      false,
      async () => {
        ran.push("fresh");
        return "fresh";
      },
      true,
    );
    const outcomes = Promise.allSettled([conditional, fresh]);
    const shutdown = instance.settle();
    gate.resolve();
    await Promise.all([...active, shutdown]);
    const [first, second] = await outcomes;
    expect(first.status).toBe("rejected");
    expect(second.status).toBe("rejected");
    expect(isProgressiveReadCancelled((first as PromiseRejectedResult).reason)).toBe(true);
    expect(isProgressiveReadCancelled((second as PromiseRejectedResult).reason)).toBe(true);
    expect(ran).toEqual([]);
    expect(instance.progressiveReads.size).toBe(0);
  });

  test("shutdown fences a fresh confirmation that was draining a running read", async () => {
    const { instance } = reads();
    const key = SESSION + "\0progressive-v1\0transcript:10:1000";
    const running = Promise.withResolvers<string>();
    const conditional = instance.progressiveReadCovering(
      key,
      SESSION,
      0,
      false,
      () => running.promise,
    );
    let freshRan = false;
    const fresh = instance.progressiveReadCovering(
      key,
      SESSION,
      0,
      false,
      async () => {
        freshRan = true;
        return "fresh";
      },
      true,
    );
    const shutdown = instance.settle();
    running.resolve("conditional");
    await shutdown;
    expect(await conditional).toBe("conditional");
    const error = await fresh.then(
      () => undefined,
      (reason: unknown) => reason,
    );
    expect(isProgressiveReadCancelled(error)).toBe(true);
    expect(freshRan).toBe(false);
    expect(instance.progressiveReads.size).toBe(0);
  });

  test("environment removal cancels queued reads and their draining confirmations", async () => {
    const { instance } = reads();
    const { gate, active } = fill(instance);
    const input = { environmentId: "env-removed", agent: "claude", logicalSessionKey: "tab" };
    const sessionKey = nativeAgentSessionStorageKey(
      input.environmentId,
      "claude",
      input.logicalSessionKey,
    );
    const key = `${sessionKey}\0progressive-v1\0transcript:10:1000`;
    const ran: string[] = [];
    const track = (fresh: boolean) =>
      instance.trackProgressiveRequest(input as never, () =>
        instance.progressiveReadCovering(
          key,
          sessionKey,
          0,
          false,
          async () => {
            ran.push(fresh ? "fresh" : "conditional");
            return "value";
          },
          fresh,
        ),
      );
    const outcomes = Promise.allSettled([track(false), track(true)]);
    const collected = new Set<string>();
    instance.collectEnvironmentSessions("env-removed", collected);
    expect(collected.has(sessionKey)).toBe(true);
    gate.resolve();
    await Promise.all(active);
    const results = await outcomes;
    expect(results.map((result) => result.status)).toEqual(["rejected", "rejected"]);
    expect(
      results.map((result) => isProgressiveReadCancelled((result as PromiseRejectedResult).reason)),
    ).toEqual([true, true]);
    expect(ran).toEqual([]);
    expect(instance.progressiveReadPressure().queued).toBe(0);
    expect(instance.progressiveReads.size).toBe(0);
  });

  test("a fresh confirmation beyond the per-key waiter budget is refused, not run", async () => {
    const { instance } = reads();
    const { gate, active } = fill(instance);
    const key = SESSION + "\0progressive-v1\0transcript:10:1000";
    let runs = 0;
    const read = async () => {
      runs += 1;
      return "value";
    };
    // One queued conditional read and 32 joiners saturate the key's budget.
    const queued = instance.progressiveReadCovering(key, SESSION, 0, false, read);
    const joiners = Array.from({ length: 32 }, () => instance.progressiveRead(key, read, SESSION));
    await expect(
      instance.progressiveReadCovering(key, SESSION, 0, false, read, true),
    ).rejects.toThrow("overloaded");
    expect(instance.progressiveReadPressure().limits.keyWaiters).toBe(1);
    gate.resolve();
    await Promise.all(active);
    await Promise.all([queued, ...joiners]);
    // Only the queued read ran; the refused confirmation never reached the source.
    expect(runs).toBe(1);
  });

  test("an expired request never runs later and leaves a snapshot of the busy slots", async () => {
    const { instance, read, providerReads } = reads();
    const { gate, active } = fill(instance);
    await expect(instance.progressiveRead(KEY, read, SESSION)).rejects.toThrow("overloaded");
    gate.resolve();
    await Promise.all(active);
    expect(providerReads()).toBe(0);
    const pressure = instance.progressiveReadPressure();
    expect(pressure.limits.deadline).toBe(1);
    expect(pressure.recent.at(-1)?.slots).toHaveLength(8);
  });
});
