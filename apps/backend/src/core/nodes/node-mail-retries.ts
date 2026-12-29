import type { BackendId } from "@orkestrator/protocol/federation";
import { createLogger, formatLogError, logErrorKind } from "@orkestrator/protocol/logger";

import { MAX_OUTBOX_ITEMS, type OutboxItem } from "./node-mail.js";

const log = createLogger("nodes");

const NOTICE_RETRY_BASE_MS = 5_000;
const NOTICE_RETRY_MAX_MS = 60 * 60_000;
/** As long as a switch is news: `mailAutoSwitchNotice` drops an older one too. */
const NOTICE_RETRY_FOR_MS = 24 * 60 * 60_000;
/**
 * Records kept per node. One read covers at most 1,000 items, and `retain` drops
 * the rest as it goes, so only a leaf that numbers its items out of order gets here.
 */
export const MAX_NODE_RECORDS = 2 * MAX_OUTBOX_ITEMS;
/** Kinds of error one item logs at once; any further kind waits for the count. */
const MAX_LOGGED_KINDS = 8;

type ItemIdentity = Pick<OutboxItem, "seq" | "requestId" | "createdAt">;

/**
 * Failures of one thing that repeat. Not `log.throttled`: retries here are up
 * to an hour apart, so each would fall in a new window and be written.
 */
class RepeatedFailure {
  count = 0;
  private readonly kinds = new Set<string>();

  /** Count one. True when it is worth a line: a new kind of error, or the 1st, 2nd, 4th, 8th... */
  add(error: unknown): boolean {
    this.count += 1;
    const kind = logErrorKind(error);
    const isNew = !this.kinds.has(kind) && this.kinds.size < MAX_LOGGED_KINDS;
    if (isNew) this.kinds.add(kind);
    return isNew || Number.isInteger(Math.log2(this.count));
  }
}

interface ItemRecord {
  requestId: string;
  createdAt: string;
  delivery: RepeatedFailure;
  handBack: RepeatedFailure;
  /** Notices only. */
  firstFailedAt?: number;
  retryAt?: number;
  settled?: true;
  refusedBy?: Set<string>;
}

/**
 * What the command node remembers of the items it could not deliver from its
 * leaves' outboxes: how often each failed, so the log holds a few lines per
 * item however often it is retried, and when an account-switch notice is due
 * again. In memory: a restart tries everything afresh.
 *
 * Only account-switch notices are spaced out and given up. Every other item is
 * mail or a notice somebody may be waiting for, and is tried on each read.
 */
export class NodeMailRetries {
  private readonly nodes = new Map<BackendId, Map<number, ItemRecord>>();

  constructor(private readonly now: () => number = Date.now) {}

  private find(nodeId: BackendId, item: ItemIdentity): ItemRecord | undefined {
    const record = this.nodes.get(nodeId)?.get(item.seq);
    // A leaf that lost its outbox numbers its items from 1 again.
    return record?.requestId === item.requestId && record.createdAt === item.createdAt
      ? record
      : undefined;
  }

  private open(nodeId: BackendId, item: ItemIdentity): ItemRecord {
    const known = this.find(nodeId, item);
    if (known) return known;
    const records = this.nodes.get(nodeId) ?? new Map<number, ItemRecord>();
    this.nodes.set(nodeId, records);
    records.delete(item.seq);
    if (records.size >= MAX_NODE_RECORDS) records.delete(records.keys().next().value!);
    const record: ItemRecord = {
      requestId: item.requestId,
      createdAt: item.createdAt,
      delivery: new RepeatedFailure(),
      handBack: new RepeatedFailure(),
    };
    records.set(item.seq, record);
    return record;
  }

  /** An item could not be delivered and stays in the leaf's outbox. */
  failed(nodeId: BackendId, item: ItemIdentity, error: unknown): void {
    const { delivery } = this.open(nodeId, item);
    if (!delivery.add(error)) return;
    log.warn("mail.delivery-deferred", {
      nodeId,
      seq: item.seq,
      failures: delivery.count,
      error: formatLogError(error, { message: false }),
    });
  }

  /** The leaf would not take an item back. */
  handBackFailed(nodeId: BackendId, item: ItemIdentity, error: unknown): void {
    const { handBack } = this.open(nodeId, item);
    if (!handBack.add(error)) return;
    log.warn("mail.return-deferred", {
      nodeId,
      seq: item.seq,
      failures: handBack.count,
      error: formatLogError(error),
    });
  }

  /** An account-switch notice could not be delivered: when to try it again, or null to give up. */
  noticeFailed(nodeId: BackendId, item: ItemIdentity, error: unknown): number | null {
    const now = this.now();
    const record = this.open(nodeId, item);
    record.firstFailedAt ??= now;
    if (now - record.firstFailedAt >= NOTICE_RETRY_FOR_MS) {
      log.warn("mail.notice-given-up", {
        nodeId,
        seq: item.seq,
        failures: record.delivery.count + 1,
        error: formatLogError(error, { message: false }),
      });
      return null;
    }
    this.failed(nodeId, item, error);
    record.retryAt =
      now + Math.min(NOTICE_RETRY_MAX_MS, NOTICE_RETRY_BASE_MS * 2 ** (record.delivery.count - 1));
    return record.retryAt;
  }

  /** When a notice that failed may be tried again, while that is still to come. */
  noticeWaitsUntil(nodeId: BackendId, item: ItemIdentity): number | null {
    const retryAt = this.find(nodeId, item)?.retryAt;
    return retryAt !== undefined && retryAt > this.now() ? retryAt : null;
  }

  /**
   * The coordinators that refused this notice for good, for its delivery to add
   * to: while another one is retried, these are not asked again.
   */
  noticeRefusedBy(nodeId: BackendId, item: ItemIdentity): Set<string> {
    return (this.open(nodeId, item).refusedBy ??= new Set());
  }

  /**
   * This notice needs nothing more here. A leaf offers it again when the
   * acknowledgement was lost, or when it understands only `upTo` and an earlier
   * item still waits; it is then acknowledged again, not delivered again.
   */
  noticeSettled(nodeId: BackendId, item: ItemIdentity): void {
    this.open(nodeId, item).settled = true;
  }

  isSettled(nodeId: BackendId, item: ItemIdentity): boolean {
    return this.find(nodeId, item)?.settled === true;
  }

  /**
   * The node's outbox was read from after `after` up to `through`, and held only
   * these items there. Called before they are tried, so the records of items the
   * leaf has dropped never take the room of one that still waits.
   */
  retain(
    nodeId: BackendId,
    outstanding: ReadonlySet<number>,
    { after, through }: { after: number; through: number },
  ): void {
    const records = this.nodes.get(nodeId);
    if (!records) return;
    for (const seq of Array.from(records.keys()))
      if (seq > after && seq <= through && !outstanding.has(seq)) records.delete(seq);
    if (records.size === 0) this.nodes.delete(nodeId);
  }

  clear(): void {
    this.nodes.clear();
  }
}
