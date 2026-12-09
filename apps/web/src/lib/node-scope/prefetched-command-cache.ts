/**
 * Short-lived answers for reads the backend already batched, one cache per
 * node scope (`NodeScope.prefetched`).
 *
 * Scoped reconciliation asks the backend for the snapshots its change list
 * implies, then runs the ordinary refetch handlers. Priming those answers here
 * lets each handler keep calling the same command it always did while the
 * round trips collapse into one batch.
 *
 * The entries are a cache in front of a node's command surface, so their
 * lifetime is deliberately narrow. Anything that could have changed the
 * resource behind a primed snapshot must drop it rather than let a stale
 * batch-time value answer a later read: a mutation invalidates the whole map,
 * and every entry expires on its own shortly after the batch that produced it.
 */

import { isNodeReadCommand } from "@orkestrator/protocol/command-nodes";

interface PrefetchedEntry {
  value: unknown;
  expiresAt: number;
}

/**
 * How long a primed snapshot may answer a read.
 *
 * Sized for one reconciliation pass, not for reuse: delivery for a full
 * manifest page is bounded by its handlers, and anything slower should pay a
 * fresh read rather than serve a value the backend may already have replaced.
 */
export const PREFETCHED_COMMAND_RESPONSE_TTL_MS = 10_000;

function prefetchKey(command: string, args: Record<string, unknown> | undefined): string {
  return `${command}\0${JSON.stringify(args ?? {})}`;
}

/**
 * One cache per node scope. Identical reads on two nodes are different
 * answers, so every `NodeScope` owns its own instance and drops it on
 * dispose; nothing here is keyed by anything but the command and its
 * arguments, which is only safe inside one node.
 */
export class PrefetchedCommandCache {
  private readonly entries = new Map<string, PrefetchedEntry>();

  prime(
    entries: ReadonlyArray<{ command: string; args: Record<string, unknown>; snapshot: unknown }>,
    options: { ttlMs?: number } = {},
  ): () => void {
    const expiresAt = Date.now() + (options.ttlMs ?? PREFETCHED_COMMAND_RESPONSE_TTL_MS);
    const keys = entries.map((entry) => prefetchKey(entry.command, entry.args));
    entries.forEach((entry, index) => {
      this.entries.set(keys[index]!, { value: entry.snapshot, expiresAt });
    });
    return () => {
      for (const key of keys) this.entries.delete(key);
    };
  }

  read(
    command: string,
    args: Record<string, unknown> | undefined,
  ): { found: boolean; value?: unknown } {
    const key = prefetchKey(command, args);
    const entry = this.entries.get(key);
    if (!entry) return { found: false };
    if (entry.expiresAt <= Date.now()) {
      this.entries.delete(key);
      return { found: false };
    }
    return { found: true, value: structuredClone(entry.value) };
  }

  /** A mutation invalidates every snapshot that could predate it. */
  noteInvocation(command: string): void {
    if (this.entries.size === 0) return;
    if (isNodeReadCommand(command)) return;
    this.entries.clear();
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}
