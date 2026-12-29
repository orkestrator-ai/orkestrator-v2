import {
  arrangeOnOwner,
  launchOnOwner,
  observeOnOwner,
  runSingle,
} from "@/lib/portal/environment-work";
import type { InitialPromptImageAttachment } from "@/types";
import { environmentRequests, hydrationRequests } from "@/lib/hydration-request-limiter";
import { incompatibility } from "@orkestrator/protocol/contract/errors";
import { hydrationActivity } from "@/lib/hydration-activity";
import type { EnvironmentLaunchBase } from "@/lib/launch-base";
import type { AgentSettingsTier } from "@orkestrator/protocol/agent-settings";
import { systemApi } from "@/lib/node-scope/domains/system";
import { type AccountMachine } from "./agent-accounts";
import { conditionalListRead } from "./conditional-list-read";
import { projects as projectsDomain } from "@/lib/node-scope/domains/projects";
import type { DeclaredAptPackages } from "@orkestrator/protocol/apt-packages";
import type { ProjectArrangementIntent } from "@orkestrator/protocol/project-arrangement";
import type {
  ContainerLifecycleSnapshot,
  RebuildPreview,
  RecreateEnvironmentIntent,
} from "@orkestrator/protocol/container-lifecycle";
import type {
  CredentialRevocationResult,
  EnvironmentInputStatus,
  EnvironmentNetworkPolicy,
  RecoveryCopyList,
} from "@orkestrator/protocol/container-recovery";
import type {
  GitHubCloneAccount,
  GitHubCloneRepositoryList,
} from "@orkestrator/protocol/github-clone";
import type {
  Project,
  Environment,
  EnvironmentType,
  EnvironmentStatus,
  NetworkAccessMode,
  PortMapping,
  PrState,
  StartEnvironmentResult,
} from "@/types";
import {
  isScopedResourceRevisionManifest,
  isScopedResourceSnapshotBatch,
  SCOPED_RESOURCE_SNAPSHOT_BATCH_MAX_BYTES,
  type ResourceChange,
  type ScopedResourceSnapshotBatch,
  type ScopedResourceRevisionManifest,
  type ResourceRevisionMap,
} from "@orkestrator/protocol/resource-events";
import {
  environmentsClient,
  type listUnfinishedDeletionsCommand,
} from "@orkestrator/protocol/contract/domains/environments";
import type { ResultOf } from "@orkestrator/protocol/contract/command";
import { commandBackendClient, type BackendClient, machineBackendClient } from "./client";
import { domainApi } from "@/lib/node-scope/domains/domain-api";
/** PR detection result containing URL, state, and merge conflict status */

export interface PrDetectionResult {
  url: string;
  state: PrState;
  hasMergeConflicts: boolean | null;
}

// Typed command wrapper for the Electron backend.

// --- Project Commands ---

// --- Environment Commands ---

/** What `createEnvironment` can record about the environment's first agent. */
export interface CreateEnvironmentLaunch {
  start?: boolean;
  initialPromptAttachments?: InitialPromptImageAttachment[];
  agentSettings?: AgentSettingsTier;
  interactionMode?: Environment["interactionMode"];
  pendingAgentLaunch?: boolean;
  initialAgentModel?: string;
  initialReasoningEffort?: string;
  initialFastMode?: boolean;
}

/** Only what was given: an absent field leaves the create command's default. */
function createEnvironmentLaunchArgs(launch: CreateEnvironmentLaunch | undefined) {
  if (!launch) return {};
  return {
    ...(launch.agentSettings !== undefined ? { agentSettings: launch.agentSettings } : {}),
    // Never arm an older node that cannot store the mode with the launch.
    ...(launch.interactionMode
      ? {
          promptLaunch: {
            interactionMode: launch.interactionMode,
            pendingAgentLaunch: launch.pendingAgentLaunch === true,
          },
        }
      : typeof launch.pendingAgentLaunch === "boolean"
        ? { pendingAgentLaunch: launch.pendingAgentLaunch }
        : {}),
    ...(launch.pendingAgentLaunch && launch.initialAgentModel
      ? { initialAgentModel: launch.initialAgentModel }
      : {}),
    ...(launch.pendingAgentLaunch && launch.initialReasoningEffort
      ? { initialReasoningEffort: launch.initialReasoningEffort }
      : {}),
    // A boolean check, not truthiness: an explicit Normal is a choice.
    ...(launch.pendingAgentLaunch && typeof launch.initialFastMode === "boolean"
      ? { initialFastMode: launch.initialFastMode }
      : {}),
  };
}

export type UnfinishedDeletion = ResultOf<typeof listUnfinishedDeletionsCommand>[number];

export interface RecreateEnvironmentOptions {
  /**
   * `preserve` copies the workspace and provider state into a new container
   * and commits it only after verification; it is refused, with nothing
   * changed, where the image or engine cannot preserve them. `discard`
   * deletes the container and everything in its filesystem.
   */
  intent: RecreateEnvironmentIntent;
  /** The container the user reviewed; a different runtime conflicts. */
  expectedContainerId: string | null;
  /** Preserve only: proceed when Docker host free space cannot be measured. */
  allowUnknownCapacity?: boolean;
  /** Discard only: keep the current container and files as a recovery copy. */
  keepRecoveryCopy?: boolean;
}

// --- Terminal Commands ---

/**
 * This file's commands on `client`'s node (plan item 3002). A scoped store or
 * service passes its own node's client; the named exports below are this
 * over the window's command scope.
 */
/**
 * Arguments every environment list read sends: rows leave out an opening
 * prompt no launch can still read (`hasInitialPrompt` stands in for it).
 */
const LIST_ROW_ARGS = { omitSettledInitialPrompt: true } as const;

/** What a conditional list read names: the generation and revision its copy was read at. */
export interface ListRevisionKnowledge {
  generation: string;
  revision: string;
}

/**
 * A conditional list read's answer: `unchanged` (keep the copy), or the rows
 * with the generation and revision they were read at (`null` from a backend
 * that answered the bare list).
 */
export type ConditionalListRead<T> =
  | { status: "unchanged"; generation: string; revision: string }
  | { status: "changed"; rows: T[]; knowledge: ListRevisionKnowledge | null };

/**
 * Names no copy: generations are random 128-bit values, so a read that sends
 * it is answered with the list and the revision it was read at.
 */
export const UNKNOWN_LIST_REVISION: ListRevisionKnowledge = Object.freeze({
  generation: "0".repeat(32),
  revision: "0".repeat(32),
});

/** The node predates backend-started toolbar Git workflows and needs an update. */
export class GitWorkflowsUnsupportedError extends Error {
  constructor() {
    super(
      "This node's Orkestrator is too old to start Create PR, Push, Resolve or Review from the toolbar. Update the node and try again.",
    );
    this.name = "GitWorkflowsUnsupportedError";
  }
}

export function createProjectsEnvironmentsApi(client: BackendClient) {
  // The `projects` domain (plan item 7005): typed, decoded results.
  const projects = projectsDomain(client);
  // The `environments` domain (plan item 7003): typed, decoded results.
  const environments = () => domainApi(client, environmentsClient);
  const environmentsOn = (machine: AccountMachine) =>
    machine === undefined
      ? environments()
      : domainApi(machineBackendClient(client, machine), environmentsClient);

  async function getScopedResourceRevisionManifest(
    knownGeneration?: string,
    cursor = 0,
    knownRevisions: Partial<ResourceRevisionMap> = {},
    highWater?: number,
  ): Promise<ScopedResourceRevisionManifest> {
    const response = await systemApi(client).get_scoped_resource_revision_manifest({
      ...(knownGeneration === undefined ? {} : { knownGeneration }),
      cursor,
      knownRevisions,
      ...(highWater === undefined ? {} : { highWater }),
    });
    if (!isScopedResourceRevisionManifest(response)) {
      throw new Error("Invalid scoped resource revision manifest response");
    }
    return response;
  }

  async function getScopedResourceSnapshots(
    changes: ResourceChange[],
  ): Promise<ScopedResourceSnapshotBatch> {
    const response = await systemApi(client).get_scoped_resource_snapshots({ changes });
    if (
      new TextEncoder().encode(JSON.stringify(response)).byteLength >
      SCOPED_RESOURCE_SNAPSHOT_BATCH_MAX_BYTES
    ) {
      throw new Error("Scoped resource snapshot batch response exceeded its limit");
    }
    if (!isScopedResourceSnapshotBatch(response)) {
      throw new Error("Invalid scoped resource snapshot batch response");
    }
    return response;
  }

  /** `get_projects` without a known revision: always the list. */
  function projectList(answer: Awaited<ReturnType<ReturnType<typeof projects>["get_projects"]>>) {
    if (Array.isArray(answer)) return answer;
    throw new Error("Invalid projects response");
  }

  async function getProjects(machine?: AccountMachine): Promise<Project[]> {
    return projectList(
      await (
        machine === undefined ? projects() : projectsDomain(machineBackendClient(client, machine))()
      ).get_projects({}),
    );
  }

  /**
   * The projects, conditionally on a known manifest generation and revision
   * (`knownManifestGeneration`, `knownResourceRevision`): `unchanged` when the
   * caller's copy is current, else the list with the revision it was read at.
   * An older backend that answers the bare list gives `revision: null`.
   */
  async function getProjectsConditional(
    known: ListRevisionKnowledge,
  ): Promise<ConditionalListRead<Project>> {
    const answer: unknown = await projects().get_projects({
      knownManifestGeneration: known.generation,
      knownResourceRevision: known.revision,
    });
    return conditionalListRead<Project>(answer, "get_projects");
  }

  async function addProject(
    gitUrl: string,
    localPath?: string,
    cloneOnly?: boolean,
  ): Promise<Project> {
    return projects().add_project({
      gitUrl,
      localPath,
      ...(cloneOnly === undefined ? {} : { cloneOnly }),
    });
  }

  async function createProjectFromScratch(localPath: string): Promise<Project> {
    return projects().create_project_from_scratch({ localPath });
  }

  async function listGitHubCloneAccounts(): Promise<GitHubCloneAccount[]> {
    return projects().list_github_clone_accounts({});
  }

  async function listGitHubCloneRepositories(
    owner: string,
    cursor?: string,
  ): Promise<GitHubCloneRepositoryList> {
    return projects().list_github_clone_repositories({
      owner,
      ...(cursor === undefined ? {} : { cursor }),
    });
  }

  function getSettingsSave(args: Parameters<ReturnType<typeof projects>["get_settings_save"]>[0]) {
    return projects().get_settings_save(args);
  }
  function saveWorkspaceSettings(
    args: Parameters<ReturnType<typeof projects>["save_workspace_settings"]>[0],
  ) {
    return projects().save_workspace_settings(args);
  }
  /**
   * Toolbar Git workflows are started by the backend. A node from before
   * those commands answers `unknown-command`; this becomes
   * {@link GitWorkflowsUnsupportedError}, so the toolbar can say the node
   * needs an update instead of reporting a generic failure.
   */
  async function getGitWorkflow(
    args: Parameters<ReturnType<typeof projects>["get_git_workflow"]>[0],
  ) {
    try {
      return await projects().get_git_workflow(args);
    } catch (error) {
      if (incompatibility(error, "get_git_workflow")?.code === "unknown-command")
        throw new GitWorkflowsUnsupportedError();
      throw error;
    }
  }
  async function startGitWorkflow(
    args: Parameters<ReturnType<typeof projects>["start_git_workflow"]>[0],
  ) {
    try {
      return await projects().start_git_workflow(args);
    } catch (error) {
      if (incompatibility(error, "start_git_workflow")?.code === "unknown-command")
        throw new GitWorkflowsUnsupportedError();
      throw error;
    }
  }
  function getProjectRemoval(projectId: string, requestId?: string) {
    return projects().get_project_removal({ projectId, ...(requestId ? { requestId } : {}) });
  }
  function startProjectRemoval(
    projectId: string,
    requestId: string,
    namespace: string,
    token: string,
  ) {
    return projects().start_project_removal({ projectId, requestId, namespace, token });
  }

  async function removeProject(projectId: string): Promise<void> {
    return projects().remove_project({ projectId });
  }

  async function reorderProjects(projectIds: string[]): Promise<Project[]> {
    return projects().reorder_projects({ projectIds });
  }

  async function updateProject(
    projectId: string,
    updates: Partial<Pick<Project, "name" | "gitUrl" | "localPath" | "folder" | "icon">>,
  ): Promise<Project> {
    return projects().update_project({ projectId, updates });
  }

  /**
   * Points the project checkout's GitHub SSH `origin` at HTTPS, after the
   * backend checked HTTPS works there. Offered when a start could not reach
   * the remote over SSH (`lifecycleRemedy: "use-https"`).
   */
  async function switchProjectRemoteToHttps(
    projectId: string,
  ): Promise<{ remoteUrl: string; changed: boolean }> {
    return projects().use_https_git_remote({ projectId });
  }

  /**
   * How many `root` setup steps the project's default branch names, read by
   * the machine from its checkout (`null` when it cannot tell). Root steps run
   * only with full network access, so launchers warn before a restricted
   * container is created. A machine without the command answers
   * `unknown-command`; callers treat any failure as "cannot tell".
   */
  async function getProjectSetupRequirements(
    projectId: string,
  ): Promise<{ rootSteps: number | null; aptPackages?: DeclaredAptPackages | null }> {
    return projects().get_project_setup_requirements({ projectId });
  }

  /** Sends a sidebar gesture for the backend to resolve against its current projects. */
  async function arrangeProjectsByIntent(intent: ProjectArrangementIntent): Promise<Project[]> {
    return projects().arrange_projects_by_intent({ intent });
  }

  /** Bounded with the other hydration reads (`hydration-request-limiter.ts`). */
  async function getEnvironments(projectId: string): Promise<Environment[]> {
    return environmentRequests.run(() =>
      hydrationRequests.run(async () => {
        const answer = await environments().getEnvironments({ projectId, ...LIST_ROW_ARGS });
        // Without a known revision the backend always answers the list.
        if (Array.isArray(answer)) return answer;
        throw new Error("get_environments answered conditionally without a known revision");
      }),
    );
  }

  /**
   * `getEnvironments` (the container status reconciled first), conditionally
   * on a known manifest generation and revision of the environment collection
   * (plan item 2005, PL-1). An older backend ignores the knowledge and answers
   * the list, which reads as `changed` with no knowledge.
   */
  async function getEnvironmentsConditional(
    projectId: string,
    known: ListRevisionKnowledge,
  ): Promise<ConditionalListRead<Environment>> {
    return environmentRequests.run(() =>
      hydrationRequests.run(async () =>
        conditionalListRead<Environment>(
          await environments().getEnvironments({
            projectId,
            ...LIST_ROW_ARGS,
            knownManifestGeneration: known.generation,
            knownResourceRevision: known.revision,
          }),
          "get_environments",
        ),
      ),
    );
  }

  /**
   * The key this node's backend process gives for the renderer's sealed list
   * cache (`list-cache.ts`), as raw bytes. An older backend refuses the
   * command as unknown.
   */
  async function getListCacheKey(): Promise<string> {
    const answer = await projects().get_list_cache_key({});
    if (typeof answer?.key !== "string") throw new Error("Invalid get_list_cache_key response");
    return answer.key;
  }

  /**
   * Read the persisted environment list without reconciling Docker state.
   * Intended for frequent cross-client snapshot refreshes. Bounded with the
   * other hydration reads.
   */
  async function getEnvironmentSnapshots(projectId: string): Promise<Environment[]> {
    return hydrationActivity.track(() =>
      hydrationRequests.run(async () => {
        const snapshot = await environments().getEnvironmentSnapshots({
          projectId,
          ...LIST_ROW_ARGS,
        });
        // Without a known revision the backend always answers the list.
        if (Array.isArray(snapshot)) return snapshot;
        // The `{ unchanged, digest }` form answers only a node summary read's `knownDigest`.
        if ("status" in snapshot && snapshot.status === "changed") return snapshot.snapshot;
        throw new Error("get_environment_snapshots answered unchanged without a known revision");
      }),
    );
  }

  /**
   * `getEnvironmentSnapshots`, conditionally on a known manifest generation
   * and revision of the environment collection (`getProjectsConditional`).
   */
  async function getEnvironmentSnapshotsConditional(
    projectId: string,
    known: ListRevisionKnowledge,
  ): Promise<ConditionalListRead<Environment>> {
    return hydrationActivity.track(() =>
      hydrationRequests.run(async () =>
        conditionalListRead<Environment>(
          await environments().getEnvironmentSnapshots({
            projectId,
            ...LIST_ROW_ARGS,
            knownManifestGeneration: known.generation,
            knownResourceRevision: known.revision,
          }),
          "get_environment_snapshots",
        ),
      ),
    );
  }

  /**
   * Read one persisted environment, as `getEnvironmentSnapshots` lists it; `null`
   * when it no longer exists. Backends before this command reject it as unknown.
   */
  async function getEnvironmentSnapshot(
    environmentId: string,
    machine?: AccountMachine,
  ): Promise<Environment | null> {
    return hydrationRequests.run(() =>
      environmentsOn(machine).getEnvironmentSnapshot({ environmentId, ...LIST_ROW_ARGS }),
    );
  }

  async function reorderEnvironments(
    projectId: string,
    environmentIds: string[],
    move?: { activeId: string; overId: string; side: "before" | "after" },
  ): Promise<Environment[]> {
    if (move) return arrangeOnOwner(environments(), projectId, move, environmentIds);
    return environments().reorderEnvironments({ projectId, environmentIds });
  }

  /** The owner's latest recorded work on each environment; `null` from an older owner. */
  async function listEnvironmentWork(environmentIds: readonly string[]) {
    return observeOnOwner(environments(), environmentIds);
  }

  /**
   * The environment's stored opening prompt, read from its record: list rows
   * leave a prompt no launch can still read out (`hasInitialPrompt` says there
   * is one). `null` when there is none.
   */
  async function getEnvironmentInitialPrompt(environmentId: string): Promise<string | null> {
    return (await getEnvironment(environmentId))?.initialPrompt || null;
  }

  async function getEnvironment(environmentId: string): Promise<Environment | null> {
    const environment = await environments().getEnvironment({ environmentId });
    // A final PR record answers only `includeFinalPrState`, which this read never sends.
    return environment === null || "finalPrState" in environment ? null : environment;
  }

  async function createEnvironment(
    projectId: string,
    name?: string,
    networkAccessMode?: NetworkAccessMode,
    initialPrompt?: string,
    portMappings?: PortMapping[],
    environmentType?: EnvironmentType,
    namingPrompt?: string,
    buildPipelineId?: string,
    /** Parent folder for a local environment's worktree; omitted uses the default. */
    worktreeBaseDir?: string,
    /** The dialog's pinned commit or a refresh still in progress. */
    launchBase?: EnvironmentLaunchBase,
    /**
     * Agent settings and the startup launch the create command records with
     * the environment. A requested start requires the complete launch command.
     */
    launch?: CreateEnvironmentLaunch,
  ): Promise<Environment> {
    // An explicit start (true or false) is owner-managed intent; only callers
    // that omit it keep the legacy create.
    if (typeof launch?.start === "boolean") {
      if (
        !launch.start &&
        (launch.pendingAgentLaunch || (launch.initialPromptAttachments?.length ?? 0) > 0)
      )
        throw new Error("Opening an agent requires starting the environment");
      const defaultAgent = launch.agentSettings?.defaultAgent;
      const mode = defaultAgent && launch.agentSettings?.platforms?.[defaultAgent]?.mode;
      if (
        !defaultAgent ||
        !mode ||
        !launch.interactionMode ||
        !environmentType ||
        !networkAccessMode ||
        buildPipelineId
      )
        throw new Error("Incomplete environment launch settings");
      return launchOnOwner(
        environments(),
        environmentType,
        {
          kind: "create",
          projectId,
          agentSettings: { defaultAgent, platforms: { [defaultAgent]: { mode } } },
          networkAccessMode,
          portMappings: portMappings ?? [],
          initialPrompt: initialPrompt ?? "",
          interactionMode: launch.interactionMode,
          pendingAgentLaunch: launch.pendingAgentLaunch === true,
          initialPromptAttachments: (launch.initialPromptAttachments ?? []).map(
            ({ id, name, type, base64Data }) => ({
              id,
              name,
              ...(type ? { type } : {}),
              base64Data,
            }),
          ),
          ...(name ? { name } : {}),
          ...(namingPrompt ? { namingPrompt } : {}),
          ...(worktreeBaseDir ? { worktreeBaseDir } : {}),
          ...(launch.initialAgentModel ? { initialAgentModel: launch.initialAgentModel } : {}),
          ...(launch.initialReasoningEffort
            ? { initialReasoningEffort: launch.initialReasoningEffort }
            : {}),
          ...(typeof launch.initialFastMode === "boolean"
            ? { initialFastMode: launch.initialFastMode }
            : {}),
          ...(launchBase
            ? "pending" in launchBase
              ? { worktreeBaseBranch: null }
              : { worktreeBaseBranch: launchBase.branch, worktreeBaseCommit: launchBase.commit }
            : {}),
        },
        launch.start,
      );
    }
    return environments().createEnvironment({
      ...createEnvironmentLaunchArgs(launch),
      projectId,
      name,
      networkAccessMode,
      initialPrompt,
      portMappings,
      environmentType,
      namingPrompt,
      ...(buildPipelineId ? { buildPipelineId } : {}),
      ...(worktreeBaseDir ? { worktreeBaseDir } : {}),
      ...(launchBase && typeof launchBase === "object"
        ? "pending" in launchBase
          ? { worktreeBaseBranch: null }
          : { worktreeBaseBranch: launchBase.branch, worktreeBaseCommit: launchBase.commit }
        : {}),
    });
  }

  async function forkEnvironment(
    environmentId: string,
    environmentType: EnvironmentType,
  ): Promise<Environment> {
    return launchOnOwner(environments(), environmentType, { kind: "fork", environmentId });
  }

  /**
   * Returns the project's home environment — the one that works directly in the
   * project's own checkout — creating it on first use. Idempotent; refreshes the
   * stored branch from the checkout on every call.
   */
  async function ensureProjectHomeEnvironment(projectId: string): Promise<Environment> {
    return environments().ensureProjectHomeEnvironment({ projectId });
  }

  async function deleteEnvironment(environmentId: string): Promise<void> {
    return runSingle(environments(), "delete", environmentId);
  }

  async function startEnvironment(environmentId: string): Promise<StartEnvironmentResult> {
    await runSingle(environments(), "start", environmentId);
    const env = await getEnvironment(environmentId);
    return { setupStarted: !!env?.setupSessionId, setupSessionId: env?.setupSessionId };
  }

  async function restartEnvironment(environmentId: string) {
    await runSingle(environments(), "restart", environmentId);
    return getEnvironment(environmentId);
  }

  /**
   * Accept an environment start without keeping the renderer transport open for
   * Docker provisioning. Progress and completion are observed through the
   * authoritative environment snapshot and setup lifecycle events.
   */
  async function startEnvironmentInBackground(environmentId: string): Promise<void> {
    return runSingle(environments(), "start", environmentId, true);
  }

  async function stopEnvironment(environmentId: string): Promise<void> {
    return runSingle(environments(), "stop", environmentId);
  }

  /** Earlier states this environment keeps (rebuild, reset and restore sources). */
  async function listRecoveryCopies(
    environmentId: string,
    options: { measureSize?: boolean } = {},
  ): Promise<RecoveryCopyList> {
    return environments().listRecoveryCopies({ environmentId, ...options });
  }

  /** Permanently deletes one recovery copy, bound to the reviewed list revision. */
  async function discardRecoveryCopy(
    environmentId: string,
    copyId: string,
    expectedRevision: number,
  ): Promise<
    | {
        copyId: string;
        discarded: boolean;
        kept: { containerId: string | null; volumes: string[] };
      }
    | undefined
  > {
    return environments().discardRecoveryCopy({ environmentId, copyId, expectedRevision });
  }

  /**
   * Makes a recovery copy current again. The current container and files are
   * kept as another recovery copy first; the environment then starts on the copy.
   */
  async function restoreRecoveryCopy(
    environmentId: string,
    copyId: string,
    expectedContainerId: string | null,
    expectedRevision: number,
  ): Promise<void> {
    await environments().restoreRecoveryCopy({
      environmentId,
      copyId,
      expectedContainerId,
      expectedRevision,
    });
  }

  /** The authoritative container lifecycle state, for rehydrating progress. */
  async function getContainerLifecycleSnapshot(
    environmentId: string,
    machine?: AccountMachine,
  ): Promise<ContainerLifecycleSnapshot> {
    return environmentsOn(machine).getContainerLifecycleSnapshot({ environmentId });
  }

  /** Deleted environments whose files could not all be removed, on `machine`. */
  function listUnfinishedDeletions(machine?: AccountMachine): Promise<UnfinishedDeletion[]> {
    return environmentsOn(machine).listUnfinishedDeletions({});
  }

  /** What a preserving rebuild would keep, and whether it is possible now. */
  async function getRebuildPreview(
    environmentId: string,
    machine?: AccountMachine,
  ): Promise<RebuildPreview> {
    return environmentsOn(machine).getRebuildPreview({ environmentId });
  }

  /**
   * Asks an uncommitted rebuild to stop at its next phase boundary. The
   * original container stays authoritative; the lifecycle snapshot reports the
   * outcome.
   */
  async function cancelContainerOperation(
    environmentId: string,
    operationId: string,
  ): Promise<{ cancelled: boolean; pending?: boolean }> {
    return environments().cancelContainerOperation({ environmentId, operationId });
  }

  /**
   * Replace an environment's container. Only an explicit, reviewed discard can
   * remove a container whose writable layer holds the workspace; see
   * `parseContainerLifecycleError` for the typed refusals.
   */
  async function recreateEnvironment(
    environmentId: string,
    options: RecreateEnvironmentOptions,
    machine?: AccountMachine,
  ): Promise<void> {
    await environmentsOn(machine).recreateEnvironment({ environmentId, ...options });
  }

  async function syncEnvironmentStatus(environmentId: string): Promise<Environment> {
    return environments().syncEnvironmentStatus({ environmentId });
  }

  /**
   * Sync all environments with Docker state at startup.
   * Clears container references for environments whose Docker containers no longer exist.
   * Returns an array of environment IDs that had their container references cleared.
   */
  async function syncAllEnvironmentsWithDocker(): Promise<string[]> {
    return environments().syncAllEnvironmentsWithDocker({});
  }

  async function renameEnvironment(environmentId: string, name: string): Promise<Environment> {
    return environments().renameEnvironment({ environmentId, name });
  }

  /**
   * Moves a local environment's worktree, with all its files, into
   * `destinationDir` (the worktree keeps its folder name). Refused while an
   * agent is working in the environment.
   */
  async function moveEnvironment(
    environmentId: string,
    destinationDir: string,
  ): Promise<Environment> {
    return environments().moveEnvironment({ environmentId, destinationDir });
  }

  async function getEnvironmentStatus(environmentId: string): Promise<EnvironmentStatus> {
    return environments().getEnvironmentStatus({ environmentId });
  }

  /** Which agent inputs the environment's container was given, and whether they are current. */
  async function getEnvironmentInputs(environmentId: string): Promise<EnvironmentInputStatus> {
    return environments().getEnvironmentInputs({ environmentId });
  }

  /** Removes one provider's imported credentials from the environment's container. */
  async function revokeProviderCredentials(
    environmentId: string,
    provider: string,
  ): Promise<CredentialRevocationResult> {
    return environments().revokeProviderCredentials({ environmentId, provider });
  }

  /** Allows a revoked provider again; its configuration returns with the next rebuild. */
  async function restoreProviderCredentials(
    environmentId: string,
    provider: string,
  ): Promise<{ provider: string; pendingRebuild: boolean }> {
    return environments().restoreProviderCredentials({ environmentId, provider });
  }

  /** The configured network policy and what the container's firewall applied. */
  async function getEnvironmentNetworkPolicy(
    environmentId: string,
  ): Promise<EnvironmentNetworkPolicy> {
    return environments().getEnvironmentNetworkPolicy({ environmentId });
  }

  /** Applies the saved allowlist to the running container in place, when it can. */
  async function applyEnvironmentAllowedDomains(environmentId: string): Promise<{
    kind: "applied" | "not-applicable" | "rebuild-required" | "not-running" | "failed";
    policy: EnvironmentNetworkPolicy;
  }> {
    return environments().applyEnvironmentAllowedDomains({ environmentId });
  }

  /** Requested budget, its source, and what Docker applied to the current runtime. */
  async function getEnvironmentResources(
    environmentId: string,
  ): Promise<import("@orkestrator/protocol/container-resources").EnvironmentResourcePolicy> {
    return environments().getEnvironmentResources({ environmentId });
  }

  /**
   * Sets (or with `null` clears) this environment's budget, optionally applying
   * it to the running container now. The result reports what Docker applied.
   */
  async function updateEnvironmentResources(
    environmentId: string,
    options: {
      limits: import("@orkestrator/protocol/container-resources").ContainerResourceLimits | null;
      applyNow: boolean;
      allowBelowUsage?: boolean;
    },
  ): Promise<import("@orkestrator/protocol/container-resources").EnvironmentResourcePolicy> {
    return environments().updateEnvironmentResources({ environmentId, ...options });
  }

  return {
    getScopedResourceRevisionManifest,
    getScopedResourceSnapshots,
    getProjects,
    getProjectsConditional,
    addProject,
    createProjectFromScratch,
    listGitHubCloneAccounts,
    listGitHubCloneRepositories,
    getSettingsSave,
    saveWorkspaceSettings,
    getGitWorkflow,
    startGitWorkflow,
    getProjectRemoval,
    startProjectRemoval,
    removeProject,
    reorderProjects,
    updateProject,
    switchProjectRemoteToHttps,
    getProjectSetupRequirements,
    arrangeProjectsByIntent,
    getEnvironments,
    getEnvironmentsConditional,
    getListCacheKey,
    getEnvironmentSnapshots,
    getEnvironmentSnapshotsConditional,
    getEnvironmentSnapshot,
    reorderEnvironments,
    listEnvironmentWork,
    getEnvironment,
    getEnvironmentInitialPrompt,
    createEnvironment,
    forkEnvironment,
    ensureProjectHomeEnvironment,
    deleteEnvironment,
    startEnvironment,
    restartEnvironment,
    startEnvironmentInBackground,
    stopEnvironment,
    listRecoveryCopies,
    discardRecoveryCopy,
    restoreRecoveryCopy,
    getContainerLifecycleSnapshot,
    listUnfinishedDeletions,
    getRebuildPreview,
    cancelContainerOperation,
    recreateEnvironment,
    syncEnvironmentStatus,
    syncAllEnvironmentsWithDocker,
    renameEnvironment,
    moveEnvironment,
    getEnvironmentStatus,
    getEnvironmentInputs,
    revokeProviderCredentials,
    restoreProviderCredentials,
    getEnvironmentNetworkPolicy,
    applyEnvironmentAllowedDomains,
    getEnvironmentResources,
    updateEnvironmentResources,
  };
}

export type ProjectsEnvironmentsApi = ReturnType<typeof createProjectsEnvironmentsApi>;

/** The window's command-scope binding (the counted shim, plan item 3002). */
export const {
  getScopedResourceRevisionManifest,
  getScopedResourceSnapshots,
  getProjects,
  getProjectsConditional,
  addProject,
  createProjectFromScratch,
  listGitHubCloneAccounts,
  listGitHubCloneRepositories,
  getSettingsSave,
  saveWorkspaceSettings,
  getGitWorkflow,
  startGitWorkflow,
  getProjectRemoval,
  startProjectRemoval,
  removeProject,
  reorderProjects,
  updateProject,
  switchProjectRemoteToHttps,
  getProjectSetupRequirements,
  arrangeProjectsByIntent,
  getEnvironments,
  getEnvironmentsConditional,
  getListCacheKey,
  getEnvironmentSnapshots,
  getEnvironmentSnapshotsConditional,
  getEnvironmentSnapshot,
  reorderEnvironments,
  listEnvironmentWork,
  getEnvironment,
  getEnvironmentInitialPrompt,
  createEnvironment,
  forkEnvironment,
  ensureProjectHomeEnvironment,
  deleteEnvironment,
  startEnvironment,
  restartEnvironment,
  startEnvironmentInBackground,
  stopEnvironment,
  listRecoveryCopies,
  discardRecoveryCopy,
  restoreRecoveryCopy,
  getContainerLifecycleSnapshot,
  listUnfinishedDeletions,
  getRebuildPreview,
  cancelContainerOperation,
  recreateEnvironment,
  syncEnvironmentStatus,
  syncAllEnvironmentsWithDocker,
  renameEnvironment,
  moveEnvironment,
  getEnvironmentStatus,
  getEnvironmentInputs,
  revokeProviderCredentials,
  restoreProviderCredentials,
  getEnvironmentNetworkPolicy,
  applyEnvironmentAllowedDomains,
  getEnvironmentResources,
  updateEnvironmentResources,
} = createProjectsEnvironmentsApi(commandBackendClient);
