import { DEFAULT_TICKET_PRIORITY } from "@orkestrator/protocol/ticket-priority";
import { createHash } from "node:crypto";

import { normalizeTicketContent } from "@orkestrator/protocol/ticket-sections";
import { parseTicketSyncItem, ticketUpdatedAt } from "@orkestrator/protocol/ticket-sync";
import { createLogger } from "@orkestrator/protocol/logger";

import { type BuildTicketHolds, NO_BUILD_TICKET_HOLDS } from "../build-pipeline/index.js";
import type { StorageContext } from "./context.js";
import type { StorageFiles } from "./files.js";
import {
  nextTicketNumber,
  numberedByCommandNode,
  settleTicketNumbers,
  temporaryTicketNumber,
  type TicketSequence,
} from "./kanban-numbers.js";
import { KanbanProjectRemovalStore } from "./kanban-project-removal.js";
import {
  emptyKanbanSyncStore,
  imageRef,
  parseKanbanSyncStore,
  stampTicketChange,
  ticketSnapshot,
  touchTicket,
  type KanbanSyncStore,
} from "./kanban-sync.js";
import { fs, nowIso, type KanbanTask } from "./shared.js";

const log = createLogger("storage");

/** The fields of a ticket that a column's order and a label's spelling are decided against. */
export type KanbanTicketFacts = Pick<
  KanbanTask,
  "id" | "projectId" | "status" | "order" | "labels"
>;

function ticketFacts(
  { id, projectId, status }: Pick<KanbanTicketFacts, "id" | "projectId" | "status">,
  order: unknown,
  labels: unknown,
): KanbanTicketFacts {
  return {
    id,
    projectId,
    status,
    order: typeof order === "number" && Number.isFinite(order) ? order : -1,
    ...(Array.isArray(labels)
      ? { labels: labels.filter((label): label is string => typeof label === "string") }
      : {}),
  };
}

/**
 * A stored row as current content. Every stored row has sections (rows
 * written before them were given theirs once, `upgradeKanbanTaskRecords`).
 * When a writer changed a text mirror without them, the `sectionsBasis`
 * fingerprint no longer matches and the sections are rebuilt from the text,
 * keeping the results of criteria whose text did not change; nothing is
 * written back until the ticket next changes. A row without `updatedAt`
 * (written before it existed) reads as last updated when it was created.
 */
export function normalizeKanbanTask(task: KanbanTask): KanbanTask {
  const content = normalizeTicketContent(task, { now: task.createdAt });
  return {
    ...task,
    ...content,
    priority: task.priority ?? DEFAULT_TICKET_PRIORITY,
    updatedAt: ticketUpdatedAt(task),
  };
}

/**
 * The Kanban board's shared store access: its lease, its reads, and the one
 * commit that saves the board with the sync store. `KanbanRepository` (the
 * board) and `KanbanSyncRepository` (sync across machines) both hold this
 * one instance, so every board write takes the same lease and every local
 * change is stamped for sync the same way.
 */
export class KanbanBoardStore {
  /** Project removal's content fence, image journal and sidecar cleanup. */
  readonly removal: KanbanProjectRemovalStore;

  constructor(
    private readonly context: StorageContext,
    private readonly files: StorageFiles,
    /**
     * The tickets whose column an unfinished build holds
     * (`build-pipeline/ticket-hold.ts`). Read without a lease, so it is safe
     * inside `enqueue`.
     */
    readonly ticketsHeldByBuilds: BuildTicketHolds = NO_BUILD_TICKET_HOLDS,
  ) {
    this.removal = new KanbanProjectRemovalStore(context, files);
  }

  /**
   * Serializes the complete Kanban read-modify-write transaction both within
   * this service instance and across backend processes sharing the data
   * directory. Background PR reconciliation and foreground edits otherwise
   * risk saving independent stale snapshots over each other.
   */
  enqueue<T>(operation: () => Promise<T>): Promise<T> {
    return this.context.serialize(this.files.kanbanFile(), "Kanban storage", operation);
  }

  private ticketSequences(): TicketSequence[] {
    return (
      this.context.loadStoreStrict<TicketSequence[]>(this.files.kanbanNumbersFile())?.value ?? []
    );
  }

  private projectName(projectId: string): string {
    const project = this.context.loadStoreRow(this.files.projectsFile(), projectId) as
      { name?: unknown } | undefined;
    return typeof project?.name === "string" ? project.name : "task";
  }

  /**
   * Gives each new row its number and answers the sequences to save with
   * them, without saving anything: the caller writes them in the same commit
   * as the rows, so a create that does not land consumes no number. On a board
   * a command node numbers, a new row gets a temporary reference instead.
   */
  private assignTicketNumbers(
    tasks: KanbanTask[],
    store: KanbanSyncStore,
  ): TicketSequence[] | undefined {
    let sequences: TicketSequence[] | undefined;
    for (const task of tasks) {
      const { projectId } = task;
      if (numberedByCommandNode(store, projectId)) {
        task.ticketNumber = temporaryTicketNumber(task.id, this.shownNumbers(projectId));
        continue;
      }
      sequences ??= this.ticketSequences();
      task.ticketNumber = nextTicketNumber(sequences, projectId, () => this.projectName(projectId));
    }
    return sequences;
  }

  private shownNumbers(projectId: string): Set<string> {
    const rows =
      this.context.loadStoreRowFieldsByOwner(this.files.kanbanFile(), projectId, [
        "ticketNumber",
      ]) ?? this.projectRows(projectId);
    return new Set(
      rows.flatMap(({ ticketNumber }) => (typeof ticketNumber === "string" ? [ticketNumber] : [])),
    );
  }

  /**
   * Settles the numbers of these projects' rows in `tasks`, the whole board
   * (`settleTicketNumbers`), and answers whether any changed. Called under the
   * board lease, inside the atomic scope that then saves `tasks` and `store`,
   * so the numbers, their counter and what they follow from commit together.
   */
  settleTicketNumbers(
    tasks: readonly KanbanTask[],
    projectIds: Iterable<string>,
    store: KanbanSyncStore,
  ): boolean {
    const sequences = this.ticketSequences();
    const before = JSON.stringify(sequences);
    let changed = false;
    for (const projectId of new Set(projectIds)) {
      const projectName = () => this.projectName(projectId);
      if (settleTicketNumbers({ tasks, projectId, store, sequences, projectName })) changed = true;
    }
    if (JSON.stringify(sequences) !== before) {
      this.context.saveJsonNow(this.files.kanbanNumbersFile(), sequences);
    }
    return changed;
  }

  async removeTicketSequences(remove: (projectId: string) => boolean): Promise<void> {
    const sequences = this.ticketSequences();
    const kept = sequences.filter((row) => !remove(row.projectId));
    if (kept.length !== sequences.length)
      await this.context.saveSensitiveJson(this.files.kanbanNumbersFile(), kept);
  }

  /** Every board's rows, as stored. */
  loadTasks(): Promise<KanbanTask[]> {
    return this.context.loadJson<KanbanTask[]>(this.files.kanbanFile(), () => []);
  }

  /**
   * One ticket's row as stored, a fresh copy the caller may change, or null.
   * Reads that row alone. A store held whole as a document (a legacy board
   * with a repeated id) answers its first ticket with that id, as a whole
   * read's `find` did.
   */
  task(taskId: string): KanbanTask | null {
    const stored = this.context.loadStoreRow(this.files.kanbanFile(), taskId) as
      KanbanTask | undefined;
    return stored && stored.id === taskId ? stored : null;
  }

  /** The first ticket with this id in the specified project. */
  projectTask(projectId: string, taskId: string): KanbanTask | null {
    const task = this.task(taskId);
    if (task?.projectId === projectId) return task;
    if (this.usesWholeBoard()) {
      return this.projectRows(projectId).find((task) => task.id === taskId) ?? null;
    }
    return null;
  }

  /** A document or buffered board can contain multiple occurrences of one id. */
  usesWholeBoard(): boolean {
    const file = this.files.kanbanFile();
    return this.context.atomicScopeBuffers(file) || this.context.storeHeldAsDocument(file);
  }

  /**
   * One project's rows as stored, fresh copies, in stored order. Indexed, so
   * it reads one board without parsing every project's. For what a column or
   * a label spelling is decided against.
   */
  projectRows(projectId: string): KanbanTask[] {
    return this.context
      .loadStoreRowsByOwner<KanbanTask>(this.files.kanbanFile(), projectId)
      .filter((task) => task.projectId === projectId);
  }

  /**
   * What a column's next order and a label's spelling are decided against:
   * each of one project's tickets' id, status, order and labels. Read by
   * SQLite from the project's rows without decoding them here, so a column
   * move or a create parses only its own ticket (efficiency 2001, S-2). A
   * board held whole, or buffered by an atomic scope, reads its rows instead.
   */
  projectTicketFacts(projectId: string): KanbanTicketFacts[] {
    const fields = this.context.loadStoreRowFieldsByOwner(
      this.files.kanbanFile(),
      projectId,
      ["id", "projectId", "status"],
      ["order", "labels"],
    );
    if (!fields) {
      return this.projectRows(projectId).map((task) => ticketFacts(task, task.order, task.labels));
    }
    const facts: KanbanTicketFacts[] = [];
    for (const row of fields) {
      if (row.projectId !== projectId || typeof row.id !== "string") continue;
      facts.push(
        ticketFacts(
          { id: row.id, projectId, status: row.status as KanbanTask["status"] },
          typeof row.order === "string" ? (JSON.parse(row.order) as unknown) : undefined,
          typeof row.labels === "string" ? (JSON.parse(row.labels) as unknown) : undefined,
        ),
      );
    }
    return facts;
  }

  /**
   * The first ticket of a project's board linked to an environment, in board
   * order. Selects by link fields and loads the body in one SQLite snapshot.
   * A board held whole, or buffered by an atomic scope, reads its rows instead.
   */
  taskForEnvironment(projectId: string, environmentId: string): KanbanTask | null {
    return this.context.database.readSnapshot(() => {
      const fields = this.context.loadStoreRowFieldsByOwner(this.files.kanbanFile(), projectId, [
        "id",
        "projectId",
        "environmentId",
      ]);
      if (!fields) {
        return (
          this.projectRows(projectId).find(
            (row) => row.environmentId === environmentId && typeof row.id === "string",
          ) ?? null
        );
      }
      const match = fields.find(
        (row) =>
          row.projectId === projectId &&
          row.environmentId === environmentId &&
          typeof row.id === "string",
      );
      if (typeof match?.id !== "string") return null;
      const task = this.task(match.id);
      return task?.projectId === projectId && task.environmentId === environmentId ? task : null;
    });
  }

  /** The board's committed revision, read without loading it; null before its first write. */
  revision(): number | null {
    const store = this.context.storeForFile(this.files.kanbanFile());
    return store ? this.context.database.storeRevision(store) : null;
  }

  /** One project's rows, normalized; indexed, so it reads one board without parsing every project's. */
  projectTasks(projectId: string): KanbanTask[] {
    return this.projectRows(projectId).map(normalizeKanbanTask);
  }

  /** The sync store, minted (not yet saved) when there is none. */
  async loadSyncStore(): Promise<{ store: KanbanSyncStore; fresh: boolean }> {
    const stored = parseKanbanSyncStore(
      await this.context.loadJson<unknown>(this.files.kanbanSyncFile(), () => null),
    );
    return stored
      ? { store: stored, fresh: false }
      : { store: emptyKanbanSyncStore(), fresh: true };
  }

  /**
   * Saves the changed tickets with each change stamped for sync
   * (`kanban-sync.ts`), in one commit with the sync store. Call inside the
   * Kanban lease. Each change names a ticket's row before (null when created)
   * and the row being saved (null when deleted). A leaf's outbox that is full
   * refuses the write. A change to the ticket's content or state also
   * refreshes its `updatedAt` (`touchTicket`); a move within its column does
   * not.
   *
   * Only the changed tickets' rows are written (efficiency 2001, S-2): the
   * other rows of the board are neither parsed nor serialized. A created
   * ticket's row goes last, as a pushed item did. A board that cannot take a
   * row write (held whole as a document, absent, or inside an atomic scope)
   * is read and saved whole instead, with the changes applied to it by id.
   */
  async commit(
    changes: ReadonlyArray<{ before: KanbanTask | null; stored: KanbanTask | null }>,
    loaded?: { store: KanbanSyncStore; fresh: boolean },
  ): Promise<void> {
    for (const { before, stored } of changes) {
      if (before && stored && before.id !== stored.id) {
        throw new Error("Kanban task ID cannot change");
      }
    }
    const { store, fresh } = loaded ?? (await this.loadSyncStore());
    const sequence = store.nextSeq;
    const now = nowIso();
    let queued = false;
    for (const change of changes) {
      touchTicket({
        before: change.before,
        after: change.stored ? normalizeKanbanTask(change.stored) : null,
        stored: change.stored,
        now,
      });
      const controllers = stampTicketChange(store, {
        before: change.before,
        after: change.stored ? normalizeKanbanTask(change.stored) : null,
        stored: change.stored,
        now,
      });
      // Reject values that peers cannot read before either store is committed.
      if (change.stored) {
        parseTicketSyncItem({
          ...ticketSnapshot(normalizeKanbanTask(change.stored)),
          images: (change.stored.images ?? []).map((image) => imageRef(image)),
        });
      }
      if (controllers.length) queued = true;
    }
    const syncChanged = fresh || queued || store.nextSeq !== sequence || loaded !== undefined;
    const rows = changes.map((change) => ({
      key: (change.stored ?? change.before)!.id,
      value: change.stored ?? undefined,
    }));
    // One transaction: the rows, their ticket counter and the sync document
    // commit together or not at all. `updateStoreRows` writes nothing when it
    // answers false, and the counter is saved only after it succeeds, so the
    // whole-board fallback below saves it with the board instead.
    let sequences: TicketSequence[] | undefined;
    const committed = this.context.database.transaction(() => {
      sequences = this.assignTicketNumbers(
        changes.flatMap(({ before, stored }) => (!before && stored ? [stored] : [])),
        store,
      );
      if (!this.context.updateStoreRows(this.files.kanbanFile(), rows, { archive: "leave" })) {
        return false;
      }
      if (sequences) this.context.saveJsonNow(this.files.kanbanNumbersFile(), sequences);
      if (syncChanged) this.context.saveJsonNow(this.files.kanbanSyncFile(), store);
      return true;
    });
    if (committed) return;
    const tasks = await this.loadTasks();
    for (const change of changes) {
      const id = (change.stored ?? change.before)!.id;
      const index = tasks.findIndex((task) => task.id === id);
      if (!change.stored) {
        // A board held whole may repeat an id; deleting removes every copy.
        for (let at = tasks.length - 1; at >= 0; at -= 1) {
          if (tasks[at]!.id === id) tasks.splice(at, 1);
        }
      } else if (index < 0) {
        tasks.push(change.stored);
      } else {
        tasks[index] = change.stored;
      }
    }
    await this.context.atomically(async () => {
      await this.context.saveJson(this.files.kanbanFile(), tasks);
      if (sequences) this.context.saveJsonNow(this.files.kanbanNumbersFile(), sequences);
      if (syncChanged) await this.context.saveJson(this.files.kanbanSyncFile(), store);
    });
  }

  // A deletion retains only the last publication restriction, not ticket content.
  // Save it before removing the row so Verify can read it without the pipeline lock.
  deletedDeliveryFile(taskId: string): string {
    const key = createHash("sha256").update(taskId).digest("hex");
    return `${this.files.kanbanFile()}.delivery/${key}.json`;
  }

  async removeImageFilesBestEffort(imageIds: string[]): Promise<void> {
    await Promise.all(
      imageIds.map(async (imageId) => {
        for (let attempt = 0; attempt < 2; attempt += 1) {
          try {
            await fs.rm(this.files.kanbanImageFile(imageId), { force: true });
            return;
          } catch {
            if (attempt === 1) {
              // The authoritative metadata no longer references this image.
              // Keep the committed mutation successful; after the bounded
              // retries the remaining orphan is safe to remove later.
              log.warn("kanban.image-cleanup-failed");
            }
          }
        }
      }),
    );
  }
}
