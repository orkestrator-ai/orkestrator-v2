import { MAX_LIFECYCLE_RECORD_BYTES } from "@orkestrator/protocol/container-lifecycle";
import { isEnvironmentReadyForAgents } from "@orkestrator/protocol/environment-readiness";
import { parseResourceLimits } from "@orkestrator/protocol/container-resources";
import * as shared from "./shared.js";
import {
  MAX_INITIAL_PROMPT_ATTACHMENT_STORAGE_BYTES,
  serializedInitialPromptAttachmentBytes,
  toDurableInitialPromptAttachments,
} from "@orkestrator/protocol/initial-prompt-attachments";
import {
  LEGACY_ENVIRONMENT_AGENT_KEYS,
  migrateEnvironmentAgentSettings,
} from "./agent-settings.js";
import { isEmptyAgentSettings, normalizeAgentSettings } from "@orkestrator/protocol/agent-settings";
import { isAgentPlatform } from "@orkestrator/protocol/agent-platforms";
import { isTrustedUserPromptPresentation } from "@orkestrator/protocol/review-evidence-frames";
import { isEnvironmentInteractionMode } from "@orkestrator/protocol/environment-interaction";
import { withoutUrlCredentials } from "@orkestrator/protocol/git-remote-url";
import { normalizeProjectIcon } from "@orkestrator/protocol/project-icon";
import {
  resolveProjectArrangementIntent,
  type ProjectArrangementIntent,
} from "@orkestrator/protocol/project-arrangement";
import { isPrMergeability, parsePrPipelineResult } from "@orkestrator/protocol/pr-merge-readiness";
import { parseEnvironmentDiffBaseOverride } from "@orkestrator/protocol/diff-stats";
import {
  isEnvironmentAttentionReason,
  isFinishedAttentionReason,
  isInputNeededAttentionReason,
  preferredUnreadReason,
} from "@orkestrator/protocol/environment-attention";
import { MAX_USER_REQUESTS, isEnvironmentDeletionStep } from "@orkestrator/protocol/node-summaries";
import type { AgentActivityCompletionOutcome, EnvironmentUnreadReason } from "../models.js";
import {
  AGENT_ACTIVITY_MAX_FUTURE_SKEW_MS,
  AGENT_ACTIVITY_SOURCES,
  AGENT_ACTIVITY_STATES,
  FRONTEND_AGENT_ACTIVITY_LEASE_MS,
  MAX_FRONTEND_AGENT_ACTIVITY_OBSERVERS,
  agentActivityStructureFingerprint,
  aggregateEnvironmentAgentActivity,
  frontendAgentActivityObserverKey,
  isAgentActivityTimestamp,
  isClaudeModelCatalogSnapshot,
  isInitialPromptImageAttachment,
  isNonBlankString,
  isOneOf,
  isPortMapping,
  isPortNumber,
  isPositiveInteger,
  isRecord,
  isStartupAgentSession,
  isTabTeardownKind,
  nextAgentActivityTimestamp,
  parseUsableAgentActivityTime,
  readAgentActivitySources,
  readFrontendAgentActivityObservers,
} from "./shared.js";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";

const log = createLogger("storage");
type AgentInteractionOrigin = shared.AgentInteractionOrigin;
type AgentInteractionPolicy = shared.AgentInteractionPolicy;
type AgentInteractionResolutionJournal = shared.AgentInteractionResolutionJournal;
type StoredDesktopConnections = shared.StoredDesktopConnections;
type FeaturePlanningRecord = shared.FeaturePlanningRecord;
type BuildPipelineAgent = shared.BuildPipelineAgent;
type PaneLayoutMergeInput = shared.PaneLayoutMergeInput;
type PaneLayoutSelectionIntent = shared.PaneLayoutSelectionIntent;
type ConditionalResourceSnapshot<T> = shared.ConditionalResourceSnapshot<T>;
type ResourceChange = shared.ResourceChange;
type ResourceKind = shared.ResourceKind;
type ResourceManifestKind = shared.ResourceManifestKind;
type ResourceRevisionManifest = shared.ResourceRevisionManifest;
type ResourceRevisionMap = shared.ResourceRevisionMap;
type ResourceSnapshotRevision = shared.ResourceSnapshotRevision;
type AgentModel = shared.AgentModel;
type AgentActivityState = shared.AgentActivityState;
type AgentActivitySource = shared.AgentActivitySource;
type AgentModelCatalogCache = shared.AgentModelCatalogCache;
type AppConfig = shared.AppConfig;
type ClaudeModelCatalogSnapshot = shared.ClaudeModelCatalogSnapshot;
type ClaudeModelCatalogEntry = shared.ClaudeModelCatalogEntry;
type CodexModelCatalogEntry = shared.CodexModelCatalogEntry;
type CodexReasoningEffort = shared.CodexReasoningEffort;
type Environment = shared.Environment;
type EnvironmentStatus = shared.EnvironmentStatus;
type EnvironmentType = shared.EnvironmentType;
type OpenCodeModelCatalogEntry = shared.OpenCodeModelCatalogEntry;
type OpenCodeModelCatalogSnapshot = shared.OpenCodeModelCatalogSnapshot;
type PortMapping = shared.PortMapping;
type PrState = shared.PrState;
type Project = shared.Project;
type PersistedPaneLayout = shared.PersistedPaneLayout;
type PersistedMultiReviewWorkflow = shared.PersistedMultiReviewWorkflow;
type PersistedBuildPipeline = shared.PersistedBuildPipeline;
type PersistedNativeAgentSession = shared.PersistedNativeAgentSession;
type PersistedNativeAgentPendingDispatch = shared.PersistedNativeAgentPendingDispatch;
type PersistedComposeDraft = shared.PersistedComposeDraft;
type PersistedFileDraft = shared.PersistedFileDraft;
type PersistedPromptQueue = shared.PersistedPromptQueue;
type PersistedAgentHandoff = shared.PersistedAgentHandoff;
type RepositoryConfig = shared.RepositoryConfig;
type Session = shared.Session;
type SessionType = shared.SessionType;
type JsonRecord = shared.JsonRecord;
type KanbanComment = shared.KanbanComment;
type KanbanImage = shared.KanbanImage;
type KanbanStatus = shared.KanbanStatus;
type MutablePaneLayoutLeaf = shared.MutablePaneLayoutLeaf;
type KanbanTask = shared.KanbanTask;
type ProjectNotes = shared.ProjectNotes;
type FeaturePlanStatus = shared.FeaturePlanStatus;
type FeaturePlanMessage = shared.FeaturePlanMessage;
type FeatureStoryCard = shared.FeatureStoryCard;
type FeaturePlan = shared.FeaturePlan;
type LinearAuth = shared.LinearAuth;
type LinearCompletionComment = shared.LinearCompletionComment;
type GitHubCompletionComment = shared.GitHubCompletionComment;
type LoadedNativeAgentSessions = shared.LoadedNativeAgentSessions;
type PersistedOpenCodeModelCatalogStore = shared.PersistedOpenCodeModelCatalogStore;
type ResourceChangeListener = shared.ResourceChangeListener;

import type { WorktreeMoveRecord } from "../models.js";
import { createHash } from "node:crypto";
import path from "node:path";
import { normalizeProjectFolderName } from "@orkestrator/protocol/project-folders";
import type { StorageContext } from "./context.js";
import type { StorageFiles } from "./files.js";
import { FrozenStoreSnapshot } from "./frozen-snapshot.js";
import type { StorageRepositories } from "./repositories.js";
import {
  NoStoredProjectsError,
  type RemovedProjectSweepResult,
} from "./kanban-removed-projects.js";
import type { LegacyJsonItemCleanup } from "./stores.js";

/**
 * Writes a folder assignment onto a project record.
 *
 * The key is deleted rather than set to null when membership is cleared, so a
 * project that has never been foldered and one that was dragged back out
 * serialize identically. That keeps projects.json from accumulating a null
 * folder on every record the first time anyone uses the feature.
 */
export function applyProjectFolder(project: Project, folder: unknown): void {
  const normalized = normalizeProjectFolderName(folder);
  if (normalized) project.folder = normalized;
  else delete project.folder;
}

/** Move folder members and rewrite `order`; ids the store no longer has are skipped. */
function applyProjectArrangement(
  projects: Project[],
  arrangement: {
    projectIds: readonly string[];
    folders: Readonly<Record<string, string | null>>;
  },
): void {
  const byId = new Map(projects.map((project) => [project.id, project]));
  for (const [projectId, folder] of Object.entries(arrangement.folders)) {
    const project = byId.get(projectId);
    // A project deleted by another client is not an error here: the caller
    // computed this arrangement against a snapshot that still had it, and
    // failing the whole write would discard every other move it made.
    if (project) applyProjectFolder(project, folder);
  }

  const provided = new Set(arrangement.projectIds);
  for (const [index, id] of arrangement.projectIds.entries()) {
    const project = byId.get(id);
    if (project) project.order = index;
  }

  let order = arrangement.projectIds.length;
  for (const project of projects) {
    if (!provided.has(project.id)) project.order = order++;
  }
}

/** Sets or clears a project's sidebar icon; blank or null clears it. */
export function applyProjectIcon(project: Project, icon: unknown): void {
  if (icon === null || icon === undefined || icon === "") {
    delete project.icon;
    return;
  }
  const normalized = normalizeProjectIcon(icon);
  if (!normalized) throw new Error("Project icon must be a small PNG, JPEG, WebP or GIF image");
  project.icon = normalized;
}

/** Validates a durable environment-move record; paths are absolute and bounded. */
export function parseWorktreeMoveRecord(value: unknown): WorktreeMoveRecord {
  if (!isRecord(value)) throw new Error("Invalid worktree move record");
  const absolute = (field: string, candidate: unknown): string => {
    if (
      typeof candidate !== "string" ||
      !path.isAbsolute(candidate) ||
      candidate.length > 4096 ||
      candidate.includes("\0")
    ) {
      throw new Error(`Invalid worktree move ${field}`);
    }
    return candidate;
  };
  if (value.phase !== "moving" && value.phase !== "copied" && value.phase !== "committed") {
    throw new Error("Invalid worktree move phase");
  }
  if (typeof value.startedAt !== "string" || value.startedAt.length > 64) {
    throw new Error("Invalid worktree move start time");
  }
  if (value.removeSource !== undefined && typeof value.removeSource !== "boolean") {
    throw new Error("Invalid worktree move source cleanup flag");
  }
  if (value.sourceCleaned !== undefined && typeof value.sourceCleaned !== "boolean")
    throw new Error("Invalid worktree move cleanup completion");
  if (
    value.sourceIdentity !== undefined &&
    (!isRecord(value.sourceIdentity) ||
      !Number.isSafeInteger(value.sourceIdentity.dev) ||
      !Number.isSafeInteger(value.sourceIdentity.ino) ||
      (value.sourceIdentity.dev as number) < 0 ||
      (value.sourceIdentity.ino as number) < 0 ||
      (value.sourceIdentity.birthtimeMs !== undefined &&
        (typeof value.sourceIdentity.birthtimeMs !== "number" ||
          !Number.isFinite(value.sourceIdentity.birthtimeMs) ||
          value.sourceIdentity.birthtimeMs <= 0)))
  )
    throw new Error("Invalid worktree move source identity");
  let submodules: WorktreeMoveRecord["submodules"];
  if (value.submodules !== undefined) {
    if (!Array.isArray(value.submodules) || value.submodules.length > 10_000) {
      throw new Error("Invalid worktree move submodules");
    }
    submodules = value.submodules.map((entry: unknown) => {
      const relative = isRecord(entry) ? entry.path : undefined;
      if (
        !isRecord(entry) ||
        typeof relative !== "string" ||
        !relative ||
        path.isAbsolute(relative) ||
        relative.length > 4096 ||
        relative.includes("\0") ||
        relative.split(/[\\/]/).some((segment) => segment === "" || segment === "..")
      ) {
        throw new Error("Invalid worktree move submodule path");
      }
      return { path: relative, gitDir: absolute("submodule git dir", entry.gitDir) };
    });
  }
  return {
    from: absolute("source", value.from),
    to: absolute("destination", value.to),
    ...(value.staging === undefined ? {} : { staging: absolute("staging path", value.staging) }),
    ...(value.fromCanonical === undefined
      ? {}
      : { fromCanonical: absolute("canonical source", value.fromCanonical) }),
    ...(value.fromRoot === undefined ? {} : { fromRoot: absolute("source root", value.fromRoot) }),
    ...(value.removeSource === undefined ? {} : { removeSource: value.removeSource === true }),
    ...(value.sourceIdentity === undefined
      ? {}
      : { sourceIdentity: value.sourceIdentity as WorktreeMoveRecord["sourceIdentity"] }),
    ...(value.sourceCleaned === undefined ? {} : { sourceCleaned: value.sourceCleaned === true }),
    ...(submodules ? { submodules } : {}),
    phase: value.phase,
    startedAt: value.startedAt,
  };
}

export type StorageLayerTypes = [
  AgentInteractionOrigin,
  AgentInteractionPolicy,
  AgentInteractionResolutionJournal,
  StoredDesktopConnections,
  FeaturePlanningRecord,
  BuildPipelineAgent,
  PaneLayoutMergeInput,
  PaneLayoutSelectionIntent,
  ConditionalResourceSnapshot<unknown>,
  ResourceChange,
  ResourceKind,
  ResourceManifestKind,
  ResourceRevisionManifest,
  ResourceRevisionMap,
  ResourceSnapshotRevision,
  AgentModel,
  AgentActivityState,
  AgentActivitySource,
  AgentModelCatalogCache,
  AppConfig,
  ClaudeModelCatalogSnapshot,
  ClaudeModelCatalogEntry,
  CodexModelCatalogEntry,
  CodexReasoningEffort,
  Environment,
  EnvironmentStatus,
  EnvironmentType,
  OpenCodeModelCatalogEntry,
  OpenCodeModelCatalogSnapshot,
  PortMapping,
  PrState,
  Project,
  PersistedPaneLayout,
  PersistedMultiReviewWorkflow,
  PersistedBuildPipeline,
  PersistedNativeAgentSession,
  PersistedNativeAgentPendingDispatch,
  PersistedComposeDraft,
  PersistedFileDraft,
  PersistedPromptQueue,
  PersistedAgentHandoff,
  RepositoryConfig,
  Session,
  SessionType,
  JsonRecord,
  KanbanComment,
  KanbanImage,
  KanbanStatus,
  MutablePaneLayoutLeaf,
  KanbanTask,
  ProjectNotes,
  FeaturePlanStatus,
  FeaturePlanMessage,
  FeatureStoryCard,
  FeaturePlan,
  LinearAuth,
  LinearCompletionComment,
  GitHubCompletionComment,
  LoadedNativeAgentSessions,
  PersistedOpenCodeModelCatalogStore,
  ResourceChangeListener,
];

const MAX_PROJECT_REMOVAL_FENCES = 1_000;
const ENVIRONMENTS_STORE = "environments";
const FULL_COMMIT_SHA = /^[0-9a-f]{40}$/i;

/**
 * One-release migration for records written before setupPhase existed. The
 * backend remains authoritative even before the next mutation persists the
 * normalized fields.
 */
function normalizeStoredEnvironment(environment: Environment): void {
  environment.setupPhase ??= environment.setupScriptsComplete ? "ready" : "pending";
  environment.setupOverride ??= false;
  // Fold the five per-platform agent fields onto the shared tier shape. The
  // legacy keys are deleted here rather than left beside the new block, so
  // a stale value cannot be read back by anything that still remembers the
  // old name and the two shapes cannot drift while both sit on disk.
  const migrated = migrateEnvironmentAgentSettings(
    environment as unknown as Record<string, unknown>,
  );
  // Absence already means "inherit everything", so an empty tier is not
  // written back onto every environment record.
  if (isEmptyAgentSettings(migrated)) delete environment.agentSettings;
  else environment.agentSettings = migrated;
  for (const key of LEGACY_ENVIRONMENT_AGENT_KEYS) {
    delete (environment as unknown as Record<string, unknown>)[key];
  }
}

/**
 * Whether lighting the badge with `reasonAfter` is an attention edge: the badge
 * was dark, or it was lit for work that needs no answer and an agent now needs
 * the user's input. A question while a question is already shown stays quiet.
 */
function raisesAttention(
  unreadBefore: boolean,
  reasonBefore: EnvironmentUnreadReason | undefined,
  reasonAfter: EnvironmentUnreadReason | undefined,
): boolean {
  if (!unreadBefore) return true;
  return isInputNeededAttentionReason(reasonAfter) && !isInputNeededAttentionReason(reasonBefore);
}

/** At most this many sessions are attributed to one unread badge. */
const MAX_UNREAD_SESSION_KEYS = 32;
/** A logical session key longer than this is not attributed. */
const MAX_UNREAD_SESSION_KEY_LENGTH = 2_048;

function isUnreadSessionKey(value: unknown): value is string {
  return (
    typeof value === "string" && value.length > 0 && value.length <= MAX_UNREAD_SESSION_KEY_LENGTH
  );
}

type UnreadSessionEntry = NonNullable<Environment["unreadSessionEntries"]>[number];

function unreadSessions(environment: Environment): UnreadSessionEntry[] {
  if (!environment.hasUnreadWork) return [];
  return (
    environment.unreadSessionEntries ??
    (environment.unreadSessionKeys ?? []).filter(isUnreadSessionKey).map((sessionKey) => ({
      sessionKey,
      reason: environment.unreadReason ?? "agent_finished",
      activityAt: environment.lastActivityAt ?? new Date(0).toISOString(),
    }))
  );
}

function unreadEnvironmentReason(environment: Environment): EnvironmentUnreadReason | undefined {
  if (!environment.hasUnreadWork) return undefined;
  return (
    environment.unreadEnvironmentReason ??
    (environment.unreadSessionKeys?.length || environment.unreadSessionOverflow
      ? undefined
      : (environment.unreadReason ?? "marked_unread"))
  );
}

/** Publish the compatibility fields and the entries in the same durable write. */
function writeUnreadWork(
  environment: Environment,
  sessions: UnreadSessionEntry[],
  environmentReason: EnvironmentUnreadReason | undefined,
  overflow = false,
): void {
  environment.unreadRevision = (environment.unreadRevision ?? 0) + 1;
  environment.hasUnreadWork = sessions.length > 0 || environmentReason !== undefined || overflow;
  if (sessions.length) {
    environment.unreadSessionEntries = sessions;
    environment.unreadSessionKeys = sessions.map(({ sessionKey }) => sessionKey);
  } else {
    delete environment.unreadSessionEntries;
    delete environment.unreadSessionKeys;
  }
  if (environmentReason) environment.unreadEnvironmentReason = environmentReason;
  else delete environment.unreadEnvironmentReason;
  if (environmentReason !== "agent_failed") {
    delete environment.unreadEnvironmentFailureAt;
    delete environment.unreadEnvironmentFailureSource;
  }
  if (!isFinishedAttentionReason(environmentReason)) delete environment.unreadEnvironmentFinishedAt;
  if (overflow) environment.unreadSessionOverflow = true;
  else delete environment.unreadSessionOverflow;
  const reason = preferredUnreadReason(environmentReason, sessions, overflow);
  if (reason) environment.unreadReason = reason;
  else delete environment.unreadReason;
}

function attributeUnreadWork(
  environment: Environment,
  reason: EnvironmentUnreadReason,
  sessionKey?: string,
  source?: "build-pipeline",
): void {
  const sessions = unreadSessions(environment);
  const environmentReason = unreadEnvironmentReason(environment);
  const overflow = environment.unreadSessionOverflow === true;
  if (!isUnreadSessionKey(sessionKey)) {
    // The environment-wide entry represents the latest work in that source.
    // Retain a failure over a generic agent success from an aggregate edge.
    const next =
      reason === "agent_finished" && environmentReason === "agent_failed"
        ? environmentReason
        : reason;
    writeUnreadWork(environment, sessions, next, overflow);
    // Each recorded one is its own occurrence; a retained failure keeps its time.
    const recordedAt = environment.lastActivityAt ?? new Date().toISOString();
    if (reason === "agent_failed") {
      environment.unreadEnvironmentFailureAt = recordedAt;
      if (source) environment.unreadEnvironmentFailureSource = source;
      else delete environment.unreadEnvironmentFailureSource;
    } else if (isFinishedAttentionReason(next)) {
      environment.unreadEnvironmentFinishedAt = recordedAt;
    }
    return;
  }
  const remaining = sessions.filter((entry) => entry.sessionKey !== sessionKey);
  if (remaining.length >= MAX_UNREAD_SESSION_KEYS) {
    writeUnreadWork(environment, sessions, environmentReason, true);
    return;
  }
  const previous = sessions.find((entry) => entry.sessionKey === sessionKey);
  remaining.push({
    sessionKey,
    reason:
      reason === "agent_finished" && previous?.reason === "agent_failed" ? previous.reason : reason,
    activityAt: environment.lastActivityAt ?? new Date(0).toISOString(),
  });
  writeUnreadWork(environment, remaining, environmentReason, overflow);
}

/** A project still owns environments; removal would orphan them. */
export class ProjectHasEnvironmentsError extends Error {
  constructor(
    readonly projectId: string,
    readonly environmentCount: number,
  ) {
    super(`Project has ${environmentCount} environment(s); delete them before removing it`);
    this.name = "ProjectHasEnvironmentsError";
  }
}

/** A project's removal fence is held, so its registration can no longer be edited. */
export class ProjectRemovalInProgressError extends Error {
  constructor(readonly projectId: string) {
    super(`Project is being removed: ${projectId}`);
    this.name = "ProjectRemovalInProgressError";
  }
}

/** The project changed after its removal was reviewed; the registration is kept. */
export class ProjectChangedDuringRemovalError extends Error {
  constructor(readonly projectId: string) {
    super(`Project changed after its removal was reviewed: ${projectId}`);
    this.name = "ProjectChangedDuringRemovalError";
  }
}

/** A control request ID was reused with a different creation intent. */
export class ControlRequestConflictError extends Error {
  constructor(
    readonly controlRequestId: string,
    readonly environmentId: string,
  ) {
    super("controlRequestId was already used with a different environment request");
    this.name = "ControlRequestConflictError";
  }
}

/**
 * The Resolve request identity a re-check claim can replace. A launch that
 * fails before dispatch puts these back with the token it rolls back.
 */
export type PrResolveIdentity = Pick<
  Environment,
  | "autoMergeResolveRequestId"
  | "autoMergeResolveCompletedAt"
  | "autoMergeResolveHeadSha"
  | "autoMergeResolveBaseSha"
  | "autoMergeResolveRetryReason"
  | "resolveOutcomeRequestId"
>;

function prResolveIdentity(environment: Environment): PrResolveIdentity {
  return {
    autoMergeResolveRequestId: environment.autoMergeResolveRequestId,
    autoMergeResolveCompletedAt: environment.autoMergeResolveCompletedAt,
    autoMergeResolveHeadSha: environment.autoMergeResolveHeadSha,
    autoMergeResolveBaseSha: environment.autoMergeResolveBaseSha,
    autoMergeResolveRetryReason: environment.autoMergeResolveRetryReason,
    resolveOutcomeRequestId: environment.resolveOutcomeRequestId,
  };
}

export class ProjectsRepository {
  private readonly environmentsSnapshot: FrozenStoreSnapshot<Environment[]>;

  constructor(
    private readonly context: StorageContext,
    private readonly files: StorageFiles,
    private readonly repos: StorageRepositories,
  ) {
    this.environmentsSnapshot = new FrozenStoreSnapshot(context, {
      filePath: files.environmentsFile(),
      decodeRow: (parsed) => {
        normalizeStoredEnvironment(parsed as Environment);
        return parsed;
      },
      build: (rows) =>
        rows.map((row) => row.decoded as Environment).sort((a, b) => a.order - b.order),
      load: () => this.loadEnvironments(),
    });
  }

  /**
   * Every environment, sorted as {@link loadEnvironments} sorts them, from one
   * decoded copy shared per store revision (`FrozenStoreSnapshot`). For
   * read-only background callers: every environment object is frozen, so a
   * caller that changes one must use {@link loadEnvironments}. The array itself
   * is a fresh copy.
   */
  async readEnvironmentsSnapshot(): Promise<Environment[]> {
    return [...(await this.environmentsSnapshot.read())];
  }

  enqueueEnvironmentMutation<T>(operation: () => Promise<T>): Promise<T> {
    return this.context.serialize(this.files.environmentsFile(), "environment storage", operation);
  }

  /** Serializes every project-store read-modify-write across processes. */
  enqueueProjectMutation<T>(operation: () => Promise<T>): Promise<T> {
    return this.context.serialize(this.files.projectsFile(), "project storage", operation);
  }

  /**
   * Reserves one canonical local path for the complete repository creation
   * transaction. The hashed lease name avoids putting user paths in storage
   * or logs while still coordinating backend processes that share dataDir.
   *
   * The default acquire timeout covers one critical section: scratch creation
   * spans `git init`, a commit, `gh repo create` and a push (310s), and a path
   * key may be held across a 600s clone. Callers that nest a path-key wait
   * inside a Git-URL lock must pass a larger `acquireTimeoutMs` so a waiter
   * can outlast that composed hold. The stale threshold must survive a holder
   * whose event loop stalls — otherwise two backends enter and one rolls back
   * the other's work.
   */
  private static readonly PROJECT_CREATION_LOCK_STALE_MS = 90_000;

  private static readonly PROJECT_CREATION_LOCK_TIMEOUT_MS = 660_000;

  async withProjectCreationLock<T>(
    canonicalProjectPath: string,
    operation: () => Promise<T>,
    options?: { acquireTimeoutMs?: number },
  ): Promise<T> {
    const key = createHash("sha256").update(canonicalProjectPath).digest("hex");
    return this.context.serialize(
      this.context.file(path.join("project-creation-locks", key)),
      "project creation",
      operation,
      {
        staleMs: ProjectsRepository.PROJECT_CREATION_LOCK_STALE_MS,
        acquireTimeoutMs:
          options?.acquireTimeoutMs ?? ProjectsRepository.PROJECT_CREATION_LOCK_TIMEOUT_MS,
      },
    );
  }

  async loadProjects(): Promise<Project[]> {
    const projects = await this.context.loadJsonCached<Project[]>(
      this.files.projectsFile(),
      () => [],
    );
    return projects.sort((a, b) => a.order - b.order);
  }

  /**
   * `validate` runs inside the projects.json critical section, so a caller that
   * must reject against the *current* stored set — a duplicate local path, say
   * — cannot be raced by a concurrent writer between its own check and this
   * insert.
   */
  async addProject(
    project: Project,
    validate?: (projects: Project[]) => void | Promise<void>,
  ): Promise<Project> {
    const added = await this.enqueueProjectMutation(async () => {
      const projects = await this.loadProjects();
      if (projects.some((candidate) => candidate.gitUrl === project.gitUrl)) {
        throw new Error(`Duplicate project URL: ${project.gitUrl}`);
      }
      if (validate) await validate(projects);

      project.order = Math.max(-1, ...projects.map((item) => item.order)) + 1;
      this.context.updateStoreRow(this.files.projectsFile(), project.id, (current) => {
        if (current !== undefined) throw new Error(`Project exists: ${project.id}`);
        return { result: undefined, value: project };
      });
      return project;
    });
    this.context.changes.announce("project", project.id);
    return added;
  }

  /**
   * Remove a project's registration and this machine's data for it.
   *
   * Every cleanup step runs before the registration row is deleted, so a
   * failure keeps the project (and a retry finishes the steps, each of which
   * is idempotent). Once the row is gone the removal is complete: callers and
   * the restart reconciler read a missing registration as success. Only the
   * change announcement follows, and it never throws.
   *
   * `expect` is checked against the stored row under the project lock that
   * every project edit takes, so a reviewed removal never deletes a
   * registration edited since its review.
   */
  async removeProject(
    projectId: string,
    options: { expect?: (project: Project) => boolean } = {},
  ): Promise<void> {
    if (options.expect) await this.assertProjectUnchanged(projectId, options.expect);
    // The fence first: from here no ticket, sync snapshot, label, note or
    // plan can be added for it, so nothing lands behind the deletes below.
    this.repos.kanban.fenceProjectContent(projectId);
    this.repos.linear.fenceProjectWrites(projectId);
    try {
      // Its tickets, ticket images, labels, notes and feature plans go first
      // (#2295), so a failure keeps the project and a retry finishes them.
      await this.repos.kanban.deleteProjectContent(projectId);
      // Its pipelines normally went with its environments, taking their
      // completion comment records with them; these are any still listed.
      await this.repos.kanban.deleteCompletionCommentsForPipelines(
        (await this.repos.buildPipelines.listBuildPipelines(projectId)).map(
          (pipeline) => pipeline.id,
        ),
      );
      await this.repos.linear.deleteLinearPendingCommentsForProject(projectId);
      await this.repos.githubComments.deleteGitHubPendingCommentsForProject(projectId);
      this.repos.linear.deletePendingLinearMergedLabelsForProject(projectId);
      await this.repos.drafts.deleteComposeDraftsByProject(projectId);
      // A project's permission rules have nothing left to answer for (todo 0723 (retired)).
      try {
        this.repos.permissionRules.store().deleteForProject(projectId);
      } catch (error) {
        log.warn("permission-rules.cleanup-failed", {
          projectId,
          error: formatLogError(error, { message: false }),
        });
      }
      // Its template trust records and capability ceiling (item 109) go with it,
      // and the recovery drafts of any environment of it still listed.
      this.repos.graphTemplates.deleteGraphProjectSettings(projectId);
      try {
        for (const environment of await this.loadEnvironments()) {
          if (environment.projectId === projectId)
            this.repos.graphTemplates.deleteGraphEditorDraft(environment.id);
        }
      } catch (error) {
        log.warn("graph-editor.cleanup-failed", {
          projectId,
          error: formatLogError(error, { message: false }),
        });
      }
      // Its coordinator tab groups, upstream-merge decline, auto-merge setting
      // and coordinator action marks.
      this.repos.clientState.deleteProjectClientState(projectId);
      // So do the setup commands approved for it on this machine.
      this.repos.setupApprovals.deleteSetupApprovalsForProject(projectId);
      // And the pull requests its coordinator watched.
      this.repos.watchedPullRequests.deleteWatchedPullRequestsForProject(projectId);
      // And what its coordinator answered to status questions asked here.
      await this.repos.homeStatusRounds.deleteHomeStatusRepliesForProject(
        projectId,
        async () => (await this.repos.previewServices.getPreviewBackendIdentity()).instanceId,
      );
      await this.enqueueProjectMutation(async () => {
        this.context.database.transaction(() => {
          this.context.updateStoreRow(this.files.projectsFile(), projectId, (current) => {
            if (current === undefined) throw new Error(`Project not found: ${projectId}`);
            if (
              options.expect &&
              !(isRecord(current) && options.expect(current as unknown as Project))
            )
              throw new ProjectChangedDuringRemovalError(projectId);
            return { result: undefined, delete: true };
          });
          // What its finished builds and Multi Reviews left behind goes in the
          // same commit: work that ends during the removal may still record
          // itself until the project is gone, and refuses to after.
          this.repos.workHistory.deleteWorkHistoryForProject(projectId);
          this.repos.keptTestResults.deleteKeptTestResultsForProject(projectId);
        });
      });
    } catch (error) {
      // A project that stays keeps working; the fence of one that is gone stays.
      if (await this.getProject(projectId)) this.repos.kanban.releaseProjectContentFence(projectId);
      throw error;
    } finally {
      this.repos.linear.releaseProjectWriteFence(projectId);
    }
    try {
      this.context.changes.announce("project", projectId, undefined, undefined, true);
    } catch (error) {
      log.warn("project.remove-announce-failed", {
        projectId,
        error: formatLogError(error, { message: false }),
      });
    }
  }

  /**
   * Check a stored project under the project lock every edit takes. Throws
   * {@link ProjectChangedDuringRemovalError} when `expect` refuses it.
   */
  async assertProjectUnchanged(
    projectId: string,
    expect: (project: Project) => boolean,
  ): Promise<void> {
    await this.enqueueProjectMutation(async () => {
      const current = await this.getProject(projectId);
      if (!current) throw new Error(`Project not found: ${projectId}`);
      if (!expect(current)) throw new ProjectChangedDuringRemovalError(projectId);
    });
  }

  /**
   * Refuse an edit to a project whose removal fence is held. Called under the
   * project lock: a removal writes its fence before it checks the project
   * under that lock, so an edit either lands before that check (which then
   * refuses the removal) or sees the fence here.
   */
  async assertProjectEditable(projectId: string): Promise<void> {
    if ((await this.loadProjectRemovalFences())[projectId]) {
      throw new ProjectRemovalInProgressError(projectId);
    }
  }

  async getProject(projectId: string): Promise<Project | null> {
    const stored = this.context.loadStoreRow(this.files.projectsFile(), projectId);
    return isRecord(stored) && stored.id === projectId ? (stored as unknown as Project) : null;
  }

  /**
   * Commits one project as its own row, for a writer holding the project lease
   * that read it under that lease. A row gone since the read stays gone.
   */
  saveProject(project: Project): void {
    this.context.updateStoreRow(this.files.projectsFile(), project.id, (current) => {
      if (current === undefined) throw new Error(`Project not found: ${project.id}`);
      return { result: undefined, value: project };
    });
  }

  /** {@link saveProject} for several projects: one commit, and only changed rows are written. */
  private saveProjects(projects: readonly Project[]): void {
    this.context.database.transaction(() => {
      if (this.context.database.readStoreHeader("projects")?.mode === "document") {
        this.context.updateDocumentArrayRows<Project>(this.files.projectsFile(), (stored) => {
          stored.splice(0, stored.length, ...projects);
        });
      } else {
        for (const project of projects) this.saveProject(project);
      }
    });
  }

  /** Publish the checkout, project home and coordinator paths together under their leases. */
  async commitProjectMove(
    projectId: string,
    expectedPath: string,
    to: string,
    owners: ReadonlySet<string>,
  ): Promise<{ notifyError?: unknown }> {
    return this.enqueueProjectMutation(() =>
      this.enqueueEnvironmentMutation(async (): Promise<{ notifyError?: unknown }> => {
        await this.assertProjectEditable(projectId);
        const project = await this.getProject(projectId);
        if (!project || project.localPath !== expectedPath)
          throw new Error("The project's local path changed during the move.");
        const environments = await this.getEnvironmentsByProject(projectId);
        if (
          environments.length !== owners.size ||
          environments.some(
            (env) =>
              !owners.has(env.id) ||
              (env.status !== "stopped" && env.status !== "error") ||
              env.lifecycleOperation ||
              env.deletionRequestedAt ||
              env.agentActivityState === "working" ||
              env.agentActivityState === "waiting",
          )
        )
          throw new Error("The project's environments changed during the move. Try again.");
        if (
          (await this.loadProjects()).some(
            (other) => other.id !== projectId && other.localPath === to,
          )
        )
          throw new Error("Another project uses the destination.");
        const homes = environments
          .filter((env) => env.projectHome || env.worktreePath === expectedPath)
          .map((env) => ({ ...env, worktreePath: to }));
        // atomically() buffers row edits as whole stores. Keep row semantics
        // by reading under all three leases and committing synchronously.
        return this.repos.coordinators.enqueueCoordinatorMutation(async () => {
          const store = await this.repos.coordinators.loadCoordinatorStore();
          const status = store.workspaces[projectId]?.repositoryStatus;
          this.context.database.transaction(() => {
            if (status) {
              status.repositoryRoot = to;
              status.revision++;
              this.repos.coordinators.saveCoordinatorWorkspaceNow(store, projectId);
            }
            this.saveProject({
              ...project,
              localPath: to,
              gitUrl: project.gitUrl === expectedPath ? to : project.gitUrl,
            });
            for (const home of homes) this.saveEnvironment(home);
          });
          // Committed. A notification failure is reported, never mistaken for
          // a failed transaction that the caller would roll back.
          try {
            this.context.changes.announce("project", projectId);
            for (const home of homes)
              this.context.changes.announce("environment", home.id, projectId);
            if (store.workspaces[projectId])
              this.context.changes.announce("coordinator", projectId, projectId);
            return {};
          } catch (notifyError) {
            return { notifyError };
          }
        });
      }),
    );
  }

  async updateProject(
    projectId: string,
    updates: Partial<Pick<Project, "name" | "gitUrl" | "localPath" | "folder" | "icon">>,
    settings?: { check: (current: Project) => void; commitConfig: () => Promise<void> },
  ): Promise<Project> {
    const project = await this.enqueueProjectMutation(async () => {
      const project = await this.getProject(projectId);
      if (!project) throw new Error(`Project not found: ${projectId}`);
      settings?.check(project);
      await this.assertProjectEditable(projectId);
      if (typeof updates.gitUrl === "string") {
        // A repository that moved keeps its project: settings, environments,
        // and history are keyed by project id, not by remote URL.
        const gitUrl = withoutUrlCredentials(updates.gitUrl.trim());
        if (!gitUrl) throw new Error("Git URL cannot be empty");
        // Only a new remote has to be checked against the other projects.
        if (
          gitUrl !== project.gitUrl &&
          (await this.loadProjects()).some(
            (candidate) => candidate.id !== projectId && candidate.gitUrl === gitUrl,
          )
        ) {
          throw new Error(`Duplicate project URL: ${gitUrl}`);
        }
        project.gitUrl = gitUrl;
      }
      if (typeof updates.name === "string") project.name = updates.name;
      if ("localPath" in updates) project.localPath = updates.localPath ?? null;
      if ("folder" in updates) applyProjectFolder(project, updates.folder);
      if ("icon" in updates) applyProjectIcon(project, updates.icon);
      // The project lease spans config validation and publication. All project
      // validation precedes the first write to either store.
      if (settings) await settings.commitConfig();
      this.saveProject(project);
      return project;
    });
    this.context.changes.announce("project", projectId);
    return project;
  }

  async reorderProjects(projectIds: string[]): Promise<Project[]> {
    return this.arrangeProjects(projectIds);
  }

  /**
   * Reorders the sidebar and moves projects between folders in one write.
   *
   * A folder drag changes both at once — a project lands in a new folder *and*
   * at a new position — and the sidebar derives a folder's position from its
   * first member. Persisting the two halves as separate mutations would let a
   * client observe the intermediate state, in which the folder has jumped to
   * wherever the moved project used to be.
   */
  async arrangeProjects(
    projectIds: string[],
    folders: Readonly<Record<string, string | null>> = {},
  ): Promise<Project[]> {
    const projects = await this.enqueueProjectMutation(async () => {
      const projects = await this.loadProjects();
      applyProjectArrangement(projects, { projectIds, folders });
      this.saveProjects(projects);
      return projects.sort((a, b) => a.order - b.order);
    });
    for (const project of projects) this.context.changes.announce("project", project.id);
    return projects;
  }

  /**
   * Apply what the user did to the projects as they are now, under the store
   * lock. A client sends the gesture rather than an order it computed, so a
   * stale copy cannot undo another client's arrangement, and a folder rename
   * reaches every current member. A gesture that changes nothing writes nothing.
   */
  async arrangeProjectsByIntent(intent: ProjectArrangementIntent): Promise<Project[]> {
    let changed = false;
    const projects = await this.enqueueProjectMutation(async () => {
      const projects = await this.loadProjects();
      const ordered = [...projects].sort((a, b) => a.order - b.order);
      const arrangement = resolveProjectArrangementIntent(intent, ordered);
      if (!arrangement) return ordered;
      changed = true;
      applyProjectArrangement(projects, arrangement);
      this.saveProjects(projects);
      return projects.sort((a, b) => a.order - b.order);
    });
    if (changed) {
      for (const project of projects) this.context.changes.announce("project", project.id);
    }
    return projects;
  }

  /** Every project id, or a throw: a sweep must not read a lost store as "no projects". */
  async loadProjectIdsForCleanup(): Promise<Set<string>> {
    return this.projectIdsForCleanupNow();
  }

  /**
   * Deletes what projects removed before #2295 left behind: their
   * tickets, ticket images, deleted-ticket delivery records, labels, notes,
   * feature plans and sync bookkeeping, and the completion comment records of
   * pipelines that are gone (#2328, `sweepRemovedProjectRows`).
   *
   * Every decision reads the projects store strictly and completely
   * (`loadProjectIdsForCleanup`): an unreadable or invalid store refuses the
   * sweep, and so does one that is absent or holds no project at all
   * (`NoStoredProjectsError`), so a store that reads as empty never deletes
   * every project's tickets. A machine whose projects were all removed keeps
   * their rows until a project is added again.
   */
  async sweepRemovedProjectContent(): Promise<RemovedProjectSweepResult> {
    // Absent (a new install) is not damage, but there is nothing to compare with either.
    if (!this.context.loadStoreStrict<unknown>(this.files.projectsFile())) {
      throw new NoStoredProjectsError();
    }
    const liveProjects = () => {
      const ids = this.projectIdsForCleanupNow();
      if (!ids.size) throw new NoStoredProjectsError();
      return ids;
    };
    liveProjects();
    return this.repos.kanban.sweepRemovedProjectRows(liveProjects, () =>
      this.repos.buildPipelines.pipelineIdsForCleanupNow(),
    );
  }

  /** {@link loadProjectIdsForCleanup}, synchronous, for a check inside a transaction. */
  private projectIdsForCleanupNow(): Set<string> {
    const snapshot = this.context.loadStoreStrict<unknown>(this.files.projectsFile());
    if (!snapshot || !Array.isArray(snapshot.value)) {
      throw new Error("Project store is missing or invalid; cleanup refused");
    }
    const ids = new Set<string>();
    for (const project of snapshot.value) {
      if (!isRecord(project) || !isNonBlankString(project.id)) {
        throw new Error("Project owner is invalid; cleanup refused");
      }
      ids.add(project.id);
    }
    return ids;
  }

  /** Destructive reconciliation needs a complete owner set, never a fallback. */
  async loadEnvironmentIdsForCleanup(): Promise<Set<string>> {
    const snapshot = this.context.loadStoreStrict<unknown>(this.files.environmentsFile());
    if (!snapshot || !Array.isArray(snapshot.value)) {
      throw new Error("Environment store is missing or invalid; cleanup refused");
    }
    const ids = new Set<string>();
    for (const environment of snapshot.value) {
      if (!isRecord(environment) || !isNonBlankString(environment.id) || ids.has(environment.id)) {
        throw new Error("Environment owner is invalid; cleanup refused");
      }
      ids.add(environment.id);
    }
    return ids;
  }

  async loadEnvironments(): Promise<Environment[]> {
    const environments = await this.context.loadJsonCached<Environment[]>(
      this.files.environmentsFile(),
      () => [],
    );
    for (const environment of environments) normalizeStoredEnvironment(environment);
    return environments.sort((a, b) => a.order - b.order);
  }

  /**
   * Commits one environment as its own row, for a writer holding the environment
   * lease that read it under that lease. Launch attachments can contain full
   * base64 image payloads, so `archiveCleanup` names what the write removes from
   * the store's retired JSON copies. A row gone since the read stays gone.
   */
  saveEnvironment(environment: Environment, archiveCleanup?: LegacyJsonItemCleanup): void {
    this.context.updateStoreRow(
      this.files.environmentsFile(),
      environment.id,
      (current) => {
        if (current === undefined) throw new Error(`Environment not found: ${environment.id}`);
        return { result: undefined, value: environment };
      },
      { archiveCleanup },
    );
  }

  /** {@link saveEnvironment} for several environments, committed together. */
  private saveEnvironments(environments: readonly Environment[]): void {
    if (environments.length === 0) return;
    this.context.database.transaction(() => {
      for (const environment of environments) this.saveEnvironment(environment);
    });
  }

  /** The archive cleanup for a superseded attachment or a deleted environment. */
  private environmentArchiveCleanup(
    environmentId: string,
    removeEnvironment: boolean,
  ): LegacyJsonItemCleanup {
    return removeEnvironment
      ? { store: ENVIRONMENTS_STORE, kind: "delete-item", key: environmentId }
      : {
          store: ENVIRONMENTS_STORE,
          kind: "drop-item-field",
          key: environmentId,
          field: "initialPromptAttachments",
        };
  }

  /**
   * Finishes making superseded launch attachments (or a deleted environment
   * record) unrecoverable when the row write that removed them already
   * committed, so a retry has nothing left to write: the archive cleanup commits
   * alone, then the WAL frames that still hold the old row are discarded.
   */
  private finishEnvironmentScrub(environmentId: string, removeEnvironment: boolean): void {
    this.context.updateStoreRow(
      this.files.environmentsFile(),
      environmentId,
      () => ({ result: undefined }),
      { archiveCleanup: this.environmentArchiveCleanup(environmentId, removeEnvironment) },
    );
    this.context.scrubDeletedDatabaseContent();
  }

  async getEnvironmentsByProject(projectId: string): Promise<Environment[]> {
    return this.loadProjectEnvironments(projectId);
  }

  async getEnvironment(
    environmentId: string,
    options?: { unreadable?: "throw" },
  ): Promise<Environment | null> {
    return this.readEnvironmentRow(environmentId, options);
  }

  readEnvironmentRow(
    environmentId: string,
    options?: { unreadable?: "throw" },
  ): Environment | null {
    const file = this.files.environmentsFile();
    const stored = this.context.loadStoreRow(file, environmentId, options);
    if (!isRecord(stored) || stored.id !== environmentId) {
      if (
        options?.unreadable === "throw" &&
        (stored !== undefined || this.context.storeHeldAsDocument(file))
      ) {
        throw new Error("Environment record is unreadable");
      }
      return null;
    }
    const environment = stored as unknown as Environment;
    normalizeStoredEnvironment(environment);
    return environment;
  }

  private async requireEnvironment(environmentId: string): Promise<Environment> {
    const environment = await this.getEnvironment(environmentId);
    if (!environment) throw new Error(`Environment not found: ${environmentId}`);
    return environment;
  }

  /** One project's environments, sorted, read without decoding the other projects'. */
  private loadProjectEnvironments(projectId: string): Environment[] {
    const environments = this.context.loadStoreRowsByOwner<Environment>(
      this.files.environmentsFile(),
      projectId,
    );
    for (const environment of environments) normalizeStoredEnvironment(environment);
    return environments.sort((a, b) => a.order - b.order);
  }

  private projectRemovalFencesFile(): string {
    return this.context.file("project-removal-fences.json");
  }

  /**
   * Projects whose removal was admitted; read under the environment lock by
   * creates, and under the project lock by edits.
   */
  private async loadProjectRemovalFences(): Promise<Record<string, string>> {
    const value = await this.context.loadJsonCached<unknown>(
      this.projectRemovalFencesFile(),
      () => ({}),
    );
    if (!isRecord(value)) return {};
    const fences: Record<string, string> = {};
    for (const [projectId, requestedAt] of Object.entries(value)) {
      if (typeof requestedAt === "string") fences[projectId] = requestedAt;
    }
    return fences;
  }

  /**
   * Admit the removal of a project that has no environments.
   *
   * The emptiness check and the fence are written under the environment lock,
   * and `addEnvironment` consults the fence under the same lock, so a create
   * racing the removal either lands first (and the removal is refused) or is
   * refused itself. The fence outlives the removal, so a late create can never
   * attach an environment to a project that no longer exists.
   */
  async fenceEmptyProjectForRemoval(projectId: string, operationId?: string): Promise<void> {
    await this.enqueueEnvironmentMutation(async () => {
      const count = this.loadProjectEnvironments(projectId).length;
      if (count > 0) throw new ProjectHasEnvironmentsError(projectId, count);
      const fences = await this.loadProjectRemovalFences();
      // Keep the sortable timestamp prefix readable by earlier versions.
      // A reconciler for an older attempt must never lift its successor's fence.
      if (fences[projectId] && !operationId) return;
      fences[projectId] = new Date().toISOString() + (operationId ? "|" + operationId : "");
      const entries = Object.entries(fences)
        .sort(([, a], [, b]) => a.localeCompare(b))
        .slice(-MAX_PROJECT_REMOVAL_FENCES);
      await this.context.saveJson(this.projectRemovalFencesFile(), Object.fromEntries(entries));
    });
  }

  /** Undo a fence whose removal did not complete, so the project stays usable. */
  async releaseProjectRemovalFence(projectId: string, operationId?: string): Promise<void> {
    await this.enqueueEnvironmentMutation(async () => {
      const fences = await this.loadProjectRemovalFences();
      const fence = fences[projectId];
      if (!fence) return;
      const owner = fence.split("|")[1];
      if (owner && owner !== operationId) return;
      delete fences[projectId];
      await this.context.saveJson(this.projectRemovalFencesFile(), fences);
    });
  }

  async addEnvironment(environment: Environment): Promise<Environment> {
    return this.enqueueEnvironmentMutation(async () => {
      const siblings = this.loadProjectEnvironments(environment.projectId);
      if (environment.controlRequestId) {
        const existing = siblings.find(
          (candidate) => candidate.controlRequestId === environment.controlRequestId,
        );
        if (existing) {
          // Legacy records carry no fingerprint and cannot prove the intent
          // matches; they converge as before. A recorded fingerprint must match.
          if (
            existing.controlRequestFingerprint &&
            environment.controlRequestFingerprint &&
            existing.controlRequestFingerprint !== environment.controlRequestFingerprint
          ) {
            throw new ControlRequestConflictError(environment.controlRequestId, existing.id);
          }
          return existing;
        }
      }
      if ((await this.loadProjectRemovalFences())[environment.projectId]) {
        throw new Error(`Project is being removed: ${environment.projectId}`);
      }
      environment.order = Math.max(-1, ...siblings.map((item) => item.order)) + 1;
      this.context.updateStoreRow(this.files.environmentsFile(), environment.id, (current) => {
        if (current !== undefined) throw new Error(`Environment exists: ${environment.id}`);
        return { result: undefined, value: environment };
      });
      this.context.changes.announce("environment", environment.id, environment.projectId);
      return environment;
    });
  }

  /** Bounded terminal PR tombstones survive deletion and missed node events. */
  async getFinalEnvironmentPr(environmentId: string): Promise<{
    id: string;
    projectId: string;
    name: string;
    prUrl: string;
    prState: "merged" | "closed";
    finalPrState: true;
  } | null> {
    const rows = await this.context.loadJson<
      Array<{
        id: string;
        projectId: string;
        name: string;
        prUrl: string;
        prState: "merged" | "closed";
        finalPrState: true;
      }>
    >(this.files.environmentFinalPrFile(), () => []);
    return rows.find((row) => row.id === environmentId) ?? null;
  }

  /**
   * Keeps the names of an environment being deleted with its recorded usage,
   * which outlives it, so the usage pane can still say which environment and
   * project the usage came from. Best effort: a failure costs the label, never
   * the deletion.
   */
  private async labelRemovedEnvironmentUsage(environment: Environment): Promise<void> {
    try {
      const project = (await this.loadProjects()).find(
        (candidate) => candidate.id === environment.projectId,
      );
      this.repos.sessions.labelAgentUsageEnvironment(environment.id, {
        environmentName: environment.name,
        ...(project?.name ? { projectName: project.name } : {}),
      });
    } catch (error) {
      log.warn("usage.environment-label-failed", {
        environmentId: environment.id,
        error: formatLogError(error, { message: false }),
      });
    }
  }

  async removeEnvironment(environmentId: string): Promise<void> {
    return this.enqueueEnvironmentMutation(async () => {
      const removed = await this.getEnvironment(environmentId);
      if (!removed) {
        // A previous attempt may have committed the primary removal and then
        // failed while sanitizing retained backups. Keep deletion idempotent so
        // retrying can finish the privacy cleanup before preserving the public
        // not-found contract.
        this.finishEnvironmentScrub(environmentId, true);
        throw new Error(`Environment not found: ${environmentId}`);
      }
      if (removed.prUrl && (removed.prState === "merged" || removed.prState === "closed")) {
        const file = this.files.environmentFinalPrFile();
        const rows = await this.context.loadJson<Array<Record<string, unknown>>>(file, () => []);
        const final = {
          id: removed.id,
          projectId: removed.projectId,
          name: removed.name,
          prUrl: removed.prUrl,
          prState: removed.prState,
          finalPrState: true,
        };
        await this.context.saveSensitiveJson(file, [
          ...rows.filter((row) => row.id !== removed.id).slice(-999),
          final,
        ]);
      }
      await this.labelRemovedEnvironmentUsage(removed);
      // The archive cleanup commits with the removal, so a crash before it ran
      // replays it on the next open.
      this.context.updateStoreRow(
        this.files.environmentsFile(),
        environmentId,
        () => ({ result: undefined, delete: true }),
        { archiveCleanup: this.environmentArchiveCleanup(environmentId, true) },
      );
      // Its graph recovery draft (unsaved prompts and examples) goes with it.
      // After the row: a backup racing the removal is refused or swept by
      // the command's own owner re-check.
      this.repos.graphTemplates.deleteGraphEditorDraft(environmentId);
      this.context.scrubDeletedDatabaseContent();
      this.context.changes.announce(
        "environment",
        environmentId,
        removed.projectId,
        undefined,
        true,
      );
    });
  }

  async updateEnvironment(
    environmentId: string,
    updates: JsonRecord,
    shouldUpdate?: (environment: Readonly<Environment>) => boolean | Promise<boolean>,
  ): Promise<Environment> {
    return this.enqueueEnvironmentMutation(async () => {
      const environment = await this.requireEnvironment(environmentId);
      // Fence observations against mutations (for example a PR becoming merged)
      // under the same cross-process lock as the write. A caller-side read alone
      // leaves a gap while this mutation waits for admission.
      if (shouldUpdate && !(await shouldUpdate(environment))) return environment;
      const beforeJson = JSON.stringify(environment);

      if ("containerResourceLimits" in updates) {
        const value = updates.containerResourceLimits;
        if (value === null || value === undefined) {
          environment.containerResourceLimits = undefined;
        } else {
          if (!isRecord(value)) throw new Error("Invalid container resource limits");
          const parsed = parseResourceLimits(value);
          if (!parsed.ok)
            throw new Error(`Invalid container resource limit: ${parsed.field} ${parsed.reason}`);
          environment.containerResourceLimits = parsed.limits;
        }
      }

      const previousPrUrl = environment.prUrl;
      const previousPrState = environment.prState;
      const previousBranch = environment.branch;
      if (isNonBlankString(updates.name)) environment.name = updates.name;
      if (isNonBlankString(updates.branch)) environment.branch = updates.branch;
      if (
        "branchRevision" in updates &&
        typeof updates.branchRevision === "number" &&
        Number.isSafeInteger(updates.branchRevision) &&
        updates.branchRevision >= 0
      ) {
        environment.branchRevision = updates.branchRevision;
      }
      if (
        "status" in updates &&
        isOneOf(updates.status, ["running", "stopped", "error", "creating", "stopping"])
      ) {
        if (updates.status === "stopped" && environment.status !== "stopped") {
          environment.stopGeneration = (environment.stopGeneration ?? 0) + 1;
        }
        environment.status = updates.status;
        if (updates.status === "stopped" || updates.status === "error") {
          // Idempotent: re-stopping an environment whose activity is already
          // fully cleared must not bump the activity token, or the repeated
          // update could never take the equality bail-out below.
          const alreadyCleared =
            environment.agentActivityState === "idle" &&
            environment.hasWaitingNativeTab !== true &&
            isRecord(environment.agentActivitySources) &&
            Object.keys(environment.agentActivitySources).length === 0 &&
            isRecord(environment.frontendAgentActivityObservers) &&
            Object.keys(environment.frontendAgentActivityObservers).length === 0;
          if (!alreadyCleared) {
            environment.agentActivityState = "idle";
            environment.agentActivitySources = {};
            delete environment.hasWaitingNativeTab;
            environment.frontendAgentActivityObservers = {};
            environment.agentActivityUpdatedAt = nextAgentActivityTimestamp(
              environment.agentActivityUpdatedAt,
            );
          }
        }
      }
      if (
        "environmentType" in updates &&
        isOneOf(updates.environmentType, ["containerized", "local"])
      ) {
        environment.environmentType = updates.environmentType;
      }

      const optionalStringFields = [
        "worktreePath",
        "worktreeBaseDir",
        "initialPrompt",
        "initialAgentModel",
        "initialReasoningEffort",
        "prRecheckAfterAgentCompletionArmedAt",
        "pendingRenamePrompt",
        "createdFromCommit",
        "lastActivityAt",
        "deletionRequestedAt",
        "cleanupAfterMergeRequestedAt",
        "cleanupAfterMergeError",
        "deletionError",
        "autoMergeResolveCompletedAt",
        "autoMergeResolveHeadSha",
        "autoMergeResolveBaseSha",
        "autoMergeResolveRetryReason",
        "resolveOutcomeRequestId",
        "autoMergeResolveLastRequestId",
        "lifecycleOperationStartedAt",
        "setupSessionId",
        "setupStartedAt",
        "setupCompletedAt",
      ] as const;
      for (const field of optionalStringFields) {
        if (field in updates) {
          const value = updates[field];
          if (value === null || value === undefined || typeof value === "string") {
            (environment as unknown as Record<string, unknown>)[field] = value ?? undefined;
          }
        }
      }
      if ("deletionStep" in updates) {
        const value = updates.deletionStep;
        if (value === null || value === undefined) environment.deletionStep = undefined;
        else if (isEnvironmentDeletionStep(value)) environment.deletionStep = value;
      }
      if ("lifecycleError" in updates) {
        const value = updates.lifecycleError;
        if (value === null || value === undefined || typeof value === "string") {
          // Cleared as an explicit `null`, not `undefined`. Renderers merge
          // snapshots field-by-field and `JSON.stringify` drops undefined keys
          // entirely, so a cleared failure would arrive as an absent key and
          // leave the stale message on screen.
          environment.lifecycleError = value ?? null;
        }
      }
      if ("lifecycleRemedy" in updates) {
        const value = updates.lifecycleRemedy;
        // Explicit null, like lifecycleError; anything unknown is no remedy.
        environment.lifecycleRemedy = value === "use-https" ? value : null;
      } else if ("lifecycleError" in updates && environment.lifecycleRemedy) {
        // A remedy belongs to the failure it was checked against. Any other
        // write of the error (a retry clearing it, a different failure)
        // retires it, so no call site has to remember to.
        environment.lifecycleRemedy = null;
      }
      if ("diffBaseline" in updates) {
        const value = updates.diffBaseline;
        if (value === null || value === undefined) {
          // Explicit null, like lifecycleError: renderers merge field-by-field.
          environment.diffBaseline = null;
        } else if (
          isRecord(value) &&
          typeof value.createdFromCommit === "string" &&
          FULL_COMMIT_SHA.test(value.createdFromCommit) &&
          typeof value.commit === "string" &&
          FULL_COMMIT_SHA.test(value.commit)
        ) {
          environment.diffBaseline = {
            createdFromCommit: value.createdFromCommit.toLowerCase(),
            commit: value.commit.toLowerCase(),
          };
        } else {
          throw new Error("Invalid environment diff baseline");
        }
      }
      if ("diffBaseOverride" in updates) {
        const value = updates.diffBaseOverride;
        // Explicit null, like diffBaseline: renderers merge field-by-field.
        environment.diffBaseOverride =
          value === null || value === undefined ? null : parseEnvironmentDiffBaseOverride(value);
      }
      if ("worktreeMove" in updates) {
        const value = updates.worktreeMove;
        if (value === null || value === undefined) {
          environment.worktreeMove = undefined;
        } else {
          environment.worktreeMove = parseWorktreeMoveRecord(value);
        }
      }
      if ("lifecycleOperation" in updates) {
        if (updates.lifecycleOperation == null) {
          environment.lifecycleOperation = undefined;
        } else if (
          updates.lifecycleOperation === "deleting" ||
          updates.lifecycleOperation === "merging" ||
          updates.lifecycleOperation === "moving"
        ) {
          environment.lifecycleOperation = updates.lifecycleOperation;
        }
      }

      if ("containerLifecycle" in updates) {
        const value = updates.containerLifecycle;
        if (value == null) {
          environment.containerLifecycle = undefined;
        } else if (isRecord(value)) {
          if (JSON.stringify(value).length > MAX_LIFECYCLE_RECORD_BYTES) {
            throw new Error("Container lifecycle record exceeds its size bound");
          }
          environment.containerLifecycle = value as unknown as Environment["containerLifecycle"];
        } else {
          throw new Error("Container lifecycle record is malformed");
        }
      }
      if (
        "containerId" in updates &&
        (updates.containerId == null || typeof updates.containerId === "string")
      ) {
        environment.containerId = updates.containerId ?? null;
      }
      if ("prUrl" in updates && (updates.prUrl == null || typeof updates.prUrl === "string")) {
        if (environment.prUrl !== updates.prUrl || updates.prUrl == null) {
          environment.prBaseBranch = null;
          environment.prOpenedByTab = undefined;
          // A merge state describes one PR; never carry it to a replacement.
          if (environment.prMergeability !== undefined) environment.prMergeability = null;
          // Nor how a predecessor was tested, nor what its merge reported.
          if (environment.prPipelineResult) environment.prPipelineResult = null;
          if (environment.prMergeReport) environment.prMergeReport = null;
        }
        environment.prUrl = updates.prUrl ?? null;
      }
      if (typeof updates.prOpenedByTab === "string") {
        environment.prOpenedByTab = updates.prOpenedByTab.slice(0, 2048);
      }
      if ("prState" in updates) {
        if (updates.prState == null) environment.prState = null;
        else if (isOneOf(updates.prState, ["open", "merged", "closed"]))
          environment.prState = updates.prState;
      }
      // Only ever cleared from outside; the transition below is what sets it.
      if ("prMergeNoticePendingUrl" in updates && updates.prMergeNoticePendingUrl == null) {
        environment.prMergeNoticePendingUrl = undefined;
      }
      // The open tabs hear of a merge once (`git/pr-merge-tab-notices.ts`). Arming
      // the notice in the write that records the merge means a crash cannot
      // lose it, and a merge recorded before this existed is never announced.
      if (
        environment.prState === "merged" &&
        environment.prUrl &&
        (previousPrState !== "merged" || previousPrUrl !== environment.prUrl)
      ) {
        environment.prMergeNoticePendingUrl = environment.prUrl;
      } else if (
        environment.prMergeNoticePendingUrl &&
        (environment.prState !== "merged" ||
          environment.prUrl !== environment.prMergeNoticePendingUrl)
      ) {
        environment.prMergeNoticePendingUrl = undefined;
      }
      if (
        "prBaseBranch" in updates &&
        (updates.prBaseBranch == null || typeof updates.prBaseBranch === "string")
      ) {
        environment.prBaseBranch = updates.prBaseBranch ?? null;
      }
      if ("hasMergeConflicts" in updates) {
        if (updates.hasMergeConflicts == null) environment.hasMergeConflicts = null;
        else if (typeof updates.hasMergeConflicts === "boolean")
          environment.hasMergeConflicts = updates.hasMergeConflicts;
      }
      if ("prMergeability" in updates) {
        environment.prMergeability = isPrMergeability(updates.prMergeability)
          ? updates.prMergeability
          : null;
      }
      if ("prPipelineResult" in updates) {
        const result = parsePrPipelineResult(updates.prPipelineResult);
        environment.prPipelineResult = result?.prUrl === environment.prUrl ? result : null;
      }
      if ("prMergeReport" in updates) {
        environment.prMergeReport = Array.isArray(updates.prMergeReport)
          ? updates.prMergeReport
              .filter((line): line is string => typeof line === "string")
              .slice(0, 20)
              .map((line) => line.slice(0, 500))
          : null;
      }
      if ("revokedInputProviders" in updates) {
        const revoked = Array.isArray(updates.revokedInputProviders)
          ? [...new Set(updates.revokedInputProviders.filter(isAgentPlatform))]
          : [];
        environment.revokedInputProviders = revoked.length > 0 ? revoked : undefined;
      }
      if ("allowedDomains" in updates)
        environment.allowedDomains = Array.isArray(updates.allowedDomains)
          ? updates.allowedDomains.filter((value): value is string => typeof value === "string")
          : undefined;
      if ("portMappings" in updates) {
        if (updates.portMappings == null) environment.portMappings = undefined;
        else if (Array.isArray(updates.portMappings) && updates.portMappings.every(isPortMapping)) {
          environment.portMappings = updates.portMappings;
        }
      }

      const pidFields = [
        "opencodePid",
        "claudeBridgePid",
        "codexBridgePid",
        "cursorBridgePid",
        "grokBridgePid",
        "piBridgePid",
        "antigravityBridgePid",
      ] as const;
      for (const field of pidFields) {
        if (!(field in updates)) continue;
        const value = updates[field];
        if (value == null) environment[field] = undefined;
        else if (isPositiveInteger(value)) environment[field] = value;
      }

      const portFields = [
        "localOpencodePort",
        "localClaudePort",
        "localCodexPort",
        "localCursorPort",
        "localGrokPort",
        "localPiPort",
        "localAntigravityPort",
        "entryPort",
        "hostEntryPort",
      ] as const;
      for (const field of portFields) {
        if (!(field in updates)) continue;
        const value = updates[field];
        if (value == null) environment[field] = undefined;
        else if (isPortNumber(value)) environment[field] = value;
      }

      if (updates.hasUnreadWork === true) {
        if (!unreadEnvironmentReason(environment))
          attributeUnreadWork(environment, "marked_unread");
      } else if (
        "hasUnreadWork" in updates &&
        (updates.hasUnreadWork === false || updates.hasUnreadWork == null)
      ) {
        writeUnreadWork(environment, [], undefined);
      }
      if ("setupScriptsComplete" in updates) {
        if (updates.setupScriptsComplete == null) environment.setupScriptsComplete = false;
        else if (typeof updates.setupScriptsComplete === "boolean") {
          environment.setupScriptsComplete = updates.setupScriptsComplete;
        }
      }
      if (
        "setupPhase" in updates &&
        isOneOf(updates.setupPhase, ["pending", "running", "ready", "failed"])
      ) {
        environment.setupPhase = updates.setupPhase;
      }
      if ("setupOverride" in updates && typeof updates.setupOverride === "boolean") {
        environment.setupOverride = updates.setupOverride;
      }
      if ("setupApprovalRequired" in updates) {
        // Cleared as an explicit `false`: renderers merge snapshots field-by-field.
        environment.setupApprovalRequired = updates.setupApprovalRequired === true;
      }
      if (
        typeof updates.autoMergeResolveAttempts === "number" &&
        Number.isSafeInteger(updates.autoMergeResolveAttempts) &&
        updates.autoMergeResolveAttempts >= 0 &&
        updates.autoMergeResolveAttempts <= 3
      ) {
        environment.autoMergeResolveAttempts = updates.autoMergeResolveAttempts;
      }
      if (
        typeof updates.autoMergeResolveEpisodes === "number" &&
        Number.isSafeInteger(updates.autoMergeResolveEpisodes) &&
        updates.autoMergeResolveEpisodes >= 0 &&
        updates.autoMergeResolveEpisodes <= 10
      ) {
        environment.autoMergeResolveEpisodes = updates.autoMergeResolveEpisodes;
      }
      // Confirmed external merges must publish cleanup before disarming it.
      if (
        environment.autoMerge &&
        environment.autoMergeCleanup &&
        environment.autoMergePrUrl === environment.prUrl &&
        (!environment.autoMergeBaseRef ||
          environment.autoMergeBaseRef === environment.prBaseBranch) &&
        environment.prState === "merged" &&
        environment.prUrl === previousPrUrl &&
        environment.branch === previousBranch &&
        !environment.projectHome
      ) {
        environment.cleanupAfterMergeRequestedAt ??= new Date().toISOString();
        environment.cleanupAfterMergeError = undefined;
      }
      if ("autoMerge" in updates) {
        environment.autoMergeResolveAttempts = 0;
        environment.autoMergeResolveEpisodes = 0;
        environment.autoMergeResolveCompletedAt = undefined;
        environment.autoMergeResolveHeadSha = undefined;
        environment.autoMergeResolveBaseSha = undefined;
        environment.autoMergeResolveRetryReason = undefined;
        environment.autoMergeResolveLastRequestId = undefined;
        // Off is an explicit `false`, like lifecycleError's `null`: renderers
        // merge snapshots field-by-field, so a dropped key would leave it on.
        environment.autoMerge =
          updates.autoMerge === true && !!environment.prUrl && environment.prState === "open";
        environment.autoMergePrUrl = environment.autoMerge ? environment.prUrl : null;
        environment.autoMergeBaseRef =
          environment.autoMerge && typeof updates.autoMergeBaseRef === "string"
            ? updates.autoMergeBaseRef
            : null;
        environment.autoMergeTargetBranch =
          environment.autoMerge && typeof updates.autoMergeTargetBranch === "string"
            ? updates.autoMergeTargetBranch
            : null;
        environment.autoMergeEnabledAt = environment.autoMerge ? new Date().toISOString() : null;
        environment.autoMergeError = null;
        // Set only together with `autoMerge`, so a later toggle that does not
        // ask for cleanup withdraws an earlier request.
        environment.autoMergeCleanup = environment.autoMerge && updates.autoMergeCleanup === true;
      }
      if ("autoMergeError" in updates) {
        environment.autoMergeError =
          typeof updates.autoMergeError === "string" ? updates.autoMergeError.slice(0, 2000) : null;
      }
      if (
        environment.autoMerge &&
        (environment.prUrl !== previousPrUrl ||
          environment.branch !== previousBranch ||
          environment.prState !== "open" ||
          (environment.autoMergePrUrl != null && environment.autoMergePrUrl !== environment.prUrl))
      ) {
        environment.autoMerge = false;
        environment.autoMergePrUrl = null;
        environment.autoMergeBaseRef = null;
        environment.autoMergeTargetBranch = null;
        environment.autoMergeEnabledAt = null;
        environment.autoMergeError = null;
        environment.autoMergeCleanup = false;
      }
      if (
        !environment.autoMerge ||
        environment.hasMergeConflicts === false ||
        environment.prUrl !== previousPrUrl
      ) {
        environment.autoMergeResolveRequestId = undefined;
      }
      if (
        "prRecheckAfterAgentCompletionArmedAt" in updates &&
        !environment.prRecheckAfterAgentCompletionArmedAt
      ) {
        environment.autoMergeResolveRequestId = undefined;
        environment.resolveOutcomeRequestId = undefined;
      }
      if (environment.hasMergeConflicts === false) {
        environment.autoMergeResolveAttempts = 0;
        environment.autoMergeResolveEpisodes = 0;
        environment.autoMergeResolveCompletedAt = undefined;
        environment.autoMergeResolveHeadSha = undefined;
        environment.autoMergeResolveBaseSha = undefined;
        environment.autoMergeResolveRetryReason = undefined;
        environment.autoMergeResolveLastRequestId = undefined;
        environment.resolveOutcomeRequestId = undefined;
      }
      if ("tabTeardownIntents" in updates) {
        const intents = updates.tabTeardownIntents;
        if (intents === undefined || intents === null) {
          environment.tabTeardownIntents = undefined;
        } else if (
          isRecord(intents) &&
          Object.values(intents).every(
            (intent) =>
              isRecord(intent) &&
              isNonBlankString(intent.tabId) &&
              isTabTeardownKind(intent.kind) &&
              isNonBlankString(intent.createdAt) &&
              (intent.sessionId === undefined || typeof intent.sessionId === "string") &&
              (intent.persistentSessionId === undefined ||
                typeof intent.persistentSessionId === "string"),
          )
        ) {
          environment.tabTeardownIntents = intents as Environment["tabTeardownIntents"];
        } else {
          throw new Error("Tab teardown intents are malformed");
        }
      }
      if ("pendingAgentLaunch" in updates && typeof updates.pendingAgentLaunch === "boolean") {
        const startup = environment.startupAgentSession;
        if (
          !updates.pendingAgentLaunch &&
          environment.pendingAgentLaunch &&
          updates.setupPhase === "failed" &&
          startup &&
          !startup.providerSessionId
        ) {
          environment.startupAgentSession = {
            ...startup,
            status: "error",
            error: "Setup failed before the opening prompt was sent.",
          };
        }
        if (updates.pendingAgentLaunch && !environment.pendingAgentLaunch) {
          environment.startupLaunchGeneration = (environment.startupLaunchGeneration ?? 0) + 1;
          delete environment.startupAgentSession;
        }
        environment.pendingAgentLaunch = updates.pendingAgentLaunch;
      }
      if ("initialAgentPlatform" in updates) {
        const value = updates.initialAgentPlatform;
        if (value == null) environment.initialAgentPlatform = undefined;
        else if (isAgentPlatform(value)) environment.initialAgentPlatform = value;
        else throw new Error("Invalid initial agent platform");
      }
      if ("interactionMode" in updates) {
        const value = updates.interactionMode;
        if (value == null) environment.interactionMode = undefined;
        else if (isEnvironmentInteractionMode(value)) {
          const pipelineId = environment.buildPipelineId;
          if (
            pipelineId &&
            (await this.repos.buildPipelines.getBuildPipelineEnvironmentId(pipelineId)) ===
              environment.id
          ) {
            throw new Error("Pipeline environments use the pipeline interaction policy");
          }
          environment.interactionMode = value;
        } else throw new Error("Invalid interaction mode");
      }
      if ("openingInteraction" in updates) {
        const value = updates.openingInteraction;
        if (value == null) environment.openingInteraction = undefined;
        else if (
          isRecord(value) &&
          isNonBlankString(value.requestId) &&
          isEnvironmentInteractionMode(value.mode) &&
          (value.providerSessionId === undefined || isNonBlankString(value.providerSessionId)) &&
          (value.sessionKey === undefined || isNonBlankString(value.sessionKey))
        ) {
          environment.openingInteraction = {
            requestId: value.requestId,
            mode: value.mode,
            providerSessionId: value.providerSessionId,
            sessionKey: value.sessionKey,
          };
        } else throw new Error("Invalid opening interaction");
      }
      if ("initialConversationMode" in updates) {
        const value = updates.initialConversationMode;
        if (value == null) environment.initialConversationMode = undefined;
        else if (value === "plan" || value === "build") environment.initialConversationMode = value;
        else throw new Error("Invalid initial conversation mode");
      }
      if ("initialFastMode" in updates) {
        const value = updates.initialFastMode;
        // Key presence rather than truthiness, so clearing the launch intent
        // and choosing Normal stay distinguishable.
        if (value == null) environment.initialFastMode = undefined;
        else if (typeof value === "boolean") environment.initialFastMode = value;
        else throw new Error("Invalid initial fast mode");
      }
      if ("initialPromptAttachments" in updates) {
        if (updates.initialPromptAttachments == null) {
          environment.initialPromptAttachments = undefined;
        } else if (
          Array.isArray(updates.initialPromptAttachments) &&
          updates.initialPromptAttachments.every(isInitialPromptImageAttachment)
        ) {
          if (
            serializedInitialPromptAttachmentBytes(updates.initialPromptAttachments) >
            MAX_INITIAL_PROMPT_ATTACHMENT_STORAGE_BYTES
          ) {
            throw new Error("Initial prompt attachments exceed the 32 MB limit");
          }
          environment.initialPromptAttachments = toDurableInitialPromptAttachments(
            updates.initialPromptAttachments,
          );
        } else {
          throw new Error("Initial prompt attachments are malformed");
        }
      }
      if ("initialPromptPresentation" in updates) {
        if (updates.initialPromptPresentation == null) {
          environment.initialPromptPresentation = undefined;
        } else if (isTrustedUserPromptPresentation(updates.initialPromptPresentation)) {
          environment.initialPromptPresentation = updates.initialPromptPresentation;
        } else {
          throw new Error("Initial prompt presentation metadata is malformed");
        }
      }
      if ("startupAgentSession" in updates) {
        if (updates.startupAgentSession == null) {
          delete environment.startupAgentSession;
        } else if (isStartupAgentSession(updates.startupAgentSession)) {
          environment.startupAgentSession = updates.startupAgentSession;
        } else {
          throw new Error("Startup agent session is malformed");
        }
      }
      if ("claudeModelCatalog" in updates) {
        if (updates.claudeModelCatalog == null) {
          environment.claudeModelCatalog = undefined;
        } else if (isClaudeModelCatalogSnapshot(updates.claudeModelCatalog, environmentId)) {
          environment.claudeModelCatalog = updates.claudeModelCatalog;
        }
      }
      if (
        "networkAccessMode" in updates &&
        (updates.networkAccessMode === "full" || updates.networkAccessMode === "restricted")
      ) {
        environment.networkAccessMode = updates.networkAccessMode;
      }
      if ("agentSettings" in updates) {
        // The settings panes write this block wholesale, and an absent field
        // inside it is the user choosing "Inherit". Normalizing here keeps a
        // malformed or partial write out of persisted config, exactly as the
        // action-defaults normalizer does for its own object.
        environment.agentSettings = updates.agentSettings
          ? normalizeAgentSettings(updates.agentSettings)
          : undefined;
      }

      // A merge that changed nothing persists nothing. Writing the row — and
      // announcing a change that makes every client refetch every project — for
      // a field-equal record is pure churn.
      if (JSON.stringify(environment) === beforeJson) {
        // Attachment cleanup is a retryable two-step operation: the primary
        // may already be clean while a retained backup still contains the
        // payload. Explicit attachment updates must therefore finish scrubbing
        // even when the primary record no longer changes.
        if ("initialPromptAttachments" in updates) {
          this.finishEnvironmentScrub(environmentId, false);
        }
        return environment;
      }

      if ("initialPromptAttachments" in updates) {
        // The archive cleanup commits with the row, so a crash before it ran
        // replays it on the next open.
        this.saveEnvironment(environment, this.environmentArchiveCleanup(environmentId, false));
        this.context.scrubDeletedDatabaseContent();
      } else {
        this.saveEnvironment(environment);
      }
      this.context.changes.announce("environment", environmentId, environment.projectId);
      return environment;
    });
  }

  /**
   * Journals one teardown against the latest environment snapshot while the
   * environment mutation lock is held. Whole-map updates from command callers
   * can otherwise overwrite a sibling teardown that was added concurrently.
   */
  async setTabTeardownIntent(
    environmentId: string,
    intent: NonNullable<Environment["tabTeardownIntents"]>[string],
  ): Promise<Environment> {
    if (
      !isNonBlankString(intent.tabId) ||
      !isTabTeardownKind(intent.kind) ||
      !isNonBlankString(intent.createdAt) ||
      (intent.sessionId !== undefined && !isNonBlankString(intent.sessionId)) ||
      (intent.persistentSessionId !== undefined && !isNonBlankString(intent.persistentSessionId))
    ) {
      throw new Error("Tab teardown intent is malformed");
    }
    return this.enqueueEnvironmentMutation(async () => {
      const environment = await this.requireEnvironment(environmentId);
      environment.tabTeardownIntents = {
        ...environment.tabTeardownIntents,
        [intent.tabId]: intent,
      };
      this.saveEnvironment(environment);
      this.context.changes.announce("environment", environmentId, environment.projectId);
      return environment;
    });
  }

  /** Capture identity without overwriting a newer teardown for the tab. */
  async recordTabTeardownSessionId(
    environmentId: string,
    tabId: string,
    expectedCreatedAt: string,
    resumableSessionId: string,
  ): Promise<void> {
    if (!isNonBlankString(resumableSessionId)) throw new Error("Resume identity is blank");
    await this.enqueueEnvironmentMutation(async () => {
      const environment = await this.getEnvironment(environmentId);
      const intent = environment?.tabTeardownIntents?.[tabId];
      if (!environment || !intent || intent.createdAt !== expectedCreatedAt)
        throw new Error("Tab teardown changed before identity capture");
      if (intent.resumableSessionId) return;
      intent.resumableSessionId = resumableSessionId;
      this.saveEnvironment(environment);
    });
  }

  /** Clears only the intent this caller completed, preserving newer retries. */
  async clearTabTeardownIntent(
    environmentId: string,
    tabId: string,
    expectedCreatedAt: string,
  ): Promise<Environment> {
    return this.enqueueEnvironmentMutation(async () => {
      const environment = await this.requireEnvironment(environmentId);
      const current = environment.tabTeardownIntents?.[tabId];
      if (!current || current.createdAt !== expectedCreatedAt) return environment;
      const intents = { ...environment.tabTeardownIntents };
      delete intents[tabId];
      environment.tabTeardownIntents = Object.keys(intents).length > 0 ? intents : undefined;
      this.saveEnvironment(environment);
      this.context.changes.announce("environment", environmentId, environment.projectId);
      return environment;
    });
  }

  /**
   * Atomically arms conflict-resolution reconciliation, including when the PR's
   * mergeability is pending. Serializing the predicate with the write prevents
   * an older Resolve click from re-arming an intent after a concurrent monitor
   * check already proved the PR mergeable.
   */
  async armPrRecheckAfterAgentCompletion(
    environmentId: string,
    claim?: {
      onlyIfUnarmed?: boolean;
      autoMergePrUrl?: string;
      autoMergeEnabledAt?: string;
      requestId?: string;
    },
  ): Promise<{
    environment: Environment;
    armedAt: string | null;
    previousArmedAt?: string;
    previousResolve?: PrResolveIdentity;
  }> {
    return this.enqueueEnvironmentMutation(async () => {
      const environment = await this.requireEnvironment(environmentId);
      if (
        !environment.prUrl ||
        environment.prState !== "open" ||
        environment.hasMergeConflicts === false
      )
        return { environment, armedAt: null };

      if (claim?.onlyIfUnarmed && environment.prRecheckAfterAgentCompletionArmedAt)
        return { environment, armedAt: null };
      if (
        claim?.autoMergePrUrl &&
        (environment.autoMerge !== true ||
          environment.autoMergePrUrl !== claim.autoMergePrUrl ||
          (claim.autoMergeEnabledAt !== undefined &&
            environment.autoMergeEnabledAt !== claim.autoMergeEnabledAt) ||
          environment.prUrl !== claim.autoMergePrUrl ||
          environment.hasMergeConflicts !== true ||
          environment.deletionRequestedAt ||
          environment.lifecycleOperation ||
          !isEnvironmentReadyForAgents(environment))
      )
        return { environment, armedAt: null };
      // A failed launch restores exactly what this claim replaced, so the
      // request that owned the earlier token still answers for it.
      // An automatic claim keeps its recoverable identity on purpose, so only
      // the turn it pointed the token at goes back.
      const previousResolve: PrResolveIdentity = claim?.autoMergePrUrl
        ? { resolveOutcomeRequestId: environment.resolveOutcomeRequestId }
        : prResolveIdentity(environment);
      // A manual Resolve owns its own completion; an older automatic outcome
      // must never release its armed token while that manual turn is running.
      if (!claim?.autoMergePrUrl) {
        environment.autoMergeResolveRequestId = undefined;
        environment.autoMergeResolveCompletedAt = undefined;
        environment.autoMergeResolveHeadSha = undefined;
        environment.autoMergeResolveBaseSha = undefined;
        environment.autoMergeResolveRetryReason = undefined;
      }
      if (claim?.autoMergePrUrl && !environment.autoMergeResolveRequestId)
        environment.autoMergeResolveRequestId = claim.requestId;
      // The turn this token now waits on: a retried automatic launch keeps
      // the identity it recovered, a manual one dispatches its own request.
      environment.resolveOutcomeRequestId = claim?.autoMergePrUrl
        ? environment.autoMergeResolveRequestId
        : claim?.requestId;
      const previousArmedAt = environment.prRecheckAfterAgentCompletionArmedAt;
      const now = Date.now();
      const previous = environment.prRecheckAfterAgentCompletionArmedAt
        ? Date.parse(environment.prRecheckAfterAgentCompletionArmedAt)
        : Number.NEGATIVE_INFINITY;
      environment.prRecheckAfterAgentCompletionArmedAt = new Date(
        Number.isFinite(previous) && previous >= now ? previous + 1 : now,
      ).toISOString();
      this.saveEnvironment(environment);
      this.context.changes.announce("environment", environmentId, environment.projectId);
      return {
        environment,
        armedAt: environment.prRecheckAfterAgentCompletionArmedAt,
        previousArmedAt,
        previousResolve,
      };
    });
  }

  /** Clears only the exact Resolve request whose tab launch failed. */
  async disarmPrRecheckAfterAgentCompletion(
    environmentId: string,
    armedAt: string,
    previousArmedAt?: string,
    previousResolve?: PrResolveIdentity,
  ): Promise<Environment> {
    return this.enqueueEnvironmentMutation(async () => {
      const environment = await this.requireEnvironment(environmentId);
      if (environment.prRecheckAfterAgentCompletionArmedAt !== armedAt) return environment;

      environment.prRecheckAfterAgentCompletionArmedAt = previousArmedAt;
      if (previousResolve) {
        Object.assign(environment, previousResolve);
        // What changed since the claim still wins: identities that ended
        // with the opt-in or the conflict stay ended.
        if (!environment.autoMerge || environment.hasMergeConflicts === false)
          environment.autoMergeResolveRequestId = undefined;
        if (environment.hasMergeConflicts === false || !previousArmedAt)
          environment.resolveOutcomeRequestId = undefined;
        if (environment.hasMergeConflicts === false) {
          environment.autoMergeResolveCompletedAt = undefined;
          environment.autoMergeResolveHeadSha = undefined;
          environment.autoMergeResolveBaseSha = undefined;
          environment.autoMergeResolveRetryReason = undefined;
        }
      }
      this.saveEnvironment(environment);
      this.context.changes.announce("environment", environmentId, environment.projectId);
      return environment;
    });
  }

  /**
   * Clears the backend-to-renderer startup-session projection only after the
   * matching pane tab has been persisted. The identity checks keep a delayed
   * acknowledgement from an old renderer from consuming a newer launch.
   */
  async acknowledgeStartupAgentSession(
    environmentId: string,
    providerSessionId: string | undefined,
    startedAt: string | undefined,
  ): Promise<Environment> {
    return this.enqueueEnvironmentMutation(async () => {
      const environment = await this.requireEnvironment(environmentId);
      const startupSession = environment.startupAgentSession;
      if (!startupSession) return environment;
      if (
        providerSessionId !== undefined &&
        startupSession.providerSessionId !== providerSessionId
      ) {
        return environment;
      }
      if (startedAt !== undefined && startupSession.startedAt !== startedAt) {
        return environment;
      }
      environment.startupAgentSession = undefined;
      this.saveEnvironment(environment);
      this.context.changes.announce("environment", environmentId, environment.projectId);
      return environment;
    });
  }

  async recordEnvironmentActivity(environmentId: string, occurredAt: string): Promise<Environment> {
    const activityTime = Date.parse(occurredAt);
    if (!Number.isFinite(activityTime)) {
      throw new Error("occurredAt must be a valid ISO timestamp");
    }
    const normalizedActivityAt = new Date(activityTime).toISOString();

    return this.enqueueEnvironmentMutation(async () => {
      const environment = await this.requireEnvironment(environmentId);

      const previousActivity = Date.parse(environment.lastActivityAt ?? "");
      const previousInteraction = Date.parse(environment.lastUserInteractionAt ?? "");
      const advancesActivity = !(previousActivity >= activityTime);
      const advancesInteraction = !(previousInteraction >= activityTime);
      if (!advancesActivity && !advancesInteraction) return environment;
      if (advancesActivity) environment.lastActivityAt = normalizedActivityAt;
      if (advancesInteraction) environment.lastUserInteractionAt = normalizedActivityAt;
      this.saveEnvironment(environment);
      this.context.changes.announce("environment", environmentId, environment.projectId);
      return environment;
    });
  }

  /** Record an accepted user action after the operation itself has committed. */
  async recordEnvironmentInteraction(environmentId: string, occurredAt: string): Promise<void> {
    try {
      await this.enqueueEnvironmentMutation(async () => {
        const environment = await this.getEnvironment(environmentId);
        if (!environment) return;
        const previous = Date.parse(environment.lastUserInteractionAt ?? "");
        const next = Date.parse(occurredAt);
        if (!Number.isFinite(next) || previous >= next) return;
        environment.lastUserInteractionAt = new Date(next).toISOString();
        this.saveEnvironment(environment);
        this.context.changes.announce("environment", environmentId, environment.projectId);
      });
    } catch (error) {
      // An auxiliary write must not cause a successful save or dispatch to be retried.
      log.warn("environment.interaction-record-failed", {
        environmentId,
        error: formatLogError(error, { message: false }),
      });
    }
  }

  /**
   * Persist the aggregate agent state observed by a frontend or backend
   * monitor. Timestamp ordering makes reports idempotent and prevents a
   * delayed client from replacing a newer observation.
   */
  async setEnvironmentAgentActivity(
    environmentId: string,
    state: AgentActivityState,
    occurredAt: string,
    source: AgentActivitySource = "frontend",
    observerId?: string,
    stale = false,
    options: {
      completionAttention?: boolean;
      completionOutcome?: AgentActivityCompletionOutcome;
      hasWaitingNativeTab?: boolean;
    } = {},
  ): Promise<Environment> {
    if (!isOneOf(state, AGENT_ACTIVITY_STATES)) {
      throw new Error("state must be idle, working, or waiting");
    }
    if (!isAgentActivityTimestamp(occurredAt)) {
      throw new Error("occurredAt must be a valid ISO timestamp");
    }
    const occurredTime = Date.parse(occurredAt);
    if (occurredTime > Date.now() + AGENT_ACTIVITY_MAX_FUTURE_SKEW_MS) {
      throw new Error("occurredAt must not be more than 5 minutes in the future");
    }
    if (!isOneOf(source, AGENT_ACTIVITY_SOURCES)) {
      throw new Error(
        "source must be frontend, claude-terminal, claude-tmux, native-agent, multi-review, graph-run, or build-pipeline",
      );
    }
    if (
      observerId !== undefined &&
      (source !== "frontend" || !isNonBlankString(observerId) || observerId.length > 256)
    ) {
      throw new Error(
        "observerId must be a non-blank string of at most 256 characters for frontend activity",
      );
    }

    return this.enqueueEnvironmentMutation(async () => {
      const environment = await this.requireEnvironment(environmentId);
      const structureBefore = agentActivityStructureFingerprint(environment);
      const previousAggregate = environment.agentActivityState ?? "idle";

      const referenceTime = Date.now();
      const sources = readAgentActivitySources(environment, referenceTime);
      const observers = readFrontendAgentActivityObservers(environment, referenceTime);

      const observerKey = observerId ? frontendAgentActivityObserverKey(observerId) : undefined;
      if (
        observerKey &&
        !observers[observerKey] &&
        Object.keys(observers).length >= MAX_FRONTEND_AGENT_ACTIVITY_OBSERVERS
      ) {
        throw new Error("too many frontend agent activity observers");
      }
      const previousSource = observerKey ? observers[observerKey] : sources[source];
      const previousTime = previousSource
        ? Date.parse(previousSource.updatedAt)
        : observerKey
          ? Number.NEGATIVE_INFINITY
          : parseUsableAgentActivityTime(environment.agentActivityUpdatedAt, referenceTime);
      let acceptedOccurredTime = occurredTime;
      if (Number.isFinite(previousTime) && previousTime >= occurredTime) {
        if (source === "frontend") return environment;
        // Backend polling is serialized, so arrival order is authoritative even
        // when observations share a millisecond: keep the per-source token
        // monotonic instead of dropping a real transition. Staleness is judged
        // against when the held observation was really made, not its token,
        // which a run of same-millisecond observations pushes ahead of the
        // clock. An observation older than the held one is still rejected.
        const previousObserved =
          !observerKey && previousSource?.observedAt !== undefined
            ? Date.parse(previousSource.observedAt)
            : previousTime;
        if (previousObserved > occurredTime) return environment;
        acceptedOccurredTime = previousTime + 1;
      }
      const normalizedOccurredAt = new Date(acceptedOccurredTime).toISOString();

      if (observerKey) {
        observers[observerKey] = {
          state,
          updatedAt: normalizedOccurredAt,
          leaseExpiresAt: new Date(referenceTime + FRONTEND_AGENT_ACTIVITY_LEASE_MS).toISOString(),
        };
      } else {
        sources[source] = {
          state,
          updatedAt: normalizedOccurredAt,
          ...(stale ? { stale: true } : {}),
          ...(source === "frontend" ? {} : { observedAt: new Date(occurredTime).toISOString() }),
        };
      }

      const startedWaiting =
        source === "native-agent" &&
        options.hasWaitingNativeTab === true &&
        environment.hasWaitingNativeTab !== true;
      if (source === "native-agent" && options.hasWaitingNativeTab !== undefined) {
        if (options.hasWaitingNativeTab) environment.hasWaitingNativeTab = true;
        else delete environment.hasWaitingNativeTab;
      }
      environment.agentActivitySources = sources;
      environment.frontendAgentActivityObservers = observers;
      environment.agentActivityState = aggregateEnvironmentAgentActivity(sources, observers);
      const nextAggregate = environment.agentActivityState;
      const aggregateTime = parseUsableAgentActivityTime(
        environment.agentActivityUpdatedAt,
        referenceTime,
      );
      environment.agentActivityUpdatedAt = new Date(
        Math.max(
          acceptedOccurredTime,
          Number.isFinite(aggregateTime) ? aggregateTime : Number.NEGATIVE_INFINITY,
        ),
      ).toISOString();
      const activityTransition =
        previousAggregate !== nextAggregate &&
        (nextAggregate === "working" ||
          nextAggregate === "waiting" ||
          (previousAggregate === "working" && nextAggregate === "idle"));
      // A failure belongs to this source's own work, so it rings on the source's
      // edge: a sibling that keeps the aggregate working could otherwise end
      // later with attention turned off, and the failure would never ring.
      const failedEnd =
        options.completionOutcome === "failed" &&
        previousSource?.state === "working" &&
        state !== "working";
      // Native reconciliation owns exact per-session attention edges. Its
      // aggregate can later go idle when a detached shell exits, after the
      // root completion was already announced and read.
      // A sibling may end quietly later. Announce known success on this
      // source's own edge so that later idle write cannot swallow it.
      const successfulEnd =
        previousSource?.state === "working" &&
        state === "idle" &&
        options.completionOutcome === undefined;
      const completionTransition =
        options.completionAttention !== false &&
        (successfulEnd ||
          (previousAggregate === "working" &&
            ((nextAggregate === "idle" && options.completionOutcome !== "none") ||
              nextAggregate === "waiting")));
      if (activityTransition || startedWaiting || failedEnd || completionTransition) {
        const previousLastActivityAt = Date.parse(environment.lastActivityAt ?? "");
        environment.lastActivityAt = new Date(
          Math.max(
            acceptedOccurredTime,
            Number.isFinite(previousLastActivityAt)
              ? previousLastActivityAt + (failedEnd || completionTransition ? 1 : 0)
              : Number.NEGATIVE_INFINITY,
          ),
        ).toISOString();
      }
      const unreadBefore = environment.hasUnreadWork === true;
      const reasonBefore = environment.unreadReason;
      if (failedEnd)
        attributeUnreadWork(
          environment,
          "agent_failed",
          undefined,
          source === "build-pipeline" ? source : undefined,
        );
      else if (completionTransition) {
        attributeUnreadWork(
          environment,
          nextAggregate === "waiting" ? "agent_waiting" : "agent_finished",
        );
      }
      // The lease itself must persist: its expiry is enforced from disk.
      this.saveEnvironment(environment);
      // A pure lease renewal — same aggregate, same per-source and observer
      // states, only timestamps refreshed — is not announced. Announcing it
      // made every connected client refetch every project on each renewal
      // (every ~10s per environment). The renewing renderer already applies
      // the returned record from this call's response, so it does not need
      // the broadcast; genuine state transitions still announce below.
      if (agentActivityStructureFingerprint(environment) !== structureBefore) {
        this.context.changes.announce("environment", environmentId, environment.projectId);
      }
      if (failedEnd) this.notifyAttention(environment, { reason: "agent_failed" });
      else if (
        environment.hasUnreadWork === true &&
        raisesAttention(unreadBefore, reasonBefore, environment.unreadReason)
      ) {
        this.notifyAttention(environment);
      }
      return environment;
    });
  }

  /** Remove expired renderer leases and publish each changed aggregate. */
  async expireFrontendAgentActivityLeases(referenceTime = Date.now()): Promise<string[]> {
    // Cheap pre-check outside the cross-process lock: with no observer leases
    // on record there is nothing that could expire, and this sweep runs every
    // 15 seconds forever. The read is stat-validated, so a lease written by
    // another process is still seen; one added between this check and the
    // next sweep is simply handled by the next sweep.
    const snapshot = await this.loadEnvironments();
    const hasObserverLeases = snapshot.some((environment) => {
      const observers = environment.frontendAgentActivityObservers;
      return isRecord(observers) && Object.keys(observers).length > 0;
    });
    if (!hasObserverLeases) return [];

    return this.enqueueEnvironmentMutation(async () => {
      const changed: Environment[] = [];
      for (const environment of await this.loadEnvironments()) {
        const storedObservers = environment.frontendAgentActivityObservers;
        if (!isRecord(storedObservers) || Object.keys(storedObservers).length === 0) {
          continue;
        }
        const observers = readFrontendAgentActivityObservers(environment, referenceTime);
        if (Object.keys(observers).length === Object.keys(storedObservers).length) {
          continue;
        }
        const sources = readAgentActivitySources(environment, referenceTime);
        environment.agentActivitySources = sources;
        environment.frontendAgentActivityObservers = observers;
        environment.agentActivityState = aggregateEnvironmentAgentActivity(sources, observers);
        environment.agentActivityUpdatedAt = nextAgentActivityTimestamp(
          environment.agentActivityUpdatedAt,
          referenceTime,
        );
        changed.push(environment);
      }
      this.saveEnvironments(changed);
      for (const environment of changed) {
        this.context.changes.announce("environment", environment.id, environment.projectId);
      }
      return changed.map((environment) => environment.id);
    });
  }

  /**
   * Drop every renderer-reported activity source. Backend startup is the one
   * moment where every pre-existing renderer lease is provably stale.
   */
  async clearFrontendAgentActivity(): Promise<string[]> {
    return this.enqueueEnvironmentMutation(async () => {
      const referenceTime = Date.now();
      const changed: Environment[] = [];
      for (const environment of await this.loadEnvironments()) {
        const hasLegacyFrontend = Boolean(environment.agentActivitySources?.frontend);
        const hasObservers =
          isRecord(environment.frontendAgentActivityObservers) &&
          Object.keys(environment.frontendAgentActivityObservers).length > 0;
        if (!hasLegacyFrontend && !hasObservers) continue;
        const sources = readAgentActivitySources(environment, referenceTime);
        delete sources.frontend;
        environment.agentActivitySources = sources;
        environment.frontendAgentActivityObservers = {};
        environment.agentActivityState = aggregateEnvironmentAgentActivity(sources, {});
        environment.agentActivityUpdatedAt = nextAgentActivityTimestamp(
          environment.agentActivityUpdatedAt,
          referenceTime,
        );
        changed.push(environment);
      }
      this.saveEnvironments(changed);
      for (const environment of changed) {
        this.context.changes.announce("environment", environment.id, environment.projectId);
      }
      return changed.map((environment) => environment.id);
    });
  }

  async recordEnvironmentCompletion(
    environmentId: string,
    occurredAt: string,
  ): Promise<Environment> {
    const activityTime = Date.parse(occurredAt);
    if (!Number.isFinite(activityTime)) {
      throw new Error("occurredAt must be a valid ISO timestamp");
    }
    const normalizedActivityAt = new Date(activityTime).toISOString();

    return this.enqueueEnvironmentMutation(async () => {
      const environment = await this.requireEnvironment(environmentId);

      const previousTime = environment.lastActivityAt
        ? Date.parse(environment.lastActivityAt)
        : Number.NEGATIVE_INFINITY;
      if (Number.isFinite(previousTime) && previousTime >= activityTime) {
        return environment;
      }

      const unreadBefore = environment.hasUnreadWork === true;
      environment.lastActivityAt = normalizedActivityAt;
      attributeUnreadWork(environment, "terminal_finished");
      this.saveEnvironment(environment);
      this.context.changes.announce("environment", environmentId, environment.projectId);
      if (!unreadBefore) this.notifyAttention(environment);
      return environment;
    });
  }

  /**
   * Record which Claude tmux tabs show a prompt waiting on the user. The
   * aggregate `claude-tmux` activity reports working while any tab works, and
   * stays waiting while a second prompt appears or the first one clears, so
   * readers that list waiting tabs need this record to change (and announce)
   * on each of those edges. At most 32 tabs, sorted by tab id.
   */
  async setEnvironmentWaitingTmuxTabs(
    environmentId: string,
    tabs: readonly { tabId: string; since: string }[],
  ): Promise<Environment | undefined> {
    const next = tabs
      .filter(
        (tab) =>
          typeof tab.tabId === "string" &&
          tab.tabId.length > 0 &&
          tab.tabId.length <= 2048 &&
          isAgentActivityTimestamp(tab.since),
      )
      .map(({ tabId, since }) => ({ tabId, since }))
      .sort((a, b) => (a.tabId < b.tabId ? -1 : a.tabId > b.tabId ? 1 : 0))
      .slice(0, 32);
    return this.enqueueEnvironmentMutation(async () => {
      const environment = await this.getEnvironment(environmentId);
      if (!environment) return undefined;
      if (JSON.stringify(environment.waitingTmuxTabs ?? []) === JSON.stringify(next)) {
        return environment;
      }
      if (next.length) environment.waitingTmuxTabs = next;
      else delete environment.waitingTmuxTabs;
      this.saveEnvironment(environment);
      this.context.changes.announce("environment", environmentId, environment.projectId);
      return environment;
    });
  }

  /**
   * Record what an environment's agents and commands have left with the user
   * (`environments/pending-requests.ts`), so its summary says so on every
   * machine. Announces only a change.
   */
  async setEnvironmentPendingUserRequests(
    environmentId: string,
    requests: NonNullable<Environment["pendingUserRequests"]>,
  ): Promise<Environment | undefined> {
    const next = requests
      .map(({ id, kind, tabId, since }) => ({ id, kind, ...(tabId ? { tabId } : {}), since }))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .slice(0, MAX_USER_REQUESTS);
    return this.enqueueEnvironmentMutation(async () => {
      const environment = await this.getEnvironment(environmentId);
      if (!environment) return undefined;
      if (JSON.stringify(environment.pendingUserRequests ?? []) === JSON.stringify(next)) {
        return environment;
      }
      if (next.length) environment.pendingUserRequests = next;
      else delete environment.pendingUserRequests;
      this.saveEnvironment(environment);
      this.context.changes.announce("environment", environmentId, environment.projectId);
      return environment;
    });
  }

  /**
   * Persist one backend-observed session completion independently of the
   * environment-wide activity aggregate. Several native tabs can share the
   * `native-agent` source, so one tab may complete while a sibling keeps that
   * aggregate `working`.
   *
   * Backend observations are serialized but may share a millisecond with the
   * preceding working edge. Advance the durable token on a collision rather
   * than dropping a real completion as stale. Callers must invoke this exactly
   * once per observed per-session transition. The separate completion token
   * lets readers observe this edge while the aggregate remains working.
   *
   * `sessionKey` is the logical session key of the session that completed,
   * when the caller knows it; the badge is then acknowledged by viewing that
   * session rather than the environment (`attributeUnreadWork`).
   */
  async recordEnvironmentSessionCompletion(
    environmentId: string,
    occurredAt: string,
    reason: Extract<
      EnvironmentUnreadReason,
      "agent_finished" | "agent_failed" | "agent_waiting"
    > = "agent_finished",
    completionKey?: string,
    sessionKey?: string,
  ): Promise<Environment> {
    if (!isAgentActivityTimestamp(occurredAt)) {
      throw new Error("occurredAt must be a valid ISO timestamp");
    }
    const occurredTime = Date.parse(occurredAt);

    return this.enqueueEnvironmentMutation(async () => {
      const environment = await this.requireEnvironment(environmentId);

      // Keep request dedupe and the badge in the same durable write.
      if (completionKey) {
        if (environment.agentAttentionKeys?.includes(completionKey)) return environment;
        environment.agentAttentionKeys = [
          ...(environment.agentAttentionKeys ?? []),
          completionKey,
        ].slice(-1_000);
      }
      const previousTime = Date.parse(environment.lastActivityAt ?? "");
      const acceptedTime =
        Number.isFinite(previousTime) && previousTime >= occurredTime
          ? previousTime + 1
          : occurredTime;
      environment.lastActivityAt = new Date(acceptedTime).toISOString();
      const previousCompletionTime = Date.parse(environment.agentSessionCompletedAt ?? "");
      environment.agentSessionCompletedAt = new Date(
        Number.isFinite(previousCompletionTime)
          ? Math.max(acceptedTime, previousCompletionTime + 1)
          : acceptedTime,
      ).toISOString();
      const unreadBefore = environment.hasUnreadWork === true;
      const reasonBefore = environment.unreadReason;
      attributeUnreadWork(
        environment,
        reason,
        sessionKey,
        completionKey?.startsWith("build-pipeline:") ? "build-pipeline" : undefined,
      );
      this.saveEnvironment(environment);
      this.context.changes.announce("environment", environmentId, environment.projectId);
      // Every failure is its own event, even under a badge that is already lit.
      if (reason === "agent_failed") this.notifyAttention(environment, { reason, sessionKey });
      else if (raisesAttention(unreadBefore, reasonBefore, environment.unreadReason)) {
        this.notifyAttention(environment, { sessionKey });
      }
      return environment;
    });
  }

  /**
   * Marks content-free agent attention exactly once per key.
   *
   * The dedupe keys and unread bit share the same environment write, so a
   * replayed provider snapshot cannot re-light a badge after the user clears it.
   */
  async recordEnvironmentAgentAttention(
    environmentId: string,
    attentionKeys: readonly string[],
    occurredAt: string,
    reason: Extract<
      EnvironmentUnreadReason,
      "agent_question" | "setup_approval"
    > = "agent_question",
    sessionKey?: string,
    options?: { credentialRequest: true },
  ): Promise<{ environment: Environment; recorded: boolean }> {
    if (!isAgentActivityTimestamp(occurredAt)) {
      throw new Error("occurredAt must be a valid ISO timestamp");
    }
    const normalized = Array.from(
      new Set(
        attentionKeys.filter(
          (key) => typeof key === "string" && key.length > 0 && key.length <= 2_048,
        ),
      ),
    ).slice(0, 64);
    if (normalized.length === 0) throw new Error("attentionKeys must not be empty");
    const occurredTime = Date.parse(occurredAt);

    return this.enqueueEnvironmentMutation(async () => {
      const environment = await this.requireEnvironment(environmentId);
      const known = new Set(
        (Array.isArray(environment.agentAttentionKeys) ? environment.agentAttentionKeys : [])
          .filter(
            (key): key is string =>
              typeof key === "string" && key.length > 0 && key.length <= 2_048,
          )
          .slice(-1_000),
      );
      const unseen = normalized.filter((key) => !known.has(key));
      if (unseen.length === 0) return { environment, recorded: false };

      environment.agentAttentionKeys = [...known, ...unseen].slice(-1_000);
      const previousTime = Date.parse(environment.lastActivityAt ?? "");
      const acceptedTime =
        Number.isFinite(previousTime) && previousTime >= occurredTime
          ? previousTime + 1
          : occurredTime;
      environment.lastActivityAt = new Date(acceptedTime).toISOString();
      const unreadBefore = environment.hasUnreadWork === true;
      const reasonBefore = environment.unreadReason;
      attributeUnreadWork(environment, reason, sessionKey);
      this.saveEnvironment(environment);
      this.context.changes.announce("environment", environmentId, environment.projectId);
      if (
        options?.credentialRequest ||
        raisesAttention(unreadBefore, reasonBefore, environment.unreadReason)
      )
        this.notifyAttention(environment, { ...options, sessionKey });
      return { environment, recorded: true };
    });
  }

  /**
   * Raises the attention event for an environment whose unread badge this
   * backend just lit (an edge, never a re-light of a badge already shown, except
   * the escalation {@link raisesAttention} describes), for each recorded agent
   * failure, or for a newly recorded credential request. A client marking the
   * environment unread emits nothing. `reason` names an event the badge itself
   * may not show, such as a failure under an unread question.
   */
  private notifyAttention(
    environment: Environment,
    options: { credentialRequest?: true; reason?: "agent_failed"; sessionKey?: string } = {},
  ): void {
    const { credentialRequest, sessionKey } = options;
    const reason =
      options.reason ?? (credentialRequest ? "agent_question" : environment.unreadReason);
    if (!isEnvironmentAttentionReason(reason)) return;
    const prefix = `env-${environment.id}:`;
    const tabId = sessionKey?.startsWith(prefix) ? sessionKey.slice(prefix.length) : "";
    this.context.changes.notifyEnvironmentAttention({
      attentionId: shared.randomUUID(),
      environmentId: environment.id,
      projectId: environment.projectId,
      reason,
      occurredAt: environment.lastActivityAt ?? shared.nowIso(),
      ...(credentialRequest ? { credentialRequest } : {}),
      ...(tabId && tabId.length <= MAX_UNREAD_SESSION_KEY_LENGTH ? { tabId } : {}),
    });
  }

  /**
   * Marks or clears the unread badge.
   *
   * A clear is refused (the record is returned unchanged) when the activity
   * token moved past `expectedLastActivityAt`, so viewing an older result
   * cannot clear a newer one. A nonempty list acknowledges the named
   * sessions. An empty list or an activity-token-only clear acknowledges
   * environment-wide work. A clear without either is an explicit dismissal.
   */
  async setEnvironmentUnread(
    environmentId: string,
    unread: boolean,
    expectedLastActivityAt?: string | null,
    sessionKeys?: readonly string[],
  ): Promise<Environment> {
    if (
      expectedLastActivityAt !== undefined &&
      expectedLastActivityAt !== null &&
      typeof expectedLastActivityAt !== "string"
    ) {
      throw new Error("expectedLastActivityAt must be a string or null");
    }
    if (
      sessionKeys !== undefined &&
      (!Array.isArray(sessionKeys) ||
        sessionKeys.length > MAX_UNREAD_SESSION_KEYS ||
        !sessionKeys.every(isUnreadSessionKey))
    ) {
      throw new Error(
        `sessionKeys must be at most ${MAX_UNREAD_SESSION_KEYS} non-empty session keys`,
      );
    }
    return this.enqueueEnvironmentMutation(async () => {
      const environment = await this.requireEnvironment(environmentId);

      if (
        !unread &&
        expectedLastActivityAt !== undefined &&
        (environment.lastActivityAt ?? null) !== expectedLastActivityAt
      ) {
        return environment;
      }
      if (unread) {
        if (unreadEnvironmentReason(environment)) return environment;
        attributeUnreadWork(environment, "marked_unread");
      } else {
        if (environment.hasUnreadWork === false) return environment;
        if (sessionKeys === undefined && expectedLastActivityAt === undefined) {
          writeUnreadWork(environment, [], undefined);
        } else {
          const sessions = unreadSessions(environment);
          const environmentReason = unreadEnvironmentReason(environment);
          const acknowledged = new Set(sessionKeys);
          const remaining = sessions.filter((entry) => !acknowledged.has(entry.sessionKey));
          const remainingReason = sessionKeys?.length ? environmentReason : undefined;
          if (remaining.length === sessions.length && remainingReason === environmentReason) {
            return environment;
          }
          writeUnreadWork(
            environment,
            remaining,
            remainingReason,
            environment.unreadSessionOverflow,
          );
        }
      }
      this.saveEnvironment(environment);
      this.context.changes.announce("environment", environmentId, environment.projectId);
      return environment;
    });
  }

  async reorderEnvironments(
    projectId: string,
    environmentIds: string[],
    move?: { activeId: string; overId: string; side: "before" | "after" },
  ): Promise<Environment[]> {
    return this.enqueueEnvironmentMutation(async () => {
      const environments = this.loadProjectEnvironments(projectId);
      if (move) {
        const current = environments.slice().sort((a, b) => a.order - b.order);
        const visible = current.filter((e) => !e.projectHome).map((e) => e.id);
        const from = visible.indexOf(move.activeId);
        if (from < 0 || move.activeId === move.overId || !visible.includes(move.overId))
          throw new Error("Environment order changed. Refresh and try again.");
        visible.splice(from, 1);
        visible.splice(
          visible.indexOf(move.overId) + (move.side === "after" ? 1 : 0),
          0,
          move.activeId,
        );
        let next = 0;
        environmentIds = current.map((e) => (e.projectHome ? e.id : visible[next++]!));
      }
      const provided = new Set(environmentIds);
      for (const [index, id] of environmentIds.entries()) {
        const environment = environments.find((candidate) => candidate.id === id);
        if (environment) environment.order = index;
      }

      let order = environmentIds.length;
      for (const environment of environments) {
        if (!provided.has(environment.id)) environment.order = order++;
      }

      this.saveEnvironments(environments);
      const reordered = environments.sort((a, b) => a.order - b.order);
      for (const environment of reordered) {
        this.context.changes.announce("environment", environment.id, environment.projectId);
      }
      return reordered;
    });
  }

  async setAllEnvironmentStatusesForContainer(
    containerId: string,
    status: EnvironmentStatus,
  ): Promise<void> {
    return this.enqueueEnvironmentMutation(async () => {
      const matching = (await this.loadEnvironments()).filter(
        (environment) => environment.containerId === containerId,
      );
      for (const environment of matching) environment.status = status;
      this.saveEnvironments(matching);
    });
  }
}
