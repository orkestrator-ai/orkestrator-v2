/**
 * Node-qualified project and environment summaries for the portal.
 *
 * A command node keeps a live read model of each connected node's projects
 * and environments and serves it to clients (`get_node_summaries`). These
 * are the bounded projections of a node's ordinary summary reads
 * (`get_projects`, `get_environment_snapshots`): names, status, activity and
 * tab references, and which pull request an environment recorded (owner,
 * repository and number), never transcripts, prompts, paths or credentials.
 * Summary reads ask for {@link NODE_SUMMARY_ENVIRONMENT_READ_ARGS}, which adds the node's PR
 * monitor health, live pipeline membership, agent-mail counts and Docker
 * availability to each environment. The search fields
 * (`pathName`, `worktreeName`, `defaultBranch`, `createdAt`) carry what the
 * project search matches on: a directory's last segment, never its path.
 */

import { newestFailuresFirst, unreadFailures, type UnreadFailure } from "./attention-list.js";
import {
  environmentKey,
  environmentRef,
  projectKey,
  projectRef,
  type BackendId,
  type EnvironmentRef,
  type ProjectRef,
} from "./federation.js";
import type { NodeView } from "./command-nodes.js";
import { isFinishedAttentionReason } from "./environment-attention.js";
import { failureReason, type FailureReason } from "./failure-reasons.js";
import type { NegotiatedDomains } from "./node-client.js";
import {
  boundedGitHubPullRequestRef,
  type GitHubPullRequestMergeability,
  type GitHubPullRequestRef,
} from "./github-pull-requests.js";
import {
  isPrMergeability,
  parsePrPipelineResult,
  type PrPipelineResult,
} from "./pr-merge-readiness.js";
import { normalizeProjectIcon } from "./project-icon.js";
import {
  copyPrCheckSummary,
  isPrCheckSummary,
  type PrCheckSummary,
  type PrState,
} from "./pr-monitor.js";

export const NODE_SUMMARY_CHANGED_EVENT = "node-summary-changed";
export const NODE_OUTCOMES_CHANGED_EVENT = "node-outcomes-changed";

/**
 * Extra `get_environment_snapshots` arguments for a summary read: each
 * environment then carries confirmation, viewer permission and check counts from the
 * node's runtime PR monitor, plus pipeline membership from existing records and
 * the reference of its recorded pull request (`prRef`).
 * `omitSettledInitialPrompt` leaves out an opening prompt no launch can still
 * read: the summary projection ({@link toNodeEnvironmentSummary}) reads
 * neither the prompt nor `hasInitialPrompt`, so the text only cost bytes
 * (network-bytes plan 1002). Nodes that predate either argument ignore it.
 */
export const NODE_SUMMARY_ENVIRONMENT_READ_ARGS = {
  includePrMonitorHealth: true,
  omitSettledInitialPrompt: true,
} as const;

export const MAX_SUMMARY_PROJECTS = 500;
export const MAX_SUMMARY_ENVIRONMENTS_PER_PROJECT = 500;
const MAX_TEXT = 256;
/** A directory name (the last path segment) is shown and matched, never the path. */
const MAX_PATH_NAME = 128;
const MAX_TIMESTAMP = 64;
export const NODE_DELETE_FAILURE = "Deletion failed. Retry on the owning machine.";

export type SummaryFreshness = "initializing" | "current" | "catching-up" | "stale" | "degraded";

export type AgentActivity = "idle" | "working" | "waiting";

export interface NodeProjectSummary {
  ref: ProjectRef;
  key: string;
  name: string;
  order: number;
  folder?: string;
  /** Sanitized repository identity (host/owner/name), never a credentialed URL. */
  repositoryHint?: string;
  /**
   * Last segment of the project's checkout path, for search. Absent from
   * summaries read before it was added and for projects without a checkout.
   */
  pathName?: string;
  /**
   * The project's configured default branch, when the node sends it
   * (`get_projects` with `includeDefaultBranch`); older nodes do not.
   */
  defaultBranch?: string;
  /** The project coordinator's newest user prompt, for sidebar ordering. */
  lastCoordinatorPromptAt?: string;
  /** Only active coordinator states travel in a project summary. */
  coordinatorActivity?: Exclude<AgentActivity, "idle">;
  /** The project's sidebar icon, a bounded raster data URL (`project-icon`). */
  icon?: string;
  /**
   * The icon's name (network-bytes 2003): present with `icon`, and alone when
   * the reader listed it in `knownIconHashes` and so already holds the bytes.
   * Absent from nodes and command nodes that predate it.
   */
  iconHash?: string;
}

export const USER_REQUEST_KINDS = ["credential", "card", "shell", "setup-approval"] as const;

export interface UserRequestSummary {
  /** Stable for the life of the request. */
  id: string;
  kind: (typeof USER_REQUEST_KINDS)[number];
  /** Absent when it belongs to the whole environment. */
  tabId?: string;
  since?: string;
}

/** The most `pendingUserRequests` an environment record holds. */
export const MAX_USER_REQUESTS = 32;

export interface NodeEnvironmentSummary {
  ref: EnvironmentRef;
  key: string;
  projectId: string;
  name: string;
  /** The node's own sidebar position within the project. */
  order: number;
  branch?: string;
  status: string;
  activity: AgentActivity;
  activityUpdatedAt?: string;
  lastActivityAt?: string;
  lastUserInteractionAt?: string;
  hasUnreadWork: boolean;
  /** Independent of the environment-wide activity indicator. */
  hasWaitingNativeTab?: boolean;
  /**
   * What lit `hasUnreadWork` (the environment record's `unreadReason`), so
   * another machine's row says "Finished" or "Question" as its own row does.
   * A fixed word, never content; absent while nothing is unread and from
   * machines whose records predate it.
   */
  unreadReason?: NodeUnreadReason;
  /** Only navigation metadata, including failures hidden by a higher-priority bell. */
  alertTabs?: {
    tabId: string;
    reason: "agent_failed" | "agent_question" | "agent_waiting";
    activityAt?: string;
    /**
     * Why it failed: a code of `failure-reasons.ts`, never text. Absent when
     * the node does not know, and from nodes that predate it.
     */
    failureReason?: FailureReason;
  }[];
  /**
   * Finished work nobody has looked at: the tabs it is in and when each
   * finished. Apart from `alertTabs`, whose readers treat every entry as
   * something that waits on the user or failed.
   */
  finishedTabs?: { tabId: string; activityAt?: string }[];
  /** Unread finished work that no tab owns. */
  environmentFinished?: true;
  /**
   * When the newest agent failure no tab owns was recorded, so a later failure
   * is a new alert rather than the dismissed one. It is the environment's own
   * (a build, a review) or a session's without a tab, such as the one that
   * fixes a review's findings.
   */
  environmentFailureAt?: string;
  /**
   * What recorded `environmentFailureAt`, when that is known. A fixed word;
   * absent for any other failure and from nodes that predate it.
   */
  environmentFailureSource?: "build-pipeline";
  /** Why the failure of `environmentFailureAt` happened, as in `alertTabs`. */
  environmentFailureReason?: FailureReason;
  /**
   * Claude tmux tabs waiting on the user and when each prompt appeared, kept
   * apart from `activity`, which reports working while any sibling works.
   */
  waitingTmuxTabs?: { tabId: string; since: string }[];
  /** When `environmentFinished` was recorded, so later work is a new alert. */
  environmentFinishedAt?: string;
  /**
   * What is left with the user apart from the unread badge, which clears when
   * its tab is viewed: credential requests, interaction cards, shell prompts
   * and setup commands that need approval. Identifiers and times only.
   */
  userRequests?: UserRequestSummary[];
  /** The error message stays on its owner. */
  lifecycleFailed?: true;
  environmentType?: string;
  /** Last segment of the environment's worktree path, for search. */
  worktreeName?: string;
  /** Owner clock; the search falls back to it when there is no activity time. */
  createdAt?: string;
  /** A retained deletion tombstone; true during failure as well as execution. */
  deleting: boolean;
  /** Fixed content-free reason, or null. Overrides row progress, not availability. */
  deleteFailure: string | null;
  /** When the running delete started, so a slow one can say how long it has taken; null otherwise. */
  deletingSince: string | null;
  /** Which step the running delete is on; absent on older machines and once it fails. */
  deletingStep?: EnvironmentDeletionStep;
  /**
   * `deleting` is left over from a merge cleanup that failed, and a new delete
   * retries it, so the row stays selectable for a bulk delete. Absent
   * otherwise, and from nodes that predate it, whose row then stays out of a
   * selection as before. The error's text stays on its machine.
   */
  deletionRetryable?: true;
  isProjectHome: boolean;
  /**
   * An existing build pipeline record names this environment, so
   * another machine's row can carry the same pipe marker as the node's own.
   * Absent otherwise, and from nodes that predate it.
   */
  buildPipeline?: true;
  /**
   * A working build pipeline runs in this environment
   * (`isWorkingBuildPipeline`), so its row reads "working" as it does on its
   * own machine. Absent otherwise, and from nodes that predate it.
   */
  buildActive?: true;
  /** The node will merge this environment's PR once it is ready. */
  autoMerge?: true;
  /**
   * Unread agent mail across the environment's mailboxes, counted as its own
   * machine's row counts it. A count only, never a message. Absent while the
   * node's agent messaging is off, with no unread mail, or from older nodes.
   */
  agentMailUnread?: number;
  /** One of its mailboxes has a failed injection. Absent like `agentMailUnread`. */
  agentMailFailed?: true;
  /**
   * Whether Docker can run containers on the node, as its own window gates
   * container actions. A machine-level fact repeated on each row so a summary
   * read needs no second command. Absent while the node does not know, and
   * from nodes that predate it; readers then treat Docker as available.
   */
  dockerAvailable?: boolean;
  /**
   * The node's last PR reading, so a command node can decide "ready to merge"
   * (`pr-merge-readiness.ts`) for another machine's rows. States only; which
   * pull request they are about is `prRef`. Absent from nodes that predate
   * them, or without a PR.
   */
  prState?: PrState;
  prHasMergeConflicts?: boolean;
  prMergeability?: GitHubPullRequestMergeability;
  /**
   * The node's own monitor vouches for that reading
   * (`isPrReadingConfirmedByMonitor`): it answered a check for this PR in its
   * current lifetime and the latest check did not fail. Present only as `true`
   * from nodes asked with `includePrMonitorHealth`; absent means unconfirmed,
   * including from nodes that predate it.
   */
  prMonitorConfirmed?: true;
  /**
   * The node's cached merge permission for the credential it merges with.
   * Absent when unknown or from older nodes; only `false` blocks readiness.
   */
  prViewerCanMerge?: boolean;
  /** Bounded check counts from the leaf monitor; failing or pending checks veto readiness. */
  prCheckSummary?: PrCheckSummary;
  /**
   * The node's "Require checks to pass" setting, for each row with a pull
   * request: it, not the reader's own, decides that machine's merges. Absent
   * from nodes that predate it.
   */
  prRequireChecks?: boolean;
  /**
   * The pull request the environment recorded, so an open pull request can
   * name its environment. The node checks and sends the owner, repository and
   * number alone, only on a summary read. The stored URL is free text and can
   * hold more, so this projection drops it; the node's raw snapshot row still
   * has it. Absent without a github.com pull request and from nodes that
   * predate it.
   */
  prRef?: GitHubPullRequestRef;
  /** How the row's pipeline, Multi Review or merge check ended. States only. */
  prPipelineResult?: NodePrPipelineResult;
}

/**
 * `PrPipelineResult` without the pull request's URL and texts, which summaries
 * never carry, and without its progress, which would be news every few seconds.
 */
export type NodePrPipelineResult = Omit<
  PrPipelineResult,
  "prUrl" | "reason" | "since" | "tests" | "retryAt"
>;

/** One node in the portal: registry view, availability and last-known summaries. */
export interface NodeSummary {
  nodeId: BackendId;
  view: NodeView;
  /** Writes are allowed only while available. */
  available: boolean;
  /**
   * The Orkestrator version from the hello of the node's current connection.
   * `null` while it is not connected: unlike the summaries below, this has no
   * last-known value. Absent from a command node that predates it.
   */
  version?: string | null;
  /**
   * The commit in that same hello, under the same rule. Also `null` for a
   * connected node whose hello has none. Absent from a command node that
   * predates it.
   */
  buildCommit?: string | null;
  /**
   * The contract domains in that same hello (plan item 5006), under the same
   * rule: `null` while not connected, and `null` for a connected node whose
   * hello has none (a release from before domain contracts). Absent from a
   * command node that predates it.
   */
  domains?: NegotiatedDomains | null;
  freshness: SummaryFreshness;
  /** When the summaries were last read from the node (command-node clock, ms). */
  loadedAt: number | null;
  truncated: boolean;
  lastError: string | null;
  projects: NodeProjectSummary[];
  environments: NodeEnvironmentSummary[];
  /**
   * Present only on an answer to `get_node_summaries` with `projectIds`
   * (network-bytes 2003): `environments` then holds only these projects'
   * rows, and a reader keeps its rows for every other project. `projects` is
   * still the whole list. Absent from a whole read and from a command node
   * that predates it, whose answer is always whole.
   */
  projectIds?: string[];
}

/**
 * The most project ids a `node-summary-changed` event or a
 * `get_node_summaries` read names; past it the whole node is read.
 */
export const MAX_SUMMARY_CHANGED_PROJECTS = 64;

const ICON_HASH_PATTERN = /^[0-9a-f]{32}$/;

/** A summary icon hash as the command node and its leaves name icons. */
export function isSummaryIconHash(value: unknown): value is string {
  return typeof value === "string" && ICON_HASH_PATTERN.test(value);
}

/**
 * The command node's own projects and environments, in the same bounded
 * form, for a client whose workspace is on another node and whose stores
 * therefore hold that node's state instead.
 */
export interface SelfNodeSummary {
  nodeId: BackendId;
  displayName: string;
  colorToken?: string;
  /** When the summaries were last read (command-node clock, ms). */
  loadedAt: number;
  truncated: boolean;
  projects: NodeProjectSummary[];
  environments: NodeEnvironmentSummary[];
}

export interface NodeSummariesResult {
  /** This command node's own identity: its environments come from the ordinary local reads. */
  selfId: BackendId;
  /**
   * This command node's own version and hello domains, which the sidebar
   * compares every node with (plan item 5006). Absent from a command node
   * that predates them.
   */
  selfVersion?: string;
  selfDomains?: NegotiatedDomains;
  nodes: NodeSummary[];
  /** Present only when asked for with `includeSelf`. */
  self?: SelfNodeSummary;
}

/** A node-sourced string rendered as text: bounded, no control characters. */
export function boundedText(value: unknown, max = MAX_TEXT): string {
  if (typeof value !== "string") return "";
  // oxlint-disable-next-line no-control-regex -- remote text is rendered as plain text
  return value.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, max);
}

/**
 * Repository identity without credentials or paths: `host/owner/name` from
 * an HTTPS or SSH-style Git remote. Anything else yields no hint, so
 * grouping never guesses from names or local paths.
 */
export function repositoryHint(gitUrl: unknown): string | undefined {
  if (typeof gitUrl !== "string" || !gitUrl || gitUrl.length > 2048) return undefined;
  const scp = /^[\w.-]+@([\w.-]+):((?:[\w.-]+\/)+[\w.-]+?)(?:\.git)?\/?$/.exec(gitUrl);
  if (scp) return `${scp[1]}/${scp[2]}`.toLowerCase();
  try {
    const url = new URL(gitUrl);
    if (!["https:", "http:", "ssh:", "git:"].includes(url.protocol)) return undefined;
    const parts = url.pathname
      .replace(/\.git\/?$/, "")
      .split("/")
      .filter(Boolean);
    if (parts.length < 2) return undefined;
    const host =
      (url.protocol === "ssh:" && url.port === "22") ||
      (url.protocol === "git:" && url.port === "9418")
        ? url.hostname
        : url.host;
    return `${host}/${parts.join("/")}`.toLowerCase();
  } catch {
    return undefined;
  }
}

/**
 * The last segment of a filesystem path, bounded, or nothing. Only the name
 * leaves the node's summary projection: the rest of the path is private.
 */
export function pathName(path: unknown): string | undefined {
  if (typeof path !== "string" || !path || path.length > 4096) return undefined;
  const trimmed = path.trim().replace(/[\\/]+$/, "");
  const segments = trimmed.split(/[\\/]/);
  const name = boundedText(segments[segments.length - 1] ?? "", MAX_PATH_NAME).trim();
  return name || undefined;
}

const PR_STATES: ReadonlySet<unknown> = new Set<PrState>(["open", "merged", "closed"]);

function normalizeActivity(value: unknown): AgentActivity {
  return value === "working" || value === "waiting" ? value : "idle";
}

export function toNodeProjectSummary(
  nodeId: BackendId,
  raw: Record<string, unknown>,
  index: number,
): NodeProjectSummary | null {
  if (typeof raw.id !== "string" || !raw.id) return null;
  const ref = projectRef(nodeId, raw.id);
  const hint = repositoryHint(raw.gitUrl);
  const checkout = pathName(raw.localPath);
  const defaultBranch =
    typeof raw.defaultBranch === "string" ? boundedText(raw.defaultBranch.trim()) : "";
  const icon = normalizeProjectIcon(raw.icon);
  const iconHash = isSummaryIconHash(raw.iconHash) ? raw.iconHash : undefined;
  const lastCoordinatorPromptAt = summaryTimestamp(raw.lastCoordinatorPromptAt);
  return {
    ref,
    key: projectKey(ref),
    name: boundedText(raw.name) || "Untitled project",
    order: typeof raw.order === "number" && Number.isFinite(raw.order) ? raw.order : index,
    ...(typeof raw.folder === "string" && raw.folder
      ? { folder: boundedText(raw.folder, 64) }
      : {}),
    ...(hint ? { repositoryHint: hint } : {}),
    ...(checkout ? { pathName: checkout } : {}),
    ...(defaultBranch ? { defaultBranch } : {}),
    ...(lastCoordinatorPromptAt ? { lastCoordinatorPromptAt } : {}),
    ...(raw.coordinatorActivity === "working" || raw.coordinatorActivity === "waiting"
      ? { coordinatorActivity: raw.coordinatorActivity }
      : {}),
    ...(icon ? { icon } : {}),
    ...(iconHash ? { iconHash } : {}),
  };
}

function summaryTimestamp(value: unknown): string | undefined {
  return typeof value === "string" &&
    value.length <= MAX_TIMESTAMP &&
    Number.isFinite(Date.parse(value))
    ? value
    : undefined;
}

/** Above this a row shows "99+" anyway; the bound keeps a summary row small. */
export const MAX_SUMMARY_MAIL_COUNT = 9_999;

function isMailCount(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value > 0 &&
    value <= MAX_SUMMARY_MAIL_COUNT
  );
}

/** Whether a delete has been asked for and not finished, running or not. */
export function environmentHasDeletionTombstone(raw: {
  lifecycleOperation?: unknown;
  deletionRequestedAt?: unknown;
}): boolean {
  return (
    raw.lifecycleOperation === "deleting" ||
    (typeof raw.deletionRequestedAt === "string" && raw.deletionRequestedAt.length > 0)
  );
}

/**
 * Why this environment's delete stopped, or null when none has failed. A failed
 * delete keeps its tombstone for restart recovery, so the tombstone alone cannot
 * say a delete is running: anything that shows progress must check this as well.
 */
export function environmentDeletionFailure(raw: {
  lifecycleOperation?: unknown;
  deletionRequestedAt?: unknown;
  deletionError?: unknown;
  cleanupAfterMergeError?: unknown;
}): string | null {
  if (!environmentHasDeletionTombstone(raw)) return null;
  for (const value of [raw.deletionError, raw.cleanupAfterMergeError]) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

/**
 * The steps a delete goes through, in order. The backend records the one it is
 * on (`deletionStep`) so a slow delete can say what it is waiting for.
 */
export const ENVIRONMENT_DELETION_STEPS = [
  "stopping-work",
  "terminals",
  "workspace-files",
  "container",
  "local-servers",
  "worktree",
  "records",
] as const;

export type EnvironmentDeletionStep = (typeof ENVIRONMENT_DELETION_STEPS)[number];

const ENVIRONMENT_DELETION_STEP_LABELS: Record<EnvironmentDeletionStep, string> = {
  "stopping-work": "stopping agents and workers",
  terminals: "closing terminals",
  "workspace-files": "removing workspace files",
  container: "removing the container",
  "local-servers": "stopping local servers",
  worktree: "removing the worktree",
  records: "removing its records",
};

export function isEnvironmentDeletionStep(value: unknown): value is EnvironmentDeletionStep {
  return (
    typeof value === "string" && (ENVIRONMENT_DELETION_STEPS as readonly string[]).includes(value)
  );
}

/** What the step is doing, as a lowercase phrase ("removing the worktree"). */
export function environmentDeletionStepLabel(step: EnvironmentDeletionStep): string {
  return ENVIRONMENT_DELETION_STEP_LABELS[step];
}

/**
 * The step a running delete is on, or null when no delete is running, it has
 * failed, or the record names no step it knows (an older or newer backend).
 */
export function environmentDeletionStep(raw: {
  lifecycleOperation?: unknown;
  deletionRequestedAt?: unknown;
  deletionError?: unknown;
  cleanupAfterMergeError?: unknown;
  deletionStep?: unknown;
}): EnvironmentDeletionStep | null {
  if (!environmentHasDeletionTombstone(raw) || environmentDeletionFailure(raw)) return null;
  return isEnvironmentDeletionStep(raw.deletionStep) ? raw.deletionStep : null;
}

/** Every `unreadReason` an environment record can carry (the environments contract's list). */
export const NODE_UNREAD_REASONS = [
  "agent_finished",
  "agent_failed",
  "agent_ready",
  "agent_waiting",
  "agent_question",
  "terminal_finished",
  "marked_unread",
  "setup_approval",
] as const;

export type NodeUnreadReason = (typeof NODE_UNREAD_REASONS)[number];

export function isNodeUnreadReason(value: unknown): value is NodeUnreadReason {
  return (NODE_UNREAD_REASONS as readonly unknown[]).includes(value);
}

type UnreadTab = {
  tabId: string;
  reason: NodeUnreadReason;
  activityAt?: string;
  failureReason?: FailureReason;
};

/** As in the owner's unread-session list, at most 32 logical sessions. */
function unreadTabsFor(raw: Record<string, unknown>): UnreadTab[] {
  if (raw.hasUnreadWork !== true) return [];
  const prefix = `env-${raw.id}:`;
  const entries = Array.isArray(raw.unreadSessionEntries)
    ? raw.unreadSessionEntries.slice(-32)
    : Array.isArray(raw.unreadSessionKeys)
      ? raw.unreadSessionKeys.slice(-32).map((sessionKey) => ({
          sessionKey,
          reason: raw.unreadReason,
          activityAt: raw.lastActivityAt,
        }))
      : [];
  const tabs: UnreadTab[] = [];
  for (const entry of entries) {
    const key: unknown = entry?.sessionKey;
    const reason: unknown = entry?.reason;
    if (
      typeof key !== "string" ||
      !key.startsWith(prefix) ||
      key.length <= prefix.length ||
      key.length > 2048
    )
      continue;
    if (!isNodeUnreadReason(reason)) continue;
    const activityAt = summaryTimestamp(entry.activityAt);
    const why = reason === "agent_failed" ? failureReason(entry.failureReason) : undefined;
    tabs.push({
      tabId: key.slice(prefix.length),
      reason,
      ...(activityAt ? { activityAt } : {}),
      ...(why ? { failureReason: why } : {}),
    });
  }
  return tabs;
}

/** At most 32, as the owner writes them; anything malformed is dropped. */
function waitingTmuxTabsFor(
  raw: Record<string, unknown>,
): NodeEnvironmentSummary["waitingTmuxTabs"] {
  if (!Array.isArray(raw.waitingTmuxTabs)) return;
  const tabs: NonNullable<NodeEnvironmentSummary["waitingTmuxTabs"]> = [];
  for (const entry of raw.waitingTmuxTabs.slice(0, 32)) {
    const tabId: unknown = entry?.tabId;
    const since = summaryTimestamp(entry?.since);
    if (typeof tabId !== "string" || !tabId || tabId.length > 2048 || !since) continue;
    tabs.push({ tabId, since });
  }
  return tabs.length ? tabs : undefined;
}

/** Bounded as the owner writes them; anything malformed is dropped. */
function userRequestsFor(raw: Record<string, unknown>): UserRequestSummary[] {
  const requests: UserRequestSummary[] = [];
  if (raw.setupApprovalRequired === true) {
    const since = summaryTimestamp(raw.setupCompletedAt);
    requests.push({ id: "setup", kind: "setup-approval", ...(since ? { since } : {}) });
  }
  if (!Array.isArray(raw.pendingUserRequests)) return requests;
  for (const entry of raw.pendingUserRequests.slice(0, MAX_USER_REQUESTS)) {
    const { id, kind, tabId } = (entry ?? {}) as Record<string, unknown>;
    const since = summaryTimestamp(entry?.since);
    if (typeof id !== "string" || !id || id.length > 256) continue;
    if (kind !== "credential" && kind !== "card" && kind !== "shell") continue;
    requests.push({
      id,
      kind,
      ...(typeof tabId === "string" && tabId && tabId.length <= 2048 ? { tabId } : {}),
      ...(since ? { since } : {}),
    });
  }
  return requests;
}

/** The row's own result, only while it is for the pull request the row has now. */
function nodePipelineResult(raw: Record<string, unknown>): {
  prPipelineResult?: NodePrPipelineResult;
} {
  const result = parsePrPipelineResult(raw.prPipelineResult);
  if (!result || result.prUrl !== raw.prUrl) return {};
  const {
    prUrl: _prUrl,
    reason: _reason,
    since: _since,
    tests: _tests,
    retryAt: _retryAt,
    ...rest
  } = result;
  return { prPipelineResult: rest };
}

type AlertTab = NonNullable<NodeEnvironmentSummary["alertTabs"]>[number];

const alertTab = ({ reason, ...tab }: UnreadTab): AlertTab[] =>
  reason === "agent_failed" || reason === "agent_question" || reason === "agent_waiting"
    ? [{ ...tab, reason }]
    : [];

/** The newest failed session that is not a tab's, which `unreadTabsFor` leaves out. */
function tablessSessionFailure(
  raw: Record<string, unknown>,
): Pick<UnreadFailure, "at" | "reason"> | undefined {
  if (!Array.isArray(raw.unreadSessionEntries)) return undefined;
  const [newest] = newestFailuresFirst(
    raw.unreadSessionEntries.slice(-32).flatMap((entry) => {
      const key: unknown = entry?.sessionKey;
      return typeof key === "string" &&
        !key.startsWith(`env-${raw.id}:`) &&
        entry.reason === "agent_failed"
        ? [{ at: summaryTimestamp(entry.activityAt), reason: failureReason(entry.failureReason) }]
        : [];
    }),
  );
  return newest;
}

/**
 * The one failure without a tab a summary carries: the environment's own or a
 * session's no tab owns, whichever is newer. Its time, source and reason are
 * always the same failure's, so it sorts among the failed tabs by when it
 * happened and never shows one failure's cause beside another's time.
 */
function environmentFailure(
  raw: Record<string, unknown>,
): Pick<
  NodeEnvironmentSummary,
  "environmentFailureAt" | "environmentFailureSource" | "environmentFailureReason"
> {
  // Kept beside an environment-wide question or wait, which does not settle it.
  if (raw.hasUnreadWork !== true) return {};
  const ownAt = raw.unreadEnvironmentReason
    ? summaryTimestamp(raw.unreadEnvironmentFailureAt)
    : undefined;
  const session = tablessSessionFailure(raw);
  const own = ownAt
    ? { at: ownAt, reason: failureReason(raw.unreadEnvironmentFailureReason) }
    : undefined;
  const failure = own && session ? newestFailuresFirst([own, session])[0]! : (own ?? session);
  if (!failure) return {};
  return {
    ...(failure.at ? { environmentFailureAt: failure.at } : {}),
    ...(failure.reason ? { environmentFailureReason: failure.reason } : {}),
    ...(failure === own && raw.unreadEnvironmentFailureSource === "build-pipeline"
      ? { environmentFailureSource: "build-pipeline" as const }
      : {}),
  };
}

/**
 * An environment record's unread failures, read exactly as its summary carries
 * them, so the owner's own row and another machine's row agree.
 */
export function recordUnreadFailures(raw: Record<string, unknown>): UnreadFailure[] {
  if (raw.hasUnreadWork !== true) return [];
  return unreadFailures({
    alertTabs: unreadTabsFor(raw).flatMap(alertTab),
    ...environmentFailure(raw),
    ...(isNodeUnreadReason(raw.unreadReason) ? { unreadReason: raw.unreadReason } : {}),
  });
}

export function toNodeEnvironmentSummary(
  nodeId: BackendId,
  raw: Record<string, unknown>,
  index = 0,
): NodeEnvironmentSummary | null {
  if (typeof raw.id !== "string" || !raw.id || typeof raw.projectId !== "string") return null;
  const ref = environmentRef(nodeId, raw.id);
  const deleteFailure = environmentDeletionFailure(raw);
  const deletingStep = environmentDeletionStep(raw);
  const worktree = pathName(raw.worktreePath);
  const lastUserInteractionAt = summaryTimestamp(raw.lastUserInteractionAt);
  const unreadTabs = unreadTabsFor(raw);
  const alertTabs = unreadTabs.flatMap(alertTab);
  const finishedTabs = unreadTabs.flatMap(({ reason, ...tab }) =>
    isFinishedAttentionReason(reason) ? [tab] : [],
  );
  // Before environment-wide and per-session work were told apart, the one
  // reason covered both.
  const environmentFinished =
    raw.hasUnreadWork === true &&
    isFinishedAttentionReason(
      raw.unreadEnvironmentReason ?? (unreadTabs.length ? undefined : raw.unreadReason),
    );
  const environmentFinishedAt =
    environmentFinished && isFinishedAttentionReason(raw.unreadEnvironmentReason)
      ? summaryTimestamp(raw.unreadEnvironmentFinishedAt)
      : undefined;
  const userRequests = userRequestsFor(raw);
  const waitingTmuxTabs = waitingTmuxTabsFor(raw);
  const prRef = boundedGitHubPullRequestRef(raw.prRef);
  return {
    ref,
    key: environmentKey(ref),
    projectId: raw.projectId,
    name: boundedText(raw.name) || "Environment",
    order: typeof raw.order === "number" && Number.isFinite(raw.order) ? raw.order : index,
    ...(typeof raw.branch === "string" ? { branch: boundedText(raw.branch) } : {}),
    status: boundedText(raw.status, 32) || "stopped",
    activity: normalizeActivity(raw.agentActivityState),
    ...(typeof raw.agentActivityUpdatedAt === "string"
      ? { activityUpdatedAt: raw.agentActivityUpdatedAt.slice(0, MAX_TIMESTAMP) }
      : {}),
    ...(typeof raw.lastActivityAt === "string"
      ? { lastActivityAt: raw.lastActivityAt.slice(0, MAX_TIMESTAMP) }
      : {}),
    ...(lastUserInteractionAt ? { lastUserInteractionAt } : {}),
    hasUnreadWork: raw.hasUnreadWork === true,
    ...(alertTabs.length ? { alertTabs } : {}),
    ...(finishedTabs.length ? { finishedTabs } : {}),
    ...(environmentFinished ? { environmentFinished: true as const } : {}),
    ...(environmentFinishedAt ? { environmentFinishedAt } : {}),
    ...(userRequests.length ? { userRequests } : {}),
    ...(waitingTmuxTabs ? { waitingTmuxTabs } : {}),
    ...environmentFailure(raw),
    ...(typeof raw.lifecycleError === "string" && raw.lifecycleError
      ? { lifecycleFailed: true as const }
      : {}),
    ...(raw.hasWaitingNativeTab === true ? { hasWaitingNativeTab: true } : {}),
    ...(raw.hasUnreadWork === true && isNodeUnreadReason(raw.unreadReason)
      ? { unreadReason: raw.unreadReason }
      : {}),
    ...(typeof raw.environmentType === "string"
      ? { environmentType: boundedText(raw.environmentType, 32) }
      : {}),
    ...(worktree ? { worktreeName: worktree } : {}),
    ...(typeof raw.createdAt === "string" && raw.createdAt
      ? { createdAt: raw.createdAt.slice(0, MAX_TIMESTAMP) }
      : {}),
    // Availability stays fenced until the tombstone is removed, even on failure.
    deleting: environmentHasDeletionTombstone(raw),
    deleteFailure: deleteFailure ? NODE_DELETE_FAILURE : null,
    deletingSince:
      deleteFailure === null &&
      environmentHasDeletionTombstone(raw) &&
      typeof raw.lifecycleOperationStartedAt === "string" &&
      raw.lifecycleOperationStartedAt
        ? raw.lifecycleOperationStartedAt.slice(0, MAX_TIMESTAMP)
        : null,
    ...(deletingStep ? { deletingStep } : {}),
    ...(typeof raw.cleanupAfterMergeError === "string" && raw.cleanupAfterMergeError.length > 0
      ? { deletionRetryable: true as const }
      : {}),
    isProjectHome: raw.projectHome === true,
    ...(raw.buildPipeline === true ? { buildPipeline: true as const } : {}),
    ...(raw.buildActive === true ? { buildActive: true as const } : {}),
    ...(raw.autoMerge === true ? { autoMerge: true as const } : {}),
    ...(isMailCount(raw.agentMailUnread) ? { agentMailUnread: raw.agentMailUnread } : {}),
    ...(raw.agentMailFailed === true ? { agentMailFailed: true as const } : {}),
    ...(typeof raw.dockerAvailable === "boolean" ? { dockerAvailable: raw.dockerAvailable } : {}),
    ...(PR_STATES.has(raw.prState) ? { prState: raw.prState as PrState } : {}),
    ...(typeof raw.hasMergeConflicts === "boolean"
      ? { prHasMergeConflicts: raw.hasMergeConflicts }
      : {}),
    ...(isPrMergeability(raw.prMergeability) ? { prMergeability: raw.prMergeability } : {}),
    ...(isPrCheckSummary(raw.prCheckSummary)
      ? {
          prCheckSummary: copyPrCheckSummary(raw.prCheckSummary),
        }
      : {}),
    ...(raw.prMonitorConfirmed === true ? { prMonitorConfirmed: true as const } : {}),
    ...(typeof raw.prViewerCanMerge === "boolean"
      ? { prViewerCanMerge: raw.prViewerCanMerge }
      : {}),
    ...(typeof raw.prRequireChecks === "boolean" ? { prRequireChecks: raw.prRequireChecks } : {}),
    ...(prRef ? { prRef } : {}),
    ...nodePipelineResult(raw),
  };
}
