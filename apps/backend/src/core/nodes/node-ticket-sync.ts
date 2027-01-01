import { ticketSyncStatusChangedEvent } from "@orkestrator/protocol/contract/domains/events";
import type { BackendEmit } from "../backend-emit.js";
import {
  ticketSyncClient,
  type TicketSyncApi,
} from "@orkestrator/protocol/contract/domains/ticket-sync";
import {
  offlineTicketMessage,
  olderLeafTicketMessage,
  parseTicketSyncOutboxItem,
  ticketImageUnavailableMessage,
  TICKET_SYNC_FEATURES,
  TICKET_SYNC_LIMITS,
  TICKET_SYNC_OUTBOX_READY_EVENT,
  type TicketSyncItem,
  type TicketSyncNodeState,
  type TicketSyncOutboxItem,
  type TicketSyncStatusResult,
} from "@orkestrator/protocol/ticket-sync";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";

import type { TicketSyncStorage } from "../storage/index.js";
import { pairNodeProjects, type NodeProjectPair } from "./node-project-pairs.js";
import { linkDomainApi, type EnvelopeLink } from "./node-domain-clients.js";
import { runWithTimeout } from "../abortable-timing.js";

const log = createLogger("nodes");

/**
 * The command node's side of Kanban sync (docs/architecture/tickets.md, "Sync
 * across machines"). For each leaf that has a copy of one of this node's
 * repositories:
 *
 * 1. Up: collect the changes the leaf queued for this node, apply them to the
 *    board in order and exactly once, and only then acknowledge them.
 * 2. Down: read the leaf's cursor and send it every change after it, in this
 *    node's change order, until it is current.
 * 3. Images: deliver the images the leaf asked for (`wantedImages`), reading
 *    them from this machine or from the leaf that holds them. A leaf never
 *    reaches this node, so it asks when this node collects.
 *
 * It runs on every (re)connect and stream resync, when the leaf announces
 * queued changes, and shortly after any change to a synced board here. A
 * failure leaves everything where it was (the leaf's outbox, the leaf's
 * cursor) for the next run; nothing is dropped. A leaf whose `ticket-sync`
 * range shares no version with this node's is reported as needing an update
 * and left as it is.
 *
 * The leaf is called through the `ticket-sync` domain client (plan item 1010).
 */

export interface TicketSyncLink extends EnvelopeLink {
  readonly connected: boolean;
}

/** The leaf's ticket-sync API, or `null` when its `ticket-sync` range shares no version with this node's. */
function ticketSyncApi(link: EnvelopeLink): TicketSyncApi | null {
  try {
    return linkDomainApi(link, ticketSyncClient);
  } catch {
    // No version in common (`unsupported-version`).
    return null;
  }
}

export interface TicketSyncNode {
  nodeId: string;
  displayName: string;
  available: boolean;
  projects: Array<{ projectId: string; name?: string; repositoryHint?: string }>;
  /**
   * This node has not read the node's projects yet (a node just attached):
   * `projects` is empty for want of a read, not because there are none, so
   * pairing waits and retries instead of finding nothing to sync.
   */
  summaryPending?: boolean;
}

export interface NodeTicketSyncDeps {
  selfId(): Promise<string>;
  link(nodeId: string): TicketSyncLink | null;
  /** The nodes this one controls, with their last-known projects. */
  nodes(): Promise<TicketSyncNode[]>;
  /** This node's projects. */
  localProjects(): Promise<Array<{ id: string; gitUrl?: string | null }>>;
  /**
   * This node's project ids, read strictly (`loadProjectIdsForCleanup`): it
   * throws when the projects store is missing or unreadable, so a damaged
   * store never reads as "every project was removed" and drops a leaf's
   * changes.
   */
  storedProjectIds(): Promise<Set<string>>;
  ticketSync: Pick<
    TicketSyncStorage,
    | "ticketSyncChangesSince"
    | "applyTicketSyncOps"
    | "recordTicketSyncPeer"
    | "getTicketSyncOverview"
    | "findTicketImage"
    | "storeTicketImageCopy"
  >;
  /** The bytes of an image attached on this machine, or `null`. */
  localImage(imageId: string): Promise<string | null>;
  emit: BackendEmit;
  retryDelayMs?: number;
  /** Delay before a board change here is sent out, so a burst of edits goes once. */
  debounceMs?: number;
}

export interface NodeTicketSyncResult {
  nodeId: string;
  state: TicketSyncNodeState["state"];
  message?: string;
  /** Leaf changes applied here, and how many of them lost a conflict. */
  applied: number;
  conflicts: number;
  /** Snapshots and tombstones sent down. */
  sent: number;
  /** Images delivered to the leaf. */
  images?: number;
  /** Leaf changes dropped because their project was removed here (#2328). */
  dropped?: number;
  /** Nothing was paired yet: the node's projects are still being read; retried shortly. */
  waiting?: boolean;
}

const MAX_ROUNDS = 200;

export class NodeTicketSync {
  private readonly running = new Map<string, Promise<NodeTicketSyncResult>>();
  private readonly again = new Set<string>();
  /** Nodes whose sync is held, with the one sync that follows ({@link hold}). */
  private readonly holds = new Map<string, Promise<NodeTicketSyncResult>>();
  private readonly retries = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly delays = new Map<string, number>();
  private readonly pendingProjects = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly outcomes = new Map<
    string,
    { state: TicketSyncNodeState["state"]; message?: string }
  >();
  private disposed = false;

  constructor(private readonly deps: NodeTicketSyncDeps) {}

  dispose(): void {
    this.disposed = true;
    for (const timer of this.retries.values()) clearTimeout(timer);
    for (const timer of this.pendingProjects.values()) clearTimeout(timer);
    this.retries.clear();
    this.pendingProjects.clear();
  }

  /** Read-model events from a node's stream. */
  handleNodeEvent(event: string, payload: unknown, nodeId: string): void {
    if (event === "native-event-stream-connected" || event === "resync") {
      void this.sync(nodeId);
      return;
    }
    if (event !== TICKET_SYNC_OUTBOX_READY_EVENT) return;
    void this.deps
      .selfId()
      .then((selfId) => {
        const target = (payload as { controllerId?: unknown } | null)?.controllerId;
        if (target === selfId) void this.sync(nodeId);
      })
      .catch(() => this.retry(nodeId));
  }

  /** A ticket of this node's project changed here: send it to the leaves that have the project. */
  noteLocalChange(projectId: string): void {
    if (this.disposed || this.pendingProjects.has(projectId)) return;
    const timer = setTimeout(() => {
      this.pendingProjects.delete(projectId);
      void this.syncProject(projectId);
    }, this.deps.debounceMs ?? 250);
    timer.unref?.();
    this.pendingProjects.set(projectId, timer);
  }

  /**
   * Sync, then whether changes made on the node are still queued there: ones
   * this node could not take, or cannot read. A detach there drops them.
   */
  async changesWaiting(link: EnvelopeLink, nodeId: string): Promise<boolean> {
    await this.sync(nodeId);
    return this.changesQueued(link);
  }

  /** {@link changesWaiting} without a sync first, for while one is held. */
  async changesQueued(link: EnvelopeLink): Promise<boolean> {
    const api = ticketSyncApi(link);
    if (!api) return true;
    const batch = await api.collectOutbox({
      controllerId: await this.deps.selfId(),
      after: 0,
      features: Object.values(TICKET_SYNC_FEATURES),
    });
    return !Array.isArray(batch?.items) || batch.items.length > 0;
  }

  /**
   * Keeps this node's syncs from running across a detach and an attachment. One
   * that read its cursor before the detach and applied after it would leave the
   * leaf with that cursor for copies it has just released, and nothing would be
   * sent for them again. Waits for a running sync to end, and rejects, holding
   * nothing, when that takes longer than `timeoutMs`. Call the result to let
   * syncs run again: one starts at once, for whatever was asked meanwhile.
   */
  async hold(nodeId: string, timeoutMs: number): Promise<() => void> {
    if (this.holds.has(nodeId)) throw new Error("This node's ticket sync is already held.");
    const released = Promise.withResolvers<void>();
    this.holds.set(
      nodeId,
      released.promise.then(() => this.sync(nodeId)),
    );
    const release = () => {
      this.holds.delete(nodeId);
      released.resolve();
    };
    const running = this.running.get(nodeId);
    try {
      if (running) await runWithTimeout(() => running, { timeoutMs });
    } catch (error) {
      release();
      throw error;
    }
    return release;
  }

  /** Every connected node, for a periodic reconcile. */
  async syncAll(): Promise<NodeTicketSyncResult[]> {
    const nodes = await this.deps.nodes();
    return Promise.all(
      nodes.filter((node) => node.available).map((node) => this.sync(node.nodeId)),
    );
  }

  /** The leaves sharing one of this node's projects. */
  async syncProject(projectId: string): Promise<NodeTicketSyncResult[]> {
    const pairs = await this.nodesWithProject(projectId);
    return Promise.all(pairs.map(({ node }) => this.sync(node.nodeId)));
  }

  /**
   * Syncs one node now. Concurrent calls share a run, and a call during a run
   * starts one more after it, so nothing that changed meanwhile is missed.
   */
  sync(nodeId: string): Promise<NodeTicketSyncResult> {
    if (this.disposed) {
      return Promise.resolve({ nodeId, state: "error", applied: 0, conflicts: 0, sent: 0 });
    }
    const held = this.holds.get(nodeId);
    if (held) return held;
    const running = this.running.get(nodeId);
    if (running) {
      this.again.add(nodeId);
      return running;
    }
    const run = (async () => {
      let total: NodeTicketSyncResult = {
        nodeId,
        state: "in-sync",
        applied: 0,
        conflicts: 0,
        sent: 0,
      };
      for (let pass = 0; pass < 10; pass += 1) {
        this.again.delete(nodeId);
        const result: NodeTicketSyncResult = await this.syncOnce(nodeId).catch((error: unknown) => {
          log.warn("ticket-sync.failed", { error: formatLogError(error, { message: false }) });
          return {
            nodeId,
            state: "error" as const,
            message: "The last ticket sync with this machine failed; it is retried.",
            applied: 0,
            conflicts: 0,
            sent: 0,
          };
        });
        const dropped = (total.dropped ?? 0) + (result.dropped ?? 0);
        total = {
          ...result,
          applied: total.applied + result.applied,
          conflicts: total.conflicts + result.conflicts,
          sent: total.sent + result.sent,
          ...(dropped ? { dropped } : {}),
        };
        if (
          !this.again.has(nodeId) ||
          this.holds.has(nodeId) ||
          this.disposed ||
          result.state !== "in-sync" ||
          result.waiting
        )
          break;
      }
      this.outcomes.set(nodeId, {
        state: total.state,
        ...(total.message ? { message: total.message } : {}),
      });
      if (total.state === "error" || total.waiting) this.retry(nodeId);
      else this.delays.delete(nodeId);
      this.deps.emit(ticketSyncStatusChangedEvent, { nodeId });
      return total;
    })().finally(() => {
      this.running.delete(nodeId);
    });
    this.running.set(nodeId, run);
    return run;
  }

  private retry(nodeId: string): void {
    if (this.disposed || this.retries.has(nodeId) || !this.deps.link(nodeId)?.connected) return;
    const delay = Math.min(
      60_000,
      (this.delays.get(nodeId) ?? this.deps.retryDelayMs ?? 1_000) * 2,
    );
    this.delays.set(nodeId, delay);
    const timer = setTimeout(() => {
      this.retries.delete(nodeId);
      void this.sync(nodeId);
    }, delay);
    timer.unref?.();
    this.retries.set(nodeId, timer);
  }

  private async pairs(node: TicketSyncNode): Promise<NodeProjectPair[]> {
    return pairNodeProjects(await this.deps.localProjects(), node.projects);
  }

  private async nodesWithProject(projectId: string): Promise<
    Array<{
      node: TicketSyncNode;
      leafProjectId: string;
      leafProjectName?: string;
      otherCopies: number;
    }>
  > {
    const nodes = await this.deps.nodes();
    const result: Array<{
      node: TicketSyncNode;
      leafProjectId: string;
      leafProjectName?: string;
      otherCopies: number;
    }> = [];
    for (const node of nodes) {
      const pair = (await this.pairs(node)).find((entry) => entry.projectId === projectId);
      if (pair) {
        result.push({
          node,
          leafProjectId: pair.leafProjectId,
          ...(pair.leafProjectName ? { leafProjectName: pair.leafProjectName } : {}),
          otherCopies: pair.otherCopies,
        });
      }
    }
    return result;
  }

  private async syncOnce(nodeId: string): Promise<NodeTicketSyncResult> {
    const empty = { nodeId, applied: 0, conflicts: 0, sent: 0 };
    const node = (await this.deps.nodes()).find((entry) => entry.nodeId === nodeId);
    const link = this.deps.link(nodeId);
    if (!node || !link?.connected) {
      return {
        ...empty,
        state: "offline",
        message: offlineTicketMessage(node?.displayName ?? nodeId),
      };
    }
    const sync = ticketSyncApi(link);
    if (!sync) {
      return {
        ...empty,
        state: "update-required",
        message: olderLeafTicketMessage(node.displayName),
      };
    }
    // Without the node's projects nothing pairs; the attach read lands within
    // moments, so try again then rather than at the next reconcile.
    if (node.summaryPending) return { ...empty, state: "in-sync", waiting: true };
    const controllerId = await this.deps.selfId();
    const pairs = await this.pairs(node);
    const localIds = new Set((await this.deps.localProjects()).map((project) => project.id));
    let applied = 0;
    let conflicts = 0;
    let sent = 0;
    let dropped = 0;

    // Up first, so the leaf's queued changes are decided before it is sent the board.
    let after = 0;
    const wanted = new Set<string>();
    for (let round = 0; round < MAX_ROUNDS; round += 1) {
      const batch = await sync.collectOutbox({
        controllerId,
        after,
        features: Object.values(TICKET_SYNC_FEATURES),
      });
      for (const imageId of Array.isArray(batch?.wantedImages) ? batch.wantedImages : []) {
        if (wanted.size < TICKET_SYNC_LIMITS.maxWantedImages) wanted.add(imageId);
      }
      if (!batch?.epoch || !Array.isArray(batch.items) || batch.items.length === 0) break;
      let items: TicketSyncOutboxItem[];
      try {
        items = batch.items.map(parseTicketSyncOutboxItem);
      } catch {
        // A newer leaf's change this backend cannot read: keep it queued there.
        return {
          ...empty,
          applied,
          conflicts,
          state: "error",
          message: `${node.displayName} sent a ticket change this machine cannot read. Update this machine to sync tickets with it.`,
        };
      }
      // A change for a project removed here has nowhere to go (#2328).
      // Project ids are never reused, so a project the strict read
      // does not hold is gone for good: its changes are dropped and
      // acknowledged in their place, so they no longer hold back the leaf's
      // other projects, and the leaf is told to keep its copies as its own.
      // A store that cannot be read decides nothing: the changes from the
      // first unknown one on stay queued.
      let removed = new Set<string>();
      let unreadable = false;
      const unknown = new Set(
        items.map((item) => item.sourceProjectId).filter((id) => !localIds.has(id)),
      );
      if (unknown.size) {
        try {
          const stored = await this.deps.storedProjectIds();
          removed = new Set([...unknown].filter((id) => !stored.has(id)));
        } catch {
          unreadable = true;
        }
      }
      const firstUndecided = unreadable
        ? items.findIndex((item) => unknown.has(item.sourceProjectId))
        : -1;
      const decided = firstUndecided < 0 ? items : items.slice(0, firstUndecided);
      const result = await this.deps.ticketSync.applyTicketSyncOps({
        nodeId,
        nodeName: node.displayName,
        epoch: batch.epoch,
        items: decided.filter((item) => !removed.has(item.sourceProjectId)),
      });
      applied += result.applied;
      conflicts += result.conflicts.length;
      // Acknowledge in order, only as far as every change is settled: applied
      // (or applied before) or dropped. One for a project being removed here
      // is not applied yet and stays queued with everything after it.
      let upTo: number | undefined;
      let held = false;
      const gone = new Set<string>();
      let droppedPrefix = 0;
      for (const item of decided) {
        const drop = removed.has(item.sourceProjectId);
        if (!drop && item.seq > result.appliedSeq) {
          held = true;
          break;
        }
        if (drop) {
          gone.add(item.sourceProjectId);
          droppedPrefix += 1;
        }
        upTo = item.seq;
      }
      if (upTo !== undefined) {
        const acknowledgement = await sync.ackOutbox({
          controllerId,
          epoch: batch.epoch,
          upTo,
          ...(gone.size ? { removedProjects: [...gone] } : {}),
        });
        after = upTo;
        // Count the prefix we discarded even if the leaf has already trimmed it;
        // the leaf also knows about discarded changes beyond this batch.
        const droppedHere = Math.max(droppedPrefix, acknowledgement.dropped);
        dropped += droppedHere;
        if (droppedHere) log.warn("ticket-sync.removed-project-dropped", { dropped: droppedHere });
      }
      if (unreadable) {
        log.warn("ticket-sync.unknown-project");
        return {
          ...empty,
          applied,
          conflicts,
          ...(dropped ? { dropped } : {}),
          state: "error",
          message:
            "This machine's project list could not be read, so ticket changes from that machine stay queued there; it is retried.",
        };
      }
      if (held) {
        return {
          ...empty,
          applied,
          conflicts,
          ...(dropped ? { dropped } : {}),
          state: "error",
          message:
            "Ticket changes for a project being removed on this machine stay queued until the removal finishes; it is retried.",
        };
      }
      if (!batch.more) break;
    }

    for (const pair of pairs) {
      const position = await sync.cursor({ controllerId, projectId: pair.leafProjectId });
      let cursor =
        typeof position?.cursor === "number" && Number.isSafeInteger(position.cursor)
          ? position.cursor
          : 0;
      let epoch = typeof position?.epoch === "string" ? position.epoch : undefined;
      // Set once this run started a full resync, so its later pages continue it.
      let resyncedThrough: number | undefined;
      for (let round = 0; round < MAX_ROUNDS; round += 1) {
        const changes = await this.deps.ticketSync.ticketSyncChangesSince(
          pair.projectId,
          cursor,
          epoch,
          TICKET_SYNC_LIMITS.maxBatchItems,
          controllerId,
          resyncedThrough,
        );
        if (changes.reset) resyncedThrough = changes.prunedThrough;
        if (changes.items.length === 0 && !changes.reset) break;
        const answer = await sync.apply({
          controllerId,
          projectId: pair.leafProjectId,
          sourceProjectId: pair.projectId,
          epoch: changes.epoch,
          items: changes.items satisfies TicketSyncItem[],
          cursor: changes.cursor,
          ...(changes.reset ? { reset: true, liveIds: changes.liveIds ?? [] } : {}),
        });
        sent += changes.items.length;
        cursor =
          typeof answer?.cursor === "number" && Number.isSafeInteger(answer.cursor)
            ? answer.cursor
            : changes.cursor;
        epoch = changes.epoch;
        if (!changes.more) break;
      }
      await this.deps.ticketSync.recordTicketSyncPeer(
        nodeId,
        pair.projectId,
        pair.leafProjectId,
        cursor,
      );
    }
    // After the board went down, so every image the leaf asks for is on it.
    let images = 0;
    for (const imageId of wanted) {
      const data = await this.imageBytes(imageId).catch(() => null);
      const answer = await sync.putImage({ controllerId, imageId, ...(data ? { data } : {}) });
      if (answer?.stored) images += 1;
    }
    return {
      nodeId,
      state: "in-sync",
      applied,
      conflicts,
      sent,
      ...(images ? { images } : {}),
      ...(dropped ? { dropped } : {}),
    };
  }

  /**
   * The bytes of an image on one of this node's boards: attached here, or
   * read from the leaf that holds them (and kept here, so that is once).
   */
  async imageBytes(imageId: string): Promise<string | null> {
    const local = await this.deps.localImage(imageId);
    if (local) return local;
    const found = await this.deps.ticketSync.findTicketImage(imageId);
    // A copy of another command node's ticket is not this node's to serve.
    if (!found?.image.nodeId || found.task.sync?.replica) return null;
    return this.readImage(found.image.nodeId, imageId, found.image.nodeName);
  }

  /** Reads an image's bytes from the leaf that holds them, over its link, and keeps a copy here. */
  async readImage(nodeId: string, imageId: string, nodeName?: string): Promise<string> {
    const link = this.deps.link(nodeId);
    const name =
      nodeName ??
      (await this.deps.nodes()).find((node) => node.nodeId === nodeId)?.displayName ??
      nodeId;
    const sync = link?.connected ? ticketSyncApi(link) : null;
    if (!sync) throw new Error(ticketImageUnavailableMessage(name));
    const answer = await sync.readImage({ controllerId: await this.deps.selfId(), imageId });
    const data = typeof answer?.data === "string" ? answer.data : null;
    if (!data || data.length > TICKET_SYNC_LIMITS.maxImageDataChars) {
      throw new Error(`This image is no longer on ${name}.`);
    }
    await this.deps.ticketSync.storeTicketImageCopy(nodeId, imageId, data);
    return data;
  }

  /** Where each leaf with a copy of the project stands, for the board and the tools. */
  async status(projectId: string): Promise<TicketSyncStatusResult> {
    const [overview, withProject] = await Promise.all([
      this.deps.ticketSync.getTicketSyncOverview(projectId),
      this.nodesWithProject(projectId),
    ]);
    const nodes: TicketSyncNodeState[] = withProject.map((entry) => {
      const { node, leafProjectId } = entry;
      const peer = overview.peers.find((candidate) => candidate.nodeId === node.nodeId);
      const link = this.deps.link(node.nodeId);
      const base = {
        nodeId: node.nodeId,
        nodeName: node.displayName,
        projectId: leafProjectId,
        ...(entry.leafProjectName ? { projectName: entry.leafProjectName } : {}),
        ...(entry.otherCopies > 0 ? { otherCopies: entry.otherCopies } : {}),
        latestSeq: overview.latestSeq,
        cursor: peer?.cursor ?? 0,
        ...(peer?.syncedAt ? { lastSyncedAt: peer.syncedAt } : {}),
      };
      if (!node.available || !link?.connected) {
        return { ...base, state: "offline", message: offlineTicketMessage(node.displayName) };
      }
      if (!ticketSyncApi(link)) {
        return {
          ...base,
          state: "update-required",
          message: olderLeafTicketMessage(node.displayName),
        };
      }
      if (this.running.has(node.nodeId)) return { ...base, state: "syncing" };
      const outcome = this.outcomes.get(node.nodeId);
      if (outcome?.state === "error") {
        return {
          ...base,
          state: "error",
          ...(outcome.message ? { message: outcome.message } : {}),
        };
      }
      if (!peer || peer.cursor < overview.latestSeq) {
        return {
          ...base,
          state: "behind",
          message: `${node.displayName} has not received every change to this board yet.`,
        };
      }
      return { ...base, state: "in-sync" };
    });
    return {
      projectId,
      nodes,
      conflicts: overview.conflicts.slice(-TICKET_SYNC_LIMITS.maxStatusConflicts),
      conflictCount: overview.conflicts.length,
    };
  }

  /** One node's state for one project, after syncing it now. */
  async syncAndReport(nodeId: string, projectId: string): Promise<TicketSyncNodeState | null> {
    await this.sync(nodeId);
    return (await this.status(projectId)).nodes.find((entry) => entry.nodeId === nodeId) ?? null;
  }
}
