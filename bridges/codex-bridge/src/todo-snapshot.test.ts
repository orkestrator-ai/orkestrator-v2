/**
 * Codex's plan reaches the shared todo card: the backend projection stamps
 * `todoSnapshot` from a tool part's name and args with
 * `todoListSnapshotFromToolCall`, so the parts this bridge emits for a live
 * `turn/plan/updated` and for a reloaded `update_plan` call must both be
 * recognised, statuses included.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { todoListSnapshotFromToolCall } from "@orkestrator/protocol/task-list";
import { planUpdateToTodoList } from "./app-server/item-adapter.js";
import {
  hydrateMessagesFromPersistedSession,
  invalidateTranscriptCatalogCache,
} from "./history/rollout.js";
import { itemToParts } from "./messages/normalization.js";
import type { NormalizedPart } from "./messages/types.js";
import { clearTranscriptCache } from "./transcript-cache.js";

function snapshot(part: NormalizedPart | undefined) {
  return todoListSnapshotFromToolCall(part?.toolName, part?.toolArgs, part?.toolOutput);
}

const EXPECTED_ITEMS = [
  { content: "Read the code", status: "completed" },
  { content: "Write the fix", status: "in_progress" },
  { content: "Run the tests", status: "pending" },
];

describe("Codex plans as todo snapshots", () => {
  test("a live plan update's part is recognised with every status", async () => {
    const item = planUpdateToTodoList("turn-1", [
      { step: "Read the code", status: "completed" },
      { step: "Write the fix", status: "inProgress" },
      { step: "Run the tests", status: "pending" },
    ]);
    const [part] = await itemToParts(item!, "/ws");
    expect(part?.toolName).toBe("todo_list");
    expect(snapshot(part)?.items).toEqual(EXPECTED_ITEMS);
  });

  describe("on a reload", () => {
    let root: string;
    let previousCodexHome: string | undefined;
    beforeEach(async () => {
      root = await mkdtemp(join(tmpdir(), "codex-todo-snapshot-"));
      await mkdir(join(root, "sessions"), { recursive: true });
      previousCodexHome = process.env.CODEX_HOME;
      process.env.CODEX_HOME = root;
    });
    afterEach(async () => {
      clearTranscriptCache();
      invalidateTranscriptCatalogCache();
      if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previousCodexHome;
      await rm(root, { recursive: true, force: true });
    });

    test("an update_plan call is recognised from its recorded args", async () => {
      const at = new Date(Date.UTC(2026, 11, 3, 10)).toISOString();
      const records = [
        { timestamp: at, type: "session_meta", payload: { id: "plan-thread", timestamp: at } },
        { timestamp: at, type: "event_msg", payload: { type: "task_started", turn_id: "t1" } },
        {
          timestamp: at,
          type: "response_item",
          payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Go" }] },
        },
        {
          timestamp: at,
          type: "response_item",
          payload: {
            type: "function_call",
            name: "update_plan",
            call_id: "call-plan",
            arguments: JSON.stringify({
              plan: [
                { step: "Read the code", status: "completed" },
                { step: "Write the fix", status: "in_progress" },
                { step: "Run the tests", status: "pending" },
              ],
            }),
          },
        },
      ];
      await writeFile(
        join(root, "sessions", "rollout-2026-12-03T10-00-00-plan-thread.jsonl"),
        records.map((record) => `${JSON.stringify(record)}\n`).join(""),
      );
      const { messages } = await hydrateMessagesFromPersistedSession("plan-thread");
      const part = messages
        .flatMap((message) => message.parts)
        .find((candidate) => candidate.toolUseId === "call-plan");
      expect(part?.toolName).toBe("update_plan");
      expect(snapshot(part)?.items).toEqual(EXPECTED_ITEMS);
    });
  });
});
