/**
 * The normalised todo list every provider's whole-list todo tool is read
 * into. Payloads below mirror what each bridge writes on its tool part.
 */
import { describe, expect, test } from "bun:test";
import {
  MAX_TODO_CONTENT_CHARS,
  MAX_TODO_SNAPSHOT_ITEMS,
  isTodoListTool,
  parseTodoListSnapshot,
  parseTodoSnapshotStatus,
  todoItemsFromOutput,
  todoItemsFromToolCall,
  todoListSnapshotFromToolCall,
} from "./task-list.js";

describe("todoListSnapshotFromToolCall", () => {
  test("Claude TodoWrite", () => {
    expect(
      todoListSnapshotFromToolCall("TodoWrite", {
        todos: [
          { content: "Read the spec", status: "completed", activeForm: "Reading the spec" },
          { content: "Write the code", status: "in_progress", activeForm: "Writing the code" },
          { content: "Ship it", status: "pending", activeForm: "Shipping it" },
        ],
      }),
    ).toEqual({
      items: [
        { content: "Read the spec", status: "completed" },
        { content: "Write the code", status: "in_progress" },
        { content: "Ship it", status: "pending" },
      ],
    });
  });

  test("OpenCode todowrite keeps ids and maps cancelled", () => {
    expect(
      todoListSnapshotFromToolCall("todowrite", {
        todos: [
          { id: "a1", content: "Plan", status: "completed", priority: "high" },
          { id: "a2", content: "Drop this", status: "cancelled", priority: "low" },
        ],
      }),
    ).toEqual({
      items: [
        { id: "a1", content: "Plan", status: "completed" },
        { id: "a2", content: "Drop this", status: "cancelled" },
      ],
    });
  });

  test("OpenCode todoread reads its JSON output", () => {
    expect(
      todoListSnapshotFromToolCall(
        "todoread",
        {},
        JSON.stringify([{ id: "1", content: "Only one", status: "pending" }]),
      ),
    ).toEqual({ items: [{ id: "1", content: "Only one", status: "pending" }] });
  });

  test("Cursor updateTodos", () => {
    expect(
      todoListSnapshotFromToolCall("updateTodos", {
        merge: true,
        todos: [
          { id: "1", content: "Set up", status: "completed" },
          { id: "2", content: "Add auth", status: "in_progress" },
        ],
      }),
    ).toEqual({
      items: [
        { id: "1", content: "Set up", status: "completed" },
        { id: "2", content: "Add auth", status: "in_progress" },
      ],
    });
  });

  test("Codex plan items (todo_list) and update_plan", () => {
    expect(
      todoListSnapshotFromToolCall("todo_list", {
        todos: [
          { content: "Inspect", status: "completed" },
          { content: "Patch", status: "pending" },
        ],
      })?.items.map((item) => item.status),
    ).toEqual(["completed", "pending"]);
    expect(
      todoListSnapshotFromToolCall("update_plan", {
        explanation: "Narrowed scope",
        plan: [
          { step: "Inspect the parser", status: "completed" },
          { step: "Patch the parser", status: "in_progress" },
        ],
      }),
    ).toEqual({
      items: [
        { content: "Inspect the parser", status: "completed" },
        { content: "Patch the parser", status: "in_progress" },
      ],
    });
  });

  test("ACP and Grok plan entries, with a plan id", () => {
    expect(
      todoListSnapshotFromToolCall("todo_list", {
        planId: "plan-7",
        entries: [
          { content: "Look around", priority: "high", status: "completed" },
          { content: "Change it", priority: "medium", status: "in_progress" },
        ],
      }),
    ).toEqual({
      planId: "plan-7",
      items: [
        { content: "Look around", status: "completed" },
        { content: "Change it", status: "in_progress" },
      ],
    });
    expect(
      todoListSnapshotFromToolCall("todo_list", {
        plan: { id: "plan-8", entries: [{ content: "v2 entry", status: "pending" }] },
      }),
    ).toEqual({ planId: "plan-8", items: [{ content: "v2 entry", status: "pending" }] });
    expect(
      todoListSnapshotFromToolCall("todo_write", {
        todos: [{ id: "1", content: "Grok item", status: "in_progress" }],
      }),
    ).toEqual({ items: [{ id: "1", content: "Grok item", status: "in_progress" }] });
  });

  test("a removed plan is a cleared list, an empty list is empty", () => {
    expect(todoListSnapshotFromToolCall("todo_list", { planId: "p", cleared: true })).toEqual({
      items: [],
      planId: "p",
      cleared: true,
    });
    expect(todoListSnapshotFromToolCall("todo_list", { planRemoved: true })).toEqual({
      items: [],
      cleared: true,
    });
    expect(todoListSnapshotFromToolCall("todo_list", { todos: [], merge: false })).toEqual({
      items: [],
    });
  });

  test("Pi todo extensions, including completed flags", () => {
    expect(
      todoListSnapshotFromToolCall("todo", {
        todos: [
          { text: "Pi item", completed: true },
          { title: "Other", status: "done" },
        ],
      }),
    ).toEqual({
      items: [
        { content: "Pi item", status: "completed" },
        { content: "Other", status: "completed" },
      ],
    });
  });

  test("ignores task tools, other tools and unreadable lists", () => {
    expect(todoListSnapshotFromToolCall("TaskCreate", { subject: "x" })).toBeUndefined();
    expect(todoListSnapshotFromToolCall("Read", { todos: [] })).toBeUndefined();
    expect(todoListSnapshotFromToolCall(undefined, { todos: [] })).toBeUndefined();
    expect(todoListSnapshotFromToolCall("TodoWrite", { todos: [{ status: "x" }] })).toBeUndefined();
    expect(todoListSnapshotFromToolCall("TodoWrite", {}, "not json")).toBeUndefined();
  });

  test("bounds items and text", () => {
    const todos = Array.from({ length: MAX_TODO_SNAPSHOT_ITEMS + 5 }, (_, index) => ({
      content: index === 0 ? "x".repeat(MAX_TODO_CONTENT_CHARS + 50) : `Item ${index}`,
      status: "pending",
      id: index === 1 ? "i".repeat(500) : String(index),
    }));
    const snapshot = todoListSnapshotFromToolCall("TodoWrite", { todos })!;
    expect(snapshot.items).toHaveLength(MAX_TODO_SNAPSHOT_ITEMS);
    expect(snapshot.truncated).toBe(5);
    expect(snapshot.items[0]!.content).toHaveLength(MAX_TODO_CONTENT_CHARS);
    expect(snapshot.items[0]!.content.endsWith("…")).toBe(true);
    // An oversized id is dropped, not cut.
    expect(snapshot.items[1]!.id).toBeUndefined();
  });
});

describe("parseTodoListSnapshot", () => {
  test("re-validates a snapshot from outside", () => {
    expect(
      parseTodoListSnapshot({
        items: [
          { id: "1", content: "Kept", status: "pending" },
          { content: "", status: "pending" },
          { content: "Bad status", status: "nope" },
        ],
        planId: "p",
        truncated: 2,
      }),
    ).toEqual({
      items: [{ id: "1", content: "Kept", status: "pending" }],
      planId: "p",
      truncated: 2,
    });
    expect(parseTodoListSnapshot({ items: [], cleared: true })).toEqual({
      items: [],
      cleared: true,
    });
    expect(parseTodoListSnapshot({ items: "no" })).toBeUndefined();
    expect(parseTodoListSnapshot(null)).toBeUndefined();
  });
});

describe("per-call parser", () => {
  test("folds ids into text and reads task tool args", () => {
    expect(
      todoItemsFromToolCall("todo_write", {
        todos: [{ id: "1", content: "Set up", status: "completed" }],
      }),
    ).toEqual([{ content: "#1 Set up", status: "completed" }]);
    expect(todoItemsFromToolCall("TaskUpdate", { taskId: "4", status: "deleted" })).toEqual([
      { content: "Task #4", status: "cancelled" },
    ]);
    expect(
      todoItemsFromOutput(JSON.stringify({ newTodos: [{ content: "A", status: "todo" }] })),
    ).toEqual([{ content: "A", status: "pending" }]);
  });

  test("recognises whole-list todo tools only", () => {
    for (const name of [
      "TodoWrite",
      "todowrite",
      "todo_list",
      "updateTodos",
      "update_plan",
      "todo",
    ]) {
      expect(isTodoListTool(name)).toBe(true);
    }
    for (const name of ["TaskCreate", "plan", "Read", "", undefined]) {
      expect(isTodoListTool(name)).toBe(false);
    }
  });

  test("status aliases", () => {
    expect(parseTodoSnapshotStatus("In Progress")).toBe("in_progress");
    expect(parseTodoSnapshotStatus("canceled")).toBe("cancelled");
    expect(parseTodoSnapshotStatus("inProgress")).toBe("in_progress");
    expect(parseTodoSnapshotStatus("active")).toBe("in_progress");
    expect(parseTodoSnapshotStatus("weird")).toBeUndefined();
  });
});
