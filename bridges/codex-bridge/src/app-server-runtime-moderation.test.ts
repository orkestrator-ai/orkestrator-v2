import { describe, expect, jest, test } from "bun:test";
import { MODERATION_HELPLINE_TEXT } from "@orkestrator/protocol/native-agent";
import { harness, type Harness, useRuntimeHarness } from "./app-server-runtime-test-harness.js";
import type { NormalizedMessage } from "./messages/types.js";

useRuntimeHarness();

jest.setTimeout(30_000);

/**
 * A reply Codex hides or blocks (0.173.0 `agentMessage.moderation.display`)
 * keeps none of its text in the transcript, whether the moderation arrives
 * before the text streams or after it.
 */
const SECRET = "the moderated reply text";

async function startTurn(): Promise<{ h: Harness; sessionId: string }> {
  const h = await harness();
  const { sessionId } = h.runtime.createSession({ mode: "build" });
  await h.runtime.prompt(sessionId, { prompt: "go", requestId: "req-1", attachments: [] });
  return { h, sessionId };
}

function notifyItem(h: Harness, method: "item/started" | "item/completed", item: object): void {
  h.child().notify(method, { threadId: "thread-1", turnId: "turn-1", item });
}

function delta(h: Harness, text: string): void {
  h.child().notify("item/agentMessage/delta", {
    threadId: "thread-1",
    turnId: "turn-1",
    itemId: "m1",
    delta: text,
  });
}

function agentMessage(text: string, moderation: unknown = null): object {
  return { id: "m1", type: "agentMessage", text, phase: "final_answer", moderation };
}

const HIDE = {
  moderated: true,
  display: { mode: "hide", version: 1, replacement: { kind: "wellbeingPromptHelpline" } },
};
const BLOCK = {
  moderated: true,
  display: { mode: "block", version: 1, reason: { kind: "protection", protectionType: "pii" } },
};

async function assistant(h: Harness, sessionId: string): Promise<NormalizedMessage> {
  return (await h.runtime.getMessages(sessionId))!.find((message) => message.role === "assistant")!;
}

describe("moderated replies", () => {
  test("moderation on the completed item replaces text that had already streamed", async () => {
    const { h, sessionId } = await startTurn();
    notifyItem(h, "item/started", agentMessage(""));
    delta(h, SECRET);
    await h.drain();
    expect((await assistant(h, sessionId)).content).toBe(SECRET);

    notifyItem(h, "item/completed", agentMessage(SECRET, HIDE));
    // A late delta after the moderation brings nothing back.
    delta(h, " more");
    h.child().notify("turn/completed", {
      threadId: "thread-1",
      turn: { id: "turn-1", status: "completed" },
    });
    await h.drain();

    const row = await assistant(h, sessionId);
    expect(JSON.stringify(row)).not.toContain(SECRET);
    const notice = `This reply was hidden by the provider. ${MODERATION_HELPLINE_TEXT}`;
    expect(row.content).toBe(notice);
    expect(row.parts).toEqual([
      {
        type: "text",
        content: notice,
        moderation: { mode: "hide", replacement: "wellbeingPromptHelpline" },
      },
    ]);
    // The last frame a reader received for the row holds the notice, not the text.
    const frames = h.events.filter(
      (event) => event.type === "message.updated" || event.type === "message.patched",
    );
    expect(JSON.stringify(frames.at(-1))).not.toContain(SECRET);
  });

  test("a block on item/started keeps every later delta out", async () => {
    const { h, sessionId } = await startTurn();
    notifyItem(h, "item/started", agentMessage("", BLOCK));
    delta(h, SECRET);
    await h.drain();
    // app-server's completed item without the moderation does not undo it.
    notifyItem(h, "item/completed", agentMessage(SECRET));
    await h.drain();

    const row = await assistant(h, sessionId);
    expect(JSON.stringify(row)).not.toContain(SECRET);
    expect(row.parts[0]).toEqual({
      type: "text",
      content: "This reply was blocked by the provider. (protection:pii)",
      moderation: { mode: "block", reason: "protection:pii" },
    });
  });

  test("show, with or without an annotation, is not moderation", async () => {
    const { h, sessionId } = await startTurn();
    notifyItem(
      h,
      "item/completed",
      agentMessage("visible answer", {
        moderated: false,
        display: {
          mode: "show",
          version: 1,
          annotation: { kind: "wellbeingHelpline", subject: "answer" },
          trustedContacts: "check",
        },
      }),
    );
    await h.drain();
    const row = await assistant(h, sessionId);
    expect(row.content).toBe("visible answer");
    expect(row.parts[0]).not.toHaveProperty("moderation");
  });

  test("an MCP tool call keeps the environment that registered its server", async () => {
    const { h, sessionId } = await startTurn();
    notifyItem(h, "item/completed", {
      id: "call-1",
      type: "mcpToolCall",
      server: "docs",
      tool: "search",
      environmentId: "env-remote",
      status: "completed",
      arguments: {},
      result: { content: [], structuredContent: null },
    });
    notifyItem(h, "item/completed", {
      id: "call-2",
      type: "mcpToolCall",
      server: "docs",
      tool: "search",
      environmentId: null,
      status: "completed",
      arguments: {},
    });
    await h.drain();
    const parts = (await assistant(h, sessionId)).parts;
    expect(parts.find((part) => part.toolUseId === "call-1")?.environmentId).toBe("env-remote");
    expect(parts.find((part) => part.toolUseId === "call-2")).not.toHaveProperty("environmentId");
  });
});
