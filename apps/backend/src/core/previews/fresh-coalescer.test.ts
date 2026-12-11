import { describe, expect, test } from "bun:test";

import { FreshCoalescer } from "./fresh-coalescer.js";

/** Work whose answer is fixed when it starts and released by the test. */
function observations() {
  let world = "old";
  const started: string[] = [];
  const releases: Array<() => void> = [];
  const work = () => {
    const seen = world;
    started.push(seen);
    return new Promise<string>((resolve) => releases.push(() => resolve(seen)));
  };
  return {
    work,
    started,
    set: (value: string) => (world = value),
    releaseAll: async () => {
      while (releases.length) {
        releases.shift()!();
        await Bun.sleep(0);
      }
    },
  };
}

describe("FreshCoalescer", () => {
  test("callers in the starting turn share one run", async () => {
    const coalescer = new FreshCoalescer<string>();
    const host = observations();
    const results = Promise.all([
      coalescer.run("k", host.work),
      coalescer.run("k", host.work),
      coalescer.run("k", host.work),
    ]);
    await host.releaseAll();
    expect(await results).toEqual(["old", "old", "old"]);
    expect(host.started).toHaveLength(1);
  });

  test("a caller in a later turn gets an answer that began after it asked", async () => {
    const coalescer = new FreshCoalescer<string>();
    const host = observations();
    const earlier = coalescer.run("k", host.work);
    await Bun.sleep(0);
    host.set("new");
    const later = [coalescer.run("k", host.work), coalescer.run("k", host.work)];
    expect(host.started).toEqual(["old"]);
    await host.releaseAll();
    expect(await earlier).toBe("old");
    expect(await Promise.all(later)).toEqual(["new", "new"]);
    // Every later caller shared one queued run.
    expect(host.started).toEqual(["old", "new"]);
  });

  test("keys are independent and a failed run still lets the queued one start", async () => {
    const coalescer = new FreshCoalescer<string>();
    let fail = true;
    let calls = 0;
    const work = async () => {
      calls += 1;
      const failing = fail;
      await Bun.sleep(1);
      if (failing) throw new Error("lookup failed");
      return "ok";
    };
    const first = coalescer.run("k", work);
    const other = coalescer.run("other", work);
    await Bun.sleep(0);
    const queued = coalescer.run("k", work);
    fail = false;
    const [firstResult, otherResult] = await Promise.allSettled([first, other]);
    expect(firstResult.status).toBe("rejected");
    expect(otherResult.status).toBe("rejected");
    expect(await queued).toBe("ok");
    expect(calls).toBe(3);
    // Nothing is left running: the next call starts afresh.
    expect(await coalescer.run("k", work)).toBe("ok");
    expect(calls).toBe(4);
  });
});
