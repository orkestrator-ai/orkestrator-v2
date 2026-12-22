import { expect, test } from "bun:test";
import type { NativeMessage } from "@/lib/chat/native-message-types";
import { recoverActionHistory } from "./coordinator-action-history";
import { coordinatorActionCards } from "./coordinator-action-cards";
import type { AgentInteractionRequest } from "@orkestrator/protocol/agent-interactions";
const message = (id: string): NativeMessage => ({
  id,
  role: "assistant",
  createdAt: "2026-11-09",
  content: "prose",
  parts: [],
});
const question = {
  ...message("old-question"),
  parts: [
    {
      type: "tool-invocation" as const,
      content: "",
      toolName: "orkestrator_mark_question",
      toolState: "success" as const,
      toolArgs: { title: "Old question" },
    },
  ],
};
test("independent clients recover outstanding evidence beyond a 512-row tail and replay live revisions", async () => {
  const tail = Array.from({ length: 512 }, (_, i) => message(`tail-${i}`));
  const pr: NativeMessage = {
    ...message("old-pr"),
    peerMail: {
      messageId: "mail",
      kind: "notice",
      sender: "System",
      warning: "",
      body: "",
      notice: {
        resource: { kind: "pull-request", id: "pr" },
        state: "pr-opened",
        tone: "attention",
      },
    },
  };
  for (let client = 0; client < 2; client++) {
    const cursors: string[] = [];
    const history = await recoverActionHistory(tail, "page", "epoch", async (cursor) => {
      cursors.push(cursor);
      return {
        syncVersion: 1,
        messages: [question, pr],
        historyEpoch: "epoch",
        complete: true,
        truncated: false,
      };
    });
    expect(cursors).toEqual(["page"]);
    const cards = coordinatorActionCards(history);
    expect(cards.map((card) => card.anchorId)).toEqual(["old-question", "old-pr"]);
    expect(cards.every((card) => !card.done)).toBe(true);
    expect(history[2]!.content).toBe("");
    expect(
      coordinatorActionCards([
        ...history,
        {
          ...pr,
          id: "gone",
          peerMail: { ...pr.peerMail!, notice: { ...pr.peerMail!.notice!, state: "pr-gone" } },
        },
      ]).find((card) => card.kind === "pr"),
    ).toMatchObject({ anchorId: "old-pr", state: "gone", done: true });
  }
});
test("history walks every page, and refuses a page with a trimmed row", async () => {
  const cursors: string[] = [];
  const history = await recoverActionHistory([], "newest", "epoch", async (cursor) => {
    cursors.push(cursor);
    // A page with older rows behind it is `truncated`; that alone is no reason to refuse it.
    return cursor === "newest"
      ? {
          syncVersion: 1,
          messages: [message("middle")],
          historyEpoch: "epoch",
          nextCursor: "older",
          complete: false,
          truncated: true,
        }
      : {
          syncVersion: 1,
          messages: [question],
          historyEpoch: "epoch",
          complete: true,
          truncated: false,
        };
  });
  expect(cursors).toEqual(["newest", "older"]);
  expect(coordinatorActionCards(history).map((card) => card.anchorId)).toEqual(["old-question"]);
  await expect(
    recoverActionHistory([], "page", "epoch", async () => ({
      syncVersion: 1,
      messages: [question],
      historyEpoch: "epoch",
      complete: true,
      truncated: true,
      rowsTrimmed: true,
    })),
  ).rejects.toThrow("Action history changed or truncated");
});
test("incomplete, changed and cyclic history refuses partial results", async () => {
  for (const page of [
    { historyEpoch: "other", complete: true },
    { historyEpoch: "epoch", complete: false },
    { historyEpoch: "epoch", complete: false, nextCursor: "page" },
  ]) {
    await expect(
      recoverActionHistory([], "page", "epoch", async () => ({
        syncVersion: 1,
        messages: [],
        truncated: false,
        ...page,
      })),
    ).rejects.toThrow();
  }
});

test("overlapping pages retain one row per id and preserve the newer action evidence", async () => {
  const updatedQuestion = {
    ...question,
    parts: [{ ...question.parts[0]!, toolArgs: { title: "Updated question" } }],
  };
  const cursors: string[] = [];
  const history = await recoverActionHistory(
    [updatedQuestion, message("tail")],
    "first",
    "epoch",
    async (cursor) => {
      cursors.push(cursor);
      return {
        syncVersion: 1,
        messages:
          cursor === "first"
            ? [message("middle"), question, message("tail")]
            : [message("oldest"), message("middle")],
        historyEpoch: "epoch",
        ...(cursor === "first" ? { nextCursor: "second" } : {}),
        complete: cursor !== "first",
        truncated: cursor === "first",
      };
    },
  );
  expect(cursors).toEqual(["first", "second"]);
  expect(history.map((row) => row.id)).toEqual(["oldest", "middle", "old-question", "tail"]);
  expect(coordinatorActionCards(history).map((card) => card.title)).toEqual(["Updated question"]);
});
export const blockingQuestion: AgentInteractionRequest = {
  version: 1,
  id: "request-1",
  provider: "codex",
  kind: "question",
  origin: "interactive-native",
  sessionId: "session",
  state: "pending",
  revision: 1,
  createdAt: Date.parse("2026-11-09"),
  updatedAt: Date.parse("2026-11-09"),
  presentation: { title: "Blocking question", questions: [] },
};
test("live blocking interaction has one stable card before and after resolution and tool replay", () => {
  const rows = [message("assistant")];
  const waiting = coordinatorActionCards(rows, new Set(), [blockingQuestion]);
  expect(waiting).toMatchObject([{ id: "request-1", anchorId: "assistant", done: false }]);
  const resolved = { ...blockingQuestion, state: "resolved" as const };
  expect(coordinatorActionCards(rows, new Set(), [resolved])).toMatchObject([
    { id: "request-1", anchorId: "assistant", done: true },
  ]);
  rows[0]!.parts = [
    {
      type: "tool-invocation",
      content: "",
      toolName: "request_user_input",
      toolUseId: "request-1",
      toolState: "success",
    },
  ];
  expect(coordinatorActionCards(rows, new Set(), [resolved])).toHaveLength(1);
});

test("historical provider mail carriers become PR evidence before prose is stripped", async () => {
  const { renderAgentMailCarrier } = await import("@orkestrator/protocol/agent-mail-carrier");
  const content = renderAgentMailCarrier({
    version: 1,
    id: "pr-mail",
    threadId: "thread",
    requestId: "request",
    createdAt: "2026-11-09",
    from: { kind: "system", projectId: "p", source: "workflow", resourceId: "pr" },
    toEnvironmentId: "environment",
    toTabId: "tab",
    toIncarnationId: "i",
    body: "Pull request: https://github.com/org/repo/pull/42",
    bodyBytes: 54,
    trust: "same-project",
    injectDepth: 0,
    threadDepth: 0,
    placement: "injected",
    revision: 1,
    notice: { resource: { kind: "pull-request", id: "pr" }, state: "pr-opened", tone: "attention" },
  });
  const history = await recoverActionHistory([], "page", "epoch", async () => ({
    syncVersion: 1,
    messages: [
      { ...message("carrier"), role: "user", content, parts: [{ type: "text", content }] },
    ],
    historyEpoch: "epoch",
    complete: true,
    truncated: false,
  }));
  expect(coordinatorActionCards(history)).toMatchObject([
    { kind: "pr", title: "#42", done: false },
  ]);
});
