/**
 * The small, fast-moving part of a Multi Review workflow record ("live").
 *
 * While reviewers run, the backend saves the workflow on each progress
 * observation: a reviewer's or session's progress clock and digest, its
 * token usage, its activity line. A client that re-read the whole record for
 * each save fetched every reviewer's report and the review package again to
 * learn a timestamp. `get_multi_review_workflow` accepts the control
 * fingerprint a client holds (`knownControlFingerprint`): a fingerprint of the
 * record without these fields. While it matches, the answer carries only
 * them (`controlOmitted`, `live`), and the client lays them over the record it
 * holds (network-bytes 2001), as `build-pipeline-live.ts` does for a
 * pipeline.
 *
 * The lists decide only what is cheap to skip, never what is correct: every
 * live field is still delivered, and any other change changes the
 * fingerprint, so the record arrives whole.
 */

/** Top-level workflow fields that move with progress. */
export const MULTI_REVIEW_LIVE_FIELDS = ["backendRevision", "updatedAt", "stepRuntimes"] as const;

/** A reviewer's or a session's fields that move with progress. */
export const MULTI_REVIEW_PROGRESS_FIELDS = [
  "activity",
  "tokenCount",
  "cacheReadTokens",
  "progressAt",
  "progressDigest",
  "stalledSince",
  "idleResultPolls",
  "usageFinalizationPolls",
  "observedRunning",
] as const;

/** Single nested objects whose progress fields are live. */
export const MULTI_REVIEW_LIVE_OBJECTS = [
  "reviewSession",
  "preparationSession",
  "addressFindingsSession",
  "activeRequest",
] as const;

/**
 * The live fields of one workflow: the listed top-level fields that are
 * present, every reviewer in order (by id) with its progress fields, and each
 * listed object's progress fields (`null` when the object is absent). Naming
 * every reviewer and object lets the receiver check it holds the same shape.
 */
export interface MultiReviewLive {
  fields: Record<string, unknown>;
  reviewers: Array<[reviewerId: string, fields: Record<string, unknown>]>;
  objects: Record<string, Record<string, unknown> | null>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function pick(source: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  const picked: Record<string, unknown> = {};
  for (const key of keys) {
    if (Object.hasOwn(source, key) && source[key] !== undefined) picked[key] = source[key];
  }
  return picked;
}

function without(
  source: Record<string, unknown>,
  keys: readonly string[],
): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...source };
  for (const key of keys) delete copy[key];
  return copy;
}

function reviewersOf(snapshot: Record<string, unknown>): Record<string, unknown>[] | null {
  if (snapshot.reviewers === undefined) return [];
  if (!Array.isArray(snapshot.reviewers)) return null;
  const seen = new Set<string>();
  for (const reviewer of snapshot.reviewers as unknown[]) {
    if (!isRecord(reviewer) || typeof reviewer.id !== "string") return null;
    if (seen.has(reviewer.id)) return null;
    seen.add(reviewer.id);
  }
  return snapshot.reviewers as Record<string, unknown>[];
}

/** The live fields of `snapshot`, or `null` when it cannot be split exactly. */
export function extractMultiReviewLive(snapshot: unknown): MultiReviewLive | null {
  if (!isRecord(snapshot)) return null;
  const reviewers = reviewersOf(snapshot);
  if (!reviewers) return null;
  const objects: MultiReviewLive["objects"] = {};
  for (const key of MULTI_REVIEW_LIVE_OBJECTS) {
    const value = snapshot[key];
    if (value === undefined) objects[key] = null;
    else if (isRecord(value)) objects[key] = pick(value, MULTI_REVIEW_PROGRESS_FIELDS);
    else return null;
  }
  return {
    fields: pick(snapshot, MULTI_REVIEW_LIVE_FIELDS),
    reviewers: reviewers.map((reviewer) => [
      reviewer.id as string,
      pick(reviewer, MULTI_REVIEW_PROGRESS_FIELDS),
    ]),
    objects,
  };
}

/** `snapshot` without its live fields (a shallow copy; `snapshot` is untouched). */
export function omitMultiReviewLive<T>(snapshot: T): T {
  if (!isRecord(snapshot)) return snapshot;
  const copy = without(snapshot, MULTI_REVIEW_LIVE_FIELDS);
  if (Array.isArray(snapshot.reviewers)) {
    copy.reviewers = (snapshot.reviewers as unknown[]).map((reviewer) =>
      isRecord(reviewer) ? without(reviewer, MULTI_REVIEW_PROGRESS_FIELDS) : reviewer,
    );
  }
  for (const key of MULTI_REVIEW_LIVE_OBJECTS) {
    const value = snapshot[key];
    if (isRecord(value)) copy[key] = without(value, MULTI_REVIEW_PROGRESS_FIELDS);
  }
  return copy as T;
}

/**
 * `snapshot` with its live fields replaced by `live`'s. Returns `null` when
 * `live` does not describe the same reviewers (in order) and the same present
 * objects, which means the patch does not belong to this snapshot.
 */
export function applyMultiReviewLive<T>(snapshot: T, live: MultiReviewLive): T | null {
  if (!isRecord(snapshot) || !isRecord(live) || !Array.isArray(live.reviewers)) return null;
  if (!isRecord(live.fields) || !isRecord(live.objects)) return null;
  const reviewers = reviewersOf(snapshot);
  if (!reviewers || reviewers.length !== live.reviewers.length) return null;
  const merged = without(snapshot, MULTI_REVIEW_LIVE_FIELDS);
  Object.assign(merged, pick(live.fields, MULTI_REVIEW_LIVE_FIELDS));
  const next: Record<string, unknown>[] = [];
  for (const [index, reviewer] of reviewers.entries()) {
    const entry = live.reviewers[index];
    if (!Array.isArray(entry) || entry[0] !== reviewer.id || !isRecord(entry[1])) return null;
    next.push(
      Object.assign(
        without(reviewer, MULTI_REVIEW_PROGRESS_FIELDS),
        pick(entry[1], MULTI_REVIEW_PROGRESS_FIELDS),
      ),
    );
  }
  if (snapshot.reviewers !== undefined) merged.reviewers = next;
  for (const key of MULTI_REVIEW_LIVE_OBJECTS) {
    const held = snapshot[key];
    const patch = live.objects[key];
    if (held === undefined) {
      if (patch !== null && patch !== undefined) return null;
      continue;
    }
    if (!isRecord(held) || !isRecord(patch)) return null;
    merged[key] = Object.assign(
      without(held, MULTI_REVIEW_PROGRESS_FIELDS),
      pick(patch, MULTI_REVIEW_PROGRESS_FIELDS),
    );
  }
  return merged as T;
}
