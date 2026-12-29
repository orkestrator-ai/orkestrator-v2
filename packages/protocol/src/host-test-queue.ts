/**
 * What a command in the machine's test queue waits for, as facts a view can
 * put into words. The scheduler (`node/host-test-scheduler.ts`) reports it,
 * the validation worker records it on the waiting command, and every value is
 * stable between two looks at an unchanged queue. Browser-safe.
 */
export interface HostTestQueueHolder {
  /** The pipeline or environment, or the worktree's digest when it has no name. */
  name: string;
  workers: number;
  commands: number;
  /** When its oldest running command started (epoch ms). */
  since: number;
}

export interface HostTestQueueWait {
  /** `turn`: there is room, but an earlier request or another project goes first. */
  kind: "slots" | "memory" | "resource" | "turn";
  usedWorkers: number;
  totalWorkers: number;
  /** Fewest slots it starts with. */
  neededWorkers: number;
  usedMemoryMiB: number;
  totalMemoryMiB: number;
  neededMemoryMiB: number;
  /** Who holds what it waits for, the largest first: one entry per name. */
  holders: HostTestQueueHolder[];
  /** Holders beyond the listed ones. */
  otherHolders?: number;
  /** When it may start by itself, if the machine then really has room (epoch ms). */
  startsItselfAt?: number;
  /** It has waited that long, and starts by itself once the machine really has room. */
  startsWhenRoom?: true;
}

/** Self-contained: the validation worker embeds its source. */
export function isHostTestQueueWait(value: unknown): value is HostTestQueueWait {
  const record = (entry: unknown): entry is Record<string, unknown> =>
    typeof entry === "object" && entry !== null && !Array.isArray(entry);
  const uint = (entry: unknown): boolean => Number.isSafeInteger(entry) && (entry as number) >= 0;
  return (
    record(value) &&
    ["slots", "memory", "resource", "turn"].includes(String(value.kind)) &&
    [
      value.usedWorkers,
      value.totalWorkers,
      value.neededWorkers,
      value.usedMemoryMiB,
      value.totalMemoryMiB,
      value.neededMemoryMiB,
    ].every(uint) &&
    Array.isArray(value.holders) &&
    value.holders.length <= 16 &&
    value.holders.every(
      (holder) =>
        record(holder) &&
        typeof holder.name === "string" &&
        holder.name.length > 0 &&
        holder.name.length <= 200 &&
        [holder.workers, holder.commands, holder.since].every(uint),
    ) &&
    [value.otherHolders, value.startsItselfAt].every(
      (entry) => entry === undefined || uint(entry),
    ) &&
    (value.startsWhenRoom === undefined || value.startsWhenRoom === true)
  );
}
