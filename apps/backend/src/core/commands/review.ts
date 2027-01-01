import { EnvironmentUnavailableError, type EnvironmentGit } from "../workspace-code-rewind.js";
import {
  assertNoRequestedChanges,
  gitHubCli,
  type GitHubCliConfigSource,
  gitHubCliEnv,
  type GitHubCliSelection,
  isMergePermissionError,
  retryGitWithoutFsmonitorOnTimeout,
} from "../git/index.js";
import type { EnvironmentMutationFence } from "../environments/index.js";
import {
  reconcileProjectHomeEnvironment,
  isProjectHomeEnvironment,
} from "../project-home-environment.js";
import {
  MAX_PERSISTED_REVIEW_PACKAGE_BYTES,
  MAX_REVIEW_DIFF_ARTIFACT_BYTES,
  normalizeGeneratedReviewPackage,
  reviewDiffArgs,
  reviewPackageFileContents,
  reviewPackageReference,
  sealReviewDiff,
  verifyReviewDiffArtifact,
  verifyValidationArtifacts,
} from "../review/index.js";
import { triageValidationFailures } from "../validation-failure-triage-service.js";
import { buildValidationReport } from "@orkestrator/protocol/validation-report";
import { promises as fs } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import {
  reviewArtifactDirectory,
  reviewValidationArtifactPaths,
} from "@orkestrator/protocol/review-artifacts";
import { CommandFailedError, runCommand } from "../shell.js";
import { writeConfinedFile, workspaceFilePath } from "../path-safety.js";
import { DOCKER_LABEL_OWNER } from "../constants.js";
import type { Environment, PrState } from "../models.js";
import type { PrCheckSummary } from "@orkestrator/protocol/pr-monitor";
import type { GitHubPullRequestMergeability } from "@orkestrator/protocol/github-pull-requests";
import { mergeabilityFromMergeStateStatus } from "@orkestrator/protocol/pr-merge-readiness";
import {
  isSafeReviewTargetBranch,
  REVIEW_PACKAGE_FORMAT,
  REVIEW_VALIDATION_ENVIRONMENT_CHANGES_MAX,
  type ReviewPackage,
  type ReviewPackageReference,
  type ReviewValidationPlan,
} from "@orkestrator/protocol/review-workflow";
import { withContainerRuntimeCredential } from "../containers/index.js";
import { asString, asRecord, assertOnlyKeys } from "./validation.js";
import { quoteShell, validateGitRefName } from "./agent-support.js";
import { isEnvironmentOwnedBranch } from "@orkestrator/protocol/environment-branch";
import { dockerExec } from "./container-exec.js";
import {
  addLocalWorkspaceArtifactsToGitExclude,
  CONTAINER_PINNED_ATTACHMENT_WRITE,
  validateWorkspaceMutationPath,
} from "./files.js";
import type { CommandContext } from "./context.js";
import { gitExcludeSetupScript } from "../tmux/index.js";
import { createLogger } from "@orkestrator/protocol/logger";

const log = createLogger("pull-request");

export type PrDetectionResult = {
  headSha?: string | null;
  baseSha?: string | null;
  baseBranch?: string;
  url: string;
  /** Absent when the lookup did not return one. */
  title?: string;
  state: PrState;
  hasMergeConflicts: boolean | null;
  /**
   * GitHub's merge state (`mergeStateStatus`, `isDraft`). Absent when the
   * lookup did not ask for it; null when GitHub did not return it.
   */
  mergeability?: GitHubPullRequestMergeability | null;
  checkSummary: PrCheckSummary | null;
};

export type MergePrResult = {
  outcome: "merged" | "pending" | "unknown";
};

export type MergeEnvironmentPrResult = MergePrResult & {
  cleanupOutcome: "not-requested" | "pending" | "completed" | "failed";
  cleanupError?: string;
};

export type GhPrListEntry = {
  headRefOid?: unknown;
  baseRefOid?: unknown;
  baseRefName?: unknown;
  url?: unknown;
  title?: unknown;
  state?: unknown;
  mergeable?: unknown;
  mergeStateStatus?: unknown;
  isDraft?: unknown;
  updatedAt?: unknown;
};

export type GitHubPullRequestRef = {
  owner: string;
  repo: string;
  number: string;
};

export type GitHubPullRequestHead = {
  head?: {
    ref?: unknown;
    repo?: {
      full_name?: unknown;
    } | null;
  } | null;
  base?: {
    repo?: {
      full_name?: unknown;
    } | null;
  } | null;
};

export type GitHubPullRequestMergeResponse = {
  merged?: unknown;
};

export type GhCliRunner = (args: string[], timeoutMs?: number) => Promise<string>;

export function parseGitHubPullRequestUrl(url: string): GitHubPullRequestRef {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`Invalid PR URL: ${url}`);
  }

  if (parsed.protocol !== "https:" || parsed.hostname !== "github.com") {
    throw new Error(`Invalid PR URL: ${url}`);
  }

  const [owner, repo, pullSegment, number, ...rest] = parsed.pathname
    .split("/")
    .filter(Boolean)
    .map((segment) => decodeURIComponent(segment));

  if (
    !owner ||
    !repo ||
    pullSegment !== "pull" ||
    !number ||
    rest.length > 0 ||
    !/^\d+$/.test(number)
  ) {
    throw new Error(`Invalid PR URL: ${url}`);
  }

  return { owner, repo, number };
}

export function parseMergeMethod(value: unknown): "squash" | "merge" | "rebase" {
  if (value === undefined || value === null || value === "") return "squash";
  if (value === "squash" || value === "merge" || value === "rebase") return value;
  throw new Error(`Invalid merge method: ${String(value)}`);
}

export function encodeGitHubPathSegment(value: string): string {
  return encodeURIComponent(value);
}

export function encodeGitRefPath(ref: string): string {
  return ref.split("/").map(encodeGitHubPathSegment).join("/");
}

export function isRemoteBranchAlreadyDeletedError(message: string): boolean {
  const lowered = message.toLowerCase();
  return (
    lowered.includes("http 404") ||
    lowered.includes("not found") ||
    lowered.includes("reference does not exist")
  );
}

export function createLocalGhRunner(
  cwd: string,
  gitHubConfig: GitHubCliConfigSource | undefined,
  gitHubCliSelection: GitHubCliSelection | undefined,
): GhCliRunner {
  return async (args, timeoutMs = 60_000) => {
    const { stdout } = await runCommand(gitHubCli(gitHubCliSelection), args, {
      cwd,
      timeoutMs,
      env: await gitHubCliEnv(gitHubConfig),
    });
    return stdout;
  };
}

export function createContainerGhRunner(containerId: string): GhCliRunner {
  return (args, timeoutMs = 60_000) =>
    dockerExec(
      containerId,
      withContainerRuntimeCredential(["gh", ...args].map(quoteShell).join(" ")),
      timeoutMs,
    );
}

export type EnvironmentCommandRunner = (
  command: string,
  args: string[],
  timeoutMs?: number,
  /**
   * Local commands inherit the backend's own environment, which in a packaged
   * desktop build is whatever the OS handed Electron. Callers that need a
   * managed interpreter on PATH must supply it.
   */
  env?: NodeJS.ProcessEnv,
) => Promise<string>;

export type ReviewPreparationValidation = {
  command: string;
  status: "passed" | "failed" | "skipped" | "incomplete";
  exitCode: number | null;
  stdoutPath: string | null;
  stderrPath: string | null;
  durationMs: number;
  limitation: string | null;
  stdoutSha256?: string;
  stderrSha256?: string;
  /** Tests the command's output reported running, when it printed a count. */
  testsRun?: number;
};

export type ReviewPreparationFileNote = {
  path: string;
  reason: string;
};

/** `docker inspect`'s `State.Status` for a container. */
export type ContainerStatusReader = (containerId: string) => Promise<string>;

const readContainerStatus: ContainerStatusReader = async (containerId) =>
  (
    await runCommand("docker", ["inspect", "-f", "{{.State.Status}}", containerId], {
      timeoutMs: 10_000,
    })
  ).stdout.trim();

/**
 * Why a container cannot run commands, or undefined while it is running (a
 * failure is then the command's own). Docker's exec refusal is daemon text
 * naming the container ID, so the state is read rather than the message.
 */
async function containerUnavailableReason(
  containerId: string,
  readStatus: ContainerStatusReader,
): Promise<string | undefined> {
  let status: string;
  try {
    status = await readStatus(containerId);
  } catch {
    // An inspect failure cannot distinguish a missing container from an
    // unavailable daemon or a timeout. Keep the refusal without guessing.
    return "The environment's container status could not be checked. Check that Docker is running and the environment is available, then try again.";
  }
  if (status === "running") return undefined;
  if (status === "paused") {
    return "The environment's container is paused. Unpause it, then try again.";
  }
  return "The environment's container is not running. Start the environment, then try again.";
}

/**
 * The workflows' Git port always resolves the current environment. When Git
 * cannot run in a container environment at all, it throws an
 * {@link EnvironmentUnavailableError} saying why, instead of Docker's text.
 */
export function createPipelineEnvironmentGit(
  storage: { getEnvironment: (id: string) => Promise<Environment | null> },
  fence: Pick<EnvironmentMutationFence, "beginMutation">,
  createRunner = createGitEnvironmentCommandRunner,
  readStatus: ContainerStatusReader = readContainerStatus,
): EnvironmentGit {
  return async (environmentId, args) => {
    const environment = await storage.getEnvironment(environmentId);
    if (!environment) throw new Error("Environment not found");
    try {
      return await createRunner(environment, fence)("git", args, 60_000);
    } catch (error) {
      if (
        environment.environmentType !== "local" &&
        environment.containerId &&
        error instanceof CommandFailedError &&
        !error.timedOut
      ) {
        const reason = await containerUnavailableReason(environment.containerId, readStatus);
        if (reason) throw new EnvironmentUnavailableError(reason, { cause: error });
      }
      throw error;
    }
  };
}

/** Every command holds the backend environment mutation fence until it exits. */
export function createEnvironmentCommandRunner(
  environment: Environment,
  fence: Pick<EnvironmentMutationFence, "beginMutation">,
  gitHubConfig: GitHubCliConfigSource | undefined,
  gitHubCliSelection: GitHubCliSelection | undefined,
  execute = runCommand,
  signal?: AbortSignal,
): EnvironmentCommandRunner {
  if (environment.environmentType === "local") {
    if (!environment.worktreePath) {
      throw new Error("Local environment worktree is not available");
    }
    return async (command, args, timeoutMs = 60_000, env) => {
      const release = fence.beginMutation(environment.id);
      try {
        return (
          // `gh` on the host is the backend's resolved copy; inside a
          // container it is the image's own.
          (
            await execute(command === "gh" ? gitHubCli(gitHubCliSelection) : command, args, {
              cwd: environment.worktreePath,
              timeoutMs,
              ...(signal ? { signal, waitForTermination: true } : {}),
              env: command === "gh" ? await gitHubCliEnv(gitHubConfig, env) : env,
            })
          ).stdout
        );
      } finally {
        release();
      }
    };
  }
  if (!environment.containerId) {
    throw new Error("Container environment is not available");
  }
  return async (command, args, timeoutMs = 60_000) => {
    const release = fence.beginMutation(environment.id);
    try {
      return (
        await execute(
          "docker",
          ["exec", "-w", "/workspace", environment.containerId!, command, ...args],
          { timeoutMs, ...(signal ? { signal, waitForTermination: true } : {}) },
        )
      ).stdout;
    } finally {
      release();
    }
  };
}

/** For callers that only run Git, which takes no GitHub credential. */
export function createGitEnvironmentCommandRunner(
  environment: Environment,
  fence: Pick<EnvironmentMutationFence, "beginMutation">,
  signal?: AbortSignal,
  execute = runCommand,
): EnvironmentCommandRunner {
  return createEnvironmentCommandRunner(environment, fence, undefined, undefined, execute, signal);
}

export function parseReviewPackageId(value: unknown): string {
  const packageId = asString(value, "packageId");
  if (
    packageId.length === 0 ||
    packageId.length > 200 ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(packageId) ||
    packageId.includes("..")
  ) {
    throw new Error("Invalid review package ID");
  }
  return packageId;
}

export function parseReviewRound(value: unknown): number {
  if (!Number.isInteger(value) || (value as number) < 1) {
    throw new Error("Expected round to be a positive integer");
  }
  return value as number;
}

/**
 * Anchors a validation artifact path to the round's artifact directory. Agents
 * routinely return the bare filename they were told to write inside that
 * directory; both forms name the same file, and the caller still enforces the
 * deterministic name, so anchoring here avoids failing a whole round over the
 * spelling of a path the backend already knows.
 */
export function resolveValidationArtifactPath(
  value: string,
  artifactDirectory: string,
  label: string,
): string {
  const relativePath = validateWorkspaceMutationPath(value, label);
  return relativePath.includes("/") ? relativePath : `${artifactDirectory}/${relativePath}`;
}

export function parseReviewPreparationValidation(
  value: unknown,
  packageId: string,
): ReviewPreparationValidation[] {
  if (!Array.isArray(value)) {
    throw new Error("Expected validation to be an array");
  }
  return value.map((candidate, index) => {
    const entry = asRecord(candidate, `validation[${index}]`);
    assertOnlyKeys(
      entry,
      [
        "command",
        "status",
        "exitCode",
        "stdoutPath",
        "stderrPath",
        "durationMs",
        "limitation",
        "stdoutSha256",
        "stderrSha256",
        "testsRun",
      ],
      `validation[${index}]`,
    );
    if (
      entry.testsRun !== undefined &&
      (!Number.isSafeInteger(entry.testsRun) || (entry.testsRun as number) < 0)
    )
      throw new Error(`Expected validation[${index}].testsRun to be a non-negative integer`);
    const command = asString(entry.command, `validation[${index}].command`);
    for (const key of ["stdoutSha256", "stderrSha256"] as const) {
      if (
        entry[key] !== undefined &&
        (typeof entry[key] !== "string" || !/^[a-f0-9]{64}$/.test(entry[key]))
      )
        throw new Error("Invalid validation artifact hash");
    }

    if (command.trim().length === 0) {
      throw new Error(`Expected validation[${index}].command to be non-empty`);
    }
    if (
      entry.status !== "passed" &&
      entry.status !== "failed" &&
      entry.status !== "skipped" &&
      entry.status !== "incomplete"
    ) {
      throw new Error(`Invalid validation[${index}].status`);
    }
    const status = entry.status;
    const durationMs = entry.durationMs;
    if (!Number.isInteger(durationMs) || (durationMs as number) < 0) {
      throw new Error(`Expected validation[${index}].durationMs to be a non-negative integer`);
    }
    const limitation = entry.limitation;
    if (limitation !== null && (typeof limitation !== "string" || limitation.trim().length === 0)) {
      throw new Error(`Expected validation[${index}].limitation to be a non-empty string or null`);
    }

    if (status === "incomplete" && !limitation)
      throw new Error("Incomplete validation requires a limitation");
    if (
      status === "skipped" ||
      (status === "incomplete" && entry.stdoutPath === null && entry.stderrPath === null)
    ) {
      if (
        entry.exitCode !== null ||
        entry.stdoutPath !== null ||
        entry.stderrPath !== null ||
        typeof limitation !== "string"
      ) {
        throw new Error(`Skipped validation[${index}] has incompatible evidence metadata`);
      }
      return {
        command,
        status,
        exitCode: null,
        stdoutPath: null,
        stderrPath: null,
        durationMs: durationMs as number,
        limitation,
      };
    }

    if (
      !Number.isInteger(entry.exitCode) &&
      !((status === "failed" || status === "incomplete") && entry.exitCode === null && limitation)
    ) {
      throw new Error(
        `Expected validation[${index}].exitCode to be an integer or a documented abnormal termination`,
      );
    }
    const exitCode = entry.exitCode as number | null;
    if (
      (status === "passed" && exitCode !== 0) ||
      (status === "failed" && exitCode === 0 && !limitation)
    ) {
      throw new Error(`Validation[${index}] status does not match its exit code`);
    }
    const artifactDirectory = reviewArtifactDirectory(packageId);
    const { stdoutPath: expectedStdoutPath, stderrPath: expectedStderrPath } =
      reviewValidationArtifactPaths(packageId, index);
    const stdoutPath = resolveValidationArtifactPath(
      asString(entry.stdoutPath, `validation[${index}].stdoutPath`),
      artifactDirectory,
      `validation[${index}].stdoutPath`,
    );
    const stderrPath = resolveValidationArtifactPath(
      asString(entry.stderrPath, `validation[${index}].stderrPath`),
      artifactDirectory,
      `validation[${index}].stderrPath`,
    );
    if (stdoutPath !== expectedStdoutPath || stderrPath !== expectedStderrPath) {
      throw new Error(
        `Validation[${index}] artifact paths are not deterministic: expected ` +
          `${expectedStdoutPath} and ${expectedStderrPath}, received ` +
          `${stdoutPath} and ${stderrPath}`,
      );
    }
    return {
      command,
      status,
      exitCode,
      stdoutPath,
      stderrPath,
      durationMs: durationMs as number,
      limitation: limitation as string | null,
      ...(entry.stdoutSha256 === undefined ? {} : { stdoutSha256: entry.stdoutSha256 as string }),
      ...(entry.stderrSha256 === undefined ? {} : { stderrSha256: entry.stderrSha256 as string }),
      ...(entry.testsRun === undefined ? {} : { testsRun: entry.testsRun as number }),
    };
  });
}

export function parseReviewPreparationFileNotes(
  value: unknown,
  label: "uncommittedFiles",
): ReviewPreparationFileNote[] {
  if (!Array.isArray(value)) {
    throw new Error(`Expected ${label} to be an array`);
  }
  const notes = value.map((candidate, index) => {
    const note = asRecord(candidate, `${label}[${index}]`);
    assertOnlyKeys(note, ["path", "reason"], `${label}[${index}]`);
    const filePath = validateWorkspaceMutationPath(
      asString(note.path, `${label}[${index}].path`),
      `${label}[${index}].path`,
    );
    const reason = asString(note.reason, `${label}[${index}].reason`);
    if (reason.trim().length === 0) {
      throw new Error(`Expected ${label}[${index}].reason to be non-empty`);
    }
    return { path: filePath, reason };
  });
  if (new Set(notes.map((note) => note.path)).size !== notes.length) {
    throw new Error(`${label} paths must be unique`);
  }
  return notes;
}

export function parseGitNameStatus(output: string): Array<{ path: string; status: string }> {
  const fields = output.split("\0");
  if (fields.at(-1) === "") fields.pop();
  const changes: Array<{ path: string; status: string }> = [];
  for (let index = 0; index < fields.length;) {
    const status = fields[index++];
    if (!status) throw new Error("Git returned malformed changed-file status");
    if (status.startsWith("R") || status.startsWith("C")) {
      const source = fields[index++];
      const destination = fields[index++];
      if (!source || !destination) {
        throw new Error("Git returned malformed rename/copy status");
      }
      changes.push({
        status,
        path: validateWorkspaceMutationPath(destination, "changed file path"),
      });
      continue;
    }
    const changedPath = fields[index++];
    if (!changedPath) throw new Error("Git returned malformed changed-file path");
    changes.push({
      status,
      path: validateWorkspaceMutationPath(changedPath, "changed file path"),
    });
  }
  return changes;
}

/**
 * A validation artifact the preparation agent never wrote is a preparation
 * failure, not an unexplained filesystem error. Resolving the path is the first
 * thing that touches the disk, so it is where the distinction has to be made;
 * every other guard below already reports itself in review terms.
 */
export function reviewArtifactMissingError(relativePath: string, cause: unknown): Error {
  return new Error(`Review artifact was not written by preparation: ${relativePath}`, { cause });
}

export async function readEnvironmentWorkspaceFile(
  environment: Environment,
  runner: EnvironmentCommandRunner,
  relativePath: string,
  maxBytes?: number,
): Promise<Buffer> {
  if (environment.environmentType === "local") {
    const worktreePath = environment.worktreePath!;
    const [root, resolved] = await Promise.all([
      fs.realpath(worktreePath),
      fs.realpath(path.join(worktreePath, relativePath)).catch((error) => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          throw reviewArtifactMissingError(relativePath, error);
        }
        throw error;
      }),
    ]);
    const relative = path.relative(root, resolved);
    if (relative.startsWith("..") || path.isAbsolute(relative) || relative === "") {
      throw new Error(`Review artifact escapes the environment worktree: ${relativePath}`);
    }
    if (resolved !== path.resolve(root, relativePath)) {
      throw new Error(`Review artifact must not traverse symbolic links: ${relativePath}`);
    }
    const info = await fs.stat(resolved);
    if (!info.isFile()) {
      throw new Error(`Review artifact is not a regular file: ${relativePath}`);
    }
    if (maxBytes === undefined) return fs.readFile(resolved);
    const file = await fs.open(resolved, "r");
    try {
      const contents = Buffer.alloc(maxBytes + 1);
      const { bytesRead } = await file.read({ buffer: contents });
      if (bytesRead > maxBytes) throw new Error("Review artifact exceeds its sealed byte count");
      return contents.subarray(0, bytesRead);
    } finally {
      await file.close();
    }
  }

  const workspacePath = workspaceFilePath(relativePath);
  // realpath in the container fails the same way for a missing artifact and for
  // a broken runner, so this stays deliberately non-committal about which it
  // was; the original failure is kept as the cause either way.
  const resolved = (
    await runner("realpath", ["--", workspacePath], 10_000).catch((error) => {
      throw new Error(
        `Review artifact could not be read from the environment workspace: ${relativePath}`,
        { cause: error },
      );
    })
  ).trim();
  if (resolved !== workspacePath) {
    throw new Error(`Review artifact must not traverse symbolic links: ${relativePath}`);
  }
  const base64 = (
    maxBytes === undefined
      ? await runner("base64", ["-w", "0", "--", resolved], 30_000)
      : await runner(
          "bash",
          [
            "-c",
            'set -o pipefail; head -c "$1" -- "$2" | base64 -w 0',
            "review-artifact",
            String(maxBytes + 1),
            resolved,
          ],
          30_000,
        )
  ).trim();
  return Buffer.from(base64, "base64");
}

/**
 * Separates the two ways a resolved artifact can be wrong. Both refuse the
 * package, but "escaped the workspace" and "reached its target through a
 * symlink" send a retrying agent to different fixes.
 */
function assertArtifactStayedInWorkspace(
  relativePath: string,
  resolved: string,
  expected: string,
  insideWorkspace: boolean,
): void {
  if (!insideWorkspace) {
    throw new Error(`Review artifact escapes the environment worktree: ${relativePath}`);
  }
  if (resolved !== expected) {
    throw new Error(`Review artifact must not traverse symbolic links: ${relativePath}`);
  }
}

/** One validation artifact's verified size, keyed by workspace-relative path. */
export type ReviewArtifactSizes = Map<string, number>;

export function parseReviewArtifactStatOutput(
  output: string,
  expected: string[],
): ReviewArtifactSizes {
  const sizes: ReviewArtifactSizes = new Map();
  for (const line of output.split("\n")) {
    if (line.length === 0) continue;
    const [kind, resolved, bytes, relativePath] = line.split("\t");
    if (kind !== "file" || relativePath === undefined || resolved === undefined) {
      throw reviewArtifactMissingError(relativePath ?? line, new Error(kind ?? "unreadable"));
    }
    assertArtifactStayedInWorkspace(
      relativePath,
      resolved,
      workspaceFilePath(relativePath),
      resolved.startsWith("/workspace/"),
    );
    const size = Number(bytes);
    if (!Number.isSafeInteger(size) || size < 0) {
      throw new Error(`Review artifact size could not be read: ${relativePath}`);
    }
    sizes.set(relativePath, size);
  }
  for (const relativePath of expected) {
    if (!sizes.has(relativePath)) {
      throw reviewArtifactMissingError(relativePath, new Error("not reported by the environment"));
    }
  }
  return sizes;
}

/**
 * Confirms every validation artifact exists and records its size.
 *
 * One command for the whole round, not two per artifact. The reviewer reads the
 * bytes itself, so the backend only has to prove preparation actually wrote
 * each file where it said it did — and that no path leaves the workspace.
 */
export async function statEnvironmentReviewArtifacts(
  environment: Environment,
  runner: EnvironmentCommandRunner,
  relativePaths: string[],
): Promise<ReviewArtifactSizes> {
  if (relativePaths.length === 0) return new Map();

  if (environment.environmentType === "local") {
    const worktreePath = environment.worktreePath!;
    const root = await fs.realpath(worktreePath);
    const entries = await Promise.all(
      relativePaths.map(async (relativePath) => {
        const resolved = await fs
          .realpath(path.join(worktreePath, relativePath))
          .catch((error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") throw reviewArtifactMissingError(relativePath, error);
            throw error;
          });
        const relative = path.relative(root, resolved);
        assertArtifactStayedInWorkspace(
          relativePath,
          resolved,
          path.resolve(root, relativePath),
          relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative),
        );
        const info = await fs.stat(resolved);
        if (!info.isFile()) {
          throw new Error(`Review artifact is not a regular file: ${relativePath}`);
        }
        return [relativePath, info.size] as const;
      }),
    );
    return new Map(entries);
  }

  const output = await runner(
    "sh",
    [
      "-c",
      REVIEW_ARTIFACT_STAT_SCRIPT,
      "sh",
      ...relativePaths.map((relativePath) =>
        validateWorkspaceMutationPath(relativePath, "review artifact path"),
      ),
    ],
    60_000,
  );
  return parseReviewArtifactStatOutput(output, relativePaths);
}

/**
 * Emits one tab-separated record per artifact. `realpath` is reported rather
 * than compared in the shell so the backend — not a script running inside the
 * environment — decides whether a path stayed in the workspace.
 */
export const REVIEW_ARTIFACT_STAT_SCRIPT = `cd /workspace 2>/dev/null || exit 9
for p in "$@"; do
  if [ ! -f "$p" ]; then printf 'missing\t\t\t%s\n' "$p"; continue; fi
  printf 'file\t%s\t%s\t%s\n' "$(realpath -- "$p")" "$(wc -c < "$p")" "$p"
done`;

export async function ensureReviewPackageIsGitExcluded(
  environment: Environment,
  runner: EnvironmentCommandRunner,
  filePath: string,
): Promise<void> {
  await ensureWorkspaceArtifactIsGitExcluded(environment, runner, filePath, "Review package path");
}

/**
 * Makes `.orkestrator` Git-excluded in the environment and proves `filePath`
 * is: a sealed artifact must never be committed or show as a change.
 */
export async function ensureWorkspaceArtifactIsGitExcluded(
  environment: Environment,
  runner: EnvironmentCommandRunner,
  filePath: string,
  label: string,
): Promise<void> {
  await setupWorkspaceArtifactGitExclude(environment, runner);
  await assertWorkspaceArtifactIsGitExcluded(runner, filePath, label);
}

export async function setupWorkspaceArtifactGitExclude(
  environment: Environment,
  runner: EnvironmentCommandRunner,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  if (environment.environmentType === "local") {
    await addLocalWorkspaceArtifactsToGitExclude(environment.worktreePath!, signal);
  } else {
    await runner("bash", ["-lc", gitExcludeSetupScript(".orkestrator")], 10_000);
  }
}

export async function assertWorkspaceArtifactIsGitExcluded(
  runner: EnvironmentCommandRunner,
  filePath: string,
  label: string,
): Promise<void> {
  try {
    await runner("git", ["check-ignore", "--quiet", "--no-index", "--", filePath], 10_000);
  } catch (error) {
    throw new Error(`${label} is not Git-excluded: ${filePath}`, { cause: error });
  }
}

export async function writeEnvironmentReviewPackage(
  environment: Environment,
  runner: EnvironmentCommandRunner,
  reviewPackage: ReviewPackage,
  dependencies: {
    run?: typeof runCommand;
    timeoutMs?: number;
  } = {},
): Promise<ReviewPackageReference> {
  const contents = reviewPackageFileContents(reviewPackage);
  const reference = reviewPackageReference(reviewPackage, contents);
  await ensureReviewPackageIsGitExcluded(environment, runner, reference.filePath);

  if (environment.environmentType === "local") {
    await writeConfinedFile(environment.worktreePath!, reference.filePath, contents, {
      exclusive: false,
      label: "review package path",
      maxBytes: MAX_PERSISTED_REVIEW_PACKAGE_BYTES,
      fileMode: 0o444,
    });
    return reference;
  }

  const relativeDirectory = path.posix.dirname(reference.filePath);
  const filename = path.posix.basename(reference.filePath);
  await writeContainerReviewPackage(
    dependencies.run ?? runCommand,
    environment.containerId!,
    relativeDirectory,
    filename,
    contents,
    dependencies.timeoutMs,
  );
  return reference;
}

/**
 * Writes one backend-sealed file into the round's artifact directory, read-only
 * and Git-excluded, through the same confined paths as the package itself.
 */
export async function writeEnvironmentReviewArtifact(
  environment: Environment,
  runner: EnvironmentCommandRunner,
  filePath: string,
  contents: Buffer,
  dependencies: { run?: typeof runCommand; timeoutMs?: number } = {},
): Promise<void> {
  await ensureWorkspaceArtifactIsGitExcluded(environment, runner, filePath, "Review artifact path");
  if (environment.environmentType === "local") {
    await writeConfinedFile(environment.worktreePath!, filePath, contents, {
      exclusive: false,
      label: "review artifact path",
      maxBytes: MAX_REVIEW_DIFF_ARTIFACT_BYTES,
      fileMode: 0o444,
    });
    return;
  }
  await writeContainerReviewPackage(
    dependencies.run ?? runCommand,
    environment.containerId!,
    path.posix.dirname(filePath),
    path.posix.basename(filePath),
    contents,
    dependencies.timeoutMs,
  );
}

const CONTAINER_REVIEW_PACKAGE_WRITE_TIMEOUT_MS = 60_000;
const MAX_CONTAINER_REVIEW_PACKAGE_STDERR_BYTES = 4_096;

/** Writes through the pinned helper, keeping its diagnostic and bounding a wedged docker exec. */
export async function writeContainerReviewPackage(
  run: typeof runCommand,
  containerId: string,
  relativeDirectory: string,
  filename: string,
  contents: Buffer,
  timeoutMs = CONTAINER_REVIEW_PACKAGE_WRITE_TIMEOUT_MS,
): Promise<void> {
  try {
    await run(
      "docker",
      [
        "exec",
        "-i",
        containerId,
        "node",
        "-e",
        CONTAINER_PINNED_ATTACHMENT_WRITE,
        "/workspace",
        relativeDirectory,
        filename,
        String(contents.byteLength),
        "",
        "overwrite",
        String(0o444),
      ],
      { stdin: contents.toString("base64"), timeoutMs },
    );
  } catch (error) {
    if (!(error instanceof CommandFailedError)) throw error;
    if (error.timedOut) {
      throw new Error(`Container review package write timed out after ${timeoutMs}ms`);
    }
    if (error.executableMissing) throw new Error("Docker executable not found");
    if (error.outputLimitExceeded)
      throw new Error("Container review package write output limit exceeded");
    if (error.exitCode === null)
      throw new Error("Container review package write terminated without an exit status");
    const diagnostic = Buffer.from(error.stderr)
      .subarray(0, MAX_CONTAINER_REVIEW_PACKAGE_STDERR_BYTES)
      .toString("utf8")
      .trim();
    throw new Error(
      `Container review package write exited with ${error.exitCode}${diagnostic ? `: ${diagnostic}` : ""}`,
    );
  }
}

/**
 * A review package check. A valid one also says how many validation artifacts
 * it hashed and their bytes, beside the package's own `bytes`.
 */
export interface ReviewPackageVerification {
  valid: boolean;
  reason?: string;
  artifacts?: number;
  artifactBytes?: number;
}

export async function verifyEnvironmentReviewPackage(
  environmentId: string,
  reference: ReviewPackageReference,
  context: CommandContext,
  onVerifiedPackage?: (pkg: ReviewPackage) => void,
): Promise<ReviewPackageVerification> {
  const environment = await context.storage.getEnvironment(environmentId);
  if (!environment) throw new Error(`Environment not found: ${environmentId}`);
  const runner = createEnvironmentCommandRunner(
    environment,
    context.runtime.environments.fence,
    context.storage,
    context.runtime.gitHubCli,
  );
  try {
    await ensureReviewPackageIsGitExcluded(environment, runner, reference.filePath);
    const contents = await readEnvironmentWorkspaceFile(
      environment,
      runner,
      reference.filePath,
      MAX_PERSISTED_REVIEW_PACKAGE_BYTES,
    );
    if (contents.byteLength !== reference.bytes) {
      return {
        valid: false,
        reason: `Review package byte count changed: expected ${reference.bytes}, received ${contents.byteLength}`,
      };
    }
    const sha256 = createHash("sha256").update(contents).digest("hex");
    if (sha256 !== reference.sha256) {
      return { valid: false, reason: "Review package SHA-256 changed" };
    }
    const pkg = JSON.parse(contents.toString("utf8")) as ReviewPackage;
    if (
      reference.diffChunkCount !== undefined &&
      reference.diffChunkCount !== pkg.diffChunks?.length
    ) {
      return { valid: false, reason: "Review package diff part count changed" };
    }
    // The diff and each of its parts are evidence every reviewer reads.
    for (const artifact of [
      ...(pkg.diffArtifact ? [pkg.diffArtifact] : []),
      ...(pkg.diffChunks ?? []),
    ]) {
      const reason = await verifyReviewDiffArtifact(artifact, (filePath) =>
        readEnvironmentWorkspaceFile(environment, runner, filePath),
      );
      if (reason) return { valid: false, reason };
    }
    const artifacts = await verifyValidationArtifacts(environment, runner, pkg.validation);
    onVerifiedPackage?.(pkg);
    return { valid: true, artifacts: artifacts.artifacts, artifactBytes: artifacts.bytes };
  } catch (error) {
    return {
      valid: false,
      reason: error instanceof Error ? error.message : "Review package verification failed",
    };
  }
}

export function parseGitPorcelainPaths(output: string): string[] {
  const fields = output.split("\0");
  if (fields.at(-1) === "") fields.pop();
  const paths: string[] = [];
  for (let index = 0; index < fields.length;) {
    const entry = fields[index++];
    if (!entry || entry.length < 4 || entry[2] !== " ") {
      throw new Error("Git returned malformed worktree status");
    }
    const status = entry.slice(0, 2);
    paths.push(validateWorkspaceMutationPath(entry.slice(3), "uncommitted file path"));
    if (status.includes("R") || status.includes("C")) {
      const destination = fields[index++];
      if (!destination) {
        throw new Error("Git returned malformed renamed worktree status");
      }
      paths.push(validateWorkspaceMutationPath(destination, "uncommitted file path"));
    }
  }
  return paths;
}

/**
 * The working directory a sealed validation command ran in. Preparation
 * records each command as `cd <quoted cwd> && <command>`
 * (`validationPreparation`); anything else ran at the workspace root.
 */
export function validationCommandCwd(command: string): string {
  const match = /^cd '((?:[^']|'"'"')*)' && /.exec(command);
  return match ? match[1]!.replaceAll(`'"'"'`, "'") : ".";
}

export async function generateReviewPackage(
  environmentId: string,
  packageId: string,
  round: number,
  targetBranch: string,
  validation: ReviewPreparationValidation[],
  uncommittedFiles: ReviewPreparationFileNote[],
  limitations: string[],
  context: CommandContext,
  options: {
    additionalLimitations?: string[];
    expectedHead?: string;
    validationPlan?: ReviewValidationPlan;
    /** False keeps the target branch's GitHub checks out of the failure triage. */
    targetCi?: boolean;
    /** The plan's format, lint, type and guard checks, whose failures are explained. */
    checkIds?: string[];
  } = {},
): Promise<ReviewPackageReference> {
  const environment = await context.storage.getEnvironment(environmentId);
  if (!environment) throw new Error(`Environment not found: ${environmentId}`);
  const branch = validateGitRefName(targetBranch, "target branch");
  const runner = createEnvironmentCommandRunner(
    environment,
    context.runtime.environments.fence,
    context.storage,
    context.runtime.gitHubCli,
  );
  const baseName = `origin/${branch}`;
  const [headOutput, baseOutput] = await Promise.all([
    runner("git", ["rev-parse", "--verify", "HEAD^{commit}"], 30_000),
    runner("git", ["rev-parse", "--verify", `${baseName}^{commit}`], 30_000),
  ]);
  const headRef = headOutput.trim();
  if (options.expectedHead !== undefined && headRef !== options.expectedHead)
    throw new Error("Repository HEAD changed after validation; prepare a new review snapshot");
  const baseRef = baseOutput.trim();
  if (!/^[a-f0-9]{40}$/i.test(headRef) || !/^[a-f0-9]{40}$/i.test(baseRef)) {
    throw new Error("Git did not resolve full review package commit SHAs");
  }
  // From this point on the evidence is anchored to immutable object IDs. The
  // reviewer reproduces the diff from them, so the package never has to carry
  // — or the backend to extract — the bytes themselves.
  const range = `${baseRef}...${headRef}`;
  const diffCommand = `git ${reviewDiffArgs(range).join(" ")}`;

  const artifactDirectory = reviewArtifactDirectory(packageId);
  const artifactPaths = validation.flatMap((entry) =>
    entry.stdoutPath && entry.stderrPath ? [entry.stdoutPath, entry.stderrPath] : [],
  );
  const [nameStatus, commitOutput, worktreeStatus, artifactSizes] = await Promise.all([
    runner("git", ["diff", "--name-status", "-z", "--no-renames", range], 60_000),
    runner("git", ["show", "-s", "--format=%cI%n%s", headRef], 30_000),
    retryGitWithoutFsmonitorOnTimeout(
      ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
      (args) => runner("git", args, 30_000),
    ),
    statEnvironmentReviewArtifacts(environment, runner, artifactPaths),
  ]);

  const changedFiles = parseGitNameStatus(nameStatus);
  const changeKeys = changedFiles.map((file) => `${file.status}\0${file.path}`);
  if (new Set(changeKeys).size !== changedFiles.length) {
    throw new Error("Git returned an incomplete or ambiguous review diff");
  }
  const [preparedAt, ...subjectLines] = commitOutput.split("\n");
  const commitSubject = subjectLines.join("\n").trimEnd();

  const actualUncommittedPaths = parseGitPorcelainPaths(worktreeStatus).filter(
    (filePath) => filePath !== artifactDirectory && !filePath.startsWith(`${artifactDirectory}/`),
  );
  const actualUncommittedSet = new Set(actualUncommittedPaths);
  const submittedReasons = new Map(uncommittedFiles.map((note) => [note.path, note.reason]));
  const recordedUncommittedFiles = [
    ...new Set([...uncommittedFiles.map((note) => note.path), ...actualUncommittedPaths]),
  ]
    .map((filePath) => ({
      path: filePath,
      reason: actualUncommittedSet.has(filePath)
        ? (submittedReasons.get(filePath) ?? "Changed since the review snapshot")
        : "Changed during validation and no longer present",
    }))
    .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  const truncatedUncommittedCount = Math.max(
    0,
    recordedUncommittedFiles.length - REVIEW_VALIDATION_ENVIRONMENT_CHANGES_MAX,
  );
  if (truncatedUncommittedCount > 0) {
    recordedUncommittedFiles.splice(
      REVIEW_VALIDATION_ENVIRONMENT_CHANGES_MAX,
      truncatedUncommittedCount,
    );
  }
  const packageLimitations =
    truncatedUncommittedCount > 0
      ? [
          ...limitations,
          `Uncommitted file list was truncated; ${truncatedUncommittedCount} additional paths observed during validation were omitted`,
        ]
      : limitations;

  await verifyValidationArtifacts(environment, runner, validation);
  // The same bytes for a reviewer whose session refuses Git (to-do 0190 (retired)).
  const sealedDiff = await sealReviewDiff({
    packageId,
    diff: () => runner("git", reviewDiffArgs(range), 120_000),
    write: (filePath, contents) =>
      writeEnvironmentReviewArtifact(environment, runner, filePath, contents),
  });
  const hydratedValidation = validation.map((entry) => {
    // The preparation agent reports `limitation: null` for a command that ran
    // without one, but the persisted contract is `limitation?: string` and its
    // guard rejects null. Carrying the null through made the finished package
    // unpersistable — the whole workflow snapshot failed validation on save and
    // the round died with a `package` failure that a retry reproduced exactly.
    const limitation = entry.limitation === null ? {} : { limitation: entry.limitation };
    if (
      entry.status === "skipped" ||
      (entry.status === "incomplete" && entry.stdoutPath === null)
    ) {
      return {
        command: entry.command,
        status: entry.status,
        exitCode: null,
        stdoutPath: null,
        stderrPath: null,
        stdoutBytes: 0,
        stderrBytes: 0,
        durationMs: entry.durationMs,
        ...limitation,
      };
    }
    return {
      command: entry.command,
      status: entry.status,
      exitCode: entry.exitCode,
      stdoutPath: entry.stdoutPath!,
      stderrPath: entry.stderrPath!,
      stdoutBytes: artifactSizes.get(entry.stdoutPath!) ?? 0,
      stderrBytes: artifactSizes.get(entry.stderrPath!) ?? 0,
      ...(entry.stdoutSha256 === undefined ? {} : { stdoutSha256: entry.stdoutSha256 }),
      ...(entry.stderrSha256 === undefined ? {} : { stderrSha256: entry.stderrSha256 }),
      ...(entry.testsRun === undefined ? {} : { testsRun: entry.testsRun }),
      durationMs: entry.durationMs,
      ...limitation,
    };
  });

  // Which failing tests this branch caused, from recorded output and a
  // bounded comparison against the pinned merge base.
  const checkNames = new Set(
    options.validationPlan?.commands.flatMap(({ id, cwd, command }) =>
      options.checkIds?.includes(id) ? [`cd ${quoteShell(cwd)} && ${command}`] : [],
    ),
  );
  const triage = await triageValidationFailures({
    environment,
    runner,
    context,
    baseRef,
    headRef,
    changedFiles: changedFiles.map((file) => file.path),
    ...(options.targetCi === false ? { targetCi: false } : {}),
    resources: [
      ...new Set(
        options.validationPlan?.commands.flatMap((command) =>
          hydratedValidation.some(
            (entry) =>
              (entry.status === "failed" || entry.status === "incomplete") &&
              entry.command === `cd ${quoteShell(command.cwd)} && ${command.command}`,
          )
            ? command.resources
            : [],
        ),
      ),
    ],
    commands: hydratedValidation.flatMap((entry) =>
      entry.status === "failed" || entry.status === "incomplete"
        ? [
            {
              command: entry.command,
              cwd: validationCommandCwd(entry.command),
              status: entry.status,
              stdoutPath: entry.stdoutPath,
              stderrPath: entry.stderrPath,
            },
          ]
        : [],
    ),
    checks: {
      addedFiles: changedFiles.flatMap(({ path, status }) => (status === "A" ? [path] : [])),
      failed: hydratedValidation.flatMap((entry) => {
        if (entry.status !== "failed" || !checkNames.has(entry.command)) return [];
        const { stdoutPath, stderrPath, durationMs } = entry;
        const cwd = validationCommandCwd(entry.command);
        const command = entry.command.slice(`cd ${quoteShell(cwd)} && `.length);
        return [{ key: entry.command, command, cwd, stdoutPath, stderrPath, durationMs }];
      }),
    },
  });

  // Nothing above reads file contents, so the window this closes is short. It
  // still has to close: a package naming a HEAD the environment has already
  // moved off would send every reviewer to the wrong commit.
  const finalHead = (
    await runner("git", ["rev-parse", "--verify", "HEAD^{commit}"], 30_000)
  ).trim();
  if (finalHead !== headRef) {
    throw new Error("Environment HEAD changed while generating the review package");
  }

  const generated = {
    format: REVIEW_PACKAGE_FORMAT,
    id: packageId,
    round,
    preparedAt: (preparedAt ?? "").trim(),
    targetBranch: branch,
    baseRef,
    headRef,
    commit: {
      sha: headRef,
      subject: commitSubject,
    },
    diffCommand,
    ...(sealedDiff.artifact ? { diffArtifact: sealedDiff.artifact } : {}),
    ...(sealedDiff.chunks ? { diffChunks: sealedDiff.chunks } : {}),
    changedFiles,
    validation: hydratedValidation,
    ...(options.validationPlan ? { validationPlan: options.validationPlan } : {}),
    ...(triage.triage ? { failureTriage: triage.triage } : {}),
    // What a reader needs first: the change's own tests' results apart from
    // every other suite, and which failures also fail on the merge base.
    validationReport: buildValidationReport({
      validation: hydratedValidation,
      validationPlan: options.validationPlan,
      failureTriage: triage.triage,
    }),
    uncommittedFiles: recordedUncommittedFiles,
    limitations: [
      ...packageLimitations,
      ...(sealedDiff.limitation ? [sealedDiff.limitation] : []),
      ...(triage.limitation ? [triage.limitation] : []),
    ],
    // Deliberately absent rather than `null`. The context is supplied by the
    // workflow, not by package generation, and a null here is not a valid
    // `ReviewPackageContext` — persisting it would make the snapshot fail
    // validation on its next read.
  };
  const normalized = normalizeGeneratedReviewPackage(generated, {
    id: packageId,
    round,
    targetBranch: branch,
    additionalLimitations: options.additionalLimitations,
  });
  return writeEnvironmentReviewPackage(environment, runner, normalized);
}

export async function markPullRequestReadyIfDraft(
  prUrl: string,
  runGh: GhCliRunner,
): Promise<void> {
  const draftStatus = (
    await runGh(["pr", "view", prUrl, "--json", "isDraft", "--jq", ".isDraft"], 30_000)
  )
    .trim()
    .toLowerCase();

  if (draftStatus === "true") {
    await runGh(["pr", "ready", prUrl], 30_000);
  }
}

export async function loadPullRequestHead(
  pullEndpoint: string,
  runGh: GhCliRunner,
): Promise<GitHubPullRequestHead> {
  const stdout = await runGh(["api", pullEndpoint], 30_000);
  return JSON.parse(stdout) as GitHubPullRequestHead;
}

/**
 * The head branch of `head` when cleanup may delete it for `environmentId`,
 * otherwise null. Only the branch Orkestrator created for that environment
 * qualifies, and only in the pull request's own repository: a base branch, a
 * branch the user picked, another environment's branch or a fork's branch is
 * never returned, whatever the pull request names.
 */
export function deletableEnvironmentHeadBranch(
  head: GitHubPullRequestHead | null,
  environmentId: string,
): { ref: string; owner: string; repo: string } | null {
  const ref = typeof head?.head?.ref === "string" ? head.head.ref : "";
  const headRepository =
    typeof head?.head?.repo?.full_name === "string" ? head.head.repo.full_name : "";
  const baseRepository =
    typeof head?.base?.repo?.full_name === "string" ? head.base.repo.full_name : "";
  const [owner, repo] = headRepository.split("/");
  if (!ref || !owner || !repo) return null;
  if (headRepository.toLowerCase() !== baseRepository.toLowerCase()) return null;
  if (!isEnvironmentOwnedBranch(environmentId, ref)) return null;
  return { ref, owner, repo };
}

/**
 * Deletes the pull request's head branch on GitHub, but only when it is the
 * branch created for `environmentId` ({@link deletableEnvironmentHeadBranch}).
 * Anything else is kept and reported as `"kept"`.
 */
export async function deleteRemoteBranchForPullRequestHead(
  head: GitHubPullRequestHead | null,
  runGh: GhCliRunner,
  environmentId: string,
): Promise<"deleted" | "kept"> {
  const target = deletableEnvironmentHeadBranch(head, environmentId);
  if (!target) {
    log.info("branch-cleanup.kept", { environmentId, reason: "not-environment-branch" });
    return "kept";
  }
  const { ref: headRefName, owner: headOwner, repo: headRepo } = target;

  try {
    await runGh(
      [
        "api",
        `repos/${encodeGitHubPathSegment(headOwner)}/${encodeGitHubPathSegment(headRepo)}/git/refs/heads/${encodeGitRefPath(headRefName)}`,
        "--method",
        "DELETE",
      ],
      30_000,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!isRemoteBranchAlreadyDeletedError(message)) {
      throw error;
    }
  }
  return "deleted";
}

export async function deletePullRequestHeadBranchViaGitHubApi(
  prUrl: string,
  runGh: GhCliRunner,
  environmentId: string,
): Promise<void> {
  const pr = parseGitHubPullRequestUrl(prUrl);
  const pullEndpoint = `repos/${encodeGitHubPathSegment(pr.owner)}/${encodeGitHubPathSegment(pr.repo)}/pulls/${pr.number}`;
  const head = await loadPullRequestHead(pullEndpoint, runGh);
  await deleteRemoteBranchForPullRequestHead(head, runGh, environmentId);
}

export class PrDestinationChangedError extends Error {
  constructor() {
    super(
      "The pull request destination changed or could not be verified. Review the branch and confirm the merge again.",
    );
  }
}

async function verifyPullRequestDestination(
  prUrl: string,
  runGh: GhCliRunner,
  expectedBaseRef: string,
): Promise<string> {
  const reading = await runGh(["pr", "view", prUrl, "--json", "baseRefName,headRefOid"], 30_000)
    .then((output) => JSON.parse(output) as { baseRefName?: string; headRefOid?: string } | null)
    .catch(() => null);
  const head = reading?.headRefOid;
  if (reading?.baseRefName !== expectedBaseRef || !head || !/^[0-9a-f]{40}$/i.test(head)) {
    throw new PrDestinationChangedError();
  }
  return head;
}

interface MergeDispatchGuard {
  expectedBaseRef?: string;
  /** Refuse while a reviewer's change request is outstanding, read now. */
  refuseRequestedChanges?: boolean;
  /** Throws while GitHub's checks still hold the merge of that head, read now. */
  verifyChecks?: (prUrl: string, runGh: GhCliRunner, headSha: string | undefined) => Promise<void>;
  beforeDispatch?: () => Promise<void>;
}

async function prepareMergeDispatch(
  prUrl: string,
  runGh: GhCliRunner,
  expectedHeadSha: string | undefined,
  guard: MergeDispatchGuard | undefined,
): Promise<string | undefined> {
  if (guard?.expectedBaseRef !== undefined) {
    const head = await verifyPullRequestDestination(prUrl, runGh, guard.expectedBaseRef);
    if (expectedHeadSha !== undefined && expectedHeadSha !== head) {
      throw new PrDestinationChangedError();
    }
    expectedHeadSha = head;
  }
  if (guard?.refuseRequestedChanges) await verifyNoRequestedChanges(prUrl, runGh);
  await guard?.verifyChecks?.(prUrl, runGh, expectedHeadSha);
  // The merge pins the head, not the base, and those reads take a while: the
  // pull request may point at another branch by now.
  if (
    guard?.expectedBaseRef !== undefined &&
    (guard.refuseRequestedChanges || guard.verifyChecks) &&
    (await verifyPullRequestDestination(prUrl, runGh, guard.expectedBaseRef)) !== expectedHeadSha
  )
    throw new PrDestinationChangedError();
  await guard?.beforeDispatch?.();
  return expectedHeadSha;
}

/**
 * GitHub enforces a change request only where the branch's protection requires
 * reviews. Fails closed: an unreadable list throws.
 */
async function verifyNoRequestedChanges(prUrl: string, runGh: GhCliRunner): Promise<void> {
  const pr = parseGitHubPullRequestUrl(prUrl);
  const output = await runGh(
    [
      "api",
      `repos/${encodeGitHubPathSegment(pr.owner)}/${encodeGitHubPathSegment(pr.repo)}/pulls/${pr.number}/reviews?per_page=100`,
      "--paginate",
      "--jq",
      ".[] | {state, user: {login: .user.login}}",
    ],
    60_000,
  );
  const reviews = output
    .split("\n")
    .filter((line) => line.trim())
    .map((line): unknown => {
      try {
        return JSON.parse(line);
      } catch {
        return null; // Counts as a review nobody can read.
      }
    });
  assertNoRequestedChanges({ ...pr, number: Number(pr.number) }, reviews);
}

/**
 * Merges an environment's pull request through the GitHub API.
 *
 * `deleteBranchOf` names the environment whose own branch may be deleted once
 * the merge lands, or is null to keep the head branch. Deletion goes through
 * {@link deleteRemoteBranchForPullRequestHead}, so a head branch that is not
 * that environment's branch is kept whatever the caller asked for.
 */
export async function mergePullRequestViaGitHubApi(
  gitHubConfig: GitHubCliConfigSource,
  gitHubCliSelection: GitHubCliSelection | undefined,
  prUrl: string,
  method: "squash" | "merge" | "rebase",
  deleteBranchOf: string | null,
  cwd: string,
  expectedHeadSha?: string,
  guard?: MergeDispatchGuard,
): Promise<MergePrResult> {
  const pr = parseGitHubPullRequestUrl(prUrl);
  const pullEndpoint = `repos/${encodeGitHubPathSegment(pr.owner)}/${encodeGitHubPathSegment(pr.repo)}/pulls/${pr.number}`;
  const mergeEndpoint = `${pullEndpoint}/merge`;
  const runGh = createLocalGhRunner(cwd, gitHubConfig, gitHubCliSelection);

  await markPullRequestReadyIfDraft(prUrl, runGh);

  let head: GitHubPullRequestHead | null = null;
  if (deleteBranchOf !== null) {
    try {
      head = await loadPullRequestHead(pullEndpoint, runGh);
    } catch {
      log.info("branch-cleanup.kept", { reason: "head-unavailable" });
    }
  }

  expectedHeadSha = await prepareMergeDispatch(prUrl, runGh, expectedHeadSha, guard);
  const mergeOutput = await runGh(
    [
      "api",
      mergeEndpoint,
      "--method",
      "PUT",
      "-f",
      `merge_method=${method}`,
      ...(expectedHeadSha ? ["-f", `sha=${expectedHeadSha}`] : []),
    ],
    120_000,
  );

  let mergeResponse: GitHubPullRequestMergeResponse;
  try {
    mergeResponse = JSON.parse(mergeOutput) as GitHubPullRequestMergeResponse;
  } catch {
    return { outcome: "unknown" };
  }

  if (mergeResponse.merged !== true) return { outcome: "unknown" };

  if (deleteBranchOf !== null) {
    await deleteRemoteBranchForPullRequestHead(head, runGh, deleteBranchOf);
  }
  return { outcome: "merged" };
}

/**
 * Merges a container environment's pull request with `gh pr merge`.
 *
 * `deleteBranchOf` names the environment whose own branch may be deleted with
 * the merge, or is null to keep the head branch. `--delete-branch` is passed
 * only after reading the pull request's head and confirming it is that
 * environment's branch in the same repository
 * ({@link deletableEnvironmentHeadBranch}).
 */
export async function mergePullRequestInContainer(
  containerId: string,
  method: "squash" | "merge" | "rebase",
  deleteBranchOf: string | null,
  expectedHeadSha?: string,
  attachedPrUrl?: string,
  guard?: MergeDispatchGuard,
): Promise<MergePrResult> {
  const runGh = createContainerGhRunner(containerId);
  const prUrl =
    attachedPrUrl ?? (await runGh(["pr", "view", "--json", "url", "--jq", ".url"], 30_000)).trim();
  const pr = parseGitHubPullRequestUrl(prUrl);

  await markPullRequestReadyIfDraft(prUrl, runGh);

  let deleteBranch = false;
  if (deleteBranchOf !== null) {
    const pullEndpoint = `repos/${encodeGitHubPathSegment(pr.owner)}/${encodeGitHubPathSegment(pr.repo)}/pulls/${pr.number}`;
    let head: GitHubPullRequestHead | null = null;
    try {
      head = await loadPullRequestHead(pullEndpoint, runGh);
    } catch {
      log.info("branch-cleanup.kept", { reason: "head-unavailable" });
    }
    deleteBranch = deletableEnvironmentHeadBranch(head, deleteBranchOf) !== null;
    if (!deleteBranch) {
      log.info("branch-cleanup.kept", {
        environmentId: deleteBranchOf,
        reason: "not-environment-branch",
      });
    }
  }

  expectedHeadSha = await prepareMergeDispatch(prUrl, runGh, expectedHeadSha, guard);
  await runGh(
    [
      "pr",
      "merge",
      prUrl,
      `--${method}`,
      ...(deleteBranch ? ["--delete-branch"] : []),
      ...(expectedHeadSha ? ["--match-head-commit", expectedHeadSha] : []),
    ],
    120_000,
  );

  let state: string;
  try {
    state = (await runGh(["pr", "view", prUrl, "--json", "state", "--jq", ".state"], 30_000))
      .trim()
      .toUpperCase();
  } catch {
    return { outcome: "unknown" };
  }

  if (state === "MERGED") return { outcome: "merged" };
  if (state === "OPEN") return { outcome: "pending" };
  return { outcome: "unknown" };
}

export async function runStoredEnvironmentMerge<T>(
  environment: Environment,
  method: "squash" | "merge" | "rebase",
  deleteBranch: boolean,
  context: CommandContext,
  onResult: (result: MergePrResult) => Promise<T>,
  expectedHeadSha?: string,
  expectedAutoMergeEnabledAt?: string,
  guard?: MergeDispatchGuard,
): Promise<T> {
  const release = environment.projectHome
    ? await context.projectGit?.beginTurnAfterMergeSync(environment.projectId)
    : undefined;
  try {
    return await runStoredEnvironmentMergeOnce(
      environment,
      method,
      deleteBranch,
      context,
      onResult,
      expectedHeadSha,
      expectedAutoMergeEnabledAt,
      guard,
    );
  } finally {
    release?.();
  }
}

async function runStoredEnvironmentMergeOnce<T>(
  environment: Environment,
  method: "squash" | "merge" | "rebase",
  deleteBranch: boolean,
  context: CommandContext,
  onResult: (result: MergePrResult) => Promise<T>,
  expectedHeadSha?: string,
  expectedAutoMergeEnabledAt?: string,
  guard?: MergeDispatchGuard,
): Promise<T> {
  if (isProjectHomeEnvironment(environment)) {
    const previousPr = environment.prUrl;
    environment = await reconcileProjectHomeEnvironment(environment, context.storage);
    const { defaultBranch, prBaseBranch } = await context.storage.getRepositoryConfig(
      environment.projectId,
    );
    const baseBranch = prBaseBranch?.trim() || defaultBranch;
    if (
      !previousPr ||
      environment.prUrl !== previousPr ||
      environment.branch === "HEAD" ||
      environment.branch === defaultBranch ||
      environment.branch === baseBranch
    ) {
      throw new Error(
        "The project checkout branch changed; refresh its pull request before merging",
      );
    }
    const runner = createLocalGhRunner(
      environment.worktreePath!,
      context.storage,
      context.runtime.gitHubCli,
    );
    const identity = JSON.parse(
      await runner(
        ["pr", "view", previousPr, "--json", "headRefName,baseRefName,isCrossRepository"],
        30_000,
      ),
    );
    if (
      identity.headRefName !== environment.branch ||
      identity.baseRefName !== baseBranch ||
      identity.isCrossRepository !== false
    ) {
      throw new Error("The pull request does not belong to the project checkout branch");
    }
    deleteBranch = false;
  }
  if (environment.deletionRequestedAt || context.runtime.environments.isDeleting(environment.id)) {
    throw new Error(`Environment is already being deleted: ${environment.id}`);
  }
  if (context.runtime.environments.isMerging(environment.id)) {
    throw new Error(`Environment is already being merged: ${environment.id}`);
  }
  if (environment.environmentType === "local") {
    if (!environment.worktreePath) {
      throw new Error("Local environment worktree is not available");
    }
    if (!environment.prUrl) {
      throw new Error("Local environment PR URL is not available");
    }
  } else if (!environment.containerId) {
    throw new Error("Container environment is not available");
  }

  context.runtime.environments.beginMerge(environment.id);
  try {
    await context.storage.updateEnvironment(environment.id, {
      lifecycleOperation: "merging",
      lifecycleOperationStartedAt: new Date().toISOString(),
    });
    if (expectedAutoMergeEnabledAt !== undefined) {
      const current = await context.storage.getEnvironment(environment.id);
      if (
        !current?.autoMerge ||
        current.prUrl !== environment.prUrl ||
        current.autoMergeEnabledAt !== expectedAutoMergeEnabledAt
      ) {
        throw new Error("Auto-merge options changed before merge dispatch");
      }
    }
    let result: MergePrResult;
    try {
      result =
        environment.environmentType === "local"
          ? await mergePullRequestViaGitHubApi(
              context.storage,
              context.runtime.gitHubCli,
              environment.prUrl!,
              method,
              deleteBranch ? environment.id : null,
              environment.worktreePath!,
              expectedHeadSha,
              guard,
            )
          : await mergePullRequestInContainer(
              environment.containerId!,
              method,
              deleteBranch ? environment.id : null,
              expectedHeadSha,
              environment.prUrl ?? undefined,
              guard,
            );
    } catch (error) {
      // The shimmer said this credential may merge; ask GitHub again on the
      // next check instead of trusting the cached answer for up to an hour.
      if (isMergePermissionError(error)) {
        context.runtime.prMonitor.invalidateViewerPermission(environment);
      }
      throw error;
    }
    // A merge moved the base branch on the remote (or may have, when the
    // outcome is unknown): the next diff must not wait out a fetch cooldown to
    // see it. A still-pending merge changed nothing yet.
    if (result.outcome !== "pending")
      context.runtime.diffStats.invalidateRemoteFreshness(environment);
    // The base branch moved: bring the project's checkout (what its
    // coordinator reads) up to date with it, whenever Git can do so cleanly.
    if (result.outcome === "merged") {
      context.runtime.prMonitor.followMergeIntoProjectCheckout(environment, context);
    }
    // The callback runs before the merge guard is released. A confirmed
    // merge-and-cleanup can therefore transition directly into the deletion
    // tombstone without a user delete racing through the middle.
    return await onResult(result);
  } finally {
    context.runtime.environments.endMerge(environment.id);
    await context.storage
      .updateEnvironment(environment.id, {
        lifecycleOperation: null,
        lifecycleOperationStartedAt: null,
      })
      .catch(() => undefined);
  }
}

export function isExpectedPrAbsenceOutput(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0 || trimmed === "[]") return true;

  const lowered = trimmed.toLowerCase();
  return (
    lowered.includes("no pull request") ||
    lowered.includes("no pull requests match your search") ||
    lowered.includes("could not resolve") ||
    lowered.includes("not found")
  );
}

export function parsePrState(value: unknown): PrState | null {
  if (typeof value !== "string") return null;
  switch (value.toUpperCase()) {
    case "OPEN":
      return "open";
    case "MERGED":
      return "merged";
    case "CLOSED":
      return "closed";
    default:
      return null;
  }
}

export function prStateRank(state: PrState): number {
  switch (state) {
    case "open":
      return 2;
    case "merged":
      return 1;
    case "closed":
      return 0;
  }
}

export function isValidPrUrl(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.startsWith("https://") &&
    value.includes("github.com/") &&
    value.includes("/pull/")
  );
}

const PASSING_CHECK_OUTCOMES = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);
const PENDING_CHECK_STATES = new Set(["PENDING", "EXPECTED", "QUEUED", "IN_PROGRESS", "WAITING"]);

/** Where one GraphQL CheckRun or StatusContext entry stands. */
export function prCheckOutcome(raw: unknown): "passed" | "pending" | "failed" {
  const check = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  const conclusion = typeof check.conclusion === "string" ? check.conclusion.toUpperCase() : null;
  const status = typeof check.status === "string" ? check.status.toUpperCase() : null;
  const state = typeof check.state === "string" ? check.state.toUpperCase() : null;

  // A live CheckRun can temporarily retain its previous conclusion while a
  // new run is queued. Its current status is authoritative over that stale
  // conclusion, otherwise a running check would be shown as passed.
  if (status !== null && status !== "COMPLETED") return "pending";
  if (
    (conclusion && PASSING_CHECK_OUTCOMES.has(conclusion)) ||
    (state && PASSING_CHECK_OUTCOMES.has(state))
  ) {
    return "passed";
  }
  if (
    (state !== null && PENDING_CHECK_STATES.has(state)) ||
    (status === null && state === null && conclusion === null)
  ) {
    return "pending";
  }
  return "failed";
}

/** Reduces GraphQL CheckRun and StatusContext entries into one stable UI summary. */
export function parsePrCheckSummary(value: unknown): PrCheckSummary {
  if (!Array.isArray(value)) return { passed: 0, total: 0, pending: 0 };

  let passed = 0;
  let pending = 0;
  for (const raw of value) {
    const outcome = prCheckOutcome(raw);
    if (outcome === "passed") passed += 1;
    else if (outcome === "pending") pending += 1;
  }

  return { passed, total: value.length, pending };
}

export function buildPrDetectionCandidate(
  entry: GhPrListEntry,
): { rank: number; updatedAt: string; result: PrDetectionResult } | null {
  const state = parsePrState(entry.state);
  if (!state || !isValidPrUrl(entry.url)) return null;
  if (entry.baseRefName !== undefined && !isSafeReviewTargetBranch(entry.baseRefName)) {
    throw new Error("GitHub returned an invalid pull request base branch");
  }
  const mergeable = typeof entry.mergeable === "string" ? entry.mergeable.toUpperCase() : null;
  // Cut by code point, so the limit never splits an emoji.
  const title =
    typeof entry.title === "string" ? Array.from(entry.title.trim()).slice(0, 300).join("") : "";
  return {
    rank: prStateRank(state),
    updatedAt: typeof entry.updatedAt === "string" ? entry.updatedAt : "",
    result: {
      ...(typeof entry.baseRefOid === "string" && /^[a-f0-9]{40}$/i.test(entry.baseRefOid)
        ? { baseSha: entry.baseRefOid }
        : {}),
      ...(entry.headRefOid !== undefined
        ? {
            headSha:
              typeof entry.headRefOid === "string" && /^[a-f0-9]{40}$/i.test(entry.headRefOid)
                ? entry.headRefOid
                : null,
          }
        : {}),
      url: entry.url,
      ...(title ? { title } : {}),
      ...(typeof entry.baseRefName === "string" ? { baseBranch: entry.baseRefName } : {}),
      state,
      hasMergeConflicts:
        mergeable === "CONFLICTING" ? true : mergeable === "MERGEABLE" ? false : null,
      ...(entry.mergeStateStatus !== undefined || entry.isDraft !== undefined
        ? { mergeability: mergeabilityFromMergeStateStatus(entry.mergeStateStatus, entry.isDraft) }
        : {}),
      checkSummary: null,
    },
  };
}

export function parsePrDetectionOutput(stdout: string, _branch: string): PrDetectionResult | null {
  const trimmed = stdout.trim();
  if (isExpectedPrAbsenceOutput(trimmed)) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new Error("Failed to parse gh pr list output");
  }

  if (!Array.isArray(parsed)) {
    throw new Error("Failed to parse gh pr list output");
  }

  const candidates = parsed
    .map((entry) => buildPrDetectionCandidate(entry as GhPrListEntry))
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null);

  candidates.sort((left, right) => {
    const rankDelta = right.rank - left.rank;
    if (rankDelta !== 0) return rankDelta;
    return right.updatedAt.localeCompare(left.updatedAt);
  });

  const result = candidates[0]?.result;
  if (!result) {
    log.debug("gh.pr-list-unparseable", () => ({
      outputChars: trimmed.length,
      candidates: candidates.length,
    }));
    throw new Error("Failed to parse gh pr list output");
  }
  return result;
}

export function parseKnownPrDetectionOutput(
  stdout: string,
  expectedUrl: string,
): PrDetectionResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.trim());
  } catch {
    throw new Error("Failed to parse gh pr view output");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Failed to parse gh pr view output");
  }
  const candidate = buildPrDetectionCandidate(parsed as GhPrListEntry);
  if (!candidate || candidate.result.url !== expectedUrl) {
    throw new Error("GitHub returned unexpected pull request metadata");
  }
  return candidate.result;
}

export function validatePrDetectionBranch(branch: unknown): string {
  const value = asString(branch, "branch").trim();
  if (!value) throw new Error("Branch name cannot be empty");
  return value;
}

export function containerIdMatches(known: string, candidate: string): boolean {
  const left = known.trim();
  const right = candidate.trim();
  return (
    left.length > 0 &&
    right.length > 0 &&
    (left === right || left.startsWith(right) || right.startsWith(left))
  );
}

export function findEnvironmentByContainerId(
  environments: Environment[],
  containerId: string,
): Environment | undefined {
  return environments.find(
    (environment) =>
      environment.containerId && containerIdMatches(environment.containerId, containerId),
  );
}

/**
 * Reads one label out of the flat `key=value,key=value` string Docker emits for
 * `{{.Labels}}`. Match the complete key so similarly suffixed labels are not
 * confused with the ownership label.
 */
export function dockerLabelValue(labels: unknown, key: string): string | undefined {
  if (typeof labels !== "string") return undefined;
  for (const label of labels.split(",")) {
    const separator = label.indexOf("=");
    const candidateKey = separator < 0 ? label : label.slice(0, separator);
    if (candidateKey === key) return separator < 0 ? "" : label.slice(separator + 1);
  }
  return undefined;
}

/**
 * Whether a container belongs to this backend registry.
 *
 * Containers created before the owner label existed carry no owner, and Docker
 * cannot add a label to an existing container. Treating an absent owner as
 * "someone else's" would strand every pre-upgrade container: invisible in the
 * listing and unreachable by the orphan sweep, with no way to reclaim the disk.
 * So adopt them. Only the `app` label gates the query, and this app is the sole
 * writer of that label, so adoption can never reach a container it did not
 * create.
 */
export function dockerOwnerMatches(
  labels: unknown,
  owner: string,
  requireExactOwner = false,
): boolean {
  const value = dockerLabelValue(labels, DOCKER_LABEL_OWNER);
  return value === owner || (!requireExactOwner && value === undefined);
}

/**
 * Counts the ids listed under a `docker … prune` report's `Deleted …:` heading.
 * A prune that removed nothing prints the reclaimed-space line alone, so the
 * absent heading is the zero case rather than a parse failure.
 */
export function countPrunedDockerResources(stdout: string): number {
  const lines = stdout.split("\n").map((line) => line.trim());
  const start = lines.findIndex((line) => /^Deleted .+:$/.test(line));
  if (start < 0) return 0;
  let count = 0;
  for (const line of lines.slice(start + 1)) {
    if (!line || /^Total reclaimed space:/i.test(line) || /^Deleted .+:$/.test(line)) break;
    count += 1;
  }
  return count;
}

export function parseDockerByteSize(value: string): number {
  const match = /^\s*([0-9]+(?:\.[0-9]+)?)\s*([kmgtp]?i?b)\s*$/i.exec(value);
  if (!match) return 0;
  const amount = Number(match[1]);
  const unit = match[2]!.toLowerCase();
  const prefix = unit.replace(/i?b$/, "");
  const power = ["", "k", "m", "g", "t", "p"].indexOf(prefix);
  const base = unit.includes("i") ? 1024 : 1000;
  return Number.isFinite(amount) && power >= 0 ? Math.round(amount * base ** power) : 0;
}
/** Explicit list projection: renderer hydration never receives backend internals. */
