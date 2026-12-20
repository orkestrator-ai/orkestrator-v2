import { describe, expect, test } from "bun:test";
import { harness } from "./app-server-engine-test-harness.js";
import { historyScanClock } from "./history-reconciliation.js";

const user = { type: "userMessage", id: "message", clientId: "target" };
const turn = {
  id: "turn",
  status: "inProgress",
  itemsView: "full",
  items: [
    { type: "agentMessage", id: "before", text: "earlier" },
    user,
    { type: "agentMessage", id: "after", text: "later" },
  ],
};

test("cold receipt lookup pages newest first, including within a single long turn", async () => {
  const h = harness({
    "thread/items/list": ({ cursor }) =>
      cursor
        ? { data: [{ turnId: "turn", item: user }], nextCursor: "more" }
        : {
            data: [{ turnId: "turn", item: { type: "agentMessage", clientId: "target" } }],
            nextCursor: "older",
          },
  });
  try {
    await h.engine.start();
    expect(await h.engine.hasSteerReceipt("t", "target")).toBe(true);
    expect(h.child().requests.filter((r) => r.method.startsWith("thread/"))).toEqual([
      { method: "thread/items/list", params: { threadId: "t", limit: 64, sortDirection: "desc" } },
      {
        method: "thread/items/list",
        params: { threadId: "t", limit: 64, sortDirection: "desc", cursor: "older" },
      },
    ]);
  } finally {
    await h.engine.stop();
  }
});

test("fork and revert use chronological ids while terminal checks stop at the target", async () => {
  const h = harness({
    "thread/turns/list": ({ cursor }) =>
      cursor
        ? { data: [{ id: "old", status: "completed" }], nextCursor: null }
        : { data: [{ id: "latest", status: "inProgress" }], nextCursor: "older" },
  });
  try {
    await h.engine.start();
    expect(await h.engine.readTurnIndex("t")).toEqual([
      { id: "old", status: "completed" },
      { id: "latest", status: "inProgress" },
    ]);
    expect(await h.engine.reconcileTurnById("t", "latest")).toEqual({ result: "running" });
    const requests = h.child().requests.filter((r) => r.method.startsWith("thread/"));
    expect(requests).toHaveLength(3);
    for (const request of requests) {
      expect(request).toMatchObject({
        method: "thread/turns/list",
        params: { itemsView: "notLoaded" },
      });
    }
  } finally {
    await h.engine.stop();
  }
});

test("a turn on a later page retains the order around the steer", async () => {
  const h = harness({
    "thread/turns/list": ({ cursor }) =>
      cursor
        ? { data: [turn], nextCursor: null }
        : { data: [{ ...turn, id: "other", items: [] }], nextCursor: "older" },
  });
  try {
    await h.engine.start();
    expect(await h.engine.reconcileRequest("t", "target")).toMatchObject({
      result: "attach",
      turnId: "turn",
      precedingItemIds: ["before"],
      followingItemIds: ["after"],
    });
    expect(await h.engine.reconcileRequest("t", "different")).toEqual({ result: "absent" });
    expect(h.child().requests.some((r) => r.method === "thread/read")).toBe(false);
  } finally {
    await h.engine.stop();
  }
});

test.each([
  { data: [{ ...turn, itemsView: "summary" }], nextCursor: null },
  { data: [{ ...turn, items: [{ type: "userMessage" }] }], nextCursor: null },
  { data: [] },
  { data: [], nextCursor: "loop" },
  { data: null, nextCursor: null },
])("a partial or malformed scan never proves absence (%#)", async (page) => {
  const h = harness({ "thread/turns/list": () => page });
  try {
    await h.engine.start();
    await expect(h.engine.reconcileRequest("t", "missing")).rejects.toThrow();
    expect(h.child().requests.some((r) => r.method === "thread/read")).toBe(false);
  } finally {
    await h.engine.stop();
  }
});

test("a legacy read without turns cannot prove an empty history", async () => {
  const h = harness({ "thread/read": () => ({ thread: { id: "t" } }) });
  try {
    await h.engine.start();
    await expect(h.engine.reconcileRequest("t", "missing")).rejects.toThrow(
      "Incomplete Codex history",
    );
  } finally {
    await h.engine.stop();
  }
});

test("a legacy partial read can confirm delivery but cannot authorize a replay", async () => {
  const h = harness({
    "thread/read": () => ({ thread: { id: "t", turns: [{ ...turn, itemsView: "summary" }] } }),
  });
  try {
    await h.engine.start();
    await expect(h.engine.reconcileRequest("t", "missing")).rejects.toThrow(
      "Incomplete Codex history",
    );
    expect(await h.engine.reconcileRequest("t", "target")).toMatchObject({
      result: "attach",
      followingItemIds: ["after"],
    });
  } finally {
    await h.engine.stop();
  }
});

test("an oversized page retries at the same cursor with one entry", async () => {
  const h = harness(
    {
      "thread/turns/list": ({ cursor, limit }) => {
        if (!cursor) return { data: [], nextCursor: "older" };
        return {
          data:
            limit === 1
              ? [turn]
              : [
                  turn,
                  {
                    ...turn,
                    id: "large",
                    items: [{ type: "agentMessage", text: "x".repeat(2048) }],
                  },
                ],
          nextCursor: null,
        };
      },
    },
    { supervisorOverrides: { maxInboundLineBytes: 1024 } },
  );
  try {
    await h.engine.start();
    expect(await h.engine.reconcileRequest("t", "target")).toMatchObject({ result: "attach" });
    expect(h.child().requests.at(-1)?.params).toMatchObject({ cursor: "older", limit: 1 });
  } finally {
    await h.engine.stop();
  }
});

const methodMissing = () => {
  throw Object.assign(new Error("unknown method"), { rpcCode: -32601 });
};
const turnsListed = (h: ReturnType<typeof harness>) =>
  h.children.flatMap((child) => child.requests).filter((r) => r.method.startsWith("thread/"));

test.each([
  ["within one page", () => ({ data: [turn, turn], nextCursor: null })],
  [
    "across fresh cursors",
    ({ cursor }: Record<string, unknown>) =>
      cursor
        ? { data: [{ ...turn, items: [] }], nextCursor: null }
        : { data: [{ ...turn, items: [] }], nextCursor: "older" },
  ],
])("a turn repeated %s never proves absence", async (_label, page) => {
  const h = harness({ "thread/turns/list": page });
  try {
    await h.engine.start();
    await expect(h.engine.reconcileRequest("t", "missing")).rejects.toThrow("Duplicate");
    expect(turnsListed(h).some((r) => r.method === "thread/read")).toBe(false);
  } finally {
    await h.engine.stop();
  }
});

test("a final page processed after the scan deadline cannot prove absence", async () => {
  const realNow = historyScanClock.now;
  let now = 0;
  historyScanClock.now = () => now;
  const h = harness({
    "thread/turns/list": () => {
      // Parsing and matching run past the deadline after the RPC settled.
      now = 20_001;
      return { data: [{ ...turn, items: [] }], nextCursor: null };
    },
  });
  try {
    await h.engine.start();
    await expect(h.engine.reconcileRequest("t", "missing")).rejects.toThrow("budget");
    expect(turnsListed(h).some((r) => r.method === "thread/read")).toBe(false);
  } finally {
    historyScanClock.now = realNow;
    await h.engine.stop();
  }
});

test("an exhausted scan budget stops before the next page", async () => {
  const realNow = historyScanClock.now;
  let now = 0;
  historyScanClock.now = () => now;
  const h = harness({
    "thread/turns/list": () => {
      now = 20_000;
      return { data: [], nextCursor: "older" };
    },
  });
  try {
    await h.engine.start();
    await expect(h.engine.reconcileRequest("t", "missing")).rejects.toThrow("budget");
    expect(turnsListed(h)).toHaveLength(1);
  } finally {
    historyScanClock.now = realNow;
    await h.engine.stop();
  }
});

test("a scan stops after 512 page requests", async () => {
  let pages = 0;
  const h = harness({
    "thread/turns/list": () => ({ data: [], nextCursor: `page-${++pages}` }),
  });
  try {
    await h.engine.start();
    await expect(h.engine.reconcileRequest("t", "missing")).rejects.toThrow("budget");
    expect(pages).toBe(512);
    expect(turnsListed(h).some((r) => r.method === "thread/read")).toBe(false);
  } finally {
    await h.engine.stop();
  }
});

test("a second oversized response at one entry leaves delivery unresolved", async () => {
  const large = { ...turn, items: [{ type: "agentMessage", text: "x".repeat(2048) }] };
  const h = harness(
    { "thread/turns/list": () => ({ data: [large], nextCursor: null }) },
    { supervisorOverrides: { maxInboundLineBytes: 1024 } },
  );
  try {
    await h.engine.start();
    await expect(h.engine.reconcileRequest("t", "missing")).rejects.toThrow();
    const pages = turnsListed(h).filter((r) => r.method === "thread/turns/list");
    expect(pages.map((r) => r.params.limit)).toEqual([8, 1]);
    expect(turnsListed(h).some((r) => r.method === "thread/read")).toBe(false);
  } finally {
    await h.engine.stop();
  }
});

test("a generation replaced mid-scan leaves delivery unresolved", async () => {
  let exitFirst: (() => void) | undefined;
  const h = harness({
    "thread/turns/list": ({ cursor }) => {
      if (!cursor) return { data: [{ ...turn, id: "newer", items: [] }], nextCursor: "older" };
      // The child that served the first page dies before answering the second.
      exitFirst?.();
      return new Promise(() => undefined);
    },
  });
  try {
    await h.engine.start();
    const first = h.child();
    exitFirst = () => first.exit(1);
    await expect(h.engine.reconcileRequest("t", "missing")).rejects.toThrow();
    for (const child of h.children.slice(1)) {
      expect(child.requests.some((r) => r.method.startsWith("thread/"))).toBe(false);
    }
  } finally {
    await h.engine.stop();
  }
});

describe("missing pagination methods", () => {
  test("turns/list missing on the first page uses the legacy read", async () => {
    const h = harness({
      "thread/turns/list": methodMissing,
      "thread/read": () => ({ thread: { id: "t", turns: [{ ...turn, status: "completed" }] } }),
    });
    try {
      await h.engine.start();
      expect(await h.engine.reconcileRequest("t", "target")).toMatchObject({
        result: "terminal",
        turnId: "turn",
      });
    } finally {
      await h.engine.stop();
    }
  });

  test("turns/list missing on a later page never falls back", async () => {
    const h = harness({
      "thread/turns/list": ({ cursor }) =>
        cursor ? methodMissing() : { data: [{ ...turn, items: [] }], nextCursor: "older" },
      "thread/read": () => ({ thread: { id: "t", turns: [] } }),
    });
    try {
      await h.engine.start();
      await expect(h.engine.reconcileRequest("t", "missing")).rejects.toThrow("unavailable");
      await expect(h.engine.readTurnIndex("t")).rejects.toThrow("unavailable");
      expect(turnsListed(h).some((r) => r.method === "thread/read")).toBe(false);
    } finally {
      await h.engine.stop();
    }
  });

  test("items/list missing on the first page confirms an exact receipt from the legacy read", async () => {
    const h = harness({
      "thread/items/list": methodMissing,
      "thread/turns/list": methodMissing,
      "thread/read": () => ({ thread: { id: "t", turns: [{ ...turn, status: "completed" }] } }),
    });
    try {
      await h.engine.start();
      expect(await h.engine.hasSteerReceipt("t", "target")).toBe(true);
      expect(await h.engine.hasSteerReceipt("t", "unseen")).toBe(false);
    } finally {
      await h.engine.stop();
    }
  });

  test("items/list missing on a later page never falls back", async () => {
    const h = harness({
      "thread/items/list": ({ cursor }) =>
        cursor
          ? methodMissing()
          : { data: [{ turnId: "turn", item: { type: "agentMessage" } }], nextCursor: "older" },
      "thread/read": () => ({ thread: { id: "t", turns: [{ ...turn, status: "completed" }] } }),
    });
    try {
      await h.engine.start();
      await expect(h.engine.hasSteerReceipt("t", "target")).rejects.toThrow("unavailable");
      expect(
        turnsListed(h).some((r) => r.method === "thread/read" || r.method === "thread/turns/list"),
      ).toBe(false);
    } finally {
      await h.engine.stop();
    }
  });
});

describe("a thread whose first user message has not materialized", () => {
  const notMaterialized = () => {
    throw Object.assign(new Error("thread t is not materialized yet"), { rpcCode: -32600 });
  };

  test("a first-page refusal lets thread/read decide", async () => {
    const h = harness({
      "thread/items/list": methodMissing,
      "thread/turns/list": notMaterialized,
      "thread/read": () => ({ thread: { id: "t", turns: [] } }),
    });
    try {
      await h.engine.start();
      expect(await h.engine.reconcileRequest("t", "missing")).toEqual({ result: "absent" });
      expect(await h.engine.readTurnIndex("t")).toEqual([]);
      expect(await h.engine.hasSteerReceipt("t", "missing")).toBe(false);
    } finally {
      await h.engine.stop();
    }
  });

  test("the same refusal on a later page never falls back", async () => {
    const h = harness({
      "thread/turns/list": ({ cursor }) =>
        cursor ? notMaterialized() : { data: [{ ...turn, items: [] }], nextCursor: "older" },
      "thread/read": () => ({ thread: { id: "t", turns: [] } }),
    });
    try {
      await h.engine.start();
      await expect(h.engine.reconcileRequest("t", "missing")).rejects.toThrow("unavailable");
      expect(turnsListed(h).some((r) => r.method === "thread/read")).toBe(false);
    } finally {
      await h.engine.stop();
    }
  });
});

describe("legacy thread/read is judged before display defaults", () => {
  const legacy = (turns: unknown[]) =>
    harness({ "thread/read": () => ({ thread: { id: "t", turns } }) });

  test.each([
    ["a turn with no items array", [{ id: "turn", status: "completed" }]],
    [
      "a user message with an invalid client id",
      [{ id: "turn", status: "completed", items: [{ type: "userMessage", clientId: 5 }] }],
    ],
    [
      "an unrecognized items view",
      [{ id: "turn", status: "completed", itemsView: "other", items: [] }],
    ],
    ["an untyped item", [{ id: "turn", status: "completed", items: [{ id: "x" }] }]],
  ])("%s cannot prove absence", async (_label, turns) => {
    const h = legacy(turns);
    try {
      await h.engine.start();
      await expect(h.engine.reconcileRequest("t", "missing")).rejects.toThrow(
        "Incomplete Codex history",
      );
    } finally {
      await h.engine.stop();
    }
  });

  test("a valid legacy payload without itemsView still settles both ways", async () => {
    const { itemsView: _omitted, ...withoutView } = turn;
    const h = legacy([{ ...withoutView, status: "completed" }]);
    try {
      await h.engine.start();
      expect(await h.engine.reconcileRequest("t", "missing")).toEqual({ result: "absent" });
      expect(await h.engine.reconcileRequest("t", "target")).toMatchObject({
        result: "terminal",
        status: "completed",
      });
    } finally {
      await h.engine.stop();
    }
  });

  test.each([
    ["a missing status", [{ id: "turn", items: [user] }]],
    ["an unknown status", [{ id: "turn", status: "paused", items: [user] }]],
    ["a missing id", [{ status: "completed", items: [user] }]],
    [
      "a repeated id",
      [
        { id: "turn", status: "completed", items: [] },
        { id: "turn", status: "inProgress", items: [user] },
      ],
    ],
  ])("%s answers terminal checks and receipts as unknown", async (_label, turns) => {
    const h = legacy(turns);
    try {
      await h.engine.start();
      expect(await h.engine.reconcileTurnById("t", "turn")).toEqual({ result: "unknown" });
      await expect(h.engine.readTurnIndex("t")).rejects.toThrow("Invalid Codex turn metadata");
      await expect(h.engine.reconcileRequest("t", "target")).rejects.toThrow(
        "Invalid Codex turn metadata",
      );
      await expect(h.engine.reconcileRequest("t", "missing")).rejects.toThrow();
    } finally {
      await h.engine.stop();
    }
  });

  test("an unmaterialized thread is an empty, complete history", async () => {
    const h = legacy([]);
    try {
      await h.engine.start();
      expect(await h.engine.reconcileRequest("t", "missing")).toEqual({ result: "absent" });
      expect(await h.engine.readTurnIndex("t")).toEqual([]);
    } finally {
      await h.engine.stop();
    }
  });
});
