import { createHash } from "node:crypto";

import { isTicketNumber, TICKET_SYNC_FEATURES } from "@orkestrator/protocol/ticket-sync";

import { controllerHasFeature, type KanbanSyncStore } from "./kanban-sync.js";
import type { KanbanTask } from "./shared.js";

/** One sequence per local project, independent of card order and sync revisions. */
export interface TicketSequence {
  projectId: string;
  stub: string;
  last: number;
}

function projectStub(name: string): string {
  const word =
    name
      .normalize("NFKD")
      .replace(/\p{M}/gu, "")
      .toLowerCase()
      .match(/[a-z][a-z0-9]*/)?.[0] ?? "task";
  return word.length > 6 ? word.slice(0, 3) : word;
}

function freeStub(sequences: readonly TicketSequence[], base: string): string {
  let stub = base;
  for (let suffix = 2; sequences.some((entry) => entry.stub === stub); suffix++) {
    stub = base + suffix;
  }
  return stub;
}

export function nextTicketNumber(
  sequences: TicketSequence[],
  projectId: string,
  projectName: () => string,
): string {
  let sequence = sequences.find((entry) => entry.projectId === projectId);
  if (!sequence) {
    sequence = { projectId, stub: freeStub(sequences, projectStub(projectName())), last: 0 };
    sequences.push(sequence);
  }
  if (
    !Number.isSafeInteger(sequence.last) ||
    sequence.last < 0 ||
    sequence.last >= Number.MAX_SAFE_INTEGER
  ) {
    throw new Error("Invalid Kanban ticket counter");
  }
  sequence.last++;
  return `${sequence.stub}-${sequence.last}`;
}

/** No vowels, so a reference never spells a word. */
const TEMPORARY_LETTERS = "bcdfghjklmnpqrstvwxz";

/**
 * What a leaf shows for a ticket its command node has not numbered:
 * `temp-` and letters, where a number always ends in digits. It comes from
 * the ticket's id, so it needs no counter; one the board already shows is
 * made longer.
 */
export function temporaryTicketNumber(ticketId: string, taken: ReadonlySet<string>): string {
  const letters = [...createHash("sha256").update(ticketId).digest()]
    .map((byte) => TEMPORARY_LETTERS[byte % TEMPORARY_LETTERS.length])
    .join("");
  let length = 6;
  while (length < letters.length && taken.has(`temp-${letters.slice(0, length)}`)) length++;
  return `temp-${letters.slice(0, length)}`;
}

/** Whether a command node that shares its numbers syncs this project: they are the project's. */
export function numberedByCommandNode(store: KanbanSyncStore, projectId: string): boolean {
  return Object.values(store.replicas).some(
    (link) =>
      link.projectId === projectId &&
      controllerHasFeature(store, link.controllerId, TICKET_SYNC_FEATURES.ticketNumbers),
  );
}

/**
 * Keeps the project's own counter past every number its board shows, also
 * those a command node gave, so the next number given here (after the command
 * node detached, or by a previous release after a rollback) is a new one. It
 * goes on with the board's stub unless another project here has it.
 */
function reserveShownNumbers(
  sequences: TicketSequence[],
  projectId: string,
  rows: readonly KanbanTask[],
  projectName: () => string,
): void {
  const highest = new Map<string, number>();
  for (const { ticketNumber } of rows) {
    if (!isTicketNumber(ticketNumber)) continue;
    const at = ticketNumber.lastIndexOf("-");
    const stub = ticketNumber.slice(0, at);
    highest.set(stub, Math.max(highest.get(stub) ?? 0, Number(ticketNumber.slice(at + 1))));
  }
  if (!highest.size) return;
  let sequence = sequences.find((entry) => entry.projectId === projectId);
  if (!sequence || !highest.has(sequence.stub)) {
    const shown = [...highest.keys()].find((stub) =>
      sequences.every((entry) => entry === sequence || entry.stub !== stub),
    );
    if (!sequence) {
      const stub = shown ?? freeStub(sequences, projectStub(projectName()));
      sequence = { projectId, stub, last: 0 };
      sequences.push(sequence);
    } else if (shown) {
      sequence.stub = shown;
      sequence.last = 0;
    }
  }
  const shown = highest.get(sequence.stub) ?? 0;
  if (shown > sequence.last) sequence.last = shown;
}

/**
 * Gives every ticket of one project the number it should show, in place, and
 * answers whether any changed. Safe to repeat: a settled board does not change.
 *
 * - Synced from a command node that shares its numbers: a copy shows the
 *   number the command node gave it. Every other ticket shows a temporary
 *   reference, never a number that may be another ticket's there. When two
 *   command nodes gave one number, the ticket already showing it keeps it.
 * - Otherwise the board numbers its own tickets: those without a number, and,
 *   once no command node syncs the project, those left with a temporary one.
 */
export function settleTicketNumbers(input: {
  /** Rows of any project; only `projectId`'s are read. */
  tasks: readonly KanbanTask[];
  projectId: string;
  store: KanbanSyncStore;
  sequences: TicketSequence[];
  projectName: () => string;
}): boolean {
  const { projectId, store, sequences, projectName } = input;
  const rows = input.tasks.filter((task) => task.projectId === projectId);
  let changed = false;
  const show = (task: KanbanTask, number: string) => {
    // This board's own leaves read the change as any other: by its sequence.
    if (task.ticketNumber && task.sync && !task.sync.replica) {
      task.sync = { ...task.sync, seq: store.nextSeq };
      store.nextSeq += 1;
    }
    task.ticketNumber = number;
    changed = true;
  };
  if (numberedByCommandNode(store, projectId)) {
    const taken = new Set<string>();
    const given = (task: KanbanTask) => task.sync?.replica?.ticketNumber;
    const unsettled = rows.filter((task) => {
      const number = given(task);
      if (!number || number !== task.ticketNumber || taken.has(number)) return true;
      taken.add(number);
      return false;
    });
    const unnumbered = unsettled.filter((task) => {
      const number = given(task);
      if (!number || taken.has(number)) return true;
      taken.add(number);
      show(task, number);
      return false;
    });
    const temporary = unnumbered.filter((task) => {
      const shown = task.ticketNumber;
      if (!shown || isTicketNumber(shown) || taken.has(shown)) return true;
      taken.add(shown);
      return false;
    });
    for (const task of temporary) {
      const reference = temporaryTicketNumber(task.id, taken);
      taken.add(reference);
      show(task, reference);
    }
    reserveShownNumbers(sequences, projectId, rows, projectName);
    return changed;
  }
  const synced = Object.values(store.replicas).some((link) => link.projectId === projectId);
  const unnumbered = rows.filter(
    (task) => !task.ticketNumber || (!synced && !isTicketNumber(task.ticketNumber)),
  );
  if (!unnumbered.length) return false;
  reserveShownNumbers(sequences, projectId, rows, projectName);
  for (const task of unnumbered) show(task, nextTicketNumber(sequences, projectId, projectName));
  return changed;
}
