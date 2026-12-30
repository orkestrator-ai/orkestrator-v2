import { nodeMailClient, type NodeMailApi } from "@orkestrator/protocol/contract/domains/node-mail";
import { AgentMailError, refusedForRoom } from "@orkestrator/protocol/agent-mail";
import type { BackendId } from "@orkestrator/protocol/federation";

import type { MailCollection } from "../coordinator/index.js";
import type { MailAttachmentBatch } from "../mail-attachments.js";
import {
  describeLeafCoordinatorMail,
  describeLeafMail,
  NODE_OUTBOX_READY_EVENT,
  type OutboxItem,
  type HomeReport,
} from "./node-mail.js";
import { linkDomainApi, type EnvelopeLink } from "./node-domain-clients.js";
import { NodeMailRetries } from "./node-mail-retries.js";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";

const log = createLogger("nodes");

/**
 * The command node's side of leaf mail: when a leaf announces mail for this
 * command node (`node-outbox-ready` on its event stream), and on every
 * reconnect, collect it, deliver each item to the right coordinator
 * conversation here, and only then acknowledge it on the leaf. A delivery
 * that fails leaves the item in the leaf's outbox for the next attempt.
 * `NodeMailRetries` bounds what those attempts log, and spaces out and ends
 * those of an account-switch notice, which nobody waits for.
 *
 * The leaf is called through the `node-mail` domain client
 * (`@orkestrator/protocol/contract/domains/node-mail`, plan item 1010).
 */

export interface CollectorLink extends EnvelopeLink {
  readonly connected: boolean;
}

export interface CollectorDeps {
  retryDelayMs?: number;
  /** The clock account-switch notices are retried by. */
  now?: () => number;
  /**
   * File a leaf's project update in Orkestrator's conversation. `refused`
   * means it never will be (its handoff is gone or belongs to a replaced
   * conversation), so the item leaves the outbox; a throw is retried.
   */
  deliverHomeReport?(
    nodeId: BackendId,
    report: HomeReport,
    body: string,
    /** The item's number in the node's outbox. */
    seq: number,
  ): Promise<"delivered" | "refused">;
  selfId(): Promise<BackendId>;
  link(nodeId: BackendId): CollectorLink | null;
  nodeName(nodeId: BackendId): Promise<string>;
  /**
   * Deliver one item to a coordinator mailbox on this node. `toCoordinator`
   * names the conversation when known; otherwise the coordinator of the
   * project with the item's repository identity.
   */
  deliver(input: {
    toCoordinator?: { environmentId: string; tabId: string };
    repositoryHint?: string;
    subject?: string;
    body: string;
    needsUser?: true;
    nodePrefix?: string;
    nodeParent?: { id: string; threadId: string; hopCount: number };
    requestId: string;
    /** The item's number in the node's outbox. */
    seq: number;
    /** Images to fetch from the sender's node before delivering it. */
    attachments?: MailAttachmentBatch;
    /** The agent that sent it, on its node: node mail is authenticated by the link. */
    from: {
      nodeId: string;
      nodeName: string;
      environmentId: string;
      tabId: string;
      environmentName?: string;
      tabName?: string;
      /** The leaf's main coordinator for the project, not an agent. */
      coordinator?: boolean;
    };
  }): Promise<void>;
  /**
   * The node's outbox was read to its end and held only these items, so the
   * records that answer a repeat of any other are no longer needed.
   */
  settleOutbox?(nodeId: BackendId, outstanding: ReadonlySet<number>): Promise<void>;
  /**
   * This node's side of coordinator notices. `declined` hands one back to the
   * leaf's own coordinator: this node has no copy of its repository. A throw
   * leaves it in the leaf's outbox for the next attempt. `refusedBy` holds the
   * coordinators that refused an account-switch notice for good on an earlier
   * attempt, and the delivery adds to it.
   */
  notices?: {
    repositoryHints(): Promise<string[]>;
    deliver(
      item: OutboxItem,
      node: { nodeId: string; name: string },
      refusedBy?: Set<string>,
    ): Promise<"delivered" | "declined" | "deferred">;
  };
}

/** What one collection learned about a node's outbox. */
interface CollectionResult {
  /** Every item was delivered or handed back, across every pass of the run. */
  complete: boolean;
  /** The last pass read the outbox to its end, so every item still in it was seen. */
  drained: boolean;
  /**
   * Senders (`senderKey`) with an item the last pass failed to deliver: the
   * last such item when every failure was only for lack of room in agent mail
   * here, false when one had another cause.
   */
  failedSenders: ReadonlyMap<string, number | false>;
  /** Read again after the node's own retry delay. */
  retry: boolean;
  /** When the first account-switch notice still waiting is due again. */
  noticeDueAt?: number;
}

const NOT_DRAINED: CollectionResult = {
  complete: false,
  drained: false,
  failedSenders: new Map(),
  retry: true,
};

function senderKey(environmentId: string, tabId: string): string {
  return `${environmentId}\0${tabId}`;
}

export class NodeMailCollector {
  private readonly running = new Map<BackendId, Promise<CollectionResult>>();
  private readonly again = new Set<BackendId>();
  private disposed = false;

  private readonly retries = new Map<
    BackendId,
    { timer: ReturnType<typeof setTimeout>; delay: number }
  >();
  private readonly delays = new Map<BackendId, number>();
  private readonly attempts: NodeMailRetries;
  private readonly noticeTimers = new Map<BackendId, ReturnType<typeof setTimeout>>();

  constructor(private readonly deps: CollectorDeps) {
    this.attempts = new NodeMailRetries(deps.now);
  }

  private retry(nodeId: BackendId): void {
    if (this.disposed || this.retries.has(nodeId) || !this.deps.link(nodeId)?.connected) return;
    const delay = Math.min(
      60_000,
      (this.delays.get(nodeId) ?? this.deps.retryDelayMs ?? 1_000) * 2,
    );
    this.delays.set(nodeId, delay);
    const timer = setTimeout(() => {
      this.retries.delete(nodeId);
      void this.collect(nodeId);
    }, delay);
    timer.unref?.();
    this.retries.set(nodeId, { timer, delay });
  }

  /** Read the outbox again when a waiting account-switch notice is due. */
  private retryNoticeAt(nodeId: BackendId, dueAt: number | undefined): void {
    clearTimeout(this.noticeTimers.get(nodeId));
    this.noticeTimers.delete(nodeId);
    if (dueAt === undefined || this.disposed) return;
    const timer = setTimeout(
      () => {
        this.noticeTimers.delete(nodeId);
        void this.collect(nodeId);
      },
      Math.max(0, dueAt - (this.deps.now ?? Date.now)()),
    );
    timer.unref?.();
    this.noticeTimers.set(nodeId, timer);
  }

  dispose(): void {
    this.disposed = true;
    for (const timer of this.noticeTimers.values()) clearTimeout(timer);
    this.noticeTimers.clear();
    this.attempts.clear();
    for (const { timer } of this.retries.values()) clearTimeout(timer);
    this.retries.clear();
    this.delays.clear();
  }

  /** Read-model events from a node's stream. */
  handleNodeEvent(event: string, payload: unknown, nodeId: BackendId): void {
    if (event !== NODE_OUTBOX_READY_EVENT) {
      if (event === "native-event-stream-connected" || event === "resync")
        void this.collect(nodeId);
      return;
    }
    void this.deps
      .selfId()
      .then((selfId) => {
        const target = (payload as { controllerId?: unknown } | null)?.controllerId;
        if (target === selfId) void this.collect(nodeId);
      })
      .catch(() => this.retry(nodeId));
  }

  /** Collect and acknowledge all queued mail. False means a failed or bounded partial drain. */
  collect(nodeId: BackendId): Promise<boolean> {
    return this.run(nodeId).then((result) => result.complete);
  }

  /**
   * Collect, and say whether nothing this one sender queued is still waiting:
   * the outbox was read to its end and none of its items failed to deliver.
   *
   * A delegation on this node waits only for its own worker's mail. Asking
   * for a complete drain instead let any other item that keeps failing, such
   * as a notice for a coordinator whose mailbox is full, hold every worker on
   * that node open for good.
   */
  collectFrom(
    nodeId: BackendId,
    sender: { environmentId: string; tabId: string },
  ): Promise<MailCollection> {
    return this.run(nodeId).then((result) => {
      if (!result.drained) return false;
      const through = result.failedSenders.get(senderKey(sender.environmentId, sender.tabId));
      if (through === undefined) return true;
      return through !== false && { noRoomThrough: through };
    });
  }

  private run(nodeId: BackendId): Promise<CollectionResult> {
    if (this.disposed) return Promise.resolve(NOT_DRAINED);
    const running = this.running.get(nodeId);
    if (running) {
      this.again.add(nodeId);
      return running;
    }
    const run = (async (): Promise<CollectionResult> => {
      let complete = true;
      let retry = false;
      let last = NOT_DRAINED;
      for (let pass = 0; pass < 20; pass++) {
        this.again.delete(nodeId);
        last = await this.collectOnce(nodeId).catch(() => NOT_DRAINED);
        complete = last.complete && complete;
        retry = last.retry || retry;
        if (!this.again.has(nodeId) || this.disposed) break;
      }
      // A caller joined after the last pass read the outbox: its mail may be unread.
      if (this.again.delete(nodeId)) {
        complete = false;
        retry = true;
        last = NOT_DRAINED;
      }
      if (retry) this.retry(nodeId);
      if (last.drained) this.retryNoticeAt(nodeId, last.noticeDueAt);
      if (this.disposed) return NOT_DRAINED;
      return { ...last, complete };
    })().finally(() => {
      this.running.delete(nodeId);
    });
    this.running.set(nodeId, run);
    return run;
  }

  private async collectOnce(nodeId: BackendId): Promise<CollectionResult> {
    const link = this.deps.link(nodeId);
    if (!link?.connected) return NOT_DRAINED;
    const mail = linkDomainApi(link, nodeMailClient);
    const controllerId = await this.deps.selfId();
    const name = await this.deps.nodeName(nodeId);
    let after = 0;
    let failed = false;
    let deliveredPrefix = 0;
    let deferred = false;
    /** Some item before this one stays in the outbox, so `upTo` cannot pass it. */
    let kept = false;
    let noticeDueAt: number | undefined;
    const failedSenders = new Map<string, number | false>();
    const seen = new Set<number>();
    const notices = this.deps.notices;
    const repositoryHints = notices ? await notices.repositoryHints() : [];
    const result = (drained: boolean): CollectionResult => ({
      complete: drained && !failed && noticeDueAt === undefined,
      drained,
      failedSenders,
      retry: !drained || failed,
      ...(noticeDueAt === undefined ? {} : { noticeDueAt }),
    });
    for (let round = 0; round < 20; round += 1) {
      const batch = (await mail.collectOutbox({
        controllerId,
        after,
        coordinatorMail: true,
        ...(notices ? { coordinatorNotices: { repositoryHints } } : {}),
        attachmentMail: true,
        ...(this.deps.deliverHomeReport ? { homeReports: true } : {}),
      })) as { items?: OutboxItem[]; more?: boolean };
      this.attempts.retain(nodeId, new Set(batch?.items?.map(({ seq }) => seq)), {
        after,
        through: batch?.more ? (batch.items?.at(-1)?.seq ?? after) : Infinity,
      });
      if (!batch?.items?.length) {
        const drained = !batch?.more;
        if (drained) await this.settleOutbox(nodeId, seen);
        return result(drained);
      }
      const delivered: number[] = [];
      const declined: number[] = [];
      for (const item of batch.items) {
        seen.add(item.seq);
        try {
          if (item.homeReport) {
            if (!item.fromCoordinator || !this.deps.deliverHomeReport)
              throw new Error("Cannot collect home updates.");
            const outcome = await this.deps.deliverHomeReport(
              nodeId,
              item.homeReport,
              item.body,
              item.seq,
            );
            if (outcome === "refused") log.warn("mail.home-report-refused", { seq: item.seq });
            delivered.push(item.seq);
            if (!kept) deliveredPrefix = item.seq;
            continue;
          }
          if (item.coordinatorNotice) {
            if (!notices) throw new Error("This node does not take coordinator notices.");
            if (item.coordinatorNotice.kind === "auto-switch") {
              const outcome = await this.deliverSwitchNotice(notices, item, { nodeId, name });
              if (typeof outcome === "number") {
                noticeDueAt = Math.min(noticeDueAt ?? outcome, outcome);
                failedSenders.set(senderKey(item.fromEnvironmentId, item.fromTabId), false);
                kept = true;
                continue;
              }
              if (outcome === "declined") declined.push(item.seq);
              else delivered.push(item.seq);
              if (!kept) deliveredPrefix = item.seq;
              continue;
            }
            const outcome = await notices.deliver(item, { nodeId, name });
            if (outcome === "deferred") {
              this.retry(nodeId);
              // Do not acknowledge this item or advance the contiguous prefix across it.
              deferred = true;
              kept = true;
              continue;
            }
            if (outcome === "declined") declined.push(item.seq);
            else delivered.push(item.seq);
            if (!kept) deliveredPrefix = item.seq;
            continue;
          }
          await this.deps.deliver({
            ...(item.toCoordinator ? { toCoordinator: item.toCoordinator } : {}),
            ...(item.repositoryHint ? { repositoryHint: item.repositoryHint } : {}),
            ...(item.subject ? { subject: item.subject } : {}),
            body: item.fromCoordinator ? item.body : describeLeafMail(item, { nodeId, name }),
            ...(item.needsUser === true && !item.fromCoordinator ? { needsUser: true } : {}),
            ...(item.fromCoordinator
              ? {
                  nodePrefix: describeLeafCoordinatorMail({ ...item, body: "" }, { nodeId, name }),
                  ...(item.nodeParent ? { nodeParent: item.nodeParent } : {}),
                }
              : {}),
            // Stable per item, so a redelivery after a lost ack is deduplicated.
            requestId: `node:${nodeId}:${item.seq}`,
            seq: item.seq,
            ...(item.attachments ? { attachments: item.attachments } : {}),
            from: {
              nodeId,
              nodeName: name,
              environmentId: item.fromEnvironmentId,
              tabId: item.fromTabId,
              ...(item.fromEnvironmentName ? { environmentName: item.fromEnvironmentName } : {}),
              ...(item.fromTabName ? { tabName: item.fromTabName } : {}),
              ...(item.fromCoordinator ? { coordinator: true } : {}),
            },
          });
          delivered.push(item.seq);
          if (!kept) deliveredPrefix = item.seq;
        } catch (error) {
          const alreadyDelivered =
            error instanceof AgentMailError && error.code === "already-delivered";
          if (alreadyDelivered || (await this.handBack(mail, controllerId, nodeId, item, error))) {
            delivered.push(item.seq);
            if (!kept) deliveredPrefix = item.seq;
            continue;
          }
          this.attempts.failed(nodeId, item, error);
          failed = true;
          kept = true;
          const sender = senderKey(item.fromEnvironmentId, item.fromTabId);
          const onlyRoom = refusedForRoom(error) && failedSenders.get(sender) !== false;
          failedSenders.set(sender, onlyRoom && item.seq);
        }
      }
      if (delivered.length || declined.length) {
        // Older leaves understand only upTo. Retain the safe contiguous
        // acknowledgement while newer leaves can also remove later successes.
        await mail.ackOutbox({
          controllerId,
          upTo: deliveredPrefix,
          coordinatorMail: true,
          ...(notices ? { coordinatorNotices: { declined } } : {}),
          attachmentMail: true,
          ...(this.deps.deliverHomeReport ? { homeReports: true } : {}),
          sequences: delivered,
        });
      }
      after = batch.items.at(-1)?.seq ?? after;
      if (failed) this.retry(nodeId);
      if (!batch.more) {
        if (!failed && !deferred) this.delays.delete(nodeId);
        await this.settleOutbox(nodeId, seen);
        return result(true);
      }
    }
    this.retry(nodeId);
    return NOT_DRAINED;
  }

  /**
   * Awareness nobody waits for, so unlike every other item it is tried less and
   * less often while it fails, however often the outbox is read, and is given
   * up after a day. A number says when it is due again.
   */
  private async deliverSwitchNotice(
    notices: NonNullable<CollectorDeps["notices"]>,
    item: OutboxItem,
    node: { nodeId: BackendId; name: string },
  ): Promise<"settled" | "declined" | number> {
    const { attempts } = this;
    if (attempts.isSettled(node.nodeId, item)) return "settled";
    const waitsUntil = attempts.noticeWaitsUntil(node.nodeId, item);
    if (waitsUntil !== null) return waitsUntil;
    try {
      const refusedBy = attempts.noticeRefusedBy(node.nodeId, item);
      const outcome = await notices.deliver(item, node, refusedBy);
      if (outcome === "declined") return "declined";
      if (outcome === "deferred") throw new Error("The notice was deferred.");
    } catch (error) {
      const dueAt = attempts.noticeFailed(node.nodeId, item, error);
      if (dueAt !== null) return dueAt;
    }
    attempts.noticeSettled(node.nodeId, item);
    return "settled";
  }

  /**
   * `outstanding` includes what this pass just acknowledged: the next one
   * proves the node dropped it, so a lost acknowledgement costs nothing.
   */
  private async settleOutbox(nodeId: BackendId, outstanding: ReadonlySet<number>): Promise<void> {
    await this.deps.settleOutbox?.(nodeId, outstanding).catch((error: unknown) => {
      log.warn("mail.settle-failed", { error: formatLogError(error, { message: false }) });
    });
  }

  /**
   * An agent's mail to "coordinator" for a repository with no coordinator here
   * goes back to the leaf's own. True once the leaf has taken it. Anything else
   * stays in the outbox: mail addressed to a conversation, a coordinator's own
   * mail, or a leaf with no coordinator either.
   */
  private async handBack(
    mail: NodeMailApi,
    controllerId: BackendId,
    nodeId: BackendId,
    item: OutboxItem,
    error: unknown,
  ): Promise<boolean> {
    if (
      (error as { code?: unknown } | null)?.code !== "no-coordinator" ||
      item.toCoordinator ||
      item.fromCoordinator ||
      item.allowLocalFallback === false
    ) {
      return false;
    }
    return mail
      .returnOutboxMail({ controllerId, seq: item.seq })
      .then(() => true)
      .catch((error: unknown) => {
        this.attempts.handBackFailed(nodeId, item, error);
        return false;
      });
  }
}
