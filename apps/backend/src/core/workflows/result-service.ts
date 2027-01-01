import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { STORAGE_COLLECTION_MARKER } from "@orkestrator/protocol/node/storage-database";
import {
  collectRefusedEntries,
  disownKeptEntryNotes,
  droppedEntries,
  type FixReportPolicy,
  isRefusedReportEntries,
  keepDroppedEntries,
  mergeRefusedEntries,
  type RefusedReportEntry,
} from "@orkestrator/protocol/fix-report-entries";
import type { StructuredOutputResult } from "@orkestrator/protocol/structured-output";
import type { StructuredOutputProvider } from "@orkestrator/protocol/structured-output";
import {
  graphOutputContextProblem,
  graphOutputToolNames,
  graphOutputToolPort,
  isDisputedCheckDigests,
} from "@orkestrator/protocol/graphs/output-slots";
import { graphTemplateResultContextProblem } from "@orkestrator/protocol/graphs/describe";
import {
  isReviewFindingPool,
  safeParseStructuredReviewReport,
} from "@orkestrator/protocol/structured-review";
import {
  WORKFLOW_RESULT_MAX_BYTES,
  WORKFLOW_RESULT_MAX_ENTRIES,
  WORKFLOW_RESULT_MAX_PENDING_BYTES,
  WORKFLOW_RESULT_MAX_PENDING_CALLS,
  WORKFLOW_RESULT_MAX_PENDING_CALLS_PER_KEY,
  WORKFLOW_RESULT_MAX_REJECTIONS,
  WORKFLOW_RESULT_SCHEMA_VERSION,
  WORKFLOW_RESULT_STORE_VERSION,
  isWorkflowResultKind,
  type WorkflowResultDelivery,
  type WorkflowResultError,
  type WorkflowResultKind,
  type WorkflowResultReceipt,
  type WorkflowResultSlotInput,
  type WorkflowResultStatus,
  type WorkflowResultSubmission,
  type WorkflowResultSubmissionState,
  type WorkflowResultValidation,
  type WorkflowResultValidationIssue,
} from "@orkestrator/protocol/workflow-results";
import { recurringWorkMetrics } from "../recurring/index.js";
import { StoreCorruptError, type StorageDatabase } from "../storage/index.js";
import { openBackendDatabase } from "../storage/stores.js";
import { isConsolidationScopeLists } from "../review/consolidation-scope.js";
import { validateWorkflowResult } from "./result-contracts.js";
import {
  WORKFLOW_RESULT_MAX_ISSUES as WORKFLOW_RESULT_ISSUE_LIMIT,
  WorkflowResultRegistry,
  completeWorkflowResult,
  fixReportRules,
  workflowResultKindDefinition,
  type WorkflowResultAcceptanceCheck,
  type WorkflowResultAttempt,
  type WorkflowResultEnvironmentValidator,
  type WorkflowResultSlotView,
} from "./result-registry.js";
import {
  joinCapability,
  sameSignature,
  sessionDomain,
  splitCapability,
} from "./result-capability.js";
import { usesSessionBoundResults } from "./result-session.js";
import { WorkflowResultMetrics, type WorkflowResultPreflightOutcome } from "./result-metrics.js";

/** Database stores that replaced `workflow-results.json` and `workflow-result-tools.json`. */
export const WORKFLOW_RESULTS_STORE = "workflow-results";
export const WORKFLOW_RESULT_TOOLS_STORE = "workflow-result-tools";
const ENTRIES = "entries";
/**
 * Bound on the serialized entry rows (the sum of their JSON sizes). The JSON
 * file measured its whole pretty-printed text; rows carry no indentation or
 * envelope, so the same bound now holds slightly more entries.
 */
const MAX_STORE_BYTES = 64 * 1024 * 1024;
const MAX_CAPABILITY_IDENTITY_BYTES = 4 * 1024;
const CAPABILITY_IDENTITY_VERSION = 1;
/** A validated payload is held only long enough for the model to commit it. */
const HELD_VALIDATION_TTL_MS = 30 * 60_000;
const HELD_VALIDATION_MAX_ENTRIES = WORKFLOW_RESULT_MAX_PENDING_CALLS;
const HELD_VALIDATION_MAX_BYTES = WORKFLOW_RESULT_MAX_PENDING_BYTES;

/** The newest payload that passed validation for one slot. In memory only. */
interface HeldValidation {
  digest: string;
  completionContext?: string;
  result: unknown;
  bytes: number;
  at: number;
}

interface DeliveryCounters {
  validationCalls: number;
  submissionCalls: number;
  lastValidation?: "valid" | "invalid";
  /** Calls refused before they reached `validate`/`submit` (`recordRefusedCall`). */
  refusedCalls?: number;
  /** Why the newest refused call was refused, bounded and without an excerpt. */
  lastRefusal?: string;
  /** Calls in a row that named a wrong result key, per tool group ({@link WrongKeyTool}). */
  wrongKeys?: Partial<Record<WrongKeyTool, number>>;
  /** Diagnostics from earlier slots in the same session. Status remains slot-local. */
  priorDelivery?: WorkflowResultRefusals;
}

/** The result tools and `report_finding` count their wrong keys apart. */
export type WrongKeyTool = "result" | "finding";

/** Bound on the remembered reason of the newest refused call. */
const MAX_REFUSAL_REASON_CHARS = 600;

/** What a step reports when its result never arrived: how many calls were refused, and why. */
export interface WorkflowResultRefusals {
  /** Calls refused before validation. */
  count: number;
  /** Validation and submission calls that were processed in the same result turn sequence. */
  processed: number;
  lastReason?: string;
}

interface WorkflowResultCapabilityIdentity {
  version: 1;
  secret: string;
  port?: number;
}

export interface WorkflowResultCallerScope {
  environmentId: string;
  projectId: string;
}

export type { WorkflowResultAcceptanceCheck, WorkflowResultAttempt };

/** A committed, first acceptance of a workflow result. Identifiers stay in-process. */
export interface WorkflowResultAcceptance {
  resultKey: string;
  environmentId: string;
  /** The accepted slot's kind (its receipt's), so a listener can ignore other kinds unread. */
  kind: WorkflowResultKind;
}

interface OpenResultWork {
  controller: AbortController;
  users: number;
  publications: Set<Promise<void>>;
}

interface StoredWorkflowResult extends WorkflowResultSlotInput {
  schemaVersion: number;
  lifecycle: "open" | "accepted" | "consumed" | "cancelled" | "superseded" | "exhausted";
  createdAt: string;
  updatedAt: string;
  result?: unknown;
  digest?: string;
  receipt?: WorkflowResultReceipt;
  rejectedDigests: string[];
  /** First delivery attempt, used only for the acceptance-latency metric. */
  firstSubmissionAt?: string;
  /**
   * Fix reports only: the failed commands and limitations of refused reports
   * that no accepted report accounts for. A superseded slot keeps them until
   * the slot that takes its place is prepared and takes them over.
   */
  refusedEntries?: RefusedReportEntry[];
  /** The slot, not prepared yet, that takes over this one's {@link refusedEntries}. */
  refusedEntriesHeir?: string;
}

/** What a mutation needs to know about an entry without parsing its row. */
interface IndexedEntry {
  environmentId: string;
  settled: boolean;
  updatedAt: number;
  bytes: number;
  refusedEntriesHeir?: string;
}

/**
 * Every entry's identity, lifecycle and row size at one committed revision of
 * the store. It lets pruning, environment deletion and the gauges run without
 * parsing the store. It is trusted only while the store's revision matches, so
 * another backend's commit forces a rebuild (which also revalidates every
 * entry: a store another process corrupted fails closed).
 */
interface EntryIndex {
  revision: number;
  entries: Map<string, IndexedEntry>;
  bytes: number;
}

/** What one change of an entry returns: `entry` is the row to persist, if any. */
interface EntryMutation<T> {
  result: T;
  entry?: StoredWorkflowResult;
  removesContent?: boolean;
}

/** The slots that name `resultKey` as the heir of their refused entries. */
function slotsLeavingTo(index: EntryIndex, resultKey: string): string[] {
  return [...index.entries]
    .filter(([, entry]) => entry.refusedEntriesHeir === resultKey)
    .map(([key]) => key);
}

function invalidStore(): Error {
  return new Error("invalid store");
}

function isSettled(lifecycle: StoredWorkflowResult["lifecycle"]): boolean {
  return (
    lifecycle === "consumed" ||
    lifecycle === "cancelled" ||
    lifecycle === "superseded" ||
    lifecycle === "exhausted"
  );
}

function indexedEntry(entry: StoredWorkflowResult, bytes: number): IndexedEntry {
  return {
    environmentId: entry.environmentId,
    settled: isSettled(entry.lifecycle),
    updatedAt: Date.parse(entry.updatedAt),
    bytes,
    ...(entry.refusedEntriesHeir ? { refusedEntriesHeir: entry.refusedEntriesHeir } : {}),
  };
}

/**
 * Checks the store's envelope (`version` and the `entries` collection) from
 * its header row without assembling the entries. `false` when the store does
 * not exist yet. A store held whole as a document (a legacy file whose
 * entries were not a record, or one that was not JSON at all), or one with
 * another version, is invalid: fail closed rather than read it as empty.
 */
function checkEnvelope(database: StorageDatabase): boolean {
  const header = database.readStoreHeader(WORKFLOW_RESULTS_STORE);
  if (!header) return false;
  if (header.layout !== "envelope" || header.mode !== "rows" || header.document === null) {
    throw invalidStore();
  }
  let envelope: unknown;
  try {
    envelope = JSON.parse(header.document) as unknown;
  } catch {
    throw invalidStore();
  }
  if (
    !envelope ||
    typeof envelope !== "object" ||
    Array.isArray(envelope) ||
    (envelope as Record<string, unknown>).version !== WORKFLOW_RESULT_STORE_VERSION ||
    (envelope as Record<string, unknown>)[ENTRIES] !== STORAGE_COLLECTION_MARKER
  ) {
    throw invalidStore();
  }
  return true;
}

/** The value with the fields the backend owns filled in, as it is validated and stored. */
function completeEntryResult(entry: StoredWorkflowResult, result: unknown): unknown {
  return completeWorkflowResult(entry.kind, result, {
    schema: entry.schema,
    context: entry.context,
  });
}

/** The raw preflight already checked the byte limit if completion left the value alone. */
function completedResultSizeError(
  submitted: unknown,
  completed: unknown,
): WorkflowResultError | null {
  if (
    completed === submitted ||
    Buffer.byteLength(JSON.stringify(completed), "utf8") <= WORKFLOW_RESULT_MAX_BYTES
  ) {
    return null;
  }
  return {
    code: "result_too_large",
    nextAction: "correct",
    message: `The result exceeds the ${WORKFLOW_RESULT_MAX_BYTES}-byte limit after the backend fills in the review scope. Shorten the text in your report and try again.`,
  };
}

/** Remembers what blocks a refused Fix report. Returns whether anything changed. */
function rememberRefusedEntries(entry: StoredWorkflowResult, refused: unknown): boolean {
  const rules = fixReportRules(entry.kind, entry);
  if (!rules) return false;
  const before = entry.refusedEntries ?? [];
  const after = collectRefusedEntries(before, refused, rules);
  if (serialize(before) === serialize(after)) return false;
  entry.refusedEntries = after.length > 0 ? after : undefined;
  return true;
}

/**
 * The accepted value as it is stored: no note of the agent's reads as one of
 * Orkestrator's, and the entries it dropped since a refusal are in its notes.
 * Those notes are a bounded addition of the backend's, so the submission limit
 * does not apply to them; a graph's artifact limit does (`maxBytes`).
 */
function withDroppedEntries(entry: StoredWorkflowResult, accepted: unknown): unknown {
  const rules = fixReportRules(entry.kind, entry);
  if (!rules) return accepted;
  return keepDroppedEntries(disownKeptEntryNotes(accepted), entry.refusedEntries ?? [], rules);
}

/** Validates the completed value that will be stored. */
function validateEntryResult(
  entry: StoredWorkflowResult,
  result: unknown,
): WorkflowResultValidationIssue[] {
  const issues = validateWorkflowResult(entry.kind, result, entry.schema, entry.context);
  if (
    issues.length === 0 &&
    entry.kind === "story-refinement" &&
    entry.expectedStoryId &&
    (!result ||
      typeof result !== "object" ||
      Array.isArray(result) ||
      (result as Record<string, unknown>).storyId !== entry.expectedStoryId)
  ) {
    issues.push({
      path: "$.storyId",
      code: "context_mismatch",
      message: "The result belongs to a different story.",
    });
  }
  return issues;
}

/** The environment could not be observed, or no runtime hook is installed. */
function environmentUnavailable(): WorkflowResultError {
  return {
    code: "storage_unavailable",
    nextAction: "lookup_or_resubmit",
    message:
      "The backend could not check this result against the environment. Check status, then submit the same result again.",
  };
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== "object") return value;
  const source = value as Record<string, unknown>;
  return Object.fromEntries(
    Object.keys(source)
      .sort()
      .map((key) => [key, canonical(source[key])]),
  );
}

function serialize(value: unknown): string {
  const serialized = JSON.stringify(canonical(value));
  if (serialized === undefined) throw new Error("Result is not JSON serializable");
  return serialized;
}

const STRUCTURED_OUTPUT_PROVIDERS = new Set<StructuredOutputProvider>([
  "claude",
  "codex",
  "opencode",
  "cursor",
  "grok",
  "pi",
]);

function validReceipt(value: unknown, entry: Partial<StoredWorkflowResult>): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const receipt = value as Partial<WorkflowResultReceipt>;
  return (
    receipt.version === 1 &&
    receipt.resultKey === entry.resultKey &&
    receipt.kind === entry.kind &&
    receipt.schemaVersion === entry.schemaVersion &&
    typeof receipt.receiptId === "string" &&
    typeof receipt.acceptedAt === "string"
  );
}

function validContext(value: WorkflowResultSlotInput["context"]): boolean {
  if (value === undefined) return true;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  if (value.type === "graph-output") return graphOutputContextProblem(value) === null;
  if (value.type === "graph-template") return graphTemplateResultContextProblem(value) === null;
  if (value.type === "multi-review-address-findings") return Object.keys(value).length === 1;
  if (value.type === "review-reconciliation") {
    return isReviewFindingPool(value.pool) && safeParseStructuredReviewReport(value.report).success;
  }
  return (
    value.type === "consolidated-review" &&
    (value.scope === undefined || isConsolidationScopeLists(value.scope)) &&
    (value.disputedCheckDigests === undefined ||
      isDisputedCheckDigests(value.disputedCheckDigests)) &&
    value.sources !== null &&
    typeof value.sources === "object" &&
    !Array.isArray(value.sources) &&
    Object.keys(value.sources).length <= 4_096 &&
    Object.values(value.sources).every(
      (candidate) => candidate === "issue" || candidate === "coverage-gap",
    )
  );
}

/**
 * Whether `next` is `previous` plus the merged scope lists: a consolidation
 * slot an older backend prepared, prepared again after an upgrade.
 */
function gainsConsolidationScope(
  previous: WorkflowResultSlotInput["context"],
  next: WorkflowResultSlotInput["context"],
): boolean {
  if (previous?.type !== "consolidated-review" || next?.type !== "consolidated-review")
    return false;
  if (previous.scope !== undefined || next.scope === undefined) return false;
  const { scope: _scope, ...rest } = next;
  return serialize(previous) === serialize(rest);
}

/** A resumed slot can adopt the dispute fence without changing its result identity. */
function gainsDisputedCheckFence(
  previous: WorkflowResultSlotInput["context"],
  next: WorkflowResultSlotInput["context"],
): boolean {
  if (
    (previous?.type !== "consolidated-review" && previous?.type !== "graph-output") ||
    previous.type !== next?.type ||
    previous.disputedCheckDigests !== undefined
  )
    return false;
  const { disputedCheckDigests, ...rest } = next;
  if (!disputedCheckDigests?.length) return false;
  if (
    previous.type === "consolidated-review" &&
    rest.type === "consolidated-review" &&
    rest.scope === undefined
  ) {
    const { scope: _scope, ...prior } = previous;
    return serialize(prior) === serialize(rest);
  }
  return serialize(previous) === serialize(rest);
}

/** Bind a held validation to all review context that can change its outcome. */
function completionContext(entry: StoredWorkflowResult): string | undefined {
  const context = entry.context;
  if (context?.type === "consolidated-review" || context?.type === "graph-output") {
    if (context.disputedCheckDigests?.length)
      return createHash("sha256").update(serialize(context)).digest("hex");
  }
  if (entry.kind !== "consolidated-review") return undefined;
  const scope = context?.type === "consolidated-review" ? context.scope : undefined;
  return createHash("sha256")
    .update(serialize(scope ?? null))
    .digest("hex");
}

function validStoredEntry(key: string, value: unknown): value is StoredWorkflowResult {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entry = value as Partial<StoredWorkflowResult>;
  const validIdentity =
    entry.resultKey === key &&
    isWorkflowResultKind(entry.kind) &&
    typeof entry.environmentId === "string" &&
    typeof entry.projectId === "string" &&
    STRUCTURED_OUTPUT_PROVIDERS.has(entry.provider as StructuredOutputProvider) &&
    (entry.expectedStoryId === undefined || typeof entry.expectedStoryId === "string") &&
    validContext(entry.context) &&
    // Only graph output slots persist a schema and their own tool.
    ((entry.schema === undefined && entry.toolName === undefined) ||
      (entry.kind === "graph-output" &&
        (entry.schema === undefined ||
          (entry.schema !== null &&
            typeof entry.schema === "object" &&
            !Array.isArray(entry.schema))) &&
        (entry.toolName === undefined || graphOutputToolPort(entry.toolName) !== null))) &&
    entry.schemaVersion === WORKFLOW_RESULT_SCHEMA_VERSION &&
    ["open", "accepted", "consumed", "cancelled", "superseded", "exhausted"].includes(
      String(entry.lifecycle),
    ) &&
    typeof entry.createdAt === "string" &&
    typeof entry.updatedAt === "string" &&
    (entry.firstSubmissionAt === undefined || typeof entry.firstSubmissionAt === "string") &&
    (entry.refusedEntries === undefined || isRefusedReportEntries(entry.refusedEntries)) &&
    (entry.refusedEntriesHeir === undefined || typeof entry.refusedEntriesHeir === "string") &&
    Array.isArray(entry.rejectedDigests) &&
    entry.rejectedDigests.every(
      (candidate) => typeof candidate === "string" && /^[a-f0-9]{64}$/.test(candidate),
    );
  if (!validIdentity) return false;
  if (entry.lifecycle === "open") {
    return entry.result === undefined && entry.digest === undefined && entry.receipt === undefined;
  }
  if (entry.lifecycle === "accepted") {
    return (
      entry.result !== undefined &&
      typeof entry.digest === "string" &&
      /^[a-f0-9]{64}$/.test(entry.digest) &&
      validReceipt(entry.receipt, entry)
    );
  }
  if (entry.lifecycle === "consumed") {
    return (
      entry.result === undefined &&
      typeof entry.digest === "string" &&
      /^[a-f0-9]{64}$/.test(entry.digest) &&
      validReceipt(entry.receipt, entry)
    );
  }
  if (entry.result !== undefined) return false;
  if (entry.receipt === undefined && entry.digest === undefined) return true;
  return (
    typeof entry.digest === "string" &&
    /^[a-f0-9]{64}$/.test(entry.digest) &&
    validReceipt(entry.receipt, entry)
  );
}

/**
 * Durable result inbox shared by workflow controllers and the agent tool server.
 *
 * Entries live in the backend database (`workflow-results`, one row per
 * result key). Every mutation is one synchronous IMMEDIATE transaction, which
 * SQLite serializes against every other connection and process sharing the
 * data directory; a crash leaves the previous commit. Reads parse only the
 * requested row.
 */
export class WorkflowResultService {
  private readonly dataDir: string;
  private storage: StorageDatabase | null = null;
  private index: EntryIndex | null = null;
  private capabilityIdentity: WorkflowResultCapabilityIdentity | null = null;
  private pendingAuthentications = 0;
  private pendingCalls = 0;
  private pendingBytes = 0;
  private readonly pendingCallsByKey = new Map<string, number>();
  private readonly held = new Map<string, HeldValidation>();
  private readonly pendingValidations = new Map<string, symbol>();
  private readonly nudgedResults = new Set<string>();
  private heldBytes = 0;
  private readonly deliveryCounters = new Map<string, DeliveryCounters>();
  private readonly openWork = new Map<string, OpenResultWork>();
  private readonly acceptanceListeners = new Set<(event: WorkflowResultAcceptance) => void>();
  readonly metrics: WorkflowResultMetrics;
  /** Kind definitions plus this backend's acceptance checks and environment hook. */
  readonly registry: WorkflowResultRegistry;

  constructor(
    dataDir: string,
    metrics: WorkflowResultMetrics = new WorkflowResultMetrics(),
    registry: WorkflowResultRegistry = new WorkflowResultRegistry(),
  ) {
    this.dataDir = dataDir;
    this.metrics = metrics;
    this.registry = registry;
  }

  /** The data directory's database, opened on first use (and again after {@link closeStorage}). */
  private get database(): StorageDatabase {
    if (!this.storage || this.storage.isClosed()) {
      this.storage = openBackendDatabase(this.dataDir);
      this.index = null;
    }
    return this.storage;
  }

  /**
   * Closes this service's database connection (backend shutdown, tests). A
   * later call reopens it. In-memory delivery state and the capability
   * identity are kept.
   */
  closeStorage(): void {
    for (const work of this.openWork.values()) work.controller.abort();
    this.storage?.close();
    this.storage = null;
    this.index = null;
  }

  /** Bounded counters for known slots and their internally assigned successors. */
  private counters(resultKey: string): DeliveryCounters {
    let counters = this.deliveryCounters.get(resultKey);
    if (!counters) {
      counters = { validationCalls: 0, submissionCalls: 0 };
      this.deliveryCounters.set(resultKey, counters);
      while (this.deliveryCounters.size > WORKFLOW_RESULT_MAX_ENTRIES) {
        const oldest = this.deliveryCounters.keys().next().value;
        if (oldest === undefined) break;
        this.deliveryCounters.delete(oldest);
      }
    }
    return counters;
  }

  /**
   * A result-tool call refused before it reached {@link validate} or
   * {@link submit}: arguments the tool's input check rejected, or a `result`
   * sent as JSON text that does not parse. Nothing else records such a call,
   * so without this a step whose every call was refused reports that its tool
   * was never called. Counted only for an open slot of the caller's scope, in
   * memory, like the other delivery counters.
   */
  recordRefusedCall(scope: WorkflowResultCallerScope, resultKey: string, reason: string): void {
    let entry: StoredWorkflowResult | undefined;
    try {
      entry = this.readEntry(resultKey);
    } catch {
      return;
    }
    if (
      !entry ||
      entry.lifecycle !== "open" ||
      entry.environmentId !== scope.environmentId ||
      entry.projectId !== scope.projectId
    ) {
      return;
    }
    const counters = this.counters(resultKey);
    counters.refusedCalls = Math.min((counters.refusedCalls ?? 0) + 1, Number.MAX_SAFE_INTEGER);
    counters.lastRefusal =
      reason.length > MAX_REFUSAL_REASON_CHARS
        ? `${reason.slice(0, MAX_REFUSAL_REASON_CHARS - 1)}…`
        : reason;
    this.metrics.recordRefusedCall(entry.kind);
  }

  /**
   * Counts a call that named another result key than the one its connection
   * serves. True while the agent may be asked to correct it; false once it has
   * sent a wrong key {@link WORKFLOW_RESULT_MAX_REJECTIONS} times in a row
   * before this call. The right key is still accepted afterwards.
   */
  mayCorrectResultKey(resultKey: string, tool: WrongKeyTool): boolean {
    const counters = this.counters(resultKey);
    const count = Math.min((counters.wrongKeys?.[tool] ?? 0) + 1, Number.MAX_SAFE_INTEGER);
    counters.wrongKeys = { ...counters.wrongKeys, [tool]: count };
    return count <= WORKFLOW_RESULT_MAX_REJECTIONS;
  }

  /** The agent named the right key: an earlier slip no longer counts against it. */
  acceptResultKey(resultKey: string, tool: WrongKeyTool): void {
    const wrongKeys = this.deliveryCounters.get(resultKey)?.wrongKeys;
    if (wrongKeys) delete wrongKeys[tool];
  }

  /** The refused calls of this slot and any it replaced in the same session. */
  refusals(resultKey: string): WorkflowResultRefusals | undefined {
    const summary = this.deliverySummary(resultKey);
    return summary?.count ? summary : undefined;
  }

  private deliverySummary(resultKey: string): WorkflowResultRefusals | undefined {
    const counters = this.deliveryCounters.get(resultKey);
    if (!counters) return undefined;
    const prior = counters.priorDelivery;
    const lastReason = counters.lastRefusal ?? prior?.lastReason;
    return {
      count: Math.min((prior?.count ?? 0) + (counters.refusedCalls ?? 0), Number.MAX_SAFE_INTEGER),
      processed: Math.min(
        (prior?.processed ?? 0) + counters.validationCalls + counters.submissionCalls,
        Number.MAX_SAFE_INTEGER,
      ),
      ...(lastReason !== undefined ? { lastReason } : {}),
    };
  }

  private releaseHeld(resultKey: string): void {
    const held = this.held.get(resultKey);
    if (!held) return;
    this.held.delete(resultKey);
    this.heldBytes -= held.bytes;
  }

  /** Drops everything the service remembers about a slot that has settled. */
  private forgetDelivery(resultKey: string): void {
    this.releaseHeld(resultKey);
    this.deliveryCounters.delete(resultKey);
    this.nudgedResults.delete(resultKey);
  }

  private hold(
    resultKey: string,
    digest: string,
    result: unknown,
    bytes: number,
    completionContext: string | undefined,
  ): void {
    this.releaseHeld(resultKey);
    const now = Date.now();
    for (const [key, entry] of Array.from(this.held)) {
      if (now - entry.at > HELD_VALIDATION_TTL_MS) this.releaseHeld(key);
    }
    this.held.set(resultKey, { digest, result, bytes, completionContext, at: now });
    this.heldBytes += bytes;
    while (
      this.held.size > 0 &&
      (this.held.size > HELD_VALIDATION_MAX_ENTRIES || this.heldBytes > HELD_VALIDATION_MAX_BYTES)
    ) {
      const oldest = this.held.keys().next().value;
      if (oldest === undefined) break;
      this.releaseHeld(oldest);
    }
  }

  /**
   * The payload that last passed validation for a slot, if it is still held.
   * `ageMs` lets a supervisor notice a model that validated a result and then
   * never committed it.
   */
  heldValidation(resultKey: string): { digest: string; ageMs: number } | undefined {
    const held = this.readHeld(resultKey);
    return held ? { digest: held.digest, ageMs: Date.now() - held.at } : undefined;
  }

  private readHeld(resultKey: string, entry?: StoredWorkflowResult): HeldValidation | undefined {
    const held = this.held.get(resultKey);
    if (!held) return undefined;
    if (held.completionContext !== undefined) {
      const current = entry ?? this.readEntry(resultKey);
      if (!current || completionContext(current) !== held.completionContext) {
        this.releaseHeld(resultKey);
        return undefined;
      }
    }
    if (Date.now() - held.at > HELD_VALIDATION_TTL_MS) {
      this.releaseHeld(resultKey);
      return undefined;
    }
    return held;
  }

  /** Claims a best-effort nudge once per slot across supervisor passes. */
  claimCommitNudge(resultKey: string): boolean {
    if (!this.heldValidation(resultKey)) return false;
    if (this.nudgedResults.has(resultKey) || this.nudgedResults.size >= WORKFLOW_RESULT_MAX_ENTRIES)
      return false;
    this.nudgedResults.add(resultKey);
    return true;
  }

  private beginPending(resultKey: string, bytes: number): boolean {
    const pendingForKey = this.pendingCallsByKey.get(resultKey) ?? 0;
    if (
      this.pendingCalls >= WORKFLOW_RESULT_MAX_PENDING_CALLS ||
      pendingForKey >= WORKFLOW_RESULT_MAX_PENDING_CALLS_PER_KEY ||
      this.pendingBytes + bytes > WORKFLOW_RESULT_MAX_PENDING_BYTES
    ) {
      return false;
    }
    this.pendingCalls += 1;
    this.pendingBytes += bytes;
    this.pendingCallsByKey.set(resultKey, pendingForKey + 1);
    this.metrics.setGauge("pending_calls", this.pendingCalls);
    this.metrics.setGauge("pending_bytes", this.pendingBytes);
    return true;
  }

  private endPending(resultKey: string, bytes: number): void {
    this.pendingCalls -= 1;
    this.pendingBytes -= bytes;
    const remainingForKey = (this.pendingCallsByKey.get(resultKey) ?? 1) - 1;
    if (remainingForKey > 0) this.pendingCallsByKey.set(resultKey, remainingForKey);
    else this.pendingCallsByKey.delete(resultKey);
    this.metrics.setGauge("pending_calls", this.pendingCalls);
    this.metrics.setGauge("pending_bytes", this.pendingBytes);
  }

  /**
   * Loads the signing identity, creating it when absent. One transaction:
   * two backends starting together agree on one secret, and a valid stored
   * identity is never replaced.
   */
  async initializeCapabilityIdentity(): Promise<void> {
    if (this.capabilityIdentity) return;
    const database = this.database;
    this.capabilityIdentity = database.transaction(() => {
      // An unreadable value reads as absent. The identity contains no user
      // data and is useful only while valid: regenerating it invalidates stale
      // bearer capabilities but keeps the agent-tools server available.
      const stored = database.readStoreValueInTransaction(WORKFLOW_RESULT_TOOLS_STORE)?.value;
      if (
        validCapabilityIdentity(stored) &&
        Buffer.byteLength(JSON.stringify(stored), "utf8") <= MAX_CAPABILITY_IDENTITY_BYTES
      ) {
        return stored;
      }
      const identity: WorkflowResultCapabilityIdentity = {
        version: CAPABILITY_IDENTITY_VERSION,
        secret: randomBytes(32).toString("base64url"),
      };
      database.writeStoreInTransaction(WORKFLOW_RESULT_TOOLS_STORE, identity);
      return identity;
    });
  }

  capabilityPort(): number | undefined {
    return this.requireCapabilityIdentity().port;
  }

  async recordCapabilityPort(port: number): Promise<void> {
    if (!Number.isSafeInteger(port) || port < 1 || port > 65_535)
      throw new Error("Invalid workflow result tool port");
    const identity = { ...this.requireCapabilityIdentity(), port };
    this.database.writeStore(WORKFLOW_RESULT_TOOLS_STORE, identity);
    this.capabilityIdentity = identity;
  }

  /**
   * The bearer credential of one attempt. With `sessionId` it also carries,
   * signed, the one agent session that owns the attempt (`result-session.ts`).
   */
  capabilityToken(scope: WorkflowResultCallerScope, resultKey: string, sessionId?: string): string {
    return joinCapability(
      resultKey,
      scope,
      sessionId,
      this.signCapability(scope, resultKey, sessionId),
    );
  }

  async authenticateCapability(token: string): Promise<
    | (WorkflowResultCallerScope & {
        workflowResultKey: string;
        boundSession?: string;
      })
    | null
  > {
    if (this.pendingAuthentications >= 16) return null;
    const parts = splitCapability(token);
    if (!parts || !/^[0-9a-f-]{36}$/i.test(parts.subject)) return null;
    const { subject: resultKey, scope, sessionId, signature } = parts;
    const { environmentId, projectId } = scope;
    if (!sameSignature(signature, this.signCapability(scope, resultKey, sessionId))) return null;
    this.pendingAuthentications += 1;
    try {
      const entry = this.readEntry(resultKey);
      if (!entry || entry.environmentId !== environmentId || entry.projectId !== projectId)
        return null;
      return {
        environmentId,
        projectId,
        workflowResultKey: resultKey,
        ...(sessionId !== undefined ? { boundSession: sessionId } : {}),
      };
    } finally {
      this.pendingAuthentications -= 1;
    }
  }

  /**
   * One capability for every output slot of a graph activation (report §5.5):
   * the connection it opens lists `submit_<port>` and `validate_<port>` for
   * each slot, plus one status tool. Two to
   * {@link WORKFLOW_RESULT_MAX_ACTIVATION_SLOTS} graph output keys; a single
   * slot uses {@link capabilityToken}, which also describes `sessionId`.
   */
  activationCapabilityToken(
    scope: WorkflowResultCallerScope,
    resultKeys: readonly string[],
    sessionId?: string,
  ): string {
    if (!validActivationKeys(resultKeys))
      throw new Error("An activation capability covers 2 to 16 distinct result keys");
    return joinCapability(
      resultKeys.join(ACTIVATION_KEY_SEPARATOR),
      scope,
      sessionId,
      this.signActivationCapability(scope, resultKeys, sessionId),
    );
  }

  /**
   * Resolves an activation capability: every key must still be a graph
   * output slot of the signed environment and project. A single-key token is
   * not an activation token ({@link authenticateCapability} reads it).
   */
  async authenticateActivationCapability(token: string): Promise<
    | (WorkflowResultCallerScope & {
        workflowResultKeys: string[];
        boundSession?: string;
      })
    | null
  > {
    if (this.pendingAuthentications >= 16) return null;
    const parts = splitCapability(token);
    if (!parts) return null;
    const { scope, sessionId, signature } = parts;
    const { environmentId, projectId } = scope;
    const resultKeys = parts.subject.split(ACTIVATION_KEY_SEPARATOR);
    if (!validActivationKeys(resultKeys)) return null;
    if (!sameSignature(signature, this.signActivationCapability(scope, resultKeys, sessionId)))
      return null;
    this.pendingAuthentications += 1;
    try {
      for (const resultKey of resultKeys) {
        const entry = this.readEntry(resultKey);
        if (
          !entry ||
          entry.kind !== "graph-output" ||
          entry.environmentId !== environmentId ||
          entry.projectId !== projectId
        )
          return null;
      }
      return {
        environmentId,
        projectId,
        workflowResultKeys: resultKeys,
        ...(sessionId !== undefined ? { boundSession: sessionId } : {}),
      };
    } finally {
      this.pendingAuthentications -= 1;
    }
  }

  async prepare(input: WorkflowResultSlotInput): Promise<void> {
    const definition = workflowResultKindDefinition(input.kind);
    if (!definition.prepareSlot && input.toolName !== undefined)
      throw new Error("Only graph output slots name their own result tool");
    // Built-in kinds own their schema; a graph output slot persists its port's.
    const persisted = definition.prepareSlot?.(input) ?? {};
    const bind = (existing: StoredWorkflowResult | undefined): EntryMutation<void> => {
      if (existing) {
        const renamed = usesFormerGraphToolName(existing, input, persisted.toolName);
        if (
          existing.kind !== input.kind ||
          existing.environmentId !== input.environmentId ||
          existing.projectId !== input.projectId ||
          existing.provider !== input.provider ||
          existing.expectedStoryId !== input.expectedStoryId ||
          (existing.toolName !== persisted.toolName && !renamed) ||
          serialize(existing.schema ?? null) !== serialize(persisted.schema ?? null) ||
          (input.kind === "consolidated-review" &&
            input.schema !== undefined &&
            serialize(definition.schema({})) !== serialize(input.schema))
        ) {
          throw new Error("Workflow result key is already bound to another attempt");
        }
        const open = existing.lifecycle === "open" && !existing.receipt;
        if (renamed && open) existing.toolName = persisted.toolName;
        if (serialize(existing.context ?? null) === serialize(input.context ?? null))
          return renamed && open
            ? { result: undefined, entry: { ...existing, updatedAt: new Date().toISOString() } }
            : { result: undefined };
        if (
          !gainsConsolidationScope(existing.context, input.context) &&
          !gainsDisputedCheckFence(existing.context, input.context) &&
          !(
            existing.kind === "address-findings-result" &&
            existing.context === undefined &&
            input.context?.type === "multi-review-address-findings"
          )
        )
          throw new Error("Workflow result key is already bound to another attempt");
        // Only an open slot may adopt context from a newer backend.
        if (!open) return { result: undefined };
        existing.context = input.context;
        existing.updatedAt = new Date().toISOString();
        return { result: undefined, entry: existing };
      }
      const now = new Date().toISOString();
      const { schema: _schema, toolName: _toolName, ...identity } = input;
      const entry: StoredWorkflowResult = {
        ...identity,
        ...(persisted.schema !== undefined ? { schema: persisted.schema } : {}),
        ...(persisted.toolName !== undefined ? { toolName: persisted.toolName } : {}),
        schemaVersion: WORKFLOW_RESULT_SCHEMA_VERSION,
        lifecycle: "open",
        createdAt: now,
        updatedAt: now,
        rejectedDigests: [],
      };
      this.metrics.recordAttempt({
        provider: input.provider,
        kind: input.kind,
        transport: "tool-v1",
        schemaVersion: WORKFLOW_RESULT_SCHEMA_VERSION,
      });
      return { result: undefined, entry };
    };
    this.commit((database, index) => {
      const bound = this.mutateRow(database, index, input.resultKey, bind);
      // In the same transaction, and also when the slot was there already: a
      // slot that names this one as its heir may have been closed meanwhile.
      this.handOverRefusedEntries(
        database,
        index,
        slotsLeavingTo(index, input.resultKey),
        input.resultKey,
      );
      return bound;
    });
  }

  /**
   * Bounded delivery state for one slot, safe to project into a renderer
   * snapshot. Carries no receipt, digest, or diagnostic text.
   */
  async projection(resultKey: string): Promise<WorkflowResultSubmissionState | undefined> {
    const entry = this.readEntry(resultKey);
    if (!entry) return undefined;
    if (entry.lifecycle === "accepted") return "received";
    if (entry.lifecycle === "exhausted") return "needs-attention";
    if (entry.lifecycle !== "open") return undefined;
    if (entry.rejectedDigests.length === 0) return "preparing";
    return entry.rejectedDigests.length >= WORKFLOW_RESULT_MAX_REJECTIONS
      ? "needs-attention"
      : "correcting";
  }

  /**
   * Validate one complete candidate without consuming its correction budget or
   * changing the slot's lifecycle. Only what blocks a refused Fix report is
   * remembered ({@link rememberInvalidReport}).
   */
  async validate(
    scope: WorkflowResultCallerScope,
    resultKey: string,
    result: unknown,
  ): Promise<WorkflowResultValidation> {
    let serialized: string;
    try {
      serialized = serialize(result);
    } catch {
      this.metrics.recordPreflight("invalid_result");
      return {
        ok: false,
        error: {
          code: "invalid_result",
          nextAction: "correct",
          message: "The result must be a JSON-serializable value.",
        },
      };
    }
    const validationBytes = Buffer.byteLength(serialized, "utf8");
    if (validationBytes > WORKFLOW_RESULT_MAX_BYTES) {
      this.metrics.recordPreflight("result_too_large");
      return {
        ok: false,
        error: {
          code: "result_too_large",
          nextAction: "stop",
          message: `The result exceeds the ${WORKFLOW_RESULT_MAX_BYTES}-byte limit.`,
        },
      };
    }
    if (!this.beginPending(resultKey, validationBytes)) {
      this.metrics.recordPreflight("backpressure");
      return {
        ok: false,
        error: {
          code: "backpressure",
          nextAction: "lookup_or_resubmit",
          message: "The workflow result service is busy. Check status before retrying.",
        },
      };
    }
    let outcome: WorkflowResultPreflightOutcome = "invalid_result";
    let validEntry: StoredWorkflowResult | undefined;
    const generation = Symbol();
    try {
      // Read-only: the entry's row, never the whole store.
      const evaluate = (): WorkflowResultValidation => {
        const entry = this.readEntry(resultKey);
        if (
          !entry ||
          entry.environmentId !== scope.environmentId ||
          entry.projectId !== scope.projectId
        ) {
          outcome = "capability_denied";
          return {
            ok: false,
            error: {
              code: "capability_denied",
              nextAction: "stop",
              message: "This tool connection cannot validate that workflow result.",
            },
          };
        }
        if (entry.lifecycle !== "open") {
          outcome =
            entry.lifecycle === "exhausted" ? "correction_budget_exhausted" : "attempt_closed";
          return {
            ok: false,
            error: {
              code: outcome,
              nextAction: "stop",
              message:
                entry.lifecycle === "exhausted"
                  ? "The correction budget for this workflow result is exhausted."
                  : "This workflow result attempt is closed.",
            },
          };
        }
        const completed = completeEntryResult(entry, result);
        const sizeError = completedResultSizeError(result, completed);
        const delivery = this.counters(resultKey);
        delivery.validationCalls += 1;
        if (sizeError) {
          outcome = "result_too_large";
          delivery.lastValidation = "invalid";
          return { ok: false, error: sizeError };
        }
        const validationStartedAt = Date.now();
        let issues: WorkflowResultValidationIssue[];
        try {
          issues = validateEntryResult(entry, completed);
        } finally {
          this.metrics.recordValidationDuration(entry.kind, Date.now() - validationStartedAt);
        }
        delivery.lastValidation = issues.length > 0 ? "invalid" : "valid";
        if (issues.length > 0) {
          this.rememberInvalidReport(entry, completed);
          return {
            ok: false,
            error: {
              code: "invalid_result",
              nextAction: "correct",
              message: "The result is not valid. Correct the reported fields before submitting it.",
              issues,
            },
          };
        }
        outcome = "valid";
        validEntry = entry;
        const validatedDigest = createHash("sha256").update(serialized).digest("hex");
        this.pendingValidations.set(resultKey, generation);
        return { ok: true, valid: true, validatedDigest };
      };
      const validation = evaluate();
      if (!validation.ok || !validEntry) return validation;
      const environment = await this.environmentCheck(resultKey, validEntry, result);
      if (environment?.refusal || (environment?.issues && environment.issues.length > 0)) {
        if (this.pendingValidations.get(resultKey) === generation) {
          this.counters(resultKey).lastValidation = "invalid";
        }
        if (environment.refusal) {
          outcome = environment.refusal.code;
          return { ok: false, error: environment.refusal };
        }
        outcome = "invalid_result";
        return {
          ok: false,
          error: {
            code: "invalid_result",
            nextAction: "correct",
            message: "The result is not valid. Correct the reported fields before submitting it.",
            issues: environment.issues,
          },
        };
      }
      const refused = await this.runAcceptanceCheck(resultKey, validEntry);
      if (!refused) {
        const current = this.readEntry(resultKey);
        const validatedContext = completionContext(validEntry);
        if (current && completionContext(current) !== validatedContext) {
          outcome = "invalid_result";
          if (this.pendingValidations.get(resultKey) === generation) {
            this.counters(resultKey).lastValidation = "invalid";
          }
          return {
            ok: false,
            error: {
              code: "invalid_result",
              nextAction: "correct",
              message: "The workflow result scope changed. Validate the complete result again.",
            },
          };
        }
        // Publish only after the probe succeeds. An older completion must not
        // replace a candidate from a newer validation, even for equal digests.
        if (
          this.pendingValidations.get(resultKey) === generation &&
          current?.lifecycle === "open"
        ) {
          this.hold(
            resultKey,
            validation.validatedDigest!,
            result,
            validationBytes,
            validatedContext,
          );
        }
        return validation;
      }
      if (this.pendingValidations.get(resultKey) === generation) {
        this.counters(resultKey).lastValidation = "invalid";
      }
      outcome = refused.code;
      return { ok: false, error: refused };
    } catch (error) {
      outcome = "storage_unavailable";
      throw error;
    } finally {
      if (this.pendingValidations.get(resultKey) === generation) {
        this.pendingValidations.delete(resultKey);
      }
      this.metrics.recordPreflight(outcome);
      this.endPending(resultKey, validationBytes);
    }
  }

  /**
   * Adds a workflow's environment precondition for one result kind.
   *
   * The contract only sees the payload. A workflow that certifies a result
   * against its environment (verification must leave the worktree as it found
   * it) would otherwise learn of a violation only after the turn ended, when the
   * model can no longer repair it. Running the same check here lets the model
   * fix the environment and retry inside its turn.
   *
   * Advisory: a refusal spends no correction budget, a check that throws lets
   * the result through, and the workflow still applies its own check when it
   * reads the accepted result.
   *
   * Checks accumulate per kind and run in registration order; the first
   * refusal wins. Each check skips attempts it does not own (see
   * {@link WorkflowResultAcceptanceCheck}). Returns a function that removes
   * this registration.
   */
  addAcceptanceCheck(kind: WorkflowResultKind, check: WorkflowResultAcceptanceCheck): () => void {
    return this.registry.addAcceptanceCheck(kind, check);
  }

  /**
   * Installs the runtime's environment access for validators that need it
   * (`workspace-commit`, `file-list-paths`; see the registry). Returns a
   * function that removes it. Without one, a slot that needs it is refused
   * rather than accepted unchecked.
   */
  setEnvironmentValidator(validator: WorkflowResultEnvironmentValidator): () => void {
    return this.registry.setEnvironmentValidator(validator);
  }

  private async runAcceptanceCheck(
    resultKey: string,
    entry: StoredWorkflowResult,
  ): Promise<WorkflowResultError | null> {
    const checks = this.registry.checksFor(entry.kind);
    if (checks.length === 0) return null;
    const attempt: WorkflowResultAttempt = {
      resultKey,
      kind: entry.kind,
      environmentId: entry.environmentId,
      projectId: entry.projectId,
    };
    // A copy: a check may unregister itself (or another) while it runs.
    for (const check of checks) {
      try {
        const refusal = await check(attempt);
        if (refusal) return refusal;
      } catch {
        // One owner's broken check must not decide another owner's attempt.
      }
    }
    return null;
  }

  /**
   * Runs the slot's environment validator on a value that passed every pure
   * check. Issues are ordinary validation issues; an environment that cannot
   * be observed (or no installed hook) is a refusal that spends no correction,
   * because an unchecked value must never be accepted.
   */
  private async environmentCheck(
    resultKey: string,
    entry: StoredWorkflowResult,
    value: unknown,
  ): Promise<
    | { issues: WorkflowResultValidationIssue[]; refusal?: undefined }
    | { refusal: WorkflowResultError; issues?: undefined }
    | null
  > {
    const validator = workflowResultKindDefinition(entry.kind).environmentValidator?.(entry);
    if (!validator) return null;
    const unavailable = environmentUnavailable();
    const hook = this.registry.environmentHook();
    if (!hook) return { refusal: unavailable };
    try {
      const issues = await hook({
        attempt: {
          resultKey,
          kind: entry.kind,
          environmentId: entry.environmentId,
          projectId: entry.projectId,
        },
        validator,
        value,
      });
      return { issues: issues.slice(0, WORKFLOW_RESULT_ISSUE_LIMIT) };
    } catch {
      return { refusal: unavailable };
    }
  }

  /**
   * The environment check for a submission, run before its transaction (the
   * hook is asynchronous). Null when the slot needs none, or when the
   * transaction will refuse the value anyway; otherwise the outcome, tagged
   * with the digest it judged so the transaction applies it only to that
   * exact payload.
   */
  private async submissionEnvironmentCheck(
    scope: WorkflowResultCallerScope,
    resultKey: string,
    result: unknown,
    validatedDigest: string | undefined,
    digest: string,
  ): Promise<
    | ({ digest: string } & (
        | { issues: WorkflowResultValidationIssue[]; refusal?: undefined }
        | { refusal: WorkflowResultError; issues?: undefined }
      ))
    | null
  > {
    const entry = this.readEntry(resultKey);
    if (
      !entry ||
      entry.environmentId !== scope.environmentId ||
      entry.projectId !== scope.projectId ||
      entry.lifecycle !== "open" ||
      entry.receipt ||
      !workflowResultKindDefinition(entry.kind).environmentValidator?.(entry)
    ) {
      return null;
    }
    let candidate = result;
    if (validatedDigest !== undefined) {
      const held = this.readHeld(resultKey, entry);
      if (!held || held.digest !== validatedDigest) return null;
      candidate = held.result;
    }
    if (validateEntryResult(entry, candidate).length > 0) return null;
    const outcome = await this.environmentCheck(resultKey, entry, candidate);
    return outcome ? { digest, ...outcome } : null;
  }

  /**
   * The acceptance check for a submission that could still be accepted. A key
   * from another scope, a closed slot or one that already holds a receipt is
   * left to the submission's own rules, so a duplicate still deduplicates.
   */
  private async submissionRefusal(
    scope: WorkflowResultCallerScope,
    resultKey: string,
  ): Promise<WorkflowResultError | null> {
    if (!this.registry.hasAcceptanceChecks()) return null;
    const entry = this.readEntry(resultKey);
    if (
      !entry ||
      entry.environmentId !== scope.environmentId ||
      entry.projectId !== scope.projectId ||
      entry.lifecycle !== "open" ||
      entry.receipt
    ) {
      return null;
    }
    return this.runAcceptanceCheck(resultKey, entry);
  }

  /**
   * Observes durable acceptances, after the commit, so a workflow supervisor
   * can wake the waiting workflow instead of finding the result on its next
   * poll. A listener must not throw; one that does is isolated.
   */
  onAccepted(listener: (event: WorkflowResultAcceptance) => void): () => void {
    this.acceptanceListeners.add(listener);
    return () => this.acceptanceListeners.delete(listener);
  }

  async submit(
    scope: WorkflowResultCallerScope,
    resultKey: string,
    result: unknown,
  ): Promise<WorkflowResultSubmission> {
    return this.deliver(scope, resultKey, result);
  }

  private async deliver(
    scope: WorkflowResultCallerScope,
    resultKey: string,
    result: unknown,
    validatedDigest?: string,
  ): Promise<WorkflowResultSubmission> {
    const submission = await this.submitOnce(scope, resultKey, result, validatedDigest);
    if (submission.ok && !submission.duplicate) {
      for (const listener of Array.from(this.acceptanceListeners)) {
        try {
          listener({
            resultKey,
            environmentId: scope.environmentId,
            kind: submission.receipt.kind,
          });
        } catch {
          // Waking is an optimization; the workflow still polls the result.
        }
      }
    }
    return submission;
  }

  /**
   * Commits the payload that last passed validation, identified by digest.
   *
   * It is an ordinary submission of that exact payload, so every acceptance
   * rule (lifecycle, budget, duplicate and conflict handling) still applies.
   * Only the transport differs: the model names the payload instead of
   * re-emitting it.
   */
  async submitValidated(
    scope: WorkflowResultCallerScope,
    resultKey: string,
    validatedDigest: string,
  ): Promise<WorkflowResultSubmission> {
    return this.deliver(scope, resultKey, undefined, validatedDigest);
  }

  private async submitOnce(
    scope: WorkflowResultCallerScope,
    resultKey: string,
    result: unknown,
    validatedDigest?: string,
  ): Promise<WorkflowResultSubmission> {
    let serialized: string;
    let resultDigest: string;
    try {
      serialized = validatedDigest === undefined ? serialize(result) : "";
      resultDigest = validatedDigest ?? createHash("sha256").update(serialized).digest("hex");
    } catch {
      return {
        ok: false,
        error: {
          code: "invalid_result",
          nextAction: "correct",
          message: "The result must be a JSON-serializable value.",
        },
      };
    }
    const submissionBytes = Buffer.byteLength(serialized, "utf8");
    if (submissionBytes > WORKFLOW_RESULT_MAX_BYTES) {
      return {
        ok: false,
        error: {
          code: "result_too_large",
          nextAction: "stop",
          message: `The result exceeds the ${WORKFLOW_RESULT_MAX_BYTES}-byte limit.`,
        },
      };
    }
    if (!this.beginPending(resultKey, submissionBytes)) {
      return {
        ok: false,
        error: {
          code: "backpressure",
          nextAction: "lookup_or_resubmit",
          message: "The workflow result service is busy. Check status before retrying.",
        },
      };
    }
    try {
      const refused = await this.submissionRefusal(scope, resultKey);
      const environment = refused
        ? null
        : await this.submissionEnvironmentCheck(
            scope,
            resultKey,
            result,
            validatedDigest,
            resultDigest,
          );
      return this.mutateEntry<WorkflowResultSubmission>(
        resultKey,
        (entry) => {
          if (
            !entry ||
            entry.environmentId !== scope.environmentId ||
            entry.projectId !== scope.projectId
          ) {
            return {
              result: {
                ok: false,
                error: {
                  code: "capability_denied",
                  nextAction: "stop",
                  message: "This tool connection cannot submit that workflow result.",
                },
              } satisfies WorkflowResultSubmission,
            };
          }
          this.counters(resultKey).submissionCalls += 1;
          if (
            entry.lifecycle === "cancelled" ||
            entry.lifecycle === "superseded" ||
            entry.lifecycle === "exhausted"
          ) {
            const exhausted = entry.lifecycle === "exhausted";
            this.metrics.recordSubmission({
              provider: entry.provider,
              kind: entry.kind,
              outcome: "rejected",
              code: exhausted ? "correction_budget_exhausted" : "attempt_closed",
            });
            return {
              result: {
                ok: false,
                error: {
                  code: exhausted ? "correction_budget_exhausted" : "attempt_closed",
                  nextAction: "stop",
                  message: exhausted
                    ? "The correction budget for this workflow result is exhausted."
                    : "This workflow result attempt is closed.",
                },
              } satisfies WorkflowResultSubmission,
            };
          }
          if (entry.receipt) {
            if (entry.digest !== resultDigest) {
              this.metrics.recordSubmission({
                provider: entry.provider,
                kind: entry.kind,
                outcome: "conflict",
                code: "submission_conflict",
              });
              return {
                result: {
                  ok: false,
                  error: {
                    code: "submission_conflict",
                    nextAction: "stop",
                    message: "A different result was already accepted for this key.",
                  },
                } satisfies WorkflowResultSubmission,
              };
            }
            this.metrics.recordSubmission({
              provider: entry.provider,
              kind: entry.kind,
              outcome: "duplicate",
            });
            return {
              result: {
                ok: true,
                receipt: entry.receipt,
                lifecycle: entry.lifecycle,
                duplicate: true,
              } satisfies WorkflowResultSubmission,
            };
          }
          if (entry.lifecycle !== "open") {
            this.metrics.recordSubmission({
              provider: entry.provider,
              kind: entry.kind,
              outcome: "rejected",
              code: "attempt_closed",
            });
            return {
              result: {
                ok: false,
                error: {
                  code: "attempt_closed",
                  nextAction: "stop",
                  message: "This workflow result attempt is closed.",
                },
              } satisfies WorkflowResultSubmission,
            };
          }
          // The probe awaited outside this transaction. Re-read lifecycle and
          // receipt first so an overlapping acceptance or closure wins.
          if (refused) {
            this.metrics.recordSubmission({
              provider: entry.provider,
              kind: entry.kind,
              outcome: "rejected",
              code: refused.code,
            });
            return { result: { ok: false, error: refused } };
          }
          if (validatedDigest !== undefined) {
            const held = this.readHeld(resultKey, entry);
            if (!held || held.digest !== validatedDigest) {
              return {
                result: {
                  ok: false,
                  error: {
                    code: "invalid_result",
                    nextAction: "correct",
                    message:
                      "No validated result with that digest is held. Validate the complete result again, or submit it in full.",
                    issues: [
                      {
                        path: "$.validatedDigest",
                        code: "unknown_validation",
                        message: "The digest does not match a held validated result.",
                      },
                    ],
                  },
                } satisfies WorkflowResultSubmission,
              };
            }
            result = held.result;
          }
          // Stored as validated: with the fields the backend owns filled in.
          // The digest stays the submitted value's, so a resend of the same
          // submission is still a duplicate.
          const completed = completeEntryResult(entry, result);
          const sizeError = completedResultSizeError(result, completed);
          if (sizeError) {
            this.metrics.recordSubmission({
              provider: entry.provider,
              kind: entry.kind,
              outcome: "rejected",
              code: sizeError.code,
            });
            return { result: { ok: false, error: sizeError } };
          }
          if (!entry.firstSubmissionAt) entry.firstSubmissionAt = new Date().toISOString();
          const validationStartedAt = Date.now();
          let issues = validateEntryResult(entry, completed);
          this.metrics.recordValidationDuration(entry.kind, Date.now() - validationStartedAt);
          if (
            issues.length === 0 &&
            workflowResultKindDefinition(entry.kind).environmentValidator?.(entry)
          ) {
            // Never accept a value its environment check did not judge.
            if (!environment || environment.digest !== resultDigest || environment.refusal) {
              const refusal = environment?.refusal ?? environmentUnavailable();
              this.metrics.recordSubmission({
                provider: entry.provider,
                kind: entry.kind,
                outcome: "rejected",
                code: refusal.code,
              });
              return { result: { ok: false, error: refusal } };
            }
            issues = environment.issues;
          }
          if (issues.length > 0) {
            // A repeated delivery of the same invalid payload is one correction,
            // not two, so the budget and the metric both key on the digest.
            const distinctCorrection = !entry.rejectedDigests.includes(resultDigest);
            rememberRefusedEntries(entry, completed);
            if (distinctCorrection) {
              entry.rejectedDigests.push(resultDigest);
              this.metrics.recordCorrection({ provider: entry.provider, kind: entry.kind });
            }
            entry.rejectedDigests = entry.rejectedDigests.slice(-WORKFLOW_RESULT_MAX_REJECTIONS);
            entry.updatedAt = new Date().toISOString();
            if (entry.rejectedDigests.length >= WORKFLOW_RESULT_MAX_REJECTIONS) {
              entry.lifecycle = "exhausted";
              this.metrics.recordSubmission({
                provider: entry.provider,
                kind: entry.kind,
                outcome: "rejected",
                code: "correction_budget_exhausted",
              });
              return {
                result: {
                  ok: false,
                  error: {
                    code: "correction_budget_exhausted",
                    nextAction: "stop",
                    message: "The result is still invalid after the allowed correction attempts.",
                    issues,
                  },
                } satisfies WorkflowResultSubmission,
                entry,
              };
            }
            this.metrics.recordSubmission({
              provider: entry.provider,
              kind: entry.kind,
              outcome: "rejected",
              code: "invalid_result",
            });
            return {
              result: {
                ok: false,
                error: {
                  code: "invalid_result",
                  nextAction: "correct",
                  message:
                    "The result was not accepted. Correct the reported fields and submit again.",
                  issues,
                },
              } satisfies WorkflowResultSubmission,
              entry,
            };
          }
          const acceptedAt = new Date().toISOString();
          const receipt: WorkflowResultReceipt = {
            version: 1,
            resultKey,
            receiptId: randomUUID(),
            kind: entry.kind,
            schemaVersion: entry.schemaVersion,
            acceptedAt,
          };
          entry.lifecycle = "accepted";
          entry.result = withDroppedEntries(entry, completed);
          // What it accounts for is settled; a slot that replaces this one
          // before the result is read still owes the rest.
          const dropped = droppedEntries(completed, entry.refusedEntries ?? []);
          entry.refusedEntries = dropped.length > 0 ? dropped : undefined;
          entry.digest = resultDigest;
          entry.receipt = receipt;
          entry.updatedAt = acceptedAt;
          this.metrics.recordSubmission({
            provider: entry.provider,
            kind: entry.kind,
            outcome: "accepted",
          });
          this.metrics.recordAcceptanceLatency(
            entry.kind,
            Date.parse(acceptedAt) - Date.parse(entry.firstSubmissionAt ?? acceptedAt),
          );
          return {
            result: { ok: true, receipt, lifecycle: entry.lifecycle, duplicate: false },
            entry,
          };
        },
        {
          afterCommit: (submission) => {
            if (
              submission.ok ||
              submission.error.code === "attempt_closed" ||
              submission.error.code === "correction_budget_exhausted"
            ) {
              this.forgetDelivery(resultKey);
            }
          },
        },
      );
    } finally {
      this.endPending(resultKey, submissionBytes);
    }
  }

  async status(
    scope: WorkflowResultCallerScope,
    resultKey: string,
  ): Promise<WorkflowResultStatus | null> {
    const entry = this.readEntry(resultKey);
    if (
      !entry ||
      entry.environmentId !== scope.environmentId ||
      entry.projectId !== scope.projectId
    )
      return null;
    const delivery = entry.lifecycle === "open" ? this.deliveryOf(resultKey, entry) : undefined;
    return {
      resultKey,
      lifecycle: entry.lifecycle,
      completion:
        entry.lifecycle === "consumed"
          ? "completed"
          : entry.lifecycle === "cancelled" ||
              entry.lifecycle === "superseded" ||
              entry.lifecycle === "exhausted"
            ? "blocked"
            : "pending",
      ...(entry.receipt ? { receipt: entry.receipt } : {}),
      ...(delivery ? { delivery } : {}),
    };
  }

  /**
   * Completed validation/submission work for an open slot, with delivery guidance.
   */
  private deliveryOf(resultKey: string, entry: StoredWorkflowResult): WorkflowResultDelivery {
    const counters = this.deliveryCounters.get(resultKey);
    const held = this.heldValidation(resultKey);
    const validationCalls = counters?.validationCalls ?? 0;
    const submissionCalls = counters?.submissionCalls ?? 0;
    const refusedCalls = counters?.refusedCalls ?? 0;
    let hint: string | undefined;
    if (held) {
      hint = `A validated result is held. Commit it by calling ${workflowResultKindDefinition(entry.kind).toolName(entry)} with ${usesSessionBoundResults(entry.provider) ? "" : "this resultKey and "}validatedDigest; do not re-send the result.`;
    } else if (validationCalls === 0 && submissionCalls === 0 && refusedCalls > 0) {
      hint = `${refusedCalls} call${refusedCalls === 1 ? " was" : "s were"} refused before processing because the arguments did not pass the tool's input check. The newest refusal said: ${counters?.lastRefusal ?? "(no reason recorded)"} Correct exactly that; sending the same arguments again is refused the same way.`;
    } else if (validationCalls === 0 && submissionCalls === 0) {
      hint =
        "No validation or submission has been processed for this resultKey. Calls may have been rejected by the client or by service size or capacity limits before processing. Check the actual call error before retrying.";
    } else if (counters?.lastValidation === "invalid") {
      hint = "The last validation reported problems. Correct them and validate again.";
    }
    return {
      validationCalls,
      submissionCalls,
      ...(refusedCalls > 0 ? { refusedCalls } : {}),
      ...(counters?.lastValidation ? { lastValidation: counters.lastValidation } : {}),
      ...(held ? { validatedDigest: held.digest } : {}),
      ...(hint ? { hint } : {}),
    };
  }

  async structured<T>(resultKey: string): Promise<StructuredOutputResult<T> | null> {
    const entry = this.readEntry(resultKey);
    if (!entry?.receipt || entry.lifecycle !== "accepted" || entry.result === undefined)
      return null;
    return {
      ok: true,
      provider: entry.provider,
      requestId: resultKey,
      value: entry.result as T,
    };
  }

  async registered(resultKey: string): Promise<boolean> {
    return this.readEntry(resultKey) !== undefined;
  }

  async lookup<T>(
    resultKey: string,
  ): Promise<{ registered: boolean; result: StructuredOutputResult<T> | null }> {
    const entry = this.readEntry(resultKey);
    return {
      registered: entry !== undefined,
      result:
        entry?.receipt && entry.lifecycle === "accepted" && entry.result !== undefined
          ? {
              ok: true,
              provider: entry.provider,
              requestId: resultKey,
              value: entry.result as T,
            }
          : null,
    };
  }

  /**
   * The kind and provider a key is bound to, for the caller's scope. A graph
   * output slot also returns what its tools are built from: the port's
   * schema, tool name and context (`slot`).
   */
  async binding(
    scope: WorkflowResultCallerScope,
    resultKey: string,
  ): Promise<{
    kind: StoredWorkflowResult["kind"];
    provider: StoredWorkflowResult["provider"];
    slot?: WorkflowResultSlotView;
  } | null> {
    const entry = this.readEntry(resultKey);
    if (
      !entry ||
      entry.environmentId !== scope.environmentId ||
      entry.projectId !== scope.projectId
    ) {
      return null;
    }
    // A consolidation slot with merged scope omits those lists from its published schema.
    if (entry.context?.type === "consolidated-review" && entry.context.scope) {
      return { kind: entry.kind, provider: entry.provider, slot: { context: entry.context } };
    }
    if (entry.kind !== "graph-output") return { kind: entry.kind, provider: entry.provider };
    return {
      kind: entry.kind,
      provider: entry.provider,
      slot: {
        ...(entry.schema !== undefined ? { schema: entry.schema } : {}),
        ...(entry.toolName !== undefined ? { toolName: entry.toolName } : {}),
        ...(entry.context?.type === "graph-output" ? { context: entry.context } : {}),
      },
    };
  }

  /** A background operation may publish only while its result slot is open. */
  holdOpenResult(
    scope: WorkflowResultCallerScope,
    resultKey: string,
  ): {
    signal: AbortSignal;
    publish(write: () => Promise<void>): Promise<void>;
    release(): void;
  } | null {
    const isOpen = () => {
      const entry = this.readEntry(resultKey);
      return (
        entry?.lifecycle === "open" &&
        entry.projectId === scope.projectId &&
        entry.environmentId === scope.environmentId
      );
    };
    if (!isOpen()) return null;
    let work = this.openWork.get(resultKey);
    if (!work) {
      work = { controller: new AbortController(), users: 0, publications: new Set() };
      this.openWork.set(resultKey, work);
    }
    if (work.users >= 8) throw new Error("Too many concurrent operations for this attempt.");
    const active = work;
    active.users += 1;
    const signal = active.controller.signal;
    return {
      signal,
      publish: async (write) => {
        signal.throwIfAborted();
        if (!isOpen()) throw new Error("This workflow attempt is no longer open.");
        const publication = write();
        active.publications.add(publication);
        try {
          await publication;
        } finally {
          active.publications.delete(publication);
        }
      },
      release: () => {
        active.users -= 1;
        if (active.users === 0 && this.openWork.get(resultKey) === active)
          this.openWork.delete(resultKey);
      },
    };
  }

  async consume(resultKey: string): Promise<void> {
    this.mutateEntry<void>(
      resultKey,
      (entry) => {
        if (!entry || entry.lifecycle === "consumed") return { result: undefined };
        if (entry.lifecycle !== "accepted") throw new Error("Workflow result is not accepted");
        const consumedAt = new Date().toISOString();
        entry.lifecycle = "consumed";
        entry.result = undefined;
        entry.context = undefined;
        entry.schema = undefined;
        entry.expectedStoryId = undefined;
        entry.rejectedDigests = [];
        entry.firstSubmissionAt = undefined;
        entry.refusedEntries = undefined;
        entry.updatedAt = consumedAt;
        this.metrics.recordConsumptionLatency(
          entry.kind,
          Date.parse(consumedAt) - Date.parse(entry.receipt?.acceptedAt ?? consumedAt),
        );
        // The overwritten row held the payload.
        return { result: undefined, entry, removesContent: true };
      },
      { afterCommit: () => this.forgetDelivery(resultKey) },
    );
  }

  /**
   * Environment deletion. Pruning only reclaims settled slots, so an open slot
   * whose environment is gone would otherwise count against the active-entry
   * limit forever. Returns the number of slots removed.
   */
  async deleteByEnvironment(environmentId: string): Promise<number> {
    const removedKeys: string[] = [];
    const publications: Promise<void>[] = [];
    const count = this.commit(
      (database, index) => {
        for (const [resultKey, entry] of index.entries) {
          if (entry.environmentId === environmentId) removedKeys.push(resultKey);
        }
        for (const resultKey of removedKeys) this.removeEntry(database, index, resultKey);
        return { result: removedKeys.length, removesContent: removedKeys.length > 0 };
      },
      {
        afterCommit: () => {
          for (const resultKey of removedKeys) {
            const work = this.openWork.get(resultKey);
            if (work) {
              work.controller.abort();
              publications.push(...work.publications);
            }
            this.forgetDelivery(resultKey);
          }
        },
      },
    );
    await Promise.allSettled(publications);
    return count;
  }

  /**
   * Retires a slot. A same-session follow-up can inherit its bounded delivery
   * summary under its fresh key, even before that key is prepared.
   */
  async close(
    resultKey: string,
    lifecycle: "cancelled" | "superseded",
    successorResultKey?: string,
  ): Promise<void> {
    const work = this.openWork.get(resultKey);
    this.commit(
      (database, index) => {
        const closed = this.mutateRow<void>(database, index, resultKey, (entry) => {
          if (!entry || entry.lifecycle === "consumed") return { result: undefined };
          // A slot closed while still open was never submitted to. That is the
          // signal for a worker that finished without calling its tool, which is
          // what the missing-submission counter exists to surface.
          if (entry.lifecycle === "open" && !entry.firstSubmissionAt) {
            this.metrics.recordMissingSubmission({
              provider: entry.provider,
              kind: entry.kind,
              reason: lifecycle,
            });
          }
          entry.lifecycle = lifecycle;
          entry.result = undefined;
          entry.context = undefined;
          entry.schema = undefined;
          entry.expectedStoryId = undefined;
          entry.rejectedDigests = [];
          entry.firstSubmissionAt = undefined;
          if (lifecycle === "cancelled") entry.refusedEntries = undefined;
          entry.updatedAt = new Date().toISOString();
          // The overwritten row may have held an accepted payload or context.
          return { result: undefined, entry, removesContent: true };
        });
        // With the retirement, so no crash or other connection comes between them.
        if (lifecycle === "superseded" && successorResultKey)
          this.linkSuccessor(database, index, resultKey, successorResultKey);
        return closed;
      },
      {
        afterCommit: () => {
          work?.controller.abort();
          const summary =
            lifecycle === "superseded" && successorResultKey
              ? this.deliverySummary(resultKey)
              : undefined;
          this.forgetDelivery(resultKey);
          if (successorResultKey && summary && (summary.count || summary.processed)) {
            this.counters(successorResultKey).priorDelivery = summary;
          }
        },
      },
    );
    // Wait for already-started writes before returning from the close request.
    if (work) await Promise.allSettled(work.publications);
  }

  /**
   * Hands a superseded slot's refused entries to the slot that replaces it in
   * the same session, so ending a turn after a refusal does not lose them. The
   * successor may not be prepared yet; then the old row names it as its heir.
   * Does nothing for a slot that is still live or has none.
   */
  carryRefusedEntries(resultKey: string, successorResultKey: string): void {
    this.commit((database, index) => {
      this.linkSuccessor(database, index, resultKey, successorResultKey);
      return { result: undefined };
    });
  }

  private linkSuccessor(
    database: StorageDatabase,
    index: EntryIndex,
    resultKey: string,
    successorResultKey: string,
  ): void {
    const previous = this.readEntry(resultKey);
    if (previous && previous.lifecycle !== "superseded") return;
    // A slot replaced before it was prepared has no row: what older slots left
    // to it goes on to its successor.
    const sources = slotsLeavingTo(index, resultKey);
    if (previous?.refusedEntries) sources.push(resultKey);
    this.handOverRefusedEntries(database, index, sources, successorResultKey);
  }

  /**
   * Moves the refused entries of `sources` to `heirKey`, or names it as their
   * heir while it is not prepared. An entry moves once: one that the heir has
   * settled since does not come back.
   */
  private handOverRefusedEntries(
    database: StorageDatabase,
    index: EntryIndex,
    sources: readonly string[],
    heirKey: string,
  ): void {
    if (sources.length === 0) return;
    const heir = this.readEntry(heirKey);
    // An heir that already reported has nothing left to compare.
    if (heir && heir.lifecycle !== "open") return;
    let handed: RefusedReportEntry[] = [];
    for (const source of sources) {
      this.mutateRow<void>(database, index, source, (entry) => {
        if (!entry?.refusedEntries) return { result: undefined };
        if (heir) {
          handed = mergeRefusedEntries(handed, entry.refusedEntries);
          entry.refusedEntries = undefined;
          entry.refusedEntriesHeir = undefined;
        } else entry.refusedEntriesHeir = heirKey;
        return { result: undefined, entry };
      });
    }
    if (handed.length === 0) return;
    this.mutateRow<void>(database, index, heirKey, (entry) => {
      if (!entry) return { result: undefined };
      entry.refusedEntries = mergeRefusedEntries(handed, entry.refusedEntries ?? []);
      return { result: undefined, entry };
    });
  }

  /**
   * Remembers what blocks a refused Fix report of a turn on the provider's
   * structured output. Such a turn has no slot, so its owner keeps one closed
   * row under a key of its own, which a restart before the repair turn leaves
   * in place. Deleting the environment removes it, and so does
   * {@link forgetRefusedReport}.
   */
  rememberRefusedReport(
    resultKey: string,
    owner: Pick<WorkflowResultSlotInput, "kind" | "environmentId" | "projectId" | "provider">,
    refused: unknown,
    policy: FixReportPolicy,
  ): void {
    this.mutateEntry<void>(resultKey, (existing) => {
      const before = existing?.refusedEntries ?? [];
      const after = collectRefusedEntries(before, refused, policy);
      if (serialize(before) === serialize(after)) return { result: undefined };
      const now = new Date().toISOString();
      const entry: StoredWorkflowResult = existing ?? {
        ...owner,
        resultKey,
        schemaVersion: WORKFLOW_RESULT_SCHEMA_VERSION,
        lifecycle: "superseded",
        createdAt: now,
        updatedAt: now,
        rejectedDigests: [],
      };
      entry.refusedEntries = after.length > 0 ? after : undefined;
      entry.updatedAt = now;
      return { result: undefined, entry };
    });
  }

  /** What {@link rememberRefusedReport} keeps under a key. */
  refusedReportEntries(resultKey: string): readonly RefusedReportEntry[] {
    return this.readEntry(resultKey)?.refusedEntries ?? [];
  }

  /** Call once the accepted report, with what it dropped, is stored. */
  forgetRefusedReport(resultKey: string): void {
    if (!this.readEntry(resultKey)) return;
    this.commit((database, index) => {
      this.removeEntry(database, index, resultKey);
      return { result: undefined, removesContent: true };
    });
  }

  /**
   * Remembers what a failed preflight listed: an agent that validates first and
   * then drops an entry was refused all the same. Writes only when there is
   * something new, and never changes the slot's lifecycle or its budget.
   */
  private rememberInvalidReport(seen: StoredWorkflowResult, refused: unknown): void {
    if (!rememberRefusedEntries(seen, refused)) return;
    this.mutateEntry<void>(seen.resultKey, (entry) =>
      entry?.lifecycle === "open" && rememberRefusedEntries(entry, refused)
        ? { result: undefined, entry }
        : { result: undefined },
    );
  }

  /**
   * Records a reporting-only continuation for an attempt that already closed.
   * Kept on the service so the counter shares the metrics table with delivery.
   */
  recordReportingOnlyContinuation(
    provider: StructuredOutputProvider,
    kind: WorkflowResultKind,
  ): void {
    this.metrics.recordReportingOnlyContinuation({ provider, kind });
  }

  /**
   * The entry stored under `resultKey`, read from its row alone (supervisors
   * poll these reads). An invalid envelope or entry throws "invalid store", as
   * the whole-file read did: corruption is never mistaken for an absent slot.
   */
  private readEntry(resultKey: string): StoredWorkflowResult | undefined {
    const database = this.database;
    try {
      if (!checkEnvelope(database)) return undefined;
      const value = database.readStoreRow(WORKFLOW_RESULTS_STORE, resultKey, ENTRIES);
      if (value === undefined) return undefined;
      if (!validStoredEntry(resultKey, value)) throw invalidStore();
      return value;
    } catch (error) {
      if (error instanceof StoreCorruptError || error instanceof SyntaxError) throw invalidStore();
      throw error;
    }
  }

  /**
   * The entry index at the committed revision, or `null` when the store does
   * not exist. Rebuilt (parsing and revalidating every entry) only when the
   * revision moved since this service last committed: on first use and after
   * another backend's write.
   */
  private currentIndex(database: StorageDatabase): EntryIndex | null {
    const revision = database.storeRevision(WORKFLOW_RESULTS_STORE);
    if (revision === null) return null;
    if (this.index?.revision === revision) {
      // Reuses entries decoded at this revision: a stat, not a read.
      recurringWorkMetrics.work("storage-stat");
      return this.index;
    }
    this.index = null;
    const startedAt = Date.now();
    let snapshot: { value: unknown; revision: number } | null;
    try {
      if (!checkEnvelope(database)) return null;
      snapshot = database.readStore(WORKFLOW_RESULTS_STORE);
    } catch (error) {
      if (error instanceof StoreCorruptError) throw invalidStore();
      throw error;
    }
    if (!snapshot) return null;
    const entries = (snapshot.value as { entries?: unknown }).entries;
    if (!entries || typeof entries !== "object" || Array.isArray(entries)) throw invalidStore();
    const sizes = new Map(
      (database.storeRowStats(WORKFLOW_RESULTS_STORE, ENTRIES) ?? []).map((row) => [
        row.key,
        row.bytes,
      ]),
    );
    const index: EntryIndex = { revision: snapshot.revision, entries: new Map(), bytes: 0 };
    for (const [key, entry] of Object.entries(entries as Record<string, unknown>)) {
      if (!validStoredEntry(key, entry)) throw invalidStore();
      const bytes = sizes.get(key) ?? Buffer.byteLength(JSON.stringify(entry), "utf8");
      index.entries.set(key, indexedEntry(entry, bytes));
      index.bytes += bytes;
    }
    this.metrics.recordStorageDuration("load", Date.now() - startedAt);
    this.index = index;
    this.publishGauges(index);
    return index;
  }

  /** {@link currentIndex} inside the write transaction, creating the store when absent. */
  private indexInTransaction(database: StorageDatabase): EntryIndex {
    const index = this.currentIndex(database);
    if (index) return index;
    database.writeStoreInTransaction(WORKFLOW_RESULTS_STORE, {
      version: WORKFLOW_RESULT_STORE_VERSION,
      entries: {},
    });
    const created: EntryIndex = {
      revision: database.storeRevision(WORKFLOW_RESULTS_STORE)!,
      entries: new Map(),
      bytes: 0,
    };
    this.index = created;
    return created;
  }

  /**
   * Runs one mutation as one synchronous IMMEDIATE transaction, with the
   * store's bounds enforced inside it. `afterCommit` runs only once the
   * commit returned, so in-memory delivery state never reflects a write that
   * rolled back. Content removed by the mutation is scrubbed from the
   * database files after the commit.
   */
  private commit<T>(
    operation: (
      database: StorageDatabase,
      index: EntryIndex,
    ) => { result: T; removesContent?: boolean },
    options: { afterCommit?: (result: T) => void } = {},
  ): T {
    const database = this.database;
    // Revalidate, and after another backend's commit rebuild, before taking
    // the write lock; the transaction rebuilds again only if it raced.
    this.currentIndex(database);
    const startedAt = Date.now();
    let outcome: { result: T; removesContent: boolean };
    try {
      outcome = database.transaction(() => {
        const index = this.indexInTransaction(database);
        const { result, removesContent = false } = operation(database, index);
        const pruned = this.enforceBounds(database, index);
        index.revision = database.storeRevision(WORKFLOW_RESULTS_STORE)!;
        return { result, removesContent: removesContent || pruned };
      });
    } catch (error) {
      // The index may describe writes that rolled back.
      this.index = null;
      throw error;
    }
    this.metrics.recordStorageDuration("save", Date.now() - startedAt);
    if (this.index) this.publishGauges(this.index);
    if (outcome.removesContent) database.scrubDeletedContent();
    options.afterCommit?.(outcome.result);
    return outcome.result;
  }

  /**
   * Reads, changes and writes ONE entry's row (O(entry), not O(store)).
   * `operation` gets a private copy of the entry (`undefined` when absent)
   * and returns the entry to persist, if any. A stored entry that fails
   * validation throws "invalid store" instead of being replaced.
   */
  private mutateEntry<T>(
    resultKey: string,
    operation: (entry: StoredWorkflowResult | undefined) => EntryMutation<T>,
    options: { afterCommit?: (result: T) => void } = {},
  ): T {
    let settled = false;
    return this.commit(
      (database, index) =>
        this.mutateRow(database, index, resultKey, (current) => {
          const outcome = operation(current);
          if (outcome.entry !== undefined) settled = outcome.entry.lifecycle !== "open";
          return outcome;
        }),
      {
        afterCommit: (result) => {
          if (settled) this.openWork.get(resultKey)?.controller.abort();
          options.afterCommit?.(result);
        },
      },
    );
  }

  /** {@link mutateEntry} inside a transaction that changes more than one row. */
  private mutateRow<T>(
    database: StorageDatabase,
    index: EntryIndex,
    resultKey: string,
    operation: (entry: StoredWorkflowResult | undefined) => EntryMutation<T>,
  ): { result: T; removesContent: boolean } {
    const outcome = database.updateStoreRow(
      WORKFLOW_RESULTS_STORE,
      resultKey,
      (current) => {
        if (current !== undefined && !validStoredEntry(resultKey, current)) throw invalidStore();
        const mutation = operation(current as StoredWorkflowResult | undefined);
        return mutation.entry === undefined
          ? { result: mutation }
          : { result: mutation, value: mutation.entry };
      },
      { collection: ENTRIES, unreadable: "throw" },
    );
    if (outcome.entry !== undefined) {
      const bytes = Buffer.byteLength(JSON.stringify(outcome.entry), "utf8");
      index.bytes += bytes - (index.entries.get(resultKey)?.bytes ?? 0);
      index.entries.set(resultKey, indexedEntry(outcome.entry, bytes));
    }
    return {
      result: outcome.result,
      removesContent: outcome.removesContent === true && outcome.entry !== undefined,
    };
  }

  private removeEntry(database: StorageDatabase, index: EntryIndex, resultKey: string): void {
    database.updateStoreRow(
      WORKFLOW_RESULTS_STORE,
      resultKey,
      () => ({ result: undefined, delete: true as const }),
      { collection: ENTRIES, unreadable: "throw" },
    );
    const existing = index.entries.get(resultKey);
    if (!existing) return;
    index.bytes -= existing.bytes;
    index.entries.delete(resultKey);
  }

  /**
   * Keeps the store within its entry and byte bounds by deleting the oldest
   * settled slots. Throws (rolling the mutation back) when only active slots
   * remain over a bound. Returns whether anything was deleted.
   */
  private enforceBounds(database: StorageDatabase, index: EntryIndex): boolean {
    const retainedByteLimit = MAX_STORE_BYTES - WORKFLOW_RESULT_MAX_BYTES;
    if (index.entries.size <= WORKFLOW_RESULT_MAX_ENTRIES && index.bytes <= retainedByteLimit) {
      return false;
    }
    const removable = Array.from(index.entries)
      .filter(([, entry]) => entry.settled)
      .sort((left, right) => left[1].updatedAt - right[1].updatedAt)
      .map(([resultKey]) => resultKey);
    let removed = 0;
    while (
      removed < removable.length &&
      (index.entries.size > WORKFLOW_RESULT_MAX_ENTRIES || index.bytes > retainedByteLimit)
    ) {
      this.removeEntry(database, index, removable[removed++]!);
    }
    if (index.entries.size > WORKFLOW_RESULT_MAX_ENTRIES)
      throw new Error("Workflow result store has too many active entries");
    if (index.bytes > MAX_STORE_BYTES)
      throw new Error("Workflow result store exceeds its size limit");
    return removed > 0;
  }

  /** Gauges from the committed index: row bytes retained, and open or accepted slots. */
  private publishGauges(index: EntryIndex): void {
    let active = 0;
    for (const entry of index.entries.values()) if (!entry.settled) active += 1;
    this.metrics.setGauge("retained_bytes", index.bytes);
    this.metrics.setGauge("active_slots", active);
  }

  private requireCapabilityIdentity(): WorkflowResultCapabilityIdentity {
    if (!this.capabilityIdentity)
      throw new Error("Workflow result capability identity is not ready");
    return this.capabilityIdentity;
  }

  private signActivationCapability(
    scope: WorkflowResultCallerScope,
    resultKeys: readonly string[],
    sessionId?: string,
  ): string {
    // Domain-separated from the single-key signature.
    return createHmac("sha256", this.requireCapabilityIdentity().secret)
      .update(
        `${sessionDomain(sessionId)}activation\0${resultKeys.length}\0${resultKeys.join("\0")}\0${scope.environmentId}\0${scope.projectId}`,
      )
      .digest("base64url");
  }

  /**
   * The signature of a build pipeline worker's mail capability
   * (`build-pipeline/pipeline-worker-identity.ts`). Domain-separated from every result
   * capability, and keyed by the same durable identity, so it survives a
   * backend restart and is never a bearer credential.
   */
  signWorkerMailCapability(scope: WorkflowResultCallerScope, tabId: string): string {
    return createHmac("sha256", this.requireCapabilityIdentity().secret)
      .update(`worker-mail\0${tabId}\0${scope.environmentId}\0${scope.projectId}`)
      .digest("base64url");
  }

  private signCapability(
    scope: WorkflowResultCallerScope,
    resultKey: string,
    sessionId?: string,
  ): string {
    return createHmac("sha256", this.requireCapabilityIdentity().secret)
      .update(`${sessionDomain(sessionId)}${resultKey}\0${scope.environmentId}\0${scope.projectId}`)
      .digest("base64url");
  }
}

/**
 * Whether an open graph output slot still carries the full `submit_<port>` a
 * backend before January 2027 gave it, where its provider now takes the short
 * name: the same port, so the slot adopts the new name.
 */
function usesFormerGraphToolName(
  existing: StoredWorkflowResult,
  input: WorkflowResultSlotInput,
  toolName: string | undefined,
): boolean {
  return (
    existing.toolName !== toolName &&
    usesSessionBoundResults(input.provider) &&
    input.context?.type === "graph-output" &&
    existing.toolName === graphOutputToolNames(input.context.port).submit
  );
}

function validCapabilityIdentity(value: unknown): value is WorkflowResultCapabilityIdentity {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Partial<WorkflowResultCapabilityIdentity>;
  return (
    candidate.version === CAPABILITY_IDENTITY_VERSION &&
    typeof candidate.secret === "string" &&
    /^[A-Za-z0-9_-]{43}$/.test(candidate.secret) &&
    (candidate.port === undefined ||
      (Number.isSafeInteger(candidate.port) && candidate.port! >= 1 && candidate.port! <= 65_535))
  );
}

export interface WorkflowResultReader {
  structured<T>(resultKey: string): Promise<StructuredOutputResult<T> | null>;
  registered(resultKey: string): Promise<boolean>;
  lookup?<T>(
    resultKey: string,
  ): Promise<{ registered: boolean; result: StructuredOutputResult<T> | null }>;
}

/** Output slots one activation capability covers: one per output port. */
export const WORKFLOW_RESULT_MAX_ACTIVATION_SLOTS = 16;
// Inside the bearer charset (`[A-Za-z0-9_.-]`) and never part of a result key.
const ACTIVATION_KEY_SEPARATOR = "_";

function validActivationKeys(resultKeys: readonly string[]): boolean {
  return (
    resultKeys.length >= 2 &&
    resultKeys.length <= WORKFLOW_RESULT_MAX_ACTIVATION_SLOTS &&
    new Set(resultKeys).size === resultKeys.length &&
    resultKeys.every((resultKey) => /^[0-9a-f-]{36}$/i.test(resultKey))
  );
}
