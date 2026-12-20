import { expect, test } from "bun:test";
import { harness } from "./app-server-engine-test-harness.js";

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
