import type { BuildPipelineAgent } from "@orkestrator/protocol/build-pipeline";
import type { StorageDatabase, StorageMigration } from "./database.js";
import { isRecord } from "./shared-core.js";
import { createLogger } from "@orkestrator/protocol/logger";

const log = createLogger("storage");

/**
 * Data of features that no longer exist.
 *
 * Looped Review was removed in favour of Review and Multi Review. Its workflow
 * store is deleted after its provider identities are durably queued for abort.
 * The records it left in shared stores are dropped:
 * nothing reads them any more, and a looped-review claim in the interaction
 * resolution journal would make the whole journal fail validation, which the
 * Build pipeline's interaction handling reads on every claim.
 *
 * The `looped-review` session origin was also used by Multi Review and the
 * Build pipeline's review fan-out. Those sessions are kept and relabelled with
 * the `automated-review` origin that replaced it; only sessions Looped Review
 * itself started (`looped-review:` logical keys) are dropped.
 */

/** Stores no build writes any more; their JSON copies are purged at startup. */
export const RETIRED_LEGACY_STORES: readonly string[] = ["looped-reviews"];

const LOOPED_REVIEW = "looped-review";

function isLoopedReviewSession(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.logicalSessionKey === "string" &&
    value.logicalSessionKey.startsWith(`${LOOPED_REVIEW}:`)
  );
}

/**
 * Native sessions without the ones Looped Review started, and with the Multi
 * Review and review fan-out sessions that shared its origin relabelled.
 */
export function withoutLoopedReviewSessions(stored: unknown): unknown {
  if (!isRecord(stored)) return stored;
  let changed = false;
  const kept: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(stored)) {
    if (isLoopedReviewSession(value)) {
      changed = true;
      continue;
    }
    if (isRecord(value) && value.origin === LOOPED_REVIEW) {
      changed = true;
      kept[key] = { ...value, origin: "automated-review" };
      continue;
    }
    kept[key] = value;
  }
  return changed ? kept : stored;
}

/** The interaction resolution journal without Looped Review claims. */
export function withoutLoopedReviewJournalEntries(stored: unknown): unknown {
  if (!isRecord(stored) || !Array.isArray(stored.entries)) return stored;
  const entries = stored.entries.filter(
    (entry) =>
      !isRecord(entry) || !isRecord(entry.claim) || entry.claim.workflowType !== LOOPED_REVIEW,
  );
  return entries.length === stored.entries.length ? stored : { ...stored, entries };
}

const RETIRED_RECORD_FILTERS: ReadonlyArray<readonly [string, (stored: unknown) => unknown]> = [
  ["native-agent-sessions", withoutLoopedReviewSessions],
  ["agent-interaction-resolution-journal", withoutLoopedReviewJournalEntries],
];

export const RETIRE_LOOPED_REVIEWS_VERSION = 5;

export const retireLoopedReviewsMigration: StorageMigration = {
  version: RETIRE_LOOPED_REVIEWS_VERSION,
  name: "retire-looped-reviews",
  up({ database }) {
    queueLoopedReviewSessions(
      database,
      database.readStoreValueInTransaction("looped-reviews")?.value,
      database.readStoreValueInTransaction("native-agent-sessions")?.value,
    );
    for (const store of RETIRED_LEGACY_STORES) database.deleteStoreInTransaction(store);
    for (const [store, filter] of RETIRED_RECORD_FILTERS) {
      const current = database.readStoreValueInTransaction(store);
      // Absent or unreadable: nothing to drop, and an unreadable store stays as it is.
      if (!current) continue;
      const next = filter(current.value);
      if (next !== current.value) database.writeStoreInTransaction(store, next);
    }
  },
};

/**
 * The `opencode2-sessions` store recorded which workflow sessions the OpenCode
 * 2 preview created, so a router could send them to 2.x rather than 1.x. With
 * OpenCode 1.x retired every OpenCode session is a 2.x session and nothing
 * reads it. Only session ids lived there.
 */
export const RETIRED_OPENCODE2_SESSIONS_STORE = "opencode2-sessions";

export const RETIRE_OPENCODE2_SESSIONS_VERSION = 8;

export const retireOpenCode2SessionsMigration: StorageMigration = {
  version: RETIRE_OPENCODE2_SESSIONS_VERSION,
  name: "retire-opencode2-sessions",
  up({ database }) {
    database.deleteStoreInTransaction(RETIRED_OPENCODE2_SESSIONS_STORE);
  },
};

/** Only provider identities survive retirement; no prompts, diffs or reports. */
export interface RetiredLoopedReviewSession {
  environmentId: string;
  agent: BuildPipelineAgent;
  providerSessionId: string;
}

export const LOOPED_REVIEW_CLEANUP_STORE = "retired-looped-review-sessions";

/** Called inside the migration/archive transaction, before discarding any source. */
export function queueLoopedReviewSessions(
  database: StorageDatabase,
  workflows: unknown,
  nativeSessions?: unknown,
): void {
  const targets = new Map<string, RetiredLoopedReviewSession>();
  const add = (value: unknown) => {
    if (
      !isRecord(value) ||
      typeof value.environmentId !== "string" ||
      typeof value.providerSessionId !== "string" ||
      !["claude", "codex", "opencode", "cursor", "grok", "pi"].includes(String(value.agent))
    )
      return;
    const target = value as unknown as RetiredLoopedReviewSession;
    const identity = JSON.stringify([target.environmentId, target.agent, target.providerSessionId]);
    targets.set(identity, {
      environmentId: target.environmentId,
      agent: target.agent,
      providerSessionId: target.providerSessionId,
    });
  };
  const pending = database.readStoreValueInTransaction(LOOPED_REVIEW_CLEANUP_STORE, {
    unreadable: "throw",
  })?.value;
  if (pending !== undefined && !Array.isArray(pending))
    throw new Error("Invalid retired review cleanup queue");
  if (Array.isArray(pending)) pending.forEach(add);
  if (isRecord(workflows)) {
    for (const workflow of Object.values(workflows)) {
      if (!isRecord(workflow)) continue;
      // Persisted workflows wrap the runtime state in snapshot. Accept raw
      // snapshots too, for older JSON recovery copies.
      const snapshot = isRecord(workflow.snapshot) ? workflow.snapshot : workflow;
      if (!Array.isArray(snapshot.sessions)) continue;
      for (const session of snapshot.sessions) {
        if (isRecord(session))
          add({
            ...session,
            environmentId: workflow.environmentId ?? snapshot.environmentId,
            agent: snapshot.agent,
          });
      }
    }
  }
  if (isRecord(nativeSessions)) {
    for (const session of Object.values(nativeSessions)) {
      if (isLoopedReviewSession(session)) add(session);
    }
  }
  const next = [...targets.values()];
  if (next.length > 10_000 || Buffer.byteLength(JSON.stringify(next)) > 8 * 1024 * 1024) {
    throw new Error("Retired review cleanup capacity exceeded");
  }
  if (next.length > 0) database.writeStoreInTransaction(LOOPED_REVIEW_CLEANUP_STORE, next);
}

export interface RetirementProvider {
  abort(sessionId: string): Promise<void>;
  status(sessionId: string): Promise<string>;
  dispose?(): Promise<void> | void;
}

/**
 * What `providerFor` answers for a target whose environment no longer exists.
 * Deleting an environment stops its bridges and removes its container before
 * the record goes (`environments/delete.ts`), so no turn is left to abort and
 * the identity is dropped.
 */
export const RETIRED_REVIEW_ENVIRONMENT_GONE = "environment-gone";

/**
 * When each queued identity may be tried again. The queue is durable; this
 * schedule is process memory, so a backend start tries every entry once.
 */
export interface RetirementSchedule {
  /** Forget entries that are no longer queued. */
  retain(keys: ReadonlySet<string>): void;
  /** Whether this entry may be tried now. */
  due(key: string): boolean;
  /** It was tried and is still pending; true when this attempt should be logged. */
  retry(key: string): boolean;
  /** It left the queue. */
  settled(key: string): void;
}

export function retiredLoopedReviewKey(target: RetiredLoopedReviewSession): string {
  return `${target.environmentId}\0${target.agent}\0${target.providerSessionId}`;
}

/**
 * Abort is only a request. Keep the durable identity until an authoritative
 * observation confirms idle/missing; transport failures and busy turns retry.
 * Acknowledgements merge with the latest queue so concurrent archive recovery
 * cannot lose a newly discovered identity.
 *
 * With a `schedule`, an entry still pending is retried at its own growing
 * interval, and its log line is throttled with it, rather than every pass
 * starting a bridge for it.
 */
export async function reconcileRetiredLoopedReviewSessions(
  database: StorageDatabase,
  providerFor: (
    target: RetiredLoopedReviewSession,
  ) => Promise<RetirementProvider | typeof RETIRED_REVIEW_ENVIRONMENT_GONE>,
  schedule?: RetirementSchedule,
): Promise<void> {
  const pending = database.readStore(LOOPED_REVIEW_CLEANUP_STORE)?.value as
    RetiredLoopedReviewSession[] | undefined;
  schedule?.retain(new Set((pending ?? []).map(retiredLoopedReviewKey)));
  const remove = (target: RetiredLoopedReviewSession) => {
    database.transaction(() => {
      const latest = database.readStoreValueInTransaction(LOOPED_REVIEW_CLEANUP_STORE, {
        unreadable: "throw",
      })?.value as RetiredLoopedReviewSession[] | undefined;
      const remaining = (latest ?? []).filter(
        (entry) =>
          entry.environmentId !== target.environmentId ||
          entry.agent !== target.agent ||
          entry.providerSessionId !== target.providerSessionId,
      );
      if (remaining.length > 0)
        database.writeStoreInTransaction(LOOPED_REVIEW_CLEANUP_STORE, remaining);
      else database.deleteStoreInTransaction(LOOPED_REVIEW_CLEANUP_STORE);
    });
    database.scrubDeletedContent();
    schedule?.settled(retiredLoopedReviewKey(target));
  };
  for (const target of pending ?? []) {
    const key = retiredLoopedReviewKey(target);
    if (schedule && !schedule.due(key)) continue;
    let provider: RetirementProvider | undefined;
    try {
      const resolved = await providerFor(target);
      if (resolved === RETIRED_REVIEW_ENVIRONMENT_GONE) {
        remove(target);
        continue;
      }
      provider = resolved;
      await provider.abort(target.providerSessionId).catch(() => {
        // A vanished session can reject abort. Only the observation below
        // may confirm that it is gone; an abort error alone proves nothing.
      });
      const status = await provider.status(target.providerSessionId);
      if (status !== "idle" && status !== "missing") {
        schedule?.retry(key);
        continue;
      }
      remove(target);
    } catch {
      // No provider error text: it can include sensitive transcript content.
      if (!schedule || schedule.retry(key)) log.warn("retired.turn-cleanup-pending");
    } finally {
      await Promise.resolve()
        .then(() => provider?.dispose?.())
        .catch(() => undefined);
    }
  }
}
