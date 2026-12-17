import { describe, expect, test } from "bun:test";
import { nextTicketNumber, type TicketSequence } from "./kanban-numbers.js";

function first(name: string, sequences: TicketSequence[] = []): string {
  return nextTicketNumber(sequences, `project-${sequences.length}`, () => name);
}

describe("nextTicketNumber", () => {
  test("derives the stub from the name's first Latin word", () => {
    expect(first("Orkestrator")).toBe("ork-1");
    expect(first("api gateway")).toBe("api-1");
    expect(first("Ángela")).toBe("angela-1");
    expect(first("  web2 client")).toBe("web2-1");
    expect(first("123 Shop")).toBe("shop-1");
  });

  test("falls back to task when the name has no Latin word", () => {
    expect(first("")).toBe("task-1");
    expect(first("2026")).toBe("task-1");
    expect(first("東京")).toBe("task-1");
    expect(first("— !!")).toBe("task-1");
  });

  test("suffixes a stub another project holds until it is free", () => {
    const sequences: TicketSequence[] = [
      { projectId: "a", stub: "ork", last: 3 },
      { projectId: "b", stub: "ork2", last: 1 },
    ];
    expect(nextTicketNumber(sequences, "c", () => "Orkestrator")).toBe("ork3-1");
    // A project whose own name derives an already suffixed stub is suffixed too.
    expect(nextTicketNumber(sequences, "d", () => "ork2")).toBe("ork22-1");
    expect(sequences.map((sequence) => sequence.stub)).toEqual(["ork", "ork2", "ork3", "ork22"]);
  });

  test("continues a project's own sequence without reading its name again", () => {
    const sequences: TicketSequence[] = [{ projectId: "a", stub: "ork", last: 41 }];
    let reads = 0;
    const name = () => {
      reads += 1;
      return "Renamed";
    };
    expect(nextTicketNumber(sequences, "a", name)).toBe("ork-42");
    expect(nextTicketNumber(sequences, "a", name)).toBe("ork-43");
    expect(reads).toBe(0);
    expect(sequences).toEqual([{ projectId: "a", stub: "ork", last: 43 }]);
  });

  test("refuses a corrupt or exhausted counter without changing it", () => {
    for (const last of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER, "7" as unknown as number]) {
      const sequences: TicketSequence[] = [{ projectId: "a", stub: "ork", last }];
      expect(() => nextTicketNumber(sequences, "a", () => "ork")).toThrow(
        "Invalid Kanban ticket counter",
      );
      expect(sequences[0]!.last).toBe(last);
    }
  });
});
