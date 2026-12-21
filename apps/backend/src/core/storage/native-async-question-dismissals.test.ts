/**
 * `dismissNativeAsyncQuestion`: which item IDs it accepts, which sessions it
 * refuses, and how its bounded dismissal list evicts.
 */
import { describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { SESSION_ACTIVITY_BATCH_LIMITS } from "@orkestrator/protocol/session-activity-batch";
import { nativeAgentSessionStorageKey } from "../native-agent/index.js";
import { MAX_DISMISSED_ASYNC_QUESTION_IDS } from "../native-agent/async-question-responses.js";
import { StorageService } from "./service.js";

const KEY = nativeAgentSessionStorageKey("env-1", "codex", "tab");

async function withSession(
  run: (storage: StorageService) => Promise<void>,
  agent: "codex" | "claude" = "codex",
): Promise<void> {
  const dataDir = await fs.mkdtemp(path.join(tmpdir(), "orkestrator-question-dismissals-"));
  const storage = new StorageService(dataDir);
  await storage.init();
  await storage.addEnvironment({
    id: "env-1",
    projectId: "project-1",
    name: "Environment",
    branch: "main",
    containerId: null,
    status: "running",
    prUrl: null,
    prState: null,
    hasMergeConflicts: null,
    createdAt: new Date(0).toISOString(),
    networkAccessMode: "restricted",
    order: 0,
    environmentType: "local",
    worktreePath: dataDir,
  });
  try {
    await storage.adoptNativeAgentSession({
      key: nativeAgentSessionStorageKey("env-1", agent, "tab"),
      environmentId: "env-1",
      agent,
      logicalSessionKey: "tab",
      providerSessionId: "session",
    });
    await run(storage);
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
}

const dismissed = async (storage: StorageService) =>
  (await storage.getNativeAgentSession(KEY))?.dismissedAsyncQuestionIds;

describe("dismissNativeAsyncQuestion", () => {
  test.each([
    ["blank", ""],
    ["whitespace", "  \t"],
    ["over-length", "q".repeat(SESSION_ACTIVITY_BATCH_LIMITS.maxAsyncQuestionItemIdLength + 1)],
    ["a lone high surrogate", "q-\uD83D"],
    ["a lone low surrogate", "\uDE00-q"],
  ])("refuses %s item IDs without writing", async (_label, itemId) => {
    await withSession(async (storage) => {
      await expect(storage.dismissNativeAsyncQuestion(KEY, "session", itemId)).rejects.toThrow(
        "Invalid Codex question identifier",
      );
      expect(await dismissed(storage)).toBeUndefined();
    });
  });

  test("accepts IDs with astral characters and at the length bound", async () => {
    await withSession(async (storage) => {
      const longest = "q".repeat(SESSION_ACTIVITY_BATCH_LIMITS.maxAsyncQuestionItemIdLength);
      await storage.dismissNativeAsyncQuestion(KEY, "session", "q-😀-𝒳");
      await storage.dismissNativeAsyncQuestion(KEY, "session", longest);
      expect(await dismissed(storage)).toEqual(["q-😀-𝒳", longest]);
    });
  });

  test("refuses a missing session and a non-Codex session", async () => {
    await withSession(async (storage) => {
      const missing = nativeAgentSessionStorageKey("env-1", "codex", "other-tab");
      await expect(storage.dismissNativeAsyncQuestion(missing, "session", "q")).rejects.toThrow(
        "The Codex session has changed",
      );
    });
    await withSession(async (storage) => {
      const claude = nativeAgentSessionStorageKey("env-1", "claude", "tab");
      await expect(storage.dismissNativeAsyncQuestion(claude, "session", "q")).rejects.toThrow(
        "The Codex session has changed",
      );
      expect(
        (await storage.getNativeAgentSession(claude))?.dismissedAsyncQuestionIds,
      ).toBeUndefined();
    }, "claude");
  });

  test("over the bound drops the oldest dismissals the sweep no longer checks", async () => {
    await withSession(async (storage) => {
      for (let index = 0; index < MAX_DISMISSED_ASYNC_QUESTION_IDS; index += 1) {
        await storage.dismissNativeAsyncQuestion(KEY, "session", `q-${index}`);
      }
      expect(await dismissed(storage)).toHaveLength(MAX_DISMISSED_ASYNC_QUESTION_IDS);
      // q-0 and q-1 are still reported, so q-2 is the oldest that may go.
      await storage.dismissNativeAsyncQuestion(KEY, "session", "new", ["q-0", "q-1"]);
      const ids = (await dismissed(storage))!;
      expect(ids).toHaveLength(MAX_DISMISSED_ASYNC_QUESTION_IDS);
      expect(ids.slice(0, 3)).toEqual(["q-0", "q-1", "q-3"]);
      expect(ids.at(-1)).toBe("new");
      // With nothing reported, the oldest dismissal goes.
      await storage.dismissNativeAsyncQuestion(KEY, "session", "newer");
      expect((await dismissed(storage))!.slice(0, 2)).toEqual(["q-1", "q-3"]);
    });
  });
});
