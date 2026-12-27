import type {
  AnyCommandDef,
  EncodedArgsOf,
  EncodedResultOf,
} from "@orkestrator/protocol/contract/command";
import { incompatibility } from "@orkestrator/protocol/contract/errors";
import {
  applyProjectNotesSyncCommand,
  getProjectNotesSyncCommand,
} from "@orkestrator/protocol/contract/domains/ticket-sync";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import { isProjectNotesAuthor, PROJECT_NOTES_LIMITS } from "@orkestrator/protocol/project-notes";
import { RESOURCE_CHANGED_EVENT } from "@orkestrator/protocol/resource-events";

import type { KanbanStorage } from "../storage/index.js";
import { pairNodeProjects, type NodeProjectPair } from "./node-project-pairs.js";

const log = createLogger("nodes");

/**
 * The command node's side of project notes sync
 * (docs/architecture/backend-operations.md, "Project notes").
 *
 * For each project a connected leaf also has, it reads the leaf's text (or
 * only its digest, when it is the one both last held), decides with
 * `ProjectNotesStore.mergeRemote` and sends its own text back when the leaf
 * should follow. It compares texts, not a queue of changes: a machine that
 * was offline, a lost answer or a crash between the two machines is found
 * again as the same difference at the next pass. Passes run on (re)connect,
 * when either side's notes change, when the leaf's projects are read, and at
 * the node poll.
 *
 * Logs name machines' ids and counts, never a note's text.
 */

export interface NotesSyncLink {
  readonly connected: boolean;
  invokeCommand<C extends AnyCommandDef>(
    def: C,
    args: EncodedArgsOf<C>,
  ): Promise<EncodedResultOf<C>>;
}

export interface NotesSyncNode {
  nodeId: string;
  displayName: string;
  available: boolean;
  projects: Array<{ projectId: string; repositoryHint?: string }>;
  /** The node's projects have not been read yet, so none pairs for now. */
  summaryPending?: boolean;
}

export interface NodeNotesSyncDeps {
  selfId(): Promise<string>;
  selfName(): Promise<string>;
  link(nodeId: string): NotesSyncLink | null;
  nodes(): Promise<NotesSyncNode[]>;
  localProjects(): Promise<Array<{ id: string; gitUrl?: string | null }>>;
  notes: KanbanStorage["projectNotes"];
  /** Whether this node is a command node now; a leaf syncs nothing itself. */
  isCommandNode(): boolean;
  debounceMs?: number;
  retryDelayMs?: number;
}

/** Notes edited while a pass runs move the revision; past this many the next pass goes on. */
const MAX_ATTEMPTS = 4;
const MAX_RETRY_DELAY_MS = 60_000;

/** Which projects a pass covers: all, or those one of these ids names on either side. */
type Wanted = "all" | Set<string>;

export class NodeNotesSync {
  private readonly running = new Map<string, Promise<void>>();
  private readonly wanted = new Map<string, Wanted>();
  private readonly retries = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly delays = new Map<string, number>();
  private readonly olderNodes = new Set<string>();
  private readonly changed = new Set<string>();
  private pending: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(private readonly deps: NodeNotesSyncDeps) {}

  dispose(): void {
    this.disposed = true;
    if (this.pending) clearTimeout(this.pending);
    this.pending = null;
    for (const timer of this.retries.values()) clearTimeout(timer);
    this.retries.clear();
  }

  /** Read-model events from a node's stream. */
  handleNodeEvent(event: string, payload: unknown, nodeId: string): void {
    if (event === "native-event-stream-connected" || event === "resync") {
      void this.sync(nodeId);
      return;
    }
    if (event !== RESOURCE_CHANGED_EVENT) return;
    const change = payload as { resource?: unknown; id?: unknown } | null;
    if (change?.resource === "project-notes" && typeof change.id === "string") {
      void this.sync(nodeId, change.id);
    }
  }

  /** A project's notes changed here: send them to every machine with the project shortly. */
  noteLocalChange(projectId: string): void {
    if (this.disposed || !this.deps.isCommandNode()) return;
    this.changed.add(projectId);
    if (this.pending) return;
    this.pending = setTimeout(() => {
      this.pending = null;
      const projects = [...this.changed];
      this.changed.clear();
      void this.deps
        .nodes()
        .then((nodes) => {
          for (const node of nodes) {
            if (!node.available) continue;
            for (const id of projects) void this.sync(node.nodeId, id);
          }
        })
        // The node poll finds the difference again.
        .catch(() => undefined);
    }, this.deps.debounceMs ?? 250);
    this.pending.unref?.();
  }

  /**
   * Syncs one node's copies, or only the project an id names. Calls during a
   * run join it, and what they asked for is covered before it ends.
   */
  sync(nodeId: string, projectId?: string): Promise<void> {
    if (this.disposed || !this.deps.isCommandNode()) return Promise.resolve();
    const wanted = this.wanted.get(nodeId);
    if (projectId === undefined) this.wanted.set(nodeId, "all");
    else if (wanted !== "all") this.wanted.set(nodeId, (wanted ?? new Set()).add(projectId));
    const running = this.running.get(nodeId);
    if (running) return running;
    const run = this.run(nodeId).finally(() => this.running.delete(nodeId));
    this.running.set(nodeId, run);
    return run;
  }

  private async run(nodeId: string): Promise<void> {
    for (;;) {
      const wanted = this.wanted.get(nodeId);
      if (!wanted || this.disposed) return;
      this.wanted.delete(nodeId);
      try {
        await this.syncOnce(nodeId, wanted);
        this.delays.delete(nodeId);
      } catch (error) {
        log.warn("notes-sync.failed", { nodeId, error: formatLogError(error, { message: false }) });
        this.retry(nodeId);
        return;
      }
    }
  }

  private retry(nodeId: string): void {
    if (this.disposed || this.retries.has(nodeId) || !this.deps.link(nodeId)?.connected) return;
    const delay = Math.min(
      MAX_RETRY_DELAY_MS,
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

  private async syncOnce(nodeId: string, wanted: Wanted): Promise<void> {
    const link = this.deps.link(nodeId);
    if (!link?.connected) return;
    const node = (await this.deps.nodes()).find((entry) => entry.nodeId === nodeId);
    // The read of the node's projects announces itself, and the pass runs then.
    if (!node || node.summaryPending) return;
    const controllerId = await this.deps.selfId();
    let failure: { error: unknown } | undefined;
    for (const pair of pairNodeProjects(await this.deps.localProjects(), node.projects)) {
      if (this.disposed || this.deps.link(nodeId) !== link || !link.connected) return;
      if (wanted !== "all" && !wanted.has(pair.projectId) && !wanted.has(pair.leafProjectId)) {
        continue;
      }
      try {
        await this.syncProject(link, node, pair, controllerId);
        this.olderNodes.delete(nodeId);
      } catch (error) {
        if (
          incompatibility(error, getProjectNotesSyncCommand.name)?.code === "unknown-command" ||
          incompatibility(error, applyProjectNotesSyncCommand.name)?.code === "unknown-command"
        ) {
          // It keeps its own notes until it is updated.
          if (!this.olderNodes.has(nodeId)) log.info("notes-sync.older-node", { nodeId });
          this.olderNodes.add(nodeId);
          return;
        }
        // One project's failure does not hold back the others.
        failure ??= { error };
      }
    }
    if (failure) throw failure.error;
  }

  private async syncProject(
    link: NotesSyncLink,
    node: NotesSyncNode,
    pair: NodeProjectPair,
    controllerId: string,
  ): Promise<void> {
    const { notes } = this.deps;
    const { projectId, leafProjectId } = pair;
    let known = notes.sharedDigest(projectId, node.nodeId, leafProjectId);
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      const remote = await link.invokeCommand(getProjectNotesSyncCommand, {
        controllerId,
        projectId: leafProjectId,
        ...(known ? { knownDigest: known } : {}),
      });
      if ((remote.content?.length ?? 0) > PROJECT_NOTES_LIMITS.maxChars) {
        log.warn("notes-sync.too-long", { nodeId: node.nodeId, projectId });
        return;
      }
      const result = notes.mergeRemote(projectId, {
        nodeId: node.nodeId,
        nodeName: node.displayName,
        projectId: leafProjectId,
        revision: remote.revision,
        digest: remote.digest,
        ...(remote.content === undefined ? {} : { content: remote.content }),
        savedAt: remote.savedAt,
        ...(isProjectNotesAuthor(remote.savedBy) ? { savedBy: remote.savedBy } : {}),
      });
      if (result.action === "reread") {
        known = undefined;
        continue;
      }
      if (result.action !== "send") return;
      const { note, conflict } = result;
      if (conflict) log.info("notes-sync.conflict", { nodeId: node.nodeId, projectId });
      if (note.content.length > PROJECT_NOTES_LIMITS.maxChars) {
        log.warn("notes-sync.too-long", { nodeId: node.nodeId, projectId });
        return;
      }
      const machine = note.machine ?? { nodeId: controllerId, name: await this.deps.selfName() };
      notes.recordSending(projectId, node.nodeId, leafProjectId, {
        content: note.content,
        revision: remote.revision,
      });
      const { applied } = await link.invokeCommand(applyProjectNotesSyncCommand, {
        controllerId,
        projectId: leafProjectId,
        content: note.content,
        savedAt: note.updatedAt,
        ...(note.savedBy ? { savedBy: note.savedBy } : {}),
        // Written there in the first place: to that machine it is its own.
        ...(machine.nodeId === node.nodeId ? {} : { machine }),
        expectedRevision: remote.revision,
        ...(conflict ? { setAside: true } : {}),
      });
      if (applied) {
        notes.recordShared(projectId, node.nodeId, leafProjectId, note.content);
        return;
      }
      // Edited there since it was read: compare again.
    }
    throw new Error("Notes kept changing during sync");
  }
}
