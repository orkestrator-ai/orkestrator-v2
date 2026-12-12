import { describe, expect, test } from "bun:test";
import {
  KANBAN_LIST_CRITERION_CHARS,
  KANBAN_LIST_EXCERPT_CHARS,
  kanbanExcerpt,
  kanbanTaskListRow,
} from "./kanban-list-row";

describe("kanban board rows without bodies", () => {
  test("keep what a card shows and drop the body", () => {
    const task = {
      id: "t1",
      title: "Ticket",
      description: "d".repeat(5_000),
      acceptanceCriteria: "- one",
      status: "backlog",
      labels: ["ui"],
      comments: [{ id: "c1" }, { id: "c2" }],
      sections: {
        summary: "s".repeat(1_000),
        context: "short",
        decisions: "x".repeat(1_000),
        notes: "n",
        acceptanceCriteria: [
          {
            id: "ac-1",
            text: "t".repeat(500),
            check: {
              status: "passed" as const,
              evidence: "e".repeat(500),
              checkedAt: "2026-12-12T00:00:00.000Z",
              source: "verify" as const,
            },
          },
        ],
        delivery: { policy: "open-pr" as const },
      },
    };
    const row = kanbanTaskListRow(task);
    expect(row).toMatchObject({
      id: "t1",
      title: "Ticket",
      status: "backlog",
      labels: ["ui"],
      description: "",
      acceptanceCriteria: "",
      comments: [],
      commentCount: 2,
      bodyOmitted: true,
    });
    expect(row.sections.summary).toHaveLength(KANBAN_LIST_EXCERPT_CHARS);
    expect(row.sections.summary!.endsWith("…")).toBe(true);
    // Only the card's blurb, the first of summary, problem and context.
    expect(row.sections).not.toHaveProperty("context");
    expect(row.sections).not.toHaveProperty("decisions");
    expect(row.sections).not.toHaveProperty("notes");
    expect(row.sections.delivery).toEqual({ policy: "open-pr" });
    const criterion = row.sections.acceptanceCriteria![0]!;
    expect(criterion.text).toHaveLength(KANBAN_LIST_CRITERION_CHARS);
    expect(criterion.check?.status).toBe("passed");
    expect(criterion.check?.evidence).toHaveLength(KANBAN_LIST_CRITERION_CHARS);
    // The source is untouched.
    expect(task.description).toHaveLength(5_000);
    expect(task.comments).toHaveLength(2);
  });

  test("the blurb is the first prose section the ticket has", () => {
    const row = kanbanTaskListRow({ sections: { context: "only context", notes: "n" } });
    expect(row.sections).toEqual({ context: "only context" });
    expect(kanbanTaskListRow({}).sections).toEqual({});
  });

  test("an excerpt keeps short text as it is", () => {
    expect(kanbanExcerpt("abc", 3)).toBe("abc");
    expect(kanbanExcerpt("abcd", 3)).toBe("ab…");
  });
});
