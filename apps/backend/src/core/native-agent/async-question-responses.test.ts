import { describe, expect, test } from "bun:test";
import type { PersistedNativeAgentSession, PersistedPromptQueue } from "../models.js";
import {
  dismissedAsyncQuestionIdsWith,
  pendingAsyncQuestionIds,
  projectedAsyncQuestionResponses,
  queuedQuestionAttempt,
  queuedQuestionSelections,
} from "./async-question-responses.js";

const session = (fields: Partial<PersistedNativeAgentSession>) =>
  fields as PersistedNativeAgentSession;
const queue = (fields: Partial<PersistedPromptQueue>) =>
  ({ messages: [], ...fields }) as PersistedPromptQueue;

describe("async question selections", () => {
  test("dismissed questions leave attention without hiding another window's answer", async () => {
    const saved = session({ dismissedAsyncQuestionIds: ["a", "b"] });
    expect(await pendingAsyncQuestionIds(["a", "b", "c"], saved, async () => null)).toEqual(["c"]);
    const responses = projectedAsyncQuestionResponses(
      saved,
      queue({ messages: [{ id: "async-question:a", text: "reply" }] }),
    );
    expect(responses.map(({ itemId, state }) => [itemId, state])).toEqual([
      ["a", "queued"],
      ["b", "dismissed"],
    ]);
  });

  test("a sent or dispatching answer outranks a dismissal of the same card", () => {
    const responses = projectedAsyncQuestionResponses(
      session({
        dismissedAsyncQuestionIds: ["sent", "dispatching", "failed", "only"],
        dispatchedRequestIds: ["async-question:sent"],
      }),
      queue({
        inFlight: {
          requestId: "async-question:dispatching",
          message: { text: "x" },
        } as PersistedPromptQueue["inFlight"],
        messages: [{ id: "async-question:failed", text: "y" }],
        dispatchError: {
          messageId: "async-question:failed",
        } as PersistedPromptQueue["dispatchError"],
      }),
    );
    expect(responses.map(({ itemId, state }) => [itemId, state])).toEqual([
      ["sent", "sent"],
      ["dispatching", "dispatching"],
      ["failed", "failed"],
      ["only", "dismissed"],
    ]);
  });

  test("dismissal history keeps still-checked cards over the bound", () => {
    expect(dismissedAsyncQuestionIdsWith(["a", "b"], "a")).toEqual(["b", "a"]);
    expect(dismissedAsyncQuestionIdsWith(["a", "b", "c"], "d", ["a"], 3)).toEqual(["a", "c", "d"]);
    expect(dismissedAsyncQuestionIdsWith(["a", "b", "c"], "d", ["a", "b", "c"], 3)).toEqual([
      "b",
      "c",
      "d",
    ]);
    expect(dismissedAsyncQuestionIdsWith(["a", "b", "c"], "d", [], 3)).toEqual(["b", "c", "d"]);
  });

  test.each([
    ["more than 16 answers", Array.from({ length: 17 }, () => 0)],
    ["a negative index", [-1]],
    ["a fractional index", [0.5]],
    ["index 32", [32]],
    ["a string", ["1"]],
    ["not an array", { 0: 1 }],
  ])("ignores %s", (_label, selections) => {
    expect(queuedQuestionSelections({ asyncQuestionSelections: selections })).toBeUndefined();
  });

  test("keeps in-bounds options, typed answers and a cleared selection", () => {
    const bounds = [...Array.from({ length: 15 }, () => null), 31];
    expect(queuedQuestionSelections({ asyncQuestionSelections: bounds })).toEqual(bounds);
    expect(queuedQuestionSelections({ asyncQuestionSelections: [0, null] })).toEqual([0, null]);
    expect(queuedQuestionSelections({ asyncQuestionSelections: [] })).toEqual([]);
    expect(queuedQuestionSelections({})).toBeUndefined();
  });

  test.each([["has spaces"], [""], ["x".repeat(65)], [42]])(
    "ignores the malformed attempt token %p",
    (attempt) => {
      expect(queuedQuestionAttempt({ asyncQuestionAttempt: attempt })).toBeUndefined();
    },
  );

  test("keeps an opaque attempt token", () => {
    const token = "0f8c2d1e-7a4b-4c3e-9d2f-1a2b3c4d5e6f";
    expect(queuedQuestionAttempt({ asyncQuestionAttempt: token })).toBe(token);
  });
});

describe("projectedAsyncQuestionResponses", () => {
  const sent = "async-question:item-sent";
  const flying = "async-question:item-flying";
  const queued = "async-question:item-queued";
  const failed = "async-question:item-failed";

  test("a sent answer keeps its own choice over a conflicting reservation", () => {
    const responses = projectedAsyncQuestionResponses(
      session({
        dispatchedRequestIds: ["ordinary-request", sent],
        asyncQuestionSelections: { [sent]: [1] },
        asyncQuestionAttempts: { [sent]: "accepted" },
      }),
      queue({
        inFlight: {
          requestId: sent,
          message: { id: sent, asyncQuestionSelections: [0], asyncQuestionAttempt: "late" },
        } as PersistedPromptQueue["inFlight"],
        messages: [{ id: sent, asyncQuestionSelections: [0], asyncQuestionAttempt: "later" }],
      }),
    );
    expect(responses).toEqual([
      { itemId: "item-sent", requestId: sent, state: "sent", selections: [1], attempt: "accepted" },
    ]);
  });

  test("reports each delivery state with only valid selections", () => {
    const responses = projectedAsyncQuestionResponses(
      session({
        dispatchedRequestIds: [sent],
        // A malformed stored record still reports delivery, never a choice.
        asyncQuestionSelections: { [sent]: [99] },
        asyncQuestionAttempts: { [sent]: "not valid" },
      }),
      queue({
        inFlight: {
          requestId: flying,
          message: { id: flying, asyncQuestionSelections: [2], asyncQuestionAttempt: "a-2" },
        } as PersistedPromptQueue["inFlight"],
        messages: [
          { id: queued, asyncQuestionSelections: [null], asyncQuestionAttempt: "a-3" },
          { id: failed, asyncQuestionSelections: [-4] },
        ],
        dispatchError: { messageId: failed } as PersistedPromptQueue["dispatchError"],
      }),
    );
    expect(responses).toEqual([
      { itemId: "item-sent", requestId: sent, state: "sent" },
      {
        itemId: "item-flying",
        requestId: flying,
        state: "dispatching",
        selections: [2],
        attempt: "a-2",
      },
      {
        itemId: "item-queued",
        requestId: queued,
        state: "queued",
        selections: [null],
        attempt: "a-3",
      },
      { itemId: "item-failed", requestId: failed, state: "failed" },
    ]);
  });
});

test("answered history skips the queue and another environment's reservation never answers a card", async () => {
  const record = session({ environmentId: "a", dispatchedRequestIds: ["async-question:item%2F1"] });
  expect(
    await pendingAsyncQuestionIds(["item/1"], record, async () => {
      throw new Error("unnecessary read");
    }),
  ).toEqual([]);
  const reserved = queue({
    environmentId: "b",
    inFlight: { requestId: "async-question:item-2" } as PersistedPromptQueue["inFlight"],
  });
  expect(await pendingAsyncQuestionIds(["item/1", "item-2"], record, async () => reserved)).toEqual(
    ["item-2"],
  );
  expect(
    await pendingAsyncQuestionIds(["item-2"], record, async () => ({
      ...reserved,
      environmentId: "a",
    })),
  ).toEqual([]);
});

test("a failed answer closes its card's attention until the queue retries or discards it", async () => {
  // The card shows the failure with no form to answer again, so attention
  // follows it; the queue's retry or discard owns recovery. Discarding removes
  // the failure record and the card asks again.
  const record = session({ environmentId: "a" });
  const failedAnswer = "async-question:item-failed";
  const withFailure = queue({
    environmentId: "a",
    messages: [],
    dispatchError: { messageId: failedAnswer } as PersistedPromptQueue["dispatchError"],
  });
  expect(
    await pendingAsyncQuestionIds(["item-failed", "item-open"], record, async () => withFailure),
  ).toEqual(["item-open"]);
  expect(
    await pendingAsyncQuestionIds(["item-failed"], record, async () =>
      queue({ environmentId: "a", messages: [] }),
    ),
  ).toEqual(["item-failed"]);
});
