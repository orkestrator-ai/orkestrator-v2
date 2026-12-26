/**
 * Merges the ready pull requests of one repository one after another, so each
 * decision sees the target branch the merge before it left behind.
 *
 * A turn covers the decision and the merge request, never a test run: a pull
 * request that needs tests first gives its turn back at once.
 */

/** Merges that may wait for one repository. More than this is refused, not queued. */
export const MAX_WAITING_MERGES = 50;

export class MergeLanes {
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
}
