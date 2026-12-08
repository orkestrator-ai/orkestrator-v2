/**
 * The sealed list cache (UI-performance item 2005, PL-1): a reload confirms
 * the environment and build-pipeline lists it last read without their bodies.
 *
 * The node snapshot (`node-snapshots.ts`, plan item 4003) cannot hold these
 * lists: its rule is that nothing readable on disk carries an environment's
 * prompt, agent settings or paths, or a pipeline's ticket text and queued
 * messages. So the lists are kept beside it, sealed:
 *
 * - **What is kept.** Per project, the rows the last read confirmed and the
 *   manifest generation and revision they were read at
 *   (`list-revisions.ts`'s parts): environments as the store holds them,
 *   pipelines as list rows without their detail or transcripts. A project
 *   whose rows changed since that read (an optimistic write, a newer read) is
 *   left out.
 * - **The seal.** AES-GCM with a key the node's backend process hands its
 *   clients (`get_list_cache_key`) and never writes down; this module keeps it
 *   in memory only. The node id is the additional data, so one node's entry
 *   never opens as another's. The plaintext is gzipped first when the window
 *   can. A copy opens only while the backend process that sealed it runs and
 *   answers this client; after a restart it cannot be opened and is dropped,
 *   which costs nothing, because its revisions would be stale anyway.
 * - **Opening** (`requestListCacheOpen`, then `runListCacheOpen`; tests
 *   call `openListCache`), when a scope is hydrated from its
 *   snapshot: read the entry, fetch the key, open it, and fill the stores
 *   (environments only until their first authoritative read; a pipeline only
 *   when the store does not hold it), seeding each project's revision. The
 *   boot reads wait for it (`listCacheOpening`), bounded by
 *   `LIST_CACHE_OPEN_BUDGET_MS`; a late open installs nothing. Each read then
 *   names the revision, and an unchanged list is answered without a body and
 *   kept: an `unchanged` answer is authoritative, the cache alone never is.
 * - **Writing** (`startListCacheWriter`, beside the snapshot writer), every
 *   30 s when the lists changed, and once on stop, only while the scope is
 *   `live`.
 * - **Bounds and clearing.** A separate IndexedDB database
 *   (`orkestrator-list-cache`) with per-node, total and count bounds and
 *   least-recently-used eviction. It clears with the snapshots: every
 *   protected whole-window or node clear, and a node leaving the registry.
 *
 * This module loads on demand, outside the renderer's startup graph: the
 * opening handshake, the undo and the protected-content clear registration
 * live in `list-cache-opening.ts`, which the snapshot code and the boot
 * reads import.
 *
 * Nothing here is logged except counts, sizes and error kinds.
 */

import { omitBuildPipelineListDetail } from "@orkestrator/protocol/build-pipeline-detail";
import { isProvisionalBackendId } from "@orkestrator/protocol/federation";
import * as backend from "@/lib/backend";
import { backendApiForScope } from "@/lib/backend/client";
import {
  createProjectsEnvironmentsApi,
  type ListRevisionKnowledge,
} from "@/lib/backend/projects-environments";
import {
  heldListParts,
  listCacheClearEpoch,
  listManifestGeneration,
  listObservationCount,
  listPartRevisionFor,
  pipelineListTokens,
  recordListPart,
} from "@/lib/list-revisions";
import {
  beginListCacheOpening,
  LIST_CACHE_OPEN_BUDGET_MS,
  listCacheClearPending,
  LIST_CACHE_PENDING_CLEAR_KEY,
  type ListCacheOpening,
} from "@/lib/list-cache-opening";
import { createLogger, logErrorKind } from "@/lib/logger";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import {
  indexedDbSnapshotBackend,
  type SnapshotBackend,
  type SnapshotEntryMeta,
} from "@/lib/node-scope/snapshot-store";
import { hasAuthoritativeReads, scopeSnapshotSync } from "@/lib/node-scope/snapshot-sync";
import {
  buildPipelineStore,
  isBuildPipeline,
  type BuildPipeline,
} from "@/stores/buildPipelineStore";
import { environmentStore } from "@/stores/environmentStore";
import type { Environment } from "@/types";

const log = createLogger("web.list-cache");

/** The sealed entries' database, beside the snapshots'. */
export const LIST_CACHE_DATABASE = "orkestrator-list-cache";
/** The entry format; another version is dropped on read. */
export const LIST_CACHE_VERSION = 1;
/** How often a live scope rewrites its cache (only when its lists changed). */
export const LIST_CACHE_WRITE_INTERVAL_MS = 30_000;
/** The first write after a scope starts. */
export const LIST_CACHE_FIRST_WRITE_MS = 5_000;

export interface ListCacheBounds {
  /** The largest one node's entry may be, in UTF-8 bytes. */
  readonly perNodeBytes: number;
  /** All nodes' entries together. */
  readonly totalBytes: number;
  /** How many nodes keep an entry. */
  readonly maxNodes: number;
}

/**
 * Pipeline list rows are tens of kilobytes before compression; a node with a
 * few dozen pipelines and a few hundred environments seals well under 2 MiB.
 */
export const DEFAULT_LIST_CACHE_BOUNDS: ListCacheBounds = Object.freeze({
  perNodeBytes: 2 * 1024 * 1024,
  totalBytes: 8 * 1024 * 1024,
  maxNodes: 32,
});

const PENDING_CLEAR_KEY = LIST_CACHE_PENDING_CLEAR_KEY;

// --- The sealed entry ------------------------------------------------------------

/** One node's stored entry: the sealed payload and what opening it needs. */
export interface SealedListCacheEntry {
  readonly version: typeof LIST_CACHE_VERSION;
  readonly nodeId: string;
  readonly savedAt: number;
  /** The AES-GCM nonce, base64. */
  readonly iv: string;
  /** The ciphertext, base64. */
  readonly data: string;
  /** Whether the plaintext was gzipped before sealing. */
  readonly compressed: boolean;
}

/** One project's rows at the revision they were read at. */
export interface ListCachePart<Row> {
  readonly projectId: string;
  readonly generation: string;
  readonly revision: string;
  readonly rows: readonly Row[];
}

/** What a sealed entry holds. */
export interface ListCachePayload {
  readonly version: typeof LIST_CACHE_VERSION;
  readonly environments: ReadonlyArray<ListCachePart<Environment>>;
  readonly pipelines: ReadonlyArray<ListCachePart<BuildPipeline>>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const REVISION = /^[a-f0-9]{32}$/u;

function isEntry(value: unknown): value is SealedListCacheEntry {
  return (
    isRecord(value) &&
    value.version === LIST_CACHE_VERSION &&
    typeof value.nodeId === "string" &&
    typeof value.savedAt === "number" &&
    typeof value.iv === "string" &&
    typeof value.data === "string" &&
    typeof value.compressed === "boolean"
  );
}

function partsOf<Row>(
  value: unknown,
  isRow: (row: unknown, projectId: string) => row is Row,
): Array<ListCachePart<Row>> | null {
  if (!Array.isArray(value)) return null;
  const parts: Array<ListCachePart<Row>> = [];
  for (const part of value as unknown[]) {
    if (
      !isRecord(part) ||
      typeof part.projectId !== "string" ||
      typeof part.generation !== "string" ||
      !REVISION.test(part.generation) ||
      typeof part.revision !== "string" ||
      !REVISION.test(part.revision) ||
      !Array.isArray(part.rows)
    ) {
      return null;
    }
    const projectId = part.projectId;
    if (!(part.rows as unknown[]).every((row) => isRow(row, projectId))) return null;
    parts.push({
      projectId,
      generation: part.generation,
      revision: part.revision,
      rows: part.rows as Row[],
    });
  }
  return parts;
}

function isEnvironmentRow(row: unknown, projectId: string): row is Environment {
  return (
    isRecord(row) &&
    typeof row.id === "string" &&
    row.projectId === projectId &&
    typeof row.order === "number"
  );
}

function isPipelineRow(row: unknown, projectId: string): row is BuildPipeline {
  return (
    isBuildPipeline(row) &&
    row.projectId === projectId &&
    Number.isSafeInteger(row.backendRevision) &&
    row.backendRevision >= 1
  );
}

/** `value` as a payload, or `null` when it is not one. */
export function parseListCachePayload(value: unknown): ListCachePayload | null {
  if (!isRecord(value) || value.version !== LIST_CACHE_VERSION) return null;
  const environments = partsOf(value.environments, isEnvironmentRow);
  const pipelines = partsOf(value.pipelines, isPipelineRow);
  if (!environments || !pipelines) return null;
  return { version: LIST_CACHE_VERSION, environments, pipelines };
}

// --- Sealing ---------------------------------------------------------------------

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return btoa(binary);
}

function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text.replace(/-/gu, "+").replace(/_/gu, "/"));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

async function through(
  bytes: Uint8Array<ArrayBuffer>,
  stream: CompressionStream | DecompressionStream,
): Promise<Uint8Array<ArrayBuffer>> {
  const piped = new Blob([bytes]).stream().pipeThrough(stream);
  return new Uint8Array(await new Response(piped).arrayBuffer());
}

const canCompress = () =>
  typeof CompressionStream === "function" && typeof DecompressionStream === "function";

/** The AES-GCM key for `raw` (32 bytes, base64 or base64url), usable only here. */
export async function importListCacheKey(raw: string): Promise<CryptoKey> {
  const bytes = fromBase64(raw);
  if (bytes.byteLength !== 32) throw new Error("A list cache key is 32 bytes");
  return crypto.subtle.importKey("raw", bytes, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

/** Seals `payload` for `nodeId` under `key`. */
export async function sealListCache(
  payload: ListCachePayload,
  key: CryptoKey,
  nodeId: string,
  savedAt = Date.now(),
): Promise<SealedListCacheEntry> {
  const compressed = canCompress();
  const plain = encoder.encode(JSON.stringify(payload));
  const body = compressed ? await through(plain, new CompressionStream("gzip")) : plain;
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: encoder.encode(nodeId) },
    key,
    body,
  );
  return {
    version: LIST_CACHE_VERSION,
    nodeId,
    savedAt,
    iv: toBase64(iv),
    data: toBase64(new Uint8Array(sealed)),
    compressed,
  };
}

/**
 * Opens `entry` with `key`, or `null` when it does not open (another
 * process's key, another node's entry, a damaged body) or holds no payload.
 */
export async function openSealedListCache(
  entry: SealedListCacheEntry,
  key: CryptoKey,
): Promise<ListCachePayload | null> {
  try {
    const opened = new Uint8Array(
      await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: fromBase64(entry.iv), additionalData: encoder.encode(entry.nodeId) },
        key,
        fromBase64(entry.data),
      ),
    );
    if (entry.compressed && !canCompress()) return null;
    const plain = entry.compressed
      ? await through(opened, new DecompressionStream("gzip"))
      : opened;
    return parseListCachePayload(JSON.parse(decoder.decode(plain)));
  } catch {
    return null;
  }
}

// --- The bounded store -----------------------------------------------------------

export interface ListCacheStore {
  readonly bounds: ListCacheBounds;
  read(nodeId: string): Promise<SealedListCacheEntry | null>;
  /** Stores `entry` (refused above the per-node bound) and evicts others to the bounds. */
  write(
    entry: SealedListCacheEntry,
  ): Promise<{ readonly bytes: number; readonly evicted: string[] }>;
  clear(nodeId: string): Promise<void>;
  clearAll(): Promise<void>;
  /** Drops the entries of nodes not in `known`. */
  prune(known: ReadonlySet<string>): Promise<string[]>;
  entries(): Promise<SnapshotEntryMeta[]>;
}

/** An entry larger than one node's bound. */
export class ListCacheTooLargeError extends Error {
  constructor(
    readonly bytes: number,
    readonly limit: number,
  ) {
    super("Sealed list cache larger than its per-node bound");
    this.name = "ListCacheTooLargeError";
  }
}

export function createListCacheStore(
  storage: SnapshotBackend,
  options: { readonly bounds?: Partial<ListCacheBounds>; readonly now?: () => number } = {},
): ListCacheStore {
  const bounds: ListCacheBounds = { ...DEFAULT_LIST_CACHE_BOUNDS, ...options.bounds };
  const now = options.now ?? Date.now;
  let chain: Promise<unknown> = Promise.resolve();
  let lastStamp = 0;
  const stamp = () => {
    lastStamp = Math.max(now(), lastStamp + 1);
    return lastStamp;
  };
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const next = chain.then(work, work);
    chain = next.catch(() => undefined);
    return next;
  };
  return {
    bounds,
    read: (nodeId) =>
      serial(async () => {
        const body = await storage.read(nodeId);
        if (body === null) return null;
        let entry: unknown;
        try {
          entry = JSON.parse(body);
        } catch {
          entry = null;
        }
        if (!isEntry(entry) || entry.nodeId !== nodeId) {
          await storage.remove([nodeId]);
          return null;
        }
        const meta = (await storage.listMeta()).find((item) => item.nodeId === nodeId);
        if (meta) await storage.touch({ ...meta, usedAt: stamp() });
        return entry;
      }),
    write: (entry) =>
      serial(async () => {
        const body = JSON.stringify(entry);
        const bytes = encoder.encode(body).byteLength;
        if (bytes > bounds.perNodeBytes)
          throw new ListCacheTooLargeError(bytes, bounds.perNodeBytes);
        const meta: SnapshotEntryMeta = {
          nodeId: entry.nodeId,
          bytes,
          savedAt: entry.savedAt,
          usedAt: stamp(),
        };
        await storage.write(meta, body);
        const others = (await storage.listMeta())
          .filter((item) => item.nodeId !== meta.nodeId)
          .sort((a, b) => a.usedAt - b.usedAt);
        let total = bytes + others.reduce((sum, item) => sum + item.bytes, 0);
        let count = others.length + 1;
        const evicted: string[] = [];
        for (const item of others) {
          if (total <= bounds.totalBytes && count <= bounds.maxNodes) break;
          evicted.push(item.nodeId);
          total -= item.bytes;
          count -= 1;
        }
        if (evicted.length > 0) await storage.remove(evicted);
        return { bytes, evicted };
      }),
    clear: (nodeId) => serial(() => storage.remove([nodeId])),
    clearAll: () => serial(() => storage.clear()),
    prune: (known) =>
      serial(async () => {
        const gone = (await storage.listMeta())
          .map((item) => item.nodeId)
          .filter((nodeId) => !known.has(nodeId));
        if (gone.length > 0) await storage.remove(gone);
        return gone;
      }),
    entries: () => serial(() => storage.listMeta()),
  };
}

// --- The store this renderer uses --------------------------------------------------

let configured: { store: ListCacheStore | null } | null = null;
let appStore: ListCacheStore | null | undefined;

function localStorageOrNull(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

/** The renderer's list cache: IndexedDB when the window has it, else `null`. */
export function listCacheStore(): ListCacheStore | null {
  if (configured) return configured.store;
  if (appStore !== undefined) return appStore;
  const storage = indexedDbSnapshotBackend(undefined, LIST_CACHE_DATABASE);
  appStore = storage ? createListCacheStore(storage) : null;
  // A clear the last page could not finish (a sign-out reloads at once).
  if (appStore && localStorageOrNull()?.getItem(PENDING_CLEAR_KEY))
    void clearAllListCaches().catch(() => undefined);
  return appStore;
}

/** Uses `store` (or none) in place of IndexedDB until the returned restore runs. For tests. */
export function configureListCache(store: ListCacheStore | null): () => void {
  const previous = configured;
  configured = { store };
  return () => {
    configured = previous;
  };
}

/** Drops `nodeId`'s entry. */
export function clearListCache(nodeId: string): Promise<void> {
  const store = listCacheStore();
  if (!store) return Promise.resolve();
  return store.clear(nodeId).catch((error: unknown) => {
    log.warn("clear-failed", { error: logErrorKind(error) });
    throw error;
  });
}

/** Drops every entry; recorded first, so a reload right after still clears. */
export function clearAllListCaches(): Promise<void> {
  const store = listCacheStore();
  if (!store) return Promise.resolve();
  const storage = localStorageOrNull();
  try {
    storage?.setItem(PENDING_CLEAR_KEY, "1");
  } catch {
    // Quota or a locked-down storage: the clear below still runs.
  }
  return store.clearAll().then(
    () => {
      try {
        storage?.removeItem(PENDING_CLEAR_KEY);
      } catch {
        // Retried on the next start.
      }
    },
    (error: unknown) => {
      log.warn("clear-failed", { error: logErrorKind(error) });
      throw error;
    },
  );
}

/** Drops the entries of nodes not in `known` (the command node's registry). */
export async function pruneListCaches(
  known: ReadonlySet<string>,
  store = listCacheStore(),
): Promise<void> {
  if (!store) return;
  try {
    await store.prune(known);
  } catch (error) {
    log.warn("clear-failed", { error: logErrorKind(error) });
  }
}

// --- The key ---------------------------------------------------------------------

const keys = new WeakMap<
  NodeScope,
  {
    nodeId: string;
    domains: ReturnType<NodeScope["client"]["domains"]["get"]>;
    clearEpoch: number;
    manifestGeneration: string | undefined;
    read: Promise<CryptoKey | null>;
  }
>();

/** The backend's process key, held only for the current authorized connection. */
export function listCacheKey(scope: NodeScope): Promise<CryptoKey | null> {
  const { nodeId } = scope;
  const domains = scope.client.domains.get();
  const clearEpoch = listCacheClearEpoch(nodeId);
  const manifestGeneration = listManifestGeneration(scope);
  const held = keys.get(scope);
  if (
    held?.nodeId === nodeId &&
    held.domains === domains &&
    held.clearEpoch === clearEpoch &&
    (held.manifestGeneration === undefined || held.manifestGeneration === manifestGeneration)
  ) {
    held.manifestGeneration = manifestGeneration;
    return held.read;
  }
  const read = Promise.resolve().then(async () => {
    try {
      const api = backendApiForScope(scope, createProjectsEnvironmentsApi, backend);
      return await importListCacheKey(await api.getListCacheKey());
    } catch {
      if (keys.get(scope)?.read === read) keys.delete(scope);
      return null;
    }
  });
  keys.set(scope, { nodeId, domains, clearEpoch, manifestGeneration, read });
  return read;
}

// --- Capture ---------------------------------------------------------------------

/** A stored pipeline as a list row to keep: no detail, no transcript bodies. */
function pipelineRow(pipeline: BuildPipeline): BuildPipeline {
  const row = omitBuildPipelineListDetail(pipeline) as BuildPipeline & {
    detailOmitted?: true;
  };
  const { detailOmitted: _marker, ...rest } = row;
  return {
    ...rest,
    sessions: rest.sessions.map((session) => {
      const {
        messages: _messages,
        loadedMessageRevision: _loaded,
        transcriptUnavailable: _unavailable,
        ...bare
      } = session as typeof session & {
        loadedMessageRevision?: number;
        transcriptUnavailable?: boolean;
      };
      return bare;
    }),
  };
}

function knowledgeOf(part: { knowledge: ListRevisionKnowledge }) {
  return { generation: part.knowledge.generation, revision: part.knowledge.revision };
}

/**
 * What `scope` would keep: each project whose rows are still the ones its
 * last read confirmed, with that read's revision.
 */
export function captureListCache(scope: NodeScope): ListCachePayload {
  const environments = scope.store(environmentStore).getState().environments;
  const pipelines = Array.from(scope.store(buildPipelineStore).getState().pipelines.values());
  const generation = listManifestGeneration(scope);
  const environmentParts: Array<ListCachePart<Environment>> = [];
  for (const part of heldListParts(scope, "environment")) {
    if (part.knowledge.generation !== generation) continue;
    const rows = environments.filter((environment) => environment.projectId === part.part);
    if (!listPartRevisionFor(scope, "environment", part.part, rows)) continue;
    environmentParts.push({ projectId: part.part, ...knowledgeOf(part), rows });
  }
  const pipelineParts: Array<ListCachePart<BuildPipeline>> = [];
  for (const part of heldListParts(scope, "pipeline")) {
    if (part.knowledge.generation !== generation) continue;
    const rows = pipelines.filter((pipeline) => pipeline.projectId === part.part);
    if (!listPartRevisionFor(scope, "pipeline", part.part, pipelineListTokens(rows))) continue;
    pipelineParts.push({ projectId: part.part, ...knowledgeOf(part), rows: rows.map(pipelineRow) });
  }
  return {
    version: LIST_CACHE_VERSION,
    environments: environmentParts,
    pipelines: pipelineParts,
  };
}

// --- Opening ---------------------------------------------------------------------

export {
  LIST_CACHE_OPEN_BUDGET_MS,
  listCacheOpening,
  undoListCache,
} from "@/lib/list-cache-opening";

/** Puts `payload`'s lists into `scope`'s stores where nothing authoritative has landed yet. */
function install(
  scope: NodeScope,
  payload: ListCachePayload,
  installedPipelines: Map<string, BuildPipeline>,
): number {
  let parts = 0;
  const environments = scope.store(environmentStore);
  if (!hasAuthoritativeReads(scope, ["environment"]) && payload.environments.length > 0) {
    const replaced = new Set(payload.environments.map((part) => part.projectId));
    const rows = [
      ...environments.getState().environments.filter((row) => !replaced.has(row.projectId)),
      ...payload.environments.flatMap((part) => part.rows),
    ].sort((a, b) => a.order - b.order);
    // `setState`: the store must not claim an authoritative read.
    environments.setState({ environments: rows });
    const installed = environments.getState().environments;
    for (const part of payload.environments) {
      recordListPart(
        scope,
        "environment",
        part.projectId,
        { generation: part.generation, revision: part.revision },
        installed.filter((row) => row.projectId === part.projectId),
      );
      parts += 1;
    }
  }
  const pipelines = scope.store(buildPipelineStore);
  for (const part of payload.pipelines) {
    for (const row of part.rows) {
      if (pipelines.getState().pipelines.has(row.id)) continue;
      // Shown as a list row: a view that needs the detail reads the pipeline.
      const marked = { ...row, detailOmitted: true } as BuildPipeline;
      pipelines.getState().replacePipeline(marked);
      const stored = pipelines.getState().pipelines.get(row.id);
      if (stored) installedPipelines.set(row.id, stored);
    }
    const held = Array.from(pipelines.getState().pipelines.values()).filter(
      (pipeline) => pipeline.projectId === part.projectId,
    );
    const tokens = pipelineListTokens(held);
    const expected = pipelineListTokens(part.rows);
    if (tokens.length === expected.length && tokens.every((token, i) => token === expected[i])) {
      recordListPart(
        scope,
        "pipeline",
        part.projectId,
        { generation: part.generation, revision: part.revision },
        tokens,
      );
      parts += 1;
    }
  }
  return parts;
}

/**
 * Opens `nodeId`'s sealed list cache into `scope` (just hydrated from that
 * node's snapshot, before its services start). Bounded by `budgetMs`; the
 * boot reads wait for it through `listCacheOpening`. The app opens it through
 * `requestListCacheOpen` (`list-cache-opening.ts`), which loads this module
 * on demand.
 */
export function openListCache(
  scope: NodeScope,
  nodeId: string,
  options: { readonly store?: ListCacheStore | null; readonly budgetMs?: number } = {},
): void {
  const store = options.store === undefined ? listCacheStore() : options.store;
  if (!store) return;
  const opening = beginListCacheOpening(
    scope,
    options.budgetMs ?? LIST_CACHE_OPEN_BUDGET_MS,
    nodeId,
  );
  if (opening) openInto(scope, nodeId, store, opening);
}

/** The open `requestListCacheOpen` registered, run once this module has loaded. */
export function runListCacheOpen(
  scope: NodeScope,
  nodeId: string,
  opening: ListCacheOpening,
): void {
  const store = listCacheStore();
  if (!store || opening.expired) {
    opening.done();
    return;
  }
  openInto(scope, nodeId, store, opening);
}

function openInto(
  scope: NodeScope,
  nodeId: string,
  store: ListCacheStore,
  opening: ListCacheOpening,
): void {
  const initialNodeId = scope.nodeId;
  const current = () =>
    !opening.expired &&
    !scope.disposed &&
    (scope.nodeId === initialNodeId || scope.nodeId === nodeId) &&
    opening.clearEpoch === listCacheClearEpoch(nodeId) &&
    !listCacheClearPending(nodeId) &&
    !localStorageOrNull()?.getItem(PENDING_CLEAR_KEY);
  void (async () => {
    if (!current()) return;
    const entry = await store.read(nodeId);
    if (!entry || !current()) return;
    const domains = scope.client.domains.get();
    const key = await listCacheKey(scope);
    if (!key || !current()) return;
    const payload = await openSealedListCache(entry, key);
    if (!current() || (domains !== null && scope.client.domains.get() !== domains)) return;
    if (!payload) {
      // Sealed by an earlier backend process (or damaged): it can never open.
      await store.clear(nodeId);
      return;
    }
    const installed = new Map<string, BuildPipeline>();
    opening.undoInstalled = () => {
      const pipelines = scope.store(buildPipelineStore);
      for (const [id, pipeline] of installed) {
        if (pipelines.getState().pipelines.get(id) === pipeline) {
          pipelines.getState().removePipeline(id);
        }
      }
      installed.clear();
    };
    const parts = install(scope, payload, installed);
    const memo = keys.get(scope);
    if (memo) memo.manifestGeneration ??= listManifestGeneration(scope);
    log.info("opened", { parts });
  })()
    .catch((error: unknown) => log.warn("open-failed", { error: logErrorKind(error) }))
    .finally(opening.done);
}

// --- The writer ------------------------------------------------------------------

export interface ListCacheWriterOptions {
  readonly store?: ListCacheStore | null;
  readonly intervalMs?: number;
  readonly firstWriteMs?: number;
  readonly now?: () => number;
}

/**
 * Writes `scope`'s sealed list cache after `firstWriteMs`, every `intervalMs`
 * and once when stopped; each time only when the scope is `live` under a
 * proven id, its backend gives a key, and the kept lists changed. Returns the
 * stop.
 */
export function startListCacheWriter(
  scope: NodeScope,
  options: ListCacheWriterOptions = {},
): () => void {
  const store = options.store === undefined ? listCacheStore() : options.store;
  if (!store) return () => undefined;
  const intervalMs = options.intervalMs ?? LIST_CACHE_WRITE_INTERVAL_MS;
  const now = options.now ?? Date.now;
  let last: {
    plain: string;
    clearEpoch: number;
    nodeId: string;
    domains: ReturnType<NodeScope["client"]["domains"]["get"]>;
    manifestGeneration: string | undefined;
  } | null = null;
  let writing = false;
  let stopped = false;
  let dirty = true;
  let capturedObservation = -1;
  const markDirty = () => {
    dirty = true;
  };
  const unsubscribes: Array<() => void> = [];
  try {
    unsubscribes.push(scope.store(environmentStore).subscribe(markDirty));
    unsubscribes.push(scope.store(buildPipelineStore).subscribe(markDirty));
  } catch {
    // A scope already closing: the writer captures on every tick instead.
  }

  const write = (): void => {
    if (writing) return;
    const nodeId = scope.nodeId;
    const clearEpoch = listCacheClearEpoch(nodeId);
    const domains = scope.client.domains.get();
    const manifestGeneration = listManifestGeneration(scope);
    const sameSource =
      last?.clearEpoch === clearEpoch &&
      last.nodeId === nodeId &&
      last.domains === domains &&
      last.manifestGeneration === manifestGeneration;
    const observation = listObservationCount(scope);
    if (!dirty && sameSource && capturedObservation === observation) return;
    const current = () =>
      !scope.disposed &&
      scope.nodeId === nodeId &&
      clearEpoch === listCacheClearEpoch(nodeId) &&
      !listCacheClearPending(nodeId) &&
      !localStorageOrNull()?.getItem(PENDING_CLEAR_KEY) &&
      scope.client.domains.get() === domains &&
      listManifestGeneration(scope) === manifestGeneration &&
      scopeSnapshotSync(scope).get().state === "live";
    let payload: ListCachePayload;
    try {
      if (isProvisionalBackendId(nodeId) || !current()) {
        return;
      }
      payload = captureListCache(scope);
    } catch {
      return;
    }
    dirty = unsubscribes.length === 0;
    capturedObservation = observation;
    const plain = JSON.stringify(payload);
    if (payload.environments.length === 0 && payload.pipelines.length === 0) return;
    if (sameSource && last?.plain === plain) return;
    writing = true;
    void (async () => {
      const key = await listCacheKey(scope);
      if (!key) {
        dirty = true;
        return;
      }
      if (!current()) return;
      const sealAndWrite = async (value: ListCachePayload) => {
        const sealed = await sealListCache(value, key, nodeId, now());
        // The store serializes enqueues. A later clear deletes this write,
        // and an earlier clear invalidates it before it can be enqueued.
        return current() ? store.write(sealed) : null;
      };
      let written: Awaited<ReturnType<ListCacheStore["write"]>> | null;
      try {
        written = await sealAndWrite(payload);
      } catch (error) {
        if (!(error instanceof ListCacheTooLargeError) || payload.pipelines.length === 0)
          throw error;
        if (!current()) return;
        // Pipelines are the large part: keep the environments alone.
        log.warn("refused", { bytes: error.bytes });
        written = await sealAndWrite({ ...payload, pipelines: [] });
      }
      if (!written) return;
      if (written.evicted.length > 0) log.info("evicted", { count: written.evicted.length });
      last = { plain, clearEpoch, nodeId, domains, manifestGeneration };
    })()
      .catch((error: unknown) => {
        dirty = true;
        if (error instanceof ListCacheTooLargeError) {
          log.warn("refused", { bytes: error.bytes });
        } else {
          log.warn("write-failed", { error: logErrorKind(error) });
        }
      })
      .finally(() => {
        writing = false;
      });
  };

  let timer: ReturnType<typeof setTimeout> | null = setTimeout(function tick() {
    write();
    timer = stopped ? null : setTimeout(tick, intervalMs);
  }, options.firstWriteMs ?? LIST_CACHE_FIRST_WRITE_MS);

  return () => {
    if (stopped) return;
    stopped = true;
    if (timer) clearTimeout(timer);
    timer = null;
    write();
    for (const unsubscribe of unsubscribes.splice(0)) unsubscribe();
  };
}
