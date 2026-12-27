import { describe, expect, test } from "bun:test";
import type { NativeAgentLiveUpdate } from "@orkestrator/protocol/native-agent";
import { NATIVE_AGENT_ACTIVITY_EVENT } from "@orkestrator/protocol/native-agent-observation";
import {
  formatNativeSessionPushKey,
  PUSH_LIMITS,
  type PushChangeData,
  type PushStamp,
  formatPushFrame,
} from "@orkestrator/protocol/push-events";
import { ManualClock, flushMicrotasks } from "@orkestrator/protocol/testing/manual-clock";
import {
  NATIVE_SESSION_BRIDGE_BACKSTOP_MS,
  NATIVE_SESSION_BRIDGE_WAKE_FLOOR_MS,
  NATIVE_SESSION_OBSERVE_IDLE_MS,
  NATIVE_SESSION_OBSERVE_PENDING_MS,
  NATIVE_SESSION_OBSERVE_RESPONSIVE_MS,
  NativeSessionPushTopic,
  type NativeSessionLiveRead,
} from "./native-session-push-topic.js";
import { BackendPush, pushInlineChangesEnabled } from "./index.js";

const KEY = { environmentId: "env-1", agent: "claude", logicalSessionKey: "tab-1" };
const PUSH_KEY = formatNativeSessionPushKey(KEY);

interface SessionModel {
  transcript: number;
  state: number;
  phase: string;
}

function liveUpdate(model: SessionModel, input: NativeSessionLiveRead): NativeAgentLiveUpdate {
  const transcriptToken = `t${model.transcript}`;
  const stateToken = `s${model.state}:${model.phase}`;
  const identity = {} as never;
  return {
    viewVersion: 1,
    transcript:
      input.transcriptToken === transcriptToken
        ? { viewVersion: 1, status: "unchanged", token: transcriptToken, identity }
        : { viewVersion: 1, status: "snapshot", token: transcriptToken, value: {} as never },
    state:
      input.stateToken === stateToken
        ? { viewVersion: 1, status: "unchanged", token: stateToken, identity }
        : {
            viewVersion: 1,
            status: "snapshot",
            token: stateToken,
            value: { turn: { phase: model.phase } } as never,
          },
  };
}

function harness(model: SessionModel = { transcript: 1, state: 1, phase: "idle" }) {
  const clock = new ManualClock();
  const reads: NativeSessionLiveRead[] = [];
  const published: Array<{ key: string; stamp: PushStamp; parts: readonly string[] }> = [];
  const wakes: string[] = [];
  let observed = 0;
  const topic = new NativeSessionPushTopic({
    timers: clock,
    readLiveUpdate: async (input) => {
      reads.push(input);
      return liveUpdate(model, input);
    },
    sessionExists: async (key) => key.logicalSessionKey !== "missing",
    publish: (key, stamp, parts) => published.push({ key, stamp, parts }),
    onWake: (key) => wakes.push(key.logicalSessionKey),
    observeSession: () => {
      observed += 1;
      return () => {
        observed -= 1;
      };
    },
  });
  const advance = async (ms: number) => {
    await clock.advanceAsync(ms);
    await flushMicrotasks();
  };
  return { clock, topic, model, reads, published, wakes, observed: () => observed, advance };
}

describe("NativeSessionPushTopic", () => {
  test("validates keys against the known agents", () => {
    const { topic } = harness();
    expect(topic.validKey(PUSH_KEY)).toBe(true);
    expect(topic.validKey("env-1/not-an-agent/tab")).toBe(false);
    expect(topic.validKey("garbage")).toBe(false);
  });

  test("publishes the first authoritative tokens and later changes", async () => {
    const h = harness();
    h.topic.retain(PUSH_KEY);
    await h.advance(0);
    expect(h.reads).toHaveLength(1);
    expect(h.published.map((p) => p.parts)).toEqual([["transcript", "state"]]);
    expect(await h.topic.resolve(PUSH_KEY)).toMatchObject({ status: "ok", revision: 1 });

    h.model.transcript = 2;
    await h.advance(NATIVE_SESSION_OBSERVE_IDLE_MS);
    expect(h.reads.at(-1)).toMatchObject({ transcriptToken: "t1", stateToken: "s1:idle" });
    expect(h.published).toHaveLength(2);
    expect(h.published[1]!.parts).toEqual(["transcript"]);
    expect(h.published[1]!.stamp.revision).toBe(2);
    expect(await h.topic.resolve(PUSH_KEY)).toMatchObject({ status: "ok", revision: 2 });
    h.topic.dispose();
  });

  test("a phase change also names discovery, and a running turn is observed at the responsive cadence", async () => {
    const h = harness();
    h.topic.retain(PUSH_KEY);
    await h.advance(0);
    h.model.phase = "running";
    h.model.state = 2;
    await h.advance(NATIVE_SESSION_OBSERVE_IDLE_MS);
    expect([...h.published.at(-1)!.parts].sort()).toEqual(["discovery", "state"]);
    const readsBefore = h.reads.length;
    await h.advance(NATIVE_SESSION_OBSERVE_RESPONSIVE_MS);
    expect(h.reads.length).toBe(readsBefore + 1);
  });

  test("a quiet session publishes nothing, and a qualified idle one backs off", async () => {
    const h = harness();
    h.topic.retain(PUSH_KEY);
    await h.advance(0);
    await h.advance(60_000);
    expect(h.published).toHaveLength(1);
    // Claude's idle view is qualified only with quietObservation, so it keeps
    // the 1.5 s cadence: 40 reads a minute, the old one-viewer poll.
    expect(h.reads.length).toBeLessThanOrEqual(42);

    const codex = harness();
    const codexKey = formatNativeSessionPushKey({ ...KEY, agent: "opencode" });
    codex.topic.retain(codexKey);
    await codex.advance(0);
    await codex.advance(60_000);
    // The quiet ladder (3, 5, 10, 15 s...) reads far less.
    expect(codex.reads.length).toBeLessThan(10);
  });

  test("an activity announcement or invalidation wakes the session's observer at once", async () => {
    const h = harness();
    h.topic.retain(PUSH_KEY);
    await h.advance(0);
    h.model.state = 2;
    h.topic.observeEvent(NATIVE_AGENT_ACTIVITY_EVENT, {
      environment_id: "env-1",
      agent: "claude",
      logical_session_key: "tab-1",
      state: "working",
    });
    await h.advance(0);
    expect(h.published.slice(1).map((p) => p.parts)).toEqual([["state"]]);
    expect(h.wakes).toEqual(["tab-1"]);

    h.topic.observeEvent("resource-changed", {
      resource: "native-agent-session",
      id: "env-1",
      agent: "claude",
      logicalSessionKey: "tab-1",
    });
    await h.advance(0);
    expect(h.wakes).toEqual(["tab-1", "tab-1"]);
    // Another session's events and other resources do not wake it.
    h.topic.observeEvent("resource-changed", { resource: "native-agent-session", id: "env-2" });
    h.topic.observeEvent("resource-changed", { resource: "kanban", id: "env-1" });
    h.topic.observeEvent("terminal-output-x", { data: "..." });
    expect(h.wakes).toHaveLength(2);
  });

  test("a qualified idle bridge wakes only its observed session and falls back after stream loss", async () => {
    const clock = new ManualClock();
    let connected = true;
    const reads: string[] = [];
    const topic = new NativeSessionPushTopic({
      timers: clock,
      now: () => clock.now(),
      sessionExists: async () => true,
      canWakeFromBridge: () => connected,
      publish: () => undefined,
      readLiveUpdate: async (input) => {
        reads.push(input.logicalSessionKey);
        const identity = { providerSessionId: `provider-${input.logicalSessionKey}` };
        const update = liveUpdate({ transcript: 1, state: 1, phase: "idle" }, input);
        if (update.state.status === "snapshot") {
          Object.assign(update.state.value, {
            identity,
            turn: { phase: "idle", quietObservation: true },
          });
        }
        return update;
      },
    });
    topic.retain(PUSH_KEY);
    topic.retain(formatNativeSessionPushKey({ ...KEY, logicalSessionKey: "other" }));
    await clock.advanceAsync(0);
    expect(reads).toHaveLength(2);
    await clock.advanceAsync(5_000);
    expect(reads).toHaveLength(2);
    topic.wakeProvider(KEY.environmentId, KEY.agent, `provider-${KEY.logicalSessionKey}`);
    await clock.advanceAsync(0);
    expect(reads).toEqual([KEY.logicalSessionKey, "other", KEY.logicalSessionKey]);
    connected = false;
    topic.wakeProvider(KEY.environmentId, KEY.agent);
    await clock.advanceAsync(0);
    await clock.advanceAsync(3_000);
    expect(reads).toHaveLength(7);
    topic.dispose();
  });

  test("a running session on a revision-carrying bridge is read on its hints, not on a timer", async () => {
    const clock = new ManualClock();
    let mode: "revisions" | "hints" | "none" = "revisions";
    const model = { transcript: 1, state: 1, phase: "running" };
    const reads: number[] = [];
    const published: string[][] = [];
    const wakes: string[] = [];
    const topic = new NativeSessionPushTopic({
      timers: clock,
      now: () => clock.now(),
      sessionExists: async () => true,
      canWakeFromBridge: () => mode,
      // A hint marks fresh source work; only a backend wake drops the share.
      onWake: () => wakes.push("wake"),
      onBridgeWake: () => wakes.push("hint"),
      publish: (_key, _stamp, parts) => published.push([...parts]),
      readLiveUpdate: async (input) => {
        reads.push(clock.now());
        const update = liveUpdate(model, input);
        if (update.state.status === "snapshot") {
          Object.assign(update.state.value, {
            identity: { providerSessionId: "provider-1" },
            turn: { phase: model.phase },
          });
        }
        return update;
      },
    });
    const advance = async (ms: number) => {
      await clock.advanceAsync(ms);
      await flushMicrotasks();
    };
    topic.retain(PUSH_KEY);
    await advance(0);
    expect(reads).toEqual([0]);
    // A quiet running turn: no timer reads (the old cadence read every 500 ms).
    await advance(10_000);
    expect(reads).toEqual([0]);
    expect(topic.metrics().bridgeObservers).toBe(1);

    // The bridge says the transcript moved: one read, at once.
    model.transcript = 2;
    topic.wakeProvider(KEY.environmentId, KEY.agent, "provider-1", ["transcript"]);
    await advance(0);
    expect(reads).toEqual([0, 10_000]);
    expect(published.at(-1)).toEqual(["transcript"]);

    // A streaming burst: hints inside the floor share one read at the floor.
    model.transcript = 3;
    for (let index = 0; index < 5; index += 1) {
      topic.wakeProvider(KEY.environmentId, KEY.agent, "provider-1", ["transcript"]);
    }
    await advance(NATIVE_SESSION_BRIDGE_WAKE_FLOOR_MS - 1);
    expect(reads).toHaveLength(2);
    await advance(1);
    expect(reads).toEqual([0, 10_000, 10_000 + NATIVE_SESSION_BRIDGE_WAKE_FLOOR_MS]);

    expect(new Set(wakes)).toEqual(new Set(["hint"]));

    // Another session's hint wakes nothing here.
    topic.wakeProvider(KEY.environmentId, KEY.agent, "provider-2", ["state"]);
    await advance(NATIVE_SESSION_BRIDGE_WAKE_FLOOR_MS);
    expect(reads).toHaveLength(3);

    // The backstop still reads a session nothing announced.
    await advance(NATIVE_SESSION_BRIDGE_BACKSTOP_MS);
    expect(reads).toHaveLength(4);

    // The stream goes down: the provider-wide hint reads once, then the
    // running cadence is back.
    mode = "none";
    topic.wakeProvider(KEY.environmentId, KEY.agent);
    await advance(0);
    const afterLoss = reads.length;
    expect(afterLoss).toBe(5);
    await advance(NATIVE_SESSION_OBSERVE_RESPONSIVE_MS);
    expect(reads.length).toBe(afterLoss + 1);
    expect(topic.metrics().bridgeObservers).toBe(0);
    topic.dispose();
  });

  test.each([
    ["revisions", "running", NATIVE_SESSION_OBSERVE_RESPONSIVE_MS],
    ["revisions", "idle", NATIVE_SESSION_OBSERVE_IDLE_MS],
    ["hints", "idle", NATIVE_SESSION_OBSERVE_IDLE_MS],
  ] as const)(
    "on a %s bridge a settling dispatch keeps a %s session on a timer, because time alone ends it",
    async (bridge, phase, cadenceMs) => {
      const clock = new ManualClock();
      const published: string[][] = [];
      let reads = 0;
      let status: "reconciling" | "action-required" = "reconciling";
      const model = { transcript: 1, state: 1, phase };
      const topic = new NativeSessionPushTopic({
        timers: clock,
        now: () => clock.now(),
        sessionExists: async () => true,
        canWakeFromBridge: () => bridge,
        publish: (_key, _stamp, parts) => published.push([...parts]),
        readLiveUpdate: async (input) => {
          reads += 1;
          const update = liveUpdate(model, input);
          if (update.state.status === "snapshot") {
            Object.assign(update.state.value, {
              identity: { providerSessionId: "provider-1" },
              turn: { phase, quietObservation: true },
              recoverableDispatch: { requestId: "steer-1", createdAt: "", status },
            });
          }
          return update;
        },
      });
      topic.retain(PUSH_KEY);
      await clock.advanceAsync(0);
      await flushMicrotasks();
      published.length = 0;

      // Reads that find nothing new leave it settling, so they go on.
      for (let unchanged = 1; unchanged <= 5; unchanged += 1) {
        await clock.advanceAsync(cadenceMs);
        await flushMicrotasks();
        expect(reads).toBe(1 + unchanged);
      }
      expect(published).toEqual([]);

      status = "action-required";
      model.state = 2;
      await clock.advanceAsync(cadenceMs);
      await flushMicrotasks();
      expect(published).toEqual([["state"]]);

      // Settled: the bridge's hints and the backstop are enough again.
      const settledReads = reads;
      await clock.advanceAsync(NATIVE_SESSION_BRIDGE_BACKSTOP_MS - 1);
      await flushMicrotasks();
      expect(reads).toBe(settledReads);
      topic.dispose();
    },
  );

  test("a hint reads only the parts it names; anything else reads both (efficiency 2002 T-4)", async () => {
    const clock = new ManualClock();
    const model = { transcript: 1, state: 1, phase: "running" };
    const reads: NativeSessionLiveRead[] = [];
    const published: string[][] = [];
    const topic = new NativeSessionPushTopic({
      timers: clock,
      now: () => clock.now(),
      sessionExists: async () => true,
      canWakeFromBridge: () => "revisions",
      publish: (_key, _stamp, parts) => published.push([...parts]),
      readLiveUpdate: async (input) => {
        reads.push(input);
        // Answers both parts whatever was asked: the observer must not apply
        // the part it skipped.
        const update = liveUpdate(model, input);
        if (update.state.status === "snapshot") {
          Object.assign(update.state.value, {
            identity: { providerSessionId: "provider-1" },
            turn: { phase: model.phase },
          });
        }
        return update;
      },
    });
    const advance = async (ms: number) => {
      await clock.advanceAsync(ms);
      await flushMicrotasks();
    };
    const hint = (parts?: Array<"state" | "transcript">) =>
      topic.wakeProvider(KEY.environmentId, KEY.agent, "provider-1", parts);
    topic.retain(PUSH_KEY);
    await advance(0);
    // The first read has no tokens to keep, so it reads both.
    expect(reads.at(-1)!.parts).toBeUndefined();

    // A transcript-only hint issues no state read.
    model.transcript = 2;
    hint(["transcript"]);
    await advance(NATIVE_SESSION_BRIDGE_WAKE_FLOOR_MS);
    expect(reads).toHaveLength(2);
    expect(reads.at(-1)!.parts).toEqual(["transcript"]);
    expect(published.at(-1)).toEqual(["transcript"]);

    // A state-only hint issues no transcript read; a state change the stale
    // transcript answer could not have hidden is still published.
    model.state = 2;
    model.transcript = 3;
    hint(["state"]);
    await advance(NATIVE_SESSION_BRIDGE_WAKE_FLOOR_MS);
    expect(reads.at(-1)!.parts).toEqual(["state"]);
    expect(published.at(-1)).toEqual(["state"]);
    // The skipped `pending` part did not put the observer on the pending
    // cadence: it is still waiting on hints.
    await advance(NATIVE_SESSION_OBSERVE_PENDING_MS);
    expect(reads).toHaveLength(3);
    expect(topic.metrics().bridgeObservers).toBe(1);

    // Hints for both parts inside the floor read both.
    hint(["state"]);
    hint(["transcript"]);
    await advance(NATIVE_SESSION_BRIDGE_WAKE_FLOOR_MS);
    expect(reads.at(-1)!.parts).toBeUndefined();
    expect(published.at(-1)).toEqual(["transcript"]);

    // A hint without parts reads both.
    hint();
    await advance(NATIVE_SESSION_BRIDGE_WAKE_FLOOR_MS);
    expect(reads.at(-1)!.parts).toBeUndefined();

    // A backend wake alongside a hint reads both.
    hint(["transcript"]);
    topic.wake(KEY);
    await advance(NATIVE_SESSION_BRIDGE_WAKE_FLOOR_MS);
    expect(reads.at(-1)!.parts).toBeUndefined();

    // The backstop reads both.
    const before = reads.length;
    await advance(NATIVE_SESSION_BRIDGE_BACKSTOP_MS);
    expect(reads.length).toBe(before + 1);
    expect(reads.at(-1)!.parts).toBeUndefined();
    expect(topic.metrics().narrowedReads).toBe(2);

    // A single hint late in the window must preserve the original full-read
    // deadline even when there are no more bridge events.
    await advance(NATIVE_SESSION_BRIDGE_BACKSTOP_MS - 1_000);
    model.transcript += 1;
    const beforeLateHint = reads.length;
    hint(["transcript"]);
    await advance(0);
    expect(reads).toHaveLength(beforeLateHint + 1);
    expect(reads.at(-1)!.parts).toEqual(["transcript"]);
    await advance(1_000);
    expect(reads).toHaveLength(beforeLateHint + 2);
    expect(reads.at(-1)!.parts).toBeUndefined();

    // A steady run of transcript hints never postpones the state backstop:
    // once the last full read is a backstop old, the next hint reads both.
    const fullAt = clock.now();
    while (clock.now() - fullAt < NATIVE_SESSION_BRIDGE_BACKSTOP_MS) {
      hint(["transcript"]);
      await advance(NATIVE_SESSION_BRIDGE_WAKE_FLOOR_MS);
      const parts = reads.at(-1)!.parts;
      if (clock.now() - fullAt <= NATIVE_SESSION_BRIDGE_BACKSTOP_MS) {
        expect(parts === undefined || parts.join() === "transcript").toBe(true);
      }
    }
    hint(["transcript"]);
    await advance(NATIVE_SESSION_BRIDGE_WAKE_FLOOR_MS);
    const recent = reads.slice(-3).map((read) => read.parts);
    expect(recent).toContain(undefined);
    topic.dispose();
  });

  test("uses a hint received while the first read is establishing the bridge cadence", async () => {
    const clock = new ManualClock();
    const held = Promise.withResolvers<void>();
    const model = { transcript: 1, state: 1, phase: "running" };
    const published: string[][] = [];
    let reads = 0;
    const topic = new NativeSessionPushTopic({
      timers: clock,
      now: () => clock.now(),
      sessionExists: async () => true,
      canWakeFromBridge: () => "revisions",
      publish: (_key, _stamp, parts) => published.push([...parts]),
      readLiveUpdate: async (input) => {
        const update = liveUpdate(model, input);
        if (update.state.status === "snapshot") {
          Object.assign(update.state.value, { identity: { providerSessionId: "provider-1" } });
        }
        if (++reads === 1) await held.promise;
        return update;
      },
    });
    try {
      topic.retain(PUSH_KEY);
      await clock.advanceAsync(0);
      expect(reads).toBe(1);
      model.state = 2;
      topic.wakeProvider(KEY.environmentId, KEY.agent, "provider-1", ["state"]);
      held.resolve();
      await flushMicrotasks();
      await clock.advanceAsync(NATIVE_SESSION_BRIDGE_WAKE_FLOOR_MS);
      expect(reads).toBe(2);
      expect(published.at(-1)).toEqual(["state"]);
    } finally {
      topic.dispose();
    }
  });

  test("an older bridge's live stream (hints) does not stop a running session's cadence", async () => {
    const clock = new ManualClock();
    const reads: number[] = [];
    const topic = new NativeSessionPushTopic({
      timers: clock,
      now: () => clock.now(),
      sessionExists: async () => true,
      canWakeFromBridge: () => "hints",
      publish: () => undefined,
      readLiveUpdate: async (input) => {
        reads.push(clock.now());
        const update = liveUpdate({ transcript: 1, state: 1, phase: "running" }, input);
        if (update.state.status === "snapshot") {
          Object.assign(update.state.value, {
            identity: { providerSessionId: "provider-1" },
            turn: { phase: "running" },
          });
        }
        return update;
      },
    });
    topic.retain(PUSH_KEY);
    await clock.advanceAsync(0);
    await clock.advanceAsync(NATIVE_SESSION_OBSERVE_RESPONSIVE_MS * 4);
    expect(reads).toHaveLength(5);
    topic.dispose();
  });

  test("a missing or unavailable part is announced once, not on every read", async () => {
    let fail = false;
    const clock = new ManualClock();
    const published: string[][] = [];
    const topic = new NativeSessionPushTopic({
      timers: clock,
      readLiveUpdate: async (input) => {
        const update = liveUpdate({ transcript: 1, state: 1, phase: "idle" }, input);
        return fail
          ? { ...update, state: { viewVersion: 1, status: "unavailable", retryable: true } }
          : update;
      },
      sessionExists: async () => true,
      publish: (_key, _stamp, parts) => published.push([...parts]),
    });
    topic.retain(PUSH_KEY);
    await clock.advanceAsync(0);
    published.length = 0;
    fail = true;
    await clock.advanceAsync(NATIVE_SESSION_OBSERVE_IDLE_MS);
    await clock.advanceAsync(NATIVE_SESSION_OBSERVE_IDLE_MS);
    await clock.advanceAsync(NATIVE_SESSION_OBSERVE_IDLE_MS);
    expect(published).toEqual([["state"]]);
    fail = false;
    await clock.advanceAsync(NATIVE_SESSION_OBSERVE_IDLE_MS);
    expect(published).toEqual([["state"], ["state"]]);
    topic.dispose();
  });

  test("a viewer's stale mount snapshot is invalidated while the transcript stays pending", async () => {
    const clock = new ManualClock();
    const published: string[][] = [];
    const model = { transcript: 1, state: 1, phase: "idle" };
    let pending = true;
    const topic = new NativeSessionPushTopic({
      timers: clock,
      sessionExists: async () => true,
      publish: (_key, _stamp, parts) => published.push([...parts]),
      readLiveUpdate: async (input) => ({
        ...liveUpdate(model, input),
        ...(pending ? { transcript: { viewVersion: 1, status: "pending" } as const } : {}),
      }),
    });
    topic.retain(PUSH_KEY);
    expect(await topic.resolve(PUSH_KEY)).toMatchObject({ status: "ok", revision: 0 });
    // The viewer has already read state 1. The very first observer round sees state 2.
    model.state = 2;
    await clock.advanceAsync(0);
    expect(published).toEqual([["state"]]);
    model.state = 3;
    await clock.advanceAsync(NATIVE_SESSION_OBSERVE_PENDING_MS - 1);
    expect(published).toHaveLength(1);
    await clock.advanceAsync(1);
    expect(published).toEqual([["state"], ["state"]]);
    pending = false;
    await clock.advanceAsync(NATIVE_SESSION_OBSERVE_PENDING_MS);
    expect(published).toEqual([["state"], ["state"], ["transcript"]]);
    topic.dispose();
  });

  test("release stops the observer and its read sharing; retain again starts a new generation", async () => {
    const h = harness();
    h.topic.retain(PUSH_KEY);
    await h.advance(0);
    expect(h.observed()).toBe(1);
    const first = await h.topic.resolve(PUSH_KEY);
    h.topic.release(PUSH_KEY);
    expect(h.observed()).toBe(0);
    expect(h.clock.pendingCount()).toBe(0);
    const reads = h.reads.length;
    await h.advance(60_000);
    expect(h.reads.length).toBe(reads);
    expect(await h.topic.resolve(PUSH_KEY)).toEqual({ status: "missing" });

    h.topic.retain(PUSH_KEY);
    const second = await h.topic.resolve(PUSH_KEY);
    expect(
      first.status === "ok" && second.status === "ok" && first.generation !== second.generation,
    ).toBe(true);
    h.topic.dispose();
  });

  test("a session that does not exist resolves missing", async () => {
    const h = harness();
    const key = formatNativeSessionPushKey({ ...KEY, logicalSessionKey: "missing" });
    h.topic.retain(key);
    expect(await h.topic.resolve(key)).toEqual({ status: "missing" });
    h.topic.dispose();
  });
});

describe("BackendPush end to end", () => {
  test("two viewers of one session cost one observer read per round, and both get the frame", async () => {
    const clock = new ManualClock();
    const model: SessionModel = { transcript: 1, state: 1, phase: "running" };
    const reads: NativeSessionLiveRead[] = [];
    const push = new BackendPush({
      hub: { timers: clock, now: () => clock.now() },
      sessionExists: async () => true,
      nativeAgents: () => ({
        getLiveUpdate: async (input) => {
          reads.push(input);
          return liveUpdate(model, input);
        },
        observePushSession: () => () => undefined,
        forgetPushSettled: () => undefined,
      }),
    });
    const frames: Array<{ viewer: string; event: string; payload: unknown }> = [];
    const open = (viewer: string) =>
      push.openConnection("owner", {
        write: (event, payload) => {
          frames.push({ viewer, event, payload });
          return Buffer.byteLength(formatPushFrame(event, payload));
        },
        backpressured: () => false,
      });
    const a = open("a");
    const b = open("b");
    const subscriptions = [{ topic: "native-session", key: PUSH_KEY }];
    await push.setSubscriptions("owner", { streamId: a, setRevision: 1, subscriptions });
    await push.setSubscriptions("owner", { streamId: b, setRevision: 1, subscriptions });
    await clock.advanceAsync(0);
    expect(reads).toHaveLength(1);
    // A quiet running turn for ten seconds: one observer read per 500 ms, no frames.
    await clock.advanceAsync(10_000);
    expect(reads.length).toBeLessThanOrEqual(21);
    expect(frames.map((f) => f.viewer).sort()).toEqual(["a", "b"]);
    frames.length = 0;

    model.transcript = 2;
    await clock.advanceAsync(NATIVE_SESSION_OBSERVE_RESPONSIVE_MS);
    await clock.advanceAsync(50);
    expect(frames.map((f) => f.viewer).sort()).toEqual(["a", "b"]);
    expect(push.metrics()).toMatchObject({
      connections: 2,
      subscriptionsByTopic: { "native-session": 2 },
      observedKeysByTopic: { "native-session": 1 },
      topics: { "native-session": { observers: 1 } },
    });

    // Closing both views stops the observer: nothing is read for a session no one sees.
    push.closeConnection(a);
    push.closeConnection(b);
    const after = reads.length;
    await clock.advanceAsync(10_000);
    expect(reads.length).toBe(after);
    expect(push.metrics().topics["native-session"].observers).toBe(0);
    push.dispose();
  });

  test("an announced activity reaches the subscribed connection within the coalescing window", async () => {
    const clock = new ManualClock();
    const model: SessionModel = { transcript: 1, state: 1, phase: "idle" };
    const push = new BackendPush({
      hub: { timers: clock, now: () => clock.now() },
      sessionExists: async () => true,
      nativeAgents: () => ({
        getLiveUpdate: async (input) => liveUpdate(model, input),
        observePushSession: () => () => undefined,
        forgetPushSettled: () => undefined,
      }),
    });
    const written: number[] = [];
    const stream = push.openConnection("owner", {
      write: (event, payload) => {
        written.push(clock.now());
        return Buffer.byteLength(formatPushFrame(event, payload));
      },
      backpressured: () => false,
    });
    await push.setSubscriptions("owner", {
      streamId: stream,
      setRevision: 1,
      subscriptions: [{ topic: "native-session", key: PUSH_KEY }],
    });
    await clock.advanceAsync(50);
    written.length = 0;
    // An approval parks the turn: the bridge-side change and its announcement.
    model.state = 2;
    const announcedAt = clock.now() + 100;
    await clock.advanceAsync(100);
    push.observeEvent(NATIVE_AGENT_ACTIVITY_EVENT, {
      environment_id: KEY.environmentId,
      agent: KEY.agent,
      logical_session_key: KEY.logicalSessionKey,
      state: "waiting",
    });
    await clock.advanceAsync(0);
    await clock.advanceAsync(50);
    expect(written).toHaveLength(1);
    // Backend share of the observation latency, excluding the provider read.
    expect(written[0]! - announcedAt).toBeLessThanOrEqual(50);
    push.dispose();
  });

  test("rejects malformed subscribe arguments", async () => {
    const push = new BackendPush({
      sessionExists: async () => true,
      nativeAgents: () => undefined,
    });
    await expect(
      push.setSubscriptions("o", { streamId: "x", setRevision: -1, subscriptions: [] }),
    ).rejects.toThrow("setRevision");
    await expect(
      push.setSubscriptions("o", { streamId: 1, setRevision: 1, subscriptions: [] }),
    ).rejects.toThrow("streamId");
    await expect(
      push.setSubscriptions("o", { streamId: "x", setRevision: 1, subscriptions: [], nodeId: 5 }),
    ).rejects.toThrow("nodeId");
    push.dispose();
  });

  test("a null nodeId is the backend's own set, as an absent one is", async () => {
    // 2.39.9-beta published `nodeId` as `anyOf [string, null]`.
    const push = new BackendPush({
      sessionExists: async () => true,
      nativeAgents: () => undefined,
    });
    const stream = push.openConnection("owner", { write: () => 1, backpressured: () => false });
    const absent = await push.setSubscriptions("owner", {
      streamId: stream,
      setRevision: 1,
      subscriptions: [{ topic: "native-session", key: PUSH_KEY }],
    });
    const nulled = await push.setSubscriptions("owner", {
      streamId: stream,
      setRevision: 2,
      subscriptions: [{ topic: "native-session", key: PUSH_KEY }],
      nodeId: null,
    });
    expect(nulled).toEqual({ ...absent, setRevision: 2 } as typeof nulled);
    push.dispose();
  });
});

describe("inline transcript deltas", () => {
  function inlineHarness(text = "new text") {
    const clock = new ManualClock();
    const state = { wants: true, token: 1, state: 1, text, base: null as string | null };
    const reads: NativeSessionLiveRead[] = [];
    const published: Array<PushChangeData | undefined> = [];
    const topic = new NativeSessionPushTopic({
      timers: clock,
      sessionExists: async () => true,
      wantsInline: () => state.wants,
      leanDelta: (delta) => ({ messageUpserts: delta.messageUpserts }),
      leanState: (snapshot) =>
        snapshot.status === "snapshot" ? { set: { title: state.text } } : undefined,
      publish: (_key, _stamp, _parts, data) => published.push(data),
      readLiveUpdate: async (input) => {
        reads.push(input);
        const update = liveUpdate(
          { transcript: state.token, state: state.state, phase: "idle" },
          input,
        );
        if (!input.delta || !input.transcriptToken || update.transcript.status !== "snapshot")
          return update;
        return {
          ...update,
          transcript: {
            viewVersion: 1,
            status: "delta",
            baseToken: state.base ?? input.transcriptToken,
            token: `t${state.token}`,
            identity: {} as never,
            delta: { messageUpserts: [{ text: state.text }], freshness: "current" } as never,
          },
        };
      },
    });
    const move = async () => {
      state.token += 1;
      await clock.advanceAsync(NATIVE_SESSION_OBSERVE_IDLE_MS);
    };
    return { clock, state, reads, published, topic, move };
  }

  test("a change is published with the delta from the view announced before it", async () => {
    const h = inlineHarness();
    h.topic.retain(PUSH_KEY);
    await h.clock.advanceAsync(0);
    // The first answer has no base: only the views it names.
    expect(h.published).toEqual([{ tokens: { transcript: "t1", state: "s1:idle" } }]);
    await h.move();
    expect(h.published[1]).toEqual({
      transcript: {
        base: "t1",
        links: [
          { token: "t2", delta: { messageUpserts: [{ text: "new text" }], freshness: "current" } },
        ],
      },
      tokens: { transcript: "t2" },
    });
    expect(h.topic.metrics()).toMatchObject({ inlineDeltas: 1, inlineOversize: 0 });
    h.topic.dispose();
  });

  test("no delta is asked for while no subscriber takes one", async () => {
    const h = inlineHarness();
    h.state.wants = false;
    h.topic.retain(PUSH_KEY);
    await h.clock.advanceAsync(0);
    await h.move();
    expect(h.reads.some((read) => read.delta)).toBe(false);
    expect(h.published).toEqual([undefined, undefined]);
    h.topic.dispose();
  });

  test("one too large for a frame, or from another view, is a signal", async () => {
    const h = inlineHarness("x".repeat(PUSH_LIMITS.maxInlineBytes));
    h.topic.retain(PUSH_KEY);
    await h.clock.advanceAsync(0);
    await h.move();
    expect(h.topic.metrics()).toMatchObject({ inlineDeltas: 0, inlineOversize: 1 });
    h.state.text = "small";
    h.state.base = "another-view";
    await h.move();
    expect(h.published.slice(1)).toEqual([
      { tokens: { transcript: "t2" } },
      { tokens: { transcript: "t3" } },
    ]);
    h.topic.dispose();
  });

  test("a state change is published with the fields that changed", async () => {
    const h = inlineHarness();
    h.topic.retain(PUSH_KEY);
    await h.clock.advanceAsync(0);
    h.state.state = 2;
    await h.clock.advanceAsync(NATIVE_SESSION_OBSERVE_IDLE_MS);
    expect(h.published[1]).toEqual({
      state: {
        base: "s1:idle",
        links: [{ token: "s2:idle", delta: { set: { title: "new text" } } }],
      },
      tokens: { state: "s2:idle" },
    });
    // One over the bound is named, not carried.
    h.state.text = "x".repeat(PUSH_LIMITS.maxInlineBytes);
    h.state.state = 3;
    await h.clock.advanceAsync(NATIVE_SESSION_OBSERVE_IDLE_MS);
    expect(h.published[2]).toEqual({ tokens: { state: "s3:idle" } });
    h.topic.dispose();
  });

  test("a new subscriber is told the views read so far, and nothing about ones it must read", async () => {
    const h = inlineHarness();
    h.topic.retain(PUSH_KEY);
    // Nothing read yet: the first answer will be announced.
    expect(await h.topic.resolve(PUSH_KEY)).toMatchObject({ status: "ok", tokens: {} });
    await h.clock.advanceAsync(0);
    expect(await h.topic.resolve(PUSH_KEY)).toMatchObject({
      tokens: { transcript: "t1", state: "s1:idle" },
    });
    h.topic.dispose();

    const clock = new ManualClock();
    const gone = new NativeSessionPushTopic({
      timers: clock,
      sessionExists: async () => true,
      publish: () => undefined,
      readLiveUpdate: async (input) => ({
        ...liveUpdate({ transcript: 1, state: 1, phase: "idle" }, input),
        state: { viewVersion: 1, status: "unavailable", retryable: true },
      }),
    });
    gone.retain(PUSH_KEY);
    await clock.advanceAsync(0);
    expect(await gone.resolve(PUSH_KEY)).not.toHaveProperty("tokens");
    gone.dispose();
  });

  test("the operator's switch withdraws the offer and ignores a request for it", async () => {
    expect(pushInlineChangesEnabled({})).toBe(true);
    expect(pushInlineChangesEnabled({ ORKESTRATOR_PUSH_INLINE_CHANGES: "on" })).toBe(true);
    for (const value of ["off", "0", " FALSE "])
      expect(pushInlineChangesEnabled({ ORKESTRATOR_PUSH_INLINE_CHANGES: value })).toBe(false);

    for (const inlineChanges of [true, false]) {
      const push = new BackendPush({
        inlineChanges,
        sessionExists: async () => true,
        nativeAgents: () => undefined,
      });
      expect(push.versions).toEqual(inlineChanges ? [1, 2, 3] : [1]);
      const streamId = push.openConnection("o", { write: () => 1, backpressured: () => false });
      await push.setSubscriptions("o", {
        streamId,
        setRevision: 1,
        subscriptions: [{ topic: "native-session", key: PUSH_KEY, inline: true }],
      });
      expect(push.hub.wantsInline("native-session", PUSH_KEY)).toBe(inlineChanges);
      push.dispose();
    }
  });
});
