import type { CoordinatorWorkflowAssociation } from "@orkestrator/protocol/coordinator";
import type { AgentMailStore } from "./agent-mail-store.js";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { STORAGE_DATABASE_FILE, StorageDatabase } from "./database.js";
import {
  databaseStoreForPath,
  openBackendDatabase,
  STORAGE_MIGRATIONS,
  storeLayout,
} from "./stores.js";
import type { StorageContext } from "./context.js";
import { keyStoredCoordinatorRecords } from "./coordinator-record-rows.js";
import type { StorageRepositories } from "./repositories.js";
import { StorageService } from "./service.js";
import type { AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import type { PersistedBuildPipeline, PersistedNativeAgentTurnOutcome } from "../models.js";
import { BUILD_PIPELINE_VERSION, isBuildPipeline } from "@orkestrator/protocol/build-pipeline";
import { nativeAgentSessionStorageKey } from "../native-agent/service-shared.js";

/**
 * Test helpers for the backend database. Stores are named by the data-dir
 * relative JSON path they replaced (`"kanban.json"`), so a test that used to
 * seed or inspect a file changes only the call, not its fixture.
 *
 * Each helper opens its own short-lived connection, which behaves like another
 * backend process sharing the directory: a running `StorageService` observes
 * the write through the store's committed revision.
 */

function storeName(file: string): string {
  const store = databaseStoreForPath(file);
  if (!store) throw new Error(`${file} is not a database store`);
  return store;
}

function withDatabase<T>(dataDir: string, run: (database: StorageDatabase) => T): T {
  const database = openBackendDatabase(dataDir);
  try {
    return run(database);
  } finally {
    database.close();
  }
}

/**
 * Replaces a store's whole value, like an external write of the old file.
 * `coordinators.json` may list its work records and receipts as arrays, as the
 * file did: they are stored as the rows an upgrade makes of them.
 */
export function seedStore(dataDir: string, file: string, value: unknown): void {
  const store = storeName(file);
  const stored = store === "coordinators" ? keyStoredCoordinatorRecords(value) : value;
  withDatabase(dataDir, (database) => database.writeStore(store, stored));
}

/** The work records committed in a data directory, in stored order. */
export function readStoredCoordinatorWorkflows(dataDir: string): CoordinatorWorkflowAssociation[] {
  const stored = readStoredValue<{ workflows?: Record<string, CoordinatorWorkflowAssociation> }>(
    dataDir,
    "coordinators.json",
  );
  return Object.values(stored?.workflows ?? {});
}

/** Stores text that is not valid JSON: a store imported from a corrupt file. */
export function seedUnreadableStore(dataDir: string, file: string, raw = "{ not json"): void {
  withDatabase(dataDir, (database) =>
    database.transaction(() => database.writeRawDocumentInTransaction(storeName(file), raw)),
  );
}

/** A store's committed value, or `undefined` when it was never written. */
export function readStoredValue<T = unknown>(dataDir: string, file: string): T | undefined {
  return withDatabase(dataDir, (database) => {
    const snapshot = database.readStore(storeName(file));
    return snapshot ? (snapshot.value as T) : undefined;
  });
}

type StoredPromptQueueRecord = {
  messages: unknown[];
  outstandingClaim?: unknown;
  updatedAt: string;
  revision: number;
};

/**
 * Moves the head of a stored prompt queue into `outstandingClaim`, the way the
 * removed prompt-queue claim command of backends before v2.30.0-beta did: a
 * fresh token, the message, `claimedAt`, and `expiresAt` (default: a
 * five-minute lease), with the revision bumped. Every load of a running
 * `StorageService` restores any stored claim to the head, live lease or not
 * (`restoreLegacyPromptQueueClaims`). Returns the token.
 */
export function seedLegacyPromptQueueClaim(
  dataDir: string,
  queueKey: string,
  messageId: string,
  options: { claimedAt?: string | number | Date; expiresAt?: string | number | Date } = {},
): string {
  const queues = readStoredValue<Record<string, StoredPromptQueueRecord>>(
    dataDir,
    "prompt-queues.json",
  );
  const queue = queues?.[queueKey];
  if (!queues || !queue) throw new Error(`No stored prompt queue ${queueKey}`);
  if (queue.outstandingClaim) throw new Error(`${queueKey} already has a claim`);
  const [head, ...rest] = queue.messages;
  if (typeof head !== "object" || head === null || (head as { id?: unknown }).id !== messageId) {
    throw new Error(`${messageId} is not the head of ${queueKey}`);
  }
  const claimedAt = new Date(options.claimedAt ?? Date.now());
  const expiresAt = new Date(options.expiresAt ?? claimedAt.getTime() + 5 * 60 * 1000);
  const token = randomUUID();
  queues[queueKey] = {
    ...queue,
    messages: rest,
    outstandingClaim: {
      token,
      message: head,
      claimedAt: claimedAt.toISOString(),
      expiresAt: expiresAt.toISOString(),
    },
    updatedAt: new Date().toISOString(),
    revision: queue.revision + 1,
  };
  seedStore(dataDir, "prompt-queues.json", queues);
  return token;
}

/**
 * Appends one turn outcome to a stored native agent session's `turnOutcomes`,
 * from outside the backend, as a provider's failed turn would have recorded
 * it. Live specs use it (through `e2e/agent-testing/backend-store.ts`) to give
 * a running profile a usage-limited tab without spending a plan. Returns
 * false when the session does not exist.
 */
export function appendNativeAgentTurnOutcome(
  dataDir: string,
  session: { environmentId: string; agent: AgentPlatform; logicalSessionKey: string },
  outcome: PersistedNativeAgentTurnOutcome,
): boolean {
  const key = nativeAgentSessionStorageKey(
    session.environmentId,
    session.agent,
    session.logicalSessionKey,
  );
  return withDatabase(dataDir, (database) =>
    database.updateStoreRow(storeName("native-agent-sessions.json"), key, (current) => {
      if (!current || typeof current !== "object") return { result: false };
      const stored = current as { turnOutcomes?: PersistedNativeAgentTurnOutcome[] };
      return {
        result: true,
        value: {
          ...stored,
          turnOutcomes: [...(stored.turnOutcomes ?? []).slice(-49), outcome],
          updatedAt: new Date().toISOString(),
        },
      };
    }),
  );
}

/**
 * Stores one new build pipeline from outside the backend, as a second backend
 * process sharing the directory would: through `saveBuildPipeline`, so the
 * record, its revision and its admission checks are the ones a real pipeline
 * gets. Real-stack specs use it (through `e2e/agent-testing/backend-store.ts`)
 * to give a running profile a pipeline in a chosen state without starting a
 * provider turn; the backend offers no command that writes an arbitrary
 * snapshot. The snapshot must pass `isBuildPipeline` once it is marked
 * backend-controlled, must not exist yet, and should be in a finished phase:
 * nothing schedules a supervisor pass for a pipeline stored this way.
 */
export async function seedBuildPipeline(
  dataDir: string,
  snapshot: Record<string, unknown>,
): Promise<PersistedBuildPipeline> {
  const pipeline = { ...snapshot, controller: "backend", backendRevision: 1 };
  if (!isBuildPipeline(pipeline)) throw new Error("Not a build pipeline snapshot");
  // No `init()`: the database opens on first use, and nothing else (config
  // migrations, snapshots) should run against a live profile's directory.
  const storage = new StorageService(dataDir, { snapshots: false });
  try {
    if (await storage.getBuildPipeline(pipeline.id)) {
      throw new Error(`Build pipeline ${pipeline.id} already exists`);
    }
    const saved = await storage.saveBuildPipeline(
      pipeline.id,
      pipeline.projectId,
      pipeline.environmentId,
      BUILD_PIPELINE_VERSION,
      pipeline,
      0,
    );
    if (saved.id !== pipeline.id) {
      throw new Error(`An active build pipeline already holds this admission: ${saved.id}`);
    }
    return saved;
  } finally {
    storage.close();
  }
}

export function hasStore(dataDir: string, file: string): boolean {
  return withDatabase(dataDir, (database) => database.hasStore(storeName(file)));
}

export function deleteStoredValue(dataDir: string, file: string): void {
  withDatabase(dataDir, (database) => database.deleteStore(storeName(file)));
}

/**
 * Whether `needle` is readable anywhere in the database files (main file, WAL
 * and shared memory). The privacy check for deletes: content a delete removed
 * must not survive in free pages or old WAL frames.
 */
export function storageFilesContain(dataDir: string, needle: string): boolean {
  const target = Buffer.from(needle, "utf8");
  for (const suffix of ["", "-wal", "-shm"]) {
    const file = path.join(dataDir, `${STORAGE_DATABASE_FILE}${suffix}`);
    let bytes: Buffer;
    try {
      bytes = fs.readFileSync(file);
    } catch {
      continue;
    }
    if (bytes.includes(target)) return true;
  }
  return false;
}

/**
 * Writes a pre-SQLite JSON store file. Only meaningful in a data directory
 * whose database does not exist yet: the first open imports it (and applies
 * the one-shot record upgrades), exactly as an upgraded installation would.
 */
export function writeLegacyStore(dataDir: string, file: string, value: unknown): void {
  storeName(file);
  if (fs.existsSync(path.join(dataDir, STORAGE_DATABASE_FILE))) {
    throw new Error("writeLegacyStore needs a data directory without a database");
  }
  const target = path.join(dataDir, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, `${JSON.stringify(value, null, 2)}\n`);
}

/**
 * Writes every legacy-backed store of `dataDir` as JSON files into `targetDir`, after
 * `edit` (return `undefined` to keep a value). Lets a test build current state
 * through the API, rewrite a record into an older shape, and then exercise the
 * real import and upgrade path by opening `targetDir`.
 */
export function exportStoresAsLegacyJson(
  dataDir: string,
  targetDir: string,
  edit: (file: string, value: unknown) => unknown = () => undefined,
): void {
  const values = withDatabase(dataDir, (database) =>
    database.listStores().map((store) => [store, database.readStore(store)?.value] as const),
  );
  for (const [store, value] of values) {
    const file = `${store}.json`;
    // Engine stores that never had a legacy JSON file (web annotations,
    // transcript manifests, display tails) have nothing to export.
    if (!databaseStoreForPath(file)) continue;
    const edited = edit(file, structuredClone(value));
    writeLegacyStore(targetDir, file, edited === undefined ? value : edited);
  }
}

/**
 * The context and repositories behind a `StorageService`, for tests that drive
 * a store primitive or a repository helper the facade does not expose. The one
 * place tests reach past the facade; production code never does.
 */
export function storageInternals(storage: StorageService): {
  context: StorageContext;
  repos: StorageRepositories;
} {
  return storage as unknown as { context: StorageContext; repos: StorageRepositories };
}

/** Time passed: every unconfirmed mail dispatch may be checked again now. */
export async function makeMailChecksDue(storage: StorageService): Promise<void> {
  const { store } = storageInternals(storage).repos.agentMailInjects as unknown as {
    store: AgentMailStore;
  };
  await store.enqueue(async () => {
    const mail = await store.load();
    for (const entry of mail.pendingInject) delete entry.retryAt;
    await store.save(mail);
  });
}

/** The open database of a running `StorageService`. */
export function storageDatabase(storage: StorageService): StorageDatabase {
  return storageInternals(storage).context.database;
}

/** Runs `run` against an initialised `StorageService` in a fresh data dir, then removes it. */
export async function withTemporaryStorage<T>(
  run: (storage: StorageService, dataDir: string) => Promise<T>,
): Promise<T> {
  const dataDir = await fs.promises.mkdtemp(path.join(tmpdir(), "orkestrator-backend-storage-"));
  const storage = new StorageService(dataDir);
  await storage.init();
  try {
    return await run(storage, dataDir);
  } finally {
    await fs.promises.rm(dataDir, { recursive: true, force: true });
  }
}

/** Seed the receipt as an older backend wrote it, then run the actual upgrade. */
export function upgradedLaunchReceipt(
  directory: string,
  receipt: CoordinatorWorkflowAssociation,
): CoordinatorWorkflowAssociation {
  const before = new StorageDatabase(directory, {
    layoutFor: storeLayout,
    migrations: STORAGE_MIGRATIONS.filter((migration) => migration.version < 11),
  });
  before.writeStore("coordinators", { workspaces: [], workflows: [receipt] });
  before.close();
  const after = openBackendDatabase(directory);
  try {
    const { workflows } = after.readStore("coordinators")!.value as {
      workflows: Record<string, CoordinatorWorkflowAssociation>;
    };
    return Object.values(workflows)[0]!;
  } finally {
    after.close();
  }
}
