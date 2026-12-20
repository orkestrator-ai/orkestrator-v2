import {
  retainTicketRows,
  TICKET_STORE_ADMIT_BYTES,
  TICKET_STORE_MAX_ROWS,
  type TicketStores,
} from "../ticket-operations.js";
import { createHash } from "node:crypto";
import {
  AgentVoiceChatError,
  type VoiceInterruptBinding,
  type VoiceInterruptBindingInput,
} from "../agent-voice-chats.js";
import path from "node:path";
import {
  isOperationName,
  isTerminalPublicOperationState,
  isPublicNamespace,
  isPublicRequestId,
  PUBLIC_OPERATION_RETENTION,
  PUBLIC_API_LIMITS,
  type OperationName,
} from "@orkestrator/protocol/public-api";
import type { AgentSettingsTier } from "@orkestrator/protocol/agent-settings";
import type { Environment, PortMapping, Project, RepositoryConfig } from "../models.js";
import {
  attentionKey,
  boundRecord,
  compareAttention,
  currentNamespace,
  environmentSettingsRevision,
  emptyIndex,
  holdsEnvironmentReservation,
  isActiveRecord,
  isPublicOperationRecord,
  MAX_RETIRED_NAMESPACES,
  namespaceAdmissionEnds,
  namespaceFence,
  namespaceOfOperationId,
  namespaceStatus,
  newOperationId,
  projectRevision,
  PUBLIC_OPERATION_RECORD_VERSION,
  PublicActionError,
  repositorySettingsRevision,
  requestKey,
  type AttentionPosition,
  type PublicAuthority,
  type PublicOperationIndex,
  type PublicOperationRecord,
} from "../public-api/index.js";
import { StoreCorruptError } from "./database.js";
import { normalizeAgentSettings } from "@orkestrator/protocol/agent-settings";
import { withoutUrlCredentials } from "@orkestrator/protocol/git-remote-url";
import { applyProjectFolder } from "./projects.js";
import { defaultRepositoryConfig } from "./shared.js";
import type { StorageContext } from "./context.js";
import type { StorageFiles } from "./files.js";
import type { StorageRepositories } from "./repositories.js";

/** One operation row as last read, so a later read re-parses only changed rows. */
interface CachedOperationRow {
  value: string;
  record: PublicOperationRecord;
  bytes: number;
}

/**
 * A namespace's validated records at one committed revision. `records` is
 * shared by every read until the revision moves: code in this repository
 * never mutates a record it loaded, and every record it hands out is a copy.
 */
interface NamespaceRecords {
  revision: number | null;
  rows: Map<string, CachedOperationRow>;
  records: readonly PublicOperationRecord[];
  bytes: number;
}

/** Namespaces whose parsed rows are kept; more than a retention window ever holds. */
const MAX_CACHED_NAMESPACES = 32;

// Ticket saves and launches must finish before removal can tear down their project.
// Creates may race removal too; the final empty-project fence orders their commits.
const REMOVAL_CONFLICTS = new Set<OperationName>([
  "ticket.create",
  "build.launch",
  "project.remove",
  "project.update",
  "project.config.set",
  "environment.config.set",
  "environment.delete",
  "environment.recreate",
  "environment.start",
  "environment.stop",
]);

export interface AdmitPublicOperationInput {
  /** A reviewed retry must still name the latest attempt under the admission lease. */
  expectedLatestOperationId?: string;
  /**
   * Return the latest earlier operation of this authority, action and scope,
   * read under the admission lease, as `predecessor`. A caller that carries
   * outcomes forward must not use a copy read before admission.
   */
  withPredecessor?: boolean;
  fleet?: PublicOperationRecord["fleet"];
  authority: PublicAuthority;
  action: OperationName;
  scope: string;
  requestId: string;
  /** Explicit namespace from the caller's receipt; omitted means current. */
  namespace?: string;
  requestKey: string;
  fingerprint: string;
  resolved?: PublicOperationRecord["resolved"];
  resources?: PublicOperationRecord["resources"];
  generation: string;
  now?: number;
}

export type PublicOperationLookup =
  | { status: "found"; record: PublicOperationRecord }
  | { status: "missing" }
  | { status: "expired"; namespace: string };

/**
 * Durable public operation receipts and the revision-checked edits public
 * actions make. Records live in one store per namespace under
 * `public-operations/`, one row per record, guarded by a cross-process lock; the admission check,
 * the key reservation and the record publication happen in one critical
 * section before any side effect runs.
 */
export class PublicOperationsRepository {
  // Domain receipts have larger, typed progress than public CLI summaries.
  // Keep them separate so summary trimming can never erase an uncertain write.
  ticketOperations<K extends keyof TicketStores>(store: K) {
    return this.context.loadJson(this.files.file(store + ".json"), (): TicketStores[K][] => []);
  }
  editTicketOperations<K extends keyof TicketStores, T>(
    store: K,
    edit: (rows: TicketStores[K][]) => T,
  ): T {
    return this.context.updateStore(
      this.files.file(store + ".json"),
      (): TicketStores[K][] => [],
      (rows) => {
        const length = rows.length;
        const result = edit(rows);
        // Growth reclaims old terminal receipts first, by count, age and
        // bytes; only held work counts against the caps. Updates to existing
        // rows always fit: growth leaves room for them below the ceiling.
        if (rows.length > length) {
          const bytes = retainTicketRows(store, rows);
          if (rows.length > TICKET_STORE_MAX_ROWS || bytes > TICKET_STORE_ADMIT_BYTES)
            throw new Error("Ticket operation capacity reached");
        }
        return structuredClone(result);
      },
    );
  }

  private pendingForksFile() {
    return this.files.file("pending-session-forks.json");
  }

  // Provider identities and controls belong in private storage, never in receipts.
  savePendingFork(operationId: string, fork: PendingFork | null) {
    return this.enqueuePublicOperationMutation(async () =>
      this.writePendingFork(operationId, fork),
    );
  }

  private writePendingFork(operationId: string, fork: PendingFork | null) {
    this.context.updateSensitiveStoreRow(this.pendingForksFile(), operationId, () =>
      fork ? { result: undefined, value: fork } : { result: undefined, delete: true },
    );
  }

  pendingFork(operationId: string) {
    return this.context.loadStoreRow(this.pendingForksFile(), operationId, {
      unreadable: "throw",
    }) as PendingFork | undefined;
  }

  constructor(
    private readonly context: StorageContext,
    private readonly files: StorageFiles,
    private readonly repos: StorageRepositories,
  ) {}

  /** Persist before dispatch. Never evict a binding while its public receipt may replay.
   * Capacity refuses new keys instead of turning an old retry into a new action.
   * Only hashes, public session IDs and action names reach this store.
   */
  bindVoiceInterrupt(input: VoiceInterruptBindingInput): VoiceInterruptBinding | null {
    const key = createHash("sha256")
      .update(JSON.stringify([input.ownerId, input.requestId]))
      .digest("hex");
    if (input.requestId.length > 200 || !input.requestId.trim())
      throw new AgentVoiceChatError("invalid-input", "A bounded requestId is required");
    return this.context.updateStore<
      Record<string, VoiceInterruptBinding>,
      VoiceInterruptBinding | null
    >(
      this.voiceInterruptBindingsFile(),
      () => ({}),
      (bindings) => {
        const existing = bindings[key];
        if (existing) {
          if (existing.fingerprint !== input.fingerprint)
            throw new AgentVoiceChatError(
              "request-conflict",
              "That requestId was used for a different interrupt",
            );
          return bindings[key]!;
        }
        if (!input.choice) return null;
        if (Object.keys(bindings).length >= 8192)
          throw new AgentVoiceChatError("store-capacity", "Voice interrupt replay storage is full");
        bindings[key] = { ...input.choice, fingerprint: input.fingerprint };
        if (Buffer.byteLength(JSON.stringify(bindings)) > 4 * 1024 * 1024)
          throw new AgentVoiceChatError("store-capacity", "Voice interrupt replay storage is full");
        return bindings[key];
      },
    );
  }

  private voiceInterruptBindingsFile(): string {
    return this.files.file("control-mcp-voice-interrupts.json");
  }

  private publicOperationLimits: {
    maxOperationsPerNamespace: number;
    maxNamespaceBytes: number;
  } = {
    maxOperationsPerNamespace: PUBLIC_OPERATION_RETENTION.maxOperationsPerNamespace,
    maxNamespaceBytes: PUBLIC_OPERATION_RETENTION.maxNamespaceBytes,
  };

  /** Tests only: shrink the per-namespace capacity to exercise refusal. */
  setPublicOperationLimitsForTesting(
    limits: Partial<PublicOperationsRepository["publicOperationLimits"]>,
  ): void {
    this.publicOperationLimits = { ...this.publicOperationLimits, ...limits };
  }

  private publicOperationsDir(): string {
    return this.context.file("public-operations");
  }

  private publicOperationIndexFile(): string {
    return path.join(this.publicOperationsDir(), "index.json");
  }

  private publicOperationNamespaceFile(namespace: string): string {
    if (!/^ns-[0-9]{13}-[a-f0-9]{8}$/.test(namespace)) throw new Error("Invalid namespace");
    return path.join(this.publicOperationsDir(), `${namespace}.json`);
  }

  private enqueuePublicOperationMutation<T>(operation: () => Promise<T>): Promise<T> {
    return this.context.serialize(
      path.join(this.publicOperationsDir(), "store"),
      "public operation store",
      operation,
    );
  }

  /**
   * Strict read: a store that exists but cannot be read is an error, never
   * "empty". Treating it as empty would reopen every key it held.
   */
  private async readStrictJson<T>(file: string): Promise<T | null> {
    try {
      return this.context.loadStoreStrict<T>(file)?.value ?? null;
    } catch (error) {
      if (!(error instanceof StoreCorruptError)) throw error;
      throw new PublicActionError(
        "internal-error",
        "The public operation store is unreadable; admissions are refused until it is repaired",
      );
    }
  }

  async loadPublicOperationIndex(): Promise<PublicOperationIndex> {
    const value = await this.readStrictJson<PublicOperationIndex>(this.publicOperationIndexFile());
    if (!value) return emptyIndex();
    if (value.version !== 1 || !Array.isArray(value.namespaces) || !Array.isArray(value.retired)) {
      throw new PublicActionError("internal-error", "The public operation index is malformed");
    }
    return value;
  }

  private readonly namespaceCache = new Map<string, NamespaceRecords>();

  /**
   * A namespace's records, validated. The result is shared: never mutate it
   * or a record in it. Each record is its own row (`public-operation-rows.ts`),
   * so a read after one admission or state change parses and checks that one
   * row and reuses the others; at an unchanged revision it parses nothing.
   */
  private async loadNamespaceRecords(namespace: string): Promise<readonly PublicOperationRecord[]> {
    return (await this.loadNamespace(namespace)).records;
  }

  private async loadNamespace(namespace: string): Promise<NamespaceRecords> {
    const file = this.publicOperationNamespaceFile(namespace);
    const serialized = this.context.loadStoreSerialized(file);
    if (serialized === null) {
      this.namespaceCache.delete(namespace);
      return { revision: null, rows: new Map(), records: [], bytes: 0 };
    }
    if (serialized === undefined || serialized.mode !== "rows") {
      // Inside an atomic scope that buffers this store, or a store held whole
      // (an unreadable document carried forward, or one whose records could
      // not be keyed): read it strictly, and keep nothing.
      const value = await this.readStrictJson<unknown>(file);
      return this.validateNamespace(namespace, null, value === null ? [] : this.rowsOf(value));
    }
    const cached = this.namespaceCache.get(namespace);
    if (cached && cached.revision === serialized.revision) return cached;
    const rows: Array<{ key: string; value: string; reuse?: CachedOperationRow }> = [];
    for (const row of serialized.rows) {
      if (row.collection !== "") this.malformed();
      const previous = cached?.rows.get(row.key);
      rows.push({
        key: row.key,
        value: row.value,
        ...(previous?.value === row.value ? { reuse: previous } : {}),
      });
    }
    const loaded = this.validateNamespace(namespace, serialized.revision, rows);
    this.namespaceCache.delete(namespace);
    this.namespaceCache.set(namespace, loaded);
    if (this.namespaceCache.size > MAX_CACHED_NAMESPACES) {
      this.namespaceCache.delete(this.namespaceCache.keys().next().value!);
    }
    return loaded;
  }

  /** A whole store's value as rows to validate; anything but a record map is malformed. */
  private rowsOf(value: unknown): Array<{ key: string; value: string }> {
    if (!value || typeof value !== "object" || Array.isArray(value)) this.malformed();
    return Object.entries(value as Record<string, unknown>).map(([key, record]) => ({
      key,
      value: JSON.stringify(record),
    }));
  }

  private validateNamespace(
    namespace: string,
    revision: number | null,
    rows: Array<{ key: string; value: string; reuse?: CachedOperationRow }>,
  ): NamespaceRecords {
    const byKey = new Map<string, CachedOperationRow>();
    const records: PublicOperationRecord[] = [];
    let bytes = 0;
    for (const row of rows) {
      let entry = row.reuse;
      if (!entry) {
        let record: unknown;
        try {
          record = JSON.parse(row.value) as unknown;
        } catch {
          throw new PublicActionError(
            "internal-error",
            "The public operation store is unreadable; admissions are refused until it is repaired",
          );
        }
        if (!this.isNamespaceRecord(namespace, row.key, record)) this.malformed();
        entry = { value: row.value, record, bytes: Buffer.byteLength(row.value) };
      }
      byKey.set(row.key, entry);
      records.push(entry.record);
      bytes += entry.bytes;
    }
    return { revision, rows: byKey, records, bytes };
  }

  private isNamespaceRecord(
    namespace: string,
    key: string,
    record: unknown,
  ): record is PublicOperationRecord {
    return (
      isPublicOperationRecord(record) &&
      record.operationId === key &&
      isOperationName(record.action) &&
      isPublicNamespace(record.namespace) &&
      isPublicRequestId(record.requestId) &&
      record.namespace === namespace &&
      namespaceOfOperationId(record.operationId) === namespace &&
      record.requestKey ===
        requestKey(record.authority, record.action, record.scope, record.requestId) &&
      /^[a-f0-9]{64}$/.test(record.fingerprint)
    );
  }

  private malformed(): never {
    throw new PublicActionError(
      "internal-error",
      "A public operation namespace is malformed; admissions are refused until it is repaired",
    );
  }

  /**
   * Writes one record's row. The caller holds the store lock and has loaded
   * the namespace strictly first, so an unreadable namespace refuses before
   * anything is written.
   */
  private saveNamespaceRecord(record: PublicOperationRecord): void {
    this.context.updateSensitiveStoreRow(
      this.publicOperationNamespaceFile(record.namespace),
      record.operationId,
      () => ({ result: undefined, value: record }),
    );
  }

  private async indexWithCurrent(now: number): Promise<PublicOperationIndex> {
    const loaded = await this.loadPublicOperationIndex();
    const { index, rotated } = currentNamespace(loaded, now);
    if (rotated) await this.context.saveSensitiveJson(this.publicOperationIndexFile(), index);
    return index;
  }

  /** Current and retained namespaces, rotating the current one when due. */
  async publicOperationNamespaces(
    now = Date.now(),
  ): Promise<{ current: string; retained: string[] }> {
    return this.enqueuePublicOperationMutation(async () => {
      const index = await this.indexWithCurrent(now);
      return {
        current: index.namespaces.at(-1)!.id,
        retained: index.namespaces.map((entry) => entry.id),
      };
    });
  }

  /**
   * Reserve a request key and publish its operation record, or return the
   * existing record for the same key. Nothing may run before this resolves;
   * if it throws, the caller must not execute.
   */
  async admitPublicOperation(input: AdmitPublicOperationInput): Promise<{
    record: PublicOperationRecord;
    replayed: boolean;
    predecessor?: PublicOperationRecord | null;
  }> {
    const now = input.now ?? Date.now();
    return this.enqueuePublicOperationMutation(async () => {
      const index = await this.indexWithCurrent(now);
      const current = index.namespaces.at(-1)!;
      if (input.namespace !== undefined) {
        const status = namespaceStatus(index, input.namespace);
        if (status === "retired") {
          throw new PublicActionError(
            "namespace-expired",
            "This request key's namespace has been retired; its history is no longer retained. Use a new request ID for new work.",
            { details: { namespace: input.namespace } },
          );
        }
        if (status === "unknown") {
          throw new PublicActionError(
            "invalid-input",
            "The request namespace was not issued by this backend installation",
          );
        }
      }
      // A key is looked up across every retained namespace, so a retry that
      // lost its local receipt still converges while its history exists.
      for (const entry of [...index.namespaces].reverse()) {
        const records = await this.loadNamespaceRecords(entry.id);
        const existing = records.find(
          (record) => isPublicOperationRecord(record) && record.requestKey === input.requestKey,
        );
        if (!existing) continue;
        if (existing.fingerprint !== input.fingerprint) {
          throw new PublicActionError(
            "request-conflict",
            "This request ID was already used for a different request",
            { details: { operationId: existing.operationId, namespace: existing.namespace } },
          );
        }
        return { record: structuredClone(existing), replayed: true };
      }
      const latest =
        input.expectedLatestOperationId !== undefined || input.withPredecessor
          ? await this.latestPublicOperation(input.authority, input.action, input.scope)
          : null;
      if (input.expectedLatestOperationId !== undefined) {
        if (latest?.operationId !== input.expectedLatestOperationId)
          throw new PublicActionError(
            "revision-conflict",
            "The operation has changed. Refresh before retrying.",
          );
      }
      // Check after replay, under the same cross-process lease as publication.
      // A different authority cannot bypass a conflicting resource reservation.
      // The owner holds the runtime through both halves of restart. Once setup
      // is handed off, an explicit stop/delete/restart must still be able to
      // interrupt it: a stalled opening agent is exactly what restart recovers.
      const interruptsSetup =
        ["environment.stop", "environment.delete"].includes(input.action) ||
        (input.action === "environment.start" &&
          input.resolved?.workspaceLifecycle === "restart");
      let busy = false;
      const environmentId = input.resources?.environmentId;
      if (environmentId && REMOVAL_CONFLICTS.has(input.action)) {
        for (const entry of index.namespaces) {
          const rows = await this.loadNamespaceRecords(entry.id);
          if (
            rows.some(
              (row) =>
                row.resources.environmentId === environmentId &&
                isActiveRecord(row) &&
                (row.resolved?.workspaceLifecycle ||
                  (input.resolved?.workspaceLifecycle && REMOVAL_CONFLICTS.has(row.action))) &&
                !(["setup", "opening-agent"].includes(row.stage) && interruptsSetup),
            )
          ) {
            if (!input.resolved?.workspaceLifecycle)
              throw new PublicActionError("busy", "Environment lifecycle operation in progress");
            busy = true;
            break;
          }
        }
      }
      if (input.action === "prompt.transfer") {
        for (const entry of index.namespaces) {
          const rows = await this.loadNamespaceRecords(entry.id);
          if (
            rows.some(
              (row) =>
                row.action === input.action && row.scope === input.scope && isActiveRecord(row),
            )
          )
            throw new PublicActionError("busy", "Another prompt transfer is in progress");
        }
      }
      if (input.scope.startsWith("workspace-tab:")) {
        for (const entry of index.namespaces) {
          const rows = await this.loadNamespaceRecords(entry.id);
          if (
            rows.some(
              (row) =>
                row.scope === input.scope &&
                (isActiveRecord(row) ||
                  row.stage === "adoption-pending" ||
                  // An uncertain launch on this tab must be inspected before
                  // another runs. A finished one does not block an explicit
                  // relaunch: the launch itself refuses a live process.
                  (input.action === "environment.launch" &&
                    row.action === "environment.launch" &&
                    row.stage === "inspect-before-retrying") ||
                  // One startup generation launches once, whatever the request.
                  (input.action === "environment.launch" &&
                    input.resolved?.startupGeneration !== undefined &&
                    input.resolved.startupGeneration === row.resolved?.startupGeneration &&
                    row.stage !== "not-submitted") ||
                  (input.resolved?.review !== undefined &&
                    input.resolved.review === row.resolved?.review &&
                    row.stage !== "not-submitted")),
            )
          )
            throw new PublicActionError("conflict", "A tab action still needs attention");
        }
      }
      if (input.fleet) {
        for (const entry of index.namespaces) {
          const rows = await this.loadNamespaceRecords(entry.id);
          if (rows.some((row) => row.fleet && isActiveRecord(row)))
            throw new PublicActionError("busy", "A fleet update is in progress");
        }
      }
      const projectId = input.resources?.projectId;
      if (projectId && REMOVAL_CONFLICTS.has(input.action)) {
        for (const entry of index.namespaces) {
          const rows = await this.loadNamespaceRecords(entry.id);
          if (
            rows.some(
              (row) =>
                row.resources.projectId === projectId &&
                isActiveRecord(row) &&
                ((input.scope.startsWith("settings:environment:") && row.scope === input.scope) ||
                  row.action === "project.remove" ||
                  (input.action === "project.remove" && REMOVAL_CONFLICTS.has(row.action))),
            )
          ) {
            if (input.resolved?.workspaceLifecycle && environmentId) {
              busy = true;
              break;
            }
            throw new PublicActionError("busy", "Another project operation is in progress");
          }
        }
      }
      // Create PR, Push Changes and Resolve Conflicts each run at most once per
      // environment at a time, across authorities (`holdsEnvironmentReservation`).
      const reserved = input.resources?.environmentId
        ? await this.environmentReservationIn(index, input.action, input.resources.environmentId)
        : null;
      if (reserved) {
        throw new PublicActionError(
          "busy",
          input.action === "pr.create"
            ? "Pull request creation is already in progress"
            : `Another ${input.action} is already in progress for this environment`,
        );
      }
      if (input.action === "environment.exec" && input.resources?.environmentId) {
        let active = 0;
        for (const entry of index.namespaces) {
          const records = await this.loadNamespaceRecords(entry.id);
          active += records.filter(
            (record) =>
              record.action === "environment.exec" &&
              record.resources.environmentId === input.resources?.environmentId &&
              isActiveRecord(record),
          ).length;
        }
        if (active >= PUBLIC_API_LIMITS.execConcurrencyPerEnvironment) {
          throw new PublicActionError(
            "busy",
            `At most ${PUBLIC_API_LIMITS.execConcurrencyPerEnvironment} commands may run per environment`,
            { retryable: true },
          );
        }
      }
      const targetEntry =
        input.namespace === undefined
          ? current
          : index.namespaces.find((entry) => entry.id === input.namespace)!;
      if (targetEntry.id !== current.id && now >= namespaceAdmissionEnds(targetEntry)) {
        throw new PublicActionError(
          "namespace-closed",
          "This request key belongs to an admission window that has closed and holds no record of it. Use a new request ID.",
          { details: { namespace: targetEntry.id } },
        );
      }
      const { records, bytes } = await this.loadNamespace(targetEntry.id);
      if (
        records.length >= this.publicOperationLimits.maxOperationsPerNamespace ||
        bytes >= this.publicOperationLimits.maxNamespaceBytes
      ) {
        // Never evict retained history to make room: that would reopen keys.
        throw new PublicActionError(
          "store-capacity",
          "The public operation store is full for the current window; retry later",
          { retryable: true },
        );
      }
      const timestamp = new Date(now).toISOString();
      const record = boundRecord({
        version: PUBLIC_OPERATION_RECORD_VERSION,
        ...(input.fleet ? { fleet: input.fleet } : {}),
        operationId: newOperationId(targetEntry.id),
        namespace: targetEntry.id,
        requestId: input.requestId,
        requestKey: input.requestKey,
        authority: input.authority,
        action: input.action,
        scope: input.scope,
        fingerprint: input.fingerprint,
        ...(input.resolved ? { resolved: input.resolved } : {}),
        revision: 1,
        state: busy ? "failed" : "admitted",
        stage: busy ? "busy" : "admitted",
        ...(busy
          ? {
              completedAt: timestamp,
              error: {
                code: "busy" as const,
                message: "Environment lifecycle operation in progress",
              },
            }
          : {}),
        resources: input.resources ?? {},
        generation: input.generation,
        createdAt: timestamp,
        updatedAt: timestamp,
      });
      this.saveNamespaceRecord(record);
      return { record, replayed: false, ...(input.withPredecessor ? { predecessor: latest } : {}) };
    });
  }

  /**
   * Atomically advance one record. `update` receives the current record and
   * returns the next one (or null for no change). Terminal records are
   * immutable: an update that would move one backwards is ignored.
   */
  async updatePublicOperation(
    operationId: string,
    update: (record: PublicOperationRecord) => PublicOperationRecord | null,
  ): Promise<PublicOperationRecord | null> {
    const namespace = namespaceOfOperationId(operationId);
    if (!namespace) return null;
    return this.enqueuePublicOperationMutation(async () => {
      const records = await this.loadNamespaceRecords(namespace);
      const current = records.find(
        (record) => isPublicOperationRecord(record) && record.operationId === operationId,
      );
      if (!current) return null;
      const next = update(structuredClone(current));
      if (!next) return structuredClone(current);
      if (
        !isActiveRecord(current) &&
        isActiveRecord(next) &&
        !(
          current.action === "session.fork" &&
          current.stage === "adoption-pending" &&
          next.stage === "adopting" &&
          this.pendingFork(operationId)
        ) &&
        // A startup launch that provably stopped before its effect is run
        // again under its own request; nothing else is reactivated.
        !(
          current.action === "environment.launch" &&
          current.scope.startsWith("workspace-tab:") &&
          current.resolved?.startupGeneration !== undefined &&
          current.stage === "not-submitted" &&
          next.stage === "reclaimed"
        )
      )
        return structuredClone(current);
      const bounded = boundRecord({
        ...next,
        revision: (current.revision ?? 0) + 1,
        updatedAt: new Date().toISOString(),
      });
      if (bounded.operationId !== operationId || bounded.namespace !== namespace) {
        throw new Error("A public operation update cannot move a record");
      }
      this.saveNamespaceRecord(bounded);
      return bounded;
    });
  }

  async getPublicOperation(operationId: string): Promise<PublicOperationLookup> {
    const namespace = namespaceOfOperationId(operationId);
    if (!namespace) return { status: "missing" };
    const index = await this.loadPublicOperationIndex();
    const status = namespaceStatus(index, namespace);
    if (status === "retired") return { status: "expired", namespace };
    if (status === "unknown") return { status: "missing" };
    const record = (await this.loadNamespaceRecords(namespace)).find(
      (candidate) => isPublicOperationRecord(candidate) && candidate.operationId === operationId,
    );
    return record ? { status: "found", record: structuredClone(record) } : { status: "missing" };
  }

  /**
   * Unlocked read of an existing admission for `requestKey`. Admission
   * re-checks under the lock, so this is only a fast path for replays.
   */
  async findPublicOperationByKey(requestKey: string): Promise<PublicOperationRecord | null> {
    const index = await this.loadPublicOperationIndex();
    for (const entry of [...index.namespaces].reverse()) {
      const record = (await this.loadNamespaceRecords(entry.id)).find(
        (candidate) => isPublicOperationRecord(candidate) && candidate.requestKey === requestKey,
      );
      if (record) return structuredClone(record);
    }
    return null;
  }

  /**
   * Claim an `admitted` record left by a previous backend generation: nothing
   * ran for it, so the same key may execute it now. Only one caller wins.
   */
  async claimStalePublicOperation(
    operationId: string,
    generation: string,
  ): Promise<PublicOperationRecord | null> {
    let claimed: PublicOperationRecord | null = null;
    await this.updatePublicOperation(operationId, (record) => {
      if (record.state !== "admitted" || record.generation === generation) return null;
      claimed = { ...record, generation };
      return claimed;
    });
    return claimed;
  }

  /**
   * Find one authority's operations by their caller request ID (optionally
   * narrowed). Other authorities' records are never returned.
   */
  async findPublicOperationsByRequest(
    requestId: string,
    filter: { authority: PublicAuthority; action?: OperationName; namespace?: string },
  ): Promise<{ records: PublicOperationRecord[]; expiredNamespace?: string }> {
    const index = await this.loadPublicOperationIndex();
    if (filter.namespace !== undefined) {
      const status = namespaceStatus(index, filter.namespace);
      if (status === "retired") return { records: [], expiredNamespace: filter.namespace };
      if (status === "unknown") return { records: [] };
    }
    const namespaces = filter.namespace
      ? [filter.namespace]
      : index.namespaces.map((entry) => entry.id);
    const records: PublicOperationRecord[] = [];
    for (const namespace of namespaces) {
      for (const record of await this.loadNamespaceRecords(namespace)) {
        if (!isPublicOperationRecord(record) || record.requestId !== requestId) continue;
        if (record.authority !== filter.authority) continue;
        if (filter.action && record.action !== filter.action) continue;
        records.push(structuredClone(record));
      }
    }
    return { records };
  }

  /**
   * One authority's settled or unknown records last changed after `sinceMs`, newest first and
   * at most `limit`. Reads retained namespaces only; nothing is reconciled.
   */
  async listSettledPublicOperationsChangedSince(
    authority: PublicAuthority,
    sinceMs: number,
    limit: number,
    window?: { until: number; after?: AttentionPosition },
  ): Promise<{ records: PublicOperationRecord[]; total: number }> {
    const index = await this.loadPublicOperationIndex();
    const changed: PublicOperationRecord[] = [];
    for (const entry of index.namespaces) {
      for (const record of await this.loadNamespaceRecords(entry.id)) {
        if (!isPublicOperationRecord(record) || record.authority !== authority) continue;
        if (!isTerminalPublicOperationState(record.state) && record.state !== "unknown") continue;
        const at = Date.parse(record.updatedAt);
        const position = { rank: 1, at, key: attentionKey("run", record.operationId) };
        if (at <= sinceMs || at > (window?.until ?? Infinity)) continue;
        if (window?.after && compareAttention(position, window.after) <= 0) continue;
        changed.push(record);
      }
    }
    const records = changed
      .sort((a, b) =>
        compareAttention(
          { rank: 1, at: Date.parse(a.updatedAt), key: attentionKey("run", a.operationId) },
          { rank: 1, at: Date.parse(b.updatedAt), key: attentionKey("run", b.operationId) },
        ),
      )
      .slice(0, Math.max(0, limit))
      .map((record) => structuredClone(record));
    return { records, total: changed.length };
  }

  async recentTabActions(authority: PublicAuthority, environmentId: string) {
    const index = await this.loadPublicOperationIndex();
    const latest = new Map<string, PublicOperationRecord>();
    for (const entry of index.namespaces) {
      for (const row of await this.loadNamespaceRecords(entry.id)) {
        if (
          row.authority !== authority ||
          !row.scope.startsWith("workspace-tab:") ||
          row.resources.environmentId !== environmentId
        )
          continue;
        const key = row.scope + row.resolved?.kind;
        const previous = latest.get(key);
        if (!previous || previous.createdAt <= row.createdAt) latest.set(key, row);
      }
    }
    return Array.from(latest.values())
      .sort(
        (a, b) =>
          Number(isActiveRecord(b) || b.stage === "adoption-pending") -
            Number(isActiveRecord(a) || a.stage === "adoption-pending") ||
          b.updatedAt.localeCompare(a.updatedAt),
      )
      .slice(0, 50)
      .map((row) => structuredClone(row));
  }

  /**
   * The record, of any authority, holding the environment's reservation of an
   * exclusive workflow (`ENVIRONMENT_EXCLUSIVE_WORKFLOWS`), or null.
   * Admission refuses a new one while it exists. Never return it to a caller
   * of another authority: only that a reservation exists.
   */
  async environmentReservation(
    action: PublicOperationRecord["action"],
    environmentId: string,
  ): Promise<PublicOperationRecord | null> {
    const found = await this.environmentReservationIn(
      await this.loadPublicOperationIndex(),
      action,
      environmentId,
    );
    return found && structuredClone(found);
  }

  private async environmentReservationIn(
    index: PublicOperationIndex,
    action: PublicOperationRecord["action"],
    environmentId: string,
  ): Promise<PublicOperationRecord | null> {
    for (const entry of index.namespaces) {
      for (const row of await this.loadNamespaceRecords(entry.id)) {
        if (
          row.action === action &&
          row.resources.environmentId === environmentId &&
          holdsEnvironmentReservation(row)
        )
          return row;
      }
    }
    return null;
  }

  async operationPage(
    authority: PublicOperationRecord["authority"],
    action: OperationName,
    scope: string,
    before?: string,
  ) {
    const index = await this.loadPublicOperationIndex();
    const rows: PublicOperationRecord[] = [];
    for (const entry of index.namespaces) {
      for (const row of await this.loadNamespaceRecords(entry.id)) {
        if (row.authority === authority && row.action === action && row.scope === scope)
          rows.push(row);
      }
    }
    rows.sort(
      (a, b) =>
        b.createdAt.localeCompare(a.createdAt) || b.operationId.localeCompare(a.operationId),
    );
    const found = before ? rows.findIndex((row) => row.operationId === before) : -1;
    // An unknown or retired cursor ends the listing; restarting at the newest page would loop.
    if (before && found < 0) return { rows: [], more: false };
    const offset = found + 1;
    return {
      rows: structuredClone(rows.slice(offset, offset + 20)),
      more: rows.length > offset + 20,
    };
  }

  /** Discovery after a reload, including terminal failures. Never cross authorities. */
  async latestPublicOperation(
    authority: PublicOperationRecord["authority"],
    action: PublicOperationRecord["action"],
    scope: string,
    kind?: string,
    ticketId?: string,
  ): Promise<PublicOperationRecord | null> {
    const index = await this.loadPublicOperationIndex();
    let latest: PublicOperationRecord | null = null;
    for (const entry of index.namespaces) {
      for (const row of await this.loadNamespaceRecords(entry.id)) {
        if (
          row.authority !== authority ||
          row.action !== action ||
          row.scope !== scope ||
          (kind && row.resolved?.kind !== kind)
        )
          continue;
        if (ticketId !== undefined && row.result?.ticketId !== ticketId) continue;
        if (isActiveRecord(row)) return structuredClone(row);
        if (!latest || row.createdAt >= latest.createdAt) latest = row;
      }
    }
    return structuredClone(latest);
  }

  /**
   * Whether any authority holds an active removal of the project. Workspace
   * edits, which are not public admissions, consult it before writing.
   */
  async hasActiveProjectRemoval(projectId: string): Promise<boolean> {
    const index = await this.loadPublicOperationIndex();
    for (const entry of index.namespaces) {
      for (const row of await this.loadNamespaceRecords(entry.id)) {
        if (
          row.action === "project.remove" &&
          row.resources.projectId === projectId &&
          isActiveRecord(row)
        )
          return true;
      }
    }
    return false;
  }

  async listActivePublicOperations(): Promise<PublicOperationRecord[]> {
    const index = await this.loadPublicOperationIndex();
    const active: PublicOperationRecord[] = [];
    for (const entry of index.namespaces) {
      for (const record of await this.loadNamespaceRecords(entry.id)) {
        if (isPublicOperationRecord(record) && isActiveRecord(record)) {
          active.push(structuredClone(record));
        }
      }
    }
    return active;
  }

  /**
   * Retire namespaces past their fence that hold no active operation. Their
   * files are deleted and their IDs are remembered (bounded), so a replay
   * of any of their keys is refused as expired rather than executed.
   */
  async collectPublicOperations(now = Date.now()): Promise<{ retired: string[]; kept: string[] }> {
    return this.enqueuePublicOperationMutation(async () => {
      const index = await this.indexWithCurrent(now);
      const current = index.namespaces.at(-1)!.id;
      const retired: string[] = [];
      const kept: string[] = [];
      for (const entry of index.namespaces) {
        if (entry.id === current || now < namespaceFence(entry)) continue;
        const records = await this.loadNamespaceRecords(entry.id);
        // Active work pins its namespace. The one exception is a record whose
        // uncertainty is permanent — `unknown` with nothing parked to retry or
        // discard, untouched since the fence — which no future evidence or
        // action can resolve.
        const fence = namespaceFence(entry);
        const pinned =
          records.some(
            (record) =>
              isPublicOperationRecord(record) &&
              isActiveRecord(record) &&
              !(
                record.state === "unknown" &&
                record.dispatch?.recoverable !== true &&
                Date.parse(record.updatedAt) < fence
              ),
          ) ||
          // A fork whose child is recorded but not yet adopted can still be
          // finished without forking again. Its namespace holds the only
          // receipt that reaches that child, so it stays until adoption ends.
          this.context.loadStoreRowsByOwner<PendingFork>(this.pendingForksFile(), entry.id).length >
            0;
        if (pinned) {
          kept.push(entry.id);
          continue;
        }
        retired.push(entry.id);
      }
      if (retired.length === 0) return { retired, kept };
      const next: PublicOperationIndex = {
        version: 1,
        namespaces: index.namespaces.filter((entry) => !retired.includes(entry.id)),
        retired: [...index.retired, ...retired].slice(-MAX_RETIRED_NAMESPACES),
      };
      // The retirement and the namespace deletions commit together: there is
      // no window with an index that forgot the retirement or orphaned records.
      await this.context.atomically(async () => {
        await this.context.saveSensitiveJson(this.publicOperationIndexFile(), next);
        for (const namespace of retired) {
          for (const fork of this.context.loadStoreRowsByOwner<PendingFork>(
            this.pendingForksFile(),
            namespace,
          ))
            this.writePendingFork(fork.operationId, null);
          await this.context.deleteStore(this.publicOperationNamespaceFile(namespace));
        }
      });
      for (const namespace of retired) this.namespaceCache.delete(namespace);
      return { retired, kept };
    });
  }

  // -------------------------------------------------------------------------
  // Revision-checked edits

  async updateProjectAtRevision(
    projectId: string,
    expectedRevision: string | undefined,
    updates: Partial<Pick<Project, "name" | "gitUrl" | "localPath" | "folder">>,
  ): Promise<Project> {
    // The revision check and the write happen under one projects.json lock.
    const project = await this.repos.projects.enqueueProjectMutation(async () => {
      const current = await this.repos.projects.getProject(projectId);
      if (!current) throw new PublicActionError("not-found", `Project not found: ${projectId}`);
      try {
        await this.repos.projects.assertProjectEditable(projectId);
      } catch {
        throw new PublicActionError("busy", "The project is being removed");
      }
      if (expectedRevision !== undefined && projectRevision(current) !== expectedRevision) {
        throw new PublicActionError(
          "revision-conflict",
          "The project changed since it was read; re-read it and apply the change again",
          { details: { currentRevision: projectRevision(current) } },
        );
      }
      return this.applyProjectUpdates(current, updates);
    });
    this.context.changes.announce("project", projectId);
    return project;
  }

  /** Shared body of project metadata edits; the caller holds the project lock. */
  private async applyProjectUpdates(
    project: Project,
    updates: Partial<Pick<Project, "name" | "gitUrl" | "localPath" | "folder">>,
  ): Promise<Project> {
    // Only a new remote or checkout path has to be checked against the others.
    const others =
      typeof updates.gitUrl === "string" || typeof updates.localPath === "string"
        ? (await this.repos.projects.loadProjects()).filter(
            (candidate) => candidate.id !== project.id,
          )
        : [];
    if (typeof updates.gitUrl === "string") {
      const gitUrl = withoutUrlCredentials(updates.gitUrl.trim());
      if (!gitUrl) throw new PublicActionError("invalid-input", "Git URL cannot be empty");
      if (others.some((candidate) => candidate.gitUrl === gitUrl)) {
        throw new PublicActionError("conflict", "Another project already uses that remote URL");
      }
      project.gitUrl = gitUrl;
    }
    if (typeof updates.localPath === "string") {
      const duplicate = others.some((candidate) => candidate.localPath === updates.localPath);
      if (duplicate) {
        throw new PublicActionError("conflict", "Another project already uses that checkout path");
      }
    }
    if (typeof updates.name === "string") project.name = updates.name;
    if ("localPath" in updates) project.localPath = updates.localPath ?? null;
    if ("folder" in updates) applyProjectFolder(project, updates.folder);
    this.repos.projects.saveProject(project);
    return project;
  }

  /**
   * Apply a repository-settings patch under the config lock. `apply`
   * receives a copy of the current entry and returns the new one; it runs
   * after the revision check, and nothing is written if it throws.
   */
  async patchRepositorySettingsAtRevision(
    projectId: string,
    expectedRevision: string | undefined,
    apply: (current: RepositoryConfig) => RepositoryConfig,
  ): Promise<RepositoryConfig> {
    const next = await this.repos.config.enqueueConfigMutation(async () => {
      const config = await this.repos.config.loadOwnConfig();
      const stored = config.repositories[projectId];
      if (
        expectedRevision !== undefined &&
        repositorySettingsRevision(stored) !== expectedRevision
      ) {
        throw new PublicActionError(
          "revision-conflict",
          "The project settings changed since they were read; re-read and apply the change again",
          { details: { currentRevision: repositorySettingsRevision(stored) } },
        );
      }
      const current = structuredClone(stored ?? defaultRepositoryConfig());
      const updated = apply(current);
      config.repositories[projectId] = updated;
      // Through the config writer, which keeps the stored metadata
      // (override tracking, the GitHub delivery intent) this load stripped.
      await this.repos.config.persistOwnConfigLocked(config);
      return updated;
    });
    this.context.changes.announce("config", "app");
    return next;
  }

  /**
   * Apply an environment-settings patch under the environment lock. Only
   * port mappings, allowed domains and the agent-settings tier are touched;
   * launch intent (initial prompt, attachments, pending launch selection)
   * is carried through unchanged.
   */
  async patchEnvironmentSettingsAtRevision(
    environmentId: string,
    expectedRevision: string | undefined,
    apply: (
      current: {
        portMappings?: PortMapping[];
        allowedDomains?: string[];
        agentSettings?: AgentSettingsTier;
      },
      environment: Environment,
    ) => {
      portMappings?: PortMapping[];
      allowedDomains?: string[];
      agentSettings?: AgentSettingsTier;
    },
  ): Promise<Environment> {
    return this.repos.projects.enqueueEnvironmentMutation(async () => {
      const environment = await this.repos.projects.getEnvironment(environmentId);
      if (!environment)
        throw new PublicActionError("not-found", `Environment not found: ${environmentId}`);
      if (environment.deletionRequestedAt || environment.lifecycleOperation === "deleting") {
        throw new PublicActionError("conflict", "The environment is being deleted");
      }
      if (
        expectedRevision !== undefined &&
        environmentSettingsRevision(environment) !== expectedRevision
      ) {
        throw new PublicActionError(
          "revision-conflict",
          "The environment settings changed since they were read; re-read and apply the change again",
          { details: { currentRevision: environmentSettingsRevision(environment) } },
        );
      }
      const next = apply(
        structuredClone({
          portMappings: environment.portMappings,
          allowedDomains: environment.allowedDomains,
          agentSettings: environment.agentSettings,
        }),
        structuredClone(environment),
      );
      environment.portMappings = next.portMappings;
      environment.allowedDomains = next.allowedDomains;
      const tier = next.agentSettings ? normalizeAgentSettings(next.agentSettings) : undefined;
      if (tier && Object.keys(tier).length > 0) environment.agentSettings = tier;
      else delete environment.agentSettings;
      this.repos.projects.saveEnvironment(environment);
      this.context.changes.announce("environment", environmentId, environment.projectId);
      return environment;
    });
  }
}

/**
 * The public API's operation ledger and its revision-checked project, repository and environment edits: what callers reach as `storage.publicOperations`.
 *
 * Every name here is an entry point `writer-guards.test.ts` follows
 * store writes back to, like a public method of `StorageService`. Add a
 * method here only when code outside the storage files calls it.
 */
export type PublicOperationsStorage = Pick<
  PublicOperationsRepository,
  | "ticketOperations"
  | "editTicketOperations"
  | "recentTabActions"
  | "savePendingFork"
  | "pendingFork"
  | "bindVoiceInterrupt"
  | "setPublicOperationLimitsForTesting"
  | "publicOperationNamespaces"
  | "admitPublicOperation"
  | "updatePublicOperation"
  | "getPublicOperation"
  | "findPublicOperationByKey"
  | "claimStalePublicOperation"
  | "findPublicOperationsByRequest"
  | "listSettledPublicOperationsChangedSince"
  | "operationPage"
  | "latestPublicOperation"
  | "environmentReservation"
  | "hasActiveProjectRemoval"
  | "listActivePublicOperations"
  | "collectPublicOperations"
  | "updateProjectAtRevision"
  | "patchRepositorySettingsAtRevision"
  | "patchEnvironmentSettingsAtRevision"
>;

interface PendingFork {
  namespace: string;
  operationId: string;
  agent: import("../models.js").NativeAgentProvider;
  sessionId: string;
  controls?: import("@orkestrator/protocol/native-agent").NativeAgentControlUpdate;
  title?: string;
}
