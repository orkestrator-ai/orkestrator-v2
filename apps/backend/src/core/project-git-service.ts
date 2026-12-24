import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import type {
  CoordinatorRepositoryContextSource,
  ProjectGitBranch,
  ProjectGitError,
  ProjectGitStatus,
  ProjectGitSwitchConfirmation,
  ProjectGitSwitchOptions,
} from "@orkestrator/protocol/coordinator";
import { canFastForwardUpstream } from "@orkestrator/protocol/coordinator-upstream-merge";
import { CommandFailedError, runCommand } from "./shell.js";
import {
  backgroundBranchFetchRefspec,
  describeGitLock,
  findGitLockFailure,
  GIT_ENGLISH_MESSAGES_ENV,
  isMissingRemoteRefFailure,
  NO_TAGS,
  NO_WRITE_FETCH_HEAD,
  runGitWithFsmonitorFallback,
  runRemoteGit,
  type GitHubTransferContext,
} from "./git/index.js";
import { isProjectHomeEnvironment, projectHomeBranchUpdates } from "./project-home-environment.js";
import type { StorageService } from "./storage/index.js";

const FETCH_COOLDOWN_MS = 60_000;
const FETCH_TIMEOUT_MS = 60_000;
const COMMIT_ID = /^[0-9a-f]{7,64}$/;
const MAX_SUBJECT_CHARS = 200;
const MAX_LISTED_RANGE_FILES = 2_000;
const CONFIRMATION_TTL_MS = 120_000;
const MAX_ERROR_CHARS = 4_000;
const OPERATION_MARKERS = [
  "MERGE_HEAD",
  "rebase-merge",
  "rebase-apply",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "sequencer",
] as const;

type CheckoutInspection = {
  fingerprint: string;
  untrackedFiles: number;
  nestedRepositories: string[];
  dirtySubmodules: string[];
};

function isDiscardableDirty(status: ProjectGitStatus): boolean {
  return (
    (status.trackedChanges > 0 || status.untrackedChanges > 0) &&
    !status.mergeInProgress &&
    !status.rebaseInProgress &&
    !status.sequencerInProgress &&
    status.conflicts === 0
  );
}

function operationBlockedReason(
  ongoing: readonly string[],
  conflicts: number,
  dirty: boolean,
): string | null {
  if (ongoing.includes("MERGE_HEAD")) return "Finish the current merge first.";
  if (ongoing.includes("rebase-merge") || ongoing.includes("rebase-apply")) {
    return "Finish the current rebase first.";
  }
  if (ongoing.includes("CHERRY_PICK_HEAD")) return "Finish the current cherry-pick first.";
  if (ongoing.includes("REVERT_HEAD")) return "Finish the current revert first.";
  if (ongoing.includes("sequencer")) return "Finish the current sequencer operation first.";
  if (conflicts > 0) return "Resolve repository conflicts first.";
  if (dirty) return "Commit or discard local checkout changes before switching or syncing.";
  return null;
}

function cleanErrorText(value: unknown): string {
  return (value instanceof Error ? value.message : String(value))
    .replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/https?:\/\/[^\s/@]+:[^\s/@]+@/g, "https://[REDACTED]@")
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(/\bgithub_pat_[A-Za-z0-9_]+\b/gi, "[REDACTED]")
    .replace(/\bgh[pousr]_[A-Za-z0-9_]+\b/gi, "[REDACTED]")
    .replace(/\bsk-[A-Za-z0-9._-]{16,}\b/gi, "[REDACTED]")
    .replace(/\bxox[abposr]-[A-Za-z0-9-]+\b/gi, "[REDACTED]")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .trim()
    .slice(0, MAX_ERROR_CHARS);
}

function gitError(operation: ProjectGitError["operation"], error: unknown): ProjectGitError {
  return {
    operation,
    message: cleanErrorText(error) || `Git ${operation} failed`,
    ...(error instanceof CommandFailedError && error.exitCode !== null
      ? { exitCode: error.exitCode }
      : {}),
    ...(error instanceof Error ? { stderr: cleanErrorText(error) } : {}),
    occurredAt: new Date().toISOString(),
    retryable: true,
  };
}

/** {@link gitError} for a command that changes the checkout, which a lock file can refuse. */
async function checkoutGitError(
  operation: "sync" | "switch",
  error: unknown,
  root: string,
): Promise<ProjectGitError> {
  const failure = gitError(operation, error);
  const lockPath = await findGitLockFailure(error, root);
  return withCurrentLock(lockPath ? { ...failure, lockPath } : failure);
}

/** The error, saying what its lock means now: a lock ages, and is released or replaced. */
async function withCurrentLock<T extends ProjectGitError | null>(error: T): Promise<T> {
  if (!error?.lockPath) return error;
  // Both fields: clients prefer `stderr`, and the thrown error carries `message`.
  const message = cleanErrorText(await describeGitLock(error.lockPath));
  return { ...error, message, stderr: message };
}

/** The failed update in `previous`, unless the checkout caught up or changed branch since. */
function retainedUpdateFailure(
  previous: ProjectGitStatus | undefined,
  branch: string | null,
  behind: number | null,
): ProjectGitError | null {
  if (!previous) return null;
  const { lastError } = previous;
  const failure = previous.failedUpdate ?? (lastError?.operation === "sync" ? lastError : null);
  if (!failure || previous.branch !== branch) return null;
  // An unknown count is no evidence. Nor is a zero that already stood when the
  // update failed (an unreachable remote), until a later fetch confirms it.
  const caughtUp =
    behind === 0 &&
    (previous.behind !== 0 ||
      (previous.fetchedAt !== null &&
        Date.parse(previous.fetchedAt) >= Date.parse(failure.occurredAt)));
  return caughtUp ? null : failure;
}

type Operation = ProjectGitStatus["operationState"];
type BaseFetchOutcome = { fetchError?: string; missingBranch?: boolean };

/** The newest commit of the configured base branch, as worker launches use it. */
export type ProjectBaseBranchTip = {
  branch: string;
  commit: string | null;
  /** `origin/<branch>` when the remote has it, otherwise the local branch. */
  ref: string | null;
  /** True only when `ref` was refreshed from the remote by this read. */
  fetched: boolean;
  /**
   * When this service last refreshed `origin/<branch>` successfully, by this
   * read or an earlier one inside the cooldown. Absent when it never has since
   * the backend started, so a caller can label the commit "last fetched".
   */
  fetchedAt?: string;
  fetchError?: string;
  unavailableReason?: string;
  /** Whether this tip may be used directly for an ordinary local worktree. */
  launchEligible: boolean;
};

/** Commits and paths between two checkout commits (`checkoutChanges`). */
export type CheckoutChanges = {
  totalCommits: number;
  commits: { sha: string; subject: string }[];
  totalFiles: number;
  files: string[];
};

/** What `fastForwardToFetchedUpstream` did. */
export type FetchedUpstreamFastForward =
  | { outcome: "fast-forwarded"; status: ProjectGitStatus }
  | { outcome: "not-behind" | "blocked"; status: ProjectGitStatus }
  | { outcome: "busy"; status: null };

export type ProjectBaseContainment = { contained: true } | { contained: false; reason: string };

async function readCommit(root: string, ref: string): Promise<string | null> {
  const resolved = await runCommand(
    "git",
    ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`],
    {
      cwd: root,
      timeoutMs: 10_000,
    },
  ).catch(() => ({ stdout: "" }));
  return resolved.stdout.trim() || null;
}

async function getFetchAllRemotes(root: string, remotes: string[]): Promise<string[]> {
  const settings = await runCommand(
    "git",
    [
      "config",
      "--null",
      "--type=bool",
      "--get-regexp",
      "^remote\\..*\\.(skipfetchall|skipdefaultupdate)$",
    ],
    { cwd: root, timeoutMs: 10_000 },
  ).catch((error) => {
    // Git reports exit 1 when neither key is set.
    if (error instanceof CommandFailedError && error.exitCode === 1) return { stdout: "" };
    throw error;
  });
  // Both keys control the same Git setting and the last occurrence wins.
  const skip = new Map<string, boolean>();
  for (const entry of settings.stdout.split("\0")) {
    const match = /^remote\.(.*)\.(?:skipfetchall|skipdefaultupdate)\n(true|false)$/.exec(entry);
    if (match) skip.set(match[1]!, match[2] === "true");
  }
  return remotes.filter((remote) => !skip.get(remote));
}

export { resolveProjectGitRoot } from "./project-git-root.js";
import { resolveProjectGitRoot } from "./project-git-root.js";

type ProjectFetchIntent = "background" | "manual";

/** Serialized, checkout-root-bound Git operations for project coordinators. */
export class ProjectGitService {
  private readonly operations = new Map<string, Promise<unknown>>();
  private readonly mergeSyncs = new Map<string, Promise<ProjectGitStatus>>();
  private readonly fetchedFastForwards = new Map<string, Promise<FetchedUpstreamFastForward>>();
  private readonly activeMutations = new Set<string>();
  private readonly pendingTurns = new Map<string, number>();
  private readonly fetches = new Map<
    string,
    { force: boolean; intent: ProjectFetchIntent; promise: Promise<ProjectGitStatus> }
  >();
  private readonly fetching = new Set<string>();
  private readonly baseFetches = new Map<string, Promise<BaseFetchOutcome>>();
  /** Projects whose checkout folder is moving, and base-tip reads holding each. */
  private readonly moving = new Set<string>();
  private readonly baseTipReads = new Map<string, number>();
  private readonly baseFetchAttempts = new Map<
    string,
    BaseFetchOutcome & { at: number; success?: { commit: string; at: string } }
  >();
  private readonly confirmations = new Map<
    string,
    {
      token: string;
      ref: string;
      fingerprint: string;
      expiresAt: number;
    }
  >();

  constructor(
    private readonly storage: StorageService,
    private readonly hasActiveCoordinatorTurns: (
      projectId: string,
    ) => Promise<boolean> = async () => false,
    private readonly github?: GitHubTransferContext,
  ) {}

  isMutationActive(projectId: string): boolean {
    return this.activeMutations.has(projectId);
  }

  /**
   * Whether the checkout cannot change now: a Git mutation is running, a
   * coordinator turn is starting, or a coordinator or project-home turn is
   * active. The same gate `sync` refuses on, read without side effects.
   */
  async isCheckoutBusy(projectId: string): Promise<boolean> {
    if (this.activeMutations.has(projectId)) return true;
    if ((this.pendingTurns.get(projectId) ?? 0) > 0) return true;
    return this.hasActiveCoordinatorTurns(projectId);
  }

  /** Reserve the same checkout gate as a branch switch, including coordinator turns. */
  async withProjectMove<T>(projectId: string, operation: () => Promise<T>): Promise<T> {
    if (
      this.activeMutations.has(projectId) ||
      this.fetches.has(projectId) ||
      this.pendingTurns.has(projectId) ||
      this.baseTipReads.has(projectId)
    )
      throw new Error("A Git operation or agent turn is running in the project checkout.");
    this.activeMutations.add(projectId);
    this.moving.add(projectId);
    try {
      if (await this.hasActiveCoordinatorTurns(projectId))
        throw new Error("A coordinator or project-home agent turn is running.");
      const root = await this.root(projectId);
      return await this.serialize(root, operation);
    } finally {
      this.moving.delete(projectId);
      this.activeMutations.delete(projectId);
    }
  }

  beginCoordinatorTurn(projectId: string): () => void {
    if (this.activeMutations.has(projectId)) {
      throw new Error("The project checkout is changing; wait for the Git operation to finish");
    }
    this.pendingTurns.set(projectId, (this.pendingTurns.get(projectId) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const remaining = (this.pendingTurns.get(projectId) ?? 1) - 1;
      if (remaining > 0) this.pendingTurns.set(projectId, remaining);
      else this.pendingTurns.delete(projectId);
    };
  }

  private serialize<T>(root: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.operations.get(root) ?? Promise.resolve();
    const next = previous.then(operation, operation);
    const settled = next.then(
      () => undefined,
      () => undefined,
    );
    this.operations.set(root, settled);
    void settled.finally(() => {
      if (this.operations.get(root) === settled) this.operations.delete(root);
    });
    return next;
  }

  private async root(projectId: string): Promise<string> {
    return resolveProjectGitRoot(this.storage, projectId);
  }

  private async operationState(projectId: string, state: Operation): Promise<void> {
    await this.storage.coordinators.mutateCoordinatorWorkspace(projectId, (workspace) =>
      workspace
        ? {
            ...workspace,
            repositoryStatus: workspace.repositoryStatus
              ? { ...workspace.repositoryStatus, operationState: state }
              : undefined,
            updatedAt: new Date().toISOString(),
          }
        : null,
    );
  }

  private async occupiedBranches(root: string): Promise<Map<string, string>> {
    const output = (await runCommand("git", ["worktree", "list", "--porcelain"], { cwd: root }))
      .stdout;
    const occupied = new Map<string, string>();
    let worktree = "";
    for (const line of output.split("\n")) {
      if (line.startsWith("worktree ")) worktree = line.slice(9);
      if (line.startsWith("branch refs/heads/") && worktree) {
        occupied.set(line.slice("branch refs/heads/".length), worktree);
      }
      if (!line.trim()) worktree = "";
    }
    return occupied;
  }

  private async branches(root: string): Promise<ProjectGitBranch[]> {
    const [refs, occupied] = await Promise.all([
      runCommand(
        "git",
        [
          "for-each-ref",
          "--format=%(refname)%00%(refname:short)%00%(upstream:short)",
          "refs/heads",
          "refs/remotes",
        ],
        { cwd: root, timeoutMs: 10_000 },
      ),
      this.occupiedBranches(root),
    ]);
    return refs.stdout
      .split("\n")
      .flatMap((line): ProjectGitBranch[] => {
        if (!line) return [];
        const [ref, name, upstream] = line.split("\0");
        if (!ref || !name || ref.endsWith("/HEAD")) return [];
        if (ref.startsWith("refs/heads/")) {
          const localName = ref.slice("refs/heads/".length);
          const occupiedPath = occupied.get(localName);
          return [
            {
              ref,
              name: localName,
              kind: "local",
              ...(upstream ? { trackingBranch: upstream } : {}),
              ...(occupiedPath && path.normalize(occupiedPath) !== path.normalize(root)
                ? { occupiedWorktreePath: occupiedPath }
                : {}),
            },
          ];
        }
        if (ref.startsWith("refs/remotes/")) {
          const remoteName = ref.slice("refs/remotes/".length);
          const slash = remoteName.indexOf("/");
          if (slash <= 0) return [];
          return [{ ref, name: remoteName, kind: "remote", remote: remoteName.slice(0, slash) }];
        }
        return [];
      })
      .slice(0, 2_000);
  }

  private async inspectCheckout(
    root: string,
    status: ProjectGitStatus,
  ): Promise<CheckoutInspection> {
    // These bind a confirmation to the content it discards, so one that cannot
    // be read refuses the confirmation instead of counting as "no changes".
    const readChanges = (args: string[]) =>
      runGitWithFsmonitorFallback(args, { cwd: root, timeoutMs: 10_000 }).catch((error) => {
        throw new Error(
          `The checkout's changes could not be read, so discarding them cannot be confirmed: ${cleanErrorText(error)}`,
        );
      });
    const [stagedDiff, worktreeDiff, untrackedList, cleanPreview, submoduleStatus] =
      await Promise.all([
        readChanges(["diff", "--cached", "--raw", "--no-abbrev", "-z"]),
        // A patch, not `--raw`: raw records give a changed file no object ID and
        // list one that was only touched. The full index line hashes the content
        // of every changed file, binary ones included.
        readChanges(["diff", "--full-index", "--no-ext-diff", "--no-textconv"]),
        runGitWithFsmonitorFallback(["ls-files", "-z", "-o", "--exclude-standard"], {
          cwd: root,
          timeoutMs: 10_000,
        }),
        runCommand("git", ["clean", "-ndff"], { cwd: root, timeoutMs: 10_000 }).catch(() => ({
          stdout: "",
        })),
        runCommand("git", ["submodule", "status", "--recursive"], {
          cwd: root,
          timeoutMs: 10_000,
        }).catch(() => ({ stdout: "" })),
      ]);
    const untrackedPaths = untrackedList.stdout.split("\0").filter(Boolean);
    const untrackedHashes = await Promise.all(
      untrackedPaths.map(async (relative) => {
        const hashed = await runCommand("git", ["hash-object", "--", relative], {
          cwd: root,
          timeoutMs: 10_000,
        }).catch(() => ({ stdout: "" }));
        return `${relative}\0${hashed.stdout.trim()}`;
      }),
    );
    const nestedFromClean = cleanPreview.stdout.split("\n").flatMap((line) => {
      const match = /(?:Would skip|Skipping) repository (.+)$/.exec(line.trim());
      return match?.[1] ? [match[1].replace(/\/$/, "")] : [];
    });
    const nestedFromWorktree = (
      await Promise.all(
        untrackedPaths.map(async (relative) => {
          const abs = path.resolve(root, relative);
          const stat = await fs.lstat(abs).catch(() => null);
          if (!stat?.isDirectory()) return null;
          return fs.access(path.join(abs, ".git")).then(
            () => relative.replace(/\/$/, ""),
            () => null,
          );
        }),
      )
    ).filter((item): item is string => Boolean(item));
    const nestedRepositories = [...new Set([...nestedFromClean, ...nestedFromWorktree])];
    const dirtyFromStatus = submoduleStatus.stdout.split("\n").flatMap((line) => {
      const match = /^[+\-U][0-9a-f]+\s+(\S+)/.exec(line);
      return match?.[1] ? [match[1]] : [];
    });
    const dirtyFromWorktrees = (
      await runCommand(
        "git",
        [
          "submodule",
          "foreach",
          "--recursive",
          "--quiet",
          'test -z "$(git status --porcelain)" || printf "%s\\n" "$displaypath"',
        ],
        { cwd: root, timeoutMs: 20_000 },
      ).catch(() => ({ stdout: "" }))
    ).stdout
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    const dirtySubmodules = [...new Set([...dirtyFromStatus, ...dirtyFromWorktrees])];
    const fingerprint = createHash("sha256")
      .update(status.headCommit ?? "unborn")
      .update("\0")
      .update(stagedDiff.stdout)
      .update("\0")
      .update(worktreeDiff.stdout)
      .update("\0")
      .update(untrackedHashes.join("\n"))
      .update("\0")
      .update(nestedRepositories.join("\n"))
      .update("\0")
      .update(dirtySubmodules.join("\n"))
      .update("\0")
      .update(
        [
          status.mergeInProgress ? "merge" : "",
          status.rebaseInProgress ? "rebase" : "",
          status.sequencerInProgress ? "sequencer" : "",
          String(status.conflicts),
        ].join(","),
      )
      .digest("hex");
    return {
      fingerprint,
      untrackedFiles: untrackedPaths.length,
      nestedRepositories,
      dirtySubmodules,
    };
  }

  private consumeConfirmation(
    projectId: string,
    ref: string,
    token: string | undefined,
    inspection: CheckoutInspection,
  ): void {
    if (!token) {
      throw new Error("Confirm the current checkout before discarding changes.");
    }
    const pending = this.confirmations.get(projectId);
    this.confirmations.delete(projectId);
    if (!pending || pending.token !== token) {
      throw new Error("Confirm the current checkout before discarding changes.");
    }
    if (pending.ref !== ref) {
      throw new Error("The discard confirmation does not match this branch switch.");
    }
    if (pending.expiresAt <= Date.now()) {
      throw new Error(
        "The discard confirmation expired. Review the current changes and confirm again.",
      );
    }
    if (pending.fingerprint !== inspection.fingerprint) {
      throw new Error(
        `The checkout changed after confirmation (${inspection.untrackedFiles} untracked files). Review the updated changes and confirm again.`,
      );
    }
  }

  /** In-progress operation markers, resolved with one `rev-parse` rather than one per marker. */
  private async operationMarkers(
    root: string,
  ): Promise<((typeof OPERATION_MARKERS)[number] | null)[]> {
    const resolve = async (names: readonly string[]) =>
      (
        await runCommand("git", ["rev-parse", ...names.flatMap((name) => ["--git-path", name])], {
          cwd: root,
          timeoutMs: 10_000,
        })
      ).stdout.trim();
    let gitPaths = (await resolve(OPERATION_MARKERS)).split("\n");
    if (gitPaths.length !== OPERATION_MARKERS.length) {
      // A Git directory whose path contains a newline cannot be split by line.
      gitPaths = await Promise.all(OPERATION_MARKERS.map((name) => resolve([name])));
    }
    return Promise.all(
      OPERATION_MARKERS.map((name, index) =>
        fs.access(path.resolve(root, gitPaths[index]!)).then(
          () => name,
          () => null,
        ),
      ),
    );
  }

  private async readStatus(
    projectId: string,
    root: string,
    previous?: ProjectGitStatus,
  ): Promise<ProjectGitStatus> {
    const [porcelain, head, upstream, upstreamHead, operations, branches] = await Promise.all([
      // The user's own checkout may run an fsmonitor daemon; a hung one is retried past.
      runGitWithFsmonitorFallback(
        ["status", "--porcelain=v2", "--branch", "--untracked-files=normal"],
        { cwd: root, timeoutMs: 10_000 },
      ),
      runCommand("git", ["rev-parse", "--verify", "HEAD"], { cwd: root, timeoutMs: 10_000 }).catch(
        () => ({ stdout: "", stderr: "" }),
      ),
      runCommand("git", ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"], {
        cwd: root,
        timeoutMs: 10_000,
      }).catch(() => ({ stdout: "", stderr: "" })),
      runCommand("git", ["rev-parse", "--verify", "--quiet", "@{upstream}^{commit}"], {
        cwd: root,
        timeoutMs: 10_000,
      }).catch(() => ({ stdout: "", stderr: "" })),
      this.operationMarkers(root),
      this.branches(root),
    ]);
    let branch: string | null = null;
    let detached = false;
    let unborn = false;
    let ahead: number | null = null;
    let behind: number | null = null;
    let trackedChanges = 0;
    let untrackedChanges = 0;
    let conflicts = 0;
    for (const line of porcelain.stdout.split("\n")) {
      if (line.startsWith("# branch.head ")) {
        const value = line.slice(14).trim();
        detached = value === "(detached)";
        unborn = value === "(initial)";
        branch = detached || unborn ? null : value;
      } else if (line.startsWith("# branch.ab ")) {
        const match = /\+(\d+)\s+-(\d+)/.exec(line);
        if (match) {
          ahead = Number(match[1]);
          behind = Number(match[2]);
        }
      } else if (line.startsWith("? ")) untrackedChanges += 1;
      else if (line.startsWith("u ")) conflicts += 1;
      else if (line.startsWith("1 ") || line.startsWith("2 ")) trackedChanges += 1;
    }
    const upstreamName = upstream.stdout.trim() || null;
    const remote = upstreamName?.includes("/")
      ? upstreamName.slice(0, upstreamName.indexOf("/"))
      : null;
    const ongoing = operations.filter(
      (item): item is (typeof OPERATION_MARKERS)[number] => item !== null,
    );
    const mergeInProgress = ongoing.includes("MERGE_HEAD");
    const rebaseInProgress = ongoing.includes("rebase-merge") || ongoing.includes("rebase-apply");
    const sequencerInProgress =
      ongoing.includes("CHERRY_PICK_HEAD") ||
      ongoing.includes("REVERT_HEAD") ||
      ongoing.includes("sequencer");
    const blockedReason = operationBlockedReason(
      ongoing,
      conflicts,
      trackedChanges + untrackedChanges > 0,
    );
    const failedUpdate = await withCurrentLock(
      retainedUpdateFailure(previous, branch, upstreamName ? behind : null),
    );
    const lastError = previous?.lastError ?? null;
    return {
      projectId,
      repositoryRoot: root,
      revision: (previous?.revision ?? 0) + 1,
      branch,
      detached,
      unborn,
      headCommit: head.stdout.trim() || null,
      upstream: upstreamName,
      upstreamCommit: upstreamName ? upstreamHead.stdout.trim() || null : null,
      remote,
      ahead: upstreamName ? ahead : null,
      behind: upstreamName ? behind : null,
      remoteState: previous?.fetchedAt ? previous.remoteState : "unknown",
      fetchedAt: previous?.fetchedAt ?? null,
      trackedChanges,
      untrackedChanges,
      conflicts,
      mergeInProgress,
      rebaseInProgress,
      sequencerInProgress,
      operationState: this.fetching.has(projectId) ? "fetching" : "idle",
      repositoryOperationBlockedReason: blockedReason,
      branches,
      lastError:
        lastError && lastError.operation !== "sync"
          ? await withCurrentLock(lastError)
          : failedUpdate,
      failedUpdate,
    };
  }

  private async persist(
    projectId: string,
    status: ProjectGitStatus,
    source: CoordinatorRepositoryContextSource = "external",
  ): Promise<ProjectGitStatus> {
    for (const environment of await this.storage.getEnvironmentsByProject(projectId)) {
      if (!isProjectHomeEnvironment(environment)) continue;
      const updates = projectHomeBranchUpdates(environment, status.branch ?? "");
      if (updates) await this.storage.updateEnvironment(environment.id, updates);
    }
    let persisted = status;
    await this.storage.coordinators.mutateCoordinatorWorkspace(projectId, (workspace) => {
      if (!workspace) return null;
      const previous = workspace.repositoryStatus;
      if (previous) {
        const { revision: _previousRevision, ...previousMaterial } = previous;
        const { revision: _nextRevision, ...nextMaterial } = status;
        if (JSON.stringify(previousMaterial) === JSON.stringify(nextMaterial)) {
          persisted = previous;
          return workspace;
        }
      }
      const changedContext =
        previous &&
        (previous.headCommit !== status.headCommit || previous.branch !== status.branch);
      const repositoryContextRevision =
        workspace.repositoryContextRevision + (changedContext ? 1 : 0);
      return {
        ...workspace,
        repositoryStatus: status,
        repositoryContextRevision,
        ...(changedContext
          ? {
              repositoryContextEvents: [
                ...(workspace.repositoryContextEvents ?? []),
                {
                  revision: repositoryContextRevision,
                  branch: status.branch,
                  headCommit: status.headCommit,
                  occurredAt: new Date().toISOString(),
                  previousBranch: previous.branch,
                  previousHeadCommit: previous.headCommit,
                  source,
                },
              ].slice(-32),
            }
          : {}),
        updatedAt: new Date().toISOString(),
      };
    });
    return persisted;
  }

  /**
   * What lies between two commits of the checkout, for the coordinator's
   * checkout-update notice: the newest `limits.commits` commits reachable
   * from `to` but not `from`, and up to `limits.files` paths that differ.
   * Read-only and deliberately not serialized behind a fetch, since a turn
   * is waiting for it. Null when either commit cannot be read.
   */
  async checkoutChanges(
    projectId: string,
    from: string,
    to: string,
    limits: { commits: number; files: number } = { commits: 20, files: 40 },
  ): Promise<CheckoutChanges | null> {
    if (!COMMIT_ID.test(from) || !COMMIT_ID.test(to)) return null;
    const root = await this.root(projectId);
    try {
      const [count, log, shortstat] = await Promise.all([
        runCommand("git", ["rev-list", "--count", `${from}..${to}`, "--"], {
          cwd: root,
          timeoutMs: 10_000,
        }),
        runCommand(
          "git",
          [
            "log",
            "--no-color",
            "--format=%h%x09%s",
            `--max-count=${limits.commits}`,
            `${from}..${to}`,
            "--",
          ],
          { cwd: root, timeoutMs: 10_000 },
        ),
        runCommand("git", ["diff", "--no-renames", "--shortstat", from, to, "--"], {
          cwd: root,
          timeoutMs: 10_000,
        }),
      ]);
      const totalFiles = Number.parseInt(
        /(\d+) files? changed/.exec(shortstat.stdout)?.[1] ?? "0",
        10,
      );
      // Names are listed only for a range small enough to read whole; past
      // that the notice gives the count alone.
      const paths =
        totalFiles > 0 && totalFiles <= MAX_LISTED_RANGE_FILES
          ? (
              await runCommand(
                "git",
                ["diff", "--no-color", "--no-renames", "--name-only", "-z", from, to, "--"],
                { cwd: root, timeoutMs: 10_000 },
              )
            ).stdout
              .split("\0")
              .filter(Boolean)
          : [];
      const commits = log.stdout
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const tab = line.indexOf("\t");
          return {
            sha: tab < 0 ? line : line.slice(0, tab),
            subject: (tab < 0 ? "" : line.slice(tab + 1)).slice(0, MAX_SUBJECT_CHARS),
          };
        });
      return {
        totalCommits: Number.parseInt(count.stdout.trim(), 10) || commits.length,
        commits,
        totalFiles,
        files: paths.slice(0, limits.files),
      };
    } catch {
      return null;
    }
  }

  async status(projectId: string): Promise<ProjectGitStatus> {
    const root = await this.root(projectId);
    return this.serialize(root, async () => {
      const workspace = await this.storage.coordinators.getCoordinatorWorkspace(projectId);
      try {
        return await this.persist(
          projectId,
          await this.readStatus(projectId, root, workspace?.repositoryStatus),
        );
      } catch (error) {
        const previous = workspace?.repositoryStatus;
        if (!previous) throw error;
        return this.persist(projectId, {
          ...previous,
          operationState: "idle",
          lastError: gitError("status", error),
        });
      }
    });
  }

  // A caller can bypass the cooldown and still preserve FETCH_HEAD, as the PR
  // merge follower does when it learns that a remote ref has moved.
  async fetch(
    projectId: string,
    force = false,
    intent: ProjectFetchIntent = "background",
  ): Promise<ProjectGitStatus> {
    const existing = this.fetches.get(projectId);
    if (existing) {
      if (existing.intent === intent && (existing.force || !force)) return existing.promise;
      return existing.promise
        .catch(() => undefined)
        .then(() => this.fetch(projectId, force, intent));
    }
    const operation = (async () => {
      const root = await this.root(projectId);
      const prepared = await this.serialize(root, async () => {
        const before = await this.readStatus(
          projectId,
          root,
          (await this.storage.coordinators.getCoordinatorWorkspace(projectId))?.repositoryStatus,
        );
        await this.persist(projectId, before);
        if (
          !force &&
          before.fetchedAt &&
          Date.now() - Date.parse(before.fetchedAt) < FETCH_COOLDOWN_MS
        ) {
          return { status: before };
        }
        const configuredRemotes = before.remote
          ? [before.remote]
          : (
              await runCommand("git", ["remote"], {
                cwd: root,
                timeoutMs: 10_000,
              })
            ).stdout
              .split("\n")
              .map((remote) => remote.trim())
              .filter(Boolean);
        if (configuredRemotes.length === 0) {
          return {
            status: await this.persist(projectId, {
              ...before,
              remoteState: "unknown",
              // A repository without remotes is a valid local-only state, so do
              // not retain an error that makes the checkout look broken.
              lastError: null,
              failedUpdate: null,
            }),
          };
        }
        this.fetching.add(projectId);
        await this.operationState(projectId, "fetching");
        return { remote: before.remote, configuredRemotes };
      });
      if ("status" in prepared) return prepared.status!;
      let fetchError: ProjectGitStatus["lastError"] = null;
      try {
        if (intent === "manual") {
          await runRemoteGit(
            "fetch",
            ["--prune", ...(prepared.remote ? ["--", prepared.remote] : ["--all"])],
            {
              cwd: root,
              github: this.github,
              timeoutMs: FETCH_TIMEOUT_MS,
            },
          );
        } else {
          // Git 2.39 drops --no-write-fetch-head in --all's child processes.
          const remotes = prepared.remote
            ? prepared.configuredRemotes
            : await getFetchAllRemotes(root, prepared.configuredRemotes);
          const deadline = performance.now() + FETCH_TIMEOUT_MS;
          for (const remote of remotes) {
            const remaining = Math.ceil(deadline - performance.now());
            if (remaining <= 0) {
              fetchError ??= gitError("fetch", new Error("Remote refresh timed out"));
              break;
            }
            try {
              await runRemoteGit(
                "fetch",
                [NO_WRITE_FETCH_HEAD, "--no-all", "--prune", "--", remote],
                {
                  cwd: root,
                  github: this.github,
                  timeoutMs: remaining,
                },
              );
            } catch (error) {
              // Match --all's best effort and preserve the first actionable error.
              fetchError ??= gitError("fetch", error);
            }
          }
        }
      } catch (error) {
        fetchError = gitError("fetch", error);
      }
      // Network I/O moves only remote refs. Publish against the current
      // checkout under the same lock as local fast-forwards, never its old head.
      return this.serialize(root, async () => {
        this.fetching.delete(projectId);
        const current = (await this.storage.coordinators.getCoordinatorWorkspace(projectId))
          ?.repositoryStatus;
        const fetchedAt = new Date().toISOString();
        const refreshed = await this.readStatus(
          projectId,
          root,
          current && !fetchError ? { ...current, fetchedAt } : current,
        ).catch((error) => {
          if (!current) throw error;
          fetchError ??= gitError("fetch", error);
          return { ...current, revision: current.revision + 1, operationState: "idle" as const };
        });
        refreshed.remoteState = fetchError ? "stale" : "fresh";
        if (!fetchError) refreshed.fetchedAt = fetchedAt;
        // A fetch says nothing about a failed update: until the checkout catches
        // up, clearing it would leave "N commits behind" with no reason.
        refreshed.lastError = fetchError ?? refreshed.failedUpdate ?? null;
        return this.persist(projectId, refreshed);
      });
    })().finally(() => {
      this.fetching.delete(projectId);
      if (this.fetches.get(projectId)?.promise === operation) this.fetches.delete(projectId);
    });
    this.fetches.set(projectId, { force, intent, promise: operation });
    return operation;
  }

  /**
   * Fetches the base branch with a per-project/branch cooldown and reads its tip.
   *
   * Workers start from the project's base branch rather than from wherever the
   * coordinator's checkout happens to be, matching a normal environment launch,
   * which branches from `origin/<base>`. A failed fetch still answers from the
   * last remote-tracking ref, and a repository without that remote branch falls
   * back to the local branch. Only refs move; the checkout is never touched.
   */
  async baseBranchTip(
    projectId: string,
    branch: string,
    retry = false,
  ): Promise<ProjectBaseBranchTip> {
    // The fetch runs outside serialize, so it reserves the project against a
    // folder move for its whole duration, and a move refuses new ones.
    if (this.moving.has(projectId)) throw new Error("The project folder is being moved.");
    this.baseTipReads.set(projectId, (this.baseTipReads.get(projectId) ?? 0) + 1);
    try {
      return await this.readBaseBranchTip(projectId, branch, retry);
    } finally {
      const remaining = (this.baseTipReads.get(projectId) ?? 1) - 1;
      if (remaining > 0) this.baseTipReads.set(projectId, remaining);
      else this.baseTipReads.delete(projectId);
    }
  }

  private async readBaseBranchTip(
    projectId: string,
    branch: string,
    retry: boolean,
  ): Promise<ProjectBaseBranchTip> {
    const root = await this.root(projectId);
    await runCommand("git", ["check-ref-format", "--branch", branch], { cwd: root });
    const remotes = (await runCommand("git", ["remote"], { cwd: root, timeoutMs: 10_000 })).stdout
      .split("\n")
      .map((remote) => remote.trim());
    const hasOrigin = remotes.includes("origin");
    const remoteRef = `refs/remotes/origin/${branch}`;
    const key = JSON.stringify([projectId, root, branch]);
    let fetched = false;
    let outcome: BaseFetchOutcome = {};
    const existing = this.baseFetches.get(key);
    const previous = this.baseFetchAttempts.get(key);
    if (!hasOrigin) {
      this.baseFetchAttempts.delete(key);
    } else if (existing) {
      outcome = await existing;
    } else if (
      previous &&
      Date.now() - previous.at < FETCH_COOLDOWN_MS &&
      !(retry && previous.fetchError)
    ) {
      outcome = previous;
    } else {
      // Network I/O must not hold the checkout lock. Git updates the destination
      // ref atomically; serialize only our reads with checkout mutations.
      const operation = (async () => {
        let outcome: BaseFetchOutcome = {};
        let success = previous?.success;
        try {
          await runRemoteGit(
            "fetch",
            [NO_TAGS, NO_WRITE_FETCH_HEAD, "origin", backgroundBranchFetchRefspec(branch)],
            { cwd: root, github: this.github, timeoutMs: FETCH_TIMEOUT_MS },
          );
          const commit = await readCommit(root, remoteRef);
          success = commit ? { commit, at: new Date().toISOString() } : undefined;
          fetched = true;
        } catch (cause) {
          outcome = {
            fetchError: gitError("fetch", cause).message,
            missingBranch: isMissingRemoteRefFailure(cause),
          };
        }
        // Bound completed-attempt metadata; in-flight requests stay deduplicated
        // until settlement. Failed attempts also cool down unreachable remotes.
        // A failed attempt keeps the commit and timestamp of the last success.
        this.baseFetchAttempts.delete(key);
        this.baseFetchAttempts.set(key, {
          at: Date.now(),
          ...outcome,
          success,
        });
        if (this.baseFetchAttempts.size > 128) {
          const oldest = this.baseFetchAttempts.keys().next().value;
          if (oldest !== undefined) this.baseFetchAttempts.delete(oldest);
        }
        return outcome;
      })().finally(() => {
        this.baseFetches.delete(key);
      });
      this.baseFetches.set(key, operation);
      outcome = await operation;
    }
    const { fetchError, missingBranch } = outcome;
    const project = hasOrigin ? null : await this.storage.getProject(projectId);
    const localOnly = project != null && project.gitUrl === project.localPath;
    const success = this.baseFetchAttempts.get(key)?.success;
    return this.serialize(root, async () => {
      const remoteCommit = hasOrigin ? await readCommit(root, remoteRef) : null;
      const unavailableReason =
        !hasOrigin && !localOnly
          ? "The project's origin remote is missing"
          : missingBranch
            ? `Base branch ${branch} was not found on origin`
            : undefined;
      if (remoteCommit) {
        return {
          branch,
          commit: remoteCommit,
          ref: `origin/${branch}`,
          fetched: fetched && remoteCommit === success?.commit,
          launchEligible: !missingBranch,
          ...(remoteCommit === success?.commit ? { fetchedAt: success.at } : {}),
          ...(fetchError ? { fetchError } : {}),
          ...(unavailableReason ? { unavailableReason } : {}),
        };
      }
      const localCommit = await readCommit(root, `refs/heads/${branch}`);
      return {
        branch,
        commit: localCommit,
        ref: localCommit ? branch : null,
        fetched: false,
        launchEligible: !hasOrigin && localOnly && localCommit !== null,
        ...(fetchError ? { fetchError } : {}),
        ...(unavailableReason
          ? { unavailableReason }
          : !localCommit
            ? { unavailableReason: `Base branch ${branch} was not found locally or on origin` }
            : {}),
      };
    });
  }

  /**
   * Whether a launch base names a real branch that contains the commit, locally
   * or on any remote. Covers both the base branch's tip and the checkout's own
   * HEAD, so either is a valid choice and nothing else is.
   */
  async branchContainsCommit(
    projectId: string,
    branch: string,
    commit: string,
  ): Promise<ProjectBaseContainment> {
    const root = await this.root(projectId);
    try {
      await runCommand("git", ["check-ref-format", "--branch", branch], { cwd: root });
    } catch {
      return { contained: false, reason: `${branch} is not a valid branch name` };
    }
    if (!(await readCommit(root, commit))) {
      return { contained: false, reason: "the commit does not exist in the project checkout" };
    }
    const remoteRefs = (
      await runCommand("git", ["for-each-ref", "--format=%(refname)", `refs/remotes/*/${branch}`], {
        cwd: root,
        timeoutMs: 10_000,
      }).catch(() => ({ stdout: "" }))
    ).stdout
      .split("\n")
      .filter(Boolean);
    let found = false;
    for (const ref of [`refs/heads/${branch}`, ...remoteRefs]) {
      if (!(await readCommit(root, ref))) continue;
      found = true;
      const ancestor = await runCommand("git", ["merge-base", "--is-ancestor", commit, ref], {
        cwd: root,
        timeoutMs: 10_000,
      }).then(
        () => true,
        () => false,
      );
      if (ancestor) return { contained: true };
    }
    return {
      contained: false,
      reason: found
        ? `the commit is not on ${branch}`
        : `${branch} does not exist in the project checkout`,
    };
  }

  private async mutation(
    projectId: string,
    state: "syncing" | "switching",
    action: (root: string, status: ProjectGitStatus) => Promise<void>,
    options: { allowDirty?: boolean } = {},
  ): Promise<ProjectGitStatus> {
    if (this.activeMutations.has(projectId)) {
      throw new Error("The project checkout is already changing");
    }
    if ((this.pendingTurns.get(projectId) ?? 0) > 0) {
      throw new Error("Wait for the coordinator turn to start before changing the checkout");
    }
    this.activeMutations.add(projectId);
    try {
      const root = await this.root(projectId);
      return await this.serialize(root, async () => {
        const before = await this.readStatus(
          projectId,
          root,
          (await this.storage.coordinators.getCoordinatorWorkspace(projectId))?.repositoryStatus,
        );
        const dirty = before.trackedChanges > 0 || before.untrackedChanges > 0;
        const discardableDirty = isDiscardableDirty(before);
        if (before.repositoryOperationBlockedReason && !discardableDirty) {
          throw new Error(before.repositoryOperationBlockedReason);
        }
        if (dirty && !options.allowDirty) {
          throw new Error("Confirm the current checkout before discarding changes.");
        }
        await this.operationState(projectId, state);
        if (await this.hasActiveCoordinatorTurns(projectId)) {
          await this.operationState(projectId, "idle");
          throw new Error("Stop the active coordinator turn before changing the checkout");
        }
        try {
          await action(root, before);
          const refreshed = await this.readStatus(projectId, root, before);
          if (state === "syncing") refreshed.failedUpdate = null;
          refreshed.lastError = refreshed.failedUpdate ?? null;
          return this.persist(projectId, refreshed, state === "syncing" ? "upstream" : "switch");
        } catch (error) {
          const refreshed = await this.readStatus(projectId, root, before).catch(() => before);
          const lastError = await checkoutGitError(
            state === "syncing" ? "sync" : "switch",
            error,
            root,
          );
          refreshed.operationState = "idle";
          refreshed.lastError = lastError;
          if (state === "syncing") refreshed.failedUpdate = lastError;
          await this.persist(projectId, refreshed);
          throw new Error(lastError.message);
        }
      });
    } finally {
      this.activeMutations.delete(projectId);
    }
  }

  /** User operations wait for an unattended merge sync, then recheck admission. */
  async waitForMergeSync(projectId: string): Promise<void> {
    await Promise.all([
      this.mergeSyncs.get(projectId)?.catch(() => undefined),
      this.fetchedFastForwards.get(projectId)?.catch(() => undefined),
    ]);
  }

  async beginTurnAfterMergeSync(projectId: string): Promise<() => void> {
    await this.waitForMergeSync(projectId);
    return this.beginCoordinatorTurn(projectId);
  }

  syncAfterMerge(projectId: string): Promise<ProjectGitStatus> {
    const existing = this.mergeSyncs.get(projectId);
    if (existing) return existing;
    const sync = this.syncOnce(projectId);
    this.mergeSyncs.set(projectId, sync);
    void sync.then(
      () => this.mergeSyncs.delete(projectId),
      () => this.mergeSyncs.delete(projectId),
    );
    return sync;
  }

  /**
   * Fast-forwards the checkout to the upstream commit it has already fetched,
   * without the network: what a coordinator message does when a fresh fetch
   * is slow or fails. The same rule as a sync (a clean checkout, no local
   * commits, no unfinished operation, no running or starting turn), and turn
   * admission waits for it like a merge sync.
   *
   * Shares the checkout queue with status publication and other mutations.
   * Fetch network I/O runs outside that queue and only moves remote refs;
   * this merges the exact commit read by its initial status.
   */
  fastForwardToFetchedUpstream(projectId: string): Promise<FetchedUpstreamFastForward> {
    if (
      this.activeMutations.has(projectId) ||
      (this.pendingTurns.get(projectId) ?? 0) > 0 ||
      this.mergeSyncs.has(projectId) ||
      this.fetchedFastForwards.has(projectId)
    ) {
      return Promise.resolve({ outcome: "busy", status: null });
    }
    // Claimed synchronously, as a merge sync is, so a turn that starts now
    // waits for it rather than racing it.
    this.activeMutations.add(projectId);
    const run = this.root(projectId)
      .then((root) => this.serialize(root, () => this.fastForwardToFetchedUpstreamOnce(projectId)))
      .finally(() => {
        this.activeMutations.delete(projectId);
        this.fetchedFastForwards.delete(projectId);
      });
    this.fetchedFastForwards.set(projectId, run);
    return run;
  }

  private async fastForwardToFetchedUpstreamOnce(
    projectId: string,
  ): Promise<FetchedUpstreamFastForward> {
    if (await this.hasActiveCoordinatorTurns(projectId)) return { outcome: "busy", status: null };
    const root = await this.root(projectId);
    const before = await this.readStatus(
      projectId,
      root,
      (await this.storage.coordinators.getCoordinatorWorkspace(projectId))?.repositoryStatus,
    );
    if (!canFastForwardUpstream(before) || !before.upstreamCommit) {
      const status = await this.persist(projectId, before);
      return {
        outcome: before.upstream && (before.behind ?? 0) > 0 ? "blocked" : "not-behind",
        status,
      };
    }
    if (!COMMIT_ID.test(before.upstreamCommit)) {
      throw new Error("The upstream commit could not be read");
    }
    await this.operationState(projectId, this.fetching.has(projectId) ? "fetching" : "syncing");
    try {
      // The exact commit just checked, not `@{upstream}`, which the slow
      // fetch may move while this runs.
      await runCommand("git", ["merge", "--ff-only", "--no-stat", before.upstreamCommit], {
        cwd: root,
        env: { ...process.env, ...GIT_ENGLISH_MESSAGES_ENV },
        timeoutMs: 30_000,
      });
    } catch (error) {
      const refreshed = await this.readStatus(projectId, root, before).catch(() => before);
      refreshed.operationState = this.fetching.has(projectId) ? "fetching" : "idle";
      refreshed.lastError = await checkoutGitError("sync", error, root);
      refreshed.failedUpdate = refreshed.lastError;
      await this.persist(projectId, refreshed);
      throw new Error(refreshed.lastError.message);
    }
    const refreshed = await this.readStatus(projectId, root, before);
    // A failed or unfinished fetch is still news; an earlier sync failure is not.
    refreshed.failedUpdate = null;
    if (refreshed.lastError?.operation !== "fetch") refreshed.lastError = null;
    return {
      outcome: "fast-forwarded",
      status: await this.persist(projectId, refreshed, "upstream"),
    };
  }

  async sync(projectId: string): Promise<ProjectGitStatus> {
    await this.waitForMergeSync(projectId);
    return this.syncOnce(projectId);
  }

  private async syncOnce(projectId: string): Promise<ProjectGitStatus> {
    return this.mutation(projectId, "syncing", async (root, status) => {
      if (!status.branch || !status.upstream || !status.remote) {
        throw new Error("A tracking branch is required before syncing");
      }
      if ((status.ahead ?? 0) > 0 && (status.behind ?? 0) > 0) {
        throw new Error("The branch has diverged; automatic fast-forward sync is unavailable");
      }
      const remoteBranch = status.upstream.slice(status.remote.length + 1);
      await runRemoteGit(
        "pull",
        ["--ff-only", "--no-rebase", "--no-autostash", status.remote, remoteBranch],
        {
          cwd: root,
          github: this.github,
          env: { ...process.env, ...GIT_ENGLISH_MESSAGES_ENV },
          gitOptions: ["-c", "rebase.autoStash=false"],
          timeoutMs: 60_000,
        },
      );
    });
  }

  async prepareSwitchBranch(projectId: string, ref: string): Promise<ProjectGitSwitchConfirmation> {
    if (this.activeMutations.has(projectId)) {
      throw new Error("The project checkout is already changing");
    }
    if ((this.pendingTurns.get(projectId) ?? 0) > 0) {
      throw new Error("Wait for the coordinator turn to start before changing the checkout");
    }
    const root = await this.root(projectId);
    return this.serialize(root, async () => {
      const before = await this.readStatus(
        projectId,
        root,
        (await this.storage.coordinators.getCoordinatorWorkspace(projectId))?.repositoryStatus,
      );
      await this.persist(projectId, before);
      if (!isDiscardableDirty(before)) {
        throw new Error(
          before.repositoryOperationBlockedReason ?? "There are no local changes to discard.",
        );
      }
      const branch = before.branches.find((item) => item.ref === ref);
      if (!branch) throw new Error("The selected branch is no longer available");
      if (branch.occupiedWorktreePath) {
        throw new Error("That branch is checked out in another worktree");
      }
      if (branch.kind === "remote") {
        if (!branch.remote) throw new Error("Remote branch identity is invalid");
        const remoteBranch = branch.name.slice(branch.remote.length + 1);
        if (before.branches.some((item) => item.kind === "local" && item.name === remoteBranch)) {
          throw new Error("A local branch with that name already exists");
        }
      }
      const inspection = await this.inspectCheckout(root, before);
      const token = randomUUID();
      const expiresAt = Date.now() + CONFIRMATION_TTL_MS;
      this.confirmations.set(projectId, {
        token,
        ref,
        fingerprint: inspection.fingerprint,
        expiresAt,
      });
      return {
        token,
        projectId,
        ref,
        expiresAt: new Date(expiresAt).toISOString(),
        trackedChanges: before.trackedChanges,
        untrackedFiles: inspection.untrackedFiles,
        nestedRepositories: inspection.nestedRepositories,
        dirtySubmodules: inspection.dirtySubmodules,
        requiresEnhancedConfirmation:
          inspection.nestedRepositories.length > 0 || inspection.dirtySubmodules.length > 0,
      };
    });
  }

  async switchBranch(
    projectId: string,
    ref: string,
    discard: boolean | ProjectGitSwitchOptions = false,
  ): Promise<ProjectGitStatus> {
    const options: ProjectGitSwitchOptions = typeof discard === "boolean" ? {} : (discard ?? {});
    const confirmationToken = typeof discard === "boolean" ? undefined : options.confirmationToken;
    const allowDirty = Boolean(confirmationToken);
    return this.mutation(
      projectId,
      "switching",
      async (root, status) => {
        const branch = status.branches.find((item) => item.ref === ref);
        if (!branch) throw new Error("The selected branch is no longer available");
        if (branch.occupiedWorktreePath)
          throw new Error("That branch is checked out in another worktree");

        let switchArgs: string[];
        if (branch.kind === "local") {
          await runCommand("git", ["check-ref-format", "--branch", branch.name], { cwd: root });
          switchArgs = ["switch", branch.name];
        } else {
          if (!branch.remote) throw new Error("Remote branch identity is invalid");
          const remoteBranch = branch.name.slice(branch.remote.length + 1);
          await runCommand("git", ["check-ref-format", "--branch", remoteBranch], { cwd: root });
          if (status.branches.some((item) => item.kind === "local" && item.name === remoteBranch)) {
            throw new Error("A local branch with that name already exists");
          }
          switchArgs = ["switch", "--track", "-c", remoteBranch, branch.ref];
        }

        const change = {
          cwd: root,
          env: { ...process.env, ...GIT_ENGLISH_MESSAGES_ENV },
          timeoutMs: 30_000,
        };
        const dirty = status.trackedChanges > 0 || status.untrackedChanges > 0;
        if (dirty) {
          const inspection = await this.inspectCheckout(root, status);
          this.consumeConfirmation(projectId, ref, confirmationToken, inspection);
          const enhanced =
            options.includeNestedRepositories === true &&
            (inspection.nestedRepositories.length > 0 || inspection.dirtySubmodules.length > 0);
          if (
            (inspection.nestedRepositories.length > 0 || inspection.dirtySubmodules.length > 0) &&
            !enhanced
          ) {
            const names = [...inspection.nestedRepositories, ...inspection.dirtySubmodules].join(
              ", ",
            );
            throw new Error(
              `This checkout has nested repositories or dirty submodules (${names}) that a normal discard will not remove. Confirm deletion of those repositories to continue.`,
            );
          }
          if (enhanced) switchArgs.splice(1, 0, "--discard-changes", "--recurse-submodules");
          else switchArgs.splice(1, 0, "--discard-changes");
          await runCommand("git", switchArgs, change);
          await runCommand("git", ["clean", enhanced ? "-ff" : "-f", "-d"], change);
          return;
        }
        await runCommand("git", switchArgs, change);
      },
      { allowDirty },
    );
  }
}
