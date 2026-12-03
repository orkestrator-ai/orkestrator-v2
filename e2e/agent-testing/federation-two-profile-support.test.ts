import { describe, expect, test } from "bun:test";
import {
  HOLD_MARKER,
  changesFor,
  describeStream,
  frameFacts,
  isRelayedFrame,
  lagSummary,
  latestAppliedSetAfter,
  nodeResets,
  pushFrameFacts,
  pushSetCallFacts,
  seqGaps,
  shouldHold,
  type TimedPushFrame,
  type TimedPushSetCall,
} from "./federation-two-profile-support";

const ORIGIN = "http://127.0.0.1:4000";
const MAIN = `${ORIGIN}/__orkestrator/events?excludeEvents=terminal-output-&relayedEvents=per-node&keepaliveEvents=1`;

describe("shouldHold", () => {
  test("holds only when the latest user message carries the marker", () => {
    expect(shouldHold([{ role: "user", content: `Wait. ${HOLD_MARKER}` }])).toBe(true);
    expect(
      shouldHold([
        { role: "user", content: [{ type: "text", text: HOLD_MARKER }] },
        { role: "assistant", content: "ok" },
      ]),
    ).toBe(true);
    expect(
      shouldHold([
        { role: "user", content: HOLD_MARKER },
        { role: "user", content: "Name this session." },
      ]),
    ).toBe(false);
    expect(shouldHold(undefined)).toBe(false);
  });
});

describe("describeStream", () => {
  test("tells the main, relayed and terminal streams apart as the gateway does", () => {
    expect(describeStream(MAIN)).toEqual({ kind: "main", perNode: true, relayedNodes: [] });
    expect(
      describeStream(
        `${ORIGIN}/__orkestrator/events?includeEvents=relayed-node-event%3Ab%2Crelayed-node-event%3Aa&since=g%3A3`,
      ),
    ).toEqual({ kind: "relayed", perNode: false, relayedNodes: ["a", "b"] });
    expect(
      describeStream(`${ORIGIN}/__orkestrator/events?includeEvents=terminal-output-abc`).kind,
    ).toBe("terminal");
    expect(describeStream(`${ORIGIN}/__orkestrator/invoke`).kind).toBe("other");
  });
});

describe("frameFacts", () => {
  test("keeps names, node ids and kinds, never payload bodies", () => {
    expect(
      frameFacts(
        JSON.stringify({
          event: "relayed-node-event:leaf",
          payload: {
            nodeId: "leaf",
            kind: "event",
            event: "change-projection-changed",
            payload: { secret: "x" },
          },
        }),
      ),
    ).toEqual({
      event: "relayed-node-event:leaf",
      nodeId: "leaf",
      relayedKind: "event",
      relayedEvent: "change-projection-changed",
    });
    expect(
      frameFacts(
        JSON.stringify({
          event: "relayed-node-event",
          payload: { nodeId: "leaf", kind: "resync" },
        }),
      ),
    ).toEqual({ event: "relayed-node-event", nodeId: "leaf", relayedKind: "resync" });
    expect(frameFacts(JSON.stringify({ event: "resource-changed", payload: { id: "e" } }))).toEqual(
      { event: "resource-changed" },
    );
    // Only the exact old name or the per-node prefix is relayed.
    expect(
      frameFacts(
        JSON.stringify({ event: "relayed-node-events", payload: { nodeId: "leaf", kind: "x" } }),
      ),
    ).toEqual({ event: "relayed-node-events" });
    expect(frameFacts("not json")).toBeNull();
    expect(frameFacts("null")).toBeNull();
    expect(frameFacts(JSON.stringify({ payload: 1 }))).toBeNull();
  });

  test("recognises both relayed names", () => {
    expect(isRelayedFrame({ event: "relayed-node-event" })).toBe(true);
    expect(isRelayedFrame({ event: "relayed-node-event:leaf" })).toBe(true);
    expect(isRelayedFrame({ event: "resource-changed" })).toBe(false);
    expect(isRelayedFrame({ event: "relayed-node-events" })).toBe(false);
  });
});

describe("lagSummary", () => {
  test("summarises samples and an empty run", () => {
    expect(lagSummary([300, 100, 200, 400])).toEqual({
      count: 4,
      minMs: 100,
      medianMs: 250,
      maxMs: 400,
    });
    expect(lagSummary([5])).toEqual({ count: 1, minMs: 5, medianMs: 5, maxMs: 5 });
    expect(lagSummary([])).toEqual({ count: 0, minMs: 0, medianMs: 0, maxMs: 0 });
  });
});

describe("push frames (to-do 8102 task 8)", () => {
  const changed = (seq: number, changes: unknown[]) =>
    JSON.stringify({ event: "push.changed", payload: { seq, changes } });
  const change = (key: string, nodeId?: string) => ({
    topic: "native-session",
    key,
    generation: "g1",
    revision: 3,
    parts: ["state"],
    ...(nodeId ? { nodeId } : {}),
  });

  test("reads changed and resync frames, and nothing else", () => {
    expect(pushFrameFacts(changed(4, [change("e/pi/a", "leaf"), change("own/pi/b")]))).toEqual({
      kind: "changed",
      seq: 4,
      changes: [
        { topic: "native-session", key: "e/pi/a", nodeId: "leaf" },
        { topic: "native-session", key: "own/pi/b" },
      ],
    });
    expect(
      pushFrameFacts(
        JSON.stringify({
          event: "push.resync",
          payload: { seq: 5, reason: "node-reset", topics: "all", nodeId: "leaf" },
        }),
      ),
    ).toEqual({ kind: "resync", seq: 5, reason: "node-reset", nodeId: "leaf" });
    expect(pushFrameFacts(JSON.stringify({ event: "resource-changed", payload: {} }))).toBeNull();
    expect(pushFrameFacts(JSON.stringify({ event: "push.changed", payload: { seq: 1 } }))).toBe(
      null,
    );
    expect(pushFrameFacts("not json")).toBeNull();
  });

  test("counts seq gaps on one connection", () => {
    expect(seqGaps([])).toBe(0);
    expect(seqGaps([3, 4, 5])).toBe(0);
    expect(seqGaps([1, 2, 4, 5, 7])).toBe(2);
    // A reconnected stream starts its own `seq` again.
    expect(seqGaps([5, 6, 1, 2])).toBe(0);
  });

  test("finds one node's key changes and node resets after a moment", () => {
    const frames: TimedPushFrame[] = [
      {
        kind: "changed",
        seq: 1,
        at: 100,
        changes: [{ topic: "native-session", key: "k", nodeId: "leaf" }],
      },
      { kind: "changed", seq: 2, at: 200, changes: [{ topic: "native-session", key: "k" }] },
      {
        kind: "changed",
        seq: 3,
        at: 300,
        changes: [{ topic: "native-session", key: "other", nodeId: "leaf" }],
      },
      { kind: "resync", seq: 4, at: 400, reason: "node-reset", nodeId: "leaf" },
      { kind: "resync", seq: 5, at: 450, reason: "pending-bound" },
      {
        kind: "changed",
        seq: 6,
        at: 500,
        changes: [{ topic: "native-session", key: "k", nodeId: "leaf" }],
      },
    ];
    const match = { nodeId: "leaf", topic: "native-session", key: "k" };
    expect(changesFor(frames, { ...match, since: 0 })).toEqual([100, 500]);
    expect(changesFor(frames, { ...match, since: 150 })).toEqual([500]);
    expect(nodeResets(frames, "leaf", 0)).toEqual([400]);
    expect(nodeResets(frames, "other", 0)).toEqual([]);
  });

  test("reads a node set call and its answer, ignoring other commands and nodes", () => {
    const body = (args: Record<string, unknown>, command = "push_set_subscriptions") =>
      JSON.stringify({ command, args });
    const args = {
      streamId: "s".repeat(24),
      setRevision: 7,
      nodeId: "leaf",
      subscriptions: [
        { topic: "native-session", key: "e/pi/a" },
        { topic: "native-session", key: "e/pi/b" },
      ],
    };
    const answer = {
      result: {
        status: "applied",
        setRevision: 7,
        seqBase: 2,
        subscriptions: [
          { topic: "native-session", key: "e/pi/a", status: "ok", generation: "g", revision: 1 },
          { topic: "native-session", key: "e/pi/b", status: "missing" },
        ],
      },
    };
    expect(pushSetCallFacts(body(args), answer, "leaf")).toEqual({
      setRevision: 7,
      keys: args.subscriptions,
      status: "applied",
      okKeys: ["e/pi/a"],
    });
    expect(
      pushSetCallFacts(
        body(args),
        { result: { status: "refused", reason: "unavailable" } },
        "leaf",
      ),
    ).toMatchObject({ status: "refused", okKeys: [] });
    expect(pushSetCallFacts(body(args), null, "leaf")).toMatchObject({ status: "unreadable" });
    expect(pushSetCallFacts(body(args), answer, "another")).toBeNull();
    expect(pushSetCallFacts(body({ ...args, nodeId: undefined }), answer, "leaf")).toBeNull();
    expect(pushSetCallFacts(body(args, "get_environment"), answer, "leaf")).toBeNull();
    expect(pushSetCallFacts("{", answer, "leaf")).toBeNull();
  });

  test("a delayed reply for a pre-reset set cannot qualify as recovery", () => {
    const delayed: TimedPushSetCall = {
      setRevision: 1,
      requestedAt: 90,
      answeredAt: 140,
      keys: [{ topic: "native-session", key: "e/pi/a" }],
      okKeys: ["e/pi/a"],
      status: "applied",
    };
    const fresh = { ...delayed, setRevision: 2, requestedAt: 110, answeredAt: 120 };
    expect(latestAppliedSetAfter([delayed], 100)).toBeUndefined();
    expect(latestAppliedSetAfter([fresh, delayed], 100)).toBe(fresh);
  });
});
