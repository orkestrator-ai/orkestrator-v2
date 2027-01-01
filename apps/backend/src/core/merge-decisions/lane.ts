/**
 * Merges the ready pull requests of one repository one after another, so each
 * decision sees the target branch the merge before it left behind.
 *
 * A turn covers the decision and the merge request, never a test run: a pull
 * request that needs tests first gives its turn back at once.
 */
import { randomUUID } from "node:crypto";

/** Merges that may wait for one repository. More than this is refused, not queued. */
export const MAX_WAITING_MERGES = 50;
/** How long another machine's coordinator waits here for its turn. */
export const LEASE_WAIT_MS = 20_000;
/** How long that turn lasts when the coordinator never gives it back. */
export const LEASE_MS = 90_000;

/** A turn another machine holds, for one pull request at one commit. */
interface Turn {
  merge: string | undefined;
  /** The leases it is held by. The turn ends with the last one. */
  holders: Set<Lease>;
  done(): void;
}

interface Lease {
  id: string;
  /** Absent while it still waits. */
  turn?: Turn;
  end(): void;
}

const mergeKey = (repository: string, merge: string | undefined): string | undefined =>
  merge === undefined ? undefined : `${repository}\0${merge}`.toLowerCase();

export class MergeLanes {
  /** Turns another machine holds, by the environment they are for. */
  private readonly leases = new Map<string, Lease>();

  private readonly lanes = new Map<string, { tail: Promise<void>; waiting: number }>();

  /** Runs `work` once every earlier merge of `repository` ended, however it ended. */
  async run<T>(repository: string, work: () => Promise<T>): Promise<T> {
    const key = repository.toLowerCase();
    const lane = this.lanes.get(key) ?? { tail: Promise.resolve(), waiting: 0 };
    if (lane.waiting >= MAX_WAITING_MERGES) {
      throw new Error("Too many merges are waiting for this repository. Try again later.");
    }
    lane.waiting += 1;
    this.lanes.set(key, lane);
    const turn = lane.tail.then(work);
    lane.tail = turn.then(
      () => undefined,
      () => undefined,
    );
    try {
      return await turn;
    } finally {
      lane.waiting -= 1;
      if (lane.waiting === 0) this.lanes.delete(key);
    }
  }
  /**
   * Takes a turn for a coordinator on another machine, which merges from there
   * and then calls {@link endLease}. Null when no turn came in time. A second
   * request for the same environment replaces the first, whose answer was lost.
   *
   * `merge` names what merges. Several environments of this machine can have the
   * results of one pull request, and each is asked while the coordinator still
   * holds the turn of the one before: they share that turn, which ends once all
   * of them gave it back or lapsed.
   */
  async lease(
    repository: string,
    environmentId: string,
    options: { waitMs?: number; heldMs?: number; merge?: string } = {},
  ): Promise<string | null> {
    this.leases.get(environmentId)?.end();
    const heldMs = options.heldMs ?? LEASE_MS;
    const shared = this.turnOf(repository, options.merge);
    if (shared) return this.join(shared, environmentId, heldMs);
    const begun = Promise.withResolvers<boolean>();
    const done = Promise.withResolvers<void>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const lease: Lease = {
      id: randomUUID(),
      end: () => {
        clearTimeout(timer);
        if (this.leases.get(environmentId) === lease) this.leases.delete(environmentId);
        begun.resolve(false);
        if (lease.turn) this.leave(lease.turn, lease);
      },
    };
    this.leases.set(environmentId, lease);
    timer = setTimeout(lease.end, options.waitMs ?? LEASE_WAIT_MS);
    this.run(repository, async () => {
      if (this.leases.get(environmentId) !== lease) return;
      clearTimeout(timer);
      timer = setTimeout(lease.end, heldMs);
      lease.turn = {
        merge: mergeKey(repository, options.merge),
        holders: new Set([lease]),
        done: done.resolve,
      };
      begun.resolve(true);
      await done.promise;
    }).catch((error: unknown) => {
      begun.reject(error);
      lease.end();
    });
    return (await begun.promise) ? lease.id : null;
  }

  private turnOf(repository: string, merge: string | undefined): Turn | undefined {
    const key = mergeKey(repository, merge);
    if (key === undefined) return undefined;
    return [...this.leases.values()].find((lease) => lease.turn?.merge === key)?.turn;
  }

  private join(turn: Turn, environmentId: string, heldMs: number): string {
    const lease: Lease = {
      id: randomUUID(),
      turn,
      end: () => {
        clearTimeout(timer);
        if (this.leases.get(environmentId) === lease) this.leases.delete(environmentId);
        this.leave(turn, lease);
      },
    };
    const timer = setTimeout(lease.end, heldMs);
    turn.holders.add(lease);
    this.leases.set(environmentId, lease);
    return lease.id;
  }

  private leave(turn: Turn, lease: Lease): void {
    turn.holders.delete(lease);
    if (turn.holders.size === 0) turn.done();
  }

  /** Gives a leased turn back; false when it is unknown or lapsed already. */
  endLease(environmentId: string, id: string): boolean {
    const lease = this.leases.get(environmentId);
    if (lease?.id !== id) return false;
    lease.end();
    return true;
  }

  /** Ends every leased turn and its timer. */
  stop(): void {
    for (const lease of [...this.leases.values()]) lease.end();
  }
}
