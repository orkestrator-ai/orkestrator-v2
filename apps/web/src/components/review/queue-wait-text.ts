/**
 * What a waiting command waits for, in plain words: what is missing, who holds
 * it and since when, and when it starts by itself. The facts come from the
 * machine's test queue; nothing here decides anything.
 */
import type {
  ReviewValidationQueueWait,
  ReviewValidationResult,
} from "@orkestrator/protocol/review-workflow";

/** Holders named before the rest is only counted. */
const NAMED_HOLDERS = 3;

const plural = (count: number, one: string): string => `${count} ${one}${count === 1 ? "" : "s"}`;

function gigabytes(mib: number): string {
  return `${(mib / 1024).toLocaleString("en-US", { maximumFractionDigits: 1 })} GB`;
}

/** The time of day, with the date when it is not today. */
export function clockText(at: number, now: number): string {
  const date = new Date(at);
  const time = date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return date.toDateString() === new Date(now).toDateString()
    ? time
    : `${date.toLocaleDateString([], { month: "short", day: "numeric" })}, ${time}`;
}

function missing(wait: ReviewValidationQueueWait): string {
  switch (wait.kind) {
    case "slots":
      return `Waits for room on this machine: ${wait.usedWorkers} of ${plural(wait.totalWorkers, "test slot")} are taken and it needs ${wait.neededWorkers === 1 ? "one" : wait.neededWorkers}.`;
    case "memory":
      return `Waits for memory: ${gigabytes(wait.usedMemoryMiB)} of ${gigabytes(wait.totalMemoryMiB)} is taken and it needs ${gigabytes(wait.neededMemoryMiB)}.`;
    case "resource":
      return "Waits for something only one command can use at a time.";
    case "turn":
      return "Waits for its turn: another command goes first.";
  }
}

function holding(wait: ReviewValidationQueueWait, now: number): string | undefined {
  if (wait.holders.length === 0) return undefined;
  const named = wait.holders.slice(0, NAMED_HOLDERS);
  const others = wait.holders.length - named.length + (wait.otherHolders ?? 0);
  const parts = named.map(
    (holder) =>
      `${holder.name} (${plural(holder.workers, "slot")}, since ${clockText(holder.since, now)})`,
  );
  if (others > 0) parts.push(`${others} more`);
  return `Held by ${parts.join(", ")}.`;
}

function starting(wait: ReviewValidationQueueWait, now: number): string | undefined {
  // A lock another command holds is never taken from it.
  if (wait.kind === "resource") return undefined;
  if (wait.startsWhenRoom) {
    return "It starts by itself as soon as the processor and memory really have room.";
  }
  return wait.startsItselfAt === undefined
    ? undefined
    : `If the processor and memory have room, it starts by itself at ${clockText(wait.startsItselfAt, now)}.`;
}

/** Undefined for a command that waits for nothing the queue described. */
export function queueWaitLines(result: ReviewValidationResult, now: number): string[] | undefined {
  const wait = result.status === "queued" ? result.queueWait : undefined;
  if (!wait) return undefined;
  return [missing(wait), holding(wait, now), starting(wait, now)].filter(
    (line): line is string => line !== undefined,
  );
}
