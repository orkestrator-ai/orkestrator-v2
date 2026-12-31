import { describe, expect, test } from "bun:test";
import { isTicketNumber, ticketNumberNote } from "@orkestrator/protocol/ticket-sync";
import {
  nextTicketNumber,
  settleTicketNumbers,
  temporaryTicketNumber,
  type TicketSequence,
} from "./kanban-numbers.js";
import { emptyKanbanSyncStore, replicaLinkKey } from "./kanban-sync.js";
import type { KanbanTask } from "./shared.js";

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

describe("temporaryTicketNumber", () => {
  test("is stable for a ticket, never reads as a number, and is unique on its board", () => {
    const first = temporaryTicketNumber("ticket-1", new Set());
    expect(first).toMatch(/^temp-[bcdfghjklmnpqrstvwxz]{6}$/);
    expect(isTicketNumber(first)).toBe(false);
    expect(ticketNumberNote(first).ticketNumberNote).toContain("Do not quote it");
    expect(ticketNumberNote("ork-1290")).toEqual({});
    expect(temporaryTicketNumber("ticket-1", new Set())).toBe(first);
    const longer = temporaryTicketNumber("ticket-1", new Set([first]));
    expect(longer).toMatch(/^temp-[bcdfghjklmnpqrstvwxz]{7}$/);
    expect(longer.startsWith(first)).toBe(true);
  });
});

describe("settleTicketNumbers", () => {
  /** A copy of `controllerId`'s ticket, which gave it `given`, showing `shown`. */
  const copy = (id: string, controllerId: string, given: string, shown: string) =>
    ({
      id,
      projectId: "p",
      ticketNumber: shown,
      sync: {
        seq: 0,
        revs: {},
        replica: { controllerId, sourceProjectId: "s", seq: 1, revs: {}, ticketNumber: given },
      },
    }) as unknown as KanbanTask;

  function settle(tasks: KanbanTask[], sequences: TicketSequence[] = []) {
    const store = emptyKanbanSyncStore();
    for (const controllerId of ["one", "two"]) {
      store.features[controllerId] = ["ticket-numbers"];
      store.replicas[replicaLinkKey(controllerId, "p")] = {
        controllerId,
        projectId: "p",
        sourceProjectId: "s",
        sourceEpoch: "e",
        cursor: 0,
        appliedAt: "",
      };
    }
    const input = { tasks, projectId: "p", store, sequences, projectName: () => "Orkestrator" };
    const changed = settleTicketNumbers(input);
    // Repeating it changes nothing.
    expect(settleTicketNumbers(input)).toBe(false);
    return { changed, shown: tasks.map((task) => task.ticketNumber), sequences };
  }

  test("two copies that swap numbers end with the ones given", () => {
    const { shown } = settle([
      copy("a", "one", "ork-2", "ork-1"),
      copy("b", "one", "ork-1", "ork-2"),
    ]);
    expect(shown).toEqual(["ork-2", "ork-1"]);
  });

  test("a number two command nodes gave stays with the ticket that shows it", () => {
    const { shown } = settle([
      copy("late", "two", "ork-1", "temp-zzz"),
      copy("first", "one", "ork-1", "ork-1"),
    ]);
    expect(shown).toEqual(["temp-zzz", "ork-1"]);
  });

  test("a number of sixteen digits is kept like any other", () => {
    const sequences: TicketSequence[] = [
      { projectId: "p", stub: "ork", last: 999_999_999_999_999 },
    ];
    const ticketNumber = nextTicketNumber(sequences, "p", () => "Orkestrator");
    expect(ticketNumber).toBe("ork-1000000000000000");
    // On the board that gave it, and on a copy.
    const own = { id: "a", projectId: "p", ticketNumber } as unknown as KanbanTask;
    const store = emptyKanbanSyncStore();
    const input = { tasks: [own], projectId: "p", store, sequences, projectName: () => "" };
    expect(settleTicketNumbers(input)).toBe(false);
    expect(own.ticketNumber).toBe(ticketNumber);
    const { shown, sequences: leaf } = settle([copy("a", "one", ticketNumber, "temp-zzz")]);
    expect(shown).toEqual([ticketNumber]);
    expect(leaf).toEqual([{ projectId: "p", stub: "ork", last: 1_000_000_000_000_000 }]);
  });

  test("the board's own counter passes the numbers it shows and takes their stub", () => {
    const tasks = () => [copy("a", "one", "ork-41", "temp-zzz")];
    expect(settle(tasks()).sequences).toEqual([{ projectId: "p", stub: "ork", last: 41 }]);
    expect(settle(tasks(), [{ projectId: "p", stub: "ork", last: 50 }]).sequences).toEqual([
      { projectId: "p", stub: "ork", last: 50 },
    ]);
    expect(settle(tasks(), [{ projectId: "p", stub: "leaf", last: 7 }]).sequences).toEqual([
      { projectId: "p", stub: "ork", last: 41 },
    ]);
    // Another project here has the stub: each keeps its own.
    const taken = { projectId: "q", stub: "ork", last: 3 };
    expect(
      settle(tasks(), [{ ...taken }, { projectId: "p", stub: "ork2", last: 7 }]).sequences,
    ).toEqual([taken, { projectId: "p", stub: "ork2", last: 7 }]);
  });
});
