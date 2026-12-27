import { describe, expect, test } from "bun:test";
import {
  applyNativeAgentTranscriptDelta,
  nativeAgentCapabilities,
  type NativeAgentLiveUpdate,
  type NativeAgentSessionStateView,
  type NativeAgentTranscriptDelta,
  type NativeAgentTranscriptView,
  type NativeAgentViewIdentity,
} from "./native-agent.js";
import {
  expandNativeAgentLeanStatePart,
  expandNativeAgentLeanTranscriptDelta,
  expandNativeAgentLeanTranscriptPart,
  expandPushedStateDelta,
  expandPushedTranscriptDelta,
  isNativeAgentLeanLiveUpdate,
  leanNativeAgentLiveUpdate,
  leanNativeAgentStateDelta,
  leanNativeAgentTranscriptDelta,
  nativeAgentLiveIdSplice,
} from "./native-agent-lean-update.js";
import { buildNativeAgentMessagePatch } from "./native-agent-transcript-patch.js";

const identity: NativeAgentViewIdentity = {
  backendInstanceId: "backend-1",
  environmentId: "env-1",
  platform: "claude",
  logicalSessionKey: "env-env-1:tab-1",
  providerSessionId: "provider-session",
  sourceGeneration: "generation-1",
};

interface Row {
  id: string;
  text: string;
}

const rows = (ids: string[]): Row[] => ids.map((id) => ({ id, text: `text ${id}` }));

function view(
  ids: string[],
  extra: Partial<NativeAgentTranscriptView<Row>> = {},
): NativeAgentTranscriptView<Row> {
  return {
    identity,
    freshness: "current",
    messages: rows(ids),
    historyEpoch: "epoch-1",
    historyComplete: false,
    historyCursor: "cursor-1",
    title: "A title",
    messageWindow: { limit: 100, truncated: true, canLoadEarlier: true },
    providerRevision: 4,
    historyReconciliationToken: "reconcile-1",
    ...extra,
  } as NativeAgentTranscriptView<Row>;
}

function delta(
  extra: Partial<NativeAgentTranscriptDelta<Row>> = {},
): NativeAgentTranscriptDelta<Row> {
  return {
    messageUpserts: [],
    deletedMessageIds: [],
    freshness: "current",
    historyEpoch: "epoch-1",
    historyComplete: false,
    historyCursor: "cursor-1",
    title: "A title",
    messageWindow: { limit: 100, truncated: true, canLoadEarlier: true },
    providerRevision: 5,
    historyReconciliationToken: "reconcile-1",
    ...extra,
  };
}

/** What crossing the wire does to `undefined` fields. */
const wire = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

describe("lean transcript deltas", () => {
  const cases: Array<[string, NativeAgentTranscriptView<Row>, NativeAgentTranscriptDelta<Row>]> = [
    [
      "a streamed row changes",
      view(["a", "b"]),
      delta({ messageUpserts: [{ id: "b", text: "text b, more" }] }),
    ],
    [
      "a row joins the tail",
      view(["a", "b"]),
      delta({ messageUpserts: [{ id: "c", text: "new" }], liveMessageIds: ["a", "b", "c"] }),
    ],
    [
      "a row joins a full window, the oldest leaves it",
      view(["a", "b", "c"]),
      delta({ messageUpserts: [{ id: "d", text: "new" }], liveMessageIds: ["b", "c", "d"] }),
    ],
    ["the rows are reordered", view(["a", "b", "c"]), delta({ liveMessageIds: ["a", "c", "b"] })],
    [
      "a row in the middle is removed",
      view(["a", "b", "c"]),
      delta({ deletedMessageIds: ["b"], liveMessageIds: ["a", "c"] }),
    ],
    [
      "the history cursor is cleared",
      view(["a"]),
      delta({ historyCursor: undefined, historyComplete: true }),
    ],
    ["the history cursor moves", view(["a"]), delta({ historyCursor: "cursor-2" })],
    [
      "the reconciliation token is cleared",
      view(["a"]),
      delta({ historyReconciliationToken: undefined }),
    ],
    [
      "title, window, freshness and revised rows change",
      view(["a"]),
      delta({
        title: "Renamed",
        messageWindow: { limit: 100, truncated: false, canLoadEarlier: false },
        freshness: "cached",
        revisedMessages: [{ id: "old", text: "late result" }],
      }),
    ],
    ["an empty revised list clears notes", view(["a"]), delta({ revisedMessages: [] })],
    [
      "a base without optional fields",
      view(["a"], {
        historyCursor: undefined,
        title: undefined,
        messageWindow: undefined,
        providerRevision: undefined,
        historyReconciliationToken: undefined,
      }),
      delta({ historyCursor: "cursor-9", title: undefined, messageWindow: undefined }),
    ],
  ];

  for (const [name, base, full] of cases) {
    test(`applied to its base it equals the whole delta: ${name}`, () => {
      const lean = wire(leanNativeAgentTranscriptDelta(base, full));
      const expanded = expandNativeAgentLeanTranscriptDelta(base, lean);
      expect(expanded).not.toBeNull();
      const viaLean = applyNativeAgentTranscriptDelta(base, expanded!);
      const viaWhole = applyNativeAgentTranscriptDelta(base, wire(full));
      expect(viaWhole).not.toBeNull();
      expect(wire(viaLean)).toEqual(wire(viaWhole));
    });
  }

  test("only what differs from the base is sent", () => {
    const lean = leanNativeAgentTranscriptDelta(
      view(["a"]),
      delta({ messageUpserts: [{ id: "a", text: "more" }] }),
    );
    expect(lean).toEqual({ messageUpserts: [{ id: "a", text: "more" }], providerRevision: 5 });
  });

  test("a cleared history cursor is distinguished from an omitted one", () => {
    const base = view(["a"]);
    const cleared = wire(leanNativeAgentTranscriptDelta(base, delta({ historyCursor: undefined })));
    const kept = wire(leanNativeAgentTranscriptDelta(base, delta()));
    expect(cleared.historyCursor).toBeNull();
    expect("historyCursor" in kept).toBe(false);
    expect(expandNativeAgentLeanTranscriptDelta(base, cleared)?.historyCursor).toBeUndefined();
    expect(expandNativeAgentLeanTranscriptDelta(base, kept)?.historyCursor).toBe("cursor-1");
  });
});

describe("live id splices (2009)", () => {
  test("an append and a head drop are a splice that rebuilds the list", () => {
    const base = ["a", "b", "c"];
    for (const next of [["a", "b", "c", "d"], ["b", "c", "d"], ["c"], [], ["x", "y"]]) {
      const splice = nativeAgentLiveIdSplice(base, next);
      expect(splice).not.toBeNull();
      expect([...base.slice(splice!.drop), ...splice!.append]).toEqual(next);
    }
  });

  test("a reorder or a removal in the middle sends the whole list", () => {
    expect(nativeAgentLiveIdSplice(["a", "b", "c"], ["a", "c", "b"])).toBeNull();
    expect(nativeAgentLiveIdSplice(["a", "b", "c"], ["a", "c"])).toBeNull();
    const lean = leanNativeAgentTranscriptDelta(
      view(["a", "b", "c"]),
      delta({ liveMessageIds: ["a", "c", "b"] }),
    );
    expect(lean.liveMessageIds).toEqual(["a", "c", "b"]);
    expect(lean.liveMessageSplice).toBeUndefined();
  });

  test("a row joining a full window costs its own id, not the list", () => {
    const ids = Array.from(
      { length: 100 },
      (_, index) => `message-${String(index).padStart(4, "0")}-${"x".repeat(20)}`,
    );
    const next = [...ids.slice(1), `message-0100-${"x".repeat(20)}`];
    const full = delta({ liveMessageIds: next });
    const lean = leanNativeAgentTranscriptDelta(view(ids), full);
    const idBytes = Buffer.byteLength(
      JSON.stringify({ liveMessageSplice: lean.liveMessageSplice }),
    );
    expect(idBytes).toBeLessThan(200);
    expect(Buffer.byteLength(JSON.stringify({ liveMessageIds: next }))).toBeGreaterThan(3_000);
  });

  test("a base length mismatch is refused", () => {
    const base = view(["a", "b"]);
    const lean = { liveMessageSplice: { baseLength: 3, drop: 0, append: ["c"] } };
    expect(expandNativeAgentLeanTranscriptDelta(base, lean)).toBeNull();
    const part = expandNativeAgentLeanTranscriptPart(
      { viewVersion: 1, status: "delta", lean: 1, token: "t-2", delta: lean },
      { transcriptToken: "t-1", transcriptView: base, stateToken: "s-1", stateIdentity: identity },
    );
    // An empty base token matches no held token: the caller reads a snapshot.
    expect(part).toMatchObject({ status: "delta", baseToken: "" });
  });
});

describe("lean live updates", () => {
  const whole: NativeAgentLiveUpdate = {
    viewVersion: 1,
    transcript: { viewVersion: 1, status: "unchanged", token: "t-1", identity },
    state: { viewVersion: 1, status: "unchanged", token: "s-1", identity },
  };

  test("an all-unchanged answer is under 200 B", () => {
    const lean = leanNativeAgentLiveUpdate(
      whole,
      { transcriptToken: "t-1", stateToken: "s-1" },
      () => undefined,
    );
    const bytes = Buffer.byteLength(JSON.stringify({ result: lean }));
    expect(bytes).toBeLessThan(200);
    expect(Buffer.byteLength(JSON.stringify({ result: whole }))).toBeGreaterThan(bytes * 3);
    expect(isNativeAgentLeanLiveUpdate(wire(lean))).toBe(true);
  });

  test("an unchanged part for another token stays whole", () => {
    const lean = leanNativeAgentLiveUpdate(
      whole,
      { transcriptToken: "t-0", stateToken: "s-1" },
      () => undefined,
    );
    expect(lean.transcript).toEqual(whole.transcript);
    expect(lean.state).toMatchObject({ lean: 1 });
  });

  test("a delta whose base is unknown stays whole", () => {
    const update: NativeAgentLiveUpdate<Row> = {
      viewVersion: 1,
      transcript: {
        viewVersion: 1,
        status: "delta",
        baseToken: "t-1",
        token: "t-2",
        identity,
        delta: delta(),
      },
      state: { viewVersion: 1, status: "pending" },
    };
    const lean = leanNativeAgentLiveUpdate(update, { transcriptToken: "t-1" }, () => undefined);
    expect(lean.transcript).toBe(update.transcript);
  });

  test("lean parts expand to the whole form against what is held", () => {
    const base = {
      transcriptToken: "t-1",
      transcriptView: view(["a"]),
      stateToken: "s-1",
      stateIdentity: identity,
    };
    const lean = { viewVersion: 1, status: "unchanged", lean: 1 } as const;
    expect(expandNativeAgentLeanTranscriptPart(lean, base)).toEqual(whole.transcript as never);
    expect(expandNativeAgentLeanStatePart(lean, base)).toEqual(whole.state as never);
    // Nothing held: the part is read on its own.
    expect(expandNativeAgentLeanTranscriptPart(lean, { ...base, transcriptView: null })).toBeNull();
    expect(expandNativeAgentLeanStatePart(lean, { ...base, stateIdentity: undefined })).toBeNull();
  });

  test("the validator accepts lean parts and refuses malformed ones", () => {
    const ok = {
      viewVersion: 1,
      transcript: {
        viewVersion: 1,
        status: "delta",
        lean: 1,
        token: "t-2",
        delta: {
          historyCursor: null,
          liveMessageSplice: { baseLength: 1, drop: 0, append: ["b"] },
        },
      },
      state: { viewVersion: 1, status: "unchanged", lean: 1 },
    };
    expect(isNativeAgentLeanLiveUpdate(ok)).toBe(true);
    expect(isNativeAgentLeanLiveUpdate(whole)).toBe(true);
    const broken = (transcript: unknown) =>
      isNativeAgentLeanLiveUpdate({
        ...ok,
        transcript: { ...ok.transcript, ...(transcript as object) },
      });
    expect(broken({ token: "" })).toBe(false);
    expect(broken({ delta: { liveMessageSplice: { baseLength: 1, drop: 2, append: [] } } })).toBe(
      false,
    );
    expect(broken({ delta: { historyCursor: 7 } })).toBe(false);
    expect(broken({ delta: { messageUpserts: "x" } })).toBe(false);
    expect(
      broken({
        delta: { liveMessageIds: ["a"], liveMessageSplice: { baseLength: 0, drop: 0, append: [] } },
      }),
    ).toBe(false);
    expect(
      isNativeAgentLeanLiveUpdate({
        ...ok,
        state: { viewVersion: 1, status: "unchanged", lean: 1, token: "x" },
      }),
    ).toBe(false);
  });
});

describe("lean state deltas (2010)", () => {
  const stateView = (
    extra: Partial<NativeAgentSessionStateView> = {},
  ): NativeAgentSessionStateView => ({
    identity,
    connection: "connected",
    turn: { phase: "running" },
    interactions: [],
    composerControls: [],
    capabilities: nativeAgentCapabilities("claude"),
    notices: [],
    title: "A title",
    contextUsage: { usedTokens: 12_001 },
    ...extra,
  });
  const held = (view: NativeAgentSessionStateView) => ({
    transcriptToken: "t-1",
    transcriptView: null,
    stateToken: "s-1",
    stateIdentity: identity,
    stateView: view,
  });
  const snapshotOf = (value: NativeAgentSessionStateView, token = "s-2") =>
    ({ viewVersion: 1, status: "snapshot", token, value }) as const;

  test("a delta applied to its base equals the snapshot", () => {
    const base = stateView();
    for (const next of [
      stateView({ contextUsage: { usedTokens: 12_002 } }),
      stateView({ turn: { phase: "idle" }, title: undefined }),
      stateView({ suggestedPrompt: { id: "p", text: "Next?" } } as never),
    ]) {
      const update: NativeAgentLiveUpdate = {
        viewVersion: 1,
        transcript: { viewVersion: 1, status: "pending" },
        state: snapshotOf(next),
      };
      const lean = wire(
        leanNativeAgentLiveUpdate(
          update,
          { stateToken: "s-1" },
          () => undefined,
          () => base,
        ),
      );
      expect(lean.state).toMatchObject({ status: "delta", lean: 1, token: "s-2" });
      expect(Buffer.byteLength(JSON.stringify(lean.state))).toBeLessThan(
        Buffer.byteLength(JSON.stringify(update.state)) / 3,
      );
      const expanded = expandNativeAgentLeanStatePart(lean.state, held(base));
      expect(wire(expanded)).toEqual(wire(snapshotOf(next)));
      expect(isNativeAgentLeanLiveUpdate(lean)).toBe(true);
    }
  });

  test("a base the backend cannot name, or another identity, stays a snapshot", () => {
    const base = stateView();
    const next = stateView({ contextUsage: { usedTokens: 1 } });
    const update: NativeAgentLiveUpdate = {
      viewVersion: 1,
      transcript: { viewVersion: 1, status: "pending" },
      state: snapshotOf(next),
    };
    expect(leanNativeAgentLiveUpdate(update, { stateToken: "s-1" }, () => undefined).state).toBe(
      update.state,
    );
    expect(
      leanNativeAgentStateDelta(
        stateView({ identity: { ...identity, providerSessionId: "other" } }),
        next,
      ),
    ).toBeNull();
    expect(leanNativeAgentStateDelta(base, next)).toEqual({
      set: { contextUsage: { usedTokens: 1 } },
    });
  });

  test("a delta without a held state view is read on its own", () => {
    const part = {
      viewVersion: 1,
      status: "delta",
      lean: 1,
      token: "s-2",
      set: { turn: { phase: "idle" } },
    } as const;
    expect(
      expandNativeAgentLeanStatePart(part, { ...held(stateView()), stateView: null }),
    ).toBeNull();
    // A rebuilt view the whole form could not carry is refused too.
    expect(
      expandNativeAgentLeanStatePart({ ...part, unset: ["connection"] }, held(stateView())),
    ).toBeNull();
  });

  test("the validator refuses a delta that names the identity", () => {
    const live = (state: unknown) =>
      isNativeAgentLeanLiveUpdate({
        viewVersion: 1,
        transcript: { viewVersion: 1, status: "pending" },
        state,
      });
    const delta = { viewVersion: 1, status: "delta", lean: 1, token: "s-2", set: {} };
    expect(live(delta)).toBe(true);
    expect(live({ ...delta, set: { identity } })).toBe(false);
    expect(live({ ...delta, unset: ["identity"] })).toBe(false);
    expect(live({ ...delta, set: [] })).toBe(false);
  });

  test("a state delta from a push frame rebuilds the view, or is refused", () => {
    const base = stateView();
    const next = stateView({ contextUsage: { usedTokens: 1 }, title: undefined });
    const delta = leanNativeAgentStateDelta(base, next)!;
    expect(expandPushedStateDelta(base, "s1", { token: "s2", delta })).toEqual(
      JSON.parse(JSON.stringify(next)),
    );
    for (const bad of [
      null,
      {},
      { set: [] },
      { set: { identity: next.identity } },
      { set: { turn: "running" } },
      { set: {}, unset: ["identity"] },
    ])
      expect(expandPushedStateDelta(base, "s1", { token: "s2", delta: bad })).toBeNull();
  });
});

describe("content derived from text parts (2008)", () => {
  interface Prose {
    id: string;
    role: string;
    content: string;
    parts: Array<Record<string, unknown>>;
    createdAt: string;
  }
  const prose = (id: string, texts: string[], content = texts.join("")): Prose => ({
    id,
    role: "assistant",
    content,
    parts: texts.map((text, index) => ({
      type: "text",
      content: text,
      sourcePartId: `${id}:${index}`,
    })),
    createdAt: "2026-12-12T00:00:00.000Z",
  });
  const proseDelta = (extra: Record<string, unknown>) =>
    delta(extra as never) as unknown as NativeAgentTranscriptDelta<Prose>;
  const proseView = (messages: Prose[]) =>
    ({ ...view([]), messages }) as unknown as NativeAgentTranscriptView<Prose>;
  const roundTrip = (
    base: NativeAgentTranscriptView<Prose>,
    full: NativeAgentTranscriptDelta<Prose>,
  ) => {
    const lean = wire(leanNativeAgentTranscriptDelta(base, full));
    const expanded = expandNativeAgentLeanTranscriptDelta(base, lean);
    expect(expanded).not.toBeNull();
    expect(wire(applyNativeAgentTranscriptDelta(base, expanded!))).toEqual(
      wire(applyNativeAgentTranscriptDelta(base, wire(full))),
    );
    return lean;
  };

  test("an upsert whose content is its joined text parts sends the text once", () => {
    const base = proseView([prose("a", ["first"])]);
    const next = prose("b", ["Hello, ", "world."]);
    const lean = roundTrip(
      base,
      proseDelta({
        messageUpserts: [next],
        liveMessageIds: ["a", "b"],
        providerRevision: undefined,
      }),
    );
    expect(lean.messageUpserts?.[0]).toMatchObject({ contentFromParts: 1 });
    expect("content" in (lean.messageUpserts![0] as object)).toBe(false);
  });

  test("a growing text patch sends its append once and halves the patch", () => {
    const before = prose("a", ["x".repeat(500)]);
    const after = prose("a", ["x".repeat(500) + "y".repeat(256)]);
    const patch = buildNativeAgentMessagePatch(before, after)!;
    const base = proseView([before]);
    const lean = roundTrip(base, proseDelta({ messagePatches: [patch] }));
    const leanPatch = lean.messagePatches![0]!;
    expect(leanPatch).toMatchObject({ contentFromParts: 1 });
    expect(leanPatch.content).toBeUndefined();
    // Fields equal to the held message's are left out as well.
    expect(leanPatch.fields).toBeUndefined();
    expect(Buffer.byteLength(JSON.stringify(leanPatch))).toBeLessThan(
      Buffer.byteLength(JSON.stringify(patch)) * 0.6,
    );
  });

  test("a message whose content differs from its parts is sent in full", () => {
    const base = proseView([prose("a", ["one"])]);
    // ACP joins every part with a newline: two parts make a different content.
    const joinedByNewline = prose("b", ["one", "two"], "one\ntwo");
    const noTextParts = { ...prose("c", []), content: "only content" };
    const lean = roundTrip(
      base,
      proseDelta({
        messageUpserts: [joinedByNewline, noTextParts],
        liveMessageIds: ["a", "b", "c"],
      }),
    );
    for (const message of lean.messageUpserts as Prose[]) {
      expect(message).not.toHaveProperty("contentFromParts");
      expect(typeof message.content).toBe("string");
    }
    const before = prose("a", ["one"]);
    const after = prose("a", ["one", "two"], "one\ntwo");
    const patch = buildNativeAgentMessagePatch(before, after)!;
    const patched = roundTrip(proseView([before]), proseDelta({ messagePatches: [patch] }));
    expect(patched.messagePatches![0]!.content).toEqual(patch.content);
  });

  test("a marker the client cannot rebuild is refused", () => {
    const base = proseView([prose("a", ["one"])]);
    expect(
      expandNativeAgentLeanTranscriptDelta(base, {
        messageUpserts: [{ id: "b", contentFromParts: 1 } as unknown as Prose],
      }),
    ).toBeNull();
    expect(
      expandNativeAgentLeanTranscriptDelta(base, {
        messagePatches: [
          {
            id: "missing",
            basePartsCount: 0,
            basePartsDigest: "x",
            parts: [],
            contentFromParts: 1,
          },
        ],
      }),
    ).toBeNull();
    const live = (patch: unknown) =>
      isNativeAgentLeanLiveUpdate({
        viewVersion: 1,
        transcript: {
          viewVersion: 1,
          status: "delta",
          lean: 1,
          token: "t-2",
          delta: { messagePatches: [patch] },
        },
        state: { viewVersion: 1, status: "pending" },
      });
    const patch = { id: "a", basePartsCount: 1, basePartsDigest: "d1:d2", parts: [{ keep: 0 }] };
    expect(live({ ...patch, contentFromParts: 1 })).toBe(true);
    expect(live({ ...patch, contentFromParts: 2 })).toBe(false);
    expect(live({ ...patch, contentFromParts: 1, content: { value: "x" } })).toBe(false);
  });
});

describe("a delta from a push frame", () => {
  test("applies to the held view as the read's delta would", () => {
    const base = view(["a", "b"]);
    const full = delta({ messageUpserts: rows(["c"]), liveMessageIds: ["a", "b", "c"] });
    const lean = JSON.parse(JSON.stringify(leanNativeAgentTranscriptDelta(base, full)));
    const update = expandPushedTranscriptDelta(base, "t1", { token: "t2", delta: lean })!;
    expect(update).toMatchObject({ status: "delta", baseToken: "t1", token: "t2", identity });
    expect(applyNativeAgentTranscriptDelta(base, update.delta)).toEqual(
      applyNativeAgentTranscriptDelta(base, full),
    );
  });

  test("says its freshness, so a cached copy of the base becomes current", () => {
    const base = view(["a"], { freshness: "cached" });
    const update = expandPushedTranscriptDelta(base, "t1", {
      token: "t2",
      delta: { freshness: "current" },
    })!;
    expect(applyNativeAgentTranscriptDelta(base, update.delta)?.freshness).toBe("current");
  });

  test("one that is malformed or does not line up is refused", () => {
    const base = view(["a"]);
    for (const bad of [
      { messageUpserts: "text" },
      { liveMessageSplice: { drop: 5, append: [], baseLength: 9 } },
      { messageUpserts: [{ id: "b", contentFromParts: 1 }] },
    ]) {
      expect(expandPushedTranscriptDelta(base, "t1", { token: "t2", delta: bad })).toBeNull();
    }
  });
});
