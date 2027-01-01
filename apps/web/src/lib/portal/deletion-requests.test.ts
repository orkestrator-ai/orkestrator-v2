import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { invoke } from "@/lib/native/backend";
import { listen } from "@/lib/native/events";
import { NODE_ACTION_REQUESTS_CHANGED_EVENT } from "./action-request-key";
import {
  approveDeletions,
  rejectDeletions,
  reviewDeletions,
  type DeletionNames,
  type DeletionOutcome,
} from "./deletion-requests";
import type { NodeActionRequestView } from "./portal-store";

const invokeMock = invoke as unknown as ReturnType<typeof mock>;
const listenMock = listen as unknown as ReturnType<typeof mock>;
/** The owner tells its clients that a request changed. */
let announce: () => void;
let listeners: Set<(event: { payload: unknown }) => void>;
const names: DeletionNames = { machine: () => undefined, project: () => undefined };
const clean = { running: false, openPr: false, uncommitted: false };

type Target = NodeActionRequestView["targets"][number];
const target = (environmentId: string, extra: Partial<Target> = {}): Target => ({
  nodeId: "desk",
  nodeName: "Desk",
  environmentId,
  environmentName: environmentId,
  projectName: "Site",
  deletion: clean,
  ...extra,
});
const request = (
  requestId: string,
  targets: Target[],
  extra: Partial<NodeActionRequestView> = {},
): NodeActionRequestView => ({
  requestId,
  kind: targets.length > 1 ? "delete-environments" : "delete-environment",
  state: "pending",
  targets,
  ...extra,
});

/** What the owner says of a request that is read again; pending unless the test says otherwise. */
let records: Map<string, unknown>;
/** Requests to an owner that are open now, and the most there were at once. */
let connections: { open: number; most: number };
/** Every sent decision, answered by the test. */
let sent: Array<{ id: string; reply: ReturnType<typeof Promise.withResolvers<unknown>> }>;
const ids = () => sent.map((entry) => entry.id);
const reply = (id: string, value: unknown = { state: "executed" }) =>
  sent.find((entry) => entry.id === id)!.reply.resolve(value);
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const finished: string[] = [];
const dismiss = (entry: NodeActionRequestView) => ({
  finish: () => void finished.push(entry.requestId),
});
const statuses = (outcomes: DeletionOutcome[]) =>
  Object.fromEntries(outcomes.map(({ row, status }) => [row.name, status]));

beforeEach(() => {
  sent = [];
  connections = { open: 0, most: 0 };
  records = new Map();
  listeners = new Set();
  announce = () => {
    for (const listener of listeners) listener({ payload: undefined });
  };
  listenMock.mockImplementation(
    async (event: string, handler: (event: { payload: unknown }) => void) => {
      if (event === NODE_ACTION_REQUESTS_CHANGED_EVENT) listeners.add(handler);
      return () => void listeners.delete(handler);
    },
  );
  finished.length = 0;
  const answer = async (name: string, args: { requestId: string }) => {
    if (name === "list_node_action_requests") {
      const record = records.get(args.requestId) ?? { state: "pending" };
      if (record instanceof Error) throw record;
      return record === "gone" ? [] : [{ requestId: args.requestId, ...record }];
    }
    const entry = { id: args.requestId, reply: Promise.withResolvers<unknown>() };
    sent.push(entry);
    return entry.reply.promise;
  };
  invokeMock.mockImplementation(async (name: string, args: { requestId: string }) => {
    connections.open += 1;
    connections.most = Math.max(connections.most, connections.open);
    try {
      return await answer(name, args);
    } finally {
      connections.open -= 1;
    }
  });
});
afterEach(() => {
  invokeMock.mockReset().mockResolvedValue(undefined);
  listenMock.mockReset().mockImplementation(async () => () => {});
});

test("one environment in two requests is one row with every warning either request saw", () => {
  const review = reviewDeletions(
    [
      request("a", [target("shared"), target("own")], { reason: "Merged" }),
      request("b", [target("shared", { deletion: { ...clean, running: true, openPr: true } })], {
        reason: "Not needed",
      }),
    ],
    names,
  );
  expect(review.count).toBe(2);
  expect(review.rows).toMatchObject([
    { name: "shared", warnings: ["Running", "Open PR"], reasons: ["Merged", "Not needed"] },
    { name: "own", warnings: [], reasons: ["Merged"] },
  ]);
});

test("a missing status is unknown, and missing names come from what the window knows", () => {
  const old: Target = { nodeId: "desk", nodeName: "this node", environmentId: "e" };
  const review = reviewDeletions([request("a", [old])], {
    machine: () => "Desk",
    project: () => "Site",
  });
  expect(review.rows).toMatchObject([
    { name: "e", projectName: "Site", nodeName: "Desk", warnings: ["Status unknown"] },
  ]);
  const noGit = target("g", { deletion: { ...clean, uncommitted: null } });
  expect(reviewDeletions([request("a", [noGit])], names).rows[0]?.warnings).toEqual([
    "Git status unknown",
  ]);
});

test("a duplicate nothing was read for stays marked unknown beside a clean one", () => {
  const unread = target("shared", { deletion: undefined });
  const dirty = target("shared", { deletion: { ...clean, uncommitted: true } });
  const labels = (...targets: Target[]) =>
    reviewDeletions(
      targets.map((entry, index) => request(String(index), [entry])),
      names,
    ).rows.map((row) => row.warnings);
  expect(labels(target("shared"), unread)).toEqual([["Status unknown"]]);
  expect(labels(unread, dirty)).toEqual([["Uncommitted changes", "Status unknown"]]);
});

test("an environment has one row, although blocked requests name it too", () => {
  const blocked = { approvalUnavailable: "Not controlled here." };
  const review = reviewDeletions(
    [
      request("free", [target("a")]),
      request("one", [target("a", { deletion: { ...clean, openPr: true } }), target("b")], blocked),
      request("two", [target("b")], blocked),
    ],
    names,
  );
  // What the blocked request read of it is shown on its one row.
  expect(review.rows).toMatchObject([{ name: "a", warnings: ["Open PR"] }]);
  expect(review.count).toBe(1);
  expect(
    review.blocked.map(({ request: { requestId }, rows, listed }) => [
      requestId,
      rows.map((row) => row.name),
      listed.map((row) => row.name),
    ]),
  ).toEqual([
    ["one", ["b"], ["a"]],
    ["two", [], ["b"]],
  ]);
});

test("requests that cannot be approved are apart; a skipped environment is not counted", () => {
  const unavailable = { ...clean, uncommitted: null, unavailable: "Machine unavailable." };
  const review = reviewDeletions(
    [
      request("route", [target("a")], { approvalUnavailable: "Not controlled here." }),
      request("unread", [target("b", { deletion: unavailable })]),
      request("mixed", [target("c"), target("d", { deletion: unavailable })]),
    ],
    names,
  );
  expect(review.approvable.map((entry) => entry.requestId)).toEqual(["mixed"]);
  expect(review.count).toBe(1);
  expect(review.rows[1]).toMatchObject({ name: "d", skipped: "Machine unavailable." });
  expect(review.blocked.map((entry) => entry.reason)).toEqual([
    "Not controlled here.",
    "Machine unavailable. Reject it, then ask the Coordinator again.",
  ]);
});

test("a slow machine holds up no other, and progress names what is still running", async () => {
  const slow = Array.from({ length: 6 }, (_, i) =>
    request(`slow-${i}`, [target(`s${i}`, { nodeId: "build", nodeName: "Build" })]),
  );
  const review = reviewDeletions([...slow, request("fast", [target("f")])], names);
  const progress: DeletionOutcome[][] = [];
  const done = approveDeletions(review, dismiss, (outcomes) => progress.push(outcomes));
  await flush();
  // One at a time on one machine; the other machine does not wait.
  expect(ids()).toEqual(["slow-0", "fast"]);
  reply("fast");
  await flush();
  expect(finished).toEqual(["fast"]);
  expect(statuses(progress[0]!)).toMatchObject({ f: "deleted", s0: "pending", s5: "pending" });
  for (let i = 0; i < 6; i++) {
    reply(`slow-${i}`);
    await flush();
  }
  expect(ids()).toHaveLength(7);
  expect((await done).every((outcome) => outcome.status === "deleted")).toBe(true);
});

test("two approvals are open at once, and the machines take turns", async () => {
  const on = (id: string, ...machines: string[]) =>
    request(
      id,
      machines.map((nodeId) => target(id, { nodeId, nodeName: nodeId })),
    );
  const review = reviewDeletions(
    [on("a1", "A"), on("a2", "A"), on("ab", "A", "B"), on("b1", "B"), on("c1", "C"), on("d1", "D")],
    names,
  );
  const done = approveDeletions(review, dismiss, () => {});
  await flush();
  // The mixed request needs A, which is busy, and leaves B to the next one.
  expect(ids()).toEqual(["a1", "b1"]);
  // A second press shares the two places.
  const later = approveDeletions(reviewDeletions([on("e1", "E")], names), dismiss, () => {});
  await flush();
  expect(ids()).toHaveLength(2);
  const order = ["a1", "b1"];
  for (const next of ["c1", "d1", "e1", "a2", "ab"]) {
    reply(ids().at(-2)!);
    await flush();
    order.push(next);
    // "ab" waits until both of its machines are free.
    if (next !== "ab") expect(ids()).toEqual(order);
  }
  for (const id of ids()) reply(id);
  await flush();
  expect(ids()).toEqual(order);
  reply("ab");
  expect((await done).every((outcome) => outcome.status === "deleted")).toBe(true);
  expect(await later).toHaveLength(1);
});

test("a request that skips an environment does not wait for the one deleting it", async () => {
  const unavailable = { ...clean, uncommitted: null, unavailable: "Machine unavailable." };
  const review = reviewDeletions(
    [
      request("first", [target("a")]),
      request("batch", [
        target("a", { deletion: unavailable }),
        target("b", { nodeId: "build", nodeName: "Build" }),
      ]),
    ],
    names,
  );
  const done = approveDeletions(review, dismiss, () => {});
  await flush();
  expect(ids()).toEqual(["first", "batch"]);
  reply("batch", {
    state: "failed",
    result: {
      deletions: [
        { nodeId: "desk", environmentId: "a", status: "failed", reason: "Machine unavailable." },
        { nodeId: "build", environmentId: "b", status: "deleted" },
      ],
    },
  });
  await flush();
  reply("first", { state: "failed", result: { message: "Merge in progress" } });
  // The request that tried says why, not the one that skipped it.
  expect((await done).map(({ status, reason }) => [status, reason])).toEqual([
    ["failed", "Merge in progress"],
    ["deleted", undefined],
  ]);
});

test.each([
  ["refused", { state: "failed", result: { message: "It has uncommitted changes." } }, "failed"],
  ["done", { state: "executed" }, "deleted"],
] as const)(
  "an unchecked request waits for the checked one, and is sent only when that is %s",
  async (_name, answer, status) => {
    const review = reviewDeletions(
      [
        request("unchecked", [target("shared", { deletion: undefined })]),
        request("checked", [target("shared")]),
      ],
      names,
    );
    const done = approveDeletions(review, dismiss, () => {});
    await flush();
    expect(ids()).toEqual(["checked"]);
    reply("checked", answer);
    await flush();
    expect(ids()).toEqual(status === "deleted" ? ["checked", "unchecked"] : ["checked"]);
    if (status === "deleted") reply("unchecked");
    expect(await done).toMatchObject([
      status === "deleted" ? { status } : { status, reason: "It has uncommitted changes." },
    ]);
    // Read again from its owner, so one that was not sent is offered again.
    expect(finished).toEqual(["checked", "unchecked"]);
  },
);

test("requests naming one environment follow each other and report it once", async () => {
  const review = reviewDeletions(
    [
      request("first", [target("shared")]),
      request("second", [target("shared"), target("own")]),
      request("third", [target("else", { nodeId: "build", nodeName: "Build" })]),
    ],
    names,
  );
  const done = approveDeletions(review, dismiss, () => {});
  await flush();
  expect(ids()).toEqual(["first", "third"]);
  reply("first");
  reply("third");
  await flush();
  expect(ids()).toEqual(["first", "third", "second"]);
  reply("second", {
    state: "failed",
    result: {
      message: "Deleted 1 of 2 environments.",
      deletions: [
        { nodeId: "desk", environmentId: "shared", status: "failed", reason: "Gone." },
        { nodeId: "desk", environmentId: "own", status: "deleted" },
      ],
    },
  });
  expect(statuses(await done)).toEqual({ shared: "deleted", own: "deleted", else: "deleted" });
  expect(finished.sort()).toEqual(["first", "second", "third"]);
});

test("each outcome keeps its own reason, and a lost reply is never called deleted or failed", async () => {
  const review = reviewDeletions(
    ["ok", "busy", "gone", "lost"].map((id) => request(id, [target(id, { nodeId: id })])),
    names,
  );
  const done = approveDeletions(review, dismiss, () => {});
  await flush();
  reply("ok");
  reply("busy", { state: "failed", result: { message: "Merge in progress" } });
  await flush();
  reply("gone", { state: "stale", result: { message: "x" } });
  sent.find((entry) => entry.id === "lost")!.reply.reject(new Error("connection dropped"));
  expect((await done).map(({ status, reason }) => [status, reason])).toEqual([
    ["deleted", undefined],
    ["failed", "Merge in progress"],
    ["failed", "It had already been deleted."],
    ["unknown", "connection dropped"],
  ]);
  expect(finished).toHaveLength(4);
});

const running = (...deletions: object[]) => ({
  state: "approved",
  result: { code: "in-progress", message: "Deleting environments.", deletions },
});
const row = (nodeId: string, environmentId: string, extra: object) => ({
  nodeId,
  environmentId,
  ...extra,
});
const awaited = (waiting: object) => ({ status: "outcome-unknown", waiting });
/** The owner saved a new state of the request and announced it. */
const change = async (id: string, record: unknown) => {
  records.set(id, record);
  announce();
  await flush();
  await flush();
};

test("a slow deletion is followed to its end, and keeps no connection and no other machine waiting", async () => {
  const on = (nodeId: string, id: string) => target(id, { nodeId, nodeName: nodeId });
  const review = reviewDeletions(
    [
      request("mixed", [on("A", "slow"), on("B", "quick"), on("B", "bad")]),
      request("same", [on("A", "next")]),
      request("b", [on("B", "b")]),
      request("c", [on("C", "c")]),
      request("d", [on("D", "d")]),
    ],
    names,
  );
  let last: DeletionOutcome[] = [];
  const done = approveDeletions(review, dismiss, (outcomes) => (last = outcomes));
  await flush();
  expect(ids()).toEqual(["mixed", "c"]);
  expect(invokeMock.mock.calls[0]?.[1]).toMatchObject({ requestId: "mixed", detach: true });
  const first = running(
    row("A", "slow", awaited({ deleting: true, step: "worktree" })),
    row("B", "quick", { status: "deleted" }),
    row("B", "bad", { status: "not-attempted" }),
  );
  records.set("mixed", first);
  reply("mixed", first);
  await flush();
  // What is known is shown, and the place it held is free.
  expect(ids()).toEqual(["mixed", "c", "d"]);
  expect(last.slice(0, 3)).toMatchObject([
    { status: "pending", wait: { deleting: true, step: "worktree" } },
    { status: "deleted" },
    { status: "pending" },
  ]);
  reply("c");
  reply("d");
  await flush();
  await flush();
  // The owner has "mixed" now, so the next requests for its machines go too.
  expect(ids().sort()).toEqual(["b", "c", "d", "mixed", "same"]);
  // They hold both places, so reading waits for one of them.
  await change(
    "mixed",
    running(
      row("A", "slow", awaited({ deleting: true, step: "records" })),
      row("B", "quick", { status: "deleted" }),
      row("B", "bad", { status: "failed", reason: "Merge in progress" }),
    ),
  );
  expect(last[0]?.wait?.step).toBe("worktree");
  reply("b");
  await flush();
  await flush();
  expect(last[0]?.wait?.step).toBe("records");
  expect(last[2]).toMatchObject({ status: "failed", reason: "Merge in progress" });
  reply("same");
  await change("mixed", {
    state: "failed",
    result: {
      code: "deletion-failed",
      message: "Deleted 2 of 3 environments.",
      deletions: [
        row("A", "slow", { status: "deleted" }),
        row("B", "quick", { status: "deleted" }),
        row("B", "bad", { status: "failed", reason: "Merge in progress" }),
      ],
    },
  });
  expect(statuses(await done)).toEqual({
    slow: "deleted",
    quick: "deleted",
    bad: "failed",
    next: "deleted",
    b: "deleted",
    c: "deleted",
    d: "deleted",
  });
  expect(listeners.size).toBe(0);
  expect(connections.most).toBe(2);
  // Each was approved once: only reads followed.
  expect(ids().sort()).toEqual(["b", "c", "d", "mixed", "same"]);
});

test("an approval whose own reply was lost is followed when its owner has it", async () => {
  const review = reviewDeletions([request("a", [target("a")])], names);
  const done = approveDeletions(review, dismiss, () => {});
  await flush();
  records.set("a", running(row("desk", "a", awaited({}))));
  sent[0]!.reply.reject(new Error("connection dropped"));
  await flush();
  await flush();
  await change("a", { state: "executed", result: { code: "deleted", message: "Deleted." } });
  expect(await done).toMatchObject([{ status: "deleted" }]);
  expect(ids()).toEqual(["a"]);
});

test("an approval whose reply was lost is followed when its owner cannot be read at first", async () => {
  const review = reviewDeletions([request("a", [target("a")])], names);
  let last: DeletionOutcome[] = [];
  const done = approveDeletions(review, dismiss, (outcomes) => (last = outcomes));
  await flush();
  records.set("a", new Error("offline"));
  sent[0]!.reply.reject(new Error("connection dropped"));
  await flush();
  await flush();
  expect(finished).toEqual([]);
  await change("a", running(row("desk", "a", awaited({ deleting: true, step: "container" }))));
  expect(last).toMatchObject([{ status: "pending", wait: { step: "container" } }]);
  await change("a", { state: "executed", result: { code: "deleted", message: "Deleted." } });
  expect(await done).toMatchObject([{ status: "deleted" }]);
  expect(ids()).toEqual(["a"]);
});

test("one slow deletion does not keep the next request for its machine unsent", async () => {
  const review = reviewDeletions(
    [request("slow", [target("slow")]), request("next", [target("next")])],
    names,
  );
  const done = approveDeletions(review, dismiss, () => {});
  await flush();
  expect(ids()).toEqual(["slow"]);
  const going = running(row("desk", "slow", awaited({ deleting: true })));
  records.set("slow", going);
  reply("slow", going);
  await flush();
  expect(ids()).toEqual(["slow", "next"]);
  reply("next");
  await flush();
  expect(finished).toEqual(["next"]);
  await change("slow", { state: "executed" });
  expect(statuses(await done)).toEqual({ slow: "deleted", next: "deleted" });
});

test("however many requests are followed, they open no more than two connections", async () => {
  const all = ["a", "b", "c", "d", "e", "f"];
  const review = reviewDeletions(
    all.map((id) => request(id, [target(id, { nodeId: id, nodeName: id })])),
    names,
  );
  const done = approveDeletions(review, dismiss, () => {});
  for (const id of all) {
    const going = running(row(id, id, awaited({ deleting: true })));
    records.set(id, going);
    await flush();
    await flush();
    reply(id, going);
  }
  await flush();
  for (const id of all) records.set(id, { state: "executed" });
  announce();
  expect(statuses(await done)).toEqual(Object.fromEntries(all.map((id) => [id, "deleted"])));
  expect(connections).toEqual({ open: 0, most: 2 });
});

test("a followed request that its owner no longer has is unknown", async () => {
  const review = reviewDeletions([request("a", [target("a")])], names);
  const done = approveDeletions(review, dismiss, () => {});
  await flush();
  records.set("a", "gone");
  reply("a", running());
  expect(await done).toMatchObject([
    { status: "unknown", reason: "Its request is no longer recorded." },
  ]);
});

test("a request that left the queue gets no decision", async () => {
  const review = reviewDeletions([request("left", [target("a")])], names);
  expect(
    await approveDeletions(
      review,
      () => undefined,
      () => {},
    ),
  ).toEqual([]);
  expect(await rejectDeletions(review.approvable, () => undefined)).toEqual([]);
  expect(sent).toEqual([]);
});

test("a rejection that fails does not stop the others", async () => {
  const done = rejectDeletions([request("a", [target("a")]), request("b", [target("b")])], dismiss);
  sent[0]!.reply.reject(new Error("offline"));
  reply("b", { state: "rejected" });
  expect((await done).map(({ request: failed, reason }) => [failed.requestId, reason])).toEqual([
    ["a", "offline"],
  ]);
  expect(finished.sort()).toEqual(["a", "b"]);
});
