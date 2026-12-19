import { homedir } from "node:os";
import { stat } from "node:fs/promises";

import {
  cancelUserCommandCommand,
  listHumanPromptsCommand,
  listUserCommandsCommand,
  runUserCommandCommand,
  writeUserCommandInputCommand,
} from "@orkestrator/protocol/contract/domains/terminals";
import {
  ORKESTRATOR_WORKSPACE_ID,
  coordinatorConversationIdFromRuntimeId,
  coordinatorIdFromRuntimeId,
} from "@orkestrator/protocol/coordinator";

import {
  activeAgentAccountShellEnvironment,
  stripInheritedAgentCredentials,
} from "../agent-accounts/index.js";
import { envWithManagedBinaries } from "./agent-support.js";
import { localEnvironmentIsolationEnv, withEnvironmentIsolation } from "../environments/index.js";
import type { CommandContext } from "./context.js";

import { ASYNC_HANDLER } from "./registry-async-decode.js";
import type { CommandRegistrar } from "./registry-types.js";
import {
  assertEnvironmentDeletionNotRequested,
  resolveLocalShellPath,
  terminalEnv,
} from "./terminal.js";
import { asBoolean } from "./validation.js";
import { lowPriorityCommand } from "../process-priority.js";
import { spawnPty } from "../pty.js";
import { spawnContainerUserCommand } from "../user-command-container.js";
import { UserCommandError, type UserCommandLaunch } from "../user-commands.js";

/**
 * Commands behind the composer's `!` prefix (see `user-commands.ts`).
 *
 * Only the composer calls these: they run a command *as the user*. They are
 * deliberately not reachable from the Control MCP or the agent tools, and the
 * agent dispatch path never interprets a leading `!` itself, so an agent
 * cannot use them to run something in a coordinator's checkout.
 */

async function userCommandLocation(context: CommandContext, projectId: string) {
  return projectId === ORKESTRATOR_WORKSPACE_ID
    ? { localPath: homedir() }
    : context.storage.getProject(projectId);
}

const COLS = 120;
const ROWS = 40;

function service(context: CommandContext) {
  if (!context.userCommands) {
    throw new UserCommandError("unavailable", "User commands are not available on this backend.");
  }
  return context.userCommands;
}

/**
 * Where a tab's `!` commands run.
 *
 * - An environment tab: its workspace, as a terminal tab there would — the
 *   worktree with the user's login shell and managed binaries, or the
 *   container as the `node` user in `/workspace`.
 * - A coordinator conversation: the project's own checkout on this node, as
 *   the user. The Orkestrator home conversation has no project and runs in
 *   the command node's home directory instead (`userCommandLocation`). The
 *   coordinator's agent stays read-only; this is the person acting, the same
 *   as typing in a terminal there (docs/architecture/coordinator.md,
 *   "User `!` commands").
 */
export async function resolveUserCommandLaunch(
  context: CommandContext,
  environmentId: string,
  tabId?: string,
): Promise<UserCommandLaunch> {
  const release = context.runtime.environments.fence.beginAgentWork(environmentId);
  try {
    context.runtime.environments.assertNotDeleting(environmentId);
    const launch = await resolveLaunch(context, environmentId);
    // Account setup may await for an arbitrary time. Re-read ownership and path
    // after it completes, while move admission is still held.
    context.runtime.environments.assertNotDeleting(environmentId);
    context.runtime.environments.fence.assertAcceptsAgentWork(environmentId);
    const coordinatorId = coordinatorIdFromRuntimeId(environmentId);
    if (coordinatorId) {
      const workspace =
        await context.storage.coordinators.getCoordinatorWorkspaceById(coordinatorId);
      const conversationId = coordinatorConversationIdFromRuntimeId(environmentId);
      const project = workspace ? await userCommandLocation(context, workspace.projectId) : null;
      if (
        !workspace?.conversations.some((item) => item.id === conversationId && !item.closedAt) ||
        project?.localPath !== launch.cwd
      ) {
        throw new UserCommandError(
          "unavailable",
          "This coordinator conversation or checkout is unavailable.",
        );
      }
    } else {
      const environment = await context.storage.getEnvironment(environmentId);
      if (!environment)
        throw new UserCommandError("unavailable", "That environment no longer exists.");
      assertEnvironmentDeletionNotRequested(environment, environmentId);
      if (tabId && environment.tabTeardownIntents?.[tabId]) {
        throw new UserCommandError("unavailable", "This tab is closing.");
      }
      if (
        environment.worktreeMove ||
        environment.lifecycleOperation ||
        environment.status === "stopping" ||
        environment.status === "creating"
      ) {
        throw new UserCommandError(
          "unavailable",
          "This environment has a pending lifecycle operation.",
        );
      }
      if (
        launch.target === "container" &&
        (environment.containerId !== launch.containerId || environment.status !== "running")
      ) {
        throw new UserCommandError(
          "unavailable",
          "The environment container changed. Retry the command.",
        );
      }
      if (launch.target === "worktree" && environment.worktreePath !== launch.cwd) {
        throw new UserCommandError(
          "unavailable",
          "The environment workspace changed. Retry the command.",
        );
      }
    }
    if (
      launch.target !== "container" &&
      !(await stat(launch.cwd).catch(() => null))?.isDirectory()
    ) {
      throw new UserCommandError("unavailable", "The command checkout does not exist.");
    }
    context.runtime.environments.assertNotDeleting(environmentId);
    context.runtime.environments.fence.assertAcceptsAgentWork(environmentId);
    return {
      ...launch,
      release,
      spawn: (command) => {
        // No await between this liveness check and process creation.
        context.runtime.environments.assertNotDeleting(environmentId);
        context.runtime.environments.fence.assertAcceptsAgentWork(environmentId);
        return launch.spawn(command);
      },
    };
  } catch (error) {
    release();
    throw error;
  }
}

async function resolveLaunch(
  context: CommandContext,
  environmentId: string,
): Promise<UserCommandLaunch> {
  const coordinatorId = coordinatorIdFromRuntimeId(environmentId);
  if (coordinatorId) {
    const workspace = await context.storage.coordinators.getCoordinatorWorkspaceById(coordinatorId);
    const conversationId = coordinatorConversationIdFromRuntimeId(environmentId);
    const conversation = workspace?.conversations.find(
      (item) => item.id === conversationId && !item.closedAt,
    );
    if (!workspace || !conversation) {
      throw new UserCommandError("unavailable", "This coordinator conversation is closed.");
    }
    // The Orkestrator home conversation has no project: its `!` commands run
    // in the command node's home directory, independently of the agent.
    const project = await userCommandLocation(context, workspace.projectId);
    if (!project?.localPath) {
      throw new UserCommandError("unavailable", "This project has no checkout on this machine.");
    }
    return localLaunch(context, "project-checkout", project.localPath);
  }

  context.runtime.environments.assertNotDeleting(environmentId);
  const environment = await context.storage.getEnvironment(environmentId);
  if (!environment) throw new UserCommandError("unavailable", "That environment does not exist.");
  assertEnvironmentDeletionNotRequested(environment, environmentId);
  if (environment.environmentType === "local") {
    if (!environment.worktreePath) {
      throw new UserCommandError("unavailable", "The environment has no workspace yet.");
    }
    return localLaunch(
      context,
      "worktree",
      environment.worktreePath,
      await localEnvironmentIsolationEnv(environment, context.storage),
    );
  }
  if (!environment.containerId || environment.status !== "running") {
    throw new UserCommandError("unavailable", "Start the environment's container first.");
  }
  const containerId = environment.containerId;
  return {
    target: "container",
    containerId,
    cwd: "/workspace",
    spawn: (command) =>
      spawnContainerUserCommand(
        containerId,
        command,
        terminalEnv(withEnvironmentIsolation(process.env)),
      ),
  };
}

async function localLaunch(
  context: CommandContext,
  target: "worktree" | "project-checkout",
  cwd: string,
  isolation: Record<string, string> = {},
): Promise<UserCommandLaunch> {
  // The same environment a terminal tab gets: the user's own, plus managed
  // binaries, a worktree's isolation variables and the active agent accounts.
  const accounts = await activeAgentAccountShellEnvironment(context).catch(() => ({}));
  const env = {
    ...withEnvironmentIsolation(envWithManagedBinaries(context), isolation),
    ...accounts,
  };
  if ("CLAUDE_CONFIG_DIR" in accounts || "CODEX_HOME" in accounts) {
    stripInheritedAgentCredentials(env);
  }
  const shell = resolveLocalShellPath();
  return {
    target,
    cwd,
    spawn: (command) => {
      const lowered = lowPriorityCommand(shell, ["-lc", command]);
      return spawnPty(lowered.command, lowered.args, {
        cwd,
        cols: COLS,
        rows: ROWS,
        env: terminalEnv(env),
      });
    },
  };
}

export function registerUserCommandCommands(register: CommandRegistrar): void {
  register(
    runUserCommandCommand,
    async ({ environmentId, tabId, command }, context) =>
      service(context).run({ environmentId, tabId, command }),
    ASYNC_HANDLER,
  );
  register(listUserCommandsCommand, ({ environmentId, tabId }, context) => ({
    environmentId,
    tabId,
    commands: context.userCommands?.list(environmentId, tabId) ?? [],
  }));
  register(writeUserCommandInputCommand, ({ id, text, enter }, context) =>
    service(context).write(id, typeof text === "string" ? text : "", {
      enter: asBoolean(enter, true),
    }),
  );
  register(
    cancelUserCommandCommand,
    async ({ id }, context) => service(context).cancel(id),
    ASYNC_HANDLER,
  );
  register(listHumanPromptsCommand, ({ environmentIds, tabId }, context) => ({
    prompts:
      context.humanPrompts?.list({
        ...(Array.isArray(environmentIds)
          ? {
              environmentIds: environmentIds
                .filter((value): value is string => typeof value === "string")
                .slice(0, 500),
            }
          : {}),
        ...(typeof tabId === "string" ? { tabId } : {}),
      }) ?? [],
  }));
}
