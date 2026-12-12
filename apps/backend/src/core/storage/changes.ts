import { RESOURCE_MANIFEST_KINDS, createHash, fs } from "./shared.js";
import type {
  ConditionalResourceSnapshot,
  ResourceChange,
  ResourceChangeListener,
  ResourceKind,
  ResourceManifestKind,
  ResourceRevisionManifest,
  ResourceRevisionMap,
  ResourceSnapshotRevision,
  ScopedResourceRevisionManifest,
} from "./shared.js";
import type { StorageContext } from "./context.js";
import type {
  CoordinatorWakeAttentionEvent,
  EnvironmentAttentionEvent,
} from "@orkestrator/protocol/environment-attention";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import type { NativeSessionInvalidationCause } from "@orkestrator/protocol/native-agent-observation";
import { nativeSessionInvalidationMetrics } from "../native-session-invalidation-metrics.js";

const log = createLogger("storage");

function changeKey(change: ResourceChange): string {
  return [
    change.resource,
    change.id,
    change.agent ?? "",
    change.logicalSessionKey ?? "",
    change.recordId ?? "",
  ].join("\u0000");
}

/**
 * A page's changes with repeats folded: of several entries naming exactly the
 * same thing (resource, id, agent, logical session and record) only the
 * newest is sent, in revision order. A renderer re-reads a named thing once
 * however many entries name it, so the older ones only cost bytes: a running
 * pipeline's 5 s checkpoints were 60 entries per five-minute check
 * (network-bytes 2012). Native session changes are left as they are, because
 * their `cause` decides what the renderer reads. The page's cursor and
 * `resetResources` still account for every entry.
 */
export function foldRepeatedChanges(changes: readonly ResourceChange[]): ResourceChange[] {
  const newest = new Map<string, number>();
  // Keys with a folded entry that named no record revision (a deleted pane
  // layout): the kept entry's revision may restart after it, so it is sent
  // without one and the renderer reads (network-bytes 2013).
  const unrevisioned = new Set<string>();
  changes.forEach((change, index) => {
    if (change.resource === "native-agent-session") return;
    const key = changeKey(change);
    const previous = newest.get(key);
    if (previous !== undefined && changes[previous]!.recordRevision === undefined) {
      unrevisioned.add(key);
    }
    newest.set(key, index);
  });
  const folded: ResourceChange[] = [];
  changes.forEach((change, index) => {
    if (change.resource === "native-agent-session") {
      folded.push(change);
      return;
    }
    const key = changeKey(change);
    if (newest.get(key) !== index) return;
    if (change.recordRevision !== undefined && unrevisioned.has(key)) {
      const { recordRevision: _recordRevision, ...withoutRevision } = change;
      folded.push(withoutRevision);
      return;
    }
    folded.push(change);
  });
  return folded;
}

/** The store (or, for `config`, the file) each manifest resource is revised by. */
export const RESOURCE_MANIFEST_FILES: Readonly<Record<ResourceManifestKind, string>> = {
  project: "projects.json",
  environment: "environments.json",
  session: "sessions.json",
  config: "config.json",
  kanban: "kanban.json",
  "project-notes": "project-notes.json",
  "feature-plan": "feature-plans.json",
  "pane-layout": "pane-layouts.json",
  "multi-review": "multi-reviews.json",
  "build-pipeline": "build-pipelines.json",
  "prompt-queue": "prompt-queues.json",
  "agent-mail-summary": "agent-mail.json",
};

type JournalEntry = {
  change: ResourceChange;
  snapshotRevision?: Promise<ResourceSnapshotRevision | undefined>;
};

/**
 * Resource change announcements and the revision manifests clients
 * reconcile against: the gateway's broadcast sink, backend observers, the
 * bounded journal of recent changes the scoped manifest replays, and the
 * per-resource snapshot revisions. Part of {@link StorageContext}.
 */
export class StorageChanges {
  /** The gateway's broadcast sink. */
  private listener: ResourceChangeListener | null = null;
  private readonly observers = new Set<ResourceChangeListener>();
  private readonly attentionListeners = new Set<(event: EnvironmentAttentionEvent) => void>();
  private readonly wakeListeners = new Set<(event: CoordinatorWakeAttentionEvent) => void>();
  /** Revision of the latest announced change; the scoped manifest's cursor. */
  private revision = 0;
  private readonly journal: JournalEntry[] = [];
  private journalBytes = 0;

  constructor(private readonly context: StorageContext) {}

  /**
   * Installs the sink that broadcasts persistent mutations to connected
   * clients. Kept as a setter rather than a constructor argument because the
   * gateway that ultimately delivers these does not exist yet when the backend
   * builds its storage service.
   */
  setResourceChangeListener(listener: ResourceChangeListener | null): void {
    this.listener = listener;
  }

  /** Subscribe backend services without replacing the gateway's broadcast sink. */
  addResourceChangeListener(listener: ResourceChangeListener): () => void {
    this.observers.add(listener);
    return () => this.observers.delete(listener);
  }

  /** Observe environments the backend has just marked as needing attention. */
  addEnvironmentAttentionListener(
    listener: (event: EnvironmentAttentionEvent) => void,
  ): () => void {
    this.attentionListeners.add(listener);
    return () => this.attentionListeners.delete(listener);
  }

  /** Observe coordinators the backend has just woken for a worker they were waiting on. */
  addCoordinatorWakeListener(listener: (event: CoordinatorWakeAttentionEvent) => void): () => void {
    this.wakeListeners.add(listener);
    return () => this.wakeListeners.delete(listener);
  }

  /** Publishes one delivered wake; a listener that throws never fails the delivery. */
  notifyCoordinatorWake(event: CoordinatorWakeAttentionEvent): void {
    if (this.context.deferUntilCommit(() => this.notifyCoordinatorWake(event))) return;
    for (const listener of this.wakeListeners) {
      try {
        listener(event);
      } catch (error) {
        log.error("listener.attention-failed", { error: formatLogError(error) });
      }
    }
  }

  /**
   * Publishes one attention edge after its write committed (see
   * `@orkestrator/protocol/environment-attention`). Like `announce`, a
   * listener that throws never fails the committed mutation.
   */
  notifyEnvironmentAttention(event: EnvironmentAttentionEvent): void {
    if (this.context.deferUntilCommit(() => this.notifyEnvironmentAttention(event))) return;
    for (const listener of this.attentionListeners) {
      try {
        listener(event);
      } catch (error) {
        log.error("listener.attention-failed", { error: formatLogError(error) });
      }
    }
  }

  /**
   * Announces a committed mutation. Called only after the write has landed, so
   * a client that refetches in response is guaranteed to observe the new value
   * rather than race the write it was told about.
   *
   * A `native-agent-session` change carries its `cause` (#1659)
   * and is counted by it in `nativeSessionInvalidationMetrics`; one that
   * arrives without a cause is counted as a dropped label.
   *
   * `recordId` names the one record of a collection-scoped resource the
   * mutation touched (`announceRecord`); leave it out for a bulk change.
   */
  announce(
    resource: ResourceKind,
    id: string,
    projectId?: string,
    scope_?: { agent: string; logicalSessionKey: string },
    deleted = false,
    cause?: NativeSessionInvalidationCause,
    recordId?: string,
    recordRevision?: number,
  ): void {
    // Announce-after-commit: an open atomic scope commits first, then replays these.
    if (
      this.context.deferUntilCommit(() =>
        this.announce(resource, id, projectId, scope_, deleted, cause, recordId, recordRevision),
      )
    ) {
      return;
    }
    this.revision += 1;
    const change: ResourceChange = {
      resource,
      id,
      revision: this.revision,
      ...(projectId ? { projectId } : {}),
      ...(scope_ ? scope_ : {}),
      ...(deleted ? { deleted: true } : {}),
      ...(cause ? { cause } : {}),
      ...(recordId ? { recordId } : {}),
      ...(recordRevision !== undefined && Number.isSafeInteger(recordRevision) && recordRevision > 0
        ? { recordRevision }
        : {}),
    };
    if (resource === "native-agent-session") {
      nativeSessionInvalidationMetrics.record(
        cause as NativeSessionInvalidationCause,
        scope_?.agent,
      );
    }
    const journalEntry = {
      change,
      ...(RESOURCE_MANIFEST_KINDS.includes(resource as ResourceManifestKind)
        ? {
            snapshotRevision: this.getResourceSnapshotRevision(
              resource as ResourceManifestKind,
            ).catch(() => undefined),
          }
        : {}),
    };
    this.journal.push(journalEntry);
    this.journalBytes += Buffer.byteLength(JSON.stringify(change));
    while (this.journal.length > 4_096 || this.journalBytes > 2 * 1024 * 1024) {
      const removed = this.journal.shift();
      if (!removed) break;
      this.journalBytes -= Buffer.byteLength(JSON.stringify(removed.change));
    }
    const listener = this.listener;
    for (const subscriber of [listener, ...this.observers]) {
      if (!subscriber) continue;
      try {
        subscriber(change);
      } catch (error) {
        // A broken client transport/service observer must never fail a committed mutation.
        log.error("listener.change-failed", { error: formatLogError(error) });
      }
    }
  }

  /**
   * Announces a mutation of exactly one record inside a collection-scoped
   * resource: for `kanban`, `id` is the project and `recordId` the ticket
   * (created, edited, moved, commented on or deleted). A client may re-read
   * that ticket alone (`get_kanban_task`); the board read stays authoritative.
   * For `prompt-queue`, `id` is the environment and `recordId` the queue key
   * (`get_prompt_queue`).
   */
  announceRecord(resource: ResourceKind, id: string, recordId: string): void {
    this.announce(resource, id, undefined, undefined, false, undefined, recordId);
  }

  /**
   * Announces a change to one record that has its own revision (a pane
   * layout's row revision), so the client that wrote exactly that revision can
   * skip re-reading its own write (network-bytes 2013).
   */
  announceRevision(resource: ResourceKind, id: string, recordRevision: number): void {
    this.announce(resource, id, undefined, undefined, false, undefined, undefined, recordRevision);
  }

  /**
   * Announces a change to the agent-mail summary (the rows' mail badges).
   * Its id stays `all`, which is what clients coalesce on; when every changed
   * mailbox belongs to one project, that project rides along, so a command
   * node re-reads one project's rows instead of all of them (G-3 of the
   * 2026-12-05 efficiency review). Mailboxes of several projects, or one
   * with none, name no project: readers then refresh everything, as before.
   */
  announceAgentMailSummary(projectIds: Iterable<string | null | undefined> = []): void {
    let only: string | undefined;
    let several = false;
    for (const projectId of projectIds) {
      if (!projectId || (only !== undefined && only !== projectId)) {
        several = true;
        break;
      }
      only = projectId;
    }
    this.announce("agent-mail-summary", "all", several ? undefined : only);
  }

  /**
   * Returns an opaque, content-free revision for one authoritative store.
   *
   * A database store's committed revision moves on every write by any backend
   * sharing the data directory; the database identity keeps two databases'
   * revisions apart. The configuration stays a file, fingerprinted by inode,
   * size and timestamps (the writer renames a fresh inode into place), which
   * also detects the desktop process's writes without reading user content.
   */
  async getResourceSnapshotRevision(
    resource: ResourceManifestKind,
  ): Promise<ResourceSnapshotRevision> {
    const filePath = this.context.file(RESOURCE_MANIFEST_FILES[resource]);
    const store = this.context.storeForFile(filePath);
    let fingerprint: string;
    if (store !== null) {
      const revision = this.context.database.storeRevision(store);
      fingerprint =
        revision === null
          ? `${resource}:missing`
          : [resource, this.context.database.instanceId, revision].join(":");
    } else {
      try {
        const stat = await fs.stat(filePath, { bigint: true });
        fingerprint = [resource, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        fingerprint = `${resource}:missing`;
      }
    }
    return createHash("sha256").update(fingerprint).digest("hex").slice(0, 32);
  }

  getResourceGeneration(): string {
    return this.context.resourceGeneration;
  }

  async getResourceRevisionManifest(
    knownGeneration?: string,
    knownRevisions: Partial<ResourceRevisionMap> = {},
  ): Promise<ResourceRevisionManifest> {
    const entries = await Promise.all(
      RESOURCE_MANIFEST_KINDS.map(
        async (resource) => [resource, await this.getResourceSnapshotRevision(resource)] as const,
      ),
    );
    const current = Object.fromEntries(entries) as ResourceRevisionMap;
    const reset = knownGeneration !== this.context.resourceGeneration;
    const revisions: Partial<ResourceRevisionMap> = {};
    for (const resource of RESOURCE_MANIFEST_KINDS) {
      if (reset || knownRevisions[resource] !== current[resource]) {
        revisions[resource] = current[resource];
      }
    }
    return { generation: this.context.resourceGeneration, reset, revisions };
  }

  async getScopedResourceRevisionManifest(
    knownGeneration: string | undefined,
    cursor: number,
    knownRevisions: Partial<ResourceRevisionMap> = {},
    requestedHighWater?: number,
  ): Promise<ScopedResourceRevisionManifest> {
    const highWater = Math.min(requestedHighWater ?? this.revision, this.revision);
    if (knownGeneration !== this.context.resourceGeneration) {
      const broad = await this.getResourceRevisionManifest(undefined, knownRevisions);
      return {
        generation: this.context.resourceGeneration,
        cursor: highWater,
        highWater,
        reset: true,
        resetResources: [...RESOURCE_MANIFEST_KINDS],
        changes: [],
        revisions: broad.revisions,
        hasMore: false,
      };
    }
    const oldest = this.journal[0]?.change.revision ?? highWater + 1;
    if (cursor < oldest - 1 || cursor > highWater) {
      const broad = await this.getResourceRevisionManifest(undefined, knownRevisions);
      return {
        generation: this.context.resourceGeneration,
        cursor: highWater,
        highWater,
        reset: true,
        resetResources: [...RESOURCE_MANIFEST_KINDS],
        changes: [],
        revisions: broad.revisions,
        hasMore: false,
      };
    }
    const pending: JournalEntry[] = [];
    let pageBytes = 0;
    for (const entry of this.journal) {
      if (entry.change.revision <= cursor || entry.change.revision > highWater) continue;
      const entryBytes = Buffer.byteLength(JSON.stringify(entry.change));
      if (pending.length >= 256 || (pending.length > 0 && pageBytes + entryBytes > 64 * 1024)) {
        break;
      }
      pending.push(entry);
      pageBytes += entryBytes;
    }
    const lastCursor = pending.at(-1)?.change.revision ?? cursor;
    const hasMore = lastCursor < highWater;
    if (hasMore) {
      const latestByResource = new Map<ResourceManifestKind, (typeof pending)[number]>();
      for (const entry of pending) {
        if (RESOURCE_MANIFEST_KINDS.includes(entry.change.resource as ResourceManifestKind)) {
          latestByResource.set(entry.change.resource as ResourceManifestKind, entry);
        }
      }
      const revisions: Partial<ResourceRevisionMap> = {};
      await Promise.all(
        Array.from(latestByResource.entries()).map(async ([resource, entry]) => {
          const revision = await entry.snapshotRevision?.catch(() => undefined);
          if (revision) revisions[resource] = revision;
        }),
      );
      return {
        generation: this.context.resourceGeneration,
        cursor: lastCursor,
        highWater,
        reset: false,
        resetResources: [],
        changes: foldRepeatedChanges(pending.map((entry) => entry.change)),
        revisions,
        hasMore: true,
      };
    }
    const current = await this.getResourceRevisionManifest(
      this.context.resourceGeneration,
      knownRevisions,
    );
    const resetResources: ResourceManifestKind[] = [];
    for (const resource of Object.keys(current.revisions) as ResourceManifestKind[]) {
      // These two collections establish the owner hierarchy for every scoped
      // read. Refresh them authoritatively before replaying dependent records.
      if (resource === "project" || resource === "environment") {
        resetResources.push(resource);
        continue;
      }
      const latestAccounted = Array.from(pending)
        .reverse()
        .find((entry) => entry.change.resource === resource);
      const accountedRevision = latestAccounted?.snapshotRevision
        ? await latestAccounted.snapshotRevision.catch(() => undefined)
        : undefined;
      if (!accountedRevision || accountedRevision !== current.revisions[resource]) {
        resetResources.push(resource);
      }
    }
    return {
      generation: this.context.resourceGeneration,
      cursor: lastCursor,
      highWater,
      reset: false,
      resetResources,
      changes: foldRepeatedChanges(pending.map((entry) => entry.change)),
      revisions: current.revisions,
      hasMore: false,
    };
  }

  /**
   * Revision-aware wrapper for existing snapshot commands. Their legacy shape
   * remains unchanged unless the caller supplies manifest knowledge.
   */
  async readConditionalResourceSnapshot<T>(
    resource: ResourceManifestKind,
    knownGeneration: string,
    knownRevision: ResourceSnapshotRevision,
    load: () => Promise<T> | T,
  ): Promise<ConditionalResourceSnapshot<T>> {
    const revision = await this.getResourceSnapshotRevision(resource);
    if (knownGeneration === this.context.resourceGeneration && knownRevision === revision) {
      return {
        status: "unchanged",
        generation: this.context.resourceGeneration,
        revision,
      };
    }
    const snapshot = await load();
    // Deliberately publish the pre-read revision. If a concurrent writer lands
    // during the read, the next event/manifest comparison still sees a mismatch
    // instead of incorrectly blessing a potentially older body as current.
    return {
      status: "changed",
      generation: this.context.resourceGeneration,
      revision,
      snapshot,
    };
  }
}
