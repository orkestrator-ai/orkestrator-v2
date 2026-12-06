/**
 * Per-(row, sub-agent) byte totals for the read-path child bound (efficiency
 * item 2006, B-7): an unchanged row's children are not serialised again, and
 * any revision of the row measures them afresh.
 */
import { describe, expect, test } from "bun:test";
import { MAX_TRANSCRIPT_BYTES } from "./config.js";
import { newSessionState } from "./agent-session.js";
import type { BridgeMessage, BridgeMessagePart, SessionState } from "./state.js";
import {
  MAX_CHILD_TOTAL_ROWS,
  boundNestedParts,
  boundTranscript,
  childPartMeasurementsForTesting,
  childTotalRowsForTesting,
  noteRowRevised,
  startTranscriptEpoch,
} from "./transcript.js";
import { applyInteractionUpdate } from "./translate.js";

function running(): SessionState {
  const state = newSessionState();
  state.status = "running";
  return state;
}

function launchChild(state: SessionState, callId: string): void {
  applyInteractionUpdate(state, {
    type: "tool-call-started",
    callId,
    toolCall: { type: "task", args: { description: "Child", prompt: "p" } },
  });
}

function childRead(state: SessionState, parent: string, callId: string): void {
  applyInteractionUpdate(state, {
    type: "tool-call-delta",
    callId: parent,
    taskUpdate: {
      type: "tool-call-completed",
      callId,
      toolCall: {
        type: "read",
        args: { path: `${callId}.ts` },
        result: { status: "success", value: { content: `contents of ${callId}` } },
      },
    },
  });
}

function measuredDuring(run: () => void): number {
  const before = childPartMeasurementsForTesting();
  run();
  return childPartMeasurementsForTesting() - before;
}

describe("sub-agent child byte totals", () => {
  test("an unchanged row's children are not serialised again", () => {
    const state = running();
    launchChild(state, "a");
    launchChild(state, "b");
    for (let index = 0; index < 20; index += 1) {
      childRead(state, "a", `a-${index}`);
      childRead(state, "b", `b-${index}`);
    }
    expect(measuredDuring(() => boundTranscript(state))).toBeGreaterThanOrEqual(40);
    // Nothing changed: every read after this one is free of child serialising.
    expect(measuredDuring(() => boundTranscript(state))).toBe(0);
    expect(measuredDuring(() => boundTranscript(state))).toBe(0);
  });

  test("a change to the row measures its children again", () => {
    const state = running();
    launchChild(state, "a");
    for (let index = 0; index < 10; index += 1) childRead(state, "a", `a-${index}`);
    boundTranscript(state);
    childRead(state, "a", "a-late");
    expect(measuredDuring(() => boundTranscript(state))).toBe(11);
    expect(measuredDuring(() => boundTranscript(state))).toBe(0);
    // An explicit revision note does the same.
    noteRowRevised(state, state.messages.at(-1)!.id);
    expect(measuredDuring(() => boundTranscript(state))).toBe(11);
  });

  test("a replaced or shortened part array, or a new epoch, is measured afresh", () => {
    const state = running();
    launchChild(state, "a");
    for (let index = 0; index < 6; index += 1) childRead(state, "a", `a-${index}`);
    const row = state.messages.at(-1)!;
    boundTranscript(state);
    // A front trim inside the shared bound shortens the array in place.
    const firstChild = row.parts.findIndex((part) => "parentTaskUseId" in part);
    row.parts.splice(firstChild, 1);
    expect(measuredDuring(() => boundNestedParts(state, row, undefined, true))).toBe(5);
    row.parts = [...row.parts];
    expect(measuredDuring(() => boundNestedParts(state, row, undefined, true))).toBe(5);
    startTranscriptEpoch(state);
    expect(childTotalRowsForTesting(state)).toBe(0);
  });

  test("whole-row byte trims release the discarded rows' child totals", () => {
    const state = running();
    const largeText = "x".repeat(Math.floor(MAX_TRANSCRIPT_BYTES / 4));
    for (let i = 0; i < 12; i += 1) {
      const id = `row-${i}`;
      const row: BridgeMessage = {
        id,
        role: "assistant",
        content: "",
        parts: [
          { type: "text", content: largeText },
          { type: "text", content: "child step", parentTaskUseId: "parent" },
        ],
        createdAt: new Date(0).toISOString(),
      };
      state.messages.push(row);
      boundNestedParts(state, row, undefined, true);
      boundTranscript(state);
      expect(childTotalRowsForTesting(state)).toBe(state.messages.length);
    }
    expect(state.droppedMessages).toBeGreaterThan(1);
  });

  test("remembers at most MAX_CHILD_TOTAL_ROWS rows", () => {
    const state = newSessionState();
    for (let index = 0; index < MAX_CHILD_TOTAL_ROWS + 20; index += 1) {
      const id = `row-${index}`;
      const child: BridgeMessagePart = {
        type: "text",
        content: "child step",
        sourcePartId: `${id}:0`,
        sourceMessageId: id,
        parentTaskUseId: "parent",
      };
      const row: BridgeMessage = {
        id,
        role: "assistant",
        content: "",
        parts: [child],
        createdAt: new Date(0).toISOString(),
      };
      state.messages.push(row);
      boundNestedParts(state, row, undefined, true);
      expect(childTotalRowsForTesting(state)).toBeLessThanOrEqual(MAX_CHILD_TOTAL_ROWS);
    }
    expect(childTotalRowsForTesting(state)).toBe(MAX_CHILD_TOTAL_ROWS);
  });
});
