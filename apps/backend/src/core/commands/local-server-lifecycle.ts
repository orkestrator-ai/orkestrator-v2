import { DOCKER_IMAGE } from "../constants.js";
import { ENVIRONMENT_LIFECYCLE_ERROR_MESSAGES } from "./error-text.js";
import { parseGitHubRepositoryRemote } from "@orkestrator/protocol/github-repository";
import { classifyCommandFailure } from "@orkestrator/protocol/node/command-failure-reason";
import { redactSecrets } from "@orkestrator/protocol/secret-redaction";
import { CommandFailedError, runCommand } from "../shell.js";
import type { Environment } from "../models.js";
import { dockerExec, isContainerRunning } from "./container-exec.js";
import type { CoordinatorConversation } from "@orkestrator/protocol/coordinator";
import {
  CONTAINER_WORKSPACE_PREPARE_COMMAND,
  CONTAINER_WORKSPACE_PREPARE_OK_SENTINEL,
  CONTAINER_WORKSPACE_PREPARE_SUPPORT_COMMAND,
  CONTAINER_WORKSPACE_PREPARE_SUPPORTED_SENTINEL,
} from "../containers/index.js";
import { LOCAL_SERVER_KINDS } from "../local-server-runtime.js";
import { noteGitMirrorCloneOutcome } from "../project-git-mirror.js";
import type { LocalServerKind } from "../local-server-runtime.js";
import type { CommandContext } from "./context.js";
import { bugReportIdFromRuntimeId } from "@orkestrator/protocol/bug-report";
import {
  coordinatorConversationIdFromRuntimeId,
  coordinatorIdFromRuntimeId,
} from "@orkestrator/protocol/coordinator";

/**
 * Local agent-server process lifecycle and the environment's baseline commit.
 *
 * A leaf. `environment.ts` needs exactly these from the server module
 * and nothing else, so hosting them in `servers.ts` - which legitimately
 * depends on `environment.ts` for ownership and teardown - made the two
 * modules mutually dependent. Nothing here may import `environment.ts`
 * or `servers.ts`.
 */

export function parseHeadCommit(stdout: string): string | undefined {
  const trimmed = stdout.trim();
  return /^[0-9a-f]{40}$/i.test(trimmed) ? trimmed : undefined;
}

export async function readLocalHeadCommit(worktreePath: string): Promise<string> {
  const { stdout } = await runCommand(
    "git",
    ["-C", worktreePath, "rev-parse", "--verify", "HEAD^{commit}"],
    { timeoutMs: 30_000 },
  );
  const commit = parseHeadCommit(stdout);
  if (!commit) {
    throw new Error(`Git returned an invalid HEAD commit for ${worktreePath}`);
  }
  return commit;
}

export async function readContainerHeadCommit(containerId: string): Promise<string | undefined> {
  const commit = await dockerExec(
    containerId,
    "git -C /workspace rev-parse --verify 'HEAD^{commit}'",
    30_000,
  );
  return parseHeadCommit(commit);
}

export async function prepareContainerWorkspace(
  containerId: string,
  onOutput?: (chunk: string) => void,
  projectRemote?: () => Promise<string | undefined>,
): Promise<string> {
  const support = await dockerExec(
    containerId,
    CONTAINER_WORKSPACE_PREPARE_SUPPORT_COMMAND,
    60_000,
  );
  if (!support.includes(CONTAINER_WORKSPACE_PREPARE_SUPPORTED_SENTINEL)) {
    throw new Error(
      `Container base image is out of date and cannot prepare the workspace safely. ` +
        `Rebuild it with \`mise run docker:build\` (${DOCKER_IMAGE}), then recreate this environment's container.`,
    );
  }

  const output = await dockerExec(
    containerId,
    CONTAINER_WORKSPACE_PREPARE_COMMAND,
    10 * 60_000,
  ).catch(async (error: unknown) => {
    // dockerExec normally returns stdout only. A failed clone leaves its
    // progress there and Git's diagnostic on stderr. Keep both on this
    // terminal, never in the lifecycle message or backend logs.
    if (error instanceof CommandFailedError) {
      const tail = [error.stdout, error.stderr]
        .map((text) => redactSecrets(text.slice(-8192)))
        .join("\n");
      onOutput?.(
        `${tail}\n[orkestrator] Workspace preparation failed${error.exitCode === null ? "" : ` with exit code ${error.exitCode}`}\n`,
      );
      // Only the actual preparation script, never a registry pull or
      // capability probe. Partial clones can need access again at checkout.
      if (classifyCommandFailure(error, { tools: ["docker", "git"] }).reason === "auth-failed") {
        const remote = await projectRemote?.();
        if (remote && parseGitHubRepositoryRemote(remote).ok) {
          throw new Error(ENVIRONMENT_LIFECYCLE_ERROR_MESSAGES.gitHubAccess, { cause: error });
        }
      }
    }
    throw error;
  });
  onOutput?.(output);
  if (!output.includes(CONTAINER_WORKSPACE_PREPARE_OK_SENTINEL)) {
    throw new Error(`Workspace preparation did not report completion for container ${containerId}`);
  }
  return output;
}

/**
 * Resolves and durably stores the commit an environment branched from.
 *
 * `onPrepareOutput` only fires for the caller that actually starts the work; a
 * caller that joins an in-flight capture gets the result but not the output,
 * because the output already belongs to the first caller's setup terminal.
 */
export async function establishCreatedFromCommit(
  environment: Environment,
  context: CommandContext,
  onPrepareOutput?: (chunk: string) => void,
): Promise<Environment> {
  if (environment.createdFromCommit) return environment;

  return context.runtime.environments.joinBaselineCapture(environment.id, async () => {
    const current = (await context.storage.getEnvironment(environment.id)) ?? environment;
    if (current.createdFromCommit) return current;

    let commit: string | undefined;
    if (current.environmentType === "local") {
      if (!current.worktreePath) {
        throw new Error(`Local environment worktree is not available: ${current.id}`);
      }
      commit = await readLocalHeadCommit(current.worktreePath);
    } else {
      if (!current.containerId) {
        throw new Error(`Environment has no container: ${current.id}`);
      }
      if (!(await isContainerRunning(current.containerId))) {
        throw new Error(`Container is not running: ${current.containerId}`);
      }
      const output = await prepareContainerWorkspace(
        current.containerId,
        onPrepareOutput,
        async () => (await context.storage.getProject(current.projectId))?.gitUrl,
      );
      await noteGitMirrorCloneOutcome(output, context.storage.getDataDir(), current.projectId);
      commit = await readContainerHeadCommit(current.containerId);
    }

    if (!commit) {
      throw new Error(`Could not resolve environment creation commit: ${current.id}`);
    }
    return context.storage.updateEnvironment(current.id, { createdFromCommit: commit });
  });
}

export async function ensureCreatedFromCommitBeforeSetup(
  environment: Environment,
  context: CommandContext,
  onPrepareOutput?: (chunk: string) => void,
): Promise<Environment> {
  if (environment.setupScriptsComplete || environment.createdFromCommit) return environment;
  return establishCreatedFromCommit(environment, context, onPrepareOutput);
}

export function localServerFields(kind: LocalServerKind): {
  port: keyof Environment;
  pid: keyof Environment;
} {
  if (kind === "opencode") return { port: "localOpencodePort", pid: "opencodePid" };
  if (kind === "claude") return { port: "localClaudePort", pid: "claudeBridgePid" };
  if (kind === "codex") return { port: "localCodexPort", pid: "codexBridgePid" };
  if (kind === "cursor") return { port: "localCursorPort", pid: "cursorBridgePid" };
  if (kind === "pi") return { port: "localPiPort", pid: "piBridgePid" };
  if (kind === "antigravity") {
    return { port: "localAntigravityPort", pid: "antigravityBridgePid" };
  }
  if (kind === "grok") return { port: "localGrokPort", pid: "grokBridgePid" };
  // Exhaustive: a new kind must name its own fields rather than fall through
  // to another provider's port and process record.
  const unhandled: never = kind;
  throw new Error(`No local server fields for ${String(unhandled)}`);
}

export function aggregateRejectedResults(
  results: PromiseSettledResult<unknown>[],
  message: string,
): void {
  const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
  if (errors.length > 0) throw new AggregateError(errors, message);
}

export async function stopLocalServerUnlocked(
  environmentId: string,
  context: CommandContext,
  kind: LocalServerKind,
): Promise<void> {
  const key = `${kind}:${environmentId}`;
  const localServers = context.runtime.localServers;
  const child = localServers.process(key);
  if (child) {
    await context.nativeAgents?.runtimeStopRequested(environmentId, kind);
    await localServers.terminate(key, child, "stop requested");
  }
  if (kind === "opencode") localServers.openCode2.forget(environmentId, child);
  const { port, pid } = localServerFields(kind);
  const fields = { [port]: null, [pid]: null };
  const coordinatorId = coordinatorIdFromRuntimeId(environmentId);
  const bugReportId = bugReportIdFromRuntimeId(environmentId);
  if (bugReportId) {
    // A report keeps one bridge identity, for its own agent; stopping any
    // other kind has nothing to clear.
    const report = await context.storage.bugReports.getBugReport(bugReportId);
    if (report?.agent === kind) {
      await context.storage.bugReports.mutateBugReport(bugReportId, (current) => {
        const { bridgePort: _port, bridgePid: _pid, ...rest } = current;
        return rest;
      });
    }
  } else if (coordinatorId) {
    const workspace = await context.storage.coordinators.getCoordinatorWorkspaceById(coordinatorId);
    const conversationId = coordinatorConversationIdFromRuntimeId(environmentId);
    if (conversationId) {
      context.controlMcp?.revokeCoordinatorCredentials(coordinatorId, conversationId);
    }
    if (
      workspace?.conversations.some((item) => item.id === conversationId && item.agent === kind)
    ) {
      await context.storage.coordinators.mutateCoordinatorWorkspace(
        workspace.projectId,
        (current) =>
          current && current.id === coordinatorId
            ? {
                ...current,
                conversations: current.conversations.map((conversation) =>
                  conversation.id === conversationId
                    ? { ...conversation, bridgePort: undefined, bridgePid: undefined }
                    : conversation,
                ),
                updatedAt: new Date().toISOString(),
              }
            : current,
      );
    }
  } else {
    await context.storage.updateEnvironment(environmentId, fields);
  }
}

export async function stopLocalServersForEnvironmentUnlocked(
  environmentId: string,
  context: CommandContext,
): Promise<void> {
  const results = await Promise.allSettled(
    LOCAL_SERVER_KINDS.map((kind) => stopLocalServerUnlocked(environmentId, context, kind)),
  );
  aggregateRejectedResults(
    results,
    `Failed to stop all local servers for environment: ${environmentId}`,
  );
}

/** The Environment-shaped bridge identity for one coordinator conversation. */
export function coordinatorBridgeEnvironmentFields(
  conversation: Pick<CoordinatorConversation, "agent" | "bridgePort" | "bridgePid">,
): Partial<Environment> {
  if (!conversation.agent) return {};
  const { port, pid } = localServerFields(conversation.agent);
  return { [port]: conversation.bridgePort, [pid]: conversation.bridgePid } as Partial<Environment>;
}

/** The inverse: read whichever field pair this conversation's agent writes. */
export function coordinatorBridgeIdentityFromEnvironment(
  agent: CoordinatorConversation["agent"],
  fields: Partial<Environment>,
): { bridgePort?: number; bridgePid?: number } {
  if (!agent) return {};
  const { port, pid } = localServerFields(agent);
  const portValue = fields[port];
  const pidValue = fields[pid];
  return {
    bridgePort: typeof portValue === "number" ? portValue : undefined,
    bridgePid: typeof pidValue === "number" ? pidValue : undefined,
  };
}
