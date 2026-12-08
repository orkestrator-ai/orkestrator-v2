/**
 * The manifest generation and revision a node scope's light lists were last
 * read at (UI-performance item 2005, PL-1), so the next read of the same list
 * can name them and be answered `unchanged`, without the body.
 *
 * Each entry is tied to the exact rows it describes: the store's array as the
 * accepted read left it. A read may name the entry only while the store still
 * holds that array; any write to the store since (a mutation, a single-row
 * update, an optimistic change) means the rows are no longer the read's, and
 * the next read asks for the list. An `unchanged` answer therefore confirms
 * the rows the store holds, which become authoritative.
 *
 * A scope hydrated from its local snapshot (`node-snapshots.ts`) seeds the
 * projects entry from the snapshot when the snapshot holds the rows whole, so
 * a reload of an unchanged node confirms them with no body.
 *
 * Lists read one project at a time (environments, build pipelines) hold their
 * revision per project instead ("parts", `recordListPart`): each project's
 * entry is tied to that project's rows, element by element, so a write to one
 * project leaves the others' revisions usable. Environments are tied by row
 * identity (the store reuses an unchanged row's object); pipelines by
 * `id@revision` tokens (`pipelineListTokens`), since they are backend-owned and
 * a point read that fills in a pipeline's detail does not change it. The
 * sealed list cache (`list-cache.ts`) seeds these on a reload.
 */
import {
  UNKNOWN_LIST_REVISION,
  type ConditionalListRead,
  type ListRevisionKnowledge,
} from "@/lib/backend/projects-environments";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { defineScopedSlot } from "@/lib/node-scope-slots";

/** The lists whose revisions are held. */
export type ListRevisionKey = "project";

interface HeldListRevision extends ListRevisionKnowledge {
  /** The store's rows this revision describes, by identity. */
  readonly rows: unknown;
  /**
   * For a list read in parts (environments, one read per project), the parts
   * the rows cover. A part outside it was never read at this revision.
   */
  readonly parts?: ReadonlySet<string>;
}

const heldRevisions = defineScopedSlot(
  "list-revisions",
  () => new Map<ListRevisionKey, HeldListRevision>(),
);

/**
 * Records that `rows` (the store's array) are `key`'s list at `knowledge`;
 * `parts` names the parts they cover when the list is read in parts.
 */
export function recordListRevision(
  scope: NodeScope,
  key: ListRevisionKey,
  knowledge: ListRevisionKnowledge | null,
  rows: unknown,
  parts?: Iterable<string>,
): void {
  const held = heldRevisions(scope);
  if (!knowledge) {
    held.delete(key);
    return;
  }
  held.set(key, {
    generation: knowledge.generation,
    revision: knowledge.revision,
    rows,
    ...(parts === undefined ? {} : { parts: new Set(parts) }),
  });
}

/** Forgets what is held for `key`. */
export function forgetListRevision(scope: NodeScope, key: ListRevisionKey): void {
  heldRevisions(scope).delete(key);
}

/**
 * What a read of `key` (or of its `part`) may name while the store holds
 * `rows`, or `null` when nothing is held, the store has been written since, or
 * the held rows do not cover `part`.
 */
export function listRevisionFor(
  scope: NodeScope,
  key: ListRevisionKey,
  rows: unknown,
  part?: string,
): ListRevisionKnowledge | null {
  const held = heldRevisions(scope).get(key);
  if (!held || held.rows !== rows) return null;
  if (part !== undefined && held.parts !== undefined && !held.parts.has(part)) return null;
  return { generation: held.generation, revision: held.revision };
}

/** A list read's reads: the conditional one may be missing (an injected or older reader). */
export interface ConditionalListReader<T> {
  full(): Promise<T[]>;
  conditional?: (known: ListRevisionKnowledge) => Promise<ConditionalListRead<T>>;
}

/**
 * Reads `key`'s list for a store holding `rowsAtRequest`: conditionally, naming
 * the held revision when it still describes those rows (else
 * `UNKNOWN_LIST_REVISION`, which learns the revision). Returns the rows to
 * install and the knowledge to record once they are accepted; on `unchanged`
 * the rows are `rowsAtRequest` themselves, now confirmed. `null` when the
 * answer was `unchanged` but `currentRows()` has moved on from them, so there
 * is nothing to install.
 */
export async function readListRows<T>(
  scope: NodeScope,
  key: ListRevisionKey,
  rowsAtRequest: T[],
  reader: ConditionalListReader<T>,
  currentRows: () => T[],
): Promise<{ rows: T[]; knowledge: ListRevisionKnowledge | null } | null> {
  if (!reader.conditional) return { rows: await reader.full(), knowledge: null };
  const known = listRevisionFor(scope, key, rowsAtRequest);
  const answer = await reader.conditional(known ?? UNKNOWN_LIST_REVISION);
  if (answer.status === "changed") return { rows: answer.rows, knowledge: answer.knowledge };
  if (!known || currentRows() !== rowsAtRequest) return null;
  return {
    rows: rowsAtRequest,
    knowledge: { generation: answer.generation, revision: answer.revision },
  };
}

// --- Per-project parts -----------------------------------------------------------

/** The lists read and held one project at a time. */
export type ListPartKey = "environment" | "pipeline";

let nextClearEpoch = 0;
let windowClearEpoch = 0;
const nodeClearEpochs = new Map<string, number>();

export function listCacheClearEpoch(nodeId: string): number {
  return nodeClearEpochs.get(nodeId) ?? windowClearEpoch;
}

/** Synchronously invalidates observations and jobs admitted under the old credential. */
export function invalidateListCache(nodeId?: string): void {
  const epoch = ++nextClearEpoch;
  if (nodeId !== undefined && nodeClearEpochs.size < 128) {
    nodeClearEpochs.set(nodeId, epoch);
  } else {
    windowClearEpoch = epoch;
    nodeClearEpochs.clear();
  }
}

const listObservations = new WeakMap<NodeScope, { generation: string; count: number }>();

export function listObservationCount(scope: NodeScope): number {
  return listObservations.get(scope)?.count ?? 0;
}

export function listManifestGeneration(scope: NodeScope): string | undefined {
  return listObservations.get(scope)?.generation;
}

interface HeldListPart extends ListRevisionKnowledge {
  readonly clearEpoch: number;
  /** The project's rows (or row tokens) this revision describes, element by element. */
  readonly rows: readonly unknown[];
}

const heldParts = defineScopedSlot(
  "list-revision-parts",
  () => new Map<ListPartKey, Map<string, HeldListPart>>(),
);

function partsOf(scope: NodeScope, key: ListPartKey): Map<string, HeldListPart> {
  const held = heldParts(scope);
  let parts = held.get(key);
  if (!parts) {
    parts = new Map();
    held.set(key, parts);
  }
  return parts;
}

function sameRows(a: readonly unknown[], b: readonly unknown[]): boolean {
  return a.length === b.length && a.every((row, index) => row === b[index]);
}

/**
 * Records that `rows` (one project's rows, or their tokens) are `part`'s list
 * at `knowledge`; `null` forgets the part.
 */
export function recordListPart(
  scope: NodeScope,
  key: ListPartKey,
  part: string,
  knowledge: ListRevisionKnowledge | null,
  rows: readonly unknown[],
  clearEpoch = listCacheClearEpoch(scope.nodeId),
): void {
  if (scope.disposed || clearEpoch !== listCacheClearEpoch(scope.nodeId)) return;
  const parts = partsOf(scope, key);
  if (!knowledge) {
    parts.delete(part);
    return;
  }
  listObservations.set(scope, {
    generation: knowledge.generation,
    count: listObservationCount(scope) + 1,
  });
  parts.set(part, {
    clearEpoch,
    generation: knowledge.generation,
    revision: knowledge.revision,
    rows: Array.from(rows),
  });
}

/**
 * What a read of `part` may name while the store holds `rows` for it, or
 * `null` when nothing is held or the rows have changed since.
 */
export function listPartRevisionFor(
  scope: NodeScope,
  key: ListPartKey,
  part: string,
  rows: readonly unknown[],
): ListRevisionKnowledge | null {
  const held = partsOf(scope, key).get(part);
  if (!held || held.clearEpoch !== listCacheClearEpoch(scope.nodeId) || !sameRows(held.rows, rows))
    return null;
  return { generation: held.generation, revision: held.revision };
}

/** Every part held for `key`, for the sealed list cache's capture. */
export function heldListParts(
  scope: NodeScope,
  key: ListPartKey,
): Array<{ part: string; knowledge: ListRevisionKnowledge; rows: readonly unknown[] }> {
  const clearEpoch = listCacheClearEpoch(scope.nodeId);
  return Array.from(partsOf(scope, key)).flatMap(([part, held]) =>
    held.clearEpoch === clearEpoch
      ? [
          {
            part,
            knowledge: { generation: held.generation, revision: held.revision },
            rows: held.rows,
          },
        ]
      : [],
  );
}

/** Forgets every part of `key`. */
export function forgetListParts(scope: NodeScope, key: ListPartKey): void {
  heldParts(scope).delete(key);
}

/** A project's pipelines as part tokens: what a pipeline part's revision is tied to. */
export function pipelineListTokens(
  pipelines: Iterable<{ id: string; backendRevision: number }>,
): string[] {
  return Array.from(pipelines, (pipeline) => `${pipeline.id}@${pipeline.backendRevision}`).sort();
}
