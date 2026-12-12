import type { BackendId } from "@orkestrator/protocol/federation";

/**
 * When the command node's minute pass polls a leaf's outboxes (ticket sync,
 * Linear sync and the mail collect) again (network-bytes 2015).
 *
 * The leaf announces its outboxes on the event stream the read model holds
 * (`node-outbox-ready`, `ticket-sync-outbox-ready`), and that stream resumes
 * from its cursor: while it has stayed open with no fresh open, reconcile frame
 * or revision gap since the last poll, every announcement since then has been
 * delivered or replayed, so a poll would find what the events already
 * triggered. Such a node is polled only every {@link CONTINUOUS_POLL_MS}, as a
 * bound on a leaf that failed to announce.
 *
 * A node is polled at the present minute cadence as soon as its stream is not
 * open or has broken continuity, and when the repositories this node tells the
 * leaf about (the collect's `repositoryHints`) changed.
 */

/** The bound on a quiet, continuously streaming node's polls. */
export const CONTINUOUS_POLL_MS = 5 * 60_000;

interface LastPoll {
  at: number;
  continuity: number | null;
  hints: string;
}

export class NodePollSchedule {
  private readonly last = new Map<BackendId, LastPoll>();

  constructor(
    private readonly options: {
      /** The read model's continuity token for the node's stream, `null` while it is not open. */
      continuity(nodeId: BackendId): number | null;
      now?: () => number;
      /** Test seam for {@link CONTINUOUS_POLL_MS}. */
      continuousMs?: number;
    },
  ) {}

  /** Whether this pass polls the node; a poll it allows is recorded. */
  due(nodeId: BackendId, hints: string): boolean {
    const now = (this.options.now ?? Date.now)();
    const continuity = this.options.continuity(nodeId);
    const last = this.last.get(nodeId);
    const due =
      !last ||
      continuity === null ||
      last.continuity !== continuity ||
      last.hints !== hints ||
      now - last.at >= (this.options.continuousMs ?? CONTINUOUS_POLL_MS);
    if (due) this.last.set(nodeId, { at: now, continuity, hints });
    return due;
  }

  /** Drop what is held for nodes no longer connected. */
  retain(connected: ReadonlySet<BackendId>): void {
    for (const nodeId of Array.from(this.last.keys())) {
      if (!connected.has(nodeId)) this.last.delete(nodeId);
    }
  }
}
