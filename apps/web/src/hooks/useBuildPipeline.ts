import { useCallback } from "react";
import { toast } from "sonner";
import type { BuildStepConfig, BuildStepConfigs } from "@orkestrator/protocol/build-pipeline";
import { createUuid } from "@/lib/uuid";
import {
  githubIssueBuildTaskId,
  githubBuildSource,
  linearBuildSource,
  type BuildPipelineTicket,
  type GitHubIssueBuildInput,
} from "@orkestrator/protocol/build-pipeline-tickets";
import { useNodeScope, useScopesWithCommandFallback } from "@/lib/node-scope/providers";
import {
  buildPipelineStore,
  useBuildPipelineStore,
  type BuildPipeline,
} from "@/stores/buildPipelineStore";
import { configStore } from "@/stores/configStore";
import { paneLayoutStore } from "@/stores/paneLayoutStore";
import { useUIStore } from "@/stores/uiStore";
import { scheduleBuildPipelineTabActivation } from "@/lib/feature-build-activation";
import type { DeliveryPolicy } from "@orkestrator/protocol/ticket-sections";
import { resolveReviewTestCoverageMode } from "@orkestrator/protocol/review-test-coverage";
import { resolvePipelineTestOrder } from "@orkestrator/protocol/pipeline-test-order";
import { canonicalJson } from "@orkestrator/protocol/canonical-json";
import type { TicketOperationSnapshot } from "@orkestrator/protocol/contract/domains/pipelines";
import {
  isTerminalPublicOperationState,
  PUBLIC_OPERATION_RETENTION,
} from "@orkestrator/protocol/public-api";
import type { DefaultAgent, EnvironmentType, NetworkAccessMode } from "@/types";
import type { KanbanTask } from "@/lib/backend";
import type { PaneNode } from "@/types/paneLayout";
import type { LinearIssueDetail } from "@/types/linear";
import { createLogger, formatLogError } from "@/lib/logger";
import { useScopeBackend } from "@/hooks/useScopeBackend";
import { createLaunchesApi, type LaunchesApi } from "@/lib/backend/launches";
import { backendForScope } from "@/lib/backend/scope-backend";
import { machineBackendClient, scopeBackendClient } from "@/lib/backend/client";
import { incompatibility } from "@orkestrator/protocol/contract/errors";
import type { BackendId } from "@orkestrator/protocol/federation";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import type { WindowScope } from "@/lib/node-scope/window-scope";
import { openMachineWorkspace } from "@/lib/federation/open-workspace";
import type { BuildLaunchMachineChoice } from "@/components/build/build-machines";

const log = createLogger("web.build-pipeline");

export type { GitHubIssueBuildInput };

type StartBuildOptions = {
  revision?: string;
  requestId?: string;
  destination?: { installationId: string; namespace: string };
  existingEnvironmentId?: string | null;
  featurePlanId?: string;
  /** Per-step harness, model and reasoning chosen in the build launcher. */
  steps?: BuildStepConfigs;
  /** Explicit per-launch fan-out. Missing uses the configured Multi Review defaults. */
  reviewers?: BuildStepConfig[];
  /** Explicit preparation/consolidation model. Missing uses its action default. */
  reviewPreparation?: BuildStepConfig;
  /** Whether source-ticket comments should be copied into the task snapshot. */
  includeComments?: boolean;
  /** The launch dialog's "When verified" choice. */
  deliveryPolicy?: DeliveryPolicy;
  /** The container's network access, when the launcher asked. */
  networkAccessMode?: NetworkAccessMode;
  /**
   * Run the pipeline on another machine that holds this repository's project,
   * instead of this tab's own. The pipeline then lives on that machine.
   */
  machine?: BuildLaunchMachineChoice;
  /**
   * Select the pipeline's environment once it exists (the default). The
   * Kanban board passes `false`: a build started from a ticket leaves the
   * user on the board wherever it runs.
   */
  openEnvironment?: boolean;
  /**
   * Called with the reason when the start fails, after the failure toast. The
   * start still resolves `undefined`, so callers that only need the outcome
   * can ignore it.
   */
  onFailure?: (message: string) => void;
};

type LaunchChoices = Omit<
  Parameters<LaunchesApi["launchBuildPipeline"]>[0],
  "requestId" | "installationId" | "namespace"
>;

/**
 * A ticket build launch whose outcome this browser has not seen yet. Only ids,
 * the ticket's revision stamp and a digest of the choices are kept: never
 * ticket content, prompts or tokens.
 */
interface PendingLaunch {
  /** The node, destination machine, project and ticket the launch is for. */
  key: string;
  requestId: string;
  /** The owner's identity, once an answer has named it. */
  installationId?: string;
  namespace?: string;
  revision: string;
  /** A digest of everything else the launch sent. */
  fingerprint: string;
  savedAt: number;
  /** The user was offered a same-key retry after an unavailable status read. */
  retryOffered?: boolean;
}

const PENDING_LAUNCHES_KEY = "orkestrator.pending-build-launches.v1";
/** Bound on remembered launches; the oldest is dropped first. */
export const MAX_PENDING_LAUNCHES = 32;
/** Used only when the browser refuses storage. */
let unstoredPendingLaunches: PendingLaunch[] = [];

function buildErrorMessage(error: unknown): string {
  return error instanceof Error
    ? error.message
    : typeof error === "string"
      ? error
      : "Unknown error";
}

function buildErrorSentence(error: unknown): string {
  const message = buildErrorMessage(error).trim();
  return /[.!?]$/.test(message) ? message : `${message}.`;
}

function launchStorage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    // Accessing localStorage itself throws when storage is blocked.
    return null;
  }
}

function isPendingLaunch(value: unknown): value is PendingLaunch {
  if (!value || typeof value !== "object") return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.key === "string" &&
    typeof entry.requestId === "string" &&
    typeof entry.revision === "string" &&
    typeof entry.fingerprint === "string" &&
    typeof entry.savedAt === "number" &&
    (entry.retryOffered === undefined || typeof entry.retryOffered === "boolean") &&
    (entry.installationId === undefined || typeof entry.installationId === "string") &&
    (entry.namespace === undefined || typeof entry.namespace === "string")
  );
}

function readPendingLaunches(): PendingLaunch[] {
  const storage = launchStorage();
  if (!storage) return unstoredPendingLaunches;
  try {
    const parsed: unknown = JSON.parse(storage.getItem(PENDING_LAUNCHES_KEY) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter(isPendingLaunch) : [];
  } catch {
    return [];
  }
}

function writePendingLaunches(entries: PendingLaunch[]) {
  const bounded = entries.slice(-MAX_PENDING_LAUNCHES);
  const storage = launchStorage();
  if (!storage) {
    unstoredPendingLaunches = bounded;
    return;
  }
  try {
    if (bounded.length) storage.setItem(PENDING_LAUNCHES_KEY, JSON.stringify(bounded));
    else storage.removeItem(PENDING_LAUNCHES_KEY);
  } catch {
    // A full or blocked store only loses recovery after a reload.
    unstoredPendingLaunches = bounded;
  }
}

function readPendingLaunch(key: string): PendingLaunch | undefined {
  return readPendingLaunches().find((entry) => entry.key === key);
}

function savePendingLaunch(entry: PendingLaunch) {
  writePendingLaunches([
    ...readPendingLaunches().filter((other) => other.key !== entry.key),
    entry,
  ]);
}

/** Forgets `requestId` once its outcome is known, never a newer launch's key. */
function dropPendingLaunch(key: string, requestId: string) {
  const entries = readPendingLaunches();
  const kept = entries.filter((entry) => entry.key !== key || entry.requestId !== requestId);
  if (kept.length !== entries.length) writePendingLaunches(kept);
}

/** The stored entry for `previous`'s request, unless another launch has replaced or settled it. */
function currentPendingLaunch(previous: PendingLaunch): PendingLaunch | undefined {
  const latest = readPendingLaunch(previous.key);
  return latest?.requestId === previous.requestId ? latest : undefined;
}

/**
 * Records that the owner reported `requestId` as still starting: its identity,
 * so a later answer from another owner is detected, and no retry offer, so a
 * later failed read can never replay it.
 */
function confirmStarting(
  key: string,
  requestId: string,
  answer: Pick<TicketOperationSnapshot, "installationId" | "namespace">,
) {
  const latest = readPendingLaunch(key);
  if (latest?.requestId !== requestId) return;
  const { retryOffered: _offered, ...rest } = latest;
  savePendingLaunch({
    ...rest,
    installationId: answer.installationId,
    namespace: answer.namespace,
  });
}

/**
 * A failed read never authorizes a fresh request or a replay outside receipt
 * retention. Decided on the latest stored record, not the one read before the
 * status call: a concurrent click may have confirmed the build meanwhile.
 */
function checkBuildRetry(previous: PendingLaunch, sameLaunch: boolean, error: unknown): string {
  const reason = `Could not check the previous build. ${buildErrorSentence(error)}`;
  const latest = currentPendingLaunch(previous);
  if (!latest) throw new Error(reason);
  if (latest.installationId)
    throw new Error(
      `${reason} The build was already starting. Reconnect and press Build to check again.`,
    );
  if (!sameLaunch)
    throw new Error(
      `${reason} The ticket or build settings changed. Check the original build before trying again.`,
    );
  const age = Date.now() - latest.savedAt;
  if (age < 0 || age >= PUBLIC_OPERATION_RETENTION.retentionMs)
    throw new Error(
      `${reason} The original request may have expired. Reconnect to check its status before starting again.`,
    );
  if (!latest.retryOffered) {
    savePendingLaunch({ ...latest, retryOffered: true });
    throw new Error(
      `${reason} Press Build again with the same settings to retry the original request.`,
    );
  }
  return reason;
}

/** `launch_ticket_build` and `get_ticket_operation` arrived in pipelines v3. */
const TICKET_BUILD_PIPELINES_VERSION = 3;
/**
 * The newest pipelines version this client speaks (`pipelinesDomain.version`;
 * not imported, so the domain module stays off the startup path).
 */
const CLIENT_PIPELINES_VERSION = 3;

/**
 * Why `scope`'s negotiated range cannot serve ticket builds, or null when it
 * can or the node has not said (a legacy or unopened scope).
 */
function ticketBuildIncompatibility(scope: NodeScope | null, label: string): string | null {
  const domains = scope?.client.domains.get();
  if (!domains) return null;
  const range = domains.pipelines;
  if (range && range.min <= CLIENT_PIPELINES_VERSION && range.max >= TICKET_BUILD_PIPELINES_VERSION)
    return null;
  if (range && range.min > CLIENT_PIPELINES_VERSION)
    return `Ticket builds need pipelines v${TICKET_BUILD_PIPELINES_VERSION}, but ${label} supports only v${range.min}–v${range.max}. Update this app, then press Build again.`;
  return `Ticket builds require pipelines v${TICKET_BUILD_PIPELINES_VERSION}. ${label[0]!.toUpperCase()}${label.slice(1)} advertises ${range ? `v${range.max}` : "no pipelines support"}. Update the backend and reconnect, then press Build again.`;
}

function commandScopeOrNull(windowScope: WindowScope): NodeScope | null {
  try {
    return windowScope.commandScope();
  } catch {
    return null;
  }
}

/** The node answered that it has no such command: it predates ticket builds. */
function isUnknownCommand(error: unknown, command: string): boolean {
  return (
    incompatibility(error, command)?.code === "unknown-command" ||
    incompatibility(error)?.code === "unknown-command"
  );
}

function unsupportedOwnerMessage(): string {
  return `Ticket builds require pipelines v${TICKET_BUILD_PIPELINES_VERSION}. The machine running the build does not support them. Update its backend and reconnect, then press Build again.`;
}

function pendingLaunchKey(
  nodeId: string,
  machine: string | null | undefined,
  projectId: string,
  taskId: string,
): string {
  return JSON.stringify([nodeId, machine ?? null, projectId, taskId]);
}

/** FNV-1a over two lanes: an equality check for the choices, not a security primitive. */
function launchFingerprint(choices: LaunchChoices): string {
  const text = canonicalJson(JSON.parse(JSON.stringify({ ...choices, revision: undefined })));
  let low = 0x811c9dc5;
  let high = 0x01000193;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    low = Math.imul(low ^ code, 0x01000193);
    high = Math.imul(high ^ code, 0x5bd1e995);
  }
  return (high >>> 0).toString(16).padStart(8, "0") + (low >>> 0).toString(16).padStart(8, "0");
}

type LaunchOutcome =
  | { kind: "started"; pipelineId: string; environmentId?: string }
  | { kind: "active" }
  /** Known not to have started a build: failed, cancelled, or never admitted. */
  | { kind: "ended" }
  | { kind: "owner-changed" };

/** What the owner's ledger says about a launch key. */
function launchOutcome(
  answer: TicketOperationSnapshot,
  installationId: string | undefined,
): LaunchOutcome {
  if (installationId !== undefined && answer.installationId !== installationId)
    return { kind: "owner-changed" };
  const operation = answer.operation;
  if (!operation) return { kind: "ended" };
  if (!isTerminalPublicOperationState(operation.state)) return { kind: "active" };
  if (operation.state === "succeeded" && operation.pipelineId)
    return {
      kind: "started",
      pipelineId: operation.pipelineId,
      ...(operation.environmentId ? { environmentId: operation.environmentId } : {}),
    };
  return { kind: "ended" };
}

function findBuildTabInTree(
  node: PaneNode,
  taskId: string,
): { paneId: string; tabId: string } | null {
  if (node.kind === "leaf") {
    const tab = node.tabs.find(
      (candidate) => candidate.type === "claude-build" && candidate.buildTabData?.taskId === taskId,
    );
    return tab ? { paneId: node.id, tabId: tab.id } : null;
  }
  for (const child of node.children) {
    const result = findBuildTabInTree(child, taskId);
    if (result) return result;
  }
  return null;
}

export function useBuildPipeline() {
  const nodeBackend = useScopeBackend();
  const replacePipeline = useBuildPipelineStore((state) => state.replacePipeline);
  // This node's pipelines (plan item 3011).
  const scope = useNodeScope();
  const { windowScope } = useScopesWithCommandFallback();
  const selectProjectAndEnvironment = useUIStore((state) => state.selectProjectAndEnvironment);
  const setProjectCollapsed = useUIStore((state) => state.setProjectCollapsed);

  const startBuildFromTicket = useCallback(
    async (
      ticket: Pick<BuildPipelineTicket, "id" | "projectId" | "source" | "title">,
      environmentType: EnvironmentType,
      agentOverride?: DefaultAgent,
      options: StartBuildOptions = {},
    ) => {
      try {
        // Only what this launch explicitly chose. The owner fills everything
        // else from the saved Build defaults, in one implementation every
        // client shares (`launch_ticket_build`).
        const target = options.machine;
        const choices: LaunchChoices = {
          includeComments: options.includeComments ?? true,
          revision:
            ticket.source.type === "kanban"
              ? (options.revision ?? "")
              : (ticket.source.updatedAt ?? ""),
          taskId: ticket.id,
          // The other machine's own project for the same repository.
          projectId: target?.projectId ?? ticket.projectId,
          environmentType,
          ...(agentOverride ? { agentType: agentOverride } : {}),
          ...(options.steps ? { steps: options.steps } : {}),
          ...(options.reviewers ? { reviewers: options.reviewers } : {}),
          ...(options.reviewPreparation ? { reviewPreparation: options.reviewPreparation } : {}),
          ...(options.deliveryPolicy ? { deliveryPolicy: options.deliveryPolicy } : {}),
          // Applied only when the pipeline creates its environment. Without it
          // the backend creates a restricted container.
          ...(environmentType === "containerized" && options.networkAccessMode
            ? { environmentOptions: { networkAccessMode: options.networkAccessMode } }
            : {}),

          // Tickets sync between machines under one id, so the other machine
          // links the build to its copy and its lifecycle reaches this board.
          source: ticket.source,

          existingEnvironmentId: target ? undefined : (options.existingEnvironmentId ?? undefined),
          featurePlanId: target ? undefined : options.featurePlanId,
        };
        // The machine that runs the build owns its launch record and status.
        const owner = target
          ? createLaunchesApi(machineBackendClient(scopeBackendClient(scope), target.machine))
          : nodeBackend;
        // A Kanban or Linear build on another machine, or from a leaf's
        // workspace, is admitted by the window's command node, which runs it
        // on that machine: one build per ticket attempt across the fleet.
        // Any other launch goes to its owner. A window connected directly to
        // a leaf has no command node in it, so its own launch goes to the
        // leaf, which relays it to its one command node for admission
        // (`ticket-launch-relay.ts`); every other owner admits it itself.
        const routed = ticket.source.type !== "github" && (!!target || scope.role === "leaf");
        // Both ticket commands arrived in pipelines v3. A negotiated refusal
        // happens before dispatch, so it must never create a pending request.
        // Every node that serves one of them is checked: the admitting node
        // and the owner. A machine with no open scope has no negotiated
        // range; its unknown-command answers are handled below instead.
        const launcher = routed ? windowScope.commandScope() : scope;
        const ownerScope =
          target?.machine === undefined
            ? scope
            : target.machine === null
              ? commandScopeOrNull(windowScope)
              : windowScope.get(target.machine as BackendId);
        const refusal =
          (target && !routed ? null : ticketBuildIncompatibility(launcher, "this node")) ??
          (ownerScope === launcher
            ? null
            : ticketBuildIncompatibility(ownerScope, "the machine running the build"));
        if (refusal) throw new Error(refusal);
        // Another machine has its own settings for the repository, so it is told
        // the mode of the project this build was started for.
        const { config } = scope.store(configStore).getState();
        const reviewTestCoverage = target
          ? resolveReviewTestCoverageMode(config.global, config.repositories[ticket.projectId])
          : undefined;
        const pipelineTestOrder = target
          ? resolvePipelineTestOrder(config.repositories[ticket.projectId])
          : undefined;
        const launch = (input: Parameters<LaunchesApi["launchBuildPipeline"]>[0]) =>
          routed
            ? backendForScope(launcher).launchBuildPipeline({
                ...input,
                ...(reviewTestCoverage ? { reviewTestCoverage } : {}),
                ...(pipelineTestOrder ? { pipelineTestOrder } : {}),
                nodeId: target ? (target.machine ?? null) : scope.nodeId,
              })
            : owner.launchBuildPipeline({
                ...input,
                ...(reviewTestCoverage ? { reviewTestCoverage } : {}),
                ...(pipelineTestOrder ? { pipelineTestOrder } : {}),
              });
        const status = (requestId: string) =>
          owner.getTicketOperation({
            projectId: choices.projectId,
            taskId: choices.taskId,
            requestId,
          });
        const admittedBuild = async (
          started: Extract<LaunchOutcome, { kind: "started" }>,
          error: unknown,
        ) => {
          if (target) return { id: started.pipelineId, environmentId: started.environmentId };
          const saved = await nodeBackend.getBuildPipeline<BuildPipeline>(started.pipelineId);
          if (!saved) throw error;
          return saved.snapshot;
        };

        // A caller that brings its own key (remote Create & Build) keeps it
        // itself. Every other launch is remembered here until its outcome is
        // known, so neither a retry nor a reload can send a second key.
        const pendingKey = options.requestId
          ? undefined
          : pendingLaunchKey(scope.nodeId, target?.machine, choices.projectId, choices.taskId);
        const fingerprint = launchFingerprint(choices);
        let authoritative: { id: string; environmentId?: string | null } | undefined;
        const previous = pendingKey ? readPendingLaunch(pendingKey) : undefined;
        if (pendingKey && previous) {
          const sameLaunch =
            previous.revision === choices.revision && previous.fingerprint === fingerprint;
          const outcome = await status(previous.requestId).then(
            (answer) => {
              const latest = currentPendingLaunch(previous) ?? previous;
              const outcome = launchOutcome(answer, latest.installationId);
              if (outcome.kind === "active")
                confirmStarting(previous.key, previous.requestId, answer);
              return outcome;
            },
            async (error: unknown) => {
              // An owner without the command has no record of the key: keep
              // it for after the update, and never replay into that owner.
              if (isUnknownCommand(error, "get_ticket_operation"))
                throw new Error(unsupportedOwnerMessage());
              const reason = checkBuildRetry(previous, sameLaunch, error);
              // Only an explicit repeat with identical intent may replay a lost
              // request. Both admission and the owner deduplicate by this id.
              const pipeline = await launch({ requestId: previous.requestId, ...choices }).catch(
                (retryError) => {
                  throw new Error(`${reason} Retry failed. ${buildErrorMessage(retryError)}`);
                },
              );
              return { kind: "replayed", pipeline } as const;
            },
          );
          if (outcome.kind === "replayed") authoritative = outcome.pipeline;
          if (outcome.kind === "active")
            throw new Error("This ticket's previous build request is still starting.");
          dropPendingLaunch(pendingKey, previous.requestId);
          if (outcome.kind === "owner-changed")
            throw new Error(
              "The backend changed since this ticket's last build request. Check the board before starting again.",
            );
          // The same launch already started: open it instead of starting another.
          if (outcome.kind === "started" && sameLaunch)
            authoritative = await admittedBuild(
              outcome,
              new Error("The build started but could not be loaded. Check the board."),
            );
        }

        if (!authoritative) {
          const requestId = options.requestId ?? createUuid();
          const pending: PendingLaunch | undefined = pendingKey
            ? {
                key: pendingKey,
                requestId,
                revision: choices.revision,
                fingerprint,
                savedAt: Date.now(),
              }
            : undefined;
          if (pending) savePendingLaunch(pending);
          authoritative = await launch({ requestId, ...options.destination, ...choices }).catch(
            async (error) => {
              // A lost launch response does not authorize a second start.
              const answer = await status(requestId).catch((statusError) => {
                // Neither node knows the commands, so nothing was started:
                // forget the key rather than offer a replay.
                if (
                  isUnknownCommand(error, "launch_ticket_build") &&
                  isUnknownCommand(statusError, "get_ticket_operation")
                ) {
                  if (pending) dropPendingLaunch(pending.key, requestId);
                  throw new Error(unsupportedOwnerMessage());
                }
                // Unknown outcome: the key stays for the next attempt.
                throw new Error(
                  `${buildErrorSentence(error)} Could not check build status. ${buildErrorSentence(statusError)}`,
                );
              });
              const outcome = launchOutcome(answer, options.destination?.installationId);
              if (outcome.kind === "active") {
                if (pending) confirmStarting(pending.key, requestId, answer);
                throw error;
              }
              if (pending) dropPendingLaunch(pending.key, requestId);
              if (outcome.kind !== "started") throw error;
              return admittedBuild(outcome, error);
            },
          );
          if (pending) dropPendingLaunch(pending.key, requestId);
        }
        if (target) {
          const remote = authoritative;
          // The pipeline is that machine's: it is not added to this tab's store.
          toast.success(`Build pipeline started on ${target.name}`, {
            action: target.nodeId
              ? {
                  label: `Open on ${target.name}`,
                  onClick: () =>
                    openMachineWorkspace({
                      connectionId: target.nodeId!,
                      projectId: target.projectId,
                      ...(remote.environmentId ? { environmentId: remote.environmentId } : {}),
                      title: ticket.title,
                    }),
                }
              : undefined,
          });
          return remote.id;
        }

        const pipeline = authoritative as BuildPipeline;
        replacePipeline(pipeline);
        // An idempotent admission can return a pipeline whose environment is
        // still being provisioned. Defer the tab handoff until that id arrives,
        // the same way the create-feature dialog does.
        if (options.openEnvironment !== false) {
          scheduleBuildPipelineTabActivation(
            ticket.projectId,
            pipeline.id,
            pipeline.environmentId || undefined,
            scope,
          );
        }
        toast.success("Build pipeline started");
        return pipeline.id;
      } catch (error) {
        log.error("build.start-failed", {
          taskId: ticket.id,
          projectId: ticket.projectId,
          error: formatLogError(error),
        });
        const message = buildErrorMessage(error);
        toast.error(
          options.openEnvironment === false
            ? `Failed to start the build of "${ticket.title}"`
            : "Failed to start build pipeline",
          { description: message },
        );
        options.onFailure?.(message);
        return undefined;
      }
    },
    [replacePipeline, scope, nodeBackend, windowScope],
  );

  const startBuild = useCallback(
    async (
      task: KanbanTask,
      environmentType: EnvironmentType,
      agentOverride?: DefaultAgent,
      options?: StartBuildOptions,
    ) => {
      return startBuildFromTicket(
        { ...task, source: { type: "kanban", taskId: task.id } },
        environmentType,
        agentOverride,
        { ...options, revision: options?.revision ?? task.updatedAt ?? task.createdAt },
      );
    },
    [startBuildFromTicket],
  );

  const navigateToPipeline = useCallback(
    async (
      pipeline: Pick<BuildPipeline, "environmentId" | "projectId" | "taskId"> &
        Partial<Pick<BuildPipeline, "id" | "environmentType">>,
    ) => {
      if (!pipeline.environmentId) return;
      setProjectCollapsed(pipeline.projectId, false);
      selectProjectAndEnvironment(pipeline.projectId, pipeline.environmentId);
      const panes = scope.store(paneLayoutStore).getState();
      const state = panes.environments.get(pipeline.environmentId);
      const tab = state && findBuildTabInTree(state.root, pipeline.taskId);
      if (tab) {
        panes.setActiveTab(tab.paneId, tab.tabId, pipeline.environmentId);
      }
    },
    [scope, selectProjectAndEnvironment, setProjectCollapsed],
  );

  const navigateToBuild = useCallback(
    async (task: KanbanTask) => {
      const pipeline = scope.store(buildPipelineStore).getState().getPipelineByTaskId(task.id);
      if (pipeline) await navigateToPipeline(pipeline);
    },
    [navigateToPipeline, scope],
  );

  return {
    startBuild,
    startBuildFromLinearIssue: (
      issue: LinearIssueDetail,
      projectId: string,
      environmentType: EnvironmentType,
      options: StartBuildOptions = {},
    ) =>
      startBuildFromTicket(
        { id: issue.id, projectId, title: issue.title, source: linearBuildSource(issue) },
        environmentType,
        undefined,
        options,
      ),
    startBuildFromGitHubIssue: (
      issue: GitHubIssueBuildInput,
      projectId: string,
      environmentType: EnvironmentType,
      agentOverride?: DefaultAgent,
      options?: StartBuildOptions,
    ) =>
      startBuildFromTicket(
        {
          id: githubIssueBuildTaskId(issue),
          projectId,
          title: issue.title,
          source: githubBuildSource(issue),
        },
        environmentType,
        agentOverride,
        options,
      ),
    navigateToBuild,
    navigateToPipeline,
  };
}
