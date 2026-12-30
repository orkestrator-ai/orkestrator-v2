import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";

import type { CommandContext } from "../commands/index.js";
import { validateGitRefName } from "../commands/agent-support.js";
import { assertDockerContainerOwned, isMissingDockerObjectError } from "../commands/environment.js";
import { getWorktreeBaseDir } from "../worktrees/index.js";
import {
  environmentBranchNamespace,
  isBranchInEnvironmentNamespace,
  isEnvironmentOwnedBranch,
} from "@orkestrator/protocol/environment-branch";
import {
  environmentCleanupLedger,
  type EnvironmentCleanupEntry,
  type EnvironmentCleanupStep,
} from "./cleanup-ledger.js";
import { unlockMovedWorktree } from "./move-lock.js";
import { environmentStateDirectories } from "./state-paths.js";
import { dockerOwnerNamespace } from "../containers/index.js";
import { removeEnvironmentNetwork } from "../containers/network.js";
import { removeEnvironmentEgressGateways } from "../egress-gateway.js";
import type { Environment, Project } from "../models.js";
import { isProjectHomeEnvironment } from "../project-home-environment.js";
import { stopGitFsmonitorDaemon } from "../git/index.js";
import { removeGraphRunBranches } from "../graph/index.js";
import { holdsMount, removeConfinedDirectory } from "../path-safety.js";
import { CommandFailedError, pathExists, runCommand } from "../shell.js";
import { parseContainerLifecycle } from "@orkestrator/protocol/container-lifecycle";
import { DOCKER_LABEL_ENVIRONMENT_ID, DOCKER_LABEL_OWNER } from "../constants.js";
import { classifyCommandFailure } from "@orkestrator/protocol/node/command-failure-reason";

const log = createLogger("environment");

export type EnvironmentCleanupContext = Pick<
  CommandContext,
  "storage" | "strictDockerOwner" | "worktreeDir"
>;

/** Injectable so tests can drive Docker without a daemon. */
export type CleanupCommandRunner = (
  command: string,
  args: string[],
  options: {
    timeoutMs: number;
    signal?: AbortSignal;
    waitForTermination?: boolean;
    waitForDescendants?: boolean;
  },
) => Promise<{ stdout: string; stderr: string }>;

export type CleanupStepOptions = {
  run?: CleanupCommandRunner;
  /** Fence and drain readers only after deciding this checkout will be removed. */
  beforeWorktreeRemoval?: () => Promise<void>;
  /**
   * Deletion asserts container ownership before it records anything, so its
   * own container step need not probe Docker a second time. The reconciler
   * never sets this: a retry runs long after that check.
   */
  containerOwnershipVerified?: boolean;
  /**
   * Fires at the delete's deadline for this step. Every command the step runs
   * is killed, the confined-removal helper too, and no further command starts.
   * The reconciler never sets it.
   */
  signal?: AbortSignal;
};

// Kept branches are state notices, not faults. Keep retry deduplication bounded
// and local to each storage owner without consuming shared fault keys.
const keptBranches = new WeakMap<EnvironmentCleanupContext["storage"], Set<string>>();
const MAX_KEPT_BRANCH_NOTICES = 512;

const GIT_TIMEOUT_MS = 30_000;
const DOCKER_TIMEOUT_MS = 60_000;

/**
 * Describes what deleting `environment` must remove from the host. Branch
 * cleanup is only scheduled for a local environment with a worktree, because
 * only that path created the branch in the project checkout, and only when the
 * branch carries this environment's namespace: a branch the environment did not
 * create (a base branch, one picked by hand) is never the environment's to delete.
 */
export function buildEnvironmentCleanupEntry(
  environment: Environment,
  project: Pick<Project, "localPath"> | null,
  dataDir: string,
  now: Date = new Date(),
): EnvironmentCleanupEntry {
  const projectPath = project?.localPath?.trim() || null;
  // The project home's directory and branch are the user's checkout: deleting
  // the record must never schedule removal of either.
  const projectHome = isProjectHomeEnvironment(environment);
  const worktreePath = projectHome ? null : environment.worktreePath?.trim() || null;
  const ownsBranch =
    !projectHome &&
    environment.environmentType === "local" &&
    !!projectPath &&
    !!worktreePath &&
    isEnvironmentOwnedBranch(environment.id, environment.branch);
  const pending: EnvironmentCleanupStep[] = [];
  const retainedContainers = retainedContainerIds(environment);
  if (environment.containerId || retainedContainers.length > 0) pending.push("container");
  const volumes = storageVolumeNames(environment);
  if (volumes.length > 0) pending.push("volumes");
  // The environment's own Docker network (policy 2); absent is success.
  if (environment.environmentType === "containerized") pending.push("network");
  if (worktreePath) pending.push("worktree");
  if (ownsBranch) pending.push("branch");
  pending.push("state-dirs");
  return {
    version: 1,
    environmentId: environment.id,
    environmentName: environment.name,
    projectId: environment.projectId,
    recordedAt: now.toISOString(),
    projectPath,
    worktreePath,
    worktreeRoot: worktreePath ? environment.worktreeBaseDir?.trim() || null : null,
    branch: ownsBranch ? environment.branch : null,
    prMerged: environment.prState === "merged",
    createdFromCommit: environment.createdFromCommit ?? null,
    baseBranches: environment.delegationBaseBranch ? [environment.delegationBaseBranch] : [],
    containerId: environment.containerId,
    retainedContainers,
    volumes,
    stateDirectories: environmentStateDirectories(dataDir, environment.id),
    pending,
    attempts: 0,
    // Deletion itself is the first attempt; retrying a step that failed a
    // moment ago would only fail again.
    lastAttemptAt: now.toISOString(),
    lastError: null,
  };
}

/**
 * A failure summary that is safe to persist and log: an errno code or exit
 * status, never a path, command line, or command output.
 */
export function redactCleanupError(error: unknown): string {
  if (error instanceof CleanupRefusedError) return error.message;
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && /^[A-Z][A-Z0-9_]{1,31}$/.test(code)) return code;
  const message = error instanceof Error ? error.message : "";
  const exit = message.match(/\bexit(?: code)?\s*:?\s*(\d{1,3})\b/i);
  if (exit) return `exit ${exit[1]}`;
  return error instanceof Error && /^[A-Za-z]{1,64}$/.test(error.name) ? error.name : "Error";
}

/** A refusal whose message is fixed text, so it is safe to persist verbatim. */
class CleanupRefusedError extends Error {
  override name = "CleanupRefusedError";
}

/** Starts nothing more once the delete's deadline for this step has passed. */
function throwIfStopped(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new CleanupRefusedError("deletion deadline passed");
}

/** Returns `root`-relative `target`, or null unless it is strictly inside. */
function confinedRelativePath(root: string, target: string): string | null {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return null;
  return relative.split(path.sep).join("/");
}

async function directoryExists(target: string): Promise<boolean> {
  try {
    await lstat(target);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/**
 * The canonical form of an existing path. A real folder is named through its
 * parent, because one its owner may not open cannot be resolved everywhere.
 */
async function canonicalExisting(target: string): Promise<string> {
  if ((await lstat(target)).isSymbolicLink()) return realpath(target);
  return path.join(await realpath(path.dirname(target)), path.basename(target));
}

/**
 * The folder an entry's worktree is confined to. A recorded one is one the user
 * chose (or the default at the time) and was validated when the environment was
 * created; older entries use the startup root every environment was created
 * under before it was recorded.
 */
function worktreeRootOf(
  entry: Pick<EnvironmentCleanupEntry, "worktreeRoot">,
  context: EnvironmentCleanupContext,
): string {
  return entry.worktreeRoot ? path.resolve(entry.worktreeRoot) : getWorktreeBaseDir(context);
}

/**
 * The folders an entry still has to remove, for measuring them. Null when one
 * is not where its step may remove it (outside its root, or reached through a
 * link), when something is mounted in it, or when that cannot be told: what is
 * there is not known to be the environment's, so it must not be read or counted.
 */
export async function pendingCleanupFolders(
  entry: EnvironmentCleanupEntry,
  context: EnvironmentCleanupContext,
): Promise<string[] | null> {
  const pending: Array<[root: string, target: string]> = [];
  if (entry.pending.includes("worktree") && entry.worktreePath) {
    pending.push([worktreeRootOf(entry, context), entry.worktreePath]);
  }
  if (entry.pending.includes("state-dirs")) {
    const dataDir = context.storage.getDataDir();
    for (const directory of entry.stateDirectories) pending.push([dataDir, directory]);
  }
  const folders: string[] = [];
  for (const [root, target] of pending) {
    const relative = confinedRelativePath(root, target);
    if (!relative) return null;
    try {
      const canonicalRoot = await realpath(root);
      const folder = path.join(await realpath(path.dirname(target)), path.basename(target));
      // The same place below the root by both readings, so no link leads there.
      if (confinedRelativePath(canonicalRoot, folder) !== relative) return null;
      if (await holdsMount(folder)) return null;
      folders.push(folder);
    } catch (error) {
      // Already gone, so it holds nothing.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
    }
  }
  return folders;
}

async function cleanupContainer(
  entry: EnvironmentCleanupEntry,
  context: EnvironmentCleanupContext,
  run: CleanupCommandRunner,
  ownershipVerified: boolean,
): Promise<void> {
  const containerId = entry.containerId;
  if (containerId) {
    // Refuses a container another development profile owns, and an
    // unreachable daemon; a container the daemon has forgotten passes.
    if (!ownershipVerified) await assertDockerContainerOwned(containerId, context, { run });
    try {
      await run("docker", ["rm", "-f", containerId], { timeoutMs: DOCKER_TIMEOUT_MS });
    } catch (error) {
      if (!isMissingDockerObjectError(error)) throw error;
    }
  }
  // Recovery copies go with the environment, each verified on its own.
  for (const retained of entry.retainedContainers ?? []) {
    await assertDockerContainerOwned(retained, context, { run });
    try {
      await run("docker", ["rm", "-f", retained], { timeoutMs: DOCKER_TIMEOUT_MS });
    } catch (error) {
      if (!isMissingDockerObjectError(error)) throw error;
    }
  }
  // Every egress gateway of the environment, found by its own labels: a
  // runtime removed by an earlier attempt no longer names its gateway. They
  // hold the environment network, which the network step removes next.
  await removeEnvironmentEgressGateways(
    entry.environmentId,
    dockerOwnerNamespace(context.storage.getDataDir()),
    run,
  );
}

/** Every earlier runtime the environment keeps as a recovery copy. */
export function retainedContainerIds(environment: Environment): string[] {
  const parsed = parseContainerLifecycle(environment.containerLifecycle);
  if (!parsed.supported) return [];
  return [...new Set((parsed.record.retainedRuntimes ?? []).map((runtime) => runtime.containerId))];
}

/** Every storage volume the environment's lifecycle record names. */
export function storageVolumeNames(environment: Environment): string[] {
  const parsed = parseContainerLifecycle(environment.containerLifecycle);
  if (!parsed.supported) return [];
  const names = new Set<string>();
  for (const volume of parsed.record.storage.volumes ?? []) names.add(volume.name);
  for (const retained of parsed.record.retainedStorage ?? []) {
    for (const volume of retained.volumes ?? []) names.add(volume.name);
  }
  return [...names];
}

async function cleanupVolumes(
  entry: EnvironmentCleanupEntry,
  context: EnvironmentCleanupContext,
  run: CleanupCommandRunner,
): Promise<void> {
  const owner = dockerOwnerNamespace(context.storage.getDataDir());
  for (const name of entry.volumes) {
    let labels: Record<string, string>;
    try {
      const { stdout } = await run(
        "docker",
        ["volume", "inspect", "--format", "{{json .Labels}}", name],
        { timeoutMs: DOCKER_TIMEOUT_MS },
      );
      labels = (JSON.parse(stdout.trim() || "{}") ?? {}) as Record<string, string>;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // Already gone counts as removed.
      if (/no such volume/i.test(message)) continue;
      throw error;
    }
    // A volume is removed only while it still names this owner and
    // environment; a reused name belonging to something else is left alone.
    if (
      labels[DOCKER_LABEL_OWNER] !== owner ||
      labels[DOCKER_LABEL_ENVIRONMENT_ID] !== entry.environmentId
    ) {
      throw new CleanupRefusedError("volume is not owned by this environment");
    }
    try {
      // Never forced: a volume still mounted by some container stays and the
      // step is retried after that container is gone.
      await run("docker", ["volume", "rm", name], { timeoutMs: DOCKER_TIMEOUT_MS });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!/no such volume/i.test(message)) throw error;
    }
  }
}

async function cleanupWorktree(
  entry: EnvironmentCleanupEntry,
  context: EnvironmentCleanupContext,
  run: CleanupCommandRunner,
  options: CleanupStepOptions,
): Promise<void> {
  const worktreePath = entry.worktreePath;
  if (!worktreePath) return;
  // Once this path is gone, a new environment may be allocated the same one.
  // A late retry must leave it alone.
  const resolved = path.resolve(worktreePath);
  const baseDir = worktreeRootOf(entry, context);
  const relative = confinedRelativePath(baseDir, worktreePath);
  if (!relative) throw new CleanupRefusedError("worktree is outside the workspaces root");
  const canonicalWorktree = async (): Promise<string> => {
    const canonical = await canonicalExisting(worktreePath);
    if (!confinedRelativePath(await realpath(baseDir), canonical)) {
      throw new CleanupRefusedError("worktree is outside the workspaces root");
    }
    return canonical;
  };
  if (await directoryExists(worktreePath)) await canonicalWorktree();
  const signal = options.signal;
  const environments = await context.storage.loadEnvironments();
  if (
    environments.some(
      (environment) =>
        environment.id !== entry.environmentId &&
        !!environment.worktreePath &&
        path.resolve(environment.worktreePath) === resolved,
    )
  ) {
    return;
  }
  await options.beforeWorktreeRemoval?.();
  throwIfStopped(signal);
  const projectPath =
    entry.projectPath && (await pathExists(entry.projectPath)) ? entry.projectPath : null;
  const refuseMounts = async (): Promise<void> => {
    if (await holdsMount(await canonicalWorktree())) {
      throw Object.assign(new Error("Something is mounted in the worktree"), { code: "EBUSY" });
    }
  };
  // A move that did not finish leaves its lock, and Git neither removes nor
  // prunes a locked worktree. Only the locks of Orkestrator's moves are taken away.
  const releaseMoveLock = async (): Promise<void> => {
    if (!projectPath) return;
    const { environmentId, projectId } = entry;
    const deleted = projectId ? { projectId, worktreePath } : undefined;
    await unlockMovedWorktree(projectPath, environmentId, run, deleted);
  };
  // One lookup for all of this: git must not run on a folder that came back after
  // the check for mounts was skipped. Such a folder is left to the removal below.
  if (await directoryExists(worktreePath)) {
    // An fsmonitor daemon outlives its worktree and is never reaped, so stop it
    // while git can still find it. Git exits at once when none is running.
    await stopGitFsmonitorDaemon(worktreePath, run);
    // Git goes into a mounted volume and deletes what is on it before it fails on
    // the mount point, so this must be known before git runs.
    await refuseMounts();
    await releaseMoveLock();
    if (projectPath) {
      await run("git", ["-C", projectPath, "worktree", "remove", "--force", worktreePath], {
        timeoutMs: 120_000,
      }).catch((error: unknown) => {
        // Not the step's failure: whatever git left is removed below.
        log.debug("cleanup.git-remove-failed", {
          environmentId: entry.environmentId,
          ...classifyCommandFailure(error, { tools: ["git"] }),
        });
      });
    }
  } else {
    await releaseMoveLock();
  }
  throwIfStopped(signal);
  if (await directoryExists(worktreePath)) {
    await refuseMounts();
    // Git refuses to remove a directory it no longer registers, and a process
    // that outlived the terminals can re-create part of the tree after git
    // removed it. Only a path inside the workspaces root is ours to delete.
    await removeConfinedDirectory(baseDir, relative, undefined, { signal });
  }
  throwIfStopped(signal);
  if (projectPath) {
    await run("git", ["-C", projectPath, "worktree", "prune"], {
      timeoutMs: GIT_TIMEOUT_MS,
    }).catch(() => undefined);
  }
  if (await directoryExists(worktreePath)) {
    throw new CleanupRefusedError("worktree directory still exists");
  }
}

/**
 * Removes the branches and Git exclusions of graph runs whose own cleanup failed
 * during deletion, such as one with a volume mounted in a branch worktree. They are
 * in the project's repository, so the environment's worktree need not exist; a
 * branch cannot be deleted while a worktree in there still has it checked out.
 */
async function cleanupGraphRuns(
  entry: EnvironmentCleanupEntry,
  run: CleanupCommandRunner,
): Promise<void> {
  const { projectPath, graphRuns = [] } = entry;
  if (!projectPath || !(await pathExists(projectPath)))
    throw new CleanupRefusedError("project checkout unavailable");
  const failed = await removeGraphRunBranches(
    projectPath,
    graphRuns,
    async (args, timeoutMs) =>
      (await run("git", ["-C", projectPath, ...args], { timeoutMs })).stdout,
  );
  if (failed.length > 0) throw new CleanupRefusedError("graph run branches could not be removed");
}

async function gitPredicate(
  run: CleanupCommandRunner,
  projectPath: string,
  args: string[],
): Promise<boolean> {
  try {
    await run("git", ["-C", projectPath, ...args], { timeoutMs: GIT_TIMEOUT_MS });
    return true;
  } catch (error) {
    if (error instanceof CommandFailedError && error.exitCode === 1 && !error.timedOut)
      return false;
    // Git's ordinary false predicate exits 1. Locks, timeouts and invalid
    // repositories are retryable errors, not evidence that a ref is absent.
    if ((error as { code?: unknown }).code === 1) return false;
    throw error;
  }
}

async function gitOutput(
  run: CleanupCommandRunner,
  projectPath: string,
  args: string[],
): Promise<string | null> {
  try {
    const { stdout } = await run("git", ["-C", projectPath, ...args], {
      timeoutMs: GIT_TIMEOUT_MS,
    });
    return stdout.trim();
  } catch (error) {
    if (args[0] === "symbolic-ref" && error instanceof CommandFailedError && error.exitCode === 1)
      return null;
    if (args[0] === "symbolic-ref" && (error as { code?: unknown }).code === 1) return null;
    throw error;
  }
}

async function refExists(
  run: CleanupCommandRunner,
  projectPath: string,
  ref: string,
): Promise<boolean> {
  return gitPredicate(run, projectPath, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
}

/**
 * Refs whose history counts as "landed". Only local refs are consulted: the
 * reconciler never fetches, so a stale remote-tracking ref can only make it
 * keep a branch, never delete one.
 */
async function mergeTargetRefs(
  run: CleanupCommandRunner,
  projectPath: string,
  baseBranches: string[],
): Promise<string[]> {
  const candidates = new Set<string>();
  const originHead = await gitOutput(run, projectPath, [
    "symbolic-ref",
    "--quiet",
    "refs/remotes/origin/HEAD",
  ]);
  if (originHead?.startsWith("refs/remotes/origin/")) {
    candidates.add(originHead);
    candidates.add(`refs/heads/${originHead.slice("refs/remotes/origin/".length)}`);
  } else {
    for (const name of ["main", "master"]) {
      candidates.add(`refs/remotes/origin/${name}`);
      candidates.add(`refs/heads/${name}`);
    }
  }
  for (const base of baseBranches) {
    try {
      const name = validateGitRefName(base, "base branch");
      candidates.add(`refs/remotes/origin/${name}`);
      candidates.add(`refs/heads/${name}`);
    } catch {
      // An unusable recorded base branch is simply not a merge target.
    }
  }
  const existing: string[] = [];
  for (const ref of candidates) {
    if (await refExists(run, projectPath, ref)) existing.push(ref);
  }
  return existing;
}

async function isAncestor(
  run: CleanupCommandRunner,
  projectPath: string,
  commit: string,
  ref: string,
): Promise<boolean> {
  return gitPredicate(run, projectPath, ["merge-base", "--is-ancestor", commit, ref]);
}

async function branchCheckedOut(
  run: CleanupCommandRunner,
  projectPath: string,
  branch: string,
): Promise<boolean> {
  const listing = await gitOutput(run, projectPath, ["worktree", "list", "--porcelain"]);
  if (listing === null) throw new CleanupRefusedError("worktree list unavailable");
  return listing.split("\n").some((line) => line.trim() === `branch refs/heads/${branch}`);
}

export type BranchCleanupOutcome = "deleted" | "kept" | "absent";

/**
 * Deletes the environment's local branch only when it is the branch created
 * for that environment (its name carries `ownerNamespace`, the environment's
 * id prefix) and no work would be lost:
 * - its PR was merged, and the branch tip is proven to be pushed;
 * - its tip is already contained in a merge target such as `origin/HEAD`; or
 * - it has no commits beyond the one the environment was created from.
 * Anything else is kept. The ownership test runs here, not only when the entry
 * is recorded, so a ledger entry written by an older backend cannot name a
 * branch the environment did not create.
 */
export async function cleanupEnvironmentBranch(
  entry: EnvironmentCleanupEntry,
  run: CleanupCommandRunner = runCommand,
  ownerNamespace: string = environmentBranchNamespace(entry.environmentId),
): Promise<BranchCleanupOutcome> {
  const projectPath = entry.projectPath;
  if (!projectPath || !entry.branch) return "absent";
  if (!isBranchInEnvironmentNamespace(ownerNamespace, entry.branch)) return "kept";
  if (!(await pathExists(projectPath)))
    throw new CleanupRefusedError("project checkout unavailable");
  let branch: string;
  try {
    branch = validateGitRefName(entry.branch, "environment branch");
  } catch {
    return "kept";
  }
  const localRef = `refs/heads/${branch}`;
  const localExists = await refExists(run, projectPath, localRef);
  if (!localExists) return "absent";
  const tip = await gitOutput(run, projectPath, [
    "rev-parse",
    "--verify",
    "--quiet",
    `${localRef}^{commit}`,
  ]);
  if (!tip) throw new CleanupRefusedError("branch tip unavailable");
  if (await branchCheckedOut(run, projectPath, branch)) return "kept";

  let disposable = false;
  if (entry.prMerged) {
    const tracking = `refs/remotes/origin/${branch}`;
    // Commits made after the PR merged exist only locally. When the pushed
    // branch is still known, the local tip must not be ahead of it.
    disposable =
      (await refExists(run, projectPath, tracking)) &&
      (await isAncestor(run, projectPath, tip, tracking));
  }
  if (!disposable && entry.createdFromCommit) {
    disposable = await isAncestor(run, projectPath, tip, entry.createdFromCommit);
  }
  if (!disposable) {
    for (const ref of await mergeTargetRefs(run, projectPath, entry.baseBranches)) {
      if (await isAncestor(run, projectPath, tip, ref)) {
        disposable = true;
        break;
      }
    }
  }
  if (!disposable) return "kept";
  // `-D`, not `-d`: `-d` judges against the checkout's HEAD or upstream, which
  // rejects squash merges that the checks above already accepted.
  await run("git", ["-C", projectPath, "branch", "-D", branch], { timeoutMs: GIT_TIMEOUT_MS });
  return "deleted";
}

async function cleanupStateDirectories(
  entry: EnvironmentCleanupEntry,
  context: EnvironmentCleanupContext,
): Promise<void> {
  const dataDir = context.storage.getDataDir();
  for (const directory of entry.stateDirectories) {
    const relative = confinedRelativePath(dataDir, directory);
    if (!relative) throw new CleanupRefusedError("state directory is outside the data directory");
    if (!(await directoryExists(directory))) continue;
    await removeConfinedDirectory(dataDir, relative);
  }
}

/**
 * Runs one step and records the outcome in the ledger. Never throws: a failed
 * step stays pending for the reconciler, which is what makes it safe for
 * deletion to carry on and remove the environment record regardless.
 */
export async function runEnvironmentCleanupStep(
  entry: EnvironmentCleanupEntry,
  step: EnvironmentCleanupStep,
  context: EnvironmentCleanupContext,
  options: CleanupStepOptions = {},
): Promise<boolean> {
  const ledger = environmentCleanupLedger(context.storage.getDataDir());
  const baseRun = options.run ?? runCommand;
  const signal = options.signal;
  const run: CleanupCommandRunner = signal
    ? async (command, args, runOptions) => {
        throwIfStopped(signal);
        return baseRun(command, args, {
          ...runOptions,
          signal,
          waitForTermination: true,
          waitForDescendants: true,
        });
      }
    : baseRun;
  try {
    throwIfStopped(signal);
    if (step === "container") {
      await cleanupContainer(entry, context, run, options.containerOwnershipVerified === true);
    } else if (step === "volumes") {
      // Read back the ledger: the caller's entry predates the container step.
      const current = await ledger.get(entry.environmentId);
      if ((current ?? entry).pending.includes("container")) {
        throw new CleanupRefusedError("container removal is still pending");
      }
      await cleanupVolumes(entry, context, run);
    } else if (step === "network") {
      const current = await ledger.get(entry.environmentId);
      if ((current ?? entry).pending.includes("container")) {
        throw new CleanupRefusedError("container removal is still pending");
      }
      const result = await removeEnvironmentNetwork(context, entry.environmentId, run);
      if (result === "in-use") throw new CleanupRefusedError("network still has containers");
      if (result === "unreachable") throw new CleanupRefusedError("docker unreachable");
    } else if (step === "worktree") await cleanupWorktree(entry, context, run, options);
    else if (step === "graph-runs") await cleanupGraphRuns(entry, run);
    else if (step === "branch") {
      const outcome = await cleanupEnvironmentBranch(entry, run);
      if (outcome === "kept") {
        let seen = keptBranches.get(context.storage);
        if (!seen) keptBranches.set(context.storage, (seen = new Set()));
        if (!seen.has(entry.environmentId)) {
          if (seen.size >= MAX_KEPT_BRANCH_NOTICES) seen.delete(seen.values().next().value!);
          seen.add(entry.environmentId);
          log.info("cleanup.branch-kept", { scope: entry.environmentId });
        }
      }
    } else await cleanupStateDirectories(entry, context);
  } catch (error) {
    const summary = redactCleanupError(error);
    const failure = classifyCommandFailure(error, { tools: ["docker", "git"] });
    log.warn("cleanup.step-failed", {
      environmentId: entry.environmentId,
      step,
      summary,
      ...failure,
      error: formatLogError(error, { message: false }),
    });
    await ledger.fail(entry.environmentId, step, summary, failure.reason).catch(() => undefined);
    return false;
  }
  if (signal?.aborted) {
    await ledger
      .fail(entry.environmentId, step, "deletion deadline passed", "timed-out")
      .catch(() => undefined);
    return false;
  }
  await ledger.complete(entry.environmentId, step).catch((error: unknown) => {
    log.warn("cleanup.record-failed", {
      environmentId: entry.environmentId,
      summary: redactCleanupError(error),
      error: formatLogError(error, { message: false }),
    });
  });
  return true;
}
