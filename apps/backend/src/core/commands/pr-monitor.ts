import { parseGitHubRepositoryRemote } from "@orkestrator/protocol/github-repository";
import {
  gitHubCli,
  gitHubCliEnv,
  type GitHubCliSelection,
  classifyPrDetectionFailure,
  gitHubCredentialSource,
  latestCheckAt,
  parsePrViewerPermission,
  PR_VIEWER_PERMISSION_TIMEOUT_MS,
  type PrDetection,
  type PrMonitorKanbanTask,
  type PrMonitorTarget,
  prViewerPermissionArgs,
  type PrViewerPermissionCache,
  prViewerPermissionScope,
  prViewerRepository,
} from "../git/index.js";
import {
  failingCheckNames,
  parsePrRequiredChecks,
  PR_REQUIRED_CHECKS_TIMEOUT_MS,
  prRequiredChecksArgs,
  type PrRequiredChecksCache,
} from "../git/pr-required-checks.js";
import { runCommand } from "../shell.js";
import type { Environment } from "../models.js";
import type { KanbanStorage, StorageService } from "../storage/index.js";
import { withContainerRuntimeCredential } from "../containers/index.js";
import { quoteShell } from "./agent-support.js";
import {
  parsePrCheckSummary,
  parsePrDetectionOutput,
  parseKnownPrDetectionOutput,
  validatePrDetectionBranch,
} from "./review.js";
import { dockerExec } from "./container-exec.js";
import { mapWithConcurrency } from "./files.js";
import { recurringWorkMetrics } from "../recurring/index.js";
import type { PrDetectionResult } from "./review.js";
import {
  isProjectHomeEnvironment,
  readCheckoutBranch,
  reconcileProjectHomeEnvironment,
  type ProjectHomeCheckoutReads,
} from "../project-home-environment.js";
import type { PrCheckSummary } from "@orkestrator/protocol/pr-monitor";
import {
  prBatchMember,
  type PrBatchGroup,
  type PrBatchReading,
  type PrMonitorBatchReader,
} from "./pr-monitor-batch.js";
import type { PrBranchDiscoveryBatchReader } from "./pr-branch-discovery-batch.js";

export { PrBranchDiscoveryBatchReader } from "./pr-branch-discovery-batch.js";

export type StoredKanbanTask = Awaited<ReturnType<KanbanStorage["getKanbanTasks"]>>[number];

/**
 * What one environment's task lookup found, and the Kanban and build-pipeline
 * store revisions it was read at. While neither revision moves, the answer is
 * still current and the next check reads nothing (efficiency 2001, S-3).
 */
interface TaskLookup {
  projectId: string;
  kanbanRevision: number | null;
  pipelineRevision: number | null;
  task: PrMonitorKanbanTask | null;
}

/** Lookups per storage instance, bounded: entries are cheap to rebuild. */
const taskLookups = new WeakMap<StorageService, Map<string, TaskLookup>>();
const MAX_TASK_LOOKUPS = 512;

function lookupsFor(storage: StorageService): Map<string, TaskLookup> {
  let lookups = taskLookups.get(storage);
  if (!lookups) {
    lookups = new Map();
    taskLookups.set(storage, lookups);
  }
  return lookups;
}

function monitorTask(task: StoredKanbanTask): PrMonitorKanbanTask {
  return {
    taskId: task.id,
    status: task.status,
    prUrl: task.prUrl ?? null,
    prState: task.prState ?? null,
    prMergeCommented: task.prMergeCommented === true,
    prMergeDoneUrl: task.prMergeDoneUrl ?? null,
    hasCommentText: (text) => task.comments.some((comment) => comment.text === text),
  };
}

/** A fresh copy of a remembered answer, so a caller cannot change the cache. */
function copyTask(task: PrMonitorKanbanTask | null): PrMonitorKanbanTask | null {
  return task ? { ...task } : null;
}

/**
 * Finds the kanban task linked to an environment: directly via the task's
 * `environmentId`, or through a persisted build pipeline for tasks launched by
 * the build flow (which associates the pipeline, not the task, with the
 * environment). Mirrors the renderer's `findTaskForEnvironment`.
 *
 * The answer is remembered with the Kanban and pipeline store revisions it was
 * read at, and reused while both are unchanged: every ticket write moves the
 * Kanban revision, so a PR state the monitor itself stored is seen on the next
 * check. When either revision moves, reselect the first link in stored order
 * from the project's link fields before reading the ticket body.
 */
export async function findKanbanTaskForEnvironment(
  storage: StorageService,
  environmentId: string,
): Promise<PrMonitorKanbanTask | null> {
  const environment = await storage.getEnvironment(environmentId);
  const lookups = lookupsFor(storage);
  if (!environment) {
    lookups.delete(environmentId);
    return null;
  }
  const projectId = environment.projectId;
  // Revisions are read before the content, so a write landing in between
  // reads as a change on the next check rather than being missed.
  const kanbanRevision = storage.kanban.kanbanStoreRevision();
  const pipelineRevision = storage.buildPipelineStoreRevision();
  const cached = lookups.get(environmentId);
  if (
    cached &&
    cached.projectId === projectId &&
    cached.kanbanRevision === kanbanRevision &&
    cached.pipelineRevision === pipelineRevision
  ) {
    return copyTask(cached.task);
  }

  const direct = await storage.kanban.findKanbanTaskForEnvironment(projectId, environmentId);

  let task: PrMonitorKanbanTask | null = direct ? monitorTask(direct) : null;
  if (!task) task = await findPipelineTask(storage, projectId, environmentId);

  lookups.delete(environmentId);
  lookups.set(environmentId, {
    projectId,
    kanbanRevision,
    pipelineRevision,
    task,
  });
  while (lookups.size > MAX_TASK_LOOKUPS) {
    lookups.delete(lookups.keys().next().value!);
  }
  return copyTask(task);
}

/** The task a build pipeline of this environment was launched for, oldest pipeline first. */
async function findPipelineTask(
  storage: StorageService,
  projectId: string,
  environmentId: string,
): Promise<PrMonitorKanbanTask | null> {
  const pipelines = (await storage.listBuildPipelinesForEnvironment(projectId, environmentId)).sort(
    (left, right) => left.updatedAt.localeCompare(right.updatedAt),
  );
  for (const pipeline of pipelines) {
    const snapshot = pipeline.snapshot as Record<string, unknown> | null | undefined;
    if (typeof snapshot?.taskId !== "string" || !snapshot.taskId) continue;
    const source = snapshot.source as Record<string, unknown> | undefined;
    if (source !== undefined && source?.type !== "kanban") continue;
    const task = await storage.kanban.getKanbanTask(snapshot.taskId, projectId);
    if (task) return monitorTask(task);
    // The pipeline knows the task id but the task body is not in this
    // project's board (or was pruned); operate on the id alone.
    return {
      taskId: snapshot.taskId,
      status: null,
      prUrl: null,
      prState: null,
      prMergeCommented: false,
      prMergeDoneUrl: null,
      hasCommentText: () => false,
    };
  }
  return null;
}

export interface PrMonitorDetectionRequest {
  args: string[];
  shellCommand: string;
  knownPrUrl: string | null;
  branch: string;
  homeBase?: string;
}

export interface PrMonitorCheckRequest {
  args: string[];
  shellCommand: string;
}

/**
 * Selects immutable-URL lookup while a known PR is nonterminal. A branch
 * lookup is suitable for discovery but GitHub commonly deletes the head branch
 * as part of merging, at which point it can no longer find the open PR whose
 * terminal state the monitor still needs to observe. Once terminal, branch
 * discovery resumes so a replacement PR on the same branch can be found.
 */
export function getPrMonitorDetectionRequest(target: PrMonitorTarget): PrMonitorDetectionRequest {
  const headBranch = validatePrDetectionBranch(target.branch);
  if (target.prUrl && target.prState !== "merged" && target.prState !== "closed") {
    const args = [
      "pr",
      "view",
      target.prUrl,
      "--json",
      target.projectHome
        ? "url,title,state,headRefOid,mergeable,baseRefOid,mergeStateStatus,isDraft,updatedAt,autoMergeRequest,headRefName,baseRefName,isCrossRepository"
        : "url,title,state,headRefOid,mergeable,baseRefOid,mergeStateStatus,isDraft,updatedAt,autoMergeRequest,baseRefName",
    ];
    return {
      args,
      shellCommand: `gh pr view ${quoteShell(target.prUrl)} --json ${args.at(-1)}`,
      knownPrUrl: target.prUrl,
      branch: headBranch,
      homeBase: target.projectHome ? target.defaultBranch : undefined,
    };
  }
  const args = [
    "pr",
    "list",
    "--head",
    headBranch,
    "--state",
    "all",
    "--limit",
    "30",
    "--json",
    target.projectHome
      ? "url,title,state,headRefOid,mergeable,mergeStateStatus,isDraft,updatedAt,headRefName,baseRefName,isCrossRepository"
      : "url,title,state,headRefOid,mergeable,mergeStateStatus,isDraft,updatedAt,baseRefName,isCrossRepository",
  ];
  return {
    args,
    shellCommand: `gh pr list --head ${quoteShell(headBranch)} --state all --limit 30 --json ${args.at(-1)}`,
    knownPrUrl: null,
    branch: headBranch,
    homeBase: target.projectHome ? target.defaultBranch : undefined,
  };
}

/**
 * CI checks are intentionally fetched separately from authoritative PR
 * metadata. Some tokens can read pull requests but not check rollups; a badge
 * permission must never stop merge/close detection or linked-task updates.
 */
export function getPrMonitorCheckRequest(prUrl: string): PrMonitorCheckRequest {
  const args = ["pr", "view", prUrl, "--json", "statusCheckRollup,headRefOid"];
  return {
    args,
    shellCommand: `gh pr view ${quoteShell(prUrl)} --json statusCheckRollup,headRefOid`,
  };
}

export function parsePrMonitorCheckResponse(stdout: string, expectedHeadSha?: string | null) {
  return parsePrMonitorCheckRollup(stdout, expectedHeadSha).summary;
}

/**
 * The rollup's summary, with the head it describes, the names of its failing
 * checks and when a check last finished (null in a batched reading, which does
 * not ask for times). `known` is false when the answer holds no list of checks,
 * which the summary alone cannot tell from a pull request without any.
 */
export function parsePrMonitorCheckRollup(
  stdout: string,
  expectedHeadSha?: string | null,
  now = Date.now(),
): {
  summary: PrCheckSummary;
  known: boolean;
  headSha: string | null;
  failing: string[];
  latestAt: string | null;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.trim());
  } catch {
    throw new Error("Failed to parse gh PR check output");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Failed to parse gh PR check output");
  }
  const { headRefOid, statusCheckRollup } = parsed as Record<string, unknown>;
  if (expectedHeadSha && headRefOid !== expectedHeadSha) {
    throw new Error("PR head changed while reading checks");
  }
  return {
    summary: parsePrCheckSummary(statusCheckRollup),
    known: statusCheckRollup === null || Array.isArray(statusCheckRollup),
    headSha:
      typeof headRefOid === "string" && /^[a-f0-9]{40}$/i.test(headRefOid) ? headRefOid : null,
    failing: failingCheckNames(statusCheckRollup),
    // A commit status has only the time it was set, which `gh` calls `startedAt`.
    latestAt: latestCheckAt(
      (Array.isArray(statusCheckRollup) ? statusCheckRollup : []).map(
        (check: { completedAt?: unknown; startedAt?: unknown } | null) =>
          check?.completedAt ?? check?.startedAt,
      ),
      now,
    ),
  };
}

/**
 * Adds how many failing checks GitHub requires, asking through the same
 * runner only when a check fails and the cache has no answer for this head
 * and failing set. Never fails the reading: unknown leaves it absent.
 */
async function withRequiredFailures(
  rollup: ReturnType<typeof parsePrMonitorCheckRollup>,
  prUrl: string,
  cache: PrRequiredChecksCache | undefined,
  runGh: (args: string[]) => Promise<string>,
): Promise<PrCheckSummary> {
  const { summary, headSha, failing } = rollup;
  if (!cache || !headSha || failing.length === 0) return summary;
  const args = prRequiredChecksArgs(prUrl);
  if (!args) return summary;
  const requiredFailed = await cache.resolve(prUrl, headSha, failing, async () =>
    parsePrRequiredChecks(await runGh(args), headSha, failing),
  );
  return requiredFailed === null ? summary : { ...summary, requiredFailed };
}

/**
 * The activity signals of a known PR's lookup, for the monitor's quiet
 * backoff: GitHub's `updatedAt` and whether GitHub's own auto-merge is armed.
 * Absent from branch discovery, which does not feed the backoff.
 */
export function prMonitorActivity(
  request: PrMonitorDetectionRequest,
  stdout: string,
): Pick<PrDetection, "updatedAt" | "autoMergeRequested"> {
  if (!request.knownPrUrl) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return {};
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
  const { updatedAt, autoMergeRequest } = parsed as Record<string, unknown>;
  return {
    ...(typeof updatedAt === "string" ? { updatedAt } : {}),
    ...(autoMergeRequest === null
      ? { autoMergeRequested: false }
      : typeof autoMergeRequest === "object" && autoMergeRequest !== undefined
        ? { autoMergeRequested: true }
        : {}),
  };
}

function parseMonitorDetection(
  request: PrMonitorDetectionRequest,
  stdout: string,
): (PrDetectionResult & Pick<PrDetection, "updatedAt" | "autoMergeRequested">) | null {
  const parsed = parsePrMonitorDetectionResponse(request, stdout);
  return parsed ? { ...parsed, ...prMonitorActivity(request, stdout) } : null;
}

/**
 * The batch group of a local known-PR lookup: one per GitHub host and
 * Settings credential source. Every local `gh` run uses that credential
 * (`gitHubCliEnv`), so members provably share it. A container's PR asks this
 * group first ({@link detectEnvironmentPullRequest}). Null for a PR a batch
 * cannot name (another host).
 */
export async function localPrBatchGroup(
  prUrl: string,
  storage: StorageService | undefined,
): Promise<PrBatchGroup | null> {
  const repository = prViewerRepository(prUrl);
  if (!repository || !prBatchMember(prUrl)) return null;
  return localGitHubBatchGroup(repository.host, storage);
}

async function localGitHubBatchGroup(
  host: string,
  storage?: StorageService,
): Promise<PrBatchGroup> {
  const global = (await storage?.loadConfig())?.global;
  const source = global ? gitHubCredentialSource(global) : "host-cli";
  return { key: `local-gh:${host}:${source}`, host };
}

/**
 * The batch group of a container's known-PR lookups: the container's own
 * runtime credential, so the query runs in that container (`containerId`)
 * and no other environment shares it. One query reads the PR and its head's
 * check rollup, where the per-PR path cost two login-shell `docker exec`s.
 */
export function containerPrBatchGroup(containerId: string, prUrl: string): PrBatchGroup | null {
  const repository = prViewerRepository(prUrl);
  if (!repository || !prBatchMember(prUrl)) return null;
  return {
    key: `container:${containerId}:${repository.host}`,
    host: repository.host,
    containerId,
  };
}

/** `gh <args>` in a container, with its runtime credential, through a login shell. */
export function runContainerGh(
  containerId: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<string> {
  return dockerExec(
    containerId,
    withContainerRuntimeCredential(["gh", ...args].map(quoteShell).join(" ")),
    timeoutMs,
  );
}

// Leave the container its own detection budget even if host gh is slow.
export const CONTAINER_PR_HOST_PROBE_MS = 1_000;

async function opportunisticHostPrBatch(
  batch: PrMonitorBatchReader,
  prUrl: string,
  options: { storage?: StorageService; fresh?: boolean; includeCheckSummary?: boolean },
): Promise<PrBatchReading | null> {
  let host: PrBatchGroup | null = null;
  let expired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        expired = true;
        resolve(null);
      }, CONTAINER_PR_HOST_PROBE_MS);
    });
    const lookup = async () => {
      host = await localPrBatchGroup(prUrl, options.storage);
      if (!host || expired) return null;
      return batch.read(host, prUrl, {
        fresh: options.fresh,
        respectRateLimit: true,
        rollup: options.includeCheckSummary === true,
      });
    };
    const reading = await Promise.race([deadline, lookup()]).catch(() => null);
    if (!reading && host) batch.forget(host, prUrl);
    return reading;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Prefer the host batch when it can answer the requested fields in time.
 * Fall back to the container batch, then to individual reads if needed.
 */
async function containerPrBatchReading(
  batch: PrMonitorBatchReader,
  containerId: string,
  prUrl: string,
  options: { storage?: StorageService; fresh?: boolean; includeCheckSummary?: boolean },
): Promise<PrBatchReading | null> {
  const host = await opportunisticHostPrBatch(batch, prUrl, options);
  if (host && (!options.includeCheckSummary || host.pullRequest.state !== "OPEN" || host.rollup)) {
    return host;
  }
  const own = containerPrBatchGroup(containerId, prUrl);
  if (!own) return host;
  const reading = await batch.read(own, prUrl, {
    fresh: options.fresh,
    rollup: options.includeCheckSummary === true,
  });
  if (!reading) batch.forget(own, prUrl);
  return reading ?? host;
}

/**
 * A finished local environment's branch listing from its host's shared query,
 * or null to run `gh pr list` as before: not a background discovery of a
 * merged or closed pull request, a fresh read, or anything the batch cannot
 * answer. Use the checkout only when it identifies a single GitHub repository.
 */
async function terminalBranchListing(
  target: PrMonitorTarget,
  request: PrMonitorDetectionRequest,
  options: {
    branchBatch?: PrBranchDiscoveryBatchReader;
    storage?: StorageService;
    fresh?: boolean;
    branchDiscoveryDueAt?: () => number;
  },
): Promise<unknown[] | null> {
  if (!options.branchBatch || options.fresh || request.knownPrUrl || !target.prUrl) return null;
  if (target.prState !== "merged" && target.prState !== "closed") return null;
  if (
    !target.worktreePath ||
    process.env.GH_REPO ||
    (process.env.GH_HOST && process.env.GH_HOST !== "github.com")
  ) {
    return null;
  }
  const remotes = await runCommand("git", ["remote", "-v"], {
    cwd: target.worktreePath,
    timeoutMs: PR_DETECTION_TIMEOUT_MS,
  }).catch(() => null);
  const fetchRemotes = remotes?.stdout
    .trim()
    .split("\n")
    .flatMap((line) => {
      const match = /^(\S+)\t(.+) \(fetch\)$/.exec(line);
      return match?.[1] && match[2] ? [{ name: match[1], url: match[2] }] : [];
    });
  const checkoutRemote = fetchRemotes?.length === 1 ? fetchRemotes[0] : undefined;
  if (!checkoutRemote) return null;
  const remote = parseGitHubRepositoryRemote(checkoutRemote.url);
  if (!remote.ok) return null;
  // A default set through gh can point at a repository outside the remote
  // list. Let gh resolve explicit overrides that name a different repository.
  const resolution = await runCommand(
    "git",
    ["config", "--get", "--default", "base", `remote.${checkoutRemote.name}.gh-resolved`],
    { cwd: target.worktreePath, timeoutMs: PR_DETECTION_TIMEOUT_MS },
  ).catch(() => null);
  if (resolution?.stdout.trim() !== "base") return null;
  const { owner, name } = remote.repository;
  const group = await localGitHubBatchGroup("github.com", options.storage);
  return options.branchBatch.read(group, {
    owner,
    repo: name,
    branch: request.branch,
    dueAt: options.branchDiscoveryDueAt,
  });
}

/**
 * A container's branch discovery asked with the host's `gh`, after its own
 * failed: a container may have no GitHub sign-in, or still hold one that the
 * host has renewed since. Null when the host cannot answer either, or when
 * GitHub refused the container for its rate limit, which is waited out.
 */
async function hostBranchListing(
  target: PrMonitorTarget,
  request: PrMonitorDetectionRequest,
  options: { storage?: StorageService; gitHubCli?: GitHubCliSelection },
  failure: unknown,
): Promise<string | null> {
  const { storage } = options;
  if (!storage || request.knownPrUrl) return null;
  if (classifyPrDetectionFailure(failure).kind === "rate-limited") return null;
  try {
    const environment = await storage.getEnvironment(target.environmentId);
    const project = environment && (await storage.getProject(environment.projectId));
    const remote = project ? parseGitHubRepositoryRemote(project.gitUrl) : null;
    if (!remote?.ok) return null;
    const { owner, name } = remote.repository;
    const { stdout } = await runCommand(
      gitHubCli(options.gitHubCli),
      [...request.args, "--repo", `github.com/${owner}/${name}`],
      { timeoutMs: PR_DETECTION_TIMEOUT_MS, env: await gitHubCliEnv(storage) },
    );
    return stdout;
  } catch {
    return null;
  }
}

export function parsePrMonitorDetectionResponse(
  request: PrMonitorDetectionRequest,
  stdout: string,
): PrDetectionResult | null {
  if (request.homeBase || !request.knownPrUrl) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(stdout);
    } catch {
      throw new Error(
        request.knownPrUrl
          ? "Failed to parse gh pr view output"
          : "Failed to parse gh pr list output",
      );
    }
    if (!request.knownPrUrl && !Array.isArray(parsed))
      throw new Error("Failed to parse gh pr list output");
    const matches = (entry: unknown) =>
      typeof entry === "object" &&
      entry !== null &&
      (entry as Record<string, unknown>).isCrossRepository === false &&
      (!request.homeBase ||
        ((entry as Record<string, unknown>).headRefName === request.branch &&
          (entry as Record<string, unknown>).baseRefName === request.homeBase));
    if (request.knownPrUrl) {
      if (!matches(parsed)) return null;
    } else {
      stdout = JSON.stringify(Array.isArray(parsed) ? parsed.filter(matches) : []);
    }
  }
  return request.knownPrUrl
    ? parseKnownPrDetectionOutput(stdout, request.knownPrUrl)
    : parsePrDetectionOutput(stdout, request.branch);
}

/**
 * Resolve the branch from the live checkout when possible.
 *
 * Stored environment data from versions with the manual-rename bug can name a
 * branch that Git never adopted. PR discovery must follow the branch an agent
 * can actually push, while a stopped/unavailable/detached checkout safely falls
 * back to the stored value.
 */
export async function resolvePrDetectionBranch(target: PrMonitorTarget): Promise<string> {
  const fallback = validatePrDetectionBranch(target.branch);
  let stdout: string | null = null;
  if (target.kind === "local") {
    if (!target.worktreePath) return fallback;
    stdout = await runCommand("git", ["-C", target.worktreePath, "branch", "--show-current"], {
      timeoutMs: 10_000,
    }).then(
      (result) => result.stdout,
      () => null,
    );
  } else {
    if (!target.containerId) return fallback;
    stdout = await dockerExec(
      target.containerId,
      "git -C /workspace branch --show-current",
      10_000,
    ).then(
      (result) => result,
      () => null,
    );
  }
  const liveBranch = stdout?.trim();
  return liveBranch ? validatePrDetectionBranch(liveBranch) : fallback;
}

/** Checkouts read at once; a container's is a `docker exec`. */
const CHECKOUT_READS = 8;

/**
 * The branch each environment's checkout is on, or the recorded one while it
 * cannot be read. One that is being deleted and a project home are left out:
 * neither is a pull request's environment by its branch.
 */
export async function readCheckoutBranches(
  environments: readonly PrMonitorEnvironment[],
): Promise<Map<string, string>> {
  const branches = new Map<string, string>();
  const readable = environments.filter(
    (environment) => !environmentIsDeleting(environment) && !isProjectHomeEnvironment(environment),
  );
  await mapWithConcurrency(readable, CHECKOUT_READS, async (environment) => {
    const target = environmentToPrMonitorTarget(environment);
    const live = target.ready ? await resolvePrDetectionBranch(target).catch(() => null) : null;
    branches.set(environment.id, live ?? environment.branch);
  });
  return branches;
}

/** The commit an environment's checkout is at, or null while it cannot be read. */
export async function readCheckoutHead(target: PrMonitorTarget): Promise<string | null> {
  const read =
    target.kind === "local"
      ? target.worktreePath &&
        runCommand("git", ["-C", target.worktreePath, "rev-parse", "--verify", "HEAD"], {
          timeoutMs: 10_000,
        }).then((result) => result.stdout)
      : target.containerId &&
        dockerExec(target.containerId, "git -C /workspace rev-parse --verify HEAD", 10_000);
  const head = await Promise.resolve(read || null).catch(() => null);
  return head?.trim() || null;
}

/** Budget for one PR lookup at the `gh` boundary; the rollup has its own 10 s. */
export const PR_DETECTION_TIMEOUT_MS = 30_000;

/**
 * Host/auth scope for sharing a rate-limit cooldown.
 *
 * Every local environment runs the host's `gh` with the backend's own process
 * environment and the user's single `gh` configuration, and `gh` selects its
 * credential by GitHub host. Two local lookups against the same host therefore
 * provably share one credential and one rate-limit budget. The host is only
 * known from a stored PR URL; branch discovery without one has no provable
 * scope. Containers source their own runtime credential inside the container,
 * which the backend cannot prove equal across containers, so they never share.
 * Tokens are never read, hashed or logged for this.
 */
export function prMonitorCooldownScope(target: PrMonitorTarget): string | null {
  if (target.kind !== "local" || !target.prUrl) return null;
  try {
    const host = new URL(target.prUrl).host.toLowerCase();
    return host ? `local-gh:${host}` : null;
  } catch {
    return null;
  }
}

/**
 * Adds the cached merge permission to an open PR's detection, asking GitHub
 * through the same runner only when the cache has no current answer. Never
 * fails the detection: a lookup error leaves the permission unknown.
 */
async function withViewerPermission<T extends PrDetectionResult>(
  detection: T,
  target: PrMonitorTarget,
  cache: PrViewerPermissionCache | undefined,
  runGh: (args: string[]) => Promise<string>,
): Promise<T & Pick<PrDetection, "viewerCanMerge">> {
  if (!cache || detection.state !== "open") return detection;
  const repository = prViewerRepository(detection.url);
  const scope = prViewerPermissionScope(target);
  if (!repository || !scope) return { ...detection, viewerCanMerge: null };
  const viewerCanMerge = await cache.resolve(scope, repository, async () =>
    parsePrViewerPermission(await runGh(prViewerPermissionArgs(repository))),
  );
  return { ...detection, viewerCanMerge };
}

/** Runs immutable lookup for known PRs and branch discovery for unknown PRs. */
export async function detectEnvironmentPullRequest(
  target: PrMonitorTarget,
  options: {
    includeCheckSummary?: boolean;
    /**
     * Rereads a project home's durable record first, so a lookup follows the
     * home's current checkout rather than the target captured when it was queued.
     * Also supplies the selected GitHub credential for local `gh` runs;
     * omitting storage uses the host login.
     */
    storage?: StorageService;
    /** The backend's `gh` for local runs; omitted, `gh` comes from PATH. */
    gitHubCli?: GitHubCliSelection;
    /** Fills `viewerCanMerge` for an open PR; omitted, it stays absent. */
    viewerPermissions?: PrViewerPermissionCache;
    /** Fills the check summary's `requiredFailed` when a check fails; omitted, it stays absent. */
    requiredChecks?: PrRequiredChecksCache;
    /**
     * Reads a known PR together with the others of its host and credential
     * (`pr-monitor-batch.ts`); omitted, every lookup is its own `gh pr view`.
     * A container's PR is read by the host's group when the host can read
     * it, else by a group of its own container.
     */
    batch?: PrMonitorBatchReader;
    /**
     * Answers a finished local environment's background branch discovery
     * together with the others of its host and credential
     * (`pr-branch-discovery-batch.ts`); omitted, each runs its own
     * `gh pr list`. Never used for a fresh read.
     */
    branchBatch?: PrBranchDiscoveryBatchReader;
    branchDiscoveryDueAt?: () => number;
    /** Skip a shared reading: someone is waiting on GitHub's current answer. */
    fresh?: boolean;
  } = {},
): Promise<PrDetection | null> {
  if (target.projectHome) {
    if (options.storage) {
      const current = await options.storage.getEnvironment(target.environmentId);
      if (!current) return null;
      target = await projectHomePrTarget(current, options.storage);
    }
    if (!target.ready) return null;
    const branch = target.worktreePath ? await readCheckoutBranch(target.worktreePath) : "";
    if (!branch || !target.defaultBranch || branch === target.defaultBranch) return null;
    target = {
      ...target,
      branch,
      ...(branch !== target.branch ? { prUrl: null, prState: null } : {}),
    };
  }
  const detectionTarget =
    target.prUrl && target.prState !== "merged" && target.prState !== "closed"
      ? target
      : { ...target, branch: await resolvePrDetectionBranch(target) };
  const request = getPrMonitorDetectionRequest(detectionTarget);
  if (target.kind === "local") {
    if (!target.worktreePath) throw new Error("Local environment has no worktree path");
    const batch =
      options.batch && request.knownPrUrl
        ? await localPrBatchGroup(request.knownPrUrl, options.storage)
        : null;
    let reading: PrBatchReading | null = null;
    if (batch && options.batch && request.knownPrUrl) {
      reading = await options.batch.read(batch, request.knownPrUrl, {
        fresh: options.fresh,
        rollup: options.includeCheckSummary === true,
      });
      if (!reading) options.batch.forget(batch, request.knownPrUrl);
    }
    const worktreePath = target.worktreePath;
    const read = async () =>
      (
        await runCommand(gitHubCli(options.gitHubCli), request.args, {
          cwd: worktreePath,
          timeoutMs: PR_DETECTION_TIMEOUT_MS,
          env: await gitHubCliEnv(options.storage),
        })
      ).stdout;
    const listing = reading ? null : await terminalBranchListing(target, request, options);
    const stdout = reading
      ? JSON.stringify(reading.pullRequest)
      : listing
        ? JSON.stringify(listing)
        : batch && options.batch
          ? await options.batch.readUnbatched(batch, read)
          : await read();
    const parsed = parseMonitorDetection(request, stdout);
    if (!parsed) return null;
    const detection = await withViewerPermission(
      parsed,
      target,
      options.viewerPermissions,
      async (args) =>
        (
          await runCommand(gitHubCli(options.gitHubCli), args, {
            cwd: worktreePath,
            timeoutMs: PR_VIEWER_PERMISSION_TIMEOUT_MS,
            env: await gitHubCliEnv(options.storage),
          })
        ).stdout,
    );
    if (detection.state !== "open" || options.includeCheckSummary !== true) {
      return { ...detection, checkSummaryStatus: "skipped" };
    }
    const checkRequest = getPrMonitorCheckRequest(detection.url);
    try {
      recurringWorkMetrics.requested("pr-check-rollup");
      const runGh = async (args: string[], timeoutMs: number) =>
        (
          await runCommand(gitHubCli(options.gitHubCli), args, {
            cwd: worktreePath,
            timeoutMs,
            env: await gitHubCliEnv(options.storage),
          })
        ).stdout;
      // The batch read the rollup with the head it describes; otherwise it
      // stays the separate per-PR read.
      const batchRollup =
        reading?.rollup && reading.pullRequest.headRefOid === detection.headSha
          ? JSON.stringify({
              headRefOid: reading.pullRequest.headRefOid,
              statusCheckRollup: reading.rollup,
            })
          : null;
      const checkSummary = await recurringWorkMetrics.observe("pr-check-rollup", async () =>
        withRequiredFailures(
          parsePrMonitorCheckRollup(
            batchRollup ?? (await runGh(checkRequest.args, 10_000)),
            detection.headSha,
          ),
          detection.url,
          options.requiredChecks,
          (args) => runGh(args, PR_REQUIRED_CHECKS_TIMEOUT_MS),
        ),
      );
      return {
        ...detection,
        checkSummary,
        checkSummaryStatus: "succeeded",
      };
    } catch {
      return { ...detection, checkSummaryStatus: "failed" };
    }
  }
  if (!target.containerId) throw new Error("Container environment has no container id");
  const containerId = target.containerId;
  const reading =
    options.batch && request.knownPrUrl
      ? await containerPrBatchReading(options.batch, containerId, request.knownPrUrl, options)
      : null;
  // Same budget as the local `gh` call. The generic docker exec default is two
  // minutes, which would hold one of the two shared detection slots that long.
  const output = reading
    ? JSON.stringify(reading.pullRequest)
    : await dockerExec(
        containerId,
        withContainerRuntimeCredential(request.shellCommand),
        PR_DETECTION_TIMEOUT_MS,
      ).catch(async (error: unknown) => {
        const listing = await hostBranchListing(target, request, options, error);
        if (listing === null) throw error;
        return listing;
      });
  const parsed = parseMonitorDetection(request, output);
  if (!parsed) return null;
  const detection = await withViewerPermission(parsed, target, options.viewerPermissions, (args) =>
    dockerExec(
      containerId,
      withContainerRuntimeCredential(["gh", ...args].map(quoteShell).join(" ")),
      PR_VIEWER_PERMISSION_TIMEOUT_MS,
    ),
  );
  if (detection.state !== "open" || options.includeCheckSummary !== true) {
    return { ...detection, checkSummaryStatus: "skipped" };
  }
  const checkRequest = getPrMonitorCheckRequest(detection.url);
  // The batch read the rollup with the head it describes, as for a local PR.
  const batchRollup =
    reading?.rollup && reading.pullRequest.headRefOid === detection.headSha
      ? JSON.stringify({
          headRefOid: reading.pullRequest.headRefOid,
          statusCheckRollup: reading.rollup,
        })
      : null;
  try {
    recurringWorkMetrics.requested("pr-check-rollup");
    const checkSummary = await recurringWorkMetrics.observe("pr-check-rollup", async () =>
      withRequiredFailures(
        parsePrMonitorCheckRollup(
          batchRollup ??
            (await dockerExec(
              containerId,
              withContainerRuntimeCredential(checkRequest.shellCommand),
              10_000,
            )),
          detection.headSha,
        ),
        detection.url,
        options.requiredChecks,
        (args) =>
          dockerExec(
            containerId,
            withContainerRuntimeCredential(["gh", ...args].map(quoteShell).join(" ")),
            PR_REQUIRED_CHECKS_TIMEOUT_MS,
          ),
      ),
    );
    return {
      ...detection,
      checkSummary,
      checkSummaryStatus: "succeeded",
    };
  } catch {
    return { ...detection, checkSummaryStatus: "failed" };
  }
}

/**
 * An environment whose deletion has begun. Deletion takes its worktree and
 * container apart step by step and untracks the monitor only at the end, so a
 * check in between ran `gh` in a half-removed checkout or a removed container
 * and failed. Those were most of the `recurring:pr-detection:failed` signal.
 */
export function environmentIsDeleting(
  environment: Pick<Environment, "deletionRequestedAt" | "lifecycleOperation">,
): boolean {
  return !!environment.deletionRequestedAt || environment.lifecycleOperation === "deleting";
}

/** What a target is made from: a stored record, or the client form of one. */
type PrMonitorEnvironment = Pick<
  Environment,
  | "id"
  | "branch"
  | "environmentType"
  | "worktreePath"
  | "containerId"
  | "status"
  | "deletionRequestedAt"
  | "lifecycleOperation"
  | "prUrl"
  | "prBaseBranch"
  | "prState"
  | "hasMergeConflicts"
  | "prMergeability"
  | "projectHome"
  | "autoMerge"
>;

export function environmentToPrMonitorTarget(environment: PrMonitorEnvironment): PrMonitorTarget {
  const kind =
    environment.environmentType === "local" ? ("local" as const) : ("container" as const);
  return {
    environmentId: environment.id,
    branch: environment.branch,
    kind,
    worktreePath: environment.worktreePath,
    containerId: environment.containerId ?? undefined,
    ready: environmentIsDeleting(environment)
      ? false
      : kind === "local"
        ? !!environment.worktreePath
        : environment.status === "running" && !!environment.containerId,
    prUrl: environment.prUrl ?? null,
    prBaseBranch: environment.prBaseBranch ?? null,
    prState: environment.prState ?? null,
    hasMergeConflicts: environment.hasMergeConflicts ?? null,
    prMergeability: environment.prMergeability ?? null,
    projectHome: environment.projectHome,
    ...(environment.autoMerge === true ? { autoMerge: true } : {}),
  };
}

/** A home is eligible only on a live feature branch of its configured checkout. */
export async function projectHomePrTarget(
  environment: Environment,
  storage: StorageService,
  reads?: ProjectHomeCheckoutReads,
): Promise<PrMonitorTarget> {
  if (!environment.projectHome) return environmentToPrMonitorTarget(environment);
  const current = await reconcileProjectHomeEnvironment(environment, storage, reads);
  const { defaultBranch, prBaseBranch } = await storage.getRepositoryConfig(current.projectId);
  const baseBranch = prBaseBranch?.trim() || defaultBranch;
  const eligible =
    current.branch !== "HEAD" && current.branch !== defaultBranch && current.branch !== baseBranch;
  if (!eligible && current.prUrl) {
    await storage.updateEnvironment(current.id, {
      prUrl: null,
      prState: null,
      hasMergeConflicts: null,
    });
  }
  return {
    ...environmentToPrMonitorTarget(current),
    defaultBranch: baseBranch,
    ready: eligible && !environmentIsDeleting(current),
    ...(!eligible ? { prUrl: null, prState: null } : {}),
  };
}

/** Untracked files whose lines are counted at once during a local git status. */
