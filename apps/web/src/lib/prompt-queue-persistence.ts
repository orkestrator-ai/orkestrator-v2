import type { PersistedPromptQueue } from "@/types";

/**
 * Backend-owned agent prompt queues.
 *
 * Renderers keep a read-only projection in their agent store for rendering and
 * drain readiness. Every mutation is an atomic backend command; the returned
 * snapshot updates the calling renderer immediately and the resource event
 * rehydrates every other connected client.
 */

/** Anything with a stable id can be queued; bodies stay agent-specific. */
export interface QueuedItem {
  id: string;
}

export interface PromptQueueSource<TItem extends QueuedItem = QueuedItem> {
  scope?: object;
  agent: string;
  getQueues: () => ReadonlyMap<string, TItem[]>;
  setQueue: (sessionKey: string, messages: TItem[]) => void;
  /** Returns null when the key carries no recoverable environment. */
  environmentIdFor: (sessionKey: string) => string | null;
}

export type PromptQueueLoader = (
  queueKey: string,
) => Promise<PersistedPromptQueue<QueuedItem> | null>;
export type PromptQueueListLoader = (
  environmentId: string,
) => Promise<Array<PersistedPromptQueue<QueuedItem>>>;
/** The parked failure the user chose to retry; a queue holding another failure is left alone. */
export interface PromptQueueRetryExpectation {
  requestId: string;
  messageFingerprint: string;
}
export type PromptQueueRetrier = (
  queueKey: string,
  expected?: PromptQueueRetryExpectation,
) => Promise<PersistedPromptQueue<QueuedItem> | null>;
export type PromptQueueDispatchError = NonNullable<PersistedPromptQueue["dispatchError"]>;

/** Composite backend key. The separator cannot appear in an agent namespace. */
export function promptQueueKey(agent: string, sessionKey: string): string {
  return `${agent}\u0000${sessionKey}`;
}

export function parsePromptQueueKey(
  queueKey: string,
): { agent: string; sessionKey: string } | null {
  const separator = queueKey.indexOf("\u0000");
  if (separator <= 0) return null;
  return {
    agent: queueKey.slice(0, separator),
    sessionKey: queueKey.slice(separator + 1),
  };
}

/** Highest backend revision installed per queue. */
const defaultScope = {};
function newCache() {
  return {
    queueRevisions: new Map<string, number>(),
    dispatchErrors: new Map<string, PromptQueueDispatchError>(),
  };
}
let caches = new WeakMap<object, ReturnType<typeof newCache>>();
function cache(scope: object = defaultScope) {
  let current = caches.get(scope);
  if (!current) {
    current = newCache();
    caches.set(scope, current);
  }
  return current;
}
const dispatchErrorListeners = new Set<() => void>();

export function subscribePromptQueueDispatchErrors(listener: () => void): () => void {
  dispatchErrorListeners.add(listener);
  return () => dispatchErrorListeners.delete(listener);
}

export function getPromptQueueDispatchError(
  queueKey: string,
  scope?: object,
): PromptQueueDispatchError | undefined {
  return cache(scope).dispatchErrors.get(queueKey);
}

function observeDispatchError(
  scope: object | undefined,
  queueKey: string,
  error: PromptQueueDispatchError | undefined,
): void {
  const { dispatchErrors } = cache(scope);
  const previous = dispatchErrors.get(queueKey);
  if (JSON.stringify(previous) === JSON.stringify(error)) return;
  if (error) dispatchErrors.set(queueKey, error);
  else dispatchErrors.delete(queueKey);
  for (const listener of dispatchErrorListeners) listener();
}

/** Drops cached revisions. Tests use this to avoid cross-file bleed. */
export function resetPromptQueueRevisions(): void {
  caches = new WeakMap();
}

export function applyPromptQueueSnapshot<TItem extends QueuedItem>(
  source: PromptQueueSource<TItem>,
  persisted: PersistedPromptQueue<TItem>,
): void {
  const parsed = parsePromptQueueKey(persisted.queueKey);
  if (!parsed || parsed.agent !== source.agent) return;

  const observedRevision = cache(source.scope).queueRevisions.get(persisted.queueKey);
  if (observedRevision !== undefined && persisted.revision < observedRevision) {
    return;
  }

  const messages = Array.isArray(persisted.messages)
    ? persisted.messages.filter(
        (message): message is TItem =>
          typeof message === "object" &&
          message !== null &&
          typeof (message as QueuedItem).id === "string",
      )
    : [];
  cache(source.scope).queueRevisions.set(persisted.queueKey, persisted.revision);
  observeDispatchError(source.scope, persisted.queueKey, persisted.dispatchError);
  source.setQueue(parsed.sessionKey, messages);
}

/** Clears a terminal dispatch latch and lets the backend supervisor retry it. */
export async function retryPromptQueueDispatch<TItem extends QueuedItem>(
  source: PromptQueueSource<TItem>,
  sessionKey: string,
  /** The queue's node's retry (`backendForScope(scope).retryPromptQueueDispatch`). */
  retry: PromptQueueRetrier,
): Promise<void> {
  const queueKey = promptQueueKey(source.agent, sessionKey);
  const observed = cache(source.scope).dispatchErrors.get(queueKey);
  const persisted = await retry(
    queueKey,
    observed
      ? { requestId: observed.requestId, messageFingerprint: observed.messageFingerprint }
      : undefined,
  );
  if (!persisted) {
    cache(source.scope).queueRevisions.delete(queueKey);
    observeDispatchError(source.scope, queueKey, undefined);
    source.setQueue(sessionKey, []);
    return;
  }
  // A retry may clear the latch without changing a test-double's revision.
  // Forget the observed revision so the authoritative response always wins.
  cache(source.scope).queueRevisions.delete(queueKey);
  applyPromptQueueSnapshot(source, persisted as PersistedPromptQueue<TItem>);
}

export async function hydratePromptQueuesForEnvironment(
  environmentId: string,
  sources: ReadonlyArray<PromptQueueSource>,
  /** The environment's node's list (`backendForScope(scope).listPromptQueues`). */
  list: PromptQueueListLoader,
): Promise<void> {
  applyPromptQueuesForEnvironment(environmentId, await list(environmentId), sources);
}

/** Install one environment's listed queues, however they were read. */
export function applyPromptQueuesForEnvironment(
  environmentId: string,
  persisted: unknown,
  sources: ReadonlyArray<PromptQueueSource>,
): void {
  if (!Array.isArray(persisted)) return;

  const byAgent = new Map<string, PromptQueueSource>();
  for (const source of sources) byAgent.set(source.agent, source);

  for (const entry of persisted as Array<PersistedPromptQueue<QueuedItem>>) {
    if (entry.environmentId !== environmentId) continue;
    const parsed = parsePromptQueueKey(entry.queueKey);
    if (!parsed) continue;
    const source = byAgent.get(parsed.agent);
    if (!source) continue;
    applyPromptQueueSnapshot(source, entry);
  }
}

export async function hydratePromptQueue(
  queueKey: string,
  sources: ReadonlyArray<PromptQueueSource>,
  /** The queue's node's read (`backendForScope(scope).getPromptQueue`). */
  load: PromptQueueLoader,
): Promise<void> {
  const parsed = parsePromptQueueKey(queueKey);
  if (!parsed) return;
  const source = sources.find((candidate) => candidate.agent === parsed.agent);
  if (!source) return;

  const persisted = await load(queueKey);
  if (!persisted) {
    cache(source.scope).queueRevisions.delete(queueKey);
    observeDispatchError(source.scope, queueKey, undefined);
    source.setQueue(parsed.sessionKey, []);
    return;
  }
  applyPromptQueueSnapshot(source, persisted);
}
