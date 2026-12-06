/**
 * Recorded edit activity (structured-edit-volume-v1), split into what one
 * operation contributes ({@link VolumeItem}) and the fold of a turn's or a
 * thread segment's items ({@link foldVolumeItems}), with a cache of each
 * turn's items ({@link OperationVolumeCache}).
 *
 * A thread segment's volume is the fold of every operation of every turn in
 * it. Before efficiency plan 3003 (S-5) each evidence pull re-read all of
 * them: a `turnops:` parse, an operation row, two selections, a measurement
 * and its file rows per operation, so a pull late in a long thread cost
 * several thousand statements. A turn's items change only when the ledger
 * writes one of their inputs, so the cache keeps them until such a write
 * and the pull reads only the turns that moved.
 *
 * The fold is order-sensitive. A segment keeps the raw accumulator for
 * its stable prefix and extends it with the mutable suffix at publication.
 */

import { Database } from "bun:sqlite";
import {
  addLineCounts,
  exactCount,
  FILE_ROWS_CAPPED_REASON,
  partialCount,
  type ChangeMeasurement,
  type LineCount,
} from "@orkestrator/protocol/change-measurements";
import type { VolumeInputWrite } from "./change-ledger.js";

/** What one operation adds to a volume; null when its tool kind is not counted at all. */
export type VolumeItem =
  | { kind: "command-excluded" }
  | { kind: "unknown"; counted: boolean }
  | {
      kind: "contribution";
      /** The selected effect or payload measurement it was read from. */
      measurementId: string;
      additions: LineCount;
      deletions: LineCount;
      origin: ChangeMeasurement["origin"];
      evidenceRefs: ReadonlyArray<{ evidenceId: string; evidenceRevision: number }>;
      /** Its rows name only some of the files it touched. */
      capped: boolean;
      /** Paths it touched; null when it recorded none (the count is then unknown). */
      paths: readonly string[] | null;
    };

export interface VolumeFold {
  additions: LineCount;
  deletions: LineCount;
  touchedFiles: number | null;
  evidenceRefs: Array<{ evidenceId: string; evidenceRevision: number }>;
  origins: Set<ChangeMeasurement["origin"]>;
  reasons: Set<string>;
  unknownTouched: boolean;
}

/** References a published volume carries (the measurement keeps the first 200). */
export const VOLUME_EVIDENCE_REF_LIMIT = 200;

const PREFIX_PATH_MEMORY_BYTES = 2 * 1024 * 1024;

/** Exact path membership. SQLite owns and deletes the spill file on close. */
class VolumePaths {
  private readonly memory = new Set<string>();
  private bytes = 0;
  private spill: Database | undefined;
  size = 0;

  constructor(private readonly spillToDisk: boolean) {}

  has(path: string): boolean {
    return this.spill
      ? this.spill.query("SELECT 1 FROM paths WHERE path = ?").get(path) !== null
      : this.memory.has(path);
  }

  add(path: string): void {
    if (this.spill) {
      this.size += this.spill.query("INSERT OR IGNORE INTO paths VALUES (?)").run(path).changes;
      return;
    }
    if (this.memory.has(path)) return;
    this.memory.add(path);
    this.size++;
    this.bytes += 32 + path.length * 2;
    if (this.spillToDisk && this.bytes > PREFIX_PATH_MEMORY_BYTES) {
      // An empty filename makes a private, automatically deleted SQLite database.
      const db = new Database("");
      try {
        db.exec("PRAGMA temp_store=FILE; PRAGMA cache_size=-1024; PRAGMA journal_mode=OFF");
        db.exec("CREATE TABLE paths (path TEXT PRIMARY KEY) WITHOUT ROWID");
        const insert = db.query("INSERT INTO paths VALUES (?)");
        db.transaction(() => {
          for (const name of this.memory) insert.run(name);
        })();
        this.spill = db;
        this.memory.clear();
      } catch (error) {
        db.close();
        throw error;
      }
    }
  }

  clear(): void {
    this.memory.clear();
    this.bytes = 0;
    this.size = 0;
    this.spill?.close();
    this.spill = undefined;
  }
}

export class VolumeAccumulator {
  private additions: LineCount;
  private deletions: LineCount;
  private readonly touched: VolumePaths;
  private readonly evidenceRefs: VolumeFold["evidenceRefs"];
  private readonly origins: VolumeFold["origins"];
  private readonly reasons: VolumeFold["reasons"];
  private unknownTouched: boolean;

  constructor(
    private readonly prefix?: VolumeAccumulator,
    { spillPaths = false } = {},
  ) {
    this.touched = new VolumePaths(spillPaths);
    this.additions = prefix?.additions ?? exactCount(0);
    this.deletions = prefix?.deletions ?? exactCount(0);
    this.evidenceRefs = prefix?.evidenceRefs.slice() ?? [];
    this.origins = new Set(prefix?.origins);
    this.reasons = new Set(prefix?.reasons);
    this.unknownTouched = prefix?.unknownTouched ?? false;
  }

  append(items: Iterable<VolumeItem | null>): void {
    for (const item of items) {
      if (!item) continue;
      if (item.kind === "command-excluded") {
        this.reasons.add("command-activity-excluded");
        continue;
      }
      if (item.kind === "unknown") {
        if (item.counted) this.reasons.add("contribution-unknown");
        continue;
      }
      this.additions = addLineCounts(this.additions, item.additions);
      this.deletions = addLineCounts(this.deletions, item.deletions);
      this.origins.add(item.origin);
      for (const ref of item.evidenceRefs) {
        if (this.evidenceRefs.length >= VOLUME_EVIDENCE_REF_LIMIT) break;
        this.evidenceRefs.push(ref);
      }
      if (item.capped) this.reasons.add(FILE_ROWS_CAPPED_REASON);
      if (item.capped || item.paths === null) {
        this.unknownTouched = true;
        this.touched.clear();
        continue;
      }
      if (this.unknownTouched) continue;
      for (const path of item.paths) {
        if (this.prefix?.touched.has(path)) continue;
        this.touched.add(path);
      }
    }
  }

  dispose(): void {
    this.touched.clear();
  }

  result(): VolumeFold {
    const reasons = new Set(this.reasons);
    if (this.origins.size > 1) reasons.add("mixed-origins");
    const contributionUnknown = reasons.has("contribution-unknown");
    return {
      additions:
        contributionUnknown && this.additions.value !== null
          ? partialCount(this.additions.value)
          : this.additions,
      deletions:
        contributionUnknown && this.deletions.value !== null
          ? partialCount(this.deletions.value)
          : this.deletions,
      touchedFiles: this.unknownTouched
        ? null
        : (this.prefix?.touched.size ?? 0) + this.touched.size,
      evidenceRefs: this.evidenceRefs,
      origins: this.origins,
      reasons,
      unknownTouched: this.unknownTouched,
    };
  }
}

export function foldVolumeItems(items: Iterable<VolumeItem | null>): VolumeFold {
  const volume = new VolumeAccumulator();
  volume.append(items);
  return volume.result();
}

/** Bounds of {@link OperationVolumeCache}. */
export interface OperationVolumeCacheLimits {
  turns: number;
  bytes: number;
}

export const OPERATION_VOLUME_CACHE_LIMITS: OperationVolumeCacheLimits = {
  turns: 4_096,
  bytes: 16 * 1024 * 1024,
};

interface TurnEntry {
  items: readonly (VolumeItem | null)[];
  operationIds: readonly string[];
  selectionKeys: readonly string[];
  bytes: number;
}

/** A turn's operations and the selection keys each one's contribution was read through. */
export interface TurnVolumeInputs {
  operationIds: readonly string[];
  selectionKeys: readonly string[];
  items: readonly (VolumeItem | null)[];
}

/**
 * Each turn's volume items, kept until the ledger writes one of their inputs
 * (`ChangeLedger.observeVolumeInputs`): the turn's operation list, one of its
 * operation rows, a selection one of them was read through, or any
 * retirement (which clears everything). Least recently used turns leave
 * first, by count and by an estimate of their bytes; a dropped turn is
 * simply read again.
 */
export class OperationVolumeCache {
  private readonly turns = new Map<string, TurnEntry>();
  private readonly turnOfOperation = new Map<string, string>();
  private readonly turnOfSelection = new Map<string, string>();
  private bytes = 0;
  /** Turns read from the ledger rather than the cache, for tests and the efficiency harness. */
  misses = 0;

  constructor(
    private readonly limits: OperationVolumeCacheLimits = OPERATION_VOLUME_CACHE_LIMITS,
  ) {}

  /** The turn's items, from the cache or from `read`. */
  items(
    turnId: string,
    read: () => TurnVolumeInputs,
    { history = false } = {},
  ): readonly (VolumeItem | null)[] {
    const cached = this.turns.get(turnId);
    if (cached) {
      this.turns.delete(turnId);
      this.turns.set(turnId, cached);
      return cached.items;
    }
    this.misses += 1;
    const inputs = read();
    const entry: TurnEntry = { ...inputs, bytes: estimateBytes(inputs) };
    if (
      entry.bytes > this.limits.bytes ||
      (history &&
        (this.turns.size >= this.limits.turns || this.bytes + entry.bytes > this.limits.bytes))
    ) {
      return inputs.items;
    }
    this.turns.set(turnId, entry);
    this.bytes += entry.bytes;
    for (const id of inputs.operationIds) this.turnOfOperation.set(id, turnId);
    for (const key of inputs.selectionKeys) this.turnOfSelection.set(key, turnId);
    while (this.turns.size > this.limits.turns || this.bytes > this.limits.bytes) {
      const oldest = this.turns.keys().next().value;
      if (oldest === undefined) break;
      this.forget(oldest);
    }
    return inputs.items;
  }

  /** A ledger write: drop whichever turn read the written input. */
  noteWrite(write: VolumeInputWrite): void {
    switch (write.kind) {
      case "retired":
        this.clear();
        return;
      case "operation": {
        const turnId = this.turnOfOperation.get(write.operationId);
        if (turnId) this.forget(turnId);
        return;
      }
      case "selection": {
        const turnId = this.turnOfSelection.get(write.key);
        if (turnId) this.forget(turnId);
        return;
      }
      case "turn-operations":
        this.forget(write.turnId);
        return;
    }
  }

  forget(turnId: string): void {
    const entry = this.turns.get(turnId);
    if (!entry) return;
    this.turns.delete(turnId);
    this.bytes -= entry.bytes;
    for (const id of entry.operationIds)
      if (this.turnOfOperation.get(id) === turnId) this.turnOfOperation.delete(id);
    for (const key of entry.selectionKeys)
      if (this.turnOfSelection.get(key) === turnId) this.turnOfSelection.delete(key);
  }

  clear(): void {
    this.turns.clear();
    this.turnOfOperation.clear();
    this.turnOfSelection.clear();
    this.bytes = 0;
  }

  get size(): { turns: number; bytes: number } {
    return { turns: this.turns.size, bytes: this.bytes };
  }
}

/** UTF-16 string lengths plus a fixed overhead per item and per index entry. */
function estimateBytes(inputs: TurnVolumeInputs): number {
  let bytes = 256;
  for (const id of inputs.operationIds) bytes += 64 + id.length * 2;
  for (const key of inputs.selectionKeys) bytes += 64 + key.length * 2;
  for (const item of inputs.items) {
    bytes += 64;
    if (item?.kind !== "contribution") continue;
    bytes += 128 + item.measurementId.length * 2 + item.evidenceRefs.length * 96;
    for (const path of item.paths ?? []) bytes += 32 + path.length * 2;
  }
  return bytes;
}
