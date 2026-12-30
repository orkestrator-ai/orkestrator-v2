import { promises as fs } from "node:fs";
import path from "node:path";
import { isActiveBuildPhase, type BuildPhase } from "@orkestrator/protocol/build-pipeline";
import { coordinatorRuntimeId } from "@orkestrator/protocol/coordinator";
import type { ArgsOf, ResultOf } from "@orkestrator/protocol/contract/command";
import {
  getProjectMoveCommand,
  startProjectMoveCommand,
} from "@orkestrator/protocol/contract/domains/projects";
import { canonicalWorktreePath } from "@orkestrator/protocol/node/worktree-paths";
import { redactSecrets } from "@orkestrator/protocol/secret-redaction";
import { defaultSessionRelocationHomes, relocateAgentSessionState } from "../environments/move.js";
import { environmentCleanupLedger } from "../environments/index.js";
import { stopGitFsmonitorDaemon } from "../git/index.js";
import { resolveProjectGitRoot } from "../project-git-root.js";
import type { Environment } from "../models.js";
import { comparableProjectPath } from "./projects.js";
import type { CommandContext } from "./context.js";
import type { CommandRegistrar, RegistryDependencies } from "./registry-types.js";
import { stopLocalServersForEnvironmentUnlocked } from "./local-server-lifecycle.js";
import {
  projectMoveJournal,
  removeEarlierMoveLeftovers,
  settleEarlierProjectMove,
} from "./project-move-journal.js";
import { configuredWorktreeLocations, resolveEnvironmentWorktreeRoot } from "../worktrees/index.js";
import {
  inside,
  moveDestination,
  moveProjectFiles,
  type MoveFileOptions,
} from "./project-move-files.js";

type Move = ArgsOf<typeof startProjectMoveCommand>;
type State = ResultOf<typeof getProjectMoveCommand>;

function phase(snapshot: unknown) {
  return String((snapshot as { phase?: unknown } | null)?.phase ?? "unknown");
}

function message(error: unknown) {
  return redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 4096);
}

async function assertIdle(
  context: CommandContext,
  projectId: string,
  environments: Environment[],
  coordinators: string[],
) {
  const { storage, runtime } = context;
  const blockers: string[] = [];
  for (const env of environments) {
    const operations = runtime.environments;
    if (
      (env.status !== "stopped" && env.status !== "error") ||
      env.lifecycleOperation ||
      env.worktreeMove ||
      env.deletionRequestedAt ||
      env.setupPhase === "running" ||
      operations.hasLifecycleWork(env.id) ||
      operations.setupSession(env.id)?.running ||
      operations.isDeleting(env.id) ||
      operations.isMerging(env.id) ||
      operations.fence.isBeingReplaced(env.id)
    ) {
      blockers.push(`environment ${env.name} (${env.lifecycleOperation ?? env.status})`);
    }
    if (
      env.agentActivityState === "working" ||
      env.agentActivityState === "waiting" ||
      context.userCommands?.hasRunning(env.id) ||
      runtime.tmux.sessions.activityState(env.id) !== "idle"
    )
      blockers.push(`agent or command in ${env.name}`);
  }
  for (const { record } of await storage.listBuildPipelineSummaries(projectId)) {
    const state = phase(record.snapshot);
    // A paused or failed pipeline can still have a worker or long check draining.
    const pipeline = record.snapshot as { sessions?: unknown[]; longChecks?: unknown[] } | null;
    const running = (entries: unknown) =>
      Array.isArray(entries) && entries.some((entry) => entry?.status === "running");
    if (
      isActiveBuildPhase(state as BuildPhase) ||
      running(pipeline?.sessions) ||
      running(pipeline?.longChecks)
    )
      blockers.push(`build pipeline ${record.id} (${state})`);
  }
  const owners = new Set(environments.map((env) => env.id));
  for (const workflow of await storage.listAllMultiReviewWorkflows()) {
    if (!owners.has(workflow.environmentId)) continue;
    const state = phase(workflow.snapshot);
    if (!["ready", "interactive", "completed", "failed", "cancelled", "paused"].includes(state))
      blockers.push(`Multi Review ${workflow.id} (${state})`);
  }
  for (const id of [...owners, ...coordinators]) {
    if (runtime.terminals.hasLiveSessionsForEnvironment(id)) {
      const name = environments.find((env) => env.id === id)?.name ?? "Coordinator";
      blockers.push(`terminal in ${name}`);
    }
    try {
      await context.nativeAgents?.assertEnvironmentIdleForMove(id);
    } catch (error) {
      const name = environments.find((env) => env.id === id)?.name ?? "Coordinator";
      blockers.push(`agent in ${name} (${message(error)})`);
    }
  }
  if (blockers.length)
    throw new Error(`Stop the following before moving this project: ${blockers.join(", ")}.`);
}

/**
 * Refuse a destination that another lifecycle owns or will create into: a
 * worktree (any project's, live or awaiting cleanup) is deleted with its
 * environment, so a checkout inside one would go with it; and a worktree base
 * inside the checkout would make every later local start fail.
 */
async function assertDestinationUnclaimed(
  context: CommandContext,
  projectId: string,
  expectedPath: string,
  to: string,
) {
  const { storage } = context;
  const config = await storage.loadConfig();
  const configured = configuredWorktreeLocations(config);
  const bases = [
    { path: await resolveEnvironmentWorktreeRoot(context), label: "the default worktree folder" },
    ...(configured.dev ? [{ path: configured.dev, label: "the development worktree folder" }] : []),
  ];
  const trees: { path: string; label: string }[] = [];
  for (const env of await storage.loadEnvironments()) {
    if (env.worktreeBaseDir)
      bases.push({ path: env.worktreeBaseDir, label: `the worktree folder of ${env.name}` });
    if (!env.worktreePath) continue;
    // The moving project's own checkout (its home) travels with the move.
    if (env.projectId === projectId && (env.projectHome || env.worktreePath === expectedPath))
      continue;
    trees.push({ path: env.worktreePath, label: `the worktree of ${env.name}` });
  }
  for (const entry of await environmentCleanupLedger(storage.getDataDir()).list()) {
    if (entry.worktreePath)
      trees.push({ path: entry.worktreePath, label: "a worktree awaiting deletion" });
    if (entry.worktreeRoot)
      bases.push({ path: entry.worktreeRoot, label: "a worktree folder awaiting cleanup" });
  }
  // An unreadable recorded path (an offline disk) still compares lexically.
  const canonical = (value: string) => {
    try {
      return canonicalWorktreePath(value);
    } catch {
      return path.resolve(value);
    }
  };
  for (const tree of trees) {
    const root = canonical(tree.path);
    if (inside(to, root) || inside(root, to))
      throw new Error(`The destination overlaps ${tree.label}. Choose another folder.`);
  }
  for (const base of bases) {
    if (inside(canonical(base.path), to))
      throw new Error(
        `The destination would contain ${base.label} (${base.path}). Choose another folder or change that worktree setting.`,
      );
  }
}

export async function moveProject(
  input: Move,
  context: CommandContext,
  options: MoveFileOptions & {
    invalidateDiscovery?: (id: string) => void;
    sessionHomes?: Awaited<ReturnType<typeof defaultSessionRelocationHomes>>;
  } = {},
) {
  const { storage, runtime } = context;
  const { projectId, expectedPath } = input;
  const fence = runtime.environments.fence;
  const release = runtime.environments.beginProjectMove(projectId);
  const held: string[] = [];
  let releaseUploads: (() => void) | undefined;
  let refresh = false;
  try {
    const project = await storage.getProject(projectId);
    if (!project?.localPath || project.localPath !== expectedPath)
      throw new Error("The project location has changed. Refresh project settings.");
    if (
      !path.isAbsolute(expectedPath) ||
      (await fs.lstat(path.resolve(expectedPath))).isSymbolicLink()
    )
      throw new Error("Choose the project's actual checkout before moving it.");
    const from = await resolveProjectGitRoot(storage, projectId);
    await removeEarlierMoveLeftovers(context, projectId);
    const to = await moveDestination(from, input.parent, input.folderName, storage.getDataDir());
    for (const other of await storage.loadProjects()) {
      if (other.id === projectId || !other.localPath) continue;
      const root = canonicalWorktreePath(other.localPath);
      if (inside(root, from) || inside(root, to) || inside(to, root))
        throw new Error(`The move would affect another project: ${other.name}.`);
    }
    await assertDestinationUnclaimed(context, projectId, expectedPath, to);
    const environments = await storage.getEnvironmentsByProject(projectId);
    const workspace = await storage.coordinators.getCoordinatorWorkspace(projectId);
    const coordinators =
      workspace?.conversations
        .filter((c) => !c.closedAt)
        .map((c) => coordinatorRuntimeId(workspace.id, c.id)) ?? [];
    const owners = new Set(environments.map((env) => env.id));
    const checkoutUsers = [
      ...coordinators,
      ...environments
        .filter((env) => env.projectHome || env.worktreePath === expectedPath)
        .map((env) => env.id),
    ];
    const key = `project-move:${projectId}`;
    for (const id of [key, ...owners, ...coordinators]) {
      if (!fence.beginMove(id)) throw new Error("Another move is already running.");
      held.push(id);
    }
    fence.bindMovePaths(key, [from, to]);
    // File transfers keep absolute targets from begin to commit or abort.
    const files = context.nodeCoordination?.files;
    releaseUploads = files?.reserveProjectMove?.(projectId, owners);
    await assertIdle(context, projectId, environments, coordinators);
    const move = async () => {
      if (
        (await storage.getProject(projectId))?.localPath !== expectedPath ||
        (await fs.realpath(expectedPath)) !== from
      )
        throw new Error("The project location has changed. Refresh project settings.");
      if (await storage.publicOperations.hasActiveProjectRemoval(projectId))
        throw new Error("Project removal is running.");
      const cleanup = await environmentCleanupLedger(storage.getDataDir()).list();
      if (
        cleanup.some(
          (entry) => entry.projectPath && canonicalWorktreePath(entry.projectPath) === from,
        )
      )
        throw new Error(
          "An environment deletion still needs this checkout. Finish cleanup before moving.",
        );
      for (const id of checkoutUsers) {
        context.previews?.registry.beforeEnvironmentTargetChange(id);
        options.invalidateDiscovery?.(id);
        await runtime.localServers.enqueueEnvironmentOperation(id, () =>
          stopLocalServersForEnvironmentUnlocked(id, context),
        );
      }
      refresh = true;
      runtime.diffStats.invalidatePendingSync();
      runtime.prMonitor.invalidatePendingSync();
      for (const env of environments) runtime.diffStats.service.pause(env.id);
      runtime.diffStats.gitFetchScheduler.forget(expectedPath);
      await settleEarlierProjectMove(context, projectId);
      await stopGitFsmonitorDaemon(from);
      const warnings: string[] = [];
      const warning = await moveProjectFiles(
        from,
        to,
        async () => {
          await assertIdle(
            context,
            projectId,
            await storage.getEnvironmentsByProject(projectId),
            coordinators,
          );
          if (!context.environmentLifecycleTasks.isAccepting())
            throw new Error("Backend is shutting down.");
          // Throws only before COMMIT. A notification failure after it is
          // reported separately so the files are never rolled back under it.
          const { notifyError } = await storage.commitProjectMove(
            projectId,
            expectedPath,
            to,
            owners,
          );
          if (notifyError)
            warnings.push("Folder moved. Refresh the project to see the updated location.");
        },
        {
          ...options,
          projectId,
          expectedPath,
          sessionOwners: checkoutUsers,
          journal: options.journal ?? projectMoveJournal(storage.getDataDir(), projectId),
        },
      );
      if (warning) warnings.push(warning);
      for (const id of checkoutUsers) {
        try {
          const homes = options.sessionHomes ?? (await defaultSessionRelocationHomes(id, context));
          const failed = await relocateAgentSessionState([expectedPath, from], to, homes);
          if (failed.length)
            warnings.push(`Could not relocate session history for ${failed.join(", ")}.`);
        } catch (error) {
          warnings.push(message(error));
        }
      }
      return { localPath: to, message: warnings.join(" ") };
    };
    // A clone into the vacated source could otherwise prevent rollback. Acquire
    // both creation leases in a stable order, even for opposing moves.
    const [first, second] = [comparableProjectPath(from), comparableProjectPath(to)].sort();
    return await storage.withProjectCreationLock(first!, () =>
      storage.withProjectCreationLock(second!, () =>
        context.projectGit ? context.projectGit.withProjectMove(projectId, move) : move(),
      ),
    );
  } finally {
    for (const id of held) fence.endMove(id);
    releaseUploads?.();
    release();
    if (refresh)
      await Promise.allSettled([
        runtime.diffStats.sync(context),
        runtime.prMonitor.sync(context),
        // A template watch dropped while the checkout was absent is rebound
        // at whichever root won, including after a rollback.
        context.graphTemplates?.projectTemplates.rebind(projectId),
      ]);
  }
}

/** A disconnected window can follow the same move after remounting. No automatic retry. */
export function registerProjectMoveCommands(
  register: CommandRegistrar,
  { extensionDiscoveryCache }: RegistryDependencies,
) {
  const jobs = new Map<string, { input: Move; state: State }>();
  register(getProjectMoveCommand, async ({ projectId }, { storage }) => {
    const project = await storage.getProject(projectId);
    if (!project) throw new Error("Project not found on this machine.");
    const job = jobs.get(projectId);
    if (!job) return { state: "idle" as const, localPath: project.localPath };
    // The latest outcome stays readable under its request key, including a
    // refusal because the location changed; localPath is always the current one.
    return {
      ...job.state,
      localPath: project.localPath,
    };
  });
  register(startProjectMoveCommand, (input, context) => {
    if (
      !input.requestKey ||
      input.requestKey.length > 200 ||
      input.projectId.length > 256 ||
      input.expectedPath.length > 4096 ||
      input.parent.length > 4096 ||
      input.folderName.length > 255
    )
      throw new Error("Invalid project move request.");
    const { projectId, requestKey } = input;
    const previous = jobs.get(projectId);
    if (previous?.input.requestKey === requestKey) {
      if (
        previous.input.expectedPath !== input.expectedPath ||
        previous.input.parent !== input.parent ||
        previous.input.folderName !== input.folderName
      )
        throw new Error("Move request key already used.");
      return previous.state;
    }
    if (previous?.state.state === "running")
      throw new Error("A move is already running for this project.");
    if (jobs.size >= 50) {
      const finished = Array.from(jobs).find(([, job]) => job.state.state !== "running");
      if (!finished) throw new Error("Too many moves in progress. Try later.");
      jobs.delete(finished[0]);
    }
    const job: { input: Move; state: State } = {
      input,
      state: { state: "running", requestKey, localPath: input.expectedPath },
    };
    const task = context.environmentLifecycleTasks.admit(() =>
      moveProject(input, context, {
        invalidateDiscovery: (id) => extensionDiscoveryCache.invalidate(id),
      }),
    );
    jobs.set(projectId, job);
    void task.then(
      (result) => {
        job.state = {
          state: "completed",
          requestKey,
          localPath: result.localPath,
          ...(result.message ? { message: result.message.slice(0, 4096) } : {}),
        };
      },
      (error) => {
        job.state = {
          state: "failed",
          requestKey,
          localPath: input.expectedPath,
          message: message(error),
        };
      },
    );
    return job.state;
  });
}
