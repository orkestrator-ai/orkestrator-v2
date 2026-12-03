/**
 * A reload keeps a hidden or blocked reply's text out, as the live stream
 * does, whichever of its two rollout records comes first. The record shape is
 * modelled on the rollout's `McpToolCall` items (the app-server item under a
 * core `type`); no rollout of a real moderated reply has been seen yet.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MODERATION_HELPLINE_TEXT } from "@orkestrator/protocol/native-agent";
import type { NormalizedMessage } from "../messages/types.js";
import { clearTranscriptCache } from "../transcript-cache.js";
import {
  hydrateMessagesFromPersistedSession,
  invalidateTranscriptCatalogCache,
} from "./rollout.js";

const THREAD = "moderation-thread";
const TURN = "turn-moderation";
const SECRET = "the moderated reply text";

let root: string;
let previousCodexHome: string | undefined;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "codex-rollout-moderation-"));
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

const at = (second: number) => new Date(Date.UTC(2026, 11, 3, 10, 0, second)).toISOString();

function assistantText(second: number, text: string) {
  return {
    timestamp: at(second),
    type: "response_item",
    payload: {
      type: "message",
      role: "assistant",
      phase: "final_answer",
      content: [{ type: "output_text", text }],
    },
  };
}

function agentMessageItem(second: number, text: string, moderation: unknown) {
  return {
    timestamp: at(second),
    type: "event_msg",
    payload: {
      type: "item_completed",
      thread_id: THREAD,
      turn_id: TURN,
      item: { type: "AgentMessage", id: "msg-1", content: [{ type: "Text", text }], moderation },
    },
  };
}

async function hydrate(records: object[]): Promise<NormalizedMessage[]> {
  const contents = [
    {
      timestamp: at(0),
      type: "session_meta",
      payload: { id: THREAD, timestamp: at(0), cwd: "/replay/workspace" },
    },
    { timestamp: at(0), type: "event_msg", payload: { type: "task_started", turn_id: TURN } },
    {
      timestamp: at(1),
      type: "response_item",
      payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Hi." }] },
    },
    ...records,
  ]
    .map((record) => `${JSON.stringify(record)}\n`)
    .join("");
  await writeFile(join(root, "sessions", `rollout-2026-12-03T10-00-00-${THREAD}.jsonl`), contents);
  const hydrated = await hydrateMessagesFromPersistedSession(THREAD);
  expect(hydrated.transcriptStatus).toBe("complete");
  return hydrated.messages;
}

const HIDE = {
  moderated: true,
  display: { mode: "hide", version: 1, replacement: { kind: "wellbeingPromptHelpline" } },
};
const BLOCK = {
  moderated: true,
  display: { mode: "block", version: 1, reason: { kind: "cyber" } },
};

describe("moderated replies on a reload", () => {
  test("the turn item after the reply rewrites it", async () => {
    const messages = await hydrate([assistantText(2, SECRET), agentMessageItem(3, SECRET, HIDE)]);
    const row = messages.find((message) => message.role === "assistant")!;
    expect(JSON.stringify(messages)).not.toContain(SECRET);
    const notice = `This reply was hidden by the provider. ${MODERATION_HELPLINE_TEXT}`;
    expect(row.content).toBe(notice);
    expect(row.parts).toEqual([
      {
        type: "text",
        content: notice,
        moderation: { mode: "hide", replacement: "wellbeingPromptHelpline" },
      },
    ]);
  });

  test("the turn item before the reply moderates it as it replays", async () => {
    const messages = await hydrate([agentMessageItem(2, SECRET, BLOCK), assistantText(3, SECRET)]);
    expect(JSON.stringify(messages)).not.toContain(SECRET);
    expect(messages.find((message) => message.role === "assistant")!.parts).toEqual([
      {
        type: "text",
        content: "This reply was blocked by the provider. (cyber)",
        moderation: { mode: "block", reason: "cyber" },
      },
    ]);
  });

  test("redacts all copies before and after the item, including whitespace variants", async () => {
    const messages = await hydrate([
      assistantText(2, SECRET),
      assistantText(3, SECRET + "  "),
      agentMessageItem(4, SECRET, HIDE),
      assistantText(5, "  " + SECRET),
      assistantText(6, SECRET),
    ]);
    expect(JSON.stringify(messages)).not.toContain(SECRET);
    expect(messages.flatMap((row) => row.parts).filter((part) => part.moderation)).toHaveLength(4);
  });

  test("a shown reply, or one with no moderation, replays as it was", async () => {
    const messages = await hydrate([
      assistantText(2, "kept"),
      agentMessageItem(3, "kept", { moderated: false, display: { mode: "show", version: 1 } }),
      assistantText(4, "also kept"),
      agentMessageItem(5, "also kept", null),
    ]);
    const parts = messages.flatMap((message) =>
      message.role === "assistant" ? message.parts : [],
    );
    expect(parts.map((part) => part.content)).toEqual(["kept", "also kept"]);
    expect(parts.some((part) => part.moderation)).toBe(false);
  });
});
