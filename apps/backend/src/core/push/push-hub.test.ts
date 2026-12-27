import { describe, expect, test } from "bun:test";
import {
  PUSH_CHANGED_EVENT,
  PUSH_COALESCE_MS,
  PUSH_KEY_THROTTLE_MS,
  formatPushFrame,
  PUSH_RESYNC_EVENT,
  type PushChangedPayload,
  type PushResyncPayload,
  type PushSetSubscriptionsResult,
} from "@orkestrator/protocol/push-events";
import { ManualClock, flushMicrotasks } from "@orkestrator/protocol/testing/manual-clock";
import {
  PushHub,
  type PushHubOptions,
  type PushResolveAnswer,
  type PushTopicProvider,
} from "./push-hub.js";

const TOPIC = "native-session";

class FakeTopic implements PushTopicProvider {
  readonly topic: string;
  retained: string[] = [];
  released: string[] = [];
  answers = new Map<string, PushResolveAnswer>();
  constructor(topic = TOPIC) {
    this.topic = topic;
  }
  validKey(key: string): boolean {
    return !key.includes("bad");
  }
  async resolve(key: string): Promise<PushResolveAnswer> {
    return this.answers.get(key) ?? { status: "ok", generation: "g", revision: 0 };
  }
  retain(key: string): void {
    this.retained.push(key);
  }
  release(key: string): void {
    this.released.push(key);
  }
}

interface Written {
  event: string;
  payload: unknown;
}

function harness(options: { limits?: PushHubOptions["limits"] } = {}) {
  const clock = new ManualClock();
  const hub = new PushHub({ timers: clock, now: () => clock.now(), limits: options.limits });
  const topic = new FakeTopic();
  hub.registerTopic(topic);
  const open = (owner = "owner") => {
    const written: Written[] = [];
    const state = { backpressured: false, refuse: false };
    const streamId = hub.openConnection(owner, {
      write: (event, payload) => {
        if (state.refuse) return false;
        written.push({ event, payload });
        return Buffer.byteLength(formatPushFrame(event, payload));
      },
      backpressured: () => state.backpressured,
    });
    return { streamId, written, state };
  };
  const set = async (
    owner: string,
    streamId: string,
    setRevision: number,
    keys: string[],
    topicName = TOPIC,
  ): Promise<PushSetSubscriptionsResult> =>
    hub.setSubscriptions(owner, {
      streamId,
      setRevision,
      subscriptions: keys.map((key) => ({ topic: topicName, key })),
    });
  const changes = (written: Written[]) =>
    written
      .filter((w) => w.event === PUSH_CHANGED_EVENT)
      .flatMap((w) => (w.payload as PushChangedPayload).changes);
  return { clock, hub, topic, open, set, changes };
}

describe("PushHub subscriptions", () => {
  test("registers before reading stamps and answers seqBase", async () => {
    const h = harness();
    const c = h.open();
    h.topic.answers.set("k1", { status: "ok", generation: "g1", revision: 4 });
    const result = await h.set("owner", c.streamId, 1, ["k1", "k2"]);
    expect(result).toEqual({
      status: "applied",
      setRevision: 1,
      seqBase: 0,
      subscriptions: [
        { topic: TOPIC, key: "k1", status: "ok", generation: "g1", revision: 4 },
        { topic: TOPIC, key: "k2", status: "ok", generation: "g", revision: 0 },
      ],
    });
    expect(h.topic.retained).toEqual(["k1", "k2"]);
    expect(h.hub.isObserved(TOPIC, "k1")).toBe(true);
  });

  test("a change between registration and the answer is delivered after seqBase", async () => {
    const h = harness();
    const c = h.open();
    let release!: () => void;
    h.topic.resolve = () =>
      new Promise<PushResolveAnswer>((resolve) => {
        release = () => resolve({ status: "ok", generation: "g", revision: 1 });
      });
    const answer = h.set("owner", c.streamId, 1, ["k1"]);
    await flushMicrotasks();
    h.hub.publish(TOPIC, "k1", { generation: "g", revision: 2 }, ["state"]);
    release();
    const result = await answer;
    expect(result.status === "applied" && result.seqBase).toBe(0);
    h.clock.advance(50);
    expect(c.written).toHaveLength(1);
    expect((c.written[0]!.payload as PushChangedPayload).seq).toBe(1);
  });

  test("refuses another credential's stream and an unknown stream", async () => {
    const h = harness();
    const c = h.open("alice");
    expect(await h.set("mallory", c.streamId, 1, ["k1"])).toEqual({
      status: "refused",
      reason: "stream-unknown",
    });
    expect(await h.set("alice", "nope-nope-nope-nope", 1, ["k1"])).toEqual({
      status: "refused",
      reason: "stream-unknown",
    });
    expect(h.topic.retained).toEqual([]);
  });

  test("an older or repeated setRevision is superseded and changes nothing", async () => {
    const h = harness();
    const c = h.open();
    await h.set("owner", c.streamId, 5, ["k1"]);
    expect(await h.set("owner", c.streamId, 5, ["k2"])).toEqual({
      status: "superseded",
      setRevision: 5,
    });
    expect(await h.set("owner", c.streamId, 3, [])).toEqual({
      status: "superseded",
      setRevision: 5,
    });
    expect(h.hub.isObserved(TOPIC, "k1")).toBe(true);
    expect(h.hub.isObserved(TOPIC, "k2")).toBe(false);
  });

  test("denies unknown topics, invalid keys and keys over the limits; one bad key never fails the set", async () => {
    const h = harness({ limits: { maxSubscriptions: 2 } });
    const c = h.open();
    const result = await h.hub.setSubscriptions("owner", {
      streamId: c.streamId,
      setRevision: 1,
      subscriptions: [
        { topic: "nope", key: "k" },
        { topic: TOPIC, key: "bad-key" },
        { topic: TOPIC, key: "" },
        { topic: TOPIC, key: "x".repeat(2_000) },
        { topic: TOPIC, key: "k1" },
        { topic: TOPIC, key: "k1" },
        { topic: TOPIC, key: "k2" },
        { topic: TOPIC, key: "k3" },
      ],
    });
    expect(result.status).toBe("applied");
    if (result.status !== "applied") return;
    expect(result.subscriptions.map((s) => [s.key.slice(0, 7), s.status])).toEqual([
      ["k", "denied"],
      ["bad-key", "denied"],
      ["", "denied"],
      ["xxxxxxx", "denied"],
      ["k3", "denied"],
      ["k1", "ok"],
      ["k2", "ok"],
    ]);
    expect(h.hub.metrics().deniedByReason).toEqual({
      "unknown-topic": 1,
      "invalid-key": 3,
      limit: 1,
    });
  });

  test("missing keys are answered and not observed", async () => {
    const h = harness();
    const c = h.open();
    h.topic.answers.set("gone", { status: "missing" });
    const result = await h.set("owner", c.streamId, 1, ["gone", "here"]);
    expect(result.status === "applied" && result.subscriptions.map((s) => s.status)).toEqual([
      "missing",
      "ok",
    ]);
    expect(h.hub.isObserved(TOPIC, "gone")).toBe(false);
    expect(h.topic.released).toEqual(["gone"]);
  });

  test("obsolete missing answers leave the latest set intact; current ones release it", async () => {
    const h = harness();
    const c = h.open();
    const older = Promise.withResolvers<PushResolveAnswer>();
    h.topic.resolve = () => older.promise;
    const first = h.set("owner", c.streamId, 1, ["k1"]);
    h.topic.resolve = async () => ({ status: "ok", generation: "g", revision: 0 });
    expect(await h.set("owner", c.streamId, 2, ["k1"])).toMatchObject({ status: "applied" });
    older.resolve({ status: "missing" });
    expect(await first).toEqual({ status: "superseded", setRevision: 2 });
    h.hub.publish(TOPIC, "k1", { generation: "g", revision: 1 }, ["state"]);
    h.clock.advance(50);
    expect(h.changes(c.written)).toHaveLength(1);
    expect(h.topic.released).toEqual([]);

    h.topic.resolve = async () => ({ status: "missing" });
    const revoked = await h.set("owner", c.streamId, 3, ["k1"]);
    expect(revoked).toMatchObject({ status: "applied", subscriptions: [{ status: "missing" }] });
    expect(h.hub.isObserved(TOPIC, "k1")).toBe(false);
    expect(h.topic.released).toEqual(["k1"]);
    h.hub.dispose();
  });

  test("two connections share one observation; it ends with the last subscriber", async () => {
    const h = harness();
    const a = h.open();
    const b = h.open();
    await h.set("owner", a.streamId, 1, ["k1"]);
    await h.set("owner", b.streamId, 1, ["k1"]);
    expect(h.topic.retained).toEqual(["k1"]);
    await h.set("owner", a.streamId, 2, []);
    expect(h.topic.released).toEqual([]);
    h.hub.closeConnection(b.streamId);
    expect(h.topic.released).toEqual(["k1"]);
    expect(h.hub.metrics().observedKeysByTopic).toEqual({});
  });
});

describe("PushHub frames", () => {
  test("an unsubscribed key costs nothing", () => {
    const h = harness();
    const c = h.open();
    h.hub.publish(TOPIC, "k1", { generation: "g", revision: 1 }, ["state"]);
    h.clock.advance(10_000);
    expect(c.written).toEqual([]);
    expect(h.hub.metrics().changesPublished).toBe(0);
  });

  test("leading edge within the coalescing window, then at most one frame per throttle", async () => {
    const h = harness();
    const c = h.open();
    await h.set("owner", c.streamId, 1, ["k1"]);
    h.hub.publish(TOPIC, "k1", { generation: "g", revision: 1 }, ["transcript"]);
    h.clock.advance(49);
    expect(c.written).toHaveLength(0);
    h.clock.advance(1);
    expect(h.changes(c.written)).toEqual([
      { topic: TOPIC, key: "k1", generation: "g", revision: 1, parts: ["transcript"] },
    ]);
    // A transcript burst during the throttle collapses into one invalidation.
    for (let revision = 2; revision <= 10; revision += 1) {
      h.clock.advance(10);
      h.hub.publish(TOPIC, "k1", { generation: "g", revision }, ["transcript"]);
    }
    // Now at 140 ms; the key's last frame went at 50 ms, so the next is due
    // one throttle later, at that deadline exactly (no coalescing window on top).
    const due = 50 + PUSH_KEY_THROTTLE_MS;
    expect(due).toBeGreaterThan(140);
    h.clock.advance(due - 1 - 140);
    expect(c.written).toHaveLength(1);
    h.clock.advance(1);
    expect(c.written).toHaveLength(2);
    const second = h.changes(c.written)[1]!;
    expect(second.revision).toBe(10);
    expect(second.parts).toEqual(["transcript"]);
    expect(h.hub.metrics().changesCoalesced).toBe(8);
    // A change published 10 ms before the next deadline goes at the deadline.
    h.clock.advance(PUSH_KEY_THROTTLE_MS - 10);
    h.hub.publish(TOPIC, "k1", { generation: "g", revision: 11 }, ["transcript"]);
    h.clock.advance(9);
    expect(c.written).toHaveLength(2);
    h.clock.advance(1);
    expect(c.written).toHaveLength(3);
    expect(c.written.map((w) => (w.payload as PushChangedPayload).seq)).toEqual([1, 2, 3]);
  });

  test("changes of different keys share a frame; a frame holds at most maxFrameChanges", async () => {
    const h = harness({ limits: { maxFrameChanges: 2 } });
    const c = h.open();
    await h.set("owner", c.streamId, 1, ["a", "b", "c"]);
    for (const key of ["a", "b", "c"])
      h.hub.publish(TOPIC, key, { generation: "g", revision: 1 }, null);
    h.clock.advance(50);
    expect(c.written.map((w) => (w.payload as PushChangedPayload).changes.length)).toEqual([2, 1]);
    expect(c.written.map((w) => (w.payload as PushChangedPayload).seq)).toEqual([1, 2]);
    // `null` parts are sent as "read everything" (an empty list).
    expect(h.changes(c.written)[0]!.parts).toEqual([]);
  });

  test("a full pending map becomes one resync, never a silent drop", async () => {
    const h = harness({ limits: { maxPendingEntries: 2 } });
    const c = h.open();
    await h.set("owner", c.streamId, 1, ["a", "b", "c"]);
    for (const key of ["a", "b", "c"])
      h.hub.publish(TOPIC, key, { generation: "g", revision: 1 }, null);
    h.clock.advance(0);
    expect(c.written).toEqual([
      {
        event: PUSH_RESYNC_EVENT,
        payload: { seq: 1, reason: "pending-bound", topics: [TOPIC] } satisfies PushResyncPayload,
      },
    ]);
    h.clock.advance(1_000);
    expect(c.written).toHaveLength(1);
    expect(h.hub.metrics().resyncsByReason).toEqual({ "pending-bound": 1 });
  });

  test("the pending map is bounded by bytes too", async () => {
    const h = harness({ limits: { maxPendingBytes: 300 } });
    const c = h.open();
    await h.set("owner", c.streamId, 1, ["k".repeat(100), "j".repeat(100), "i".repeat(100)]);
    for (const key of ["k".repeat(100), "j".repeat(100), "i".repeat(100)]) {
      h.hub.publish(TOPIC, key, { generation: "g", revision: 1 }, ["state"]);
    }
    h.clock.advance(0);
    expect(c.written.map((w) => w.event)).toEqual([PUSH_RESYNC_EVENT]);
  });

  test("a backpressured socket holds changes in the map and retries", async () => {
    const h = harness();
    const c = h.open();
    await h.set("owner", c.streamId, 1, ["k1"]);
    c.state.backpressured = true;
    h.hub.publish(TOPIC, "k1", { generation: "g", revision: 1 }, ["state"]);
    h.clock.advance(50);
    h.hub.publish(TOPIC, "k1", { generation: "g", revision: 2 }, ["state"]);
    h.clock.advance(1_000);
    expect(c.written).toEqual([]);
    expect(h.hub.metrics().pendingEntries).toBe(1);
    c.state.backpressured = false;
    h.clock.advance(250);
    expect(h.changes(c.written).map((change) => change.revision)).toEqual([2]);
    expect(h.hub.metrics().backpressureHolds).toBeGreaterThan(0);
  });

  test("one recovery marker covers a sustained overflow while the stream is pressured", async () => {
    const h = harness({ limits: { maxPendingEntries: 1 } });
    const c = h.open();
    await h.set("owner", c.streamId, 1, ["transcript", "approval"]);
    c.state.backpressured = true;
    for (let revision = 1; revision <= 120; revision += 1) {
      h.hub.publish(TOPIC, "transcript", { generation: "g", revision }, ["transcript"]);
      h.hub.publish(TOPIC, "approval", { generation: "g", revision }, ["state"]);
      h.clock.advance(250);
      expect(h.hub.metrics().pendingEntries).toBeLessThanOrEqual(1);
    }
    expect(c.written).toEqual([]);
    c.state.backpressured = false;
    h.clock.advance(250);
    expect(c.written.map((frame) => frame.event)).toEqual([PUSH_RESYNC_EVENT]);
    h.hub.publish(TOPIC, "transcript", { generation: "g", revision: 121 }, ["transcript"]);
    h.clock.advance(50);
    expect(h.changes(c.written).map((change) => change.revision)).toEqual([121]);
    h.hub.dispose();
  });

  test("same-session state can be sent during its transcript throttle", async () => {
    const h = harness();
    const c = h.open();
    await h.set("owner", c.streamId, 1, ["session"]);
    h.hub.publish(TOPIC, "session", { generation: "g", revision: 1 }, ["transcript"]);
    h.clock.advance(50);
    h.hub.publish(TOPIC, "session", { generation: "g", revision: 2 }, ["transcript"]);
    h.hub.publish(TOPIC, "session", { generation: "g", revision: 3 }, ["state"]);
    h.clock.advance(50);
    expect(h.changes(c.written).at(-1)).toMatchObject({
      revision: 3,
      parts: ["transcript", "state"],
    });
    h.hub.dispose();
  });

  test("escaped keys are batched by their exact serialized SSE bytes", async () => {
    const maxFrameBytes = 400;
    const h = harness({ limits: { maxFrameBytes } });
    const c = h.open();
    const keys = ['"'.repeat(100), "\u0001".repeat(35), "\\".repeat(100)];
    await h.set("owner", c.streamId, 1, keys);
    for (const key of keys) h.hub.publish(TOPIC, key, { generation: "g", revision: 1 }, ["state"]);
    h.clock.advance(50);
    const sizes = c.written.map(({ event, payload }) =>
      Buffer.byteLength(formatPushFrame(event, payload)),
    );
    expect(sizes.length).toBeGreaterThan(1);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(maxFrameBytes);
    expect(h.hub.metrics().frameBytes).toBe(sizes.reduce((sum, size) => sum + size, 0));
    expect(h.changes(c.written)).toHaveLength(keys.length);
    h.hub.dispose();
  });

  test("a flush to N clients serialises each frame once, in the sink", async () => {
    const h = harness();
    const clients = Array.from({ length: 5 }, () => h.open());
    for (const client of clients) await h.set("owner", client.streamId, 1, ["k1", "k2"]);
    h.hub.publish(TOPIC, "k1", { generation: "g", revision: 1 }, ["state"]);
    h.hub.publish(TOPIC, "k2", { generation: "g", revision: 1 }, ["state"]);

    // Count every serialisation of a whole push frame while the flush runs.
    // The harness sink formats each frame once, as the gateway's does; the
    // hub itself must not format one again to measure it (G-7).
    const stringify = JSON.stringify;
    let frameSerialisations = 0;
    JSON.stringify = ((value: unknown, ...rest: unknown[]) => {
      if (
        value !== null &&
        typeof value === "object" &&
        (value as { event?: unknown }).event === PUSH_CHANGED_EVENT
      ) {
        frameSerialisations += 1;
      }
      return (stringify as (...args: unknown[]) => string)(value, ...rest);
    }) as typeof JSON.stringify;
    try {
      h.clock.advance(50);
    } finally {
      JSON.stringify = stringify;
    }
    for (const client of clients) expect(h.changes(client.written)).toHaveLength(2);
    expect(frameSerialisations).toBe(clients.length);
    const sizes = clients.flatMap((client) =>
      client.written.map(({ event, payload }) =>
        Buffer.byteLength(formatPushFrame(event, payload)),
      ),
    );
    expect(h.hub.metrics().frameBytes).toBe(sizes.reduce((sum, size) => sum + size, 0));
    h.hub.dispose();
  });

  test("a refused write closes the connection and releases its keys", async () => {
    const h = harness();
    const c = h.open();
    await h.set("owner", c.streamId, 1, ["k1"]);
    c.state.refuse = true;
    h.hub.publish(TOPIC, "k1", { generation: "g", revision: 1 }, null);
    h.clock.advance(50);
    expect(h.hub.metrics().connections).toBe(0);
    expect(h.topic.released).toEqual(["k1"]);
  });

  test("unsubscribing drops the key's pending change", async () => {
    const h = harness();
    const c = h.open();
    await h.set("owner", c.streamId, 1, ["k1", "k2"]);
    h.hub.publish(TOPIC, "k1", { generation: "g", revision: 1 }, null);
    h.hub.publish(TOPIC, "k2", { generation: "g", revision: 1 }, null);
    await h.set("owner", c.streamId, 2, ["k2"]);
    h.clock.advance(50);
    expect(h.changes(c.written).map((change) => change.key)).toEqual(["k2"]);
  });

  test("seq continues across set changes", async () => {
    const h = harness();
    const c = h.open();
    await h.set("owner", c.streamId, 1, ["k1"]);
    h.hub.publish(TOPIC, "k1", { generation: "g", revision: 1 }, null);
    h.clock.advance(50);
    const result = await h.set("owner", c.streamId, 2, ["k1", "k2"]);
    expect(result.status === "applied" && result.seqBase).toBe(1);
    h.hub.publish(TOPIC, "k2", { generation: "g", revision: 1 }, null);
    h.clock.advance(50);
    expect(c.written.map((w) => (w.payload as PushChangedPayload).seq)).toEqual([1, 2]);
  });

  test("resyncTopic reaches only connections subscribed to that topic", async () => {
    const h = harness();
    const other = new FakeTopic("other");
    h.hub.registerTopic(other);
    const a = h.open();
    const b = h.open();
    await h.set("owner", a.streamId, 1, ["k1"]);
    await h.set("owner", b.streamId, 1, ["k1"], "other");
    h.hub.resyncTopic(TOPIC);
    h.clock.advance(0);
    expect(a.written.map((w) => w.event)).toEqual([PUSH_RESYNC_EVENT]);
    expect(b.written).toEqual([]);
  });

  test("closing a connection cancels its timers and leaves nothing behind", async () => {
    const h = harness();
    const c = h.open();
    await h.set("owner", c.streamId, 1, ["k1"]);
    h.hub.publish(TOPIC, "k1", { generation: "g", revision: 1 }, null);
    h.hub.closeConnection(c.streamId);
    expect(h.clock.pendingCount()).toBe(0);
    h.clock.advance(1_000);
    expect(c.written).toEqual([]);
    expect(h.hub.metrics()).toMatchObject({ connections: 0, pendingEntries: 0, pendingBytes: 0 });
  });

  test("metrics are content-free", async () => {
    const h = harness();
    const c = h.open();
    await h.set("owner", c.streamId, 1, ["secret-session-key"]);
    h.hub.publish(TOPIC, "secret-session-key", { generation: "g", revision: 1 }, null);
    h.clock.advance(50);
    expect(JSON.stringify(h.hub.metrics())).not.toContain("secret-session-key");
    expect(JSON.stringify(h.hub.metrics())).not.toContain(c.streamId);
  });
});

describe("PushHub budgets", () => {
  test("a busy key never delays another key's first change (an approval during a noisy build)", async () => {
    const h = harness();
    const c = h.open();
    await h.set("owner", c.streamId, 1, ["build", "approval"]);
    let revision = 0;
    for (let tick = 0; tick < 100; tick += 1) {
      revision += 1;
      h.hub.publish(TOPIC, "build", { generation: "g", revision }, ["transcript"]);
      if (tick === 60)
        h.hub.publish(TOPIC, "approval", { generation: "g", revision: 1 }, ["state"]);
      h.clock.advance(10);
      if (tick === 60) {
        // Published at 600 ms; out within the coalescing window, not the build's throttle.
        h.clock.advance(40);
        expect(h.changes(c.written).some((change) => change.key === "approval")).toBe(true);
      }
    }
    // The build was announced at most once per throttle window.
    const builds = h.changes(c.written).filter((change) => change.key === "build");
    expect(builds.length).toBeLessThanOrEqual(Math.ceil(h.clock.now() / PUSH_KEY_THROTTLE_MS) + 1);
  });

  test("thirty minutes of noisy output with views coming and going keeps every queue bounded", async () => {
    const h = harness();
    const keys = Array.from({ length: 20 }, (_, index) => `session-${index}`);
    let open = Array.from({ length: 4 }, () => h.open());
    let revision = 0;
    let maxPendingEntries = 0;
    let maxPendingBytes = 0;
    for (const [index, connection] of open.entries()) {
      await h.set("owner", connection.streamId, 1, index % 2 ? keys : keys.slice(0, 5));
    }
    const minutes = 30;
    for (let second = 0; second < minutes * 60; second += 1) {
      for (let burst = 0; burst < 10; burst += 1) {
        revision += 1;
        h.hub.publish(TOPIC, keys[revision % keys.length]!, { generation: "g", revision }, [
          "transcript",
        ]);
      }
      h.clock.advance(1_000);
      const metrics = h.hub.metrics();
      maxPendingEntries = Math.max(maxPendingEntries, metrics.pendingEntries);
      maxPendingBytes = Math.max(maxPendingBytes, metrics.pendingBytes);
      // Every five minutes one view closes and another opens.
      if (second % 300 === 299) {
        const [closing, ...rest] = open;
        h.hub.closeConnection(closing!.streamId);
        const next = h.open();
        await h.set("owner", next.streamId, 1, keys);
        open = [...rest, next];
      }
    }
    expect(maxPendingEntries).toBeLessThanOrEqual(keys.length * open.length);
    expect(maxPendingBytes).toBeLessThan(64 * 1024);
    for (const connection of open) h.hub.closeConnection(connection.streamId);
    expect(h.hub.metrics()).toMatchObject({
      connections: 0,
      pendingEntries: 0,
      pendingBytes: 0,
      observedKeysByTopic: {},
    });
    expect(h.clock.pendingCount()).toBe(0);
    expect(h.topic.released.sort()).toEqual([...h.topic.retained].sort());
  });
});

describe("PushHub inline transcripts", () => {
  const stamp = (revision: number) => ({ generation: "g", revision });
  const chain = (base: string, token: string, size = 10) => ({
    base,
    links: [{ token, delta: { title: "x".repeat(size) } }],
  });
  const inline = (base: string, token: string, size = 10) => ({
    transcript: chain(base, token, size),
  });
  async function subscribed(limits?: PushHubOptions["limits"]) {
    const h = harness({ limits });
    const reader = h.open();
    const viewer = h.open();
    await h.set("owner", reader.streamId, 1, ["k1"]);
    await h.hub.setSubscriptions("owner", {
      streamId: viewer.streamId,
      setRevision: 1,
      subscriptions: ["k1", "k2"].map((key) => ({ topic: TOPIC, key, inline: true })),
    });
    const tokens = (written: Written[]) =>
      h
        .changes(written)
        .map(({ transcript }) =>
          transcript ? [transcript.base, ...transcript.links.map(({ token }) => token)] : null,
        );
    return { ...h, reader, viewer, tokens };
  }

  test("only a subscription that asked for the delta gets it", async () => {
    const h = await subscribed();
    expect(h.hub.wantsInline(TOPIC, "k1")).toBe(true);
    h.hub.publish(TOPIC, "k1", stamp(1), ["transcript"], inline("a", "b"));
    h.clock.advance(50);
    expect(h.tokens(h.viewer.written)).toEqual([["a", "b"]]);
    expect(h.tokens(h.reader.written)).toEqual([null]);
    expect(h.hub.metrics()).toMatchObject({ inlineSent: 1, inlineDropped: 0 });
    // The last such view lets go: nothing asks the observer for deltas any more.
    await h.set("owner", h.viewer.streamId, 2, ["k1"]);
    expect(h.hub.wantsInline(TOPIC, "k1")).toBe(false);
  });

  test("changes behind a slow socket become one frame with every delta in order", async () => {
    const h = await subscribed();
    h.viewer.state.backpressured = true;
    h.hub.publish(TOPIC, "k1", stamp(1), ["transcript"], inline("a", "b"));
    h.clock.advance(60);
    h.hub.publish(TOPIC, "k1", stamp(2), ["state"]);
    h.hub.publish(TOPIC, "k1", stamp(3), ["transcript"], inline("b", "c"));
    h.viewer.state.backpressured = false;
    h.clock.advance(300);
    expect(h.changes(h.viewer.written)).toHaveLength(1);
    expect(h.changes(h.viewer.written)[0]).toMatchObject({
      revision: 3,
      parts: ["transcript", "state"],
    });
    expect(h.tokens(h.viewer.written)).toEqual([["a", "b", "c"]]);
  });

  test("a move without data, or a gap, leaves a signal until the frame has gone", async () => {
    const h = await subscribed();
    h.hub.publish(TOPIC, "k1", stamp(1), ["transcript"], inline("a", "b"));
    h.hub.publish(TOPIC, "k1", stamp(2), ["transcript"]);
    h.hub.publish(TOPIC, "k1", stamp(3), ["transcript"], inline("c", "d"));
    h.hub.publish(TOPIC, "k2", stamp(1), ["transcript"], inline("a", "b"));
    h.hub.publish(TOPIC, "k2", stamp(2), ["transcript"], inline("x", "y"));
    h.clock.advance(50);
    expect(h.tokens(h.viewer.written)).toEqual([null, null]);
    h.hub.publish(TOPIC, "k1", stamp(4), ["transcript"], inline("d", "e"));
    h.clock.advance(PUSH_KEY_THROTTLE_MS);
    expect(h.tokens(h.viewer.written)).toEqual([null, null, ["d", "e"]]);
  });

  test.each([
    ["links per change", { maxInlineLinks: 2 }],
    ["bytes per change", { maxInlineBytes: 500 }],
    ["bytes per connection", { maxPendingInlineBytes: 500 }],
    ["the frame itself", { maxFrameBytes: 600 }],
  ])(
    "past the bound on %s the change goes out as a signal, never a resync",
    async (_name, limits) => {
      const h = await subscribed(limits);
      for (let index = 0; index < 4; index += 1)
        h.hub.publish(
          TOPIC,
          "k1",
          stamp(index + 1),
          ["transcript"],
          inline(`t${index}`, `t${index + 1}`, 120),
        );
      h.clock.advance(50);
      expect(h.tokens(h.viewer.written)).toEqual([null]);
      expect(h.viewer.written.map(({ event }) => event)).toEqual([PUSH_CHANGED_EVENT]);
      expect(h.hub.metrics()).toMatchObject({ pendingBytes: 0, pendingEntries: 0, inlineSent: 0 });
      expect(h.hub.metrics().inlineDropped).toBeGreaterThan(0);
      // The connection's budget is whole again.
      h.hub.publish(TOPIC, "k1", stamp(9), ["transcript"], inline("t4", "t5"));
      h.clock.advance(PUSH_KEY_THROTTLE_MS);
      expect(h.tokens(h.viewer.written)).toEqual([null, ["t4", "t5"]]);
    },
  );

  // A signal for k1 or k2 is charged 126 bytes here, and each delta 178 more.
  test("deltas are shed, oldest first, before the pending bound forces a resync", async () => {
    const h = await subscribed({ maxPendingBytes: 450 });
    for (const key of ["k1", "k2"])
      h.hub.publish(TOPIC, key, stamp(1), ["transcript"], inline("a", "b", 120));
    expect(h.hub.metrics().inlineDropped).toBe(1);
    h.clock.advance(50);
    expect(h.viewer.written.map(({ event }) => event)).toEqual([PUSH_CHANGED_EVENT]);
    expect(h.tokens(h.viewer.written)).toEqual([null, ["a", "b"]]);
    expect(h.hub.metrics()).toMatchObject({ pendingBytes: 0, inlineSent: 1 });
  });

  test("signals that are over the pending bound on their own still resync", async () => {
    const h = await subscribed({ maxPendingBytes: 200 });
    for (const key of ["k1", "k2"])
      h.hub.publish(TOPIC, key, stamp(1), ["transcript"], inline("a", "b", 120));
    h.clock.advance(50);
    expect(h.viewer.written.map(({ event }) => event)).toEqual([PUSH_RESYNC_EVENT]);
    expect(h.hub.metrics()).toMatchObject({ pendingBytes: 0, pendingEntries: 0 });
  });

  test("a subscription that stops asking gets a signal for the delta already waiting", async () => {
    // Room for one delta: k2's fits only once k1's bytes are released.
    const h = await subscribed({ maxPendingInlineBytes: 200 });
    h.viewer.state.backpressured = true;
    h.hub.publish(TOPIC, "k1", stamp(1), ["transcript"], inline("a", "b", 120));
    h.clock.advance(60);
    await h.hub.setSubscriptions("owner", {
      streamId: h.viewer.streamId,
      setRevision: 2,
      subscriptions: [
        { topic: TOPIC, key: "k1" },
        { topic: TOPIC, key: "k2", inline: true },
      ],
    });
    h.hub.publish(TOPIC, "k2", stamp(1), ["transcript"], inline("a", "b", 120));
    h.viewer.state.backpressured = false;
    h.clock.advance(300);
    expect(h.changes(h.viewer.written).map(({ key, parts }) => [key, parts])).toEqual([
      ["k1", ["transcript"]],
      ["k2", ["transcript"]],
    ]);
    expect(h.tokens(h.viewer.written)).toEqual([null, ["a", "b"]]);
    expect(h.hub.metrics()).toMatchObject({ pendingBytes: 0, inlineSent: 1, inlineDropped: 1 });
  });

  test("a delta too large for a frame is counted once, however often its write is held", async () => {
    const h = await subscribed({ maxFrameBytes: 600 });
    // The socket fills between a flush's first check and its write, twice.
    let checks = 0;
    Object.defineProperty(h.viewer.state, "backpressured", {
      get: () => {
        checks += 1;
        return checks === 2 || checks === 4;
      },
    });
    h.hub.publish(TOPIC, "k2", stamp(1), ["transcript"], inline("a", "b", 800));
    h.clock.advance(1_000);
    expect(h.hub.metrics()).toMatchObject({ backpressureHolds: 2, inlineDropped: 1 });
    expect(h.tokens(h.viewer.written)).toEqual([null]);
  });

  /** A viewer of `k1` that also takes state deltas and view tokens (push version 3). */
  async function stateViewer(limits?: PushHubOptions["limits"]) {
    const h = await subscribed(limits);
    const full = h.open();
    await h.hub.setSubscriptions("owner", {
      streamId: full.streamId,
      setRevision: 1,
      subscriptions: [{ topic: TOPIC, key: "k1", inline: true, inlineState: true }],
    });
    return { ...h, full };
  }

  test("state deltas and view tokens go only to a subscription that asked for them", async () => {
    const h = await stateViewer();
    h.hub.publish(TOPIC, "k1", stamp(1), ["transcript", "state"], {
      ...inline("a", "b"),
      state: chain("s", "t"),
      tokens: { transcript: "b", state: "t" },
    });
    await h.clock.advance(PUSH_COALESCE_MS);
    const [change] = h.changes(h.full.written);
    expect(change).toMatchObject({ transcript: chain("a", "b"), state: chain("s", "t") });
    // A view that came with its data needs no token beside it.
    expect(change!.tokens).toBeUndefined();
    const [older] = h.changes(h.viewer.written);
    expect(older!.transcript).toEqual(chain("a", "b"));
    expect(older).not.toHaveProperty("state");
    expect(older).not.toHaveProperty("tokens");
    expect(h.hub.metrics().pendingBytes).toBe(0);
  });

  test("a view whose chain broke goes out with its newest token alone", async () => {
    const h = await stateViewer();
    h.hub.publish(TOPIC, "k1", stamp(1), ["state"], {
      state: chain("s", "t"),
      tokens: { state: "t" },
    });
    h.hub.publish(TOPIC, "k1", stamp(2), ["state"], { tokens: { state: "u" } });
    h.hub.publish(TOPIC, "k1", stamp(3), ["transcript"], {
      ...inline("a", "b"),
      tokens: { transcript: "b" },
    });
    await h.clock.advance(PUSH_COALESCE_MS);
    const [change] = h.changes(h.full.written);
    expect(change).toMatchObject({ revision: 3, transcript: chain("a", "b") });
    expect(change).not.toHaveProperty("state");
    expect(change!.tokens).toEqual({ state: "u" });
    // A move the owner cannot name leaves no token to compare.
    h.hub.publish(TOPIC, "k1", stamp(4), ["state"], { tokens: { state: "v" } });
    h.hub.publish(TOPIC, "k1", stamp(5), ["state"]);
    await h.clock.advance(PUSH_KEY_THROTTLE_MS);
    expect(h.changes(h.full.written).at(-1)).not.toHaveProperty("tokens");
    expect(h.hub.metrics().pendingBytes).toBe(0);
  });

  test("a frame that cannot hold both views' data drops the transcript's first", async () => {
    const h = await stateViewer({ maxFrameBytes: 700 });
    h.hub.publish(TOPIC, "k1", stamp(1), ["transcript", "state"], {
      ...inline("a", "b", 400),
      state: chain("s", "t", 200),
      tokens: { transcript: "b", state: "t" },
    });
    await h.clock.advance(PUSH_COALESCE_MS);
    const [change] = h.changes(h.full.written);
    expect(change!.state).toEqual(chain("s", "t", 200));
    expect(change).not.toHaveProperty("transcript");
    expect(change!.tokens).toEqual({ transcript: "b" });
    expect(h.hub.metrics()).toMatchObject({ pendingBytes: 0, pendingEntries: 0 });
  });

  test("a new subscription is told which views it starts from, only when it takes them", async () => {
    const h = harness();
    const answer = { status: "ok", generation: "g", revision: 2 } as const;
    h.topic.answers.set("k1", { ...answer, tokens: { transcript: "t", state: "s" } });
    for (const [inlineState, tokens] of [
      [true, { transcript: "t", state: "s" }],
      [false, undefined],
    ] as const) {
      const result = await h.hub.setSubscriptions("owner", {
        streamId: h.open().streamId,
        setRevision: 1,
        subscriptions: [{ topic: TOPIC, key: "k1", inline: true, inlineState }],
      });
      if (result.status !== "applied") throw new Error(result.status);
      expect(result.subscriptions[0]).toEqual({
        topic: TOPIC,
        key: "k1",
        ...answer,
        ...(tokens ? { tokens } : {}),
      });
    }
  });
});
