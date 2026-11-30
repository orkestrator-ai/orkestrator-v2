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
import {
  nativeAgentSessionResumeIdentity,
  type Environment,
  type PersistedNativeAgentSession,
} from "./models.js";
import { openCode2ResumeSessionId } from "./opencode2/index.js";
import { isRecord, paneLayoutLeaves } from "./storage/index.js";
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
const resumeTails = new WeakMap<object, Map<string, Promise<void>>>();

export const NATIVE_TAB_ORPHAN_GRACE_MS = 60 * 60 * 1_000;

export function providerConversationId(agent: AgentPlatform, id: string): string {
  return agent === "opencode" ? (openCode2ResumeSessionId(id) ?? id) : id;
}

export function sessionHoldsConversation(
  session: PersistedNativeAgentSession,
  id: string,
): boolean {
  const canonical = providerConversationId(session.agent, id);
  const resumable = nativeAgentSessionResumeIdentity(session);
  return (
    providerConversationId(session.agent, session.providerSessionId) === canonical ||
    (resumable !== undefined && providerConversationId(session.agent, resumable) === canonical)
  );
}

/** Reserve a history identity until its live mapping has been published. */
export function withProviderConversationResumeLock<T>(
  storage: object,
  environmentId: string,
  agent: AgentPlatform,
  historyId: string,
  operation: () => Promise<T>,
): Promise<T> {
  return withProviderLock(
    resumeTails,
    storage,
    environmentId,
    agent,
    providerConversationId(agent, historyId),
    operation,
  );
}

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
export function withProviderSessionTeardownLock<T>(
  storage: object,
  environmentId: string,
  agent: string,
  providerSessionId: string,
  operation: () => Promise<T>,
): Promise<T> {
  return withProviderLock(
    teardownTails,
    storage,
    environmentId,
    agent,
    providerSessionId,
    operation,
  );
}

async function withProviderLock<T>(
  locks: WeakMap<object, Map<string, Promise<void>>>,
  storage: object,
  environmentId: string,
  agent: string,
  providerSessionId: string,
  operation: () => Promise<T>,
): Promise<T> {
  let tails = locks.get(storage);
  if (!tails) {
    tails = new Map();
    locks.set(storage, tails);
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

type TabOwnershipStorage = Pick<
  StorageService,
  "listNativeAgentSessions" | "getEnvironment" | "getPaneLayout"
>;
interface TabOwnershipScope {
  environmentId: string;
  agent: AgentPlatform;
  exceptLogicalSessionKey: string;
}
type ResumeIdentityResolver = (providerSessionId: string) => Promise<string | undefined>;

async function providerTabCandidates(storage: TabOwnershipStorage, scope: TabOwnershipScope) {
  const { environmentId, agent, exceptLogicalSessionKey } = scope;
  const prefix = nativeTabKeyPrefix(environmentId);
  const candidates = (await storage.listNativeAgentSessions()).filter(
    (session) =>
      session.environmentId === environmentId &&
      session.agent === agent &&
      session.logicalSessionKey !== exceptLogicalSessionKey &&
      session.logicalSessionKey.startsWith(prefix) &&
      session.logicalSessionKey.length > prefix.length,
  );
  if (candidates.length === 0) return [];
  const [environment, layout] = await Promise.all([
    storage.getEnvironment(environmentId),
    storage.getPaneLayout(environmentId),
  ]);
  const tabs = new Set(
    paneLayoutLeaves(layout?.root)
      .flatMap((leaf) => leaf.tabs)
      .filter(
        (tab) =>
          tab.type === "agent-native" &&
          isRecord(tab.nativeAgentData) &&
          tab.nativeAgentData.platform === agent,
      )
      .map((tab) => tab.id),
  );
  return candidates.flatMap((session) => {
    const tabId = session.logicalSessionKey.slice(prefix.length);
    if (environment?.tabTeardownIntents?.[tabId]) return [];
    const hasPane = tabs.has(tabId);
    const starting = environment?.startupAgentSession?.tabId === tabId;
    const recent = Date.now() - Date.parse(session.updatedAt) < NATIVE_TAB_ORPHAN_GRACE_MS;
    // A mapping may be published before its pane. Keep it reserved during the
    // same grace period the orphan sweep uses, then let history resume reuse it.
    return hasPane || starting || recent ? [{ session, tabId, hasPane }] : [];
  });
}

async function resolveResumeIdentity(
  session: PersistedNativeAgentSession,
  resolve?: ResumeIdentityResolver,
): Promise<string | undefined> {
  return nativeAgentSessionResumeIdentity(session) ?? (await resolve?.(session.providerSessionId));
}

/**
 * Prefer a visible holder, then any in-progress tab reservation. Closing
 * tabs, confirmed orphans and retained workflow records are skipped.
 */
export async function providerSessionTabHolder(
  storage: TabOwnershipStorage,
  owner: TabOwnershipScope & {
    providerSessionId: string;
    resolveResumeIdentity?: ResumeIdentityResolver;
    requirePane?: boolean;
  },
): Promise<{ tabId: string } | null> {
  const candidates = await providerTabCandidates(storage, owner);
  const eligible = candidates.filter(({ hasPane }) => hasPane || !owner.requirePane);
  const ordered = [
    ...eligible.filter(({ hasPane }) => hasPane),
    ...eligible.filter(({ hasPane }) => !hasPane),
  ];
  for (const { session, tabId } of ordered) {
    if (sessionHoldsConversation(session, owner.providerSessionId)) return { tabId };
    const resumable = await resolveResumeIdentity(session, owner.resolveResumeIdentity);
    if (
      resumable !== undefined &&
      providerConversationId(owner.agent, resumable) ===
        providerConversationId(owner.agent, owner.providerSessionId)
    ) {
      return { tabId };
    }
  }
  return null;
}

/** Visible holders for history results. The current pane must still match the hint at activation. */
export async function openProviderConversationHolders(
  storage: TabOwnershipStorage,
  scope: TabOwnershipScope,
  resolve?: ResumeIdentityResolver,
): Promise<Map<string, { tabId: string; providerSessionId: string }>> {
  const holders = new Map<string, { tabId: string; providerSessionId: string }>();
  const candidates = await providerTabCandidates(storage, scope);
  for (const { session, tabId, hasPane } of candidates) {
    if (!hasPane) continue;
    const { providerSessionId } = session;
    const holder = { tabId, providerSessionId };
    const resumable = await resolveResumeIdentity(session, resolve);
    holders.set(providerConversationId(scope.agent, providerSessionId), holder);
    if (resumable) holders.set(providerConversationId(scope.agent, resumable), holder);
  }
  return holders;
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
