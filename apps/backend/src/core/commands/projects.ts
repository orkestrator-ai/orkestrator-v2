import { claudeModelCatalogUpdatedEvent } from "@orkestrator/protocol/contract/domains/events";
import { containerCredentialMode } from "../containers/credential-mode.js";
import { bridgeDebugEnvValue } from "@orkestrator/protocol/log-policy";
import {
  gitHubCli,
  gitHubCliEnv,
  type GitHubCliSelection,
  gitHubGitCredentials,
  retryGitWithoutFsmonitorOnTimeout,
  runRemoteGit,
} from "../git/index.js";
import { parseGitHubRepositoryRemote } from "@orkestrator/protocol/github-repository";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createProject, type StorageService } from "../storage/index.js";
import { CommandFailedError, runCommand } from "../shell.js";
import { conciseError, isGitSshAuthenticationFailure } from "./error-text.js";
import { withoutUrlCredentials } from "@orkestrator/protocol/git-remote-url";
import type { ClaudeModelCatalogSnapshot, Project } from "../models.js";
import { enqueueContainerBridgeOperation, startLocalServer } from "./servers.js";
import { startContainerClaudeServer, fetchClaudeBridgeModelCatalog } from "./containers.js";
import type { CommandContext } from "./context.js";
import { hostAgentVersion } from "../host-agent-version.js";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";

type ClaudeCatalogRefreshDependencies = {
  enqueueContainerBridgeOperation: typeof enqueueContainerBridgeOperation;
  fetchClaudeBridgeModelCatalog: typeof fetchClaudeBridgeModelCatalog;
  startContainerClaudeServer: typeof startContainerClaudeServer;
  startLocalServer: typeof startLocalServer;
  containerCredentialMode?: typeof containerCredentialMode;
};

const defaultClaudeCatalogRefreshDependencies: ClaudeCatalogRefreshDependencies = {
  enqueueContainerBridgeOperation,
  fetchClaudeBridgeModelCatalog,
  startContainerClaudeServer,
  startLocalServer,
};

export async function refreshClaudeModelCatalog(
  environmentId: string,
  context: CommandContext,
  dependencies: ClaudeCatalogRefreshDependencies = defaultClaudeCatalogRefreshDependencies,
  forceRefresh = false,
): Promise<ClaudeModelCatalogSnapshot> {
  const environment = await context.storage.getEnvironment(environmentId);
  if (!environment) throw new Error(`Environment not found: ${environmentId}`);

  let port: number;
  let authToken: string | undefined;
  if (environment.environmentType === "local") {
    const started = await dependencies.startLocalServer(environmentId, context, "claude");
    port = started.port;
    authToken = started.authToken;
  } else {
    const containerId = environment.containerId;
    if (!containerId) {
      throw new Error("Container ID is required for Claude model discovery");
    }
    const started = await dependencies.enqueueContainerBridgeOperation(
      context,
      "claude",
      containerId,
      async () => {
        const { global } = await context.storage.loadConfig();
        // A bridge started for discovery stays up and serves later sessions.
        return dependencies.startContainerClaudeServer(
          containerId,
          undefined,
          bridgeDebugEnvValue(global) === "1",
          global.claudeBackgroundCommandLimitHours,
          await (dependencies.containerCredentialMode ?? containerCredentialMode)(
            context,
            containerId,
          ),
        );
      },
    );
    port = started.hostPort;
    authToken = started.authToken;
    context.runtime.logPolicy?.bridgeStarted({
      agent: "claude",
      baseUrl: `http://127.0.0.1:${started.hostPort}`,
      authToken: started.authToken,
    });
  }

  const catalog = await dependencies.fetchClaudeBridgeModelCatalog(port, authToken, forceRefresh);
  const snapshot: ClaudeModelCatalogSnapshot = {
    environmentId,
    models: catalog.models,
    source: catalog.source,
    fetchedAt: catalog.fetchedAt,
    sdkVersion: catalog.sdkVersion,
    cliVersion: catalog.cliVersion,
    stale: catalog.source !== "sdk",
  };
  await context.storage.updateEnvironment(environmentId, {
    claudeModelCatalog: snapshot,
  });
  context.emit(claudeModelCatalogUpdatedEvent, snapshot);
  if (catalog.source === "sdk") {
    // This host-level cache improves the next launch, but it is not part of the
    // authoritative per-environment refresh. Do not hold a successful response
    // or event behind storage lock contention or an unrelated cache failure.
    const source =
      environment.environmentType === "local"
        ? { hostVersion: hostAgentVersion("claude") }
        : { fillOnly: true };
    void context.storage.cacheAgentModelCatalog("claude", catalog.models, source).catch((error) => {
      createLogger("models").warn("cache.write-failed", {
        agent: "claude",
        error: formatLogError(error),
      });
    });
  }
  return snapshot;
}

export function resolveNewProjectPath(value: string): string {
  const trimmed = value.trim();
  if (!path.isAbsolute(trimmed)) {
    throw new Error("Project path must be an absolute path");
  }
  const resolved = path.resolve(trimmed);
  const repositoryName = path.basename(resolved);
  if (!repositoryName || resolved === path.parse(resolved).root) {
    throw new Error("Project path must name a folder, not a filesystem root");
  }
  return resolved;
}

export const PROJECT_PATH_NOT_A_DIRECTORY =
  "Project path must be a directory and cannot be a symbolic link";

/**
 * macOS (APFS/HFS+) and Windows are case-insensitive by default, so a key that
 * preserved case would let `/p/Foo` and `/p/foo` take different creation locks
 * while targeting one physical directory — and the loser's rollback would then
 * delete the `.git` the winner is using. Folding costs a spurious duplicate
 * report only on opt-in case-sensitive volumes, which is an error message
 * rather than a race.
 */
export function comparableProjectPath(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === "win32" || process.platform === "darwin"
    ? resolved.toLowerCase()
    : resolved;
}

export async function canonicalProjectPath(value: string): Promise<string> {
  const resolved = path.resolve(value);
  const missingSegments: string[] = [];
  let existingAncestor = resolved;

  while (true) {
    try {
      await fs.lstat(existingAncestor);
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // An ancestor that is a regular file answers ENOTDIR, not ENOENT. Report
      // the same actionable message the directory check would, rather than
      // letting a raw errno string reach the user.
      if (code === "ENOTDIR") throw new Error(PROJECT_PATH_NOT_A_DIRECTORY);
      if (code !== "ENOENT") {
        throw new Error(`Could not inspect the project path: ${conciseError(error)}`);
      }
      const parent = path.dirname(existingAncestor);
      if (parent === existingAncestor) throw error;
      missingSegments.unshift(path.basename(existingAncestor));
      existingAncestor = parent;
    }
  }

  try {
    return path.join(await fs.realpath(existingAncestor), ...missingSegments);
  } catch (error) {
    throw new Error(`Could not resolve the project path: ${conciseError(error)}`);
  }
}

export async function projectPathKey(value: string): Promise<string> {
  try {
    return comparableProjectPath(await canonicalProjectPath(value));
  } catch {
    // An existing project whose folder has since moved must not block an
    // unrelated creation; fall back to the uncanonicalized comparison.
    return comparableProjectPath(value);
  }
}

/**
 * Runs inside `addProject`'s critical section as well as before the CLI work,
 * so a concurrent `add_project` cannot slip the same local path in during the
 * minutes that repository creation takes.
 */
export function duplicateLocalPathGuard(
  targetKey: string,
  displayPath: string,
): (projects: Project[]) => Promise<void> {
  return async (projects) => {
    for (const project of projects) {
      if (project.localPath === null) continue;
      if ((await projectPathKey(project.localPath)) === targetKey) {
        throw new Error(`A project already uses this local path: ${displayPath}`);
      }
    }
  };
}

/**
 * `git remote get-url` resolves `url.<base>.insteadOf` rewrites, so a developer
 * whose git config injects a token would have that credential returned here,
 * persisted into projects.json and announced to every gateway client. Read the
 * raw configured value instead, and strip any userinfo the remote itself
 * carries: a bare `https://TOKEN@host/…` is as much a secret as `user:TOKEN@`.
 */
export async function readOriginUrl(projectPath: string, run: typeof runCommand): Promise<string> {
  const { stdout } = await run("git", ["-C", projectPath, "config", "--get", "remote.origin.url"], {
    timeoutMs: 10_000,
  });
  return withoutUrlCredentials(stdout.trim());
}

export const SCRATCH_COMMIT_AUTHOR = "Orkestrator";
export const SCRATCH_COMMIT_EMAIL = "projects@orkestrator.local";
export const SCRATCH_COMMIT_SUBJECT = "Initial commit";

/**
 * The scratch repository's first commit. Auto maintenance is off for this one
 * command: after a commit, current Git starts `git maintenance run --auto
 * --detach`, and that detached child can still be writing inside `.git` while
 * a failed creation's rollback removes it, which left the half-deleted
 * repository and its folder behind (flake cases 0003, 0008 and 0690).
 */
export function scratchCommitArgs(projectPath: string): string[] {
  return [
    "-C",
    projectPath,
    "-c",
    `user.name=${SCRATCH_COMMIT_AUTHOR}`,
    "-c",
    `user.email=${SCRATCH_COMMIT_EMAIL}`,
    "-c",
    "maintenance.auto=false",
    "commit",
    "--allow-empty",
    "--no-gpg-sign",
    "-m",
    SCRATCH_COMMIT_SUBJECT,
  ];
}

/**
 * A `gh` failure that may have created the remote deliberately leaves the local
 * repository in place, so a retry has to recognize Orkestrator's own handiwork
 * instead of failing the emptiness check forever. Only a pristine scratch
 * repository resumes: one Orkestrator-authored commit on `main`, no remotes,
 * and a clean working tree. Anything a user has touched is not resumable.
 */
export async function isResumableScratchRepository(
  projectPath: string,
  run: typeof runCommand,
): Promise<boolean> {
  const git = async (args: string[]): Promise<string> =>
    (await run("git", ["-C", projectPath, ...args], { timeoutMs: 10_000 })).stdout.trim();

  try {
    if ((await git(["rev-list", "--count", "HEAD"])) !== "1") return false;
    if ((await git(["symbolic-ref", "--short", "HEAD"])) !== "main") return false;
    if ((await git(["remote"])) !== "") return false;
    if ((await retryGitWithoutFsmonitorOnTimeout(["status", "--porcelain"], git)) !== "") {
      return false;
    }
    const identity = await git(["log", "-1", "--format=%an%n%ae%n%s"]);
    return (
      identity === [SCRATCH_COMMIT_AUTHOR, SCRATCH_COMMIT_EMAIL, SCRATCH_COMMIT_SUBJECT].join("\n")
    );
  } catch {
    return false;
  }
}

export type ProjectDirectoryIdentity = { dev: number; ino: number; realPath: string };

/**
 * Rollback deletes by path, and nothing pins the ancestors of that path
 * between validation and removal. Re-proving the directory's identity means a
 * swapped ancestor changes both realpath and the inode, so the recursive
 * delete declines instead of following the symlink somewhere else.
 */
export async function projectDirectoryStillMatches(
  projectPath: string,
  identity: ProjectDirectoryIdentity,
): Promise<boolean> {
  const stats = await fs.lstat(projectPath);
  if (stats.isSymbolicLink() || !stats.isDirectory()) return false;
  if (stats.dev !== identity.dev || stats.ino !== identity.ino) return false;
  return (await fs.realpath(projectPath)) === identity.realPath;
}

/**
 * `fs.mkdir(p, { recursive: true })` reports the *topmost* directory it
 * created, not the leaf, so removing only the leaf strands every intermediate
 * directory this call made. `rmdir` refuses a non-empty directory, which makes
 * walking back up inherently non-destructive.
 */
export async function removeCreatedDirectoryChain(
  leaf: string,
  createdRoot: string,
): Promise<void> {
  let current = leaf;
  while (true) {
    try {
      await fs.rmdir(current);
    } catch {
      return;
    }
    if (current === createdRoot) return;
    const parent = path.dirname(current);
    if (parent === current || parent.length < createdRoot.length) return;
    current = parent;
  }
}

export async function rollbackScratchRepository(options: {
  projectPath: string;
  createdRoot: string | null;
  attemptedGitInit: boolean;
  identity: ProjectDirectoryIdentity | null;
}): Promise<void> {
  const { projectPath, createdRoot, attemptedGitInit, identity } = options;
  try {
    if (identity) {
      if (!(await projectDirectoryStillMatches(projectPath, identity))) return;
      if (attemptedGitInit && (await fs.readdir(projectPath)).includes(".git")) {
        await fs.rm(path.join(projectPath, ".git"), { recursive: true, force: true });
      }
    }
    // Only ever removes directories this call created, and only while they are
    // empty — content that appeared underneath keeps the directory alive.
    if (createdRoot) await removeCreatedDirectoryChain(projectPath, createdRoot);
  } catch {
    // Rollback is best effort; retain the original actionable failure.
  }
}

export const PROJECT_CLONE_TIMEOUT_MS = 600_000;
/** Path-key budget: one 600s clone plus a short waiter buffer. */
export const PROJECT_CREATION_PATH_LOCK_TIMEOUT_MS = 660_000;
/**
 * URL-key budget: a nested path-lock wait plus one clone, plus a short buffer.
 * A shared timeout cannot cover this composition — raising both budgets
 * together just lengthens the inner wait.
 */
export const PROJECT_CREATION_URL_LOCK_TIMEOUT_MS =
  PROJECT_CREATION_PATH_LOCK_TIMEOUT_MS + PROJECT_CLONE_TIMEOUT_MS + 60_000;

type AddExistingProjectOptions = {
  gitHubCliSelection?: GitHubCliSelection;
  cloneOnly?: boolean;
  urlLockTimeoutMs?: number;
  pathLockTimeoutMs?: number;
};

const DUPLICATE_PROJECT_URL_PREFIX = "Duplicate project URL:";

/**
 * Creation locks are hashed, so this prefix only has to stay distinct from a
 * canonical local path. Two adds of one remote then share a lock even when
 * they chose different destinations.
 */
function projectGitUrlLockKey(gitUrl: string): string {
  return `git-url:${gitUrl}`;
}

function cloneCommandFailureDetail(error: unknown, gitUrl: string): string {
  if (error instanceof CommandFailedError && error.executableMissing) {
    return "Git is not installed or available on PATH";
  }
  if (error instanceof CommandFailedError && error.timedOut) {
    return "the clone timed out";
  }
  if (error instanceof Error && isGitSshAuthenticationFailure(error.message)) {
    // Bound the host too: a project copy reports only the first 300 characters.
    const hostname = os.hostname();
    const hostLabel = hostname.length > 48 ? `${hostname.slice(0, 47)}…` : hostname;
    const https = parseGitHubRepositoryRemote(gitUrl).ok
      ? " Or run `gh auth setup-git` and add the project with its https:// URL."
      : "";
    return (
      `SSH authentication failed on ${hostLabel}. Orkestrator can't enter a key passphrase, ` +
      `so an authorized key must be loaded in an SSH agent it can reach.${https}`
    );
  }
  return conciseError(error);
}

type ProjectPathInspection =
  | { kind: "missing" }
  | { kind: "empty-directory"; identity: ProjectDirectoryIdentity }
  | { kind: "existing" };

async function inspectProjectPath(projectPath: string): Promise<ProjectPathInspection> {
  let stats;
  try {
    stats = await fs.lstat(projectPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOTDIR") throw new Error(PROJECT_PATH_NOT_A_DIRECTORY);
    if (code !== "ENOENT") {
      throw new Error(`Could not inspect the project path: ${conciseError(error)}`);
    }
    return { kind: "missing" };
  }

  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error(PROJECT_PATH_NOT_A_DIRECTORY);
  }

  let entries: string[];
  try {
    entries = await fs.readdir(projectPath);
  } catch (error) {
    throw new Error(`Could not inspect the project path: ${conciseError(error)}`);
  }

  if (entries.length > 0) return { kind: "existing" };

  try {
    return {
      kind: "empty-directory",
      identity: {
        dev: stats.dev,
        ino: stats.ino,
        realPath: await fs.realpath(projectPath),
      },
    };
  } catch (error) {
    throw new Error(`Could not resolve the project path: ${conciseError(error)}`);
  }
}

/** Retry registration only for a checkout rooted here with the selected origin. */
async function assertMatchingCloneDestination(
  projectPath: string,
  gitUrl: string,
  run: typeof runCommand,
): Promise<void> {
  const rejection =
    "Clone destination is not empty. Choose an empty folder or a checkout of the selected repository";
  try {
    const { stdout } = await run("git", ["-C", projectPath, "rev-parse", "--show-toplevel"], {
      timeoutMs: 10_000,
    });
    if (
      comparableProjectPath(await fs.realpath(stdout.trim())) !==
      comparableProjectPath(await fs.realpath(projectPath))
    ) {
      throw new Error(rejection);
    }
    // A missing origin is a mismatch; operational failures must still reject.
    const { stdout: originOutput } = await run(
      "git",
      ["-C", projectPath, "config", "--get", "--default", "", "remote.origin.url"],
      { timeoutMs: 10_000 },
    );
    const origin = withoutUrlCredentials(originOutput.trim());
    const selected = parseGitHubRepositoryRemote(gitUrl);
    const existing = parseGitHubRepositoryRemote(origin);
    const matches =
      origin === gitUrl ||
      (selected.ok &&
        existing.ok &&
        selected.repository.owner.toLowerCase() === existing.repository.owner.toLowerCase() &&
        selected.repository.name.toLowerCase() === existing.repository.name.toLowerCase());
    if (!matches) throw new Error(rejection);
  } catch (error) {
    if (error instanceof Error && error.message === rejection) throw error;
    if (error instanceof CommandFailedError) {
      if (error.executableMissing) throw new Error("Git is not installed or available on PATH");
      if (error.timedOut)
        throw new Error("Could not inspect the clone destination: Git inspection timed out");
      // Only this specific rev-parse failure establishes that it is not a checkout.
      if (/^fatal: not a git repository/i.test(error.message.trim())) throw new Error(rejection);
    }
    throw new Error(`Could not inspect the clone destination: ${conciseError(error)}`);
  }
}

/**
 * Refuses a Git URL that git would read as an option. Local-path remotes stay
 * accepted, but a stored URL reaches `git ls-remote`/`fetch`/`clone`, and any
 * call that forgot `--` would run `--upload-pack=<program>` as given.
 */
export function assertGitUrlIsNotOption(gitUrl: string): void {
  if (gitUrl.trim().startsWith("-")) throw new Error("Git URL must not start with '-'");
}

/**
 * Adds a remote-only project, adopts an existing local checkout, or clones the
 * remote when the requested local path is missing or an empty directory.
 */
export async function addExistingProject(
  gitUrl: string,
  requestedPath: string | undefined,
  storage: StorageService,
  run: typeof runCommand,
  { cloneOnly = false, gitHubCliSelection, ...lockTimeouts }: AddExistingProjectOptions = {},
): Promise<Project> {
  const urlLockTimeoutMs = lockTimeouts?.urlLockTimeoutMs ?? PROJECT_CREATION_URL_LOCK_TIMEOUT_MS;
  const pathLockTimeoutMs =
    lockTimeouts?.pathLockTimeoutMs ?? PROJECT_CREATION_PATH_LOCK_TIMEOUT_MS;
  const withGitUrlLock = <T>(operation: () => Promise<T>): Promise<T> =>
    storage.withProjectCreationLock(projectGitUrlLockKey(gitUrl), operation, {
      acquireTimeoutMs: urlLockTimeoutMs,
    });

  assertGitUrlIsNotOption(gitUrl);
  if (cloneOnly && requestedPath === undefined) throw new Error("Clone destination is required");

  if (requestedPath === undefined) {
    return withGitUrlLock(async () => {
      const projects = await storage.loadProjects();
      if (projects.some((project) => project.gitUrl === gitUrl)) {
        throw new Error(`${DUPLICATE_PROJECT_URL_PREFIX} ${gitUrl}`);
      }
      return storage.addProject(createProject(gitUrl));
    });
  }

  const projectPath = resolveNewProjectPath(requestedPath);
  const targetKey = comparableProjectPath(await canonicalProjectPath(projectPath));
  const assertPathIsFree = duplicateLocalPathGuard(targetKey, projectPath);
  const target = await inspectProjectPath(projectPath);

  if (target.kind === "existing" && !cloneOnly) {
    return withGitUrlLock(async () => {
      const projects = await storage.loadProjects();
      if (projects.some((project) => project.gitUrl === gitUrl)) {
        throw new Error(`${DUPLICATE_PROJECT_URL_PREFIX} ${gitUrl}`);
      }
      await assertPathIsFree(projects);
      return storage.addProject(createProject(gitUrl, projectPath), assertPathIsFree);
    });
  }

  return withGitUrlLock(() =>
    storage.withProjectCreationLock(
      targetKey,
      async () => {
        const projects = await storage.loadProjects();
        if (projects.some((project) => project.gitUrl === gitUrl)) {
          throw new Error(`${DUPLICATE_PROJECT_URL_PREFIX} ${gitUrl}`);
        }
        await assertPathIsFree(projects);

        const targetAfterLock = await inspectProjectPath(projectPath);
        if (targetAfterLock.kind === "existing") {
          if (cloneOnly) await assertMatchingCloneDestination(projectPath, gitUrl, run);
          return storage.addProject(createProject(gitUrl, projectPath), assertPathIsFree);
        }

        const parentPath = path.dirname(projectPath);
        const emptyIdentity =
          targetAfterLock.kind === "empty-directory" ? targetAfterLock.identity : null;
        let createdRoot: string | null = null;
        let temporaryPath: string | null = null;
        let cloned = false;

        try {
          try {
            createdRoot = (await fs.mkdir(parentPath, { recursive: true })) ?? null;
            temporaryPath = await fs.mkdtemp(path.join(parentPath, ".orkestrator-clone-"));
          } catch (error) {
            throw new Error(`Could not create the local repository path: ${conciseError(error)}`);
          }

          try {
            const credentials = await gitHubGitCredentials(
              storage,
              gitUrl,
              gitHubCliSelection,
              run,
            );
            await runRemoteGit(
              "clone",
              ["--", gitUrl, "."],
              {
                cwd: temporaryPath,
                timeoutMs: PROJECT_CLONE_TIMEOUT_MS,
                redactValues: [gitUrl],
                ...credentials,
              },
              run,
            );
          } catch (error) {
            throw new Error(
              `Could not clone the Git repository: ${cloneCommandFailureDetail(error, gitUrl)}`,
            );
          }

          try {
            if (emptyIdentity) {
              if (!(await projectDirectoryStillMatches(projectPath, emptyIdentity))) {
                throw new Error("the destination directory changed during the clone");
              }
              if ((await fs.readdir(projectPath)).length > 0) {
                throw new Error("the destination directory is no longer empty");
              }
              await fs.rmdir(projectPath);
            }
            try {
              await fs.rename(temporaryPath, projectPath);
              temporaryPath = null;
            } catch (error) {
              if (emptyIdentity) {
                await fs.mkdir(projectPath, { recursive: true }).catch(() => undefined);
              }
              throw error;
            }
            cloned = true;
          } catch (error) {
            throw new Error(`Could not create the local repository path: ${conciseError(error)}`);
          }

          try {
            return await storage.addProject(createProject(gitUrl, projectPath), assertPathIsFree);
          } catch (error) {
            throw new Error(
              "The repository was cloned, but Orkestrator could not finish adding the project. " +
                `Retry using the existing local path. ${conciseError(error)}`,
            );
          }
        } finally {
          if (temporaryPath) {
            await fs.rm(temporaryPath, { recursive: true, force: true }).catch(() => undefined);
          }
          if (!cloned && createdRoot) {
            await removeCreatedDirectoryChain(parentPath, createdRoot);
          }
        }
      },
      { acquireTimeoutMs: pathLockTimeoutMs },
    ),
  );
}

/**
 * A scratch creation that failed after the remote step began. `ambiguous`
 * means GitHub may or may not hold the repository; `created` means it does and
 * registration did not finish. Both preserve the local repository. The message
 * is the same one legacy callers always showed.
 */
export class ProjectCreationStageError extends Error {
  constructor(
    message: string,
    readonly remoteState: "ambiguous" | "created",
    readonly projectPath: string,
  ) {
    super(message);
    this.name = "ProjectCreationStageError";
  }
}

/**
 * Create a local-only project: `git init -b main`, one empty initial commit,
 * no remote, then register it. The project's `gitUrl` is the checkout path,
 * since there is no remote to name; environments start from its local branch
 * (see `resolveRemoteWorktreeStartPoint`). Nothing reaches the network.
 *
 * The path must be new or an empty directory; a pristine repository left by
 * an earlier attempt (one Orkestrator commit, no remote, clean) resumes, so a
 * retry after a failure between `git init` and registration succeeds. On
 * failure, only what this call created is rolled back.
 */
export async function initLocalProject(
  requestedPath: string,
  storage: StorageService,
  run: typeof runCommand,
): Promise<Project> {
  const projectPath = resolveNewProjectPath(requestedPath);
  if (path.basename(projectPath).startsWith("-")) {
    throw new Error("Project folder name cannot begin with a dash");
  }
  const targetKey = comparableProjectPath(await canonicalProjectPath(projectPath));
  const assertPathIsFree = duplicateLocalPathGuard(targetKey, projectPath);

  return storage.withProjectCreationLock(targetKey, async () => {
    await assertPathIsFree(await storage.loadProjects());
    let createdRoot: string | null = null;
    let attemptedGitInit = false;
    let identity: ProjectDirectoryIdentity | null = null;
    try {
      let stats;
      try {
        stats = await fs.lstat(projectPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        createdRoot = (await fs.mkdir(projectPath, { recursive: true })) ?? null;
        stats = await fs.lstat(projectPath);
      }
      if (stats.isSymbolicLink() || !stats.isDirectory()) {
        throw new Error(PROJECT_PATH_NOT_A_DIRECTORY);
      }
      identity = { dev: stats.dev, ino: stats.ino, realPath: await fs.realpath(projectPath) };
      const entries = await fs.readdir(projectPath);
      if (entries.length > 0) {
        const resumable =
          entries.length === 1 &&
          entries[0] === ".git" &&
          (await isResumableScratchRepository(projectPath, run));
        if (!resumable) throw new Error("Project path must be new or an empty directory");
      } else {
        try {
          attemptedGitInit = true;
          await run("git", ["-C", projectPath, "init", "-b", "main"], { timeoutMs: 30_000 });
        } catch (error) {
          const detail =
            error instanceof CommandFailedError && error.executableMissing
              ? "Git is not installed or available on PATH"
              : conciseError(error);
          throw new Error(`Could not initialize the Git repository: ${detail}`);
        }
        try {
          await run("git", scratchCommitArgs(projectPath), { timeoutMs: 30_000 });
        } catch (error) {
          throw new Error(`Could not create the initial Git commit: ${conciseError(error)}`);
        }
      }
      return await storage.addProject(createProject(projectPath, projectPath), assertPathIsFree);
    } catch (error) {
      await rollbackScratchRepository({ projectPath, createdRoot, attemptedGitInit, identity });
      throw error;
    }
  });
}

export async function createProjectFromScratch(
  requestedPath: string,
  storage: StorageService,
  gitHubCliSelection: GitHubCliSelection | undefined,
  run: typeof runCommand,
): Promise<Project> {
  const projectPath = resolveNewProjectPath(requestedPath);
  const repositoryName = path.basename(projectPath);
  if (repositoryName.startsWith("-")) {
    throw new Error("Project folder name cannot begin with a dash");
  }
  const targetKey = comparableProjectPath(await canonicalProjectPath(projectPath));
  const assertPathIsFree = duplicateLocalPathGuard(targetKey, projectPath);

  return storage.withProjectCreationLock(targetKey, async () => {
    await assertPathIsFree(await storage.loadProjects());

    let createdRoot: string | null = null;
    let attemptedGitInit = false;
    let identity: ProjectDirectoryIdentity | null = null;
    const remote = { state: "none" as "none" | "ambiguous" | "created" };

    try {
      let stats;
      try {
        stats = await fs.lstat(projectPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        createdRoot = (await fs.mkdir(projectPath, { recursive: true })) ?? null;
        stats = await fs.lstat(projectPath);
      }

      if (stats.isSymbolicLink() || !stats.isDirectory()) {
        throw new Error(PROJECT_PATH_NOT_A_DIRECTORY);
      }

      // Recorded before any destructive step so rollback can prove it is
      // removing the directory it validated rather than one swapped in since.
      identity = {
        dev: stats.dev,
        ino: stats.ino,
        realPath: await fs.realpath(projectPath),
      };

      const entries = await fs.readdir(projectPath);
      const resuming = entries.length > 0;
      if (resuming) {
        const recoverable =
          entries.length === 1 &&
          entries[0] === ".git" &&
          (await isResumableScratchRepository(projectPath, run));
        if (!recoverable) {
          throw new Error("Project path must be new or an empty directory");
        }
      }

      if (!resuming) {
        try {
          attemptedGitInit = true;
          await run("git", ["-C", projectPath, "init", "-b", "main"], {
            timeoutMs: 30_000,
          });
        } catch (error) {
          const detail =
            error instanceof CommandFailedError && error.executableMissing
              ? "Git is not installed or available on PATH"
              : conciseError(error);
          throw new Error(`Could not initialize the Git repository: ${detail}`);
        }

        try {
          await run("git", scratchCommitArgs(projectPath), { timeoutMs: 30_000 });
        } catch (error) {
          throw new Error(`Could not create the initial Git commit: ${conciseError(error)}`);
        }
      }

      const ghEnv = await gitHubCliEnv(storage);
      try {
        // A timeout or transport error may arrive after GitHub accepted the API
        // request. Mark the outcome ambiguous before invoking gh so rollback
        // never deletes the only recoverable local repository in that case.
        remote.state = "ambiguous";
        await run(
          gitHubCli(gitHubCliSelection),
          [
            "repo",
            "create",
            repositoryName,
            "--private",
            `--source=${projectPath}`,
            "--remote=origin",
          ],
          {
            timeoutMs: 120_000,
            env: ghEnv,
          },
        );
        remote.state = "created";
      } catch (error) {
        if (error instanceof CommandFailedError && error.executableMissing) {
          remote.state = "none";
          throw new Error(
            "Could not create the private GitHub repository: GitHub CLI is not available. " +
              "Set it up under GitHub authentication in Settings, then retry",
          );
        }
        throw new Error(`Could not create the private GitHub repository: ${conciseError(error)}`);
      }

      const gitUrl = await readOriginUrl(projectPath, run);
      if (!gitUrl) throw new Error("Could not verify the origin remote");

      const gitCredentials = await gitHubGitCredentials(storage, gitUrl, gitHubCliSelection, run);
      await runRemoteGit(
        "push",
        ["--set-upstream", "origin", "main"],
        {
          cwd: projectPath,
          ...gitCredentials,
          gitOptions: ["-C", projectPath, ...gitCredentials.gitOptions],
          timeoutMs: 120_000,
        },
        run,
      );

      return await storage.addProject(createProject(gitUrl, projectPath), assertPathIsFree);
    } catch (error) {
      if (remote.state === "none") {
        await rollbackScratchRepository({ projectPath, createdRoot, attemptedGitInit, identity });
      }
      if (remote.state === "created") {
        throw new ProjectCreationStageError(
          "The local and private GitHub repositories were created, but Orkestrator could not finish setup. " +
            `Add the existing repository instead. ${conciseError(error)}`,
          "created",
          projectPath,
        );
      }
      if (remote.state === "ambiguous") {
        throw new ProjectCreationStageError(
          "The local Git repository was preserved because GitHub may have created the private repository. " +
            "Check GitHub, then retry the same path to resume from the local repository. " +
            `${conciseError(error)}`,
          "ambiguous",
          projectPath,
        );
      }
      throw error;
    }
  });
}
