/**
 * Backend -> client change notifications.
 *
 * Every persistent mutation the backend makes announces itself on this channel
 * so that any number of connected clients can converge without polling. The
 * payload deliberately carries no resource body: a client that cares refetches
 * through the normal command surface, which keeps this channel cheap and means
 * a client never has to trust a partial snapshot delivered out of band.
 */

/** Persistent resources the backend owns and broadcasts changes for. */
export const RESOURCE_KINDS = [
  "project",
  "environment",
  "session",
  "config",
  "kanban",
  "project-notes",
  "feature-plan",
  "pane-layout",
  "multi-review",
  "build-pipeline",
  "native-agent-session",
  "prompt-queue",
  "compose-draft",
  "file-draft",
  "agent-mail",
  "agent-mail-summary",
  "coordinator",
  /** The project's coordinator prompt time in node summaries changed. */
  "coordinator-prompt",
  /**
   * A conversation's transcript-artifact ledger or drafts changed. The id is
   * the conversation key (`env-<environment>:<tab>`); clients re-read the
   * ledger through `transcript_artifact_list_publications`. A hint only: the
   * ledger read is authoritative and recovers anything a missed event hid.
   */
  "transcript-artifact",
  /**
   * A scheduled job (or its fire history) changed. The id is the schedule
   * id; clients re-read `list_scheduled_jobs`. A hint only, like
   * `transcript-artifact`: the list read is authoritative.
   */
  "scheduled-job",
  /**
   * A tab's user `!` commands changed (started, printed output, exited). The
   * id is the conversation key (`env-<environment>:<tab>`); clients re-read
   * `list_user_commands`. A hint only, throttled while output streams.
   */
  "user-command",
  /**
   * The shell prompts waiting on the user in an environment changed. The id
   * is the environment id; clients re-read `list_human_prompts`. A hint only.
   */
  "human-prompt",
  /**
   * An Orkestrator permission rule was saved, removed or used (todo 0723 (retired)).
   * The id is the rule id; clients re-read `list_permission_rules`. A hint
   * only, like `scheduled-job`.
   */
  "permission-rule",
  /**
   * A rich interaction request, receipt, draft or deliverable of an
   * environment changed. The id is the environment id; clients re-read
   * `rich_interactions_list` / `rich_deliverables_list`. A hint only.
   */
  "rich-interaction",
  /**
   * A graph template changed (item 109): a user template was saved or
   * deleted (id `user:<id>`), or a project's templates, trust records or
   * capability ceiling changed (id `project:<projectId>`). Clients re-read
   * `graph_templates_list`. A hint only.
   */
  "graph-template",
  /**
   * A graph run changed (items 202, 203): created, advanced by a scheduler
   * pass, cancelled, or deleted with its environment. The id is the run id;
   * clients re-read the run. A hint only: the stored run is authoritative.
   */
  "graph-run",
  /**
   * An environment's "Describe a graph" job changed (item 215): started,
   * progressed, finished, cancelled or dismissed. The id is the environment
   * id; clients re-read `graph_describe_status`. A hint only.
   */
  "graph-describe",
  /**
   * The PR monitor health an environment's node summary relays
   * (`prMonitorConfirmed`, `prViewerCanMerge`, `prCheckSummary`) changed without a write to the
   * environment record (#1470). The id is the environment id, with its
   * `projectId`. Command nodes re-read that project's summaries; nothing else
   * needs to. A hint only: the summary read is authoritative.
   */
  "environment-pr-health",
  /**
   * A project's coordinator tab groups were saved. The id is the project id;
   * clients re-read `get_coordinator_pane_layout`. A hint only.
   */
  "coordinator-pane-layout",
  /**
   * Notice dismissals changed. The id is `notice-dismissals`; clients re-read
   * `list_notice_dismissals`. A hint only.
   */
  "notice-dismissal",
  /**
   * The sidebar's sort menu choices changed. The id is
   * `sidebar-view-settings`; clients re-read `get_sidebar_view_settings`. A
   * hint only.
   */
  "sidebar-view-settings",
  /**
   * A coordinator conversation's manual action marks changed ("Mark done" in
   * the Actions panel). The id is the conversation id, with its `projectId`;
   * clients re-read `get_coordinator_action_marks`. A hint only.
   */
  "coordinator-action-marks",
  /**
   * Agent credentials changed: a request, grant or operation of one
   * environment (the id is the environment id), or the saved connections
   * (the id is `connections`). Clients re-read `get_credential_snapshot` or
   * `get_credential_overview`. A hint only, and content-free.
   */
  "credential",
  /**
   * A platform's saved host model list changed after this machine downloaded
   * it again. The id is the agent platform; clients re-read
   * `get_agent_model_catalog_cache` (`get_opencode_model_catalog_cache` for
   * OpenCode). A hint only: every picker reads the list when it opens.
   */
  "model-catalog",
  /**
   * A deleted environment's cleanup ran out of attempts, or is being tried
   * again after an update. The id is the deleted environment's; clients
   * re-read `list_unfinished_deletions`. A hint only.
   */
  "unfinished-deletion",
] as const;

export type ResourceKind = (typeof RESOURCE_KINDS)[number];

/**
 * Resources covered by the compact convergence manifest.
 *
 * These are exactly the persistent snapshots that participate in the
 * renderer's broad safety sweep. Record-level resources such as drafts keep
 * using their own revision-aware APIs and are intentionally not added here.
 */
export const RESOURCE_MANIFEST_KINDS = [
  "project",
  "environment",
  "session",
  "config",
  "kanban",
  "project-notes",
  "feature-plan",
  "pane-layout",
  "multi-review",
  "build-pipeline",
  "prompt-queue",
  "agent-mail-summary",
] as const satisfies readonly ResourceKind[];

export type ResourceManifestKind = (typeof RESOURCE_MANIFEST_KINDS)[number];

/** Opaque revision of one authoritative resource snapshot. */
export type ResourceSnapshotRevision = string;
export const SCOPED_RESOURCE_SNAPSHOT_BATCH_MAX_BYTES = 2 * 1024 * 1024 + 64 * 1024;

export type ResourceRevisionMap = Record<ResourceManifestKind, ResourceSnapshotRevision>;

/**
 * Compact response used for periodic and reconnect reconciliation.
 *
 * A generation reset returns every revision with `reset: true`. Within one
 * generation the backend returns only revisions that differ from the client's
 * known values. A stable client therefore receives no resource bodies and an
 * empty `revisions` object.
 */
export interface ResourceRevisionManifest {
  generation: string;
  reset: boolean;
  revisions: Partial<ResourceRevisionMap>;
}

/** Bounded, cursor-based list of changed resource scopes. */
export interface ScopedResourceRevisionManifest {
  generation: string;
  cursor: number;
  highWater: number;
  reset: boolean;
  resetResources: ResourceManifestKind[];
  changes: ResourceChange[];
  revisions: Partial<ResourceRevisionMap>;
  hasMore: boolean;
}

export type ScopedResourceSnapshotBatchEntry =
  | {
      resource: ResourceKind;
      id: string;
      status: "ok";
      command: string;
      args: Record<string, unknown>;
      generation: string;
      revision: ResourceSnapshotRevision;
      snapshot: unknown;
    }
  | { resource: ResourceKind; id: string; status: "deferred" | "failed" };

export interface ScopedResourceSnapshotBatch {
  entries: ScopedResourceSnapshotBatchEntry[];
}

const SCOPED_SNAPSHOT_COMMANDS: ReadonlySet<string> = new Set([
  "get_projects",
  "get_environment_snapshots",
  "get_sessions_by_environment",
  "list_prompt_queues",
  "get_pane_layout",
  "get_build_pipeline",
  "get_multi_review_workflow",
  "get_kanban_tasks",
  "get_project_notes",
  "get_feature_plans",
  "get_config",
  "get_agent_mail_summary",
]);

export type ConditionalResourceSnapshot<T> =
  | {
      status: "unchanged";
      generation: string;
      revision: ResourceSnapshotRevision;
    }
  | {
      status: "changed";
      generation: string;
      revision: ResourceSnapshotRevision;
      snapshot: T;
    };

/** SSE/IPC event name carrying a {@link ResourceChange}. */
export const RESOURCE_CHANGED_EVENT = "resource-changed";

export interface ResourceChange {
  resource: ResourceKind;
  /**
   * Identifier of the thing that changed. For record-scoped resources this is
   * the record id; for collection-scoped resources (kanban, feature plans,
   * notes) it is the owning project id, and for drafts the environment id.
   * Clients refetch the collection rather than trying to patch it.
   */
  id: string;
  /** Owning project when the resource is project-scoped. */
  projectId?: string;
  /** Native-agent session scope. Omitted means every session in the environment. */
  agent?: string;
  logicalSessionKey?: string;
  /** The named scope was removed; clients still verify through its authoritative read. */
  deleted?: boolean;
  /**
   * Why a `native-agent-session` change was announced: a content-free tag
   * from `NATIVE_SESSION_INVALIDATION_CAUSES`. A client re-reads transcript and
   * state whatever it says, and reads discovery when it names discovery
   * (`nativeSessionInvalidationNamesDiscovery`). A newer backend may send one
   * this client does not know, which counts as naming discovery.
   */
  cause?: string;
  /**
   * The one record inside a collection-scoped resource that changed, when the
   * change touched exactly one (a Kanban ticket's id for a `kanban` change).
   * Omitted for a bulk change or when the writer does not know. A client may
   * re-read that record alone; without it, or when coalescing two changes
   * that name different records, it re-reads the collection. A hint only:
   * the collection read stays authoritative.
   */
  recordId?: string;
  /**
   * The named record's own revision after this change, when the writer has
   * one: a pane layout's row revision. A client that already holds exactly
   * that revision (it wrote it) may skip the re-read; any other value, or
   * none, reads as before (network-bytes 2013). Coalescing keeps the newer
   * change's value, which is the newest revision of the same row.
   */
  recordRevision?: number;
  /**
   * Monotonic per-backend sequence number. Strictly increasing across every
   * resource kind, so a client can order changes and detect that it missed a
   * window without needing per-resource bookkeeping.
   */
  revision: number;
}

const RESOURCE_KIND_SET: ReadonlySet<string> = new Set(RESOURCE_KINDS);
const RESOURCE_MANIFEST_KIND_SET: ReadonlySet<string> = new Set(RESOURCE_MANIFEST_KINDS);

export function isResourceKind(value: unknown): value is ResourceKind {
  return typeof value === "string" && RESOURCE_KIND_SET.has(value);
}

export function isResourceManifestKind(value: unknown): value is ResourceManifestKind {
  return typeof value === "string" && RESOURCE_MANIFEST_KIND_SET.has(value);
}

export function isResourceSnapshotRevision(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{32}$/.test(value);
}

/** Manifest generations use the same opaque 128-bit hexadecimal encoding. */
export function isResourceGeneration(value: unknown): value is string {
  return isResourceSnapshotRevision(value);
}

export function isResourceRevisionManifest(value: unknown): value is ResourceRevisionManifest {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  if (
    !isResourceGeneration(candidate.generation) ||
    typeof candidate.reset !== "boolean" ||
    typeof candidate.revisions !== "object" ||
    candidate.revisions === null ||
    Array.isArray(candidate.revisions)
  ) {
    return false;
  }
  for (const [kind, revision] of Object.entries(candidate.revisions as Record<string, unknown>)) {
    if (!isResourceManifestKind(kind) || !isResourceSnapshotRevision(revision)) {
      return false;
    }
  }
  return true;
}

export function isScopedResourceRevisionManifest(
  value: unknown,
): value is ScopedResourceRevisionManifest {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  if (
    !isResourceGeneration(candidate.generation) ||
    !Number.isSafeInteger(candidate.cursor) ||
    (candidate.cursor as number) < 0 ||
    !Number.isSafeInteger(candidate.highWater) ||
    (candidate.highWater as number) < (candidate.cursor as number) ||
    typeof candidate.reset !== "boolean" ||
    !Array.isArray(candidate.resetResources) ||
    !candidate.resetResources.every(isResourceManifestKind) ||
    !Array.isArray(candidate.changes) ||
    !candidate.changes.every(isResourceChange) ||
    typeof candidate.revisions !== "object" ||
    candidate.revisions === null ||
    Array.isArray(candidate.revisions) ||
    typeof candidate.hasMore !== "boolean"
  ) {
    return false;
  }
  return Object.entries(candidate.revisions as Record<string, unknown>).every(
    ([kind, revision]) => isResourceManifestKind(kind) && isResourceSnapshotRevision(revision),
  );
}

export function isScopedResourceSnapshotBatch(
  value: unknown,
): value is ScopedResourceSnapshotBatch {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entries = (value as { entries?: unknown }).entries;
  if (!Array.isArray(entries) || entries.length > 32) return false;
  return entries.every((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
    const candidate = entry as Record<string, unknown>;
    if (
      !isResourceKind(candidate.resource) ||
      typeof candidate.id !== "string" ||
      candidate.id.length === 0 ||
      candidate.id.length > 4_096 ||
      !["ok", "deferred", "failed"].includes(candidate.status as string)
    ) {
      return false;
    }
    return (
      candidate.status !== "ok" ||
      (typeof candidate.command === "string" &&
        candidate.command.length > 0 &&
        candidate.command.length <= 128 &&
        SCOPED_SNAPSHOT_COMMANDS.has(candidate.command) &&
        isResourceGeneration(candidate.generation) &&
        isResourceSnapshotRevision(candidate.revision) &&
        Boolean(candidate.args) &&
        typeof candidate.args === "object" &&
        !Array.isArray(candidate.args))
    );
  });
}

/**
 * Validates an inbound payload. Clients receive this over a network boundary,
 * so a malformed frame must be dropped rather than trigger a refetch storm.
 */
export function isResourceChange(value: unknown): value is ResourceChange {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    isResourceKind(candidate.resource) &&
    typeof candidate.id === "string" &&
    candidate.id.length > 0 &&
    candidate.id.length <= 4_096 &&
    (candidate.projectId === undefined ||
      (typeof candidate.projectId === "string" &&
        candidate.projectId.trim().length > 0 &&
        candidate.projectId.length <= 4_096)) &&
    (candidate.agent === undefined ||
      (typeof candidate.agent === "string" &&
        candidate.agent.trim().length > 0 &&
        candidate.agent.length <= 128)) &&
    (candidate.logicalSessionKey === undefined ||
      (typeof candidate.logicalSessionKey === "string" &&
        candidate.logicalSessionKey.trim().length > 0 &&
        candidate.logicalSessionKey.length <= 4_096)) &&
    (candidate.agent === undefined) === (candidate.logicalSessionKey === undefined) &&
    (candidate.deleted === undefined || typeof candidate.deleted === "boolean") &&
    (candidate.cause === undefined ||
      (typeof candidate.cause === "string" &&
        candidate.cause.length > 0 &&
        candidate.cause.length <= 64)) &&
    (candidate.recordId === undefined ||
      (typeof candidate.recordId === "string" &&
        candidate.recordId.length > 0 &&
        candidate.recordId.length <= 4_096)) &&
    (candidate.recordRevision === undefined ||
      (typeof candidate.recordRevision === "number" &&
        Number.isSafeInteger(candidate.recordRevision) &&
        candidate.recordRevision > 0)) &&
    typeof candidate.revision === "number" &&
    Number.isSafeInteger(candidate.revision) &&
    candidate.revision > 0
  );
}
