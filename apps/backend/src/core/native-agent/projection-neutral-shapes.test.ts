/**
 * The provider-neutral shapes the projection stamps on every provider's rows:
 * a normalised todo list on whole-list todo tools, and bounded interruption
 * and moderation shapes. Exercised through `projectionMessages`, the one path
 * the full projection, the progressive transcript and history pages share.
 */
import { describe, expect, test } from "bun:test";
import type { NativeAgentProjectionContext } from "./projection-context.js";
import { NativeAgentProjectionParts } from "./projection-parts.js";
import { applyNeutralPartShapes } from "./projection-neutral-shapes.js";

function createParts() {
  const options = {};
  const context = {
    host: { now: () => Date.now(), options },
    storage: {},
    options,
    catalogs: {},
  } as unknown as NativeAgentProjectionContext;
  return new NativeAgentProjectionParts(context);
}

function projectParts(parts: unknown[], sessionKey = "s1"): Array<Record<string, unknown>> {
  const projection = createParts().projectionMessages(
    sessionKey,
    [
      {
        id: "m1",
        role: "assistant",
        content: "",
        parts,
        createdAt: "2026-12-03T00:00:00.000Z",
      },
    ],
    10,
  );
  return (projection.messages[0] as { parts: Array<Record<string, unknown>> }).parts;
}

describe("todo snapshots on projected rows", () => {
  test.each([
    [
      "Claude TodoWrite",
      "TodoWrite",
      { todos: [{ content: "Write tests", status: "in_progress", activeForm: "Writing" }] },
      [{ content: "Write tests", status: "in_progress" }],
    ],
    [
      "OpenCode todowrite",
      "todowrite",
      { todos: [{ id: "t1", content: "Plan", status: "completed", priority: "high" }] },
      [{ id: "t1", content: "Plan", status: "completed" }],
    ],
    [
      "Cursor updateTodos",
      "updateTodos",
      { merge: true, todos: [{ id: "1", content: "Auth", status: "pending" }] },
      [{ id: "1", content: "Auth", status: "pending" }],
    ],
    [
      "Codex plan items",
      "todo_list",
      { todos: [{ content: "Patch", status: "completed" }] },
      [{ content: "Patch", status: "completed" }],
    ],
    [
      "Codex update_plan",
      "update_plan",
      { plan: [{ step: "Inspect", status: "in_progress" }] },
      [{ content: "Inspect", status: "in_progress" }],
    ],
    [
      "Grok todo_write",
      "todo_write",
      { todos: [{ id: "2", content: "Grok", status: "pending" }] },
      [{ id: "2", content: "Grok", status: "pending" }],
    ],
    [
      "Pi todo extension",
      "todo",
      { todos: [{ text: "Pi", completed: false }] },
      [{ content: "Pi", status: "pending" }],
    ],
  ])("stamps %s", (_label, toolName, toolArgs, items) => {
    const [part] = projectParts([
      { type: "tool-invocation", toolName, toolUseId: "call", toolState: "success", toolArgs },
    ]);
    expect(part!.todoSnapshot).toEqual({ items });
  });

  test("reads the list from output that moves behind a detail reference", () => {
    const [part] = projectParts([
      {
        type: "tool-invocation",
        toolName: "todoread",
        toolState: "success",
        toolArgs: {},
        toolOutput: JSON.stringify([{ id: "a", content: "From output", status: "pending" }]),
      },
    ]);
    expect(part!.toolOutput).toBeUndefined();
    expect(typeof part!.detailRef).toBe("string");
    expect(part!.todoSnapshot).toEqual({
      items: [{ id: "a", content: "From output", status: "pending" }],
    });
  });

  test("keeps an ACP plan id and a cleared plan", () => {
    const [plan, cleared] = projectParts([
      {
        type: "tool-invocation",
        toolName: "todo_list",
        toolUseId: "acp-plan",
        toolArgs: { planId: "p1", entries: [{ content: "Step", status: "pending" }] },
      },
      {
        type: "tool-invocation",
        toolName: "todo_list",
        toolUseId: "acp-plan-2",
        toolArgs: { planId: "p1", cleared: true },
      },
    ]);
    expect(plan!.todoSnapshot).toEqual({
      planId: "p1",
      items: [{ content: "Step", status: "pending" }],
    });
    expect(cleared!.todoSnapshot).toEqual({ items: [], planId: "p1", cleared: true });
  });

  test("re-bounds a bridge's own snapshot and leaves other tools alone", () => {
    const [stamped, bash, task] = projectParts([
      {
        type: "tool-invocation",
        toolName: "todo_list",
        todoSnapshot: {
          items: [
            { content: "Kept", status: "completed" },
            { content: "Dropped", status: "bogus" },
          ],
        },
      },
      { type: "tool-invocation", toolName: "bash", toolArgs: { todos: [] }, todoSnapshot: {} },
      { type: "tool-invocation", toolName: "TaskCreate", toolArgs: { subject: "x" } },
    ]);
    expect(stamped!.todoSnapshot).toEqual({ items: [{ content: "Kept", status: "completed" }] });
    expect(bash!.todoSnapshot).toBeUndefined();
    expect(task!.todoSnapshot).toBeUndefined();
  });
});

describe("interruption and moderation on projected rows", () => {
  test("keeps a bounded interruption on a status row", () => {
    const [part] = projectParts([
      {
        type: "status",
        content: "Interrupted by user",
        interruption: { source: "user", reason: "stop", via: "terminal", extra: "x" },
      },
    ]);
    expect(part!.interruption).toEqual({ source: "user", reason: "stop", via: "terminal" });
  });

  test("drops a malformed interruption and one on another part type", () => {
    const projected: Record<string, unknown> = { type: "status", interruption: { source: "x" } };
    applyNeutralPartShapes({ ...projected }, projected);
    expect(projected.interruption).toBeUndefined();
    const text: Record<string, unknown> = { type: "text", interruption: { source: "user" } };
    applyNeutralPartShapes({ ...text }, text);
    expect(text.interruption).toBeUndefined();
  });

  test("replaces moderated text with the shared notice", () => {
    const [part] = projectParts([
      {
        type: "text",
        content: "text the provider moderated",
        moderation: { mode: "hide", replacement: "wellbeingPromptHelpline" },
      },
    ]);
    expect(part!.moderation).toEqual({ mode: "hide", replacement: "wellbeingPromptHelpline" });
    expect(String(part!.content)).toStartWith("This reply was hidden by the provider.");
    expect(String(part!.content)).not.toContain("text the provider moderated");
  });

  test("a part without the new fields projects as before", () => {
    const [part] = projectParts([{ type: "text", content: "hello" }]);
    expect(part).toEqual({ type: "text", content: "hello" });
  });
});
