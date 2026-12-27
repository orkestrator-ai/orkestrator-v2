/**
 * Batched invokes (network-bytes 2037). A gateway whose hello advertises
 * `invoke-batches` accepts `{ batch: [entry, …] }` on `/__orkestrator/invoke`
 * and answers one entry each, in order: the single answer (`{ result }`), the
 * single error body plus its `status`, or `{ single: true }` (send it alone).
 * Only selected local reads travel in a batch; each entry is authorized, limited and
 * measured on its own. See docs/architecture/remote-gateway.md, "Batched
 * invokes". Browser-safe.
 */
import type { AnyCommandDef } from "./contract/command.js";

/** Set on a relayed hello by a command node that checks each batch entry. */
export const RELAY_INVOKE_BATCH_HEADER = "x-orkestrator-relay-invoke-batch";

/** Most entries in one batch; a client starts another batch past it. */
export const MAX_INVOKE_BATCH_ENTRIES = 16;
/** Largest serialized entry a client places in a batch; a larger call goes alone. */
export const MAX_INVOKE_BATCH_ENTRY_BYTES = 16 * 1024;
/** Largest batch body a client sends; it starts another batch past it. */
export const MAX_INVOKE_BATCH_BODY_BYTES = 64 * 1024;
/** Maximum serialized batch response size. */
export const MAX_INVOKE_BATCH_RESPONSE_BYTES = 8 * 1024 * 1024;

/** A read that has not answered in this long is handed back to be sent alone. */
export const MAX_INVOKE_BATCH_ENTRY_MS = 250;
/** After this many slow reads the rest of a batch is handed back without running. */
export const MAX_INVOKE_BATCH_SLOW_ENTRIES = 2;

/** One call in a batch: the single invoke body's fields. */
export interface InvokeBatchEntry {
  readonly command: string;
  readonly args?: Readonly<Record<string, unknown>>;
  readonly domain?: unknown;
  readonly version?: unknown;
  readonly critical?: unknown;
}

/** The batch body: `{ batch }` in place of `{ command, args }`. */
export interface InvokeBatchBody {
  readonly batch: readonly InvokeBatchEntry[];
}

/** An entry that ran: the single invoke's success body. */
export interface InvokeBatchSuccess {
  readonly result?: unknown;
}

/** An entry that failed: the single invoke's error body plus its HTTP status. */
export interface InvokeBatchFailure {
  readonly status: number;
  readonly error: string;
  readonly code?: string;
  readonly [key: string]: unknown;
}

/** An entry the gateway could not serve in the batch: the client sends it alone. */
export interface InvokeBatchSingle {
  readonly single: true;
}

export type InvokeBatchAnswerEntry = InvokeBatchSuccess | InvokeBatchFailure | InvokeBatchSingle;

export interface InvokeBatchAnswer {
  readonly results: readonly InvokeBatchAnswerEntry[];
}

// Keep network, subprocess and file-content reads off the shared response path.
const BATCHABLE_LOCAL_READS: ReadonlySet<string> = new Set([
  "get_app_version",
  "get_config",
  "get_environment_snapshot",
  "get_environment_snapshots",
  "get_environments",
  "get_projects",
  "get_scoped_resource_revision_manifest",
  "get_scoped_resource_snapshots",
  "get_kanban_tasks",
]);

/**
 * The small reads an opening environment and a starting window also send
 * (ork-1175). Each answers from storage or memory; one that has to compute
 * first (`changes_get_view`) is handed back as `single` when it is slow.
 * A read that brings a question to the user (`list_human_prompts`,
 * `list_node_ssh_prompts`, `list_node_action_requests`) is never one of them:
 * it goes at once, and waits for no other read.
 * A gateway serves these from {@link INVOKE_BATCH_SMALL_READS_VERSION}.
 */
const BATCHABLE_SMALL_READS: ReadonlySet<string> = new Set([
  "auto_pipeline_sources",
  "changes_get_thread",
  "changes_get_view",
  "get_agent_mail_summary",
  "get_agent_registry",
  "get_backend_profile",
  "get_bug_report",
  "get_compose_draft",
  "get_container_host_reachability",
  "get_credential_snapshot",
  "get_git_workflow",
  "get_list_cache_key",
  "get_node_status",
  "get_pane_layout",
  "get_portal_layout",
  "get_preview_capabilities",
  "get_prompt_transfer",
  "get_sessions_by_environment",
  "get_sidebar_view_settings",
  "list_build_pipelines",
  "list_coordinator_activity",
  "list_coordinator_launch_overrides",
  "list_environment_hydration",
  "list_multi_review_workflows",
  "list_native_agent_session_activity",
  "list_node_action_requests",
  "list_notice_dismissals",
  "list_permission_rules",
  "list_prompt_queues",
  "list_tab_actions",
  "list_user_commands",
]);

/**
 * Small reads whose contract says `read: false` only because the routing
 * classifier does not know their names (`artifact-commands.ts`): they change
 * nothing, so sending one again is safe.
 */
const UNCLASSIFIED_SMALL_READS: ReadonlySet<string> = new Set([
  "transcript_artifact_capabilities",
  "transcript_artifact_list_publications",
]);

/** The `invoke-batches` capability version that serves the small reads too. */
export const INVOKE_BATCH_SMALL_READS_VERSION = 2;

/** The lowest `invoke-batches` version whose gateway runs `command` in a batch. */
export function invokeBatchVersionOf(command: string): number {
  return BATCHABLE_LOCAL_READS.has(command) ? 1 : INVOKE_BATCH_SMALL_READS_VERSION;
}

type BatchCommandDef = Pick<AnyCommandDef, "name" | "read" | "hotPath" | "encoded">;

export function isBatchableCommandDef(def: BatchCommandDef): boolean {
  if (def.hotPath || def.encoded) return false;
  if (UNCLASSIFIED_SMALL_READS.has(def.name)) return true;
  return def.read && (BATCHABLE_LOCAL_READS.has(def.name) || BATCHABLE_SMALL_READS.has(def.name));
}

/** An argument name that reads as an idempotency or request key. */
const IDEMPOTENCY_ARGUMENT = /idempoten|requestkey|requestid/i;

/** A batchable read with no critical field and no idempotency-shaped argument. */
export function isBatchableInvocation(
  def: BatchCommandDef,
  args: unknown,
  envelope: { readonly critical?: unknown } | undefined,
): boolean {
  if (!isBatchableCommandDef(def)) return false;
  if (Array.isArray(envelope?.critical) && envelope.critical.length > 0) return false;
  if (args !== undefined && args !== null) {
    if (typeof args !== "object" || Array.isArray(args)) return false;
    for (const key of Object.keys(args)) if (IDEMPOTENCY_ARGUMENT.test(key)) return false;
  }
  return true;
}

/** Whether an answer entry is a failure. */
export function isInvokeBatchFailure(entry: InvokeBatchAnswerEntry): entry is InvokeBatchFailure {
  return typeof (entry as { status?: unknown }).status === "number";
}

/** Whether an answer entry asks the client to send the call alone. */
export function isInvokeBatchSingle(entry: InvokeBatchAnswerEntry): entry is InvokeBatchSingle {
  return (entry as { single?: unknown }).single === true;
}

/** A batch answer's entries for `expected` calls, or `null` when it is not one. */
export function parseInvokeBatchAnswer(
  value: unknown,
  expected: number,
): InvokeBatchAnswerEntry[] | null {
  if (typeof value !== "object" || value === null) return null;
  const results = (value as { results?: unknown }).results;
  if (!Array.isArray(results) || results.length !== expected) return null;
  for (const entry of results) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return null;
    const record = entry as Record<string, unknown>;
    if (Object.hasOwn(record, "status")) {
      const status = record.status;
      if (
        typeof status !== "number" ||
        !Number.isInteger(status) ||
        status < 400 ||
        status > 599 ||
        typeof record.error !== "string"
      ) {
        return null;
      }
    } else if (Object.hasOwn(record, "single") && record.single !== true) {
      return null;
    }
  }
  return results as InvokeBatchAnswerEntry[];
}

/** A batch body's entries, or a value-free reason it is not one. */
export function parseInvokeBatchBody(
  body: Record<string, unknown>,
): { readonly entries: Record<string, unknown>[] } | { readonly refused: string } {
  const batch = body.batch;
  if (!Array.isArray(batch) || batch.length === 0) {
    return { refused: "Expected batch to be a non-empty array" };
  }
  if (batch.length > MAX_INVOKE_BATCH_ENTRIES) {
    return { refused: `A batch holds at most ${MAX_INVOKE_BATCH_ENTRIES} commands` };
  }
  if (Object.hasOwn(body, "command")) {
    return { refused: "A batch body carries no command of its own" };
  }
  const entries: Record<string, unknown>[] = [];
  for (const entry of batch) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      return { refused: "Expected each batch entry to be an object" };
    }
    const record = entry as Record<string, unknown>;
    if (typeof record.command !== "string") {
      return { refused: "Expected each batch entry's command to be a string" };
    }
    entries.push(record);
  }
  return { entries };
}
