import fs from "node:fs";
import path from "node:path";
import { BUILD_PIPELINE_TRANSCRIPT_STORE_LAYOUTS } from "../build-pipeline/index.js";
import { NATIVE_AGENT_DISPLAY_TAIL_STORE_LAYOUTS } from "../native-agent/index.js";
import {
  changeLedgerMigration,
  moveChangeLedgerMigration,
} from "../change-tracking/ledger-schema.js";
import { recurringWorkMetrics, recurringDiagnosticsRegistry } from "../recurring/index.js";
import { snapshotBeforeMigration } from "./backups.js";
import {
  buildPipelineReviewReportUpgradeMigration,
  kanbanNumbersMigration,
  kanbanTicketSectionsUpgradeMigration,
  multiReviewAddressFindingsRepairUpgradeMigration,
  recordShapeUpgradeMigration,
} from "./record-upgrades.js";
import {
  RETIRED_LEGACY_STORES,
  queueLoopedReviewSessions,
  retireLoopedReviewsMigration,
  retireOpenCode2SessionsMigration,
} from "./retired-features.js";
import { workflowVocabularyUpgradeMigration } from "./workflow-vocabulary-upgrade.js";
import { packagePreparationPhaseUpgradeMigration } from "./package-preparation-phase-upgrade.js";
import { graphVocabularyUpgradeMigration } from "./graph-vocabulary-upgrade.js";
import { coordinatorReceiptVocabularyUpgradeMigration } from "./coordinator-receipt-vocabulary-upgrade.js";
import {
  coordinatorRecordRowsMigration,
  coordinatorStoreInArchivedShape,
  coordinatorStoreWithRecordArrays,
} from "./coordinator-record-rows.js";
import {
  WEB_ANNOTATION_STORE_LAYOUT,
  WEB_ANNOTATION_STORE_PREFIX,
} from "../web-annotations/store-layout.js";
import { USAGE_HISTORY_STORE_LAYOUTS } from "../usage-history-layout.js";
import {
  mapNamespaceDocumentRecord,
  PUBLIC_OPERATION_NAMESPACE_LAYOUT,
  PUBLIC_OPERATION_NAMESPACE_STORE,
  publicOperationRowsMigration,
} from "./public-operation-rows.js";
import { HEALTH_SUMMARY_STORE_LAYOUTS } from "../health-summary-layout.js";
import { AUTOMATION_EVENTS_STORE_LAYOUTS } from "../automation-events/layout.js";
import { SCHEDULED_JOBS_STORE_LAYOUTS } from "../scheduled-jobs/layout.js";
import { PERMISSION_RULE_STORE_LAYOUTS } from "../permission-rules/index.js";
import { RICH_INTERACTION_STORE_LAYOUTS } from "../rich-interactions/index.js";
import { CREDENTIAL_STORE_LAYOUTS } from "../credentials/index.js";
import {
  TRANSCRIPT_ARTIFACT_ENGINE_STORE_LAYOUTS,
  TRANSCRIPT_ARTIFACT_STORE_LAYOUT,
  TRANSCRIPT_ARTIFACT_STORE_PREFIX,
} from "../transcript-artifacts/store-layout.js";
import {
  StorageDatabase,
  type StorageDatabaseOptions,
  type StorageMigration,
  type StorageMigrationContext,
  type StoreLayout,
} from "./database.js";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import { backgroundCheckpointsByDefault } from "./checkpointer.js";

const log = createLogger("storage");

/**
 * Registry of the backend stores kept in the SQLite database, and the one-time
 * import of the JSON files they replace.
 *
 * A store's name is its former file path relative to the data directory
 * without `.json` (`kanban`, `public-operations/index`). Two files are not
 * here on purpose: `config.json` and `agent-platforms.json` are read, and on
 * first run written, by the Electron main process and the toolchain installer
 * before the backend exists. Those run under Node, which has no `bun:sqlite`.
 */

const ownerField =
  (field: string) =>
  (value: unknown): string | undefined => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const owner = (value as Record<string, unknown>)[field];
    return typeof owner === "string" ? owner : undefined;
  };

export const COMPOSE_DRAFTS_STORE = "compose-drafts";

/** The indexed owner of a compose draft row. */
export function composeDraftOwner(value: unknown): string | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const { ownerType, ownerId } = value as Record<string, unknown>;
  return (ownerType === "environment" || ownerType === "project") &&
    typeof ownerId === "string" &&
    ownerId
    ? `${ownerType}:${ownerId}`
    : undefined;
}

const STORE_LAYOUTS: Record<string, StoreLayout> = {
  projects: { kind: "array" },
  environments: { kind: "array", owner: ownerField("projectId") },
  // One-time corrections of stored environments that have run, one row each.
  "environment-corrections": { kind: "record" },
  "project-removal-fences": { kind: "record" },
  "agent-model-catalog": { kind: "document" },
  "opencode-model-catalog": { kind: "envelope", collections: ["catalogs"] },
  sessions: { kind: "array", owner: ownerField("environmentId") },
  "pane-layouts": { kind: "record" },
  "multi-reviews": { kind: "record", owner: ownerField("environmentId") },
  "build-pipelines": { kind: "record" },
  // Owned by environment so a delete finds its sessions without parsing the
  // store; rows written before the owner existed are backfilled at open
  // (`backfillNativeAgentSessionOwners`).
  "native-agent-sessions": { kind: "record", owner: ownerField("environmentId") },
  "agent-interaction-resolution-journal": { kind: "document" },
  "prompt-queues": { kind: "record" },
  "auto-pipeline-drafts": { kind: "record", owner: ownerField("environmentId") },
  // Owned by `ownerType:ownerId`, so one environment's drafts are read
  // without decoding every draft (the annotation migration scans them).
  // Rows written before the owner existed are backfilled at open.
  "compose-drafts": { kind: "record", owner: composeDraftOwner },
  "diff-reviews": { kind: "record" },
  "file-drafts": { kind: "record" },
  "agent-handoffs": { kind: "record" },
  "agent-mail": { kind: "envelope", collections: ["mailboxes", "idempotency", "counterparts"] },
  coordinators: { kind: "envelope", collections: ["workspaces", "workflows", "actionReceipts"] },
  kanban: { kind: "array", owner: ownerField("projectId") },
  "kanban-sync": { kind: "document" },
  "kanban-numbers": { kind: "array", key: "projectId" },
  "kanban-labels": { kind: "array", key: "projectId" },
  // Image files a project removal still has to unlink, one row per image id
  // (`kanban-project-removal.ts`); content-free.
  "kanban-image-deletions": { kind: "record" },
  "project-notes": { kind: "array", key: "projectId" },
  "feature-plans": { kind: "array", owner: ownerField("projectId") },
  "linear-auth": { kind: "document" },
  "linear-completion-comments": { kind: "array", key: "pipelineId" },
  "linear-board-links": { kind: "array", key: "key" },
  "linear-sync": { kind: "document" },
  "ticket-admissions": { kind: "array", key: "operationId" },
  "linear-moves": { kind: "array", key: "operationId" },
  "ticket-fences": { kind: "array", key: "key" },
  "ticket-evidence": { kind: "array", key: "key" },
  "linear-issue-creates": { kind: "array", key: "requestKey" },
  "linear-merged-labels": { kind: "array", key: "key" },
  "linear-pending-comments": {
    kind: "array",
    key: "pipelineId",
    owner: ownerField("projectId"),
  },
  "github-completion-comments": { kind: "array", key: "pipelineId" },
  "github-pending-comments": {
    kind: "array",
    key: "pipelineId",
    owner: ownerField("projectId"),
  },
  "preview-services": { kind: "envelope", collections: ["definitions"] },
  "preview-settings": { kind: "document" },
  "backend-identity": { kind: "document" },
  "backend-profile": { kind: "document" },
  "node-registry": { kind: "document" },
  "node-attachments": { kind: "document" },
  "node-summaries": { kind: "document" },
  "node-outcomes": { kind: "document" },
  "node-mail": { kind: "document" },
  "coordinator-usage-limit-notices": { kind: "document" },
  "remote-access": { kind: "document" },
  "remote-shell-audit": { kind: "document" },
  "node-action-requests": { kind: "document" },
  "agent-accounts": { kind: "document" },
  "github-delivery": { kind: "document" },
  "public-operations/index": { kind: "document" },
  "control-mcp-voice-interrupts": { kind: "document" },
  "pending-session-forks": { kind: "record", owner: ownerField("namespace") },
  "environment-cleanup-ledger": { kind: "envelope", collections: ["entries"] },
  "environment-cleanup-sweeps": { kind: "document" },
  "workflow-results": { kind: "envelope", collections: ["entries"] },
  "workflow-result-tools": { kind: "document" },
  // Item 405 adds `sharing` (the signing keys row) and `approvals` (approved
  // project-template copies and rejections, one row per project).
  "graph-templates": {
    kind: "envelope",
    collections: ["templates", "projects", "sharing", "approvals"],
  },
  // Graph runs (plan P2.1): one row per run, owned by its environment; and
  // their artifacts, one row per artifact plus a usage row per run, owned by run.
  "graph-runs": { kind: "record", owner: ownerField("environmentId") },
  "graph-artifacts": { kind: "record", owner: ownerField("runId") },
  // "Describe a graph" (item 215): one row per environment, its latest job.
  "graph-editor": { kind: "record", owner: ownerField("environmentId") },
  "graph-describe": { kind: "record", owner: ownerField("environmentId") },
  // One row per `ask_agents` call (`docs/architecture/suborks.md`).
  "native-agent-suborks": { kind: "record", owner: ownerField("environmentId") },
  // The check before a merge while GitHub's checks do not decide: one row per
  // environment, its newest (`merge-checks.ts`).
  "merge-checks": { kind: "record", owner: ownerField("environmentId") },
  // Shared client presentation state (client-state.ts): one row per
  // project, and the notice dismissals and the sidebar's sort menu choices
  // as one row each.
  "coordinator-pane-layouts": { kind: "record", owner: ownerField("projectId") },
  "coordinator-upstream-declines": { kind: "record", owner: ownerField("projectId") },
  "coordinator-upstream-auto-merge": { kind: "record", owner: ownerField("projectId") },
  "notice-dismissals": { kind: "record" },
  "sidebar-view-settings": { kind: "record" },
  // Coordinator action cards marked done by hand: one row per conversation,
  // owned by its project.
  "coordinator-action-marks": { kind: "record", owner: ownerField("projectId") },
  // Setup commands the user approved, one row per project (`setup-approval.ts`).
  "setup-approvals": { kind: "record", owner: ownerField("projectId") },
  // Pull requests a coordinator watches, one row per project (`coordinator/pr-watches.ts`).
  "coordinator-watched-pull-requests": { kind: "record", owner: ownerField("projectId") },
  // Status questions Orkestrator asked, one row per round (`home-status-rounds.ts`).
  "home-status-rounds": { kind: "record" },
  // This machine's load history, one row (`machine-load-history.ts`).
  "machine-load-history": { kind: "record" },
  // That the last stop was asked for, one row until the next start (`planned-stops.ts`).
  "planned-stop": { kind: "record" },
  // What finished builds and Multi Reviews left behind, one row each (`work-history.ts`).
  "work-history": { kind: "record", owner: ownerField("projectId") },
  // What their tests gave, with the end of each command's output (`kept-test-results.ts`).
  "kept-test-results": { kind: "record", owner: ownerField("projectId") },
  // Agent Capabilities (`capabilities.ts`): the command node's setups,
  // packages, operations and receipts; one row per record in each collection.
  capabilities: {
    kind: "envelope",
    collections: [
      "packages",
      "components",
      "setups",
      "assignments",
      "operations",
      "receipts",
      "observations",
      "updates",
      "drift",
      "activity",
      "artifacts",
      "machines",
      "inspections",
      "approvals",
      "requests",
      "imports",
      "launches",
    ],
  },
  // This machine's capability executor record: the accepted epoch and applied plan keys.
  "capability-executor": { kind: "document" },
};

/**
 * Stores of engines that have no legacy JSON file to import: the legacy
 * import iterates {@link STORE_LAYOUTS} only.
 */
const ENGINE_STORE_LAYOUTS: Record<string, StoreLayout> = {
  "storage-deletion-fences": { kind: "record" },
  "storage-legacy-json-cleanups": { kind: "document" },
  "retired-looped-review-sessions": { kind: "document" },
  "host-maintenance": { kind: "document" },
  "compatibility-path-usage": { kind: "document" },
  ...NATIVE_AGENT_DISPLAY_TAIL_STORE_LAYOUTS,
  ...BUILD_PIPELINE_TRANSCRIPT_STORE_LAYOUTS,
  ...TRANSCRIPT_ARTIFACT_ENGINE_STORE_LAYOUTS,
  ...USAGE_HISTORY_STORE_LAYOUTS,
  ...HEALTH_SUMMARY_STORE_LAYOUTS,
  ...SCHEDULED_JOBS_STORE_LAYOUTS,
  ...AUTOMATION_EVENTS_STORE_LAYOUTS,
  ...PERMISSION_RULE_STORE_LAYOUTS,
  ...RICH_INTERACTION_STORE_LAYOUTS,
  ...CREDENTIAL_STORE_LAYOUTS,
};

const PREFIX_STORE_LAYOUTS: ReadonlyArray<readonly [string, StoreLayout]> = [
  [WEB_ANNOTATION_STORE_PREFIX, WEB_ANNOTATION_STORE_LAYOUT],
  [TRANSCRIPT_ARTIFACT_STORE_PREFIX, TRANSCRIPT_ARTIFACT_STORE_LAYOUT],
];

const PUBLIC_OPERATION_NAMESPACE = PUBLIC_OPERATION_NAMESPACE_STORE;

export function storeLayout(store: string): StoreLayout {
  const exact = STORE_LAYOUTS[store] ?? ENGINE_STORE_LAYOUTS[store];
  if (exact) return exact;
  if (PUBLIC_OPERATION_NAMESPACE.test(store)) return PUBLIC_OPERATION_NAMESPACE_LAYOUT;
  for (const [prefix, layout] of PREFIX_STORE_LAYOUTS) {
    if (store.startsWith(prefix)) return layout;
  }
  return { kind: "document" };
}

/** The store that replaces `relativePath` (a data-dir relative `.json` path), if any. */
export function databaseStoreForPath(relativePath: string): string | null {
  const normalized = relativePath.split(path.sep).join("/");
  if (!normalized.endsWith(".json")) return null;
  const store = normalized.slice(0, -".json".length);
  if (Object.hasOwn(STORE_LAYOUTS, store) || PUBLIC_OPERATION_NAMESPACE.test(store)) return store;
  return null;
}

/** Retained backups the JSON writer kept beside each primary file. */
const LEGACY_BACKUPS = 5;
export const LEGACY_JSON_DIRECTORY = "legacy-json";
/** How long imported JSON files are kept for manual recovery after the move. */
export const LEGACY_JSON_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;

function legacyStoreFiles(dataDir: string): Array<{ store: string; file: string }> {
  const files = Object.keys(STORE_LAYOUTS).map((store) => ({
    store,
    file: path.join(dataDir, `${store}.json`),
  }));
  const operations = path.join(dataDir, "public-operations");
  let entries: string[] = [];
  try {
    entries = fs.readdirSync(operations);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  for (const entry of entries.sort()) {
    const store = `public-operations/${entry.replace(/\.json$/, "")}`;
    if (entry.endsWith(".json") && PUBLIC_OPERATION_NAMESPACE.test(store)) {
      files.push({ store, file: path.join(operations, entry) });
    }
  }
  return files;
}

function readIfPresent(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    // EACCES/EIO: the data may be intact. Refusing to start is safer than
    // importing nothing and letting the next write replace it.
    throw error;
  }
}

/**
 * Whether a file may be in its directory, listing each directory once: a new
 * data directory has none of the hundreds of names the import looks for. Names
 * match in any case, because on a case-insensitive volume `Projects.json` is
 * `projects.json`. The caller reads the canonical path, so the filesystem
 * decides whether a case variant is that file.
 */
function directoryListings(): (file: string) => boolean {
  const listings = new Map<string, ReadonlySet<string>>();
  return (file) => {
    const directory = path.dirname(file);
    let names = listings.get(directory);
    if (!names) {
      try {
        names = new Set(fs.readdirSync(directory).map((name) => name.toLowerCase()));
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
        names = new Set();
      }
      listings.set(directory, names);
    }
    return names.has(path.basename(file).toLowerCase());
  };
}

function parseJson(raw: string | null): { value: unknown } | null {
  if (raw === null || !raw.trim()) return null;
  try {
    return { value: JSON.parse(raw) as unknown };
  } catch {
    return null;
  }
}

/**
 * Imports one legacy store with the same recovery the JSON reader applied: the
 * primary file, else the newest readable `.bak.N`. A file that exists but that
 * neither it nor any backup can repair is carried over as an unreadable
 * document, preserving "present but corrupt" instead of turning it into an
 * empty store a reconciliation could act on.
 */
function importLegacyStore(
  database: StorageDatabase,
  store: string,
  file: string,
  mayExist: (file: string) => boolean,
): boolean {
  const read = (candidate: string) => (mayExist(candidate) ? readIfPresent(candidate) : null);
  const primary = read(file);
  const parsed = parseJson(primary);
  if (parsed) {
    database.writeStoreInTransaction(store, parsed.value);
    return true;
  }
  for (let index = 1; index <= LEGACY_BACKUPS; index += 1) {
    const backup = parseJson(read(`${file}.bak.${index}`));
    if (backup) {
      database.writeStoreInTransaction(store, backup.value);
      return true;
    }
  }
  if (primary === null) return false;
  database.writeRawDocumentInTransaction(store, primary);
  return true;
}

export const LEGACY_JSON_IMPORT_VERSION = 2;

export const STORAGE_MIGRATIONS: readonly StorageMigration[] = [
  {
    version: LEGACY_JSON_IMPORT_VERSION,
    name: "import-legacy-json-stores",
    up({ dataDir, database }: StorageMigrationContext) {
      const mayExist = directoryListings();
      for (const { store, file } of legacyStoreFiles(dataDir)) {
        importLegacyStore(database, store, file, mayExist);
      }
    },
  },
  recordShapeUpgradeMigration,
  changeLedgerMigration,
  retireLoopedReviewsMigration,
  buildPipelineReviewReportUpgradeMigration,
  moveChangeLedgerMigration,
  retireOpenCode2SessionsMigration,
  publicOperationRowsMigration,
  kanbanTicketSectionsUpgradeMigration,
  workflowVocabularyUpgradeMigration,
  packagePreparationPhaseUpgradeMigration,
  graphVocabularyUpgradeMigration,
  coordinatorReceiptVocabularyUpgradeMigration,
  multiReviewAddressFindingsRepairUpgradeMigration,
  kanbanNumbersMigration,
  coordinatorRecordRowsMigration,
];

function legacyArtifacts(entries: readonly string[], baseName: string): string[] {
  return entries.filter(
    (entry) =>
      entry === baseName ||
      entry.startsWith(`${baseName}.bak.`) ||
      entry.startsWith(`${baseName}.lock`) ||
      // Temp files: the StorageService writer's `.<name>.<uuid>.tmp` (and
      // recovery temps), and the other engines' `<name>.<suffix>.tmp`.
      ((entry.startsWith(`.${baseName}.`) || entry.startsWith(`${baseName}.`)) &&
        entry.endsWith(".tmp")),
  );
}

/**
 * Moves imported JSON files (and their backups, lock and temp files) into
 * `legacy-json/<timestamp>/`, then removes moved copies older than the
 * retention window. Runs after the import committed; a crash before it simply
 * leaves files that the next start moves. Files another, older backend wrote
 * after the import are moved the same way: they are never read again.
 */
export function retireLegacyJsonStores(dataDir: string, now = Date.now()): number {
  const archiveRoot = path.join(dataDir, LEGACY_JSON_DIRECTORY);
  let moved = 0;
  const stamp = new Date(now).toISOString().replace(/[:.]/g, "-");
  const archive = path.join(archiveRoot, stamp);
  const move = (source: string, relative: string) => {
    const destination = path.join(archive, relative);
    fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
    fs.chmodSync(archiveRoot, 0o700);
    fs.renameSync(source, destination);
    moved += 1;
  };
  let topLevel: string[] = [];
  try {
    topLevel = fs.readdirSync(dataDir);
  } catch {
    topLevel = [];
  }
  for (const store of [...Object.keys(STORE_LAYOUTS), ...RETIRED_LEGACY_STORES]) {
    if (store.includes("/")) continue;
    for (const entry of legacyArtifacts(topLevel, `${store}.json`)) {
      move(path.join(dataDir, entry), entry);
    }
  }
  const operations = path.join(dataDir, "public-operations");
  let entries: string[] = [];
  try {
    entries = fs.readdirSync(operations);
  } catch {
    entries = [];
  }
  for (const entry of entries) {
    if (entry.endsWith(".json") || entry.includes(".json.") || entry.startsWith("store.lock")) {
      move(path.join(operations, entry), path.join("public-operations", entry));
    }
  }
  if (entries.length > 0) {
    try {
      fs.rmdirSync(operations);
    } catch {
      // Something else lives there; leave the directory.
    }
  }
  // Two lock families had no store of their own.
  for (const directory of ["project-creation-locks", "github-completion-comment-locks"]) {
    fs.rmSync(path.join(dataDir, directory), { recursive: true, force: true });
  }
  purgeExpiredLegacyJson(archiveRoot, now);
  return moved;
}

/** Every retired generation's copies of `store`: primary, backups, lock and temp files. */
function legacyJsonCopies(dataDir: string, store: string): string[] {
  const root = path.join(dataDir, LEGACY_JSON_DIRECTORY);
  let stamps: fs.Dirent[];
  try {
    stamps = fs.readdirSync(root, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const copies: string[] = [];
  for (const stamp of stamps) {
    if (!stamp.isDirectory()) continue;
    const directory = path.join(root, stamp.name, path.dirname(store));
    let entries: string[];
    try {
      entries = fs.readdirSync(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    for (const name of legacyArtifacts(entries, `${path.basename(store)}.json`)) {
      copies.push(path.join(directory, name));
    }
  }
  return copies;
}

/** Whether any retired generation still holds a copy of `store`. */
export function hasLegacyJsonStore(dataDir: string, store: string): boolean {
  return legacyJsonCopies(dataDir, store).length > 0;
}

/** Apply privacy deletion to every retired generation, including interrupted writer temps.
 * Unknown or oversized shapes are removed because they cannot be attributed safely.
 * A copy the transform leaves unchanged is not rewritten, so it stays byte-identical.
 * Without a transform every copy is removed. Other stores in the archive are left intact.
 */
export function scrubLegacyJsonStore(
  dataDir: string,
  store: string,
  transform?: (value: unknown) => unknown,
): void {
  for (const file of legacyJsonCopies(dataDir, store)) {
    if (transform && fs.statSync(file).isFile() && fs.statSync(file).size <= 64 * 1024 * 1024) {
      let sanitized: string;
      try {
        const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
        // Serialized before the transform runs, in case it edits in place.
        const original = JSON.stringify(parsed);
        sanitized = JSON.stringify(transform(parsed));
        if (sanitized === original) continue;
      } catch {
        fs.rmSync(file, { recursive: true, force: true });
        continue;
      }
      const temp = `${file}.${process.pid}.scrub.tmp`;
      try {
        fs.writeFileSync(temp, sanitized, { mode: 0o600 });
        fs.renameSync(temp, file);
      } finally {
        fs.rmSync(temp, { force: true });
      }
    } else {
      fs.rmSync(file, { recursive: true, force: true });
    }
  }
}

function isJsonRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** JSON with object keys sorted, so equal content compares equal whatever its key order. */
function canonicalJson(value: unknown): string | undefined {
  return JSON.stringify(value, (_key, item: unknown) =>
    isJsonRecord(item)
      ? Object.fromEntries(
          Object.keys(item)
            .sort()
            .map((key) => [key, item[key]]),
        )
      : item,
  );
}

/** An array item's identity for {@link pruneRemovedContent}: its `id`, else its content. */
function itemIdentity(item: unknown): string {
  if (isJsonRecord(item) && (typeof item.id === "string" || typeof item.id === "number")) {
    return `id:${typeof item.id}:${item.id}`;
  }
  return `content:${canonicalJson(item)}`;
}

/**
 * `archived` without the content that `next` no longer holds, everything else
 * left exactly as archived:
 *
 * - a record key `next` lacks (or holds as `undefined`) is dropped;
 * - an array item with no counterpart in `next` is dropped. Items are matched
 *   by `id`, else by equal content, so an item that cannot be matched is
 *   treated as removed;
 * - a value `next` cleared to `null` becomes `null`.
 *
 * Matched records and items recurse; changed scalars keep their archived value.
 * Incompatible containers are cleared. When nothing is removed the result is
 * `archived` itself, so `pruneRemovedContent(previous, next) !== previous`
 * tells whether a write from `previous` to `next` deleted anything.
 */
export function pruneRemovedContent(archived: unknown, next: unknown): unknown {
  if (next === null) return null;
  if (isJsonRecord(archived) && isJsonRecord(next)) {
    let changed = false;
    const kept: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(archived)) {
      if (!Object.hasOwn(next, key) || next[key] === undefined) {
        changed = true;
        continue;
      }
      const pruned = pruneRemovedContent(value, next[key]);
      if (pruned !== value) changed = true;
      kept[key] = pruned;
    }
    return changed ? kept : archived;
  }
  if (Array.isArray(archived) && Array.isArray(next)) {
    const counterparts = new Map(next.map((item: unknown) => [itemIdentity(item), item]));
    let changed = false;
    const kept: unknown[] = [];
    for (const item of archived) {
      const identity = itemIdentity(item);
      if (!counterparts.has(identity)) {
        changed = true;
        continue;
      }
      const pruned = pruneRemovedContent(item, counterparts.get(identity));
      if (pruned !== item) changed = true;
      kept.push(pruned);
    }
    return changed ? kept : archived;
  }
  // A container with an incompatible counterpart cannot be attributed. Keeping
  // it could retain an entire deleted workspace in a malformed backup.
  if (
    isJsonRecord(archived) ||
    Array.isArray(archived) ||
    isJsonRecord(next) ||
    Array.isArray(next)
  ) {
    return null;
  }
  return archived;
}

/**
 * Whether saving `next` over `previous` removes content that `store`'s retired
 * JSON copies may still hold. Compared in the shape those copies have, so the
 * answer agrees with what {@link pruneRemovedContent} then takes out of them.
 */
export function saveRemovesArchivedContent(
  store: string,
  previous: unknown,
  next: unknown,
): boolean {
  const archivedShape = store === "coordinators" ? coordinatorStoreWithRecordArrays : undefined;
  const before = archivedShape ? archivedShape(previous) : previous;
  return pruneRemovedContent(before, archivedShape ? archivedShape(next) : next) !== before;
}

/**
 * What one row of an array store removed from its retired copies, attributed
 * without holding any of the row's content: the item itself, or one field of
 * it. A build that predates these kinds removes the store's archived copies
 * when it replays one (it can only see an unknown kind after a crash followed
 * by a downgrade), which keeps the deletion and loses only that recovery copy.
 */
export type LegacyJsonItemCleanup =
  | { store: string; kind: "delete-item"; key: string }
  | { store: string; kind: "drop-item-field"; key: string; field: string };

export type LegacyJsonCleanup =
  | { store: string; kind: "delete" }
  | { store: string; kind: "prune"; next: unknown }
  | { store: string; kind: "prune-row"; key: string; next: unknown }
  | { store: string; kind: "delete-row"; key: string }
  | LegacyJsonItemCleanup;

const LEGACY_CLEANUPS_STORE = "storage-legacy-json-cleanups";
const MAX_LEGACY_CLEANUPS = 1024;
const MAX_LEGACY_CLEANUP_BYTES = 64 * 1024 * 1024;

/** Commit cleanup intent with its mutation; no archive changes before commit. */
export function commitWithLegacyJsonCleanup(
  database: StorageDatabase,
  dataDir: string,
  mutate: () => void,
  cleanups: LegacyJsonCleanup[] = [],
): void {
  // Finish failed work before allowing another mutation to obscure its evidence.
  let scrubbedPending = false;
  database.transaction(() => {
    scrubbedPending = applyLegacyJsonCleanup(database, dataDir);
    mutate();
    if (cleanups.length === 0) return;
    if (
      cleanups.length > MAX_LEGACY_CLEANUPS ||
      Buffer.byteLength(JSON.stringify(cleanups)) > MAX_LEGACY_CLEANUP_BYTES
    ) {
      throw new Error("Legacy JSON cleanup capacity exceeded");
    }
    // Private SQLite storage, never logs/receipts. Retain each intermediate
    // pruning target: a later re-add must not undo an earlier privacy deletion.
    database.writeStoreInTransaction(LEGACY_CLEANUPS_STORE, cleanups);
  });
  replayLegacyJsonCleanup(database, dataDir);
  if (scrubbedPending) database.scrubDeletedContent();
}

/** Replays idempotently on reopen or the next write, even when it is unrelated. */
export function replayLegacyJsonCleanup(database: StorageDatabase, dataDir: string): void {
  if (!database.hasStore(LEGACY_CLEANUPS_STORE)) return;
  database.transaction(() => applyLegacyJsonCleanup(database, dataDir));
  // Pruning targets themselves can contain content removed by a later target.
  database.scrubDeletedContent();
}

function applyLegacyJsonCleanup(database: StorageDatabase, dataDir: string): boolean {
  // Serialize scrub + acknowledgement across backends. Otherwise an older
  // scrub could overwrite a newer one after that backend has acknowledged it.
  const cleanups = database.readStore(LEGACY_CLEANUPS_STORE)?.value as
    LegacyJsonCleanup[] | undefined;
  if (!cleanups) return false;
  for (const cleanup of cleanups) {
    scrubLegacyJsonStore(
      dataDir,
      cleanup.store,
      cleanup.kind === "prune"
        ? (copy) =>
            pruneRemovedContent(
              copy,
              cleanup.store === "coordinators"
                ? coordinatorStoreInArchivedShape(copy, cleanup.next)
                : cleanup.next,
            )
        : cleanup.kind === "delete-row"
          ? (copy) => {
              if (!isJsonRecord(copy)) throw new Error("Unattributable legacy backup");
              const document = archivedNamespaceRecord(cleanup, copy, () => undefined);
              if (document !== undefined) return document;
              const kept = { ...copy };
              delete kept[cleanup.key];
              return kept;
            }
          : cleanup.kind === "prune-row"
            ? (copy) => {
                if (!isJsonRecord(copy)) throw new Error("Unattributable legacy backup");
                if (!Object.hasOwn(copy, cleanup.key)) {
                  const document = archivedNamespaceRecord(cleanup, copy, (record) =>
                    pruneRemovedContent(record, cleanup.next),
                  );
                  return document ?? copy;
                }
                return {
                  ...copy,
                  [cleanup.key]: pruneRemovedContent(copy[cleanup.key], cleanup.next),
                };
              }
            : cleanup.kind === "delete-item" || cleanup.kind === "drop-item-field"
              ? (copy) => scrubArchivedItem(copy, cleanup)
              : undefined,
    );
  }
  database.deleteStoreInTransaction(LEGACY_CLEANUPS_STORE);
  return true;
}

/**
 * A public operation namespace archived before it became rows is still one
 * `{ version, namespace, operations }` document: a row cleanup finds its record
 * in `operations` by operation id. `undefined` for every other store or shape.
 */
function archivedNamespaceRecord(
  cleanup: { store: string; key: string },
  copy: Record<string, unknown>,
  replace: (record: Record<string, unknown>) => unknown,
): unknown {
  if (!PUBLIC_OPERATION_NAMESPACE.test(cleanup.store) || Object.hasOwn(copy, cleanup.key)) {
    return undefined;
  }
  return mapNamespaceDocumentRecord(copy, cleanup.key, replace);
}

/** An array copy without the cleanup's item or field; other items stay as archived. */
function scrubArchivedItem(copy: unknown, cleanup: LegacyJsonItemCleanup): unknown[] {
  if (!Array.isArray(copy)) throw new Error("Unattributable legacy backup");
  const layout = storeLayout(cleanup.store);
  const field = layout.kind === "array" ? (layout.key ?? "id") : "id";
  const isItem = (item: unknown) => isJsonRecord(item) && item[field] === cleanup.key;
  if (cleanup.kind === "delete-item") return copy.filter((item) => !isItem(item));
  return copy.map((item) => {
    if (!isItem(item)) return item;
    const next = { ...(item as Record<string, unknown>) };
    delete next[cleanup.field];
    return next;
  });
}

function purgeExpiredLegacyJson(archiveRoot: string, now: number): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(archiveRoot, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const match = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/.exec(entry.name);
    if (!match) continue;
    const createdAt = Date.parse(`${match[1]}T${match[2]}:${match[3]}:${match[4]}.${match[5]}Z`);
    if (Number.isFinite(createdAt) && now - createdAt > LEGACY_JSON_RETENTION_MS) {
      fs.rmSync(path.join(archiveRoot, entry.name), { recursive: true, force: true });
    }
  }
  try {
    if (fs.readdirSync(archiveRoot).length === 0) fs.rmdirSync(archiveRoot);
  } catch {
    // Best effort.
  }
}

/** Queue identities before purging every retired primary, backup and writer temp. */
function retireLoopedReviewJsonStores(database: StorageDatabase, dataDir: string): void {
  for (const store of RETIRED_LEGACY_STORES) {
    const copies = [
      ...legacyArtifacts(fs.readdirSync(dataDir), `${store}.json`).map((file) =>
        path.join(dataDir, file),
      ),
      ...legacyJsonCopies(dataDir, store),
    ];
    for (const file of copies) {
      const stat = fs.statSync(file);
      if (stat.isFile()) {
        if (stat.size > 64 * 1024 * 1024)
          throw new Error("Retired review archive exceeds cleanup limit");
        const parsed = parseJson(readIfPresent(file));
        if (parsed) database.transaction(() => queueLoopedReviewSessions(database, parsed.value));
      }
      // Queue writes commit before file removal. Failed removal leaves either
      // both copies or the durable queue, so reopen retries idempotently.
      fs.rmSync(file, { recursive: true, force: true });
    }
  }
}

/**
 * Charges a connection's reads to recurring work. Storage is charged by what
 * the caller got, not where the rows came from: a read served from the
 * revision-validated cache still parses every row, so an extra read shows
 * however warm the cache is. Bytes are charged only for content fetched from
 * the database, which is what tells a cache miss from a cache-served read.
 */
const RECURRING_STORAGE_OBSERVERS: Required<
  Pick<StorageDatabaseOptions, "observe" | "observeFetch">
> = {
  observe: (event) => recurringWorkMetrics.work(event === "read" ? "storage-read" : "storage-stat"),
  observeFetch: (length) => recurringWorkMetrics.bytes(length),
};

/**
 * Opens the backend database for `dataDir`, importing legacy JSON once. Every
 * connection reports its reads to {@link recurringWorkMetrics}, and its row
 * cache's size to recurring diagnostics while open, unless the caller passes
 * its own observers.
 */
export function openBackendDatabase(
  dataDir: string,
  options: Pick<
    StorageDatabaseOptions,
    "observe" | "observeFetch" | "cacheGaugeRegistry" | "backgroundCheckpoint" | "onUpgrade"
  > = {},
): StorageDatabase {
  const database = new StorageDatabase(dataDir, {
    // Checkpoints off the event loop (`checkpointer.ts`).
    backgroundCheckpoint: backgroundCheckpointsByDefault(),
    layoutFor: storeLayout,
    migrations: STORAGE_MIGRATIONS,
    unownedRowIndexes: [NATIVE_AGENT_SESSIONS_STORE, "multi-reviews", COMPOSE_DRAFTS_STORE],
    beforeMigrate: (opened, from) => snapshotBeforeMigration(opened, dataDir, from),
    importsData: () => legacyStoreFiles(dataDir).some(({ file }) => fs.existsSync(file)),
    ...RECURRING_STORAGE_OBSERVERS,
    cacheGaugeRegistry: recurringDiagnosticsRegistry,
    ...options,
  });
  try {
    // Retired evidence is purged even when ordinary archive moves fail. Capture
    // identities first, including expired generations, before retention purge.
    retireLoopedReviewJsonStores(database, dataDir);
  } catch (error) {
    database.close();
    throw error;
  }
  try {
    const imported = database.openedAtVersion < LEGACY_JSON_IMPORT_VERSION;
    const moved = retireLegacyJsonStores(dataDir);
    if (moved > 0 && !imported) {
      // Only an older backend sharing (or later reusing) this directory writes
      // these. Their content is not merged; it stays recoverable in the archive.
      log.warn("legacy-json.moved", { moved, directory: LEGACY_JSON_DIRECTORY });
    }
  } catch (error) {
    log.warn("legacy-json.archive-failed", { error: formatLogError(error) });
  }
  try {
    replayLegacyJsonCleanup(database, dataDir);
  } catch (error) {
    database.close();
    throw error;
  }
  try {
    backfillNativeAgentSessionOwners(database);
  } catch (error) {
    // Costs an environment delete some time, never correctness: its sweep
    // also reads the rows that have no owner.
    log.warn("native-session-owners.backfill-failed", { error: formatLogError(error) });
  }
  try {
    backfillEnvironmentOwners(database, "multi-reviews");
  } catch (error) {
    log.warn("multi-review-owners.backfill-failed", { error: formatLogError(error) });
  }
  try {
    backfillEnvironmentOwners(database, COMPOSE_DRAFTS_STORE);
  } catch (error) {
    // Costs owner-scoped draft reads some time, never correctness: they also
    // read the rows that have no owner.
    log.warn("compose-draft-owners.backfill-failed", { error: formatLogError(error) });
  }
  return database;
}

export const NATIVE_AGENT_SESSIONS_STORE = "native-agent-sessions";

export function backfillNativeAgentSessionOwners(database: StorageDatabase): number {
  return backfillEnvironmentOwners(database, NATIVE_AGENT_SESSIONS_STORE);
}

/**
 * Gives record rows that have no indexed owner their environment:
 * rows written before the store had an owner, and rows an older build sharing
 * the directory wrote since. Like `store_rows_position` it changes no value
 * and no schema version, so an older build still opens the database. Runs at
 * every open and reads only rows without an owner, through the store's partial
 * index of them; after the first open that is normally none, or only
 * unreadable records, and it then writes nothing. Rows it can give an owner are
 * listed again and written in one transaction, so a value another process
 * changed in between is never overwritten. Returns the number of rows given an
 * owner.
 */
function backfillEnvironmentOwners(database: StorageDatabase, store: string): number {
  const layout = storeLayout(store);
  const ownerOf = layout.kind === "record" ? layout.owner : undefined;
  if (!ownerOf) return 0;
  const ownable = (rows: Array<{ key: string; position: number; value: string }>) =>
    rows.flatMap((row) => {
      try {
        const owner = ownerOf(JSON.parse(row.value) as unknown);
        return owner ? [{ ...row, owner }] : [];
      } catch {
        return [];
      }
    });
  const rowsMode = () => database.readStoreHeader(store)?.mode === "rows";
  if (!rowsMode() || ownable(database.listUnownedRows(store)).length === 0) return 0;
  return database.transaction(() => {
    if (!rowsMode()) return 0;
    const rows = database.rows(store);
    const owned = ownable(database.listUnownedRows(store));
    for (const row of owned)
      rows.put(row.key, row.value, { owner: row.owner, position: row.position });
    return owned.length;
  }, store);
}
