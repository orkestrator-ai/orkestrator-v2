import { coordinatorRuntimeId } from "@orkestrator/protocol/coordinator";
import type { BuildPipelineAgent } from "@orkestrator/protocol/build-pipeline";
import { coordinatorPlatformAllowed } from "./coordinator/index.js";
import { paneLayoutLeaves } from "./storage/index.js";
import { LOCAL_SERVER_KINDS } from "./local-server-runtime.js";
import { pathExists } from "./shell.js";
import { cleanupEnvironmentTmux } from "./tmux/index.js";
import { assertEnvironmentDeletionNotRequested, type CommandContext } from "./commands/index.js";
import { assertDockerContainerOwned } from "./commands/environment.js";
import { stopLocalServerUnlocked } from "./commands/local-server-lifecycle.js";

async function stopManagedTmux(id: string, context: CommandContext): Promise<void> {
  // A detached tmux session can outlive the backend that tracked it. Avoid
  // requiring tmux on machines that only run native agents.
  if (!context.runtime.tmux.sessions.environmentSessions(id).length) {
    const layout = await context.storage.getPaneLayout(id);
    if (
      !layout ||
      !paneLayoutLeaves(layout.root).some((leaf) =>
        leaf.tabs.some((tab) => tab.type === "claude-tmux"),
      )
    )
      return;
  }
  await cleanupEnvironmentTmux(id, context, { requireStopped: true });
}

/**
 * Fence submissions, including queued mail, while replacing exactly one
 * runtime. Don't wait for a provider to acknowledge a cancel: a hung provider
 * is the reason to restart. The existing process owners enforce tree teardown.
 */
async function restartRuntime(
  id: string,
  context: CommandContext,
  agents: readonly BuildPipelineAgent[],
  replace: () => Promise<void>,
) {
  const { fence } = context.runtime.environments;
  await fence.withBackendRestart(id, async () => {
    const release = context.userCommands?.beginOwnerClose(id);
    try {
      await context.nativeAgents?.runtimeStopRequested(id);
      context.humanPrompts?.clearEnvironment(id);
      const sessions = await context.storage.listNativeAgentSessions();
      const cleanup = await Promise.allSettled([
        context.userCommands?.terminateForEnvironment(id),
        ...sessions
          .filter((session) => session.environmentId === id)
          .map((session) => context.suborks?.stopForSession(session.key)),
        context.runtime.terminals.terminateSessionsForEnvironment(id).then((survivors) => {
          if (survivors.length)
            throw new Error("A terminal process did not stop. Retry the restart.");
        }),
        stopManagedTmux(id, context),
      ]);
      // A stuck auxiliary command must not prevent the bridge stop itself.
      context.resetWorkflowProviders?.(id);
      await replace();
      const results = await Promise.allSettled(
        agents.map((agent) => context.nativeAgents?.startRuntimeProvider(id, agent)),
      );
      const failed = [...cleanup, ...results].find((result) => result.status === "rejected");
      if (failed) throw failed.reason;
    } finally {
      release?.();
      context.storage.announceNativeAgentSessionProjection(id, "runtime-stopped");
    }
  });
}

/** Called inside the same owner operation and lifecycle queue as stop/start. */
export async function restartEnvironmentBackend(
  id: string,
  context: CommandContext,
  stopAndStart: () => Promise<void>,
) {
  const environment = await context.storage.getEnvironment(id);
  if (!environment) throw new Error("Environment no longer exists");
  context.runtime.environments.assertProjectStationary(environment.projectId);
  context.runtime.environments.assertNotDeleting(id);
  assertEnvironmentDeletionNotRequested(environment, id);
  const servers = context.runtime.localServers;
  const agents = new Set(context.nativeAgents?.cachedAgents(id));
  if (environment.containerId) {
    await assertDockerContainerOwned(environment.containerId, context);
    for (const agent of LOCAL_SERVER_KINDS) {
      if (servers.containerConnections.checked(agent, environment.containerId)) agents.add(agent);
    }
  } else if (environment.environmentType === "local") {
    if (!environment.worktreePath || !(await pathExists(environment.worktreePath)))
      throw new Error("The local workspace is unavailable. Restore it before restarting.");
    for (const agent of LOCAL_SERVER_KINDS) {
      if (servers.process(`${agent}:${id}`)) agents.add(agent);
    }
  }
  await restartRuntime(id, context, Array.from(agents), async () => {
    if (environment.containerId)
      servers.containerConnections.forget(undefined, environment.containerId);
    await stopAndStart();
  });
}

/** Coordinator tabs have independent process trees, credentials and session mappings. */
export async function restartCoordinatorBackend(
  projectId: string,
  conversationId: string,
  context: CommandContext,
) {
  const { coordinators, nativeAgents } = context;
  if (!coordinators || !nativeAgents) throw new Error("Coordinator service is unavailable");
  context.runtime.environments.assertProjectStationary(projectId);
  const workspace = await context.storage.coordinators.getCoordinatorWorkspace(projectId);
  const item = workspace?.conversations.find(
    (entry) => entry.id === conversationId && !entry.closedAt,
  );
  if (!workspace || !item?.agent)
    throw new Error("The assigned conversation is no longer available");
  if (workspace.lifecycleState !== "ready")
    throw new Error("Resume the Coordinator before restarting.");
  if (!(await coordinatorPlatformAllowed(context.storage, item.agent, projectId)))
    throw new Error("The assigned Coordinator platform is unavailable.");
  const id = coordinatorRuntimeId(workspace.id, item.id);
  const agent = item.agent;
  await restartRuntime(id, context, [agent], async () => {
    await context.runtime.localServers.enqueueEnvironmentOperation(id, () =>
      stopLocalServerUnlocked(id, context, agent),
    );
    await nativeAgents.environmentRuntimeStopped(id);
    if (item.startupError) await coordinators.retryConversation(projectId, conversationId);
  });
  const snapshot = await coordinators.get(projectId);
  if (!snapshot) throw new Error("Coordinator workspace was not found");
  return snapshot;
}
