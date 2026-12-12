/**
 * The small, fast-moving part of a build pipeline control record ("live").
 *
 * While a stage runs, the backend saves the record at every transcript
 * checkpoint (about every 5 s): the save moves the session's transcript
 * cursor, its live token usage and its activity line, and nothing else. A
 * renderer that is not showing that transcript used to re-read the whole
 * control record each time (18 to 53 KB before compression) to learn it.
 *
 * `get_build_pipeline` accepts the control fingerprint a renderer holds
 * (`knownControlFingerprint`): a fingerprint of the record without its
 * detail (`build-pipeline-detail.ts`) and without these live fields. When it
 * still matches, the answer carries only the live fields (`controlOmitted`,
 * `live`), which the renderer lays over the record it holds
 * (network-bytes 2001). Any change outside these fields changes the
 * fingerprint and the record arrives as before.
 *
 * The lists decide only what is cheap to skip, never what is correct: a field
 * left off them is covered by the fingerprint, so its change is still read.
 */

/** Top-level snapshot fields every save may move. */
export const BUILD_PIPELINE_LIVE_FIELDS = ["backendRevision", "stallWarning"] as const;

/** Per-session fields a transcript checkpoint moves. */
export const BUILD_PIPELINE_SESSION_LIVE_FIELDS = [
  "activity",
  "tokenCount",
  "cacheReadTokens",
  "usageFinalizationPolls",
  "transcript",
  "messageRevision",
  "messagesFingerprint",
  "messagesPersistedAt",
  "transcriptCheckpointError",
] as const;

/**
 * The live fields of one snapshot: the listed top-level fields that are
 * present, and every session in order (by key) with its listed fields, empty
 * when it has none. Naming every session lets the receiver check that the
 * session list it holds is the same one.
 */
export interface BuildPipelineLive {
  fields: Record<string, unknown>;
  sessions: Array<[sessionKey: string, fields: Record<string, unknown>]>;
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

function sessionsOf(snapshot: Record<string, unknown>): Record<string, unknown>[] | null {
  if (snapshot.sessions === undefined) return [];
  if (!Array.isArray(snapshot.sessions)) return null;
  const sessions = snapshot.sessions as unknown[];
  const seen = new Set<string>();
  for (const session of sessions) {
    if (!isRecord(session) || typeof session.sessionKey !== "string") return null;
    if (seen.has(session.sessionKey)) return null;
    seen.add(session.sessionKey);
  }
  return sessions as Record<string, unknown>[];
}

/**
 * The live fields of `snapshot`, or `null` when it cannot be split exactly
 * (not an object, a malformed session list, or two sessions sharing a key).
 * Values are the snapshot's own objects, not copies.
 */
export function extractBuildPipelineLive(snapshot: unknown): BuildPipelineLive | null {
  if (!isRecord(snapshot)) return null;
  const sessions = sessionsOf(snapshot);
  if (!sessions) return null;
  return {
    fields: pick(snapshot, BUILD_PIPELINE_LIVE_FIELDS),
    sessions: sessions.map((session) => [
      session.sessionKey as string,
      pick(session, BUILD_PIPELINE_SESSION_LIVE_FIELDS),
    ]),
  };
}

/** `snapshot` without its live fields (a shallow copy; `snapshot` is untouched). */
export function omitBuildPipelineLive<T>(snapshot: T): T {
  if (!isRecord(snapshot)) return snapshot;
  const copy: Record<string, unknown> = { ...snapshot };
  for (const key of BUILD_PIPELINE_LIVE_FIELDS) delete copy[key];
  if (Array.isArray(snapshot.sessions)) {
    copy.sessions = (snapshot.sessions as unknown[]).map((session) => {
      if (!isRecord(session)) return session;
      const bare: Record<string, unknown> = { ...session };
      for (const key of BUILD_PIPELINE_SESSION_LIVE_FIELDS) delete bare[key];
      return bare;
    });
  }
  return copy as T;
}

/**
 * `snapshot` with its live fields replaced by `live`'s: a listed field the
 * patch leaves out is removed. Fields that are not listed (a renderer's loaded
 * transcript bodies, for one) are kept. Returns `null` when `live` does not
 * name exactly the snapshot's sessions in the same order, which means the
 * patch does not belong to this snapshot.
 */
export function applyBuildPipelineLive<T>(snapshot: T, live: BuildPipelineLive): T | null {
  if (!isRecord(snapshot) || !isRecord(live) || !Array.isArray(live.sessions)) return null;
  const sessions = sessionsOf(snapshot);
  if (!sessions || sessions.length !== live.sessions.length) return null;
  const merged: Record<string, unknown> = { ...snapshot };
  for (const key of BUILD_PIPELINE_LIVE_FIELDS) delete merged[key];
  Object.assign(merged, pick(isRecord(live.fields) ? live.fields : {}, BUILD_PIPELINE_LIVE_FIELDS));
  const next: Record<string, unknown>[] = [];
  for (const [index, session] of sessions.entries()) {
    const entry = live.sessions[index];
    if (!Array.isArray(entry) || entry[0] !== session.sessionKey || !isRecord(entry[1])) {
      return null;
    }
    const bare: Record<string, unknown> = { ...session };
    for (const key of BUILD_PIPELINE_SESSION_LIVE_FIELDS) delete bare[key];
    next.push(Object.assign(bare, pick(entry[1], BUILD_PIPELINE_SESSION_LIVE_FIELDS)));
  }
  if (snapshot.sessions !== undefined) merged.sessions = next;
  return merged as T;
}
