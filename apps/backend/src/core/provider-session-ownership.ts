import { createHash } from "node:crypto";
import type { AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import {
  isMultiReviewWorkflow,
  multiReviewOwnsProviderSession,
} from "@orkestrator/protocol/multi-review";
import {
  fenceRetainingCloseSessionId,
  type TabTeardownKind,
} from "@orkestrator/protocol/tab-teardown";
import type { Environment } from "./models.js";
import type { StorageService } from "./storage/index.js";

/**
 * The rules for when an Orkestrator path that stops showing a provider session
 * may close it. Tab teardown and a resume that replaces a tab's session both
 * use them, so a session is closed only by its last owner.
 */

type OwnershipStorage = Pick<
  StorageService,
  "listNativeAgentSessions" | "listMultiReviewWorkflows"
>;

const teardownTails = new WeakMap<object, Map<string, Promise<void>>>();

/**
 * Acquisitions and closes of one provider session run one at a time, keyed by
 * (environment, agent, provider session) within one storage. Adoption holds the
 * fence from its liveness check through mapping publication, and resume waits
 * for any in-flight close before reopening the conversation. A queued adoption
 * must reject a session that closed while it waited; it cannot publish a stale
 * mapping. Without this fence, two owners
 * letting go together (two tabs closed at once, or a tab close racing a
 * resume in another tab) could each see the other's mapping, both skip the
 * provider close, and leave the session running with no owner.
 */
export async function withProviderSessionTeardownLock<T>(
  storage: object,
  environmentId: string,
  agent: string,
  providerSessionId: string,
  operation: () => Promise<T>,
): Promise<T> {
  let tails = teardownTails.get(storage);
  if (!tails) {
    tails = new Map();
    teardownTails.set(storage, tails);
  }
  const key = `${environmentId}\0${agent}\0${providerSessionId}`;
  const previous = tails.get(key) ?? Promise.resolve();
  let release!: () => void;
  const tail = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = previous.then(() => tail);
  tails.set(key, chained);
  await previous;
  try {
    return await operation();
  } finally {
    release();
    if (tails.get(key) === chained) tails.delete(key);
  }
}

/**
 * What still holds a provider session apart from the owner letting go of it,
 * or `null` when nothing does and that owner should close it. Call under
 * {@link withProviderSessionTeardownLock}, after the owner's own mapping has
 * stopped pointing at the session or with `exceptLogicalSessionKey` naming it.
 *
 * - `tab`: another logical tab maps to it. Resume no longer binds a
 *   conversation to a second tab ({@link providerSessionTabHolder}), but a
 *   pair left from before that, or adopted directly, still shares one.
 *   Closing it would stop the other tab's session.
 * - `workflow`: a Multi Review step or reviewer session opened in a tab
 *   ("Open session"). The workflow drives it and closes it when the Multi
 *   Review itself is closed.
 */
export async function providerSessionHeldElsewhere(
  storage: OwnershipStorage,
  owner: {
    environmentId: string;
    agent: AgentPlatform;
    providerSessionId: string;
    exceptLogicalSessionKey?: string;
  },
): Promise<"tab" | "workflow" | null> {
  const { environmentId, agent, providerSessionId, exceptLogicalSessionKey } = owner;
  const mappedByAnotherTab = (await storage.listNativeAgentSessions()).some(
    (session) =>
      session.environmentId === environmentId &&
      session.agent === agent &&
      session.logicalSessionKey !== exceptLogicalSessionKey &&
      session.providerSessionId === providerSessionId,
  );
  if (mappedByAnotherTab) return "tab";
  const ownedByWorkflow = (await storage.listMultiReviewWorkflows(environmentId)).some(
    ({ snapshot }) =>
      isMultiReviewWorkflow(snapshot) &&
      multiReviewOwnsProviderSession(snapshot, agent, providerSessionId),
  );
  return ownedByWorkflow ? "workflow" : null;
}

/** The logical session key prefix every native tab of `environmentId` uses. */
function nativeTabKeyPrefix(environmentId: string): string {
  return `env-${environmentId}:`;
}

/**
 * The open tab that holds a provider session, other than the one named by
 * `exceptLogicalSessionKey`, or `null` when no open tab does.
 *
 * Resume uses this so one conversation is never bound to two tabs: two tabs
 * on one provider session each render the other's turns, and the second tab's
 * pane keeps the id it had before the rebind. Only native tabs count
 * (`env-<environment>:<tab>` keys). A backend workflow's session (a pipeline
 * worker, a Multi Review step) keeps its own record after it finishes, and
 * resuming its conversation into a tab stays allowed. A tab whose close is
 * still pending (a teardown intent for it) no longer holds anything: its
 * mapping is retired when that close completes, and it leaves another owner's
 * mapping alone.
 */
export async function providerSessionTabHolder(
  storage: Pick<StorageService, "listNativeAgentSessions" | "getEnvironment">,
  owner: {
    environmentId: string;
    agent: AgentPlatform;
    providerSessionId: string;
    exceptLogicalSessionKey: string;
  },
): Promise<{ logicalSessionKey: string; tabId: string } | null> {
  const { environmentId, agent, providerSessionId, exceptLogicalSessionKey } = owner;
  const prefix = nativeTabKeyPrefix(environmentId);
  const candidates = (await storage.listNativeAgentSessions()).filter(
    (session) =>
      session.environmentId === environmentId &&
      session.agent === agent &&
      session.providerSessionId === providerSessionId &&
      session.logicalSessionKey !== exceptLogicalSessionKey &&
      session.logicalSessionKey.startsWith(prefix) &&
      session.logicalSessionKey.length > prefix.length,
  );
  if (candidates.length === 0) return null;
  const closing = (await storage.getEnvironment(environmentId))?.tabTeardownIntents ?? {};
  for (const candidate of candidates) {
    const tabId = candidate.logicalSessionKey.slice(prefix.length);
    if (closing[tabId]) continue;
    return { logicalSessionKey: candidate.logicalSessionKey, tabId };
  }
  return null;
}

/**
 * Teardown intents for a session a resume replaced are keyed under this
 * prefix, never under a tab id. They share the tab teardown journal and its
 * reconcile sweep, but not its tab rules: there is no tab mapping to check
 * the session against, the backend wrote the session id itself, and there is
 * no tab whose agent-tool credential to revoke. `teardown_tab` refuses a tab
 * id with this prefix, so no renderer can name a session here.
 */
export const REPLACED_SESSION_CLOSE_KEY_PREFIX = "resume-replaced:";

export function isReplacedSessionCloseKey(tabId: string): boolean {
  return tabId.startsWith(REPLACED_SESSION_CLOSE_KEY_PREFIX);
}

/**
 * The durable intent to close a session a resume replaced. One key per
 * (agent, provider session), so a second failed close of the same session
 * replaces the first intent rather than adding one. The key is a digest:
 * provider ids can be long file paths (Pi), and the id itself is carried,
 * fenced like every native intent, in `sessionId`.
 */
export function replacedSessionCloseIntent(
  agent: AgentPlatform,
  providerSessionId: string,
  createdAt = new Date().toISOString(),
): NonNullable<Environment["tabTeardownIntents"]>[string] {
  const digest = createHash("sha256")
    .update(`${agent}\0${providerSessionId}`)
    .digest("hex")
    .slice(0, 32);
  return {
    tabId: `${REPLACED_SESSION_CLOSE_KEY_PREFIX}${agent}:${digest}`,
    kind: `${agent}-native` as const satisfies TabTeardownKind,
    sessionId: fenceRetainingCloseSessionId(providerSessionId),
    createdAt,
  };
}
