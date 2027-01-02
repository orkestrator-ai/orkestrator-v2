/**
 * `system` commands (plan item 7009): the host and its maintenance, usage,
 * load and diagnostics, scheduled jobs, bug reports, disk usage and worktree
 * locations, and the resource manifests every client reconciles from.
 *
 * Argument schemas declare every key the handler reads and decode tolerantly
 * (§11.4): the handlers that refused unknown keys (`assertOnlyKeys`) now drop
 * them. A key the handler required with `asString` is `Schema.String` (the
 * same "Expected reportId to be a string" text); a key it reads leniently or
 * checks with its own message (`channel must be stable, beta or unstable`,
 * `scheduleId is required`, the manifest cursors) is
 * `optionalKey(Unknown)`, so nothing accepted today is refused and every
 * message is unchanged.
 *
 * `access`: the machine's own administration (host updates and dependency
 * maintenance, diagnostics bundles, database figures, worktree locations,
 * renderer error and adapter counts) is `admin`, as the old grant deny-lists
 * refused it to workspace clients; so are the machine-wide
 * diagnostics no workspace client reads (compatibility path usage,
 * recurring-work, progressive-read and artifact metrics, the scheduling
 * reconciliation). Everything a workspace window reads or runs (usage and
 * load, host status, bug reports, schedules, disk usage, resource manifests)
 * is `workspace`. The leaf side of a command node's self-improvement run
 * and Orkestrator's home reads are `internal`. `read` equals
 * `isNodeReadCommand(name)`.
 *
 * Browser-safe.
 */
import * as Schema from "effect/Schema";
import { recordDomainAdapterUsageCommand } from "../../client-usage.js";
import { defineCommand } from "../../command.js";
import { ownedObject } from "../../model-schema.js";
import type { SelfImprovementRunStart, SelfImprovementStatus } from "../../../self-improvement.js";
import { MACHINE_LOAD_COMMAND } from "../../../machine-load.js";
import { RECORD_RENDERER_ERRORS_COMMAND } from "../../../renderer-errors.js";
import { systemDomain } from "./domain.js";
import { getFleetUpdateCommand, startFleetUpdateCommand } from "./fleet-update.js";
import { getFleetUpdatePolicyCommand, setFleetUpdatePolicyCommand } from "./fleet-update-policy.js";
import { getPushMetricsCommand, pushSetSubscriptionsCommand } from "./push-subscriptions.js";
import { setTerminalStreamEventsCommand } from "./terminal-stream-events.js";
import {
  ArtifactMetricsSchema,
  BugReportFileResultSchema,
  BugReportScreenshotResultSchema,
  BugReportSnapshotSchema,
  CompatibilityPathUsageSnapshotSchema,
  DatabaseStatsSchema,
  DiagnosticsBundleChunkSchema,
  DiagnosticsBundlePlanSchema,
  DiskUsageEnvironmentSummarySchema,
  EnvironmentDiskUsageSchema,
  EnvironmentProcessUsageSnapshotSchema,
  HostMaintenanceSnapshotSchema,
  HostRestartImpactSchema,
  HostTaskSchema,
  HostRestartJobResultSchema,
  HostUpdateJobResultSchema,
  MachineLoadReportSchema,
  ProgressiveReadMetricsSchema,
  ProjectGitMirrorUsageSchema,
  RecordRendererErrorsResultSchema,
  RecurringWorkDiagnosticsSchema,
  ScheduledJobCreateResultSchema,
  AutomationCatalogueSchema,
  AutomationChoicesSchema,
  ScheduledJobDeleteResultSchema,
  ScheduledJobListSchema,
  ScheduledJobRunResultSchema,
  ScheduledJobSchema,
  ScopedResourceRevisionManifestSchema,
  ScopedResourceSnapshotBatchSchema,
  SystemUsageSnapshotSchema,
  WorkflowSchedulingReconcileSchema,
  WorktreeLocationsSnapshotSchema,
} from "./schemas.js";

export { recordDomainAdapterUsageCommand } from "../../client-usage.js";
export * from "./fleet-update.js";
export * from "./fleet-update-policy.js";
export * from "./push-subscriptions.js";
export * from "./terminal-stream-events.js";
export * from "./schemas.js";

const optionalUnknown = Schema.optionalKey(Schema.Unknown);
const NoArgs = Schema.Struct({});

// --- Host and diagnostics ---------------------------------------------------

/** The running Orkestrator version. */
export const getAppVersionCommand = defineCommand({
  domain: systemDomain,
  name: "get_app_version",
  since: 1,
  access: "workspace",
  read: true,
  args: NoArgs,
  result: Schema.String,
  critical: [],
});

/** Host CPU, RAM, GPU and disk use. */
export const getSystemUsageCommand = defineCommand({
  domain: systemDomain,
  name: "get_system_usage",
  since: 1,
  access: "workspace",
  read: true,
  args: NoArgs,
  result: SystemUsageSnapshotSchema,
  critical: [],
});

/** The machine's OS and average load, from the sampler's history (no I/O). */
export const getMachineLoadCommand = defineCommand({
  domain: systemDomain,
  name: MACHINE_LOAD_COMMAND,
  since: 1,
  access: "workspace",
  read: true,
  args: NoArgs,
  result: MachineLoadReportSchema,
  critical: [],
});

/** Only the home coordinator and the owning machine's attached controller. */
export const readOrkestratorHomeCommand = defineCommand({
  domain: systemDomain,
  name: "read_orkestrator_home",
  since: 2,
  access: "internal",
  read: true,
  args: Schema.Struct({
    operation: Schema.Literals(["list", "read"]),
    path: Schema.String,
    offset: Schema.optionalKey(Schema.Finite),
    nodeId: Schema.optionalKey(Schema.String),
    controllerId: Schema.optionalKey(Schema.String),
  }),
  result: Schema.Union([
    Schema.Struct({
      entries: Schema.Array(
        Schema.Struct({
          name: Schema.String,
          kind: Schema.Literals(["file", "directory", "other"]),
        }),
      ),
      nextOffset: Schema.NullOr(Schema.Finite),
    }),
    Schema.Struct({
      content: Schema.String,
      encoding: Schema.Literals(["utf8", "base64"]),
      nextOffset: Schema.NullOr(Schema.Finite),
    }),
  ]),
  critical: [],
});

/** Child processes of every running environment; a read in flight is joined. */
export const getEnvironmentProcessUsageCommand = defineCommand({
  domain: systemDomain,
  name: "get_environment_process_usage",
  since: 1,
  access: "workspace",
  read: true,
  args: NoArgs,
  result: EnvironmentProcessUsageSnapshotSchema,
  critical: [],
});

/** Bounded, content-free recurring-work diagnostics. */
export const getRecurringWorkDiagnosticsCommand = defineCommand({
  domain: systemDomain,
  name: "get_recurring_work_diagnostics",
  since: 1,
  access: "admin",
  read: true,
  args: NoArgs,
  result: RecurringWorkDiagnosticsSchema,
  critical: [],
});

/** Each mixed-version compatibility path's persisted usage. */
export const getCompatibilityPathUsageCommand = defineCommand({
  domain: systemDomain,
  name: "get_compatibility_path_usage",
  since: 1,
  access: "admin",
  read: true,
  args: NoArgs,
  result: CompatibilityPathUsageSnapshotSchema,
  critical: [],
});

/** Database sizes, backups, retention, lease waits and slow operations. */
export const getDatabaseStatsCommand = defineCommand({
  domain: systemDomain,
  name: "get_database_stats",
  since: 1,
  access: "admin",
  read: true,
  args: NoArgs,
  result: DatabaseStatsSchema,
  critical: [],
});

/** Timings of the last progressive reads per domain. */
export const getProgressiveReadMetricsCommand = defineCommand({
  domain: systemDomain,
  name: "get_progressive_read_metrics",
  since: 1,
  access: "admin",
  read: true,
  args: NoArgs,
  result: ProgressiveReadMetricsSchema,
  critical: [],
});

/** Transcript artifact counters. */
export const getArtifactMetricsCommand = defineCommand({
  domain: systemDomain,
  name: "get_artifact_metrics",
  since: 1,
  access: "admin",
  read: true,
  args: NoArgs,
  result: ArtifactMetricsSchema,
  critical: [],
});

/**
 * Builds a diagnostics bundle in memory; answers its manifest, and the container
 * environments whose server logs the user may add.
 */
export const planDiagnosticsBundleCommand = defineCommand({
  domain: systemDomain,
  name: "plan_diagnostics_bundle",
  since: 1,
  access: "admin",
  read: false,
  args: NoArgs,
  result: DiagnosticsBundlePlanSchema,
  critical: [],
});

/**
 * `plan_diagnostics_bundle` with the container server logs of the environments
 * the user chose (opt-in, at most `DIAGNOSTICS_MAX_CONTAINER_LOG_ENVIRONMENTS`).
 * A command of its own rather than an argument: the plan command's empty
 * arguments accepted any value, which an argument would narrow, and a backend
 * without this command answers `unknown-command` rather than quietly building
 * a bundle without the logs.
 */
export const planDiagnosticsBundleWithContainerLogsCommand = defineCommand({
  domain: systemDomain,
  name: "plan_diagnostics_bundle_with_container_logs",
  since: 1,
  access: "admin",
  read: false,
  args: Schema.Struct({ containerLogs: Schema.Array(Schema.String) }),
  result: DiagnosticsBundlePlanSchema,
  critical: [],
});

/** One chunk of a planned bundle's archive, from `offset`. */
export const readDiagnosticsBundleCommand = defineCommand({
  domain: systemDomain,
  name: "read_diagnostics_bundle",
  since: 1,
  access: "admin",
  read: true,
  args: Schema.Struct({
    planId: Schema.String,
    // Read with `Number(offset)`: an absent or odd value is the bundle's own refusal.
    offset: optionalUnknown,
  }),
  result: DiagnosticsBundleChunkSchema,
  critical: [],
});

/** Every keyed scheduling owner re-reads storage now and reports content-free counts. */
export const reconcileWorkflowSchedulingCommand = defineCommand({
  domain: systemDomain,
  name: "reconcile_workflow_scheduling",
  since: 1,
  access: "admin",
  read: false,
  args: NoArgs,
  result: WorkflowSchedulingReconcileSchema,
  critical: [],
});

/** A renderer's new error counts (a desktop window's or a browser tab's), into the essential log. */
export const recordRendererErrorsCommand = defineCommand({
  domain: systemDomain,
  name: RECORD_RENDERER_ERRORS_COMMAND,
  since: 1,
  access: "admin",
  read: false,
  // Parsed by the recorder, which keeps its own message for a malformed batch.
  // `client` (optional, a renderer's upload id) gives each renderer its own
  // share of the per-minute bound; an older backend ignores it and applies
  // only the shared bound.
  args: Schema.Struct({ entries: optionalUnknown, client: optionalUnknown }),
  result: RecordRendererErrorsResultSchema,
  critical: [],
});

/** The backend's greeting, a connectivity check. */
export const greetCommand = defineCommand({
  domain: systemDomain,
  name: "greet",
  since: 1,
  access: "workspace",
  read: false,
  args: Schema.Struct({ name: Schema.String }),
  result: Schema.String,
  critical: [],
});

// --- Host maintenance -------------------------------------------------------

/** The host's version, updater, job and tasks; `detail: true` adds live readings. */
export const getHostMaintenanceCommand = defineCommand({
  domain: systemDomain,
  name: "get_host_maintenance",
  since: 1,
  access: "workspace",
  read: true,
  args: Schema.Struct({ detail: optionalUnknown }),
  result: HostMaintenanceSnapshotSchema,
  critical: [],
});

/** What restarting the host would interrupt; `null` when it cannot be measured. */
export const getHostRestartImpactCommand = defineCommand({
  domain: systemDomain,
  name: "get_host_restart_impact",
  since: 1,
  access: "workspace",
  read: true,
  args: NoArgs,
  result: Schema.NullOr(HostRestartImpactSchema),
  critical: [],
});

export const requestHostUpdateCheckCommand = defineCommand({
  domain: systemDomain,
  name: "request_host_update_check",
  since: 1,
  access: "admin",
  read: false,
  args: NoArgs,
  result: HostMaintenanceSnapshotSchema,
  critical: [],
});

/** Starts installing an update; the host restarts after its countdown. */
export const requestHostUpdateCommand = defineCommand({
  domain: systemDomain,
  name: "request_host_update",
  since: 1,
  access: "admin",
  read: false,
  args: Schema.Struct({
    version: optionalUnknown,
    drain: optionalUnknown,
    maxWaitSeconds: optionalUnknown,
  }),
  result: HostUpdateJobResultSchema,
  critical: ["version", "drain"],
});

export const cancelHostUpdateCommand = defineCommand({
  domain: systemDomain,
  name: "cancel_host_update",
  since: 1,
  access: "admin",
  read: false,
  args: Schema.Struct({ jobId: optionalUnknown }),
  result: HostUpdateJobResultSchema,
  critical: ["jobId"],
});

/**
 * Restarts Orkestrator on this host, without updating it. `requestId` is
 * required: the same one again answers with the same job and never restarts
 * a second time.
 */
export const requestHostRestartCommand = defineCommand({
  domain: systemDomain,
  name: "request_host_restart",
  since: 1,
  access: "admin",
  read: false,
  args: Schema.Struct({
    requestId: Schema.String,
    drain: optionalUnknown,
    maxWaitSeconds: optionalUnknown,
  }),
  result: HostRestartJobResultSchema,
  critical: ["requestId", "drain"],
});

export const cancelHostRestartCommand = defineCommand({
  domain: systemDomain,
  name: "cancel_host_restart",
  since: 1,
  access: "admin",
  read: false,
  args: Schema.Struct({ jobId: Schema.String }),
  result: HostRestartJobResultSchema,
  critical: ["jobId"],
});

export const startHostToolchainRepairCommand = defineCommand({
  domain: systemDomain,
  name: "start_host_toolchain_repair",
  since: 1,
  access: "admin",
  read: false,
  args: NoArgs,
  result: HostTaskSchema,
  critical: [],
});

export const startHostImageUpdateCommand = defineCommand({
  domain: systemDomain,
  name: "start_host_image_update",
  since: 1,
  access: "admin",
  read: false,
  args: NoArgs,
  result: HostTaskSchema,
  critical: [],
});

export const setHostUpdateChannelCommand = defineCommand({
  domain: systemDomain,
  name: "set_host_update_channel",
  since: 1,
  access: "admin",
  read: false,
  args: Schema.Struct({ channel: optionalUnknown }),
  result: HostMaintenanceSnapshotSchema,
  critical: [],
});

export const setHostGhChannelCommand = defineCommand({
  domain: systemDomain,
  name: "set_host_gh_channel",
  since: 1,
  access: "admin",
  read: false,
  args: Schema.Struct({ channel: optionalUnknown }),
  result: HostTaskSchema,
  critical: [],
});

// --- Bug reports ------------------------------------------------------------

export const getBugReportCommand = defineCommand({
  domain: systemDomain,
  name: "get_bug_report",
  since: 1,
  access: "workspace",
  read: true,
  args: NoArgs,
  result: BugReportSnapshotSchema,
  critical: [],
});

export const createBugReportCommand = defineCommand({
  domain: systemDomain,
  name: "create_bug_report",
  since: 1,
  access: "workspace",
  read: false,
  // Sanitised by the service (`sanitizeBugReportClientContext`).
  args: Schema.Struct({ clientContext: optionalUnknown }),
  result: BugReportSnapshotSchema,
  critical: [],
});

export const assignBugReportAgentCommand = defineCommand({
  domain: systemDomain,
  name: "assign_bug_report_agent",
  since: 1,
  access: "workspace",
  read: false,
  args: Schema.Struct({ reportId: Schema.String, agent: optionalUnknown }),
  result: BugReportSnapshotSchema,
  critical: [],
});

export const saveBugReportScreenshotCommand = defineCommand({
  domain: systemDomain,
  name: "save_bug_report_screenshot",
  since: 1,
  access: "workspace",
  read: false,
  args: Schema.Struct({ reportId: Schema.String, base64Data: optionalUnknown }),
  result: BugReportScreenshotResultSchema,
  critical: [],
});

/** Writes a file into the report's scratch directory; answers its path. */
export const writeBugReportAttachmentCommand = defineCommand({
  domain: systemDomain,
  name: "write_bug_report_attachment",
  since: 1,
  access: "workspace",
  read: false,
  args: Schema.Struct({
    reportId: Schema.String,
    filename: Schema.String,
    base64Data: Schema.String,
  }),
  result: Schema.String,
  critical: [],
});

/** Files the issue with `gh`, or answers the prefilled browser URL (`via: "browser"`). */
export const fileBugReportCommand = defineCommand({
  domain: systemDomain,
  name: "file_bug_report",
  since: 1,
  access: "workspace",
  read: false,
  args: Schema.Struct({
    reportId: Schema.String,
    title: optionalUnknown,
    body: optionalUnknown,
    via: optionalUnknown,
  }),
  result: BugReportFileResultSchema,
  critical: ["via"],
});

export const markBugReportFiledCommand = defineCommand({
  domain: systemDomain,
  name: "mark_bug_report_filed",
  since: 1,
  access: "workspace",
  read: false,
  args: Schema.Struct({ reportId: Schema.String, url: optionalUnknown }),
  result: BugReportSnapshotSchema,
  critical: [],
});

export const discardBugReportCommand = defineCommand({
  domain: systemDomain,
  name: "discard_bug_report",
  since: 1,
  access: "workspace",
  read: false,
  args: Schema.Struct({ reportId: Schema.String }),
  result: BugReportSnapshotSchema,
  critical: [],
});

// --- Scheduled jobs ---------------------------------------------------------

/** The trigger, naming and catch-up keys create and update share (own messages). */
const scheduleTimingFields = {
  /** An event trigger, in place of a time. */
  on: optionalUnknown,
  at: optionalUnknown,
  cron: optionalUnknown,
  everySeconds: optionalUnknown,
  startAt: optionalUnknown,
  timeZone: optionalUnknown,
  name: optionalUnknown,
  catchUpMinutes: optionalUnknown,
} as const;

/** `scheduleId is required`: the handler's own message. */
const scheduleIdArgs = Schema.Struct({ scheduleId: optionalUnknown });

export const listScheduledJobsCommand = defineCommand({
  domain: systemDomain,
  name: "list_scheduled_jobs",
  since: 1,
  access: "workspace",
  read: true,
  args: Schema.Struct({
    projectId: optionalUnknown,
    environmentId: optionalUnknown,
    state: optionalUnknown,
    ownerKind: optionalUnknown,
  }),
  result: ScheduledJobListSchema,
  critical: [],
});

export const getScheduledJobCommand = defineCommand({
  domain: systemDomain,
  name: "get_scheduled_job",
  since: 1,
  access: "workspace",
  read: true,
  args: scheduleIdArgs,
  result: ScheduledJobSchema,
  critical: [],
});

export const createScheduledJobCommand = defineCommand({
  domain: systemDomain,
  name: "create_scheduled_job",
  since: 1,
  access: "workspace",
  read: false,
  args: Schema.Struct({
    requestId: optionalUnknown,
    ...scheduleTimingFields,
    paused: optionalUnknown,
    action: optionalUnknown,
  }),
  result: ScheduledJobCreateResultSchema,
  critical: ["requestId", "on"],
});

export const updateScheduledJobCommand = defineCommand({
  domain: systemDomain,
  name: "update_scheduled_job",
  since: 1,
  access: "workspace",
  read: false,
  args: Schema.Struct({
    scheduleId: optionalUnknown,
    ...scheduleTimingFields,
    action: optionalUnknown,
    expectedRevision: optionalUnknown,
  }),
  result: ScheduledJobSchema,
  critical: ["expectedRevision", "on"],
});

export const pauseScheduledJobCommand = defineCommand({
  domain: systemDomain,
  name: "pause_scheduled_job",
  since: 1,
  access: "workspace",
  read: false,
  args: scheduleIdArgs,
  result: ScheduledJobSchema,
  critical: [],
});

export const resumeScheduledJobCommand = defineCommand({
  domain: systemDomain,
  name: "resume_scheduled_job",
  since: 1,
  access: "workspace",
  read: false,
  args: scheduleIdArgs,
  result: ScheduledJobSchema,
  critical: [],
});

export const runScheduledJobCommand = defineCommand({
  domain: systemDomain,
  name: "run_scheduled_job",
  since: 1,
  access: "workspace",
  read: false,
  args: scheduleIdArgs,
  result: ScheduledJobRunResultSchema,
  critical: [],
});

export const deleteScheduledJobCommand = defineCommand({
  domain: systemDomain,
  name: "delete_scheduled_job",
  since: 1,
  access: "workspace",
  read: false,
  args: scheduleIdArgs,
  result: ScheduledJobDeleteResultSchema,
  critical: [],
});

/** The catalogue of events an automation can wait for. */
export const listAutomationEventsCommand = defineCommand({
  domain: systemDomain,
  name: "list_automation_events",
  since: 1,
  access: "workspace",
  read: true,
  args: NoArgs,
  result: AutomationCatalogueSchema,
  critical: [],
});

/** Current values of one field of one event, for a person to choose from. */
export const listAutomationEventChoicesCommand = defineCommand({
  domain: systemDomain,
  name: "list_automation_event_choices",
  since: 1,
  access: "workspace",
  read: true,
  args: Schema.Struct({
    event: Schema.String,
    field: Schema.String,
    projectId: optionalUnknown,
  }),
  result: AutomationChoicesSchema,
  critical: [],
});

export const dismissAutomationNoticeCommand = defineCommand({
  domain: systemDomain,
  name: "dismiss_automation_notice",
  since: 1,
  access: "workspace",
  read: false,
  args: Schema.Struct({ scheduleId: Schema.String, noticeId: Schema.String }),
  result: ScheduledJobSchema,
  critical: [],
});

// --- Disk usage and worktree locations --------------------------------------

export const listDiskUsageEnvironmentsCommand = defineCommand({
  domain: systemDomain,
  name: "list_disk_usage_environments",
  since: 1,
  access: "workspace",
  read: true,
  args: NoArgs,
  result: Schema.Array(DiskUsageEnvironmentSummarySchema),
  critical: [],
});

export const listProjectGitMirrorUsageCommand = defineCommand({
  domain: systemDomain,
  name: "list_project_git_mirror_usage",
  since: 1,
  access: "workspace",
  read: true,
  args: NoArgs,
  result: Schema.Array(ProjectGitMirrorUsageSchema),
  critical: [],
});

export const getEnvironmentDiskUsageCommand = defineCommand({
  domain: systemDomain,
  name: "get_environment_disk_usage",
  since: 1,
  access: "workspace",
  read: true,
  args: Schema.Struct({ environmentId: Schema.String, refresh: optionalUnknown }),
  result: EnvironmentDiskUsageSchema,
  critical: [],
});

export const getWorktreeLocationsCommand = defineCommand({
  domain: systemDomain,
  name: "get_worktree_locations",
  since: 1,
  access: "workspace",
  read: true,
  args: NoArgs,
  result: WorktreeLocationsSnapshotSchema,
  critical: [],
});

/** Replaces both settings; an absent or null one goes back to its default. */
export const updateWorktreeLocationsCommand = defineCommand({
  domain: systemDomain,
  name: "update_worktree_locations",
  since: 1,
  access: "admin",
  read: false,
  args: Schema.Struct({ environments: optionalUnknown, dev: optionalUnknown }),
  result: WorktreeLocationsSnapshotSchema,
  critical: [],
});

// --- Resource manifests -----------------------------------------------------

/** The changed resource scopes after `cursor`, bounded by `highWater`. */
export const getScopedResourceRevisionManifestCommand = defineCommand({
  domain: systemDomain,
  name: "get_scoped_resource_revision_manifest",
  since: 1,
  access: "workspace",
  read: true,
  args: Schema.Struct({
    knownGeneration: optionalUnknown,
    cursor: optionalUnknown,
    highWater: optionalUnknown,
    knownRevisions: optionalUnknown,
  }),
  result: ScopedResourceRevisionManifestSchema,
  critical: [],
});

/** The authoritative snapshots of at most 32 changed scopes, each with its revision. */
export const getScopedResourceSnapshotsCommand = defineCommand({
  domain: systemDomain,
  name: "get_scoped_resource_snapshots",
  since: 1,
  access: "workspace",
  read: true,
  args: Schema.Struct({ changes: optionalUnknown }),
  result: ScopedResourceSnapshotBatchSchema,
  critical: [],
});

// --- Self-improvement ---------------------------------------------------------

/**
 * Self-improvement status for Settings → Self-improvement: settings, the run in
 * progress, the last run's summary, tracked tickets and themes. The machine's
 * own (admin): it reads this machine's diagnostics and conversations.
 */
export const getSelfImprovementStatusCommand = defineCommand({
  domain: systemDomain,
  name: "get_self_improvement_status",
  since: 1,
  access: "admin",
  read: true,
  args: Schema.Struct({}),
  result: ownedObject<SelfImprovementStatus>(),
  critical: [],
});

/** Starts a run in the background; answers at once with whether it started. */
export const runSelfImprovementCommand = defineCommand({
  domain: systemDomain,
  name: "run_self_improvement",
  since: 1,
  access: "admin",
  read: false,
  args: Schema.Struct({ dryRun: Schema.optionalKey(Schema.Boolean) }),
  result: ownedObject<SelfImprovementRunStart>(),
  critical: ["dryRun"],
});

/**
 * Leaf side of a fleet self-improvement run (docs/architecture/self-improvement.md,
 * "Leaf nodes"), called by an attached command node over its link only: never
 * routed, granted or relayed (`node-routing.ts`). This machine's diagnostics
 * bundle, without debug logs, as base64. The caller reads it with the same
 * bounded reader as its own. A machine that predates the command answers
 * `unknown-command` and takes no part.
 */
export const collectSelfImprovementDiagnosticsCommand = defineCommand({
  domain: systemDomain,
  name: "collect_self_improvement_diagnostics",
  since: 2,
  access: "internal",
  read: false,
  args: Schema.Struct({ controllerId: optionalUnknown }),
  result: Schema.Struct({ archive: Schema.optionalKey(Schema.String) }),
  critical: [],
});

/**
 * Leaf side, as above: the unread parts of this machine's settled Claude Code
 * and Codex conversations after the read positions the command node keeps for
 * it (`cursor`), rendered and redacted as the command node renders its own, up
 * to `maxSegments`. Read-only: the leaf keeps no record of what it sent, so a
 * run that fails before saving its positions reads the same parts next time.
 * Parts and positions are parsed by the caller.
 */
export const collectSelfImprovementConversationsCommand = defineCommand({
  domain: systemDomain,
  name: "collect_self_improvement_conversations",
  since: 2,
  access: "internal",
  read: false,
  args: Schema.Struct({
    controllerId: optionalUnknown,
    cursor: optionalUnknown,
    maxSegments: optionalUnknown,
  }),
  result: Schema.Struct({
    segments: Schema.optionalKey(Schema.Array(Schema.Unknown)),
    skipped: Schema.optionalKey(Schema.Array(Schema.Unknown)),
    waiting: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
    filesChecked: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  }),
  critical: [],
});

/** Every defined `system` command. */
export const SYSTEM_COMMANDS = [
  recordDomainAdapterUsageCommand,
  getSelfImprovementStatusCommand,
  runSelfImprovementCommand,
  collectSelfImprovementDiagnosticsCommand,
  collectSelfImprovementConversationsCommand,
  getFleetUpdateCommand,
  startFleetUpdateCommand,
  getFleetUpdatePolicyCommand,
  setFleetUpdatePolicyCommand,
  getAppVersionCommand,
  getSystemUsageCommand,
  getMachineLoadCommand,
  readOrkestratorHomeCommand,
  getEnvironmentProcessUsageCommand,
  getRecurringWorkDiagnosticsCommand,
  getCompatibilityPathUsageCommand,
  getDatabaseStatsCommand,
  getProgressiveReadMetricsCommand,
  getArtifactMetricsCommand,
  planDiagnosticsBundleCommand,
  planDiagnosticsBundleWithContainerLogsCommand,
  readDiagnosticsBundleCommand,
  reconcileWorkflowSchedulingCommand,
  recordRendererErrorsCommand,
  greetCommand,
  getHostMaintenanceCommand,
  getHostRestartImpactCommand,
  requestHostUpdateCheckCommand,
  requestHostUpdateCommand,
  cancelHostUpdateCommand,
  requestHostRestartCommand,
  cancelHostRestartCommand,
  startHostToolchainRepairCommand,
  startHostImageUpdateCommand,
  setHostUpdateChannelCommand,
  setHostGhChannelCommand,
  getBugReportCommand,
  createBugReportCommand,
  assignBugReportAgentCommand,
  saveBugReportScreenshotCommand,
  writeBugReportAttachmentCommand,
  fileBugReportCommand,
  markBugReportFiledCommand,
  discardBugReportCommand,
  listScheduledJobsCommand,
  getScheduledJobCommand,
  createScheduledJobCommand,
  updateScheduledJobCommand,
  pauseScheduledJobCommand,
  resumeScheduledJobCommand,
  runScheduledJobCommand,
  deleteScheduledJobCommand,
  listAutomationEventsCommand,
  listAutomationEventChoicesCommand,
  dismissAutomationNoticeCommand,
  listDiskUsageEnvironmentsCommand,
  listProjectGitMirrorUsageCommand,
  getEnvironmentDiskUsageCommand,
  getWorktreeLocationsCommand,
  updateWorktreeLocationsCommand,
  getScopedResourceRevisionManifestCommand,
  getScopedResourceSnapshotsCommand,
  pushSetSubscriptionsCommand,
  getPushMetricsCommand,
  setTerminalStreamEventsCommand,
] as const;
