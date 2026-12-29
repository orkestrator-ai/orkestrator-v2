import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { AgentMailError } from "@orkestrator/protocol/agent-mail";
import type { BackendId } from "@orkestrator/protocol/federation";
import { configureLogger, resetLogger } from "@orkestrator/protocol/logger";
import { MAX_NODE_RECORDS, NodeMailRetries } from "./node-mail-retries.js";

const NODE = "bk_leaf" as BackendId;
const item = (seq: number, requestId = `r${seq}`) => ({ seq, requestId, createdAt: "then" });
const HOUR = 60 * 60_000;

let lines: string[] = [];
beforeEach(() => {
  lines = [];
  configureLogger({ sink: ({ line }) => void lines.push(line) });
});
afterEach(resetLogger);

describe("what repeated failures log", () => {
  test("a line at the 1st, 2nd, 4th, 8th... failure of one item", () => {
    const retries = new NodeMailRetries();
    for (let index = 0; index < 100_000; index += 1)
      retries.failed(NODE, item(1), new AgentMailError("store-full", "no room"));
    expect(lines).toHaveLength(17);
    expect(lines[0]).toContain("mail.delivery-deferred nodeId=bk_leaf seq=1 failures=1 ");
    expect(lines.at(-1)).toContain("failures=65536 ");
  });

  test("a new kind of error at once, but not two kinds taking turns", () => {
    const retries = new NodeMailRetries();
    for (let index = 0; index < 1_000; index += 1)
      retries.failed(
        NODE,
        item(1),
        index % 2 ? new Error("x") : new AgentMailError("store-full", "x"),
      );
    // Failure 2 is both the new kind and a power of two.
    expect(lines).toHaveLength(10);
  });

  test("a new kind of error between two counted failures, once", () => {
    const retries = new NodeMailRetries();
    const full = new AgentMailError("store-full", "x");
    for (const error of [full, full, new Error("x"), full, new Error("x"), full, new Error("x")])
      retries.failed(NODE, item(1), error);
    // 1, 2 and 4 by the count; 3 only because it is the first of its kind.
    expect(lines.map((line) => /failures=(\d+)/.exec(line)?.[1])).toEqual(["1", "2", "3", "4"]);
  });

  test("another item, and mail the leaf will not take back, are counted on their own", () => {
    const retries = new NodeMailRetries();
    for (let index = 0; index < 3; index += 1) {
      retries.failed(NODE, item(1), new Error("x"));
      retries.handBackFailed(NODE, item(1), new Error("x"));
    }
    retries.failed(NODE, item(2), new Error("x"));
    expect(lines.filter((line) => line.includes("mail.return-deferred"))).toHaveLength(2);
    expect(lines.filter((line) => line.includes("mail.delivery-deferred"))).toHaveLength(3);
  });
});

describe("an account-switch notice", () => {
  test("waits longer after each failure, up to an hour, and ends after a day", () => {
    let now = 0;
    const retries = new NodeMailRetries(() => now);
    const waits: number[] = [];
    for (;;) {
      const dueAt = retries.noticeFailed(NODE, item(1), new Error("x"));
      if (dueAt === null) break;
      expect(retries.noticeWaitsUntil(NODE, item(1))).toBe(dueAt);
      waits.push((dueAt - now) / 1_000);
      now = dueAt;
      expect(retries.noticeWaitsUntil(NODE, item(1))).toBeNull();
    }
    expect(waits.slice(0, 11)).toEqual([5, 10, 20, 40, 80, 160, 320, 640, 1280, 2560, 3600]);
    expect(Math.max(...waits)).toBe(3600);
    expect(now).toBeGreaterThanOrEqual(24 * HOUR);
    expect(now).toBeLessThan(25 * HOUR);
    expect(lines.at(-1)).toContain("mail.notice-given-up");
  });

  test("another notice under the same number is not taken for it", () => {
    const retries = new NodeMailRetries(() => 0);
    retries.noticeSettled(NODE, item(1));
    retries.noticeFailed(NODE, item(2), new Error("x"));
    expect(retries.isSettled(NODE, item(1))).toBe(true);
    expect(retries.isSettled(NODE, item(1, "after the leaf was reset"))).toBe(false);
    expect(retries.noticeWaitsUntil(NODE, item(2, "after the leaf was reset"))).toBeNull();
    expect(retries.isSettled("bk_other" as BackendId, item(1))).toBe(false);
  });
});

test("only items still in the outbox are remembered, and never more than the bound", () => {
  const retries = new NodeMailRetries();
  retries.noticeSettled(NODE, item(1));
  retries.noticeSettled(NODE, item(2));
  retries.noticeSettled(NODE, item(9));
  // A batch that ends at 2 says nothing about 9.
  retries.retain(NODE, new Set([2]), { after: 0, through: 2 });
  expect(retries.isSettled(NODE, item(1))).toBe(false);
  expect(retries.isSettled(NODE, item(2))).toBe(true);
  expect(retries.isSettled(NODE, item(9))).toBe(true);
  retries.retain(NODE, new Set(), { after: 2, through: Infinity });
  expect(retries.isSettled(NODE, item(2))).toBe(true);
  expect(retries.isSettled(NODE, item(9))).toBe(false);
  for (let seq = 3; seq < 3 + MAX_NODE_RECORDS; seq += 1) retries.noticeSettled(NODE, item(seq));
  expect(retries.isSettled(NODE, item(2))).toBe(false);
  expect(retries.isSettled(NODE, item(2 + MAX_NODE_RECORDS))).toBe(true);
});
