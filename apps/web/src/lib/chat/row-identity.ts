/**
 * Keeping a derived transcript row's object while nothing it shows changed.
 *
 * The native tab derives rows from the projection on every update: mail tiles
 * parsed out of carriers, goal and `/subork` rows, rows decorated with
 * background tasks, pinned agent cards and artifact cards. A derived row that
 * is rebuilt as a new object, even with identical content, defeats
 * `memo(NativeMessage)` and every per-object cache below it, so each settled
 * row re-rendered on every streamed token (efficiency plan item 2004, U-1).
 *
 * Two tools, used together:
 *
 * - {@link shareEqual} returns the previous value when the new one is equal
 *   to it, and otherwise the new value with every equal subtree replaced by
 *   the previous one (structural sharing).
 * - {@link DerivedRowCache} remembers, per source row object, what a derivation
 *   last returned. It is a `WeakMap` keyed on the source row: it holds an
 *   entry only while the projection store retains that row, so it is bounded
 *   by the rows the store keeps (count and bytes), and a replaced source row
 *   (a `revisedMessages` copy, the live row's next frame) is a new key that
 *   misses, so its derived row is built afresh.
 */

/** Deeper than any transcript row's part tree; past it values compare by identity. */
const MAX_SHARE_DEPTH = 16;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function share<T>(previous: unknown, next: T, depth: number): T {
  if (Object.is(previous, next) || depth > MAX_SHARE_DEPTH) return next;
  if (Array.isArray(previous) && Array.isArray(next)) {
    let equal = previous.length === next.length;
    let reused = false;
    const result = next.map((item, index) => {
      const shared = share(previous[index], item, depth + 1);
      if (!Object.is(shared, previous[index])) equal = false;
      if (!Object.is(shared, item)) reused = true;
      return shared;
    });
    if (equal) return previous as T;
    return (reused ? result : next) as T;
  }
  if (isPlainObject(previous) && isPlainObject(next)) {
    const prototype = Object.getPrototypeOf(next);
    const nextKeys = Object.keys(next);
    let equal =
      prototype === Object.getPrototypeOf(previous) &&
      nextKeys.length === Object.keys(previous).length;
    let reused = false;
    const result: Record<string, unknown> = Object.create(null);
    for (const key of nextKeys) {
      const held = Object.prototype.hasOwnProperty.call(previous, key);
      const before = held ? previous[key] : undefined;
      const shared = share(before, next[key], depth + 1);
      if (!held || !Object.is(shared, before)) equal = false;
      if (!Object.is(shared, next[key])) reused = true;
      result[key] = shared;
    }
    if (equal) return previous as T;
    // Nothing of the previous value survives: the new value as it came.
    // Writes to the null-prototype copy create own data properties, even "__proto__".
    return reused ? (Object.setPrototypeOf(result, prototype) as T) : next;
  }
  return next;
}

/**
 * `previous` when `next` is deeply equal to it; otherwise `next`, with every
 * subtree that equals the corresponding one in `previous` replaced by it.
 * Plain objects and arrays are compared by content, anything else (class
 * instances, functions, React elements) by identity.
 */
export function shareEqual<T>(previous: T | undefined, next: T): T {
  return share(previous, next, 0);
}

/**
 * What a derivation last returned for each source row, so an unchanged source
 * with unchanged decoration inputs yields the identical object.
 *
 * Bounded by the source rows the projection store retains: entries are keyed
 * weakly on the source row object and leave with it. Rows derived several to
 * one source (one carrier holding several mails, several pinned cards from
 * one launch row) are told apart by `slot`, at most one entry per derived row.
 */
export class DerivedRowCache<T extends object> {
  private readonly bySource = new WeakMap<object, Map<string, T>>();

  delete(source: object): void {
    this.bySource.delete(source);
  }

  /** The previous result for this source and slot when equal to `next`, else `next`. */
  keep(source: object, next: T, slot = ""): T {
    let slots = this.bySource.get(source);
    const previous = slots?.get(slot);
    if (previous === next) return next;
    const kept = shareEqual(previous, next);
    if (kept === previous) return kept;
    if (!slots) {
      slots = new Map();
      this.bySource.set(source, slots);
    }
    slots.set(slot, kept);
    return kept;
  }
}

/**
 * The tab's whole transcript, keeping each row's previous object when its
 * content is unchanged. The last line of defence for rows built from session
 * state the backend decodes afresh on every poll (background tasks, sub-agent
 * batches, goal status, published artifacts, user commands), whose source
 * object is never the same twice.
 *
 * Holds only the rows of the latest pass, by id: bounded by the transcript the
 * tab shows (count) and by those rows' own bytes, which the transcript already
 * holds. A row whose content changed is the new object, so a revised row
 * (`revisedMessages`) and the live row still re-render.
 */
export class TranscriptRowIdentity<T extends { id: string }> {
  private previous = new Map<string, T>();
  private previousRows: readonly T[] = [];

  stabilize(rows: readonly T[]): T[] {
    const next = new Map<string, T>();
    let unchanged = rows.length === this.previousRows.length;
    const result = rows.map((row, index) => {
      // A duplicate id keeps only its first row's identity.
      const kept = next.has(row.id) ? row : shareEqual(this.previous.get(row.id), row);
      if (!next.has(row.id)) next.set(row.id, kept);
      if (kept !== this.previousRows[index]) unchanged = false;
      return kept;
    });
    this.previous = next;
    if (unchanged) return this.previousRows as T[];
    this.previousRows = result;
    return result;
  }
}
