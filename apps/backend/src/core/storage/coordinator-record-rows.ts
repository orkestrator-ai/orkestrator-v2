import type {
  CoordinatorWorkflowAssociation,
  CoordinatorWorkspace,
} from "@orkestrator/protocol/coordinator";
import type { CoordinatorActionReceipt } from "@orkestrator/protocol/coordinator-surfaces";
import type { StorageMigration } from "./database.js";

/**
 * How the `coordinators` store holds its records: one row per workspace, work
 * record (`workflows`) and action receipt, beside a small document with the
 * store's version and revision.
 *
 * Until schema version 17 the work records and receipts were arrays inside
 * that document, so every change, a workspace-only one included, rewrote all of
 * them. Readers still work with arrays, in the same order: a row keeps its
 * position when it changes and a new one goes last.
 */

/** The store as `CoordinatorsRepository` works on it under the store's lease. */
export interface CoordinatorStore {
  version: 1;
  revision: number;
  workspaces: Record<string, CoordinatorWorkspace>;
  workflows: CoordinatorWorkflowAssociation[];
  actionReceipts: CoordinatorActionReceipt[];
  /**
   * Nothing is stored, or it could not be read as this version, so the store
   * reads as empty and the next save replaces it whole. Writing single rows
   * instead would leave the unread ones beside them.
   */
  replaceStored?: true;
}

/**
 * Everything one change to a loaded {@link CoordinatorStore} touched. A record
 * both changed and removed (cleanup may clear one the same change just added or
 * finished) is removed.
 */
export interface CoordinatorStoreChange {
  /** Project ids; one the store no longer holds is deleted. */
  workspaces?: readonly string[];
  workflows?: readonly CoordinatorWorkflowAssociation[];
  removedWorkflows?: readonly CoordinatorWorkflowAssociation[];
  receipts?: readonly CoordinatorActionReceipt[];
  removedReceipts?: readonly CoordinatorActionReceipt[];
}

type RecordCollection = "workflows" | "actionReceipts";
type StoredRecord = Record<string, unknown>;

const RECORD_COLLECTIONS: readonly RecordCollection[] = ["workflows", "actionReceipts"];

function isRecord(value: unknown): value is StoredRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The row key of a work record: its id. An id JavaScript would move to the
 * front of an object (`"12"`), or that names its prototype, is prefixed so
 * assembling the rows keeps their order and loses none.
 */
function workflowKey(record: StoredRecord): string | undefined {
  if (typeof record.id !== "string") return undefined;
  return /^(?:\d+$|__proto__$|#)/.test(record.id) ? `#${record.id}` : record.id;
}

/** A receipt is identified by its coordinator and request; JSON keeps the pair unambiguous. */
function receiptKey(record: StoredRecord): string | undefined {
  return typeof record.coordinatorId === "string" && typeof record.requestId === "string"
    ? JSON.stringify([record.coordinatorId, record.requestId])
    : undefined;
}

const KEYS: Record<RecordCollection, (record: StoredRecord) => string | undefined> = {
  workflows: workflowKey,
  actionReceipts: receiptKey,
};

/**
 * The stored key of a loaded record whose key is not the one its fields give:
 * only the later of two records an older array held under one identity.
 */
const unusualKeys = new WeakMap<object, string>();

function rowKey(collection: RecordCollection, record: object): string | undefined {
  return unusualKeys.get(record) ?? KEYS[collection](record as StoredRecord);
}

/** `records` by row key, in order. One without an identity is left out: no reader ever returned it. */
function keyRecords(collection: RecordCollection, records: readonly unknown[]): StoredRecord {
  const keyed: StoredRecord = {};
  for (const record of records) {
    const key = isRecord(record) ? rowKey(collection, record) : undefined;
    if (key === undefined) continue;
    let unique = key;
    for (let copy = 2; Object.hasOwn(keyed, unique); copy += 1) unique = `${key}#${copy}`;
    keyed[unique] = record;
  }
  return keyed;
}

/**
 * The records of one stored collection that `accept` recognises, in order.
 * Throws for an array: version 17 left none, and reading one as empty would
 * let the next save delete every record in it.
 */
export function readCoordinatorRecords<T extends object>(
  collection: RecordCollection,
  stored: unknown,
  accept: (record: unknown) => record is T,
): T[] {
  if (stored === undefined || stored === null) return [];
  if (!isRecord(stored)) {
    throw new Error(`The coordinator store holds its ${collection} in an unsupported layout`);
  }
  const records: T[] = [];
  for (const [key, record] of Object.entries(stored)) {
    if (!accept(record)) continue;
    if (KEYS[collection](record as StoredRecord) !== key) unusualKeys.set(record, key);
    records.push(record);
  }
  return records;
}

/** The whole value to persist for `store`, for a save that cannot write single rows. */
export function storedCoordinatorStore(store: CoordinatorStore): StoredRecord {
  return {
    version: store.version,
    revision: store.revision,
    workspaces: store.workspaces,
    workflows: keyRecords("workflows", store.workflows),
    actionReceipts: keyRecords("actionReceipts", store.actionReceipts),
  };
}

/** The rows `change` writes and deletes (`value: undefined`), deletions first. */
export function coordinatorChangeRows(
  store: CoordinatorStore,
  change: CoordinatorStoreChange,
): Array<{ collection: string; key: string; value: unknown }> {
  const rows: Array<{ collection: string; key: string; value: unknown }> = [];
  const removed = new Set<object>([
    ...(change.removedWorkflows ?? []),
    ...(change.removedReceipts ?? []),
  ]);
  const push = (collection: RecordCollection, records: readonly object[], remove: boolean) => {
    for (const record of records) {
      if (!remove && removed.has(record)) continue;
      const key = rowKey(collection, record);
      if (key === undefined) throw new Error("A coordinator record has no identity to store it by");
      rows.push({ collection, key, value: remove ? undefined : record });
    }
  };
  push("workflows", change.removedWorkflows ?? [], true);
  push("actionReceipts", change.removedReceipts ?? [], true);
  for (const projectId of change.workspaces ?? []) {
    rows.push({ collection: "workspaces", key: projectId, value: store.workspaces[projectId] });
  }
  push("workflows", change.workflows ?? [], false);
  push("actionReceipts", change.receipts ?? [], false);
  return rows;
}

/** A stored `coordinators` value with its record arrays turned into keyed rows. Idempotent. */
export function keyStoredCoordinatorRecords(stored: unknown): unknown {
  if (!isRecord(stored)) return stored;
  const keyed = (collection: RecordCollection) => {
    const records = stored[collection];
    if (isRecord(records)) return records;
    return keyRecords(collection, Array.isArray(records) ? records : []);
  };
  return {
    ...stored,
    workflows: keyed("workflows"),
    actionReceipts: keyed("actionReceipts"),
  };
}

/**
 * `next`, a keyed `coordinators` value, in the shape of `copy`, a retired JSON
 * copy of the store: those keep the arrays they were archived with. Pruning an
 * array against keyed rows would find nothing in common and clear it.
 */
export function coordinatorStoreInArchivedShape(copy: unknown, next: unknown): unknown {
  if (!isRecord(copy) || !isRecord(next)) return next;
  return withRecordArrays(
    next,
    RECORD_COLLECTIONS.filter((collection) => Array.isArray(copy[collection])),
  );
}

/**
 * A stored `coordinators` value with its records as arrays, the shape retired
 * JSON copies keep. Whether a save removed anything from those copies has to
 * be asked in this shape: a receipt has no `id`, so an edited one counts as
 * removed from an array, while under its row key it only looks changed.
 */
export function coordinatorStoreWithRecordArrays(stored: unknown): unknown {
  return isRecord(stored) ? withRecordArrays(stored, RECORD_COLLECTIONS) : stored;
}

function withRecordArrays(
  stored: StoredRecord,
  collections: readonly RecordCollection[],
): StoredRecord {
  const shaped = { ...stored };
  for (const collection of collections) {
    const records = stored[collection];
    if (isRecord(records)) shaped[collection] = Object.values(records);
  }
  return shaped;
}

export const COORDINATOR_RECORD_ROWS_VERSION = 17;

export const coordinatorRecordRowsMigration: StorageMigration = {
  version: COORDINATOR_RECORD_ROWS_VERSION,
  name: "coordinator-record-rows",
  up({ database }) {
    // Absent or unreadable: there is no record to move.
    const coordinators = database.readStoreValueInTransaction("coordinators");
    if (!coordinators) return;
    database.writeStoreInTransaction(
      "coordinators",
      keyStoredCoordinatorRecords(coordinators.value),
    );
  },
};
