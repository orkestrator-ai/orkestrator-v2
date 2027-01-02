import { redactSecrets } from "@orkestrator/protocol/secret-redaction";
import {
  environmentSetupCompleteEvent,
  environmentSetupStartedEvent,
} from "@orkestrator/protocol/contract/domains/events";
import {
  isRootlessKitHostLoopbackAddress,
  type ContainerHostReachability,
} from "@orkestrator/protocol/container-host-reachability";
import { isEnvironmentSetupSettled } from "@orkestrator/protocol/environment-readiness";
import {
  assertWorktreePathUnlinked,
  captureWorktreePathIdentity,
} from "@orkestrator/protocol/node/worktree-paths";
import {
  getWorktreeBaseDir,
  resolveEnvironmentWorktreeRoot,
  validateWorktreeLocation,
} from "../worktrees/index.js";
import {
  assertContainerNotDraining,
  assertEnvironmentNotDraining,
  configuredImageRef,
  CONTAINER_ROOT_USER_ARGS,
  CONTAINER_TERMINAL_PID_RECORD_COMMAND,
  CONTAINER_TERMINAL_SESSION_ENV,
  CONTAINER_WORKSPACE_SETUP_COMMAND,
  ContainerInitializationError,
  containerStopWasForced,
  detectDockerTopology,
  dockerOwnerNamespace,
  drainContainerProcesses,
  type DrainResult,
  ensureCurrentBootReady,
  ensureStorageVolumes,
  imageCapabilities,
  initializeStorageSet,
  networkOwnerContainer,
  newContainerTerminalToken,
  planStorageSet,
  removeStorageVolumes,
  runPostReadyGroups,
  resolveDockerImage,
  selectStorageFormat,
  SETUP_DONE_PRINTF_CMD,
  SETUP_FAILED_PRINTF_CMD,
  SETUP_INTRO_END_OSC_SEQUENCE,
  type SetupFailureReason,
  storageHelperFailureMessage,
  verifyStorageSet,
  waitForContainerBoot,
  withContainerAdmission,
  withEnvironmentDraining,
} from "../containers/index.js";
import { reconcileGithubDelivery } from "../github-delivery.js";
import {
  advanceContainerOperation,
  beginContainerOperation,
  completeContainerOperation,
  type ContainerOwnershipOptions,
  currentRuntimeIdentity,
  nextRuntimeGeneration,
  operationFailureCode,
  releaseActiveContainerOperation,
  resolveContainerOwnership,
  runContainerOperation,
} from "../containers/lifecycle-service.js";
import { applyEnvironmentAllowedDomains } from "../containers/network.js";
import {
  filesLeftForConfiguredCopy,
  formatProjectSeedRefusals,
  PROJECT_ENV_DIRECT_NAMES,
  projectSeedReadPlan,
  type ProjectSeedRefusal,
  readProjectSeedFiles,
  readProjectSeedRefusals,
  rememberWorktreeFileNotices,
  stagedProjectFileTarget,
  takeWorktreeFileNotices,
  writeProjectSeedFilesToWorktree,
} from "../containers/project-seed-files.js";
import { quiesceRuntime, replaceRuntimePreservingState } from "../containers/replacement.js";
import {
  ContainerLifecycleError,
  isContainerLifecycleErrorCode,
  parseContainerLifecycle,
  setupCompletionIsCurrent,
  type ContainerLifecycleErrorCode,
  type ContainerMutationIdentity,
  type ContainerStorageIdentity,
  type RecreateEnvironmentRequest,
} from "@orkestrator/protocol/container-lifecycle";
import { settleStoppedRuntimeAgents } from "../stopped-runtime-agents.js";
import {
  assertRecoveryCapacity,
  discardRecoveryCopy,
  restoreRecoveryCopy,
  retainedEntriesFor,
  type DiscardCopyResult,
  type RecoveryCopyRequest,
  type RestoreCopyRequest,
} from "../recovery-copies.js";
import { stopEnvironmentReviewValidation } from "../review/validation-service.js";
import { stopEnvironmentExecWorkers } from "../public-api/exec-control.js";
import { promises as fs } from "node:fs";
import { isIP } from "node:net";
import path from "node:path";
import { portableWorker } from "../portable-worker.js";
import { lowPriorityCommand } from "../process-priority.js";
import { spawnPty } from "../pty.js";
import { DOCKER_LABEL_APP, DOCKER_LABEL_APP_VALUE, DOCKER_LABEL_OWNER } from "../constants.js";
import { sanitizeBranchName, sanitizeEnvironmentName } from "../storage/index.js";
import { CommandFailedError, pathExists, runCommand } from "../shell.js";
import {
  type GitHubCliConfigSource,
  type GitHubCliSelection,
  type GitHubTransferContext,
  retryGitWithoutFsmonitorOnTimeout,
  stopGitFsmonitorDaemon,
} from "../git/index.js";
import { removeRuntimeContainer, stopRuntimeContainer } from "../egress-gateway.js";
import { shutdownClaudeStatePolling } from "../tmux/index.js";
import { addLocalWorkspaceArtifactsToGitExclude } from "./files.js";
import { setupTerminalSessionId, isSetupTerminalSessionId } from "./terminal.js";
import {
  CONTAINER_AGENT_TOOLS_HOST,
  DOCKER_DESKTOP_GATEWAY_HOST,
  dockerExec,
  getDockerStatus,
  getHostPort,
  isContainerRunning,
  parseDockerStatus,
} from "./container-exec.js";
import {
  copyConfiguredProjectFilesToDirectory,
  normalizeConfiguredProjectFiles,
} from "./project-files.js";
import {
  evaluateEnvironmentSetupTrust,
  holdEnvironmentSetupForApproval,
  readSetupLocalCommands,
  SETUP_APPROVAL_MESSAGE,
} from "../setup-approval.js";
import { readSeedManifest, seedFilesDir } from "../nodes/index.js";
import {
  type ContainerFileDecision,
  decideWorktreeFiles,
  formatListedFileDecision,
  leaveContainerFilesToGit,
  type ListedFileDecision,
} from "../listed-project-files.js";
import { recordSetupFiles } from "../setup-files.js";
import {
  isProjectHomeEnvironment,
  reconcileProjectHomeEnvironment,
} from "../project-home-environment.js";
import type { Environment, EnvironmentStatus } from "../models.js";
import type { PtyExitEvent, PtyProcess } from "../pty.js";
import type { TerminalRuntime } from "../terminals/index.js";
import type { AgentToolConnection } from "../agent-tools.js";
import {
  quoteShell,
  validateGitRefName,
  envWithManagedBinaries,
  configureSameNamedOriginPush,
  allocateGitBranchName,
  createGitBranchCollisionChecker,
} from "./agent-support.js";
import {
  createLocalGhRunner,
  createContainerGhRunner,
  deletePullRequestHeadBranchViaGitHubApi,
  findEnvironmentByContainerId,
} from "./review.js";
import {
  toClientEnvironment,
  logSetupTerminal,
  terminalEnv,
  resolveLocalShellPath,
  assertEnvironmentDeletionNotRequested,
} from "./terminal.js";
import {
  readLocalHeadCommit,
  ensureCreatedFromCommitBeforeSetup,
  stopLocalServersForEnvironmentUnlocked,
} from "./local-server-lifecycle.js";
import {
  resolveRemoteWorktreeStartPoint,
  gitRefExists,
  isImmutableCommitRef,
  enableGitScanCaches,
  ensureContainerProjectFilesAccess,
} from "./files.js";
import { AmbiguousContainerCreateError, createDockerContainer } from "./containers.js";
import { ensureEnvironmentImage } from "../host-maintenance-tasks.js";
import {
  ENVIRONMENT_LIFECYCLE_ERROR_MESSAGES,
  environmentLifecycleErrorMessage,
  isGitRemoteLifecycleMessage,
  logEnvironmentLifecycleFailure,
  setupScriptFailedError,
} from "./error-text.js";
import type { CommandContext } from "./context.js";
import {
  startContainerWithAgentAccounts,
  syncContainerAgentAccountsOnStart,
  type ContainerStartLabels,
} from "../agent-accounts/index.js";
import {
  type FailedSetupCommand,
  createSetupCompletionTracker,
  isRetiredSetupTerminal,
  retireFinishedSetupTerminal,
  SetupTerminalStillRunningError,
} from "../setup-terminal-attempt.js";
import {
  formatEnvironmentIsolationNotice,
  localEnvironmentIsolationEnv,
  startFailureRemedy,
  withEnvironmentIsolation,
  type EnvironmentSetupStartResult,
} from "../environments/index.js";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import { classifyCommandFailure } from "@orkestrator/protocol/node/command-failure-reason";

const log = createLogger("environment");

export function spawnTerminalProcess(
  id: string,
  command: string,
  args: string[],
  options: { cwd?: string; cols: number; rows: number; env?: NodeJS.ProcessEnv },
  context: Pick<CommandContext, "emit" | "runtime">,
  hooks: { onData?: (data: string) => void; onExit?: (exitCode?: number) => void } = {},
): PtyProcess {
  const terminals = context.runtime.terminals;
  const existing = terminals.process(id);
  if (existing) {
    if (isSetupTerminalSessionId(id)) {
      logSetupTerminal("setup.pty-reused", {
        sessionId: id,
        pid: existing.pid,
      });
    }
    return existing;
  }

  // A window's size that arrived before this shell wins over the size the
  // session was created with. Read here, after every await of the start.
  const startSize = terminals.startSize(id);
  const { cols, rows } = startSize ?? options;

  if (isSetupTerminalSessionId(id)) {
    logSetupTerminal("setup.pty-spawning", {
      sessionId: id,
      command,
      argCount: args.length,
      cwd: options.cwd ?? null,
      cols,
      rows,
    });
  }

  const terminalProcess = spawnPty(command, args, {
    cols,
    rows,
    cwd: options.cwd,
    env: terminalEnv(options.env ?? withEnvironmentIsolation(process.env)),
  });

  terminals.registerProcess(id, terminalProcess);
  if (startSize) terminals.resizeHistory(id, cols, rows);
  if (isSetupTerminalSessionId(id)) {
    logSetupTerminal("setup.pty-spawned", {
      sessionId: id,
      pid: terminalProcess.pid,
    });
  }
  terminalProcess.onData((data) => {
    terminals.emitOutput(id, data, context.emit);
    hooks.onData?.(data);
  });
  terminalProcess.onExit((event) =>
    settleTerminalProcessExit(id, terminalProcess, event, terminals, hooks),
  );
  return terminalProcess;
}

/**
 * What a terminal PTY's exit does to its session: completes its history and
 * unregisters it, unless the session is no longer this PTY's.
 */
export function settleTerminalProcessExit(
  id: string,
  terminalProcess: PtyProcess,
  { exitCode, signal }: PtyExitEvent,
  terminals: Pick<TerminalRuntime, "process" | "outputLength" | "history" | "cleanupSession">,
  hooks: { onExit?: (exitCode?: number) => void } = {},
): void {
  // A setup retry ends the previous run's terminal and takes over its
  // teardown; the replacement may already be registered, or still in its
  // preflight with nothing registered, when this exit arrives. Either way the
  // session's history and registration are no longer ours.
  const current = terminals.process(id);
  if (isRetiredSetupTerminal(terminalProcess) || (current && current !== terminalProcess)) {
    hooks.onExit?.(exitCode);
    return;
  }
  if (isSetupTerminalSessionId(id)) {
    logSetupTerminal("setup.pty-exited", {
      sessionId: id,
      exitCode,
      signal,
      bufferChars: terminals.outputLength(id),
    });
  }
  hooks.onExit?.(exitCode);
  void terminals.history.complete(id).catch(() => undefined);
  terminals.cleanupSession(id);
}

export async function inspectDockerContainerIdentity(containerId: string): Promise<{
  owner: string;
  status: EnvironmentStatus;
}> {
  const { stdout } = await runCommand(
    "docker",
    [
      "inspect",
      "-f",
      `{{ index .Config.Labels "${DOCKER_LABEL_OWNER}" }}\t{{.State.Status}}`,
      containerId,
    ],
    { timeoutMs: 10_000 },
  );
  const [owner = "", status = ""] = stdout.trim().split("\t", 2);
  return { owner: owner.trim(), status: parseDockerStatus(status) };
}

/**
 * Docker reports a container the daemon has never heard of, or has already
 * removed, as `no such object`. That is categorically different from a daemon
 * that could not be reached: the first is a definite answer, the second is no
 * answer at all.
 */
export function isMissingDockerObjectError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /no such (object|container)/i.test(message);
}

/**
 * Refuses a Docker operation on a container this registry does not own, in
 * every profile. The container must carry this registry's owner label; a
 * pre-label container qualifies only when an environment record already
 * references it (never under a strict profile).
 */
export async function assertDockerContainerOwned(
  containerId: string,
  context: Pick<CommandContext, "storage" | "strictDockerOwner">,
  options: ContainerOwnershipOptions = {},
): Promise<void> {
  const ownership = await resolveContainerOwnership(containerId, context, options);
  // A container the daemon has already forgotten belongs to nobody, so there
  // is nothing here to protect. Refusing would strand the environment: an
  // errored environment is exempt from status reconciliation, so its stale
  // `containerId` never clears, and `recreate`/`delete` — the user's repair
  // actions for exactly this state — would fail identically on every retry.
  if (ownership.verdict === "owned" || ownership.verdict === "missing") return;
  if (ownership.verdict === "unknown") {
    // An unreachable daemon or unreadable answer is not evidence of ownership.
    throw new ContainerLifecycleError(
      "daemon-unavailable",
      "Docker could not confirm who owns this container. Retry once Docker is reachable.",
    );
  }
  throw new ContainerLifecycleError(
    "not-owned",
    "Refusing Docker operation on a container not owned by this development profile",
  );
}

/**
 * One `docker ps -a` over the orkestrator label instead of one `docker
 * inspect` per environment. Returns null when Docker is unreachable so
 * callers fall back to their existing per-container handling.
 */
export async function listOrkestratorContainerStates(
  context?: Pick<CommandContext, "storage" | "strictDockerOwner">,
): Promise<Map<string, EnvironmentStatus> | null> {
  try {
    const ownerFilter = context?.strictDockerOwner
      ? [
          "--filter",
          `label=${DOCKER_LABEL_OWNER}=${dockerOwnerNamespace(context.storage.getDataDir())}`,
        ]
      : [];
    const { stdout } = await runCommand(
      "docker",
      [
        "ps",
        "-a",
        "--no-trunc",
        "--filter",
        `label=${DOCKER_LABEL_APP}=${DOCKER_LABEL_APP_VALUE}`,
        ...ownerFilter,
        "--format",
        "{{.ID}}\t{{.State}}",
      ],
      { timeoutMs: 10_000 },
    );
    const states = new Map<string, EnvironmentStatus>();
    for (const line of stdout.split("\n")) {
      const [id, state] = line.split("\t");
      const containerId = id?.trim();
      if (containerId) states.set(containerId, parseDockerStatus(state ?? ""));
    }
    return states;
  } catch {
    return null;
  }
}

/** One backend's shared `docker ps` snapshot (`runtime.containerStates`). */
export function getOrkestratorContainerStates(
  context: Pick<CommandContext, "storage" | "strictDockerOwner" | "runtime">,
): Promise<Map<string, EnvironmentStatus> | null> {
  const ownershipKey = context.strictDockerOwner
    ? dockerOwnerNamespace(context.storage.getDataDir())
    : "legacy";
  return context.runtime.containerStates.read(ownershipKey, () =>
    listOrkestratorContainerStates(context),
  );
}

export async function syncStoredEnvironmentStatus(
  environment: Environment,
  context: Pick<CommandContext, "storage" | "runtime">,
  knownContainerStates?: Map<string, EnvironmentStatus> | null,
  strictKnownContainerStates = false,
  throwInspectErrors = false,
): Promise<Environment> {
  if (environment.environmentType === "local") {
    return environment;
  }
  const { storage } = context;

  // Lifecycle state owned by the backend is authoritative over Docker's
  // resource state. During an admitted start the container may not have been
  // persisted yet, and after a failed start Docker may still report a retained
  // container as created or running. Reconciliation must not turn either case
  // into a healthy-looking `stopped`/`creating`/`running` environment.
  //
  // Explicit lifecycle actions clear `lifecycleError` as they commit, so a
  // durable failure remains stable across renderer rehydration and backend
  // restart until the user actually retries or stops the environment.
  if (
    context.runtime.environments.isStarting(environment.id) ||
    environment.status === "error" ||
    Boolean(environment.lifecycleError?.trim())
  ) {
    return environment;
  }

  if (!environment.containerId) {
    if (environment.status !== "stopped") {
      return storage.updateEnvironment(environment.id, { status: "stopped" });
    }
    return environment;
  }

  // Fast path from a shared `docker ps` snapshot — but only when it agrees
  // with the stored status. The snapshot can be a few seconds stale, so a
  // disagreement (or an unlisted container, e.g. one created before the label
  // existed or removed entirely) is always confirmed with a fresh per-container
  // inspect before anything is rewritten. Steady state therefore costs zero
  // inspects; a real transition costs one.
  const knownState = knownContainerStates?.get(environment.containerId);
  if (knownState !== undefined && knownState === environment.status) {
    return environment;
  }
  if (strictKnownContainerStates && knownContainerStates && knownState === undefined) {
    try {
      const identity = await inspectDockerContainerIdentity(environment.containerId);
      const expectedOwner = dockerOwnerNamespace(storage.getDataDir());
      if (identity.owner !== expectedOwner) {
        return storage.updateEnvironment(environment.id, { status: "stopped", containerId: null });
      }
      if (identity.status !== environment.status) {
        return storage.updateEnvironment(environment.id, { status: identity.status });
      }
      return environment;
    } catch (error) {
      if (isMissingDockerObjectError(error)) {
        return storage.updateEnvironment(environment.id, { status: "stopped", containerId: null });
      }
      log.warn("status.ownership-probe-failed", {
        environmentId: environment.id,
        ...classifyCommandFailure(error, { tools: ["docker"] }),
        error: formatLogError(error),
      });
      return environment;
    }
  }

  try {
    const status = await getDockerStatus(environment.containerId);
    if (status !== environment.status) {
      return storage.updateEnvironment(environment.id, { status });
    }
    return environment;
  } catch (error) {
    if (isMissingDockerObjectError(error)) {
      return storage.updateEnvironment(environment.id, { status: "stopped", containerId: null });
    }
    if (throwInspectErrors) throw error;
    log.warn("status.docker-error", {
      environmentId: environment.id,
      ...classifyCommandFailure(error, { tools: ["docker"] }),
      error: formatLogError(error),
    });
    return environment;
  }
}

export { getWorktreeBaseDir };

export { readSetupLocalCommands };

export async function readEnvironmentSetupCommands(environment: Environment): Promise<string[]> {
  if (environment.setupScriptsComplete) return [];
  if (environment.environmentType === "local") {
    return environment.worktreePath ? readSetupLocalCommands(environment.worktreePath) : [];
  }
  return [CONTAINER_WORKSPACE_SETUP_COMMAND];
}

/**
 * A setup session is attachable as soon as preparation starts, before its PTY
 * exists. The renderer can replay the preparation intro and subscribe to live
 * output once; treating this window as "not running" makes it reconnect and
 * replay the same buffer until preparation finishes.
 */
export function isTerminalSessionAttachable(
  context: Pick<CommandContext, "runtime">,
  sessionId: string,
): boolean {
  if (context.runtime.terminals.hasProcess(sessionId)) return true;
  if (!isSetupTerminalSessionId(sessionId)) return false;

  const environmentId = sessionId.slice(0, -":setup".length);
  const setupSession = context.runtime.environments.setupSession(environmentId);
  return setupSession?.sessionId === sessionId && setupSession.running;
}

// Setup-session buffers are intentionally retained after the PTY exits so the
// renderer can replay them on reattach. Free them (and the tracked session /
// task state) when the owning environment is removed.
export function cleanupEnvironmentSetupState(
  context: Pick<CommandContext, "runtime">,
  environmentId: string,
): void {
  context.runtime.terminals.deleteRetainedOutput(setupTerminalSessionId(environmentId));
  context.runtime.environments.forgetSetupState(environmentId);
}

export function buildSetupTerminalCommand(commands: string[], finalShellCommand: string): string {
  // Keep cd/export across steps, but catch even an explicit exit in the
  // subshell. Capture $? before the first printf changes it. Each step is
  // parsed only when it runs (`eval`), so a syntax error in one step fails
  // that step, after its marker, instead of stopping the shell before any
  // marker can name it.
  const combinedCommand = commands
    .map(
      (command, index) =>
        `{ printf '\\033]9999;setup_step=${index + 1}\\007'\neval ${quoteShell(command)}\n}`,
    )
    .join(" && ");
  return `(${combinedCommand}) && ${SETUP_DONE_PRINTF_CMD} || { printf '\\033]9999;setup_exit=%s\\007' "$?"; ${SETUP_FAILED_PRINTF_CMD}; }; exec ${finalShellCommand}`;
}

/**
 * The `bash -c` script a container setup terminal runs: record the shell under
 * its token (`CONTAINER_TERMINAL_PID_RECORD_COMMAND`), then exec a login zsh
 * running the setup in the same process.
 */
export function containerSetupShellCommand(setupCommand: string): string {
  return [CONTAINER_TERMINAL_PID_RECORD_COMMAND, `exec zsh -lc ${quoteShell(setupCommand)}`].join(
    "\n",
  );
}

export function formatSetupTerminalIntro(
  environment: Environment,
  commands: string[],
  notices: readonly string[] = [],
): string {
  const target =
    environment.environmentType === "local"
      ? (environment.worktreePath ?? environment.id)
      : (environment.containerId ?? environment.id);
  const lines = [
    "\r\n",
    "[orkestrator] Starting environment setup",
    `[orkestrator] Environment: ${environment.name} (${environment.id})`,
    `[orkestrator] Target: ${target}`,
    "[orkestrator] Command:",
    ...commands.map((command) => `  ${command}`),
    ...notices,
    "",
  ];
  return lines.join("\r\n");
}

export function formatSetupPreparationIntro(environment: Environment): string {
  const target =
    environment.environmentType === "local"
      ? (environment.worktreePath ?? environment.id)
      : (environment.containerId ?? environment.id);
  return [
    "\r\n",
    "[orkestrator] Preparing workspace",
    `[orkestrator] Environment: ${environment.name} (${environment.id})`,
    `[orkestrator] Target: ${target}`,
    "[orkestrator] Cloning the repository and recording the environment creation commit.",
    "[orkestrator] Setup commands run once this finishes.",
    "",
  ].join("\r\n");
}

/**
 * The setup terminal of a local environment with no setup commands, opened
 * only to show what the worktree's creation refused to copy or left to Git.
 */
export function formatSetupNoticeIntro(
  environment: Environment,
  notices: readonly string[],
): string {
  return [
    "\r\n",
    "[orkestrator] No setup commands to run",
    `[orkestrator] Environment: ${environment.name} (${environment.id})`,
    `[orkestrator] Target: ${environment.worktreePath ?? environment.id}`,
    ...notices,
    "",
  ].join("\r\n");
}

/**
 * What a local worktree's creation has to say about project files (refused
 * Environment Files matches, listed files left to Git) is normally shown by
 * its setup terminal (`spawnSetupTerminal`). With no setup commands there is
 * no such terminal, so they go to the preparation session when one is open,
 * or to a setup session opened for them; setup completion then closes it.
 * Taking them here also frees the pending entry.
 */
export async function showWorktreeFileNoticesWithoutSetup(
  environment: Environment,
  context: CommandContext,
  preparationSessionId: string | undefined,
): Promise<void> {
  if (environment.environmentType !== "local") return;
  const notices = takeWorktreeFileNotices(environment.id);
  if (notices.length === 0) return;
  if (preparationSessionId) {
    context.runtime.terminals.emitOutput(
      preparationSessionId,
      `${notices.join("\r\n")}\r\n`,
      context.emit,
    );
    return;
  }
  beginSetupPreparationSession(environment, context, formatSetupNoticeIntro(environment, notices));
  await publishSetupTab(environment.id, context);
}

/** Terminal output is rendered by xterm.js, which needs CRLF rather than bare LF. */
export function toTerminalText(output: string): string {
  return output.replace(/\r?\n/g, "\r\n");
}

/**
 * A new setup attempt starts with nobody owning its terminal's size. Attempts
 * share one session id, and one that failed before its shell ran had no PTY
 * whose cleanup forgets the owner, so its window would keep refusing the sizes
 * of the window that shows the retry.
 *
 * The size itself stays, for the shell to start with until any window sends
 * another: a window that stays open across the retry may not send its size
 * again, and its last size is closer than 80 by 24.
 */
function disownSetupTerminalSize(sessionId: string, terminals: TerminalRuntime): void {
  if (!terminals.hasProcess(sessionId)) terminals.sizeOwnership.forget(sessionId);
}

/**
 * Opens the setup terminal session *before* the workspace preparation exec runs.
 *
 * Preparation performs the clone, so it can take minutes; without this the user
 * watches a blank panel until it finishes, because the setup terminal used to be
 * created only afterwards.
 */
export function beginSetupPreparationSession(
  environment: Environment,
  context: CommandContext,
  intro: string = formatSetupPreparationIntro(environment),
): string {
  const sessionId = setupTerminalSessionId(environment.id);
  const terminals = context.runtime.terminals;
  disownSetupTerminalSize(sessionId, terminals);
  terminals.resetOutput(sessionId);
  terminals.history.configure({
    sessionId,
    dataDir: context.storage.getDataDir(),
    stableIdentity: `setup\0${environment.id}`,
    cols: 80,
    rows: 24,
    environmentId: environment.id,
    tabId: "setup",
    generation: terminals.outputGeneration(sessionId) ?? 1,
  });
  context.runtime.environments.recordSetupSession({
    environmentId: environment.id,
    sessionId,
    running: true,
    startedAt: new Date().toISOString(),
  });
  logSetupTerminal("setup.preparing", {
    environmentId: environment.id,
    environmentType: environment.environmentType,
    sessionId,
  });
  terminals.emitOutput(sessionId, intro, context.emit);
  context.emit(environmentSetupStartedEvent, {
    environment_id: environment.id,
    session_id: sessionId,
    environment: toClientEnvironment(environment),
  });
  return sessionId;
}

export async function spawnSetupTerminal(
  environment: Environment,
  commands: string[],
  context: CommandContext,
  options: { continuesPreparationSession?: boolean; notices?: readonly string[] } = {},
): Promise<{
  sessionId: string;
  completion: Promise<boolean>;
  failureReason: () => SetupFailureReason | undefined;
  failedCommand: () => FailedSetupCommand | undefined;
}> {
  const sessionId = setupTerminalSessionId(environment.id);
  const tracker = createSetupCompletionTracker(
    environment.environmentType === "local" ? commands : undefined,
  );
  logSetupTerminal("setup.session-creating", {
    environmentId: environment.id,
    environmentType: environment.environmentType,
    sessionId,
    commandCount: commands.length,
    worktreePath: environment.worktreePath ?? null,
    containerId: environment.containerId ?? null,
  });

  const terminals = context.runtime.terminals;
  // A failed run leaves its terminal open at a shell prompt. A retry must start
  // a new one: the old terminal would run nothing and never report completion.
  try {
    if (await retireFinishedSetupTerminal(sessionId, terminals)) {
      logSetupTerminal("setup.pty-retired", { sessionId });
    }
  } catch (error) {
    if (error instanceof SetupTerminalStillRunningError) {
      logSetupTerminal("setup.pty-retire-failed", { sessionId });
    }
    throw error;
  }
  const existingSession = options.continuesPreparationSession
    ? context.runtime.environments.setupSession(environment.id)
    : undefined;
  // A retry starts a clean buffer; a run that already streamed its preparation
  // output into this session keeps it, so the clone log stays visible.
  if (!existingSession) {
    disownSetupTerminalSize(sessionId, terminals);
    terminals.resetOutput(sessionId);
  }
  context.runtime.environments.recordSetupSession({
    environmentId: environment.id,
    sessionId,
    running: true,
    startedAt: existingSession?.startedAt ?? new Date().toISOString(),
  });
  terminals.history.configure({
    sessionId,
    dataDir: context.storage.getDataDir(),
    stableIdentity: `setup\0${environment.id}`,
    cols: 80,
    rows: 24,
    environmentId: environment.id,
    tabId: "setup",
    generation: terminals.outputGeneration(sessionId) ?? 1,
  });

  const introNotices: string[] = [];
  if (environment.environmentType === "local") {
    if (!environment.worktreePath)
      throw new Error(`Local environment worktree is not available: ${environment.id}`);
    if (!(await pathExists(environment.worktreePath))) {
      throw new Error(`Local environment worktree does not exist: ${environment.worktreePath}`);
    }
    const shellPath = resolveLocalShellPath();
    const setupCommand = buildSetupTerminalCommand(commands, `${quoteShell(shellPath)} -l`);
    const isolation = await localEnvironmentIsolationEnv(environment, context.storage);
    const setupEnvironment = withEnvironmentIsolation(envWithManagedBinaries(context), isolation);
    introNotices.push(formatEnvironmentIsolationNotice(isolation));
    // Held in memory from the worktree's creation and shown once.
    introNotices.push(...takeWorktreeFileNotices(environment.id));
    terminals.rememberSession(sessionId, {
      kind: "local",
      environmentId: environment.id,
      cols: 80,
      rows: 24,
    });
    // Use an interactive login shell (-i) so PATH entries that tool installers
    // (bun, nvm, etc.) append to ~/.bashrc are available. The standard Debian
    // ~/.bashrc returns early for non-interactive shells (case $- in *i*)),
    // so a plain `-lc` login shell never sees those exports and `bun` etc. are
    // "command not found". This mirrors what fix-path.ts does when recovering
    // the login-shell PATH.
    const lowered = lowPriorityCommand(shellPath, ["-ilc", setupCommand]);
    spawnTerminalProcess(
      sessionId,
      lowered.command,
      lowered.args,
      {
        cwd: environment.worktreePath,
        cols: 80,
        rows: 24,
        env: setupEnvironment,
      },
      context,
      { onData: tracker.onData, onExit: tracker.onExit },
    );
  } else {
    if (!environment.containerId)
      throw new Error(`Environment has no container: ${environment.id}`);
    if (!(await isContainerRunning(environment.containerId))) {
      throw new Error(`Container is not running: ${environment.containerId}`);
    }
    // Shown before the setup's own "Setting up environment files" step, which
    // would otherwise just not mention a file the backend refused to copy.
    introNotices.push(
      ...formatProjectSeedRefusals(await readProjectSeedRefusals(environment.containerId)),
      ...(options.notices ?? []),
    );
    // Docker keeps an exec running after its client is gone, so the shell is
    // marked with a per-PTY token and records its PID the way a container
    // terminal's does (`containers/terminal-shell.ts`): a retry or a close then
    // ends the shell and its setup processes in the container as well. bash
    // records `$$` and execs zsh in place, so the recorded PID is the shell
    // that runs the setup and then stays at the prompt.
    const token = newContainerTerminalToken();
    const setupCommand = buildSetupTerminalCommand(commands, "zsh -l");
    spawnTerminalProcess(
      sessionId,
      "docker",
      [
        "exec",
        "-it",
        "--env",
        `${CONTAINER_TERMINAL_SESSION_ENV}=${token}`,
        environment.containerId,
        "bash",
        "-c",
        containerSetupShellCommand(setupCommand),
      ],
      { cols: 80, rows: 24 },
      context,
      { onData: tracker.onData, onExit: tracker.onExit },
    );
    terminals.recordContainerShell(sessionId, { containerId: environment.containerId, token });
  }

  terminals.emitOutput(
    sessionId,
    formatSetupTerminalIntro(environment, commands, introNotices) + SETUP_INTRO_END_OSC_SEQUENCE,
    context.emit,
  );
  logSetupTerminal("setup.intro-emitted", {
    environmentId: environment.id,
    sessionId,
    bufferChars: terminals.outputLength(sessionId),
  });

  context.emit(environmentSetupStartedEvent, {
    environment_id: environment.id,
    session_id: sessionId,
    environment: toClientEnvironment(environment),
  });

  return {
    sessionId,
    completion: tracker.completion,
    failureReason: tracker.failureReason,
    failedCommand: tracker.failedCommand,
  };
}

export async function completeEnvironmentSetup(
  environment: Environment,
  context: CommandContext,
): Promise<Environment> {
  if (!environment.createdFromCommit) {
    throw new Error(
      `Environment creation commit was not captured before setup completed: ${environment.id}`,
    );
  }
  let updated = await context.storage.updateEnvironment(environment.id, {
    setupScriptsComplete: true,
    setupPhase: "ready",
    setupOverride: false,
    setupCompletedAt: new Date().toISOString(),
  });
  // Bind the completion to the runtime and workspace it describes, so a later
  // replacement cannot inherit it.
  updated = await recordSetupCompletion(updated, context).catch(() => updated);
  if (updated.pendingAgentLaunch && context.nativeAgents) {
    await context.nativeAgents.reconcileInitialLaunch(updated.id).catch(() => {
      // The service persists a sanitized retryable launch error. Setup itself
      // succeeded and must not be rolled back because an agent bridge was
      // temporarily unavailable.
    });
    updated = (await context.storage.getEnvironment(updated.id)) ?? updated;
  }
  const session = context.runtime.environments.setupSession(environment.id);
  logSetupTerminal("setup.completed", {
    environmentId: environment.id,
    sessionId: session?.sessionId ?? null,
    bufferChars: session?.sessionId ? context.runtime.terminals.outputLength(session.sessionId) : 0,
  });
  if (session) {
    context.runtime.environments.recordSetupSession({
      ...session,
      running: false,
      completedAt: new Date().toISOString(),
      success: true,
    });
  }
  context.emit(environmentSetupCompleteEvent, {
    environment_id: environment.id,
    success: true,
    environment: toClientEnvironment(updated),
  });
  return updated;
}

export function clearPendingAgentLaunchUpdates(): Partial<Environment> {
  return {
    pendingAgentLaunch: false,
    initialAgentPlatform: undefined,
    initialAgentModel: undefined,
    initialReasoningEffort: undefined,
    initialFastMode: undefined,
    initialConversationMode: undefined,
    initialPromptAttachments: undefined,
  };
}

export async function failEnvironmentSetup(
  environmentId: string,
  error: unknown,
  context: CommandContext,
  failed?: FailedSetupCommand,
): Promise<void> {
  const lifecycleError = environmentLifecycleErrorMessage(error);
  const message =
    error instanceof CommandFailedError
      ? lifecycleError
      : error instanceof Error
        ? error.message
        : String(error);
  const session = context.runtime.environments.setupSession(environmentId);
  // Every failed attempt ends its setup output with one summary line. The
  // failed-setup view shows output only up to it, so a login shell that keeps
  // printing afterwards cannot push the diagnostic out of view.
  if (session) {
    const command = failed ? terminalSummaryText(failed.command) : "";
    context.runtime.terminals.emitOutput(
      session.sessionId,
      failed
        ? `\r\n[orkestrator] ${failed.label} failed with exit code ${failed.exitCode}${command ? ` — ${command}` : ""}\r\n`
        : `\r\n[orkestrator] Setup failed: ${terminalSummaryText(message) || "unknown error"}\r\n`,
      context.emit,
    );
  }
  const preparation =
    lifecycleError === ENVIRONMENT_LIFECYCLE_ERROR_MESSAGES.gitHubAccess &&
    error instanceof Error &&
    error.cause instanceof CommandFailedError
      ? error.cause
      : null;
  logSetupTerminal("setup.failed", {
    ...(preparation
      ? {
          command: preparation.stdout.includes("Checking out branch:")
            ? "git checkout"
            : preparation.stdout.includes("Cloning...")
              ? "git clone"
              : "workspace-setup.sh --prepare-only",
          exitCode: preparation.exitCode,
          reason: "auth-failed",
        }
      : {}),
    ...(failed ? { command: failed.label, exitCode: failed.exitCode } : {}),
    environmentId,
    sessionId: session?.sessionId ?? null,
    error: formatLogError(error),
    bufferChars: session?.sessionId ? context.runtime.terminals.outputLength(session.sessionId) : 0,
  });
  if (session) {
    context.runtime.environments.recordSetupSession({
      ...session,
      running: false,
      completedAt: new Date().toISOString(),
      success: false,
      error: message,
    });
  }
  // A post-setup agent launch can no longer be honoured: the workspace never
  // became ready. Clearing the durable intent here is what stops it outliving
  // this attempt — the renderer only clears it once an agent tab exists, so a
  // failed setup would otherwise leave the flag set forever and auto-dispatch
  // the original prompt whenever the environment is next started.
  let updated: Environment | undefined;
  try {
    updated = await context.storage.updateEnvironment(environmentId, {
      status: "error",
      setupPhase: "failed",
      setupCompletedAt: new Date().toISOString(),
      lifecycleError,
      ...clearPendingAgentLaunchUpdates(),
    });
  } catch (clearError) {
    log.warn("setup.clear-launch-failed", { environmentId, error: formatLogError(clearError) });
  }
  context.emit(environmentSetupCompleteEvent, {
    environment_id: environmentId,
    success: false,
    error: message,
    ...(updated ? { environment: toClientEnvironment(updated) } : {}),
  });
}

/** One redacted line of text, without control characters, for a setup summary. */
function terminalSummaryText(text: string): string {
  const firstLine = text.split(/\r?\n/, 1)[0] ?? "";
  return redactSecrets(firstLine)
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .trim()
    .slice(0, 512);
}

/**
 * A retry that fails before opening its terminal still marks the setup output
 * as a new attempt. Without the line, the failed-setup view would show the
 * previous attempt's output and exit code as if it described this failure.
 */
function recordSetupFailureBeforeAttempt(
  environmentId: string,
  message: string,
  context: CommandContext,
): void {
  const terminals = context.runtime.terminals;
  const sessionId = setupTerminalSessionId(environmentId);
  terminals.history.configure({
    sessionId,
    dataDir: context.storage.getDataDir(),
    stableIdentity: `setup\0${environmentId}`,
    cols: 80,
    rows: 24,
    environmentId,
    tabId: "setup",
    generation: terminals.outputGeneration(sessionId) ?? 1,
  });
  terminals.emitOutput(
    sessionId,
    `\r\n${SETUP_FAILED_BEFORE_ATTEMPT_PREFIX} ${terminalSummaryText(message) || "unknown error"}\r\n`,
    context.emit,
  );
  if (!terminals.hasProcess(sessionId)) {
    void terminals.history.complete(sessionId).catch(() => undefined);
  }
}

/** The line a setup attempt that never reached its commands leaves in the setup output. */
export const SETUP_FAILED_BEFORE_ATTEMPT_PREFIX =
  "[orkestrator] Setup failed before any command ran:";

export async function failEnvironmentSetupBeforeAttempt(
  environmentId: string,
  error: unknown,
  context: CommandContext,
): Promise<void> {
  const message = error instanceof Error ? error.message : String(error);
  const lifecycleError = environmentLifecycleErrorMessage(error);
  try {
    recordSetupFailureBeforeAttempt(
      environmentId,
      lifecycleError !== ENVIRONMENT_LIFECYCLE_ERROR_MESSAGES.unknown ? lifecycleError : message,
      context,
    );
  } catch (recordError) {
    log.warn("setup.record-failure-failed", { environmentId, error: formatLogError(recordError) });
  }
  let updated: Environment | undefined;
  try {
    // No setup session or PTY was published, so this is a retryable preparation
    // failure rather than proof that the running workspace is unusable. Keep
    // both the environment status and the durable initial-agent launch intent.
    updated = await context.storage.updateEnvironment(environmentId, {
      setupPhase: "failed",
      setupCompletedAt: new Date().toISOString(),
      lifecycleError,
    });
  } catch (updateError) {
    log.warn("setup.record-failure-failed", { environmentId, error: formatLogError(updateError) });
  }
  context.emit(environmentSetupCompleteEvent, {
    environment_id: environmentId,
    success: false,
    error: message,
    ...(updated ? { environment: toClientEnvironment(updated) } : {}),
  });
}

export interface EnvironmentSetupStartOptions {
  /**
   * The hash of the `setupLocal` commands the user just approved for this run
   * (`approve_environment_setup`). Admits exactly those commands, once.
   */
  approvedSetupHash?: string;
}

/** A layout write that fails costs the view of setup, never setup itself. */
async function publishSetupTab(environmentId: string, context: CommandContext): Promise<void> {
  try {
    await context.storage.ensureSetupTab(environmentId);
  } catch (error) {
    log.warn("setup.tab-publish-failed", { environmentId, error: formatLogError(error) });
  }
}

export async function startEnvironmentSetupOnce(
  environment: Environment,
  context: CommandContext,
  options: EnvironmentSetupStartOptions = {},
): Promise<EnvironmentSetupStartResult> {
  assertEnvironmentNotDraining(context.runtime.environments, environment.id);
  if (environment.containerId) assertContainerNotDraining(environment.containerId);
  const current = (await context.storage.getEnvironment(environment.id)) ?? environment;
  if (isProjectHomeEnvironment(current)) {
    // Setup scripts provision disposable workspaces; the user's checkout is
    // already provisioned and must not have them run against it.
    const ready =
      current.setupScriptsComplete && current.setupPhase === "ready"
        ? current
        : await context.storage.updateEnvironment(current.id, {
            setupScriptsComplete: true,
            setupPhase: "ready",
          });
    return { setupStarted: false, environment: ready };
  }
  if (isEnvironmentSetupSettled(current) && setupCompletionBelongsToRuntime(current)) {
    logSetupTerminal("setup.already-complete", {
      environmentId: current.id,
      environmentType: current.environmentType,
    });
    return {
      setupStarted: false,
      environment: current,
    };
  }

  // Preparation clones the repository, so the session is opened before it starts
  // and its output streamed there. Nothing else can move that session out of
  // "running" until a PTY exists, so every failure between here and the spawn has
  // to close it explicitly or it reports a setup that is running forever.
  const setupSessionId = setupTerminalSessionId(current.id);
  const running = await context.storage.updateEnvironment(current.id, {
    // A setup-script failure marks the environment error even though its
    // container/worktree remains usable. Retrying re-enters the normal running
    // lifecycle so a later successful setup satisfies agent readiness.
    status: "running",
    setupScriptsComplete: false,
    setupPhase: "running",
    setupOverride: false,
    setupApprovalRequired: false,
    setupSessionId,
    setupStartedAt: new Date().toISOString(),
    setupCompletedAt: undefined,
    lifecycleError: null,
  });
  const preparationSessionId = running.createdFromCommit
    ? undefined
    : beginSetupPreparationSession(running, context);
  // Preparation streams to the setup terminal, so it needs its tab now. Without
  // preparation the tab waits for commands: nothing to run means no tab at all.
  if (preparationSessionId) await publishSetupTab(running.id, context);
  try {
    return await startEnvironmentSetupAfterPreparation(
      running,
      context,
      preparationSessionId,
      options,
    );
  } catch (error) {
    // Both a preparation continuation and a retry with an existing baseline can
    // publish a logical setup session before the PTY is available. Any startup
    // failure after that point must close the session; otherwise
    // get_terminal_session keeps reporting an attachable terminal that has no
    // process behind it. Avoid manufacturing a failure session for errors that
    // happened before an attempt published one.
    if (context.runtime.environments.setupSession(running.id)?.running) {
      await failEnvironmentSetup(running.id, error, context);
    } else {
      await failEnvironmentSetupBeforeAttempt(running.id, error, context);
    }
    throw error;
  }
}

export async function startEnvironmentSetupAfterPreparation(
  environment: Environment,
  context: CommandContext,
  preparationSessionId: string | undefined,
  options: EnvironmentSetupStartOptions = {},
): Promise<EnvironmentSetupStartResult> {
  const current = await prepareEnvironmentForSetup(environment, context, (chunk) => {
    if (preparationSessionId && chunk) {
      context.runtime.terminals.emitOutput(
        preparationSessionId,
        toTerminalText(chunk),
        context.emit,
      );
    }
  });

  const commands = await readEnvironmentSetupCommands(current);
  if (commands.length === 0) {
    logSetupTerminal("setup.no-commands", {
      environmentId: current.id,
      environmentType: current.environmentType,
      worktreePath: current.worktreePath ?? null,
      containerId: current.containerId ?? null,
    });
    await showWorktreeFileNoticesWithoutSetup(current, context, preparationSessionId);
    const updated = await completeEnvironmentSetup(current, context);
    return {
      setupStarted: false,
      environment: updated,
    };
  }

  const existingTask = context.runtime.environments.setupTask(current.id);
  const existingSession = context.runtime.environments.setupSession(current.id);
  if (existingTask && existingSession) {
    logSetupTerminal("setup.already-running", {
      environmentId: current.id,
      sessionId: existingSession.sessionId,
      terminalRunning: context.runtime.terminals.hasProcess(existingSession.sessionId),
      bufferChars: context.runtime.terminals.outputLength(existingSession.sessionId),
    });
    return {
      setupStarted: true,
      setupSessionId: existingSession.sessionId,
      environment: current,
    };
  }

  // A local environment's commands come from its own branch and run on the
  // host, so they run unasked only when this machine already trusts them.
  if (current.environmentType === "local") {
    const trust = await evaluateEnvironmentSetupTrust(
      current,
      commands,
      context,
      options.approvedSetupHash,
    );
    if (!trust.trusted) {
      logSetupTerminal("setup.held-for-approval", {
        environmentId: current.id,
      });
      if (preparationSessionId) {
        context.runtime.terminals.emitOutput(
          preparationSessionId,
          `\r\n[orkestrator] ${SETUP_APPROVAL_MESSAGE}\r\n`,
          context.emit,
        );
      }
      return {
        setupStarted: false,
        environment: await holdEnvironmentSetupForApproval(current, trust.hash, context),
      };
    }
  }

  // The clone exists and nothing has copied into it yet, whether this is the
  // first setup, a retry or a rebuilt container.
  const notices =
    current.environmentType === "containerized" && current.containerId
      ? await leaveListedContainerFilesToGit(current.id, current.containerId)
      : [];
  await publishSetupTab(current.id, context);
  const { sessionId, completion, failureReason, failedCommand } = await spawnSetupTerminal(
    current,
    commands,
    context,
    {
      continuesPreparationSession: preparationSessionId !== undefined,
      notices,
    },
  );
  const task = context.runtime.environments.trackSetupTask(
    current.id,
    completion
      .then(async (success) => {
        if (!success) {
          throw setupScriptFailedError(failureReason());
        }
        return completeEnvironmentSetup(current, context);
      })
      .catch(async (error) => {
        await failEnvironmentSetup(current.id, error, context, failedCommand());
        throw error;
      }),
  );
  void task.catch(() => undefined);

  return {
    setupStarted: true,
    setupSessionId: sessionId,
    environment: current,
  };
}

async function leaveListedContainerFilesToGit(
  environmentId: string,
  containerId: string,
): Promise<string[]> {
  const decision = await leaveContainerFilesToGit(containerId, stagedProjectFileTarget);
  if (decision.error) {
    log.warn("project-files.git-unavailable", { environmentId, error: decision.error });
  }
  logListedFileDecision(environmentId, decision);
  return formatListedFileDecision(decision);
}

/** Counts only: the setup log names the files. */
function logListedFileDecision(
  environmentId: string,
  {
    leftToGit,
    userVersion,
    untracked,
    unknown,
    filtered = [],
    notDropped = [],
  }: ListedFileDecision & Partial<Pick<ContainerFileDecision, "filtered" | "notDropped">>,
): void {
  const decided = [leftToGit, userVersion, untracked, unknown, filtered, notDropped];
  if (decided.every(({ length }) => length === 0)) return;
  log.info("project-files.decided", {
    environmentId,
    leftToGit: leftToGit.length,
    userVersion: userVersion.length,
    untracked: untracked.length,
    unknown: unknown.length,
    filtered: filtered.length,
    notDropped: notDropped.length,
  });
}

export function startEnvironmentSetup(
  environment: Environment,
  context: CommandContext,
  options: EnvironmentSetupStartOptions = {},
): Promise<EnvironmentSetupStartResult> {
  return context.runtime.environments.joinSetupStart(environment.id, () =>
    startEnvironmentSetupOnce(environment, context, options),
  );
}

type DelegationCommandRunner = (
  command: string,
  args: string[],
  options?: { timeoutMs?: number },
) => Promise<{ stdout: string; stderr: string }>;

export async function reconcileContainerDelegationBase(
  environment: Pick<Environment, "branch" | "delegationBaseCommit">,
  containerId: string,
  execute: DelegationCommandRunner = runCommand,
): Promise<void> {
  const commit = environment.delegationBaseCommit;
  if (!commit) return;
  await execute(
    "docker",
    ["exec", containerId, "git", "-C", "/workspace", "cat-file", "-e", `${commit}^{commit}`],
    { timeoutMs: 30_000 },
  ).catch(() => {
    throw new Error(
      "The delegated commit is unavailable in the container clone; publish it to the remote or use a local worker",
    );
  });
  const currentHead = (
    await execute("docker", ["exec", containerId, "git", "-C", "/workspace", "rev-parse", "HEAD"], {
      timeoutMs: 30_000,
    })
  ).stdout.trim();
  const currentBranch = (
    await execute(
      "docker",
      ["exec", containerId, "git", "-C", "/workspace", "branch", "--show-current"],
      { timeoutMs: 30_000 },
    )
  ).stdout.trim();
  if (currentHead === commit && currentBranch === environment.branch) return;

  const dirty = (
    await retryGitWithoutFsmonitorOnTimeout(["status", "--porcelain"], (args) =>
      execute("docker", ["exec", containerId, "git", "-C", "/workspace", ...args], {
        timeoutMs: 30_000,
      }),
    )
  ).stdout.trim();
  if (dirty) {
    throw new Error(
      "Cannot reconcile the delegated base commit because the worker checkout has changes",
    );
  }
  if (currentBranch !== environment.branch) {
    const branchExists = await execute(
      "docker",
      [
        "exec",
        containerId,
        "git",
        "-C",
        "/workspace",
        "show-ref",
        "--verify",
        "--quiet",
        `refs/heads/${environment.branch}`,
      ],
      { timeoutMs: 30_000 },
    ).then(
      () => true,
      () => false,
    );
    await execute(
      "docker",
      [
        "exec",
        containerId,
        "git",
        "-C",
        "/workspace",
        "switch",
        ...(branchExists ? [] : ["-c"]),
        environment.branch,
        ...(branchExists ? [] : [commit]),
      ],
      { timeoutMs: 30_000 },
    );
  }
  await execute(
    "docker",
    ["exec", containerId, "git", "-C", "/workspace", "reset", "--hard", commit],
    { timeoutMs: 30_000 },
  );
}

export async function reconcilePreparedContainerDelegation(
  environment: Environment,
  context: CommandContext,
  reconcile: typeof reconcileContainerDelegationBase = reconcileContainerDelegationBase,
): Promise<Environment> {
  if (
    environment.environmentType !== "containerized" ||
    !environment.containerId ||
    !environment.delegationBaseCommit ||
    environment.createdFromCommit === environment.delegationBaseCommit
  ) {
    return environment;
  }
  await reconcile(environment, environment.containerId);
  return context.storage.updateEnvironment(environment.id, {
    createdFromCommit: environment.delegationBaseCommit,
  });
}

export async function prepareEnvironmentForSetup(
  environment: Environment,
  context: CommandContext,
  onPrepareOutput?: (chunk: string) => void,
  prepare: typeof ensureCreatedFromCommitBeforeSetup = ensureCreatedFromCommitBeforeSetup,
  reconcile: typeof reconcilePreparedContainerDelegation = reconcilePreparedContainerDelegation,
  ensureReady: typeof ensureCurrentBootReady = ensureCurrentBootReady,
): Promise<Environment> {
  // Immediately before repository work runs in the container: if Docker
  // restarted it since the start was admitted, wait for the new boot.
  if (environment.environmentType === "containerized" && environment.containerId) {
    await ensureReady(environment.containerId);
  }
  const prepared = await prepare(environment, context, onPrepareOutput);
  // Container preparation owns the initial clone. Reconcile an explicit
  // delegation base only after that clone exists, but before project setup
  // scripts run against it.
  return reconcile(prepared, context);
}

async function verifyRuntimeStorage(
  environment: Environment,
  context: CommandContext,
): Promise<void> {
  const parsed = parseContainerLifecycle(environment.containerLifecycle);
  if (!parsed.supported || parsed.record.storage.format !== "volume-v1") return;
  const imageId = currentRuntimeIdentity(environment, context)?.imageId;
  if (!imageId) return;
  const verified = await verifyStorageSet(context, imageId, environment.id, parsed.record.storage);
  if (!verified.ok) {
    throw new ContainerLifecycleError("needs-attention", storageHelperFailureMessage(verified));
  }
}

async function discardPersistentStorage(
  context: CommandContext,
  environmentId: string,
  operationId: string,
): Promise<ContainerStorageIdentity | undefined> {
  const environment = await context.storage.getEnvironment(environmentId);
  const parsed = parseContainerLifecycle(environment?.containerLifecycle);
  if (!environment || !parsed.supported || parsed.record.storage.format !== "volume-v1") {
    return undefined;
  }
  const storage = parsed.record.storage;
  const kept = await removeStorageVolumes(context, environmentId, storage);
  if (kept && kept.length > 0) {
    await context.storage.updateEnvironment(environmentId, {
      containerLifecycle: {
        ...parsed.record,
        revision: parsed.record.revision + 1,
        retainedStorage: [
          ...(parsed.record.retainedStorage ?? []),
          {
            storageSetId: storage.storageSetId ?? "unknown",
            workspaceGeneration: storage.workspaceGeneration,
            volumes: kept,
            retainedAt: new Date().toISOString(),
            reason: "workspace-reset",
            operationId,
          },
        ],
      },
    });
  }
  return { format: "legacy-layer", workspaceGeneration: storage.workspaceGeneration + 1 };
}

/**
 * Chooses and prepares the storage a new runtime mounts. An environment whose
 * lifecycle already names a persistent storage set keeps it (verified before
 * it is mounted read-write). One without — a new environment, or one whose
 * legacy runtime was discarded — gets persistent volumes when the image and
 * daemon support them. Planned volume names are persisted before any volume
 * is created so an interrupted attempt adopts exactly those volumes.
 */
async function prepareRuntimeStorage(
  environment: Environment,
  context: CommandContext,
  operationId: string,
  imageId: string | undefined,
): Promise<ContainerStorageIdentity | undefined> {
  const current = (await context.storage.getEnvironment(environment.id)) ?? environment;
  const parsed = parseContainerLifecycle(current.containerLifecycle);
  if (!parsed.supported) return undefined;
  let storage = parsed.record.storage;
  if (storage.format !== "volume-v1") {
    if (!imageId) return undefined;
    const decision = selectStorageFormat(
      await imageCapabilities(imageId, context),
      await detectDockerTopology(),
    );
    if (decision.format !== "volume-v1") return undefined;
    storage = planStorageSet(
      environment.id,
      dockerOwnerNamespace(context.storage.getDataDir()),
      storage.workspaceGeneration,
    );
    await advanceContainerOperation(context, environment.id, operationId, {
      phase: "allocating-storage",
      storage,
    });
  }
  if (!imageId) {
    throw new ContainerLifecycleError(
      "capability-unavailable",
      "The environment image could not be identified, so its persistent storage cannot be checked.",
    );
  }
  await ensureStorageVolumes(context, environment.id, storage);
  const initialized = await initializeStorageSet(context, imageId, environment.id, storage);
  if (!initialized.ok) {
    throw new ContainerLifecycleError("needs-attention", storageHelperFailureMessage(initialized));
  }
  return storage;
}

/**
 * Whether the environment's recorded setup completion describes its current
 * runtime and workspace (see `setupCompletionIsCurrent`).
 */
export function setupCompletionBelongsToRuntime(environment: Environment): boolean {
  if (environment.environmentType !== "containerized") return true;
  const parsed = parseContainerLifecycle(environment.containerLifecycle);
  return parsed.supported ? setupCompletionIsCurrent(parsed.record) : true;
}

async function recordSetupCompletion(
  environment: Environment,
  context: CommandContext,
): Promise<Environment> {
  if (environment.environmentType !== "containerized" || !environment.containerLifecycle) {
    return environment;
  }
  const parsed = parseContainerLifecycle(environment.containerLifecycle);
  if (!parsed.supported) return environment;
  const record = parsed.record;
  return context.storage.updateEnvironment(environment.id, {
    containerLifecycle: {
      ...record,
      revision: record.revision + 1,
      setup: {
        runtimeGeneration: record.runtime?.runtimeGeneration ?? record.lastRuntimeGeneration,
        workspaceGeneration: record.storage.workspaceGeneration,
        completedAt: new Date().toISOString(),
      },
    },
  });
}

/**
 * Resolves the configured image tag once, at admission, to its immutable id.
 * The id is persisted with the operation and used for the create, so a tag
 * moved mid-operation cannot change what the candidate runs. A missing image
 * fails here with the image-unavailable classification; an answer that cannot
 * be read leaves the create to refuse, since it cannot check the image.
 */
export async function resolveOperationImage(
  context: Pick<CommandContext, "dockerImage">,
): Promise<{ imageRef: string; imageId?: string; registryDigest?: string }> {
  const imageRef = configuredImageRef(context);
  const resolved = await resolveDockerImage(imageRef);
  if (resolved.kind === "missing") {
    throw new Error(`No such image: ${imageRef}`);
  }
  if (resolved.kind !== "present") return { imageRef };
  return {
    imageRef,
    imageId: resolved.imageId,
    ...(resolved.registryDigest ? { registryDigest: resolved.registryDigest } : {}),
  };
}

/** A started runtime, with the labels its start read for the steps after it. */
type StartedContainerRuntime = {
  containerId: string;
  replayed: false;
  labels?: ContainerStartLabels;
};

/**
 * Creates (when needed) and starts an environment's container as one durable
 * lifecycle operation. Each phase is persisted before its Docker effect, the
 * create is labelled with the operation id, and the container id is committed
 * together with its runtime identity.
 */
function startContainerRuntime(
  environment: Environment,
  context: CommandContext,
  identity: ContainerMutationIdentity,
): Promise<StartedContainerRuntime | { replayed: true }> {
  // A missing default image is downloaded first, outside admission.
  const imageReady = environment.containerId ? Promise.resolve() : ensureEnvironmentImage(context);
  // A bounded number of starts run at once across environments.
  return imageReady.then(async () => {
    context.runtime.environments.assertNotDeleting(environment.id);
    const current = await context.storage.getEnvironment(environment.id);
    if (!current) throw new Error(`Environment not found: ${environment.id}`);
    assertEnvironmentDeletionNotRequested(current, environment.id);
    context.runtime.environments.assertNotDeleting(environment.id);
    return withContainerAdmission("start", () =>
      startContainerRuntimeAdmitted(current, context, identity),
    );
  });
}

async function startContainerRuntimeAdmitted(
  environment: Environment,
  context: CommandContext,
  identity: ContainerMutationIdentity,
): Promise<StartedContainerRuntime | { replayed: true }> {
  // Authorize before admission: a refused request records nothing. A
  // container this operation creates carries this registry's labels by
  // construction, so only an existing one is verified.
  if (environment.containerId) await assertDockerContainerOwned(environment.containerId, context);
  const admission = await beginContainerOperation(
    context,
    environment.id,
    environment.containerId ? "start" : "create",
    { ...identity, source: currentRuntimeIdentity(environment, context) },
  );
  if (admission.kind === "replayed") return { replayed: true };
  const { operationId } = admission.operation;
  let unpersistedContainerId: string | null = null;
  try {
    let containerId = environment.containerId;
    if (!containerId) {
      const runtimeGeneration = nextRuntimeGeneration(environment);
      const image = await resolveOperationImage(context);
      const storage = await prepareRuntimeStorage(environment, context, operationId, image.imageId);
      await advanceContainerOperation(context, environment.id, operationId, {
        phase: "creating",
        details: { generation: runtimeGeneration, ...image },
      });
      containerId = await createDockerContainer(environment, context, {
        operationId,
        runtimeGeneration,
        imageId: image.imageId,
        storage,
      });
      unpersistedContainerId = containerId;
      await advanceContainerOperation(context, environment.id, operationId, {
        phase: "created",
        runtime: {
          containerId,
          runtimeGeneration,
          owner: dockerOwnerNamespace(context.storage.getDataDir()),
          ...image,
          createdByOperationId: operationId,
        },
        environment: { containerId },
      });
      unpersistedContainerId = null;
    } else {
      // Persistent volumes are verified against their private markers before
      // the runtime mounts them read-write again. A missing or foreign marker
      // is a recovery condition, never a reason to reinitialize.
      await verifyRuntimeStorage(environment, context);
    }
    await advanceContainerOperation(context, environment.id, operationId, {
      phase: "starting",
      boot: { phase: "starting" },
    });
    const labels = await startContainerWithAgentAccounts(context, environment, containerId);
    // Readiness belongs to this boot: nothing is prepared or launched until
    // the entrypoint reports ready for the current PID 1. Legacy images have
    // no boot status and keep their previous behavior.
    const started = await context.storage.getEnvironment(environment.id);
    const runtime = started ? currentRuntimeIdentity(started, context) : undefined;
    const capabilities = await imageCapabilities(runtime?.imageId, context);
    if (capabilities?.["boot-status"]) {
      await advanceContainerOperation(context, environment.id, operationId, {
        phase: "initializing",
        boot: { phase: "initializing" },
      });
      try {
        const bootId = await waitForContainerBoot(containerId);
        await advanceContainerOperation(context, environment.id, operationId, {
          boot: { phase: "ready", ...(bootId ? { bootId } : {}) },
          ...(runtime && bootId ? { runtime: { ...runtime, bootId } } : {}),
        });
      } catch (error) {
        if (error instanceof ContainerInitializationError) {
          await advanceContainerOperation(context, environment.id, operationId, {
            boot: {
              phase: "failed",
              ...(error.failureCode ? { failureCode: error.failureCode } : {}),
            },
          }).catch(() => undefined);
        }
        throw error;
      }
    }
    const startedId = containerId;
    // These three touch different things (the project files, the firewall,
    // the provider MCP configuration) and none reads another's result, so
    // they run together (efficiency report D-1).
    await runPostReadyGroups([
      // Only setup reads the project files, and only once the boot is ready.
      // An exec before readiness would turn a boot that failed closed (and
      // exited) into an untyped "container is not running" error. A container
      // whose creation staged none skips the exec.
      [
        "project-files",
        async () => {
          if (labels?.projectFiles !== "none") await ensureContainerProjectFilesAccess(startedId);
        },
      ],
      // A container boots with the allowlist it stored last; an edit saved
      // while it was stopped (or one an interrupted apply never reached) is
      // applied now. Failure leaves it reported as pending, not the start.
      [
        "allowlist",
        async () => {
          if (capabilities?.["network-refresh"]) {
            await applyEnvironmentAllowedDomains(environment.id, context).catch(() => undefined);
          }
        },
      ],
      // The entrypoint has just copied the inherited provider configuration;
      // this environment's own MCP changes go back on top before any bridge
      // or terminal starts. A failure shows in the MCP editor, not as a
      // failed start.
      [
        "mcp",
        async () =>
          context.mcpManagement?.materialiseEnvironment(environment.id).catch(() => undefined),
      ],
    ]);
    await completeContainerOperation(context, environment.id, operationId, "succeeded");
    return { containerId, replayed: false, labels };
  } catch (error) {
    if (error instanceof AmbiguousContainerCreateError) {
      // Leave the operation current: the next admission reconciles it by the
      // operation label rather than creating a second container.
      releaseActiveContainerOperation(context, operationId);
      throw error;
    }
    if (unpersistedContainerId) {
      // Created but never committed. Removing it keeps the deterministic name
      // free; if Docker refuses, the operation label lets reconciliation adopt
      // it instead of creating another.
      await removeRuntimeContainer(
        unpersistedContainerId,
        dockerOwnerNamespace(context.storage.getDataDir()),
      ).catch(() => undefined);
    }
    await completeContainerOperation(context, environment.id, operationId, "failed", {
      failureCode: operationFailureCode(error),
    }).catch(() => undefined);
    throw error;
  }
}

/**
 * Starts an assigned container without running environment setup, as the
 * legacy `docker_start_container` command did, but through the lifecycle queue
 * and a durable operation like every other container mutation.
 */
export function startAssignedContainerRuntimeTask(
  environmentId: string,
  context: CommandContext,
  identity: ContainerMutationIdentity = {},
): Promise<{ containerId: string; labels?: ContainerStartLabels } | null> {
  return enqueueEnvironmentLifecycleOperation(environmentId, context, async () => {
    const environment = await context.storage.getEnvironment(environmentId);
    if (!environment) throw new Error(`Environment not found: ${environmentId}`);
    context.runtime.environments.assertNotDeleting(environment.id);
    assertEnvironmentDeletionNotRequested(environment, environment.id);
    if (!environment.containerId) return null;
    const runtime = await startContainerRuntime(environment, context, identity);
    return runtime.replayed ? { containerId: environment.containerId } : runtime;
  });
}

export async function startEnvironmentOnce(
  environmentId: string,
  context: CommandContext,
  schedulePendingRename: (environmentId: string, context: CommandContext) => void,
  identity: ContainerMutationIdentity = {},
): Promise<EnvironmentSetupStartResult> {
  const { storage } = context;
  let environment = await storage.getEnvironment(environmentId);
  if (!environment) throw new Error(`Environment not found: ${environmentId}`);
  context.runtime.environments.assertProjectStationary(environment.projectId);
  // Admission checks make the common case fail early. This second check is
  // required because the start may have waited behind another lifecycle
  // operation while a durable deletion tombstone was persisted.
  context.runtime.environments.assertNotDeleting(environment.id);
  assertEnvironmentDeletionNotRequested(environment, environment.id);
  if (identity.operationId && environment.environmentType === "containerized") {
    const parsed = parseContainerLifecycle(environment.containerLifecycle);
    const replay = parsed.supported
      ? parsed.record.outcomes.find((entry) => entry.operationId === identity.operationId)
      : undefined;
    if (replay) {
      if (replay.status !== "succeeded") {
        throw containerLifecycleError(
          isContainerLifecycleErrorCode(replay.failureCode)
            ? replay.failureCode
            : "operation-unknown",
          "The earlier start did not succeed.",
        );
      }
      return { setupStarted: false, environment };
    }
  }
  // Rolling back a worktree needs the repository it was added to and the branch
  // it created, not just the directory: `git worktree add -b` makes both.
  let unpersistedWorktree: { projectPath: string; path: string; branch: string } | null = null;

  try {
    if (environment.status !== "running") {
      // Starting a stopped/error environment establishes a new runtime
      // generation. Any pane-carried PTY id names the previous generation and
      // must be removed before a renderer can attempt to attach to it.
      // Command-registry compatibility fixtures use deliberately partial
      // storage adapters; production StorageService always provides this.
      await storage.clearBackendTerminalSessionIds?.(environment.id);
    }
    await storage.updateEnvironment(environment.id, {
      status: "creating",
      lifecycleError: null,
    });
    if (environment.environmentType === "local") {
      environment = await reconcileProjectHomeEnvironment(environment, storage);
      if (environment.worktreePath && (await pathExists(environment.worktreePath))) {
        const running = await storage.updateEnvironment(environment.id, {
          status: "running",
          lifecycleError: null,
        });
        const result = await startEnvironmentSetup(running, context);
        schedulePendingRename(environment.id, context);
        await context.runtime.diffStats.sync(context);
        await context.runtime.prMonitor.sync(context);
        return result;
      }
      // The project home works in the user's checkout. A missing checkout is
      // an error to surface, never a reason to create a worktree in its place.
      if (isProjectHomeEnvironment(environment)) {
        throw new Error("The project checkout is unavailable");
      }
      const project = await storage.getProject(environment.projectId);
      if (!project?.localPath)
        throw new Error("Project has no local path - cannot create a local worktree");
      const repoConfig = await storage.getRepositoryConfig(project.id);
      // Recorded with the worktree: deletion only removes it from this folder,
      // even after the default location setting has changed.
      const worktreeBaseDir = validateWorktreeLocation(
        environment.worktreeBaseDir ?? (await resolveEnvironmentWorktreeRoot(context)),
        {
          label: "Environment worktree location",
          dataDir: storage.getDataDir(),
          projectPath: project.localPath,
        },
      );
      const seedRoot = seedFilesDir(storage.getDataDir(), environment.id);
      const worktreeStartedAt = performance.now();
      const baseBranch = environment.worktreeBaseBranch ?? repoConfig.defaultBranch;
      let baseCommit = environment.worktreeBaseCommit ?? environment.delegationBaseCommit;
      let launchBaseResolveMs = 0;
      if (environment.worktreeBaseBranch && !baseCommit && context.projectGit) {
        // Fast Create leaves this read to the backend. It will join the dialog's
        // fetch (or reuse its result if it finished while creating the record).
        const tip = await context.projectGit.baseBranchTip(project.id, baseBranch);
        launchBaseResolveMs = performance.now() - worktreeStartedAt;
        if (tip.launchEligible && tip.commit && isImmutableCommitRef(tip.commit)) {
          baseCommit = tip.commit;
          await storage.updateEnvironment(environment.id, { worktreeBaseCommit: baseCommit });
        }
      }
      const worktree = await createLocalWorktree(
        project.localPath,
        project.name,
        environment.branch,
        baseCommit ?? baseBranch,
        repoConfig.filesToCopy,
        worktreeBaseDir,
        (await pathExists(seedRoot)) ? seedRoot : undefined,
        // `initLocalProject` records the checkout itself as a local-only project's remote.
        project.gitUrl === project.localPath,
        (await storage.loadConfig()).global.envFilePatterns,
        { storage, gitHubCli: context.runtime.gitHubCli },
      );
      const durationMs = Math.round(performance.now() - worktreeStartedAt);
      rememberWorktreeFileNotices(
        environment.id,
        worktree.envFileRefusals,
        formatListedFileDecision(worktree.listedFiles),
      );
      logListedFileDecision(environment.id, worktree.listedFiles);
      // Seed files are copied once; the staging copy is not kept.
      await fs.rm(seedRoot, { recursive: true, force: true }).catch(() => undefined);
      unpersistedWorktree = {
        projectPath: project.localPath,
        path: worktree.path,
        branch: worktree.branch,
      };
      const updated = await storage.updateEnvironment(environment.id, {
        worktreePath: worktree.path,
        worktreeBaseDir,
        branch: worktree.branch,
        createdFromCommit: worktree.createdFromCommit,
        ...(environment.worktreeBaseBranch
          ? { worktreeBaseCommit: worktree.createdFromCommit }
          : {}),
        diffBaseOverride: null,
        status: "running",
        lifecycleError: null,
      });
      unpersistedWorktree = null;
      // Includes branch allocation before the create response and the durable
      // running transition. Content-free: no path, branch or commit.
      log.info("worktree.created", {
        environmentId: environment.id,
        startPoint: worktree.startPointSource,
        resolveMs: Math.round(launchBaseResolveMs + worktree.startPointResolveMs),
        durationMs,
        creationToWorktreeReadyMs: Math.max(0, Date.now() - Date.parse(environment.createdAt)),
      });
      const result = await startEnvironmentSetup(updated, context);
      schedulePendingRename(environment.id, context);
      await context.runtime.diffStats.sync(context);
      await context.runtime.prMonitor.sync(context);
      return result;
    }

    const runtime = await startContainerRuntime(environment, context, identity);
    if (runtime.replayed) {
      // The identical request already completed; its effects are not repeated.
      const current = (await storage.getEnvironment(environment.id)) ?? environment;
      return { setupStarted: false, environment: current };
    }
    const containerId = runtime.containerId;
    // An already-prepared delegated checkout is reconciled on every restart.
    // A fresh checkout is handled by startEnvironmentSetupAfterPreparation,
    // after prepareContainerWorkspace has cloned /workspace.
    if (environment.delegationBaseCommit && environment.createdFromCommit) {
      await reconcileContainerDelegationBase(environment, containerId);
      if (environment.createdFromCommit !== environment.delegationBaseCommit) {
        await storage.updateEnvironment(environment.id, {
          createdFromCommit: environment.delegationBaseCommit,
        });
      }
    }
    const config = await storage.loadConfig();
    const started = environment;
    let hostEntryPort: number | null = null;
    // The GitHub credential, the agent accounts and the entry port touch
    // different things and none reads another's result, so they run
    // together (efficiency report D-1). The first failure in this order is
    // still the start's error, once every group has finished.
    await runPostReadyGroups([
      [
        "github-credential",
        async () => {
          if (context.runtimeFlavor === "agent-test") return;
          await reconcileGithubDelivery(context, { environmentId: started.id, containerId });
        },
      ],
      [
        "agent-accounts",
        () =>
          syncContainerAgentAccountsOnStart(
            context,
            started,
            containerId,
            config.global,
            undefined,
            runtime.labels,
          ),
      ],
      [
        "entry-port",
        async () => {
          if (started.entryPort) {
            hostEntryPort = await getHostPort(containerId, started.entryPort);
          }
        },
      ],
    ]);
    const updated = await storage.updateEnvironment(environment.id, {
      status: "running",
      entryPort: environment.entryPort ?? null,
      hostEntryPort,
      lifecycleError: null,
    });
    const result = await startEnvironmentSetup(updated, context);
    schedulePendingRename(environment.id, context);
    await context.runtime.diffStats.sync(context);
    await context.runtime.prMonitor.sync(context);
    return result;
  } catch (error) {
    await fs
      .rm(seedFilesDir(storage.getDataDir(), environment.id), { recursive: true, force: true })
      .catch(() => undefined);
    logEnvironmentLifecycleFailure("start", environment.id, error);
    const lifecycleError = environmentLifecycleErrorMessage(error);
    if (unpersistedWorktree) {
      // `git worktree add -b` created a branch too. Leaving it behind makes the
      // next start's uniqueness loop pick `<slug>-1`, drifting the environment's
      // branch name further on every retry.
      await cleanupFailedLocalWorktree(
        unpersistedWorktree.projectPath,
        unpersistedWorktree.path,
        unpersistedWorktree.branch,
      ).catch(() => undefined);
    }
    const lifecycleRemedy = await startFailureRemedy(environment, lifecycleError, context.storage);
    await storage
      .updateEnvironment(environment.id, {
        status: "error",
        lifecycleError,
        lifecycleRemedy,
        // A start that never reached "running" cannot honour a post-setup agent
        // launch, and the durable intent would otherwise fire on some later
        // successful transition the user never connected to this attempt.
        ...clearPendingAgentLaunchUpdates(),
      })
      .catch(() => undefined);
    if (isGitRemoteLifecycleMessage(lifecycleError)) {
      throw new Error(lifecycleError);
    }
    throw error;
  }
}

export async function admitEnvironmentStartTask(
  environmentId: string,
  context: CommandContext,
  schedulePendingRename: (environmentId: string, context: CommandContext) => void,
  identity: ContainerMutationIdentity = {},
): Promise<{ task: Promise<EnvironmentSetupStartResult> }> {
  // Check both before and after the storage read. The first avoids needless I/O
  // for a delete already admitted in this process; the second closes the
  // await-sized race and enforces a tombstone recovered from persistent state.
  context.runtime.environments.assertNotDeleting(environmentId);
  const environment = await context.storage.getEnvironment(environmentId);
  if (!environment) throw new Error(`Environment not found: ${environmentId}`);
  assertEnvironmentDeletionNotRequested(environment, environmentId);
  context.runtime.environments.assertNotDeleting(environmentId);

  const task = context.runtime.environments.joinStart(environmentId, () =>
    enqueueEnvironmentLifecycleOperation(environmentId, context, () =>
      startEnvironmentOnce(environmentId, context, schedulePendingRename, identity),
    ),
  );
  return { task };
}

/** Serializes all resource-changing lifecycle operations for one environment. */
export function enqueueEnvironmentLifecycleOperation<T>(
  environmentId: string,
  context: CommandContext,
  operation: () => Promise<T>,
): Promise<T> {
  return context.runtime.environments.enqueueLifecycleOperation(
    environmentId,
    context.environmentLifecycleTasks,
    operation,
  );
}

export async function stopEnvironmentOnce(
  environmentId: string,
  context: CommandContext,
  invalidateDiscovery: (environmentId: string) => void,
  identity: ContainerMutationIdentity = {},
): Promise<void> {
  const { storage } = context;
  const environment = await storage.getEnvironment(environmentId);
  if (!environment) throw new Error(`Environment not found: ${environmentId}`);
  // Draining execs into the container, so ownership is proven first.
  if (environment.containerId) {
    await assertDockerContainerOwned(environment.containerId, context);
    shutdownClaudeStatePolling(context, environment.containerId);
  }
  await stopEnvironmentReviewValidation(environmentId, context);
  await stopEnvironmentExecWorkers(environmentId, context);
  // Discovery runs inside the environment, so its cached result stops being
  // meaningful the moment the environment does.
  invalidateDiscovery(environment.id);
  // The previous failure is cleared with the outcome, not ahead of it: a
  // `docker stop` that throws would otherwise erase the explanation the user is
  // reading and leave the environment in `error` with nothing to show.
  //
  // A stopped environment cannot honour a post-setup agent launch, and the
  // renderer cannot clear the intent for an environment it no longer mounts.
  // Revoke preview access before the target disappears so a host port Docker
  // later reuses can never inherit this environment's authorization.
  context.previews?.registry.beforeEnvironmentTargetChange(environment.id);
  if (environment.containerId) {
    const containerId = environment.containerId;
    await context.nativeAgents?.runtimeStopRequested(environment.id);
    const outcome = await runContainerOperation(
      context,
      environment.id,
      "stop",
      identity,
      async (operation) => {
        const runtime = currentRuntimeIdentity(environment, context);
        const capabilities = await imageCapabilities(runtime?.imageId, context);
        let drain: DrainResult | null = null;
        if (capabilities?.["graceful-shutdown"]) {
          // Persist the fence before draining: new bridges, terminals and
          // setup are refused, and every observer sees "draining" rather than
          // a running environment that is about to vanish.
          await advanceContainerOperation(context, environment.id, operation.operationId, {
            phase: "draining",
            boot: { phase: "draining" },
          });
          drain = await withEnvironmentDraining(
            context.runtime.environments,
            environment.id,
            containerId,
            () => drainContainerProcesses(containerId),
          );
        }
        await advanceContainerOperation(context, environment.id, operation.operationId, {
          phase: "stopping",
          ...(drain ? { details: { signalled: drain.signalled, remaining: drain.remaining } } : {}),
        });
        // The runtime, then its egress gateway (which frees published ports).
        await stopRuntimeContainer(containerId);
        // A forced stop is recorded as such, never as a graceful drain: either
        // Docker had to SIGKILL PID 1, or workload the drain could not stop
        // was killed by the container going down.
        const forced = capabilities?.["graceful-shutdown"]
          ? (drain?.remaining ?? 0) > 0 || (await containerStopWasForced(containerId)) === true
          : null;
        await advanceContainerOperation(context, environment.id, operation.operationId, {
          boot: { phase: "stopped" },
          ...(forced === null ? {} : { details: { forced } }),
          environment: {
            status: "stopped",
            lifecycleError: null,
            ...clearPendingAgentLaunchUpdates(),
          },
        });
      },
      { source: currentRuntimeIdentity(environment, context) },
    );
    if ("replayed" in outcome) return;
    // The bridges died with the container, and their turns and parked
    // requests with them.
    await settleStoppedRuntimeAgents(environment.id, context);
    shutdownClaudeStatePolling(context, containerId);
    context.runtime.diffStats.invalidatePendingSync();
    context.runtime.diffStats.service.pause(environment.id);
    context.runtime.prMonitor.invalidatePendingSync();
    context.runtime.prMonitor.service.pause(environment.id);
    return;
  }

  // A stopped local environment must not keep its bridge process trees alive.
  // Record partial progress even when one bridge refuses to terminate.
  let stopError: unknown;
  if (environment.worktreePath) {
    try {
      await context.runtime.localServers.enqueueEnvironmentOperation(environment.id, () =>
        stopLocalServersForEnvironmentUnlocked(environment.id, context),
      );
    } catch (error) {
      stopError = error;
    }
  }
  await storage.updateEnvironment(environment.id, {
    status: "stopped",
    ...(stopError ? {} : { lifecycleError: null }),
    ...clearPendingAgentLaunchUpdates(),
  });
  // A bridge that refused to terminate may still hold a live request.
  if (stopError) throw stopError;
  await settleStoppedRuntimeAgents(environment.id, context);
}

export function stopEnvironmentTask(
  environmentId: string,
  context: CommandContext,
  invalidateDiscovery: (environmentId: string) => void,
  identity: ContainerMutationIdentity = {},
): Promise<void> {
  context.runtime.environments.invalidateStartDedupe(environmentId);
  return enqueueEnvironmentLifecycleOperation(environmentId, context, () =>
    stopEnvironmentOnce(environmentId, context, invalidateDiscovery, identity),
  );
}

/**
 * Fields that describe the workspace a discarded runtime had prepared. A fresh
 * runtime starts from an empty `/workspace`, so none of them may survive: a
 * retained `setupScriptsComplete` would make setup short-circuit and a retained
 * `createdFromCommit` would skip the clone, handing the user a container with
 * no checkout. `delegationBaseCommit` is deliberately absent — it is the
 * immutable intent the new checkout must be reconciled to.
 */
export function discardedRuntimeSetupUpdates(): Partial<Environment> {
  return {
    setupScriptsComplete: false,
    setupPhase: "pending",
    setupOverride: false,
    setupSessionId: undefined,
    setupStartedAt: undefined,
    setupCompletedAt: undefined,
    createdFromCommit: undefined,
    diffBaseOverride: null,
    hostEntryPort: undefined,
  };
}

/**
 * Removes one runtime and reports whether Docker confirmed it is gone.
 *
 * `docker rm -f` succeeds for an absent container on current engines and fails
 * with "no such container" on older ones; both are confirmed absence. Every
 * other failure — a refusal, a timeout, an unreachable daemon — leaves the
 * deterministic container name possibly still reserved, so the caller must keep
 * the reference rather than advancing to a create that would collide with it.
 */
export async function removeContainerConfirmingAbsence(
  containerId: string,
  owner: string,
): Promise<void> {
  try {
    // Its egress gateway, if any, goes with it.
    await removeRuntimeContainer(containerId, owner);
  } catch (error) {
    if (isMissingDockerObjectError(error)) return;
    throw error;
  }
}

function containerLifecycleError(code: ContainerLifecycleErrorCode, message: string): Error {
  return new ContainerLifecycleError(code, message);
}

export async function recreateEnvironmentOnce(
  request: RecreateEnvironmentRequest,
  context: CommandContext,
  schedulePendingRename: (environmentId: string, context: CommandContext) => void,
  invalidateDiscovery: (environmentId: string) => void,
): Promise<EnvironmentSetupStartResult | undefined> {
  // No agent prompt reaches this environment while its runtime is replaced.
  return context.runtime.environments.fence.withReplacement(request.environmentId, () =>
    recreateEnvironmentOnceUnfenced(request, context, schedulePendingRename, invalidateDiscovery),
  );
}

async function recreateEnvironmentOnceUnfenced(
  request: RecreateEnvironmentRequest,
  context: CommandContext,
  schedulePendingRename: (environmentId: string, context: CommandContext) => void,
  invalidateDiscovery: (environmentId: string) => void,
): Promise<EnvironmentSetupStartResult | undefined> {
  const environment = await context.storage.getEnvironment(request.environmentId);
  if (!environment) return;
  if (request.operationId) {
    const parsed = parseContainerLifecycle(environment.containerLifecycle);
    const replay = parsed.supported
      ? parsed.record.outcomes.find((entry) => entry.operationId === request.operationId)
      : undefined;
    if (replay) {
      if (replay.status !== "succeeded") {
        throw containerLifecycleError(
          isContainerLifecycleErrorCode(replay.failureCode)
            ? replay.failureCode
            : "operation-unknown",
          "The earlier rebuild did not succeed.",
        );
      }
      return { setupStarted: false, environment };
    }
  }
  if (!environment.containerId) return;
  // Re-read under the lifecycle queue: the request may have waited behind a
  // start/recreate that replaced the runtime the user reviewed.
  context.runtime.environments.assertNotDeleting(environment.id);
  assertEnvironmentDeletionNotRequested(environment, environment.id);
  if (request.intent !== "discard" && request.expectedContainerId) {
    // A preserving rebuild copies the workspace and provider state into a new
    // storage set and commits the new runtime only after it verified. Any
    // failure before the commit leaves the original authoritative.
    const wasRunning = environment.status === "running";
    context.runtime.environments.invalidateStartDedupe(environment.id);
    try {
      await replaceRuntimePreservingState(
        {
          ...request,
          environmentId: environment.id,
          expectedContainerId: request.expectedContainerId,
          ...(request.allowUnknownCapacity ? { allowUnknownCapacity: true } : {}),
        },
        context,
      );
    } catch (error) {
      const after = await context.storage.getEnvironment(environment.id);
      if (
        wasRunning &&
        after?.containerId === environment.containerId &&
        after.status !== "running"
      ) {
        await startEnvironmentOnce(environment.id, context, schedulePendingRename).catch(
          (restart) =>
            logEnvironmentLifecycleFailure("rebuild (restoring original)", environment.id, restart),
        );
      }
      throw error;
    }
    invalidateDiscovery(environment.id);
    // Per-runtime watchers of the replaced container are retired; everything
    // keyed by environment (sessions, parked dispatches, queued prompts)
    // resolves the new runtime on its next use.
    shutdownClaudeStatePolling(context, environment.containerId);
    context.runtime.diffStats.containerGitFetchPolicy.forgetContainer(environment.containerId);
    cleanupEnvironmentSetupState(context, environment.id);
    // Setup belongs to a runtime: the new one runs it again (the preserved
    // checkout is kept, so the clone step is skipped). The workspace itself,
    // its creation commit and its chosen comparison base carry over unchanged.
    const {
      createdFromCommit: _kept,
      diffBaseOverride: _keptOverride,
      ...setupReset
    } = discardedRuntimeSetupUpdates();
    await context.storage.updateEnvironment(environment.id, setupReset);
    return startEnvironmentOnce(environment.id, context, schedulePendingRename);
  }
  if (request.intent !== "discard") {
    // A preserving request that did not bind the runtime it reviewed cannot
    // be replayed safely against whichever container is current now.
    throw containerLifecycleError(
      "preservation-required",
      "Rebuilding keeps this environment's files only when it names the container that was " +
        "reviewed. Review the environment and rebuild it, or explicitly reset the container.",
    );
  }
  if (request.expectedContainerId !== environment.containerId) {
    throw containerLifecycleError(
      "runtime-changed",
      "The container changed after it was reviewed. Review the environment again before resetting it.",
    );
  }
  const containerId = environment.containerId;
  await assertDockerContainerOwned(containerId, context);
  const keepCopy = request.keepRecoveryCopy === true;
  const parsedRecord = parseContainerLifecycle(environment.containerLifecycle);
  if (keepCopy && parsedRecord.supported) assertRecoveryCapacity(parsedRecord.record);
  const sourceRuntime = currentRuntimeIdentity(environment, context);
  const admission = await beginContainerOperation(context, environment.id, "discard", {
    ...request,
    source: sourceRuntime,
    ...(keepCopy ? { details: { keepRecoveryCopy: true } } : {}),
  });
  if (admission.kind === "replayed") return;
  const { operationId } = admission.operation;
  try {
    // Commands running in the container are cancelled (and recorded as such)
    // before the container they run in is removed.
    await stopEnvironmentReviewValidation(environment.id, context);
    await stopEnvironmentExecWorkers(environment.id, context);
    invalidateDiscovery(environment.id);
    context.previews?.registry.beforeEnvironmentTargetChange(environment.id);
    shutdownClaudeStatePolling(context, containerId);
    await advanceContainerOperation(context, environment.id, operationId, { phase: "removing" });
  } catch (error) {
    await completeContainerOperation(context, environment.id, operationId, "failed", {
      failureCode: operationFailureCode(error),
    }).catch(() => undefined);
    throw error;
  }
  if (keepCopy && parsedRecord.supported) {
    // Reset keeping a copy: the runtime is stopped, not removed, and it and
    // its storage set become a recovery copy in the same commit that starts
    // a new workspace generation. Nothing is deleted.
    try {
      await quiesceRuntime(environment.id, containerId, sourceRuntime?.imageId, context);
    } catch (error) {
      await completeContainerOperation(context, environment.id, operationId, "failed", {
        failureCode: operationFailureCode(error),
      }).catch(() => undefined);
      throw error;
    }
    context.runtime.diffStats.containerGitFetchPolicy.forgetContainer(containerId);
    await context.storage.clearBackendTerminalSessionIds?.(environment.id);
    cleanupEnvironmentSetupState(context, environment.id);
    const storage = parsedRecord.record.storage;
    await completeContainerOperation(context, environment.id, operationId, "succeeded", {
      phase: "retained",
      runtime: null,
      storage: { format: "legacy-layer", workspaceGeneration: storage.workspaceGeneration + 1 },
      ...retainedEntriesFor(sourceRuntime, storage, "workspace-reset", operationId),
      boot: { phase: "stopped" },
      environment: {
        containerId: null,
        status: "stopped",
        lifecycleError: null,
        ...discardedRuntimeSetupUpdates(),
        ...clearPendingAgentLaunchUpdates(),
      },
    });
    return startEnvironmentOnce(environment.id, context, schedulePendingRename);
  }
  try {
    await removeContainerConfirmingAbsence(
      containerId,
      dockerOwnerNamespace(context.storage.getDataDir()),
    );
  } catch (error) {
    // The old name may still be reserved by the daemon, and the container may
    // hold the only copy of the user's work. Keep the reference and surface
    // the failure instead of creating a replacement that would either collide
    // with it or orphan it.
    logEnvironmentLifecycleFailure("recreate (container removal)", environment.id, error);
    await completeContainerOperation(context, environment.id, operationId, "failed", {
      failureCode: "removal-failed",
      environment: { lifecycleError: ENVIRONMENT_LIFECYCLE_ERROR_MESSAGES.containerRemovalFailed },
    }).catch(() => undefined);
    throw containerLifecycleError(
      "removal-failed",
      "Docker did not remove the container, so it was kept. Retry once Docker is healthy.",
    );
  }
  context.runtime.diffStats.containerGitFetchPolicy.forgetContainer(containerId);
  // Terminals and setup state belong to the removed runtime. A pane-carried
  // PTY id or a retained setup buffer must not attach to the replacement.
  await context.storage.clearBackendTerminalSessionIds?.(environment.id);
  cleanupEnvironmentSetupState(context, environment.id);
  // Discard deletes the workspace too. Persistent volumes go with it; one that
  // will not remove stays referenced as a retained copy rather than orphaned.
  // The next start begins a new workspace generation on a new storage set.
  const discardedStorage = await discardPersistentStorage(context, environment.id, operationId);
  await completeContainerOperation(context, environment.id, operationId, "succeeded", {
    phase: "removed",
    runtime: null,
    ...(discardedStorage ? { storage: discardedStorage } : {}),
    environment: {
      containerId: null,
      status: "stopped",
      lifecycleError: null,
      ...discardedRuntimeSetupUpdates(),
      ...clearPendingAgentLaunchUpdates(),
    },
  });
  return startEnvironmentOnce(environment.id, context, schedulePendingRename);
}

/**
 * Restores a recovery copy (keeping the current state as another copy) and
 * starts the environment on it.
 */
export function restoreRecoveryCopyTask(
  request: RestoreCopyRequest,
  context: CommandContext,
  schedulePendingRename: (environmentId: string, context: CommandContext) => void,
  invalidateDiscovery: (environmentId: string) => void,
): Promise<EnvironmentSetupStartResult | undefined> {
  return enqueueEnvironmentLifecycleOperation(request.environmentId, context, async () => {
    const environment = await context.storage.getEnvironment(request.environmentId);
    if (!environment) throw new Error(`Environment not found: ${request.environmentId}`);
    context.runtime.environments.assertNotDeleting(environment.id);
    assertEnvironmentDeletionNotRequested(environment, environment.id);
    context.runtime.environments.invalidateStartDedupe(environment.id);
    const restored = await restoreRecoveryCopy(request, context);
    if (!restored) return undefined;
    invalidateDiscovery(environment.id);
    if (environment.containerId) {
      context.runtime.diffStats.containerGitFetchPolicy.forgetContainer(environment.containerId);
    }
    cleanupEnvironmentSetupState(context, environment.id);
    const { createdFromCommit: _kept, ...setupReset } = discardedRuntimeSetupUpdates();
    await context.storage.updateEnvironment(environment.id, setupReset);
    return startEnvironmentOnce(environment.id, context, schedulePendingRename);
  });
}

/** Deletes one recovery copy under the lifecycle queue. */
export function discardRecoveryCopyTask(
  request: RecoveryCopyRequest,
  context: CommandContext,
): Promise<DiscardCopyResult | undefined> {
  return enqueueEnvironmentLifecycleOperation(request.environmentId, context, async () => {
    const environment = await context.storage.getEnvironment(request.environmentId);
    if (!environment) throw new Error(`Environment not found: ${request.environmentId}`);
    context.runtime.environments.assertNotDeleting(environment.id);
    assertEnvironmentDeletionNotRequested(environment, environment.id);
    return discardRecoveryCopy(request, context);
  });
}

export function recreateEnvironmentTask(
  request: RecreateEnvironmentRequest,
  context: CommandContext,
  schedulePendingRename: (environmentId: string, context: CommandContext) => void,
  invalidateDiscovery: (environmentId: string) => void,
): Promise<EnvironmentSetupStartResult | undefined> {
  // Only a discard replaces the runtime here; a preserving rebuild detaches
  // start dedupe once it is admitted. A refused request must not detach a
  // later start from one already in flight.
  if (request.intent === "discard")
    context.runtime.environments.invalidateStartDedupe(request.environmentId);
  return enqueueEnvironmentLifecycleOperation(request.environmentId, context, () =>
    recreateEnvironmentOnce(request, context, schedulePendingRename, invalidateDiscovery),
  );
}

export async function runEnvironmentSetupNow(
  environmentId: string,
  context: CommandContext,
): Promise<Environment> {
  const environment = await context.storage.getEnvironment(environmentId);
  if (!environment) throw new Error(`Environment not found: ${environmentId}`);
  if (environment.setupScriptsComplete) return environment;

  const existingTask = context.runtime.environments.setupTask(environmentId);
  if (existingTask) return existingTask;

  const result = await startEnvironmentSetup(environment, context);
  if (!result.setupStarted) return result.environment;

  const task = context.runtime.environments.setupTask(environmentId);
  if (!task) throw new Error(`Setup task was not started: ${environmentId}`);
  return task;
}

/** Where a new local worktree's start point came from (`createLocalWorktree`). */
export type WorktreeStartPointSource = "pinned-commit" | "remote-fetch" | "local-branch";

export async function createLocalWorktree(
  projectPath: string,
  projectName: string,
  branch: string,
  baseBranch?: string,
  filesToCopy?: string[],
  worktreeBaseDir?: string,
  /** Seed files a command node staged for files this node's project root lacks. */
  seedRoot?: string,
  /** A `project init` project: no remote, so its own branch is the base. */
  localOnly = false,
  /** The "Environment Files" setting; omitted means the default `.env`, `.env.local`. */
  envFilePatterns?: readonly string[],
  github?: GitHubTransferContext,
): Promise<{
  path: string;
  branch: string;
  createdFromCommit: string;
  /** Matches refused under the seed-file rules, for the setup terminal. */
  envFileRefusals: ProjectSeedRefusal[];
  /** Which files-to-copy entries the commit tracks, and whose version was used. */
  listedFiles: ListedFileDecision;
  /**
   * How the start point was found: a commit pinned before the start (no
   * network on this path), or a fetch of the base branch from the remote.
   */
  startPointSource: WorktreeStartPointSource;
  /** Milliseconds spent resolving the start point, the fetch included. */
  startPointResolveMs: number;
}> {
  const baseDir = worktreeBaseDir ?? getWorktreeBaseDir();
  assertWorktreePathUnlinked(baseDir);
  const recheckBase = captureWorktreePathIdentity(baseDir);
  await fs.mkdir(baseDir, { recursive: true });
  const baseSlug = sanitizeBranchName(branch);
  const requestedBase = baseBranch?.trim() || "main";
  const resolveStartedAt = performance.now();
  // A pinned commit (chosen while the creation dialog was open, or by a
  // coordinator) is already in this repository, so the start needs no fetch:
  // the remote round trip, and its long deadline, stay off the blocking path.
  const pinned = isImmutableCommitRef(requestedBase);
  if (pinned && !(await gitRefExists(projectPath, requestedBase))) {
    throw new Error(
      `Starting commit ${requestedBase} is unavailable in the project checkout. Restore that commit or create a new environment from a refreshed base.`,
    );
  }
  const startPoint = pinned
    ? requestedBase
    : await resolveRemoteWorktreeStartPoint(projectPath, requestedBase, { localOnly, github });
  const startPointResolveMs = Math.round(performance.now() - resolveStartedAt);
  const startPointSource: WorktreeStartPointSource = pinned
    ? "pinned-commit"
    : startPoint.startsWith("refs/heads/")
      ? "local-branch"
      : "remote-fetch";
  const gitBranchExists = await createGitBranchCollisionChecker({
    baseBranch: baseSlug,
    github,
    projectPath,
  });
  const finalBranch = await allocateGitBranchName(baseSlug, async (candidate) => {
    const candidatePath = path.join(
      baseDir,
      `${sanitizeEnvironmentName(projectName)}-${candidate}`,
    );
    return (await pathExists(candidatePath)) || (await gitBranchExists(candidate));
  });
  const worktreePath = path.join(baseDir, `${sanitizeEnvironmentName(projectName)}-${finalBranch}`);

  // A branch created directly from origin/<base> otherwise inherits that base as
  // its upstream (usually origin/main), which is what makes a plain `git push`
  // target the base branch instead of publishing the environment branch.
  const args = [
    "-C",
    projectPath,
    "worktree",
    "add",
    "--no-track",
    "-b",
    finalBranch,
    worktreePath,
    startPoint,
  ];
  assertWorktreePathUnlinked(worktreePath);
  recheckBase();
  try {
    await runCommand("git", args, { timeoutMs: 120_000 });
  } catch (error) {
    // Exit zero proves add created our allocation even if output was lost.
    // Ordinary add failures may be collisions; never delete their resources.
    if (error instanceof CommandFailedError && error.exitCode === 0) {
      await cleanupFailedLocalWorktree(projectPath, worktreePath, finalBranch);
    }
    throw error;
  }

  try {
    await configureSameNamedOriginPush(worktreePath);
    const createdFromCommit = await readLocalHeadCommit(worktreePath);

    await fs.mkdir(path.join(worktreePath, ".orkestrator"), { recursive: true });
    await addLocalWorkspaceArtifactsToGitExclude(worktreePath);
    await enableGitScanCaches(worktreePath);

    // The files the "Environment Files" setting matches go through the same
    // reader as a container's: a regular file inside the project, never a
    // link, at most 1 MiB, within the match bounds. A path the branch already
    // has in the worktree, a link included, is left alone, and one behind a
    // linked directory is refused, so nothing is written outside the
    // worktree. The node's own copy wins; a staged seed copy only fills a gap.
    const configuredFiles = normalizeConfiguredProjectFiles(filesToCopy);
    const seededFiles = seedRoot ? await readSeedManifest(seedRoot) : [];
    const allFiles = [...new Set([...configuredFiles, ...seededFiles])];
    const listedFiles = await decideWorktreeFiles(projectPath, worktreePath, allFiles, seededFiles);
    const plan = projectSeedReadPlan(envFilePatterns, configuredFiles, seededFiles);
    // A worktree's opencode.json is its checkout's, unless files-to-copy or
    // the seed manifest names one: that copy then goes through the generic
    // configured-file copy below, as before the setting was honoured.
    const seedOptions = { includeOpenCodeConfig: false };
    const envFiles = await readProjectSeedFiles(projectPath, {
      envFilePatterns: plan.envFilePatterns,
      exclude: plan.exclude,
      fallbackPath: seedRoot,
      // A worktree always filled an absent `.env` or `.env.local` from the
      // staged seed copy, whether or not the seed manifest lists it; the
      // setting still decides whether either is read at all (a literal
      // pattern only).
      fallbackNames: [...new Set([...allFiles, ...PROJECT_ENV_DIRECT_NAMES])],
      ...seedOptions,
    });
    const unwritten = await writeProjectSeedFilesToWorktree(worktreePath, envFiles.accepted, [
      ...listedFiles.userVersion,
      ...listedFiles.untracked,
      ...listedFiles.unknown,
    ]);
    const envFileRefusals = [...envFiles.refused, ...unwritten];
    for (const { name, reason } of envFileRefusals) {
      log.warn("project-seed.refused", { worktree: true, file: name, reason });
    }

    const copiedFiles = filesLeftForConfiguredCopy(allFiles, envFiles, seedOptions).filter(
      (file) => !listedFiles.leftToGit.includes(file),
    );
    await copyConfiguredProjectFilesToDirectory(projectPath, worktreePath, copiedFiles, seedRoot);
    await recordSetupFiles(worktreePath, [
      ...envFiles.accepted.map(({ name }) => name),
      ...copiedFiles,
    ]);
    // A listed `.env` can also be absent or refused: then nothing was copied.
    const used = new Set([...envFiles.accepted.map(({ name }) => name), ...copiedFiles]);
    for (const { name } of unwritten) used.delete(name);

    return {
      path: worktreePath,
      branch: finalBranch,
      createdFromCommit,
      envFileRefusals,
      listedFiles: {
        leftToGit: listedFiles.leftToGit,
        userVersion: listedFiles.userVersion.filter((file) => used.has(file)),
        untracked: listedFiles.untracked.filter((file) => used.has(file)),
        unknown: listedFiles.unknown.filter((file) => used.has(file)),
      },
      startPointSource,
      startPointResolveMs,
    };
  } catch (error) {
    await cleanupFailedLocalWorktree(projectPath, worktreePath, finalBranch);
    throw error;
  }
}

export async function removeLocalWorktree(
  projectPath: string,
  worktreePath: string,
): Promise<void> {
  const recheckWorktree = captureWorktreePathIdentity(worktreePath);
  // An fsmonitor daemon outlives its worktree, so stop it while git can find it.
  if (await pathExists(worktreePath)) await stopGitFsmonitorDaemon(worktreePath);
  await runCommand("git", ["-C", projectPath, "worktree", "remove", "--force", worktreePath], {
    timeoutMs: 120_000,
  }).catch(async () => {
    recheckWorktree();
    await fs.rm(worktreePath, { recursive: true, force: true });
    await runCommand("git", ["-C", projectPath, "worktree", "prune"], {
      timeoutMs: 30_000,
    }).catch(() => undefined);
  });
}

/**
 * Deletes a merged environment's branch on GitHub. Only the branch created for
 * this environment is ever deleted: a pull request attached by hand whose head
 * is a base branch or someone else's branch is left alone
 * (`deleteRemoteBranchForPullRequestHead`).
 */
export async function deleteMergedEnvironmentRemoteBranch(
  environment: Environment,
  gitHubConfig: GitHubCliConfigSource,
  gitHubCliSelection: GitHubCliSelection | undefined,
): Promise<void> {
  if (isProjectHomeEnvironment(environment)) return;
  if (environment.prState !== "merged" || !environment.prUrl) return;

  if (environment.environmentType === "local") {
    if (!environment.worktreePath) return;
    await deletePullRequestHeadBranchViaGitHubApi(
      environment.prUrl,
      createLocalGhRunner(environment.worktreePath, gitHubConfig, gitHubCliSelection),
      environment.id,
    );
    return;
  }

  if (environment.containerId && environment.status === "running") {
    await deletePullRequestHeadBranchViaGitHubApi(
      environment.prUrl,
      createContainerGhRunner(environment.containerId),
      environment.id,
    );
  }
}

export async function cleanupFailedLocalWorktree(
  projectPath: string,
  worktreePath: string,
  branch: string,
): Promise<void> {
  const recheckWorktree = captureWorktreePathIdentity(worktreePath);
  if (await pathExists(worktreePath)) await stopGitFsmonitorDaemon(worktreePath);
  await runCommand("git", ["-C", projectPath, "worktree", "remove", "--force", worktreePath], {
    timeoutMs: 120_000,
  }).catch(async () => {
    recheckWorktree();
    await fs.rm(worktreePath, { recursive: true, force: true }).catch(() => undefined);
    await runCommand("git", ["-C", projectPath, "worktree", "prune"], { timeoutMs: 30_000 }).catch(
      () => undefined,
    );
  });

  const refName = validateGitRefName(branch, "environment branch");
  await runCommand("git", ["-C", projectPath, "branch", "-D", refName], {
    timeoutMs: 30_000,
  }).catch(() => undefined);
}

export function parseIpTokens(output: string): string[] {
  return output
    .split(/\s+/)
    .map((value) => value.trim())
    .filter((value) => isIP(value));
}

/**
 * Repair persisted container host routing before handing an agent a backend
 * tools URL. Linux Engine needs a host-gateway alias, while Docker Desktop must
 * use its built-in DNS rather than an explicit Linux bridge-gateway override.
 * Returns false when the destination still needs verification.
 */
export async function ensureContainerAgentToolsHost(
  containerId: string,
  signal?: AbortSignal,
  reachability?: Pick<ContainerHostReachability, "status" | "hostAddress">,
): Promise<boolean> {
  const hostAddress = reachability?.status === "reachable" ? reachability.hostAddress : null;
  let existing = await dockerExec(
    containerId,
    `getent hosts ${CONTAINER_AGENT_TOOLS_HOST} 2>/dev/null || true`,
    10_000,
    undefined,
    signal,
  );

  // A nested worker inherits the outer Docker Desktop DNS. Its verified
  // gateway or RootlessKit address takes precedence, including when restoring an alias
  // removed by an earlier backend. Only direct Desktop needs the DNS repair.
  const desktopGateway = hostAddress
    ? ""
    : await dockerExec(
        containerId,
        `getent hosts ${DOCKER_DESKTOP_GATEWAY_HOST} 2>/dev/null || true`,
        10_000,
        undefined,
        signal,
      );
  if (parseIpTokens(desktopGateway).length > 0) {
    // Until discovery finishes, don't send worker credentials to the outer host.
    if (portableWorker()) return false;
    const topology = await detectDockerTopology();
    if (topology.rootless || topology.kind === "unavailable") return false;
    const explicitHostEntry = await dockerExec(
      containerId,
      `grep -E '^[^#]*[[:space:]]${CONTAINER_AGENT_TOOLS_HOST.replaceAll(".", "\\.")}([[:space:]]|$)' /etc/hosts 2>/dev/null || true`,
      10_000,
      undefined,
      signal,
    );
    if (explicitHostEntry.trim()) {
      const repairHosts = `
        set -eu
        hosts_tmp="/tmp/orkestrator-hosts.$$"
        trap 'rm -f "$hosts_tmp"' EXIT
        awk '{ for (i = 2; i <= NF && $i !~ /^#/; i++) if ($i == "${CONTAINER_AGENT_TOOLS_HOST}") next; print }' /etc/hosts > "$hosts_tmp"
        cat "$hosts_tmp" > /etc/hosts
      `;
      await runCommand(
        "docker",
        ["exec", ...CONTAINER_ROOT_USER_ARGS, containerId, "bash", "-lc", repairHosts],
        { timeoutMs: 10_000, signal },
      );
      existing = await dockerExec(
        containerId,
        `getent hosts ${CONTAINER_AGENT_TOOLS_HOST} 2>/dev/null || true`,
        10_000,
        undefined,
        signal,
      );
    }
    if (parseIpTokens(existing).length === 0) {
      throw new Error(
        `Docker Desktop did not resolve ${CONTAINER_AGENT_TOOLS_HOST} for container ${containerId}`,
      );
    }
    return true;
  }

  const existingAddresses = parseIpTokens(existing);
  const inconclusive =
    !reachability || reachability.status === "checking" || reachability.status === "unverified";
  // Preserve an explicit RootlessKit alias during inconclusive discovery.
  // The caller must wait for a known destination before handing out credentials.
  if (!hostAddress && inconclusive && existingAddresses.some(isRootlessKitHostLoopbackAddress)) {
    const topology = await detectDockerTopology();
    if (topology.rootless || topology.kind === "unavailable") return false;
  }

  let gateway = hostAddress;
  if (!gateway) {
    const { stdout } = await runCommand(
      "docker",
      [
        "inspect",
        "--format",
        "{{range .NetworkSettings.Networks}}{{println .Gateway}}{{end}}",
        // A runtime that joined its egress gateway's namespace has no network
        // endpoint of its own; /etc/hosts is the gateway's, shared.
        await networkOwnerContainer(containerId),
      ],
      { timeoutMs: 10_000, signal },
    );
    gateway = parseIpTokens(stdout)[0];
  }
  if (!gateway) {
    throw new Error(`Could not determine the Docker host gateway for container ${containerId}`);
  }
  if (existingAddresses.length > 0 && existingAddresses.every((address) => address === gateway)) {
    return true;
  }

  const repairHosts = `
    set -eu
    gateway="$1"
    hosts_tmp="/tmp/orkestrator-hosts.$$"
    trap 'rm -f "$hosts_tmp"' EXIT
    awk '{ for (i = 2; i <= NF && $i !~ /^#/; i++) if ($i == "${CONTAINER_AGENT_TOOLS_HOST}") next; print }' /etc/hosts > "$hosts_tmp"
    printf '%s\\t%s\\n' "$gateway" "${CONTAINER_AGENT_TOOLS_HOST}" >> "$hosts_tmp"
    cat "$hosts_tmp" > /etc/hosts
  `;
  await runCommand(
    "docker",
    [
      "exec",
      ...CONTAINER_ROOT_USER_ARGS,
      containerId,
      "bash",
      "-lc",
      repairHosts,
      "orkestrator-host-repair",
      gateway,
    ],
    { timeoutMs: 10_000, signal },
  );
  return true;
}

export async function prepareContainerAgentToolsRoute(
  containerId: string,
  reachability: CommandContext["containerHostReachability"],
): Promise<void> {
  if (await ensureContainerAgentToolsHost(containerId, undefined, reachability?.snapshot())) return;
  if (reachability) {
    await reachability.resolveContainerHostAddress();
    if (await ensureContainerAgentToolsHost(containerId, undefined, reachability.snapshot()))
      return;
  }
  throw new Error("The container's RootlessKit host alias is awaiting verification");
}

export async function resolveContainerAgentToolConnection(
  context: CommandContext,
  containerId: string,
): Promise<AgentToolConnection | undefined> {
  if (!context.agentTools) return undefined;
  const environment = findEnvironmentByContainerId(
    await context.storage.loadEnvironments(),
    containerId,
  );
  if (!environment) return undefined;
  await prepareContainerAgentToolsRoute(containerId, context.containerHostReachability);
  await ensureContainerHostServicePorts(containerId, context.agentTools.servicePort?.() ?? null);
  // Evidence, not a gate: an interactive agent can still work without its
  // Orkestrator tools, so a blocked path is logged and raised in the app
  // (the probe re-runs the host check) rather than failing the bridge start.
  void context.containerHostReachability
    ?.checkEnvironmentContainer(containerId, {
      reason: "bridge-start",
      environmentName: environment.name,
    })
    .catch(() => undefined);
  return context.agentTools.connection(
    environment.id,
    environment.projectId,
    "container",
    undefined,
    { credentialsDisabled: true },
  );
}

/**
 * A policy 2 or 3 container allows exactly the backend's service port toward the
 * host. The port is fixed at creation, but a backend restart may listen on a
 * different one; the durable in-container policy is updated to match before
 * a tools URL is handed out. Legacy (policy 1) containers are left alone.
 */
export async function ensureContainerHostServicePorts(
  containerId: string,
  servicePort: number | null,
  signal?: AbortSignal,
): Promise<void> {
  if (!servicePort) return;
  // The recorded policy and the firewall belong to the namespace owner: the
  // egress gateway when the runtime has one.
  const firewallContainer = await networkOwnerContainer(containerId);
  const current = await runCommand(
    "docker",
    [
      "exec",
      firewallContainer,
      "sh",
      "-c",
      "[ -f /etc/orkestrator/network-policy ] && cat /etc/orkestrator/network-policy /etc/orkestrator/host-service-ports || true",
    ],
    { timeoutMs: 10_000, signal },
  ).catch(() => null);
  signal?.throwIfAborted();
  if (!current) return;
  const [policy, ports = ""] = current.stdout.trim().split("\n");
  if (policy?.trim() !== "2" && policy?.trim() !== "3") return;
  if (ports.split(",").includes(String(servicePort))) return;
  await runCommand(
    "docker",
    [
      "exec",
      ...CONTAINER_ROOT_USER_ARGS,
      firewallContainer,
      "/usr/local/bin/update-firewall.sh",
      "--host-ports",
      String(servicePort),
    ],
    { timeoutMs: 20_000, signal },
  );
}
