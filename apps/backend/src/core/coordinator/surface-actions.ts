import {
  applyControllerRootPatchCommand,
  applyProjectRootChangesCommand,
  cancelCoordinatorMergeCommand,
  mergeCoordinatorPrCommand,
  createCoordinatorPrCommand,
  editCoordinatorWorkerTabCommand,
  getCoordinatorFeaturePlanCommand,
  launchCoordinatorFeaturePlanCommand,
  launchCoordinatorTerminalCommand,
  listProjectRootChangesCommand,
  openCoordinatorBrowserCommand,
  requestCoordinatorRootChangesCommand,
  resolveCoordinatorConflictsCommand,
} from "@orkestrator/protocol/contract/domains/coordinator";
import { createHash, randomUUID } from "node:crypto";
import {
  coordinatorRuntimeId,
  type CoordinatorWorkflowAssociation,
} from "@orkestrator/protocol/coordinator";
import { isFeaturePlanningRecord } from "@orkestrator/protocol/feature-planning";
import {
  asNonBlankString,
  type CommandContext,
  type CommandRegistrar,
  type CoordinatorNodeTarget,
  type RegistryDependencies,
} from "../commands/index.js";
import {
  coordinatorNodeTarget,
  RETRY_SAME_REQUEST,
  withRetryAdvice,
} from "../commands/registry-coordinator-nodes.js";
import {
  coordinatorCaller,
  withCoordinatorReceipt,
  type CoordinatorCaller,
} from "./action-scope.js";
import { assertSteeredMerge, mergeCoordinatorPr } from "./authorized-merge.js";
import { cancelMergeRequest } from "./merge-permissions.js";
import { projectPullUrl } from "./merge-request.js";
import { launchWorkerPr, launchWorkerResolve } from "./pr.js";
import type { Environment } from "../models.js";
import { resolveProjectGitRoot } from "../project-git-root.js";
import { applyRootChanges, listRootChanges } from "../root-changes.js";
import { applyControllerRootPatch, applyRootChangesOnNode } from "../root-changes-node.js";
import {
  editWorkerTabWithTeardown,
  launchWorkerTerminal,
  openWorkerBrowser,
  optionalText,
  parseBrowserOpen,
  parseTabEdit,
  parseTerminalLaunch,
  requireProjectWorker,
  surfaceRecord as record,
} from "../worker-surface-runs.js";

/**
 * Backend commands behind the coordinator's worker surfaces (coordinator.md, "Worker surfaces"):
 * terminal and tmux launch, browser preview launch and navigation, tab
 * editing, the PR and Resolve tabs, feature-plan launch, and the request
 * to copy the checkout's uncommitted changes into a worker.
 *
 * Every command takes the authenticated `scope` the Control MCP server built
 * from the coordinator's credential, revalidates it, and acts only on a
 * worker environment of that project, never on the project home (the
 * checkout the coordinator may only read). Mutations that create something
 * take the caller's `requestId` through `withCoordinatorReceipt`.
 *
 * The terminal, browser, tab-edit, PR and Resolve commands also take `nodeId` for a
 * worker on a connected node (to-do 0395, retired): the receipt stays here, the node
 * validates its own worker and runs the work through its `*_controller_*`
 * command, with IDs derived from this receipt's key so a retry replays there.
 * The root-changes request takes `nodeId` too: the request and its approval
 * stay here, and the approved patch, built from this node's checkout, is sent
 * to `apply_controller_root_patch` there (`root-changes-node.ts`).
 */

type JsonRecord = Record<string, unknown>;

/** A disposable worker of the caller's project: never the checkout itself. */
export async function requireCoordinatorWorker(
  context: CommandContext,
  caller: CoordinatorCaller,
  environmentId: unknown,
): Promise<Environment> {
  return requireProjectWorker(context, caller.projectId, environmentId);
}

/** A stable ID per coordinator request, so a retry finds what the first attempt made. */
function requestKey(caller: CoordinatorCaller, requestId: string): string {
  return createHash("sha256")
    .update(`${caller.coordinatorId}\0${requestId}`)
    .digest("hex")
    .slice(0, 24);
}

/**
 * Record that this coordinator follows a worker's pull request, so status
 * wakes report its changes (`pull-request` association; see
 * `status-wakes.ts`).
 */
async function followPullRequest(
  context: CommandContext,
  caller: CoordinatorCaller,
  input: {
    environmentId: string;
    nodeId: string | undefined;
    requestId: string;
    source: "create-pr" | "resolve-conflicts";
    prUrl?: string;
    resolve?: { tabId: string; requestedAt: string };
    publication?: { tabId: string; requestedAt: string };
  },
): Promise<void> {
  const { nodeId, ...rest } = input;
  await context.storage.coordinators.followCoordinatorPullRequest({
    ...rest,
    projectId: caller.projectId,
    coordinatorId: caller.coordinatorId,
    conversationId: caller.conversationId,
    ...(nodeId ? { nodeId } : {}),
  });
  context.coordinators?.statusWakes.notePullRequestFollowed(input.environmentId, nodeId);
}

/**
 * Record that this coordinator waits on one planning exchange, so status wakes
 * report its reply or its failure (`feature-plan` association; see
 * `feature-plan-status.ts`). Keyed by the request, so a retry
 * finds the same record.
 */
async function followFeaturePlan(
  context: CommandContext,
  caller: CoordinatorCaller,
  input: { featureId: string; operationId: string; requestId: string },
): Promise<CoordinatorWorkflowAssociation> {
  const reservation = await context.storage.coordinators.reserveCoordinatorWorkflowAssociation({
    id: randomUUID(),
    projectId: caller.projectId,
    coordinatorId: caller.coordinatorId,
    conversationId: caller.conversationId,
    kind: "feature-plan",
    resourceId: input.featureId,
    requestId: `feature-plan:${input.requestId}`,
    featurePlan: { operationId: input.operationId },
    createdAt: new Date().toISOString(),
  });
  return reservation.association;
}

/** The connected node `nodeId` names; none for this node, even by its own ID. */
async function remoteNode(
  context: CommandContext,
  caller: CoordinatorCaller,
  nodeId: string | undefined,
): Promise<CoordinatorNodeTarget | undefined> {
  return nodeId && (await context.nodes?.status())?.nodeId !== nodeId
    ? coordinatorNodeTarget(context, caller, nodeId)
    : undefined;
}

/** A worker of this project on another node: its ID and the name the user sees. */
async function remoteWorker(
  remote: CoordinatorNodeTarget,
  environmentId: string,
): Promise<{ id: string; name: string }> {
  const environment = await remote.environment(environmentId);
  return {
    id: environmentId,
    name:
      typeof environment.name === "string" && environment.name ? environment.name : environmentId,
  };
}

export function registerCoordinatorSurfaceActions(
  register: CommandRegistrar,
  dependencies: Pick<RegistryDependencies, "commands">,
): void {
  const run = async <T>(context: CommandContext, command: string, args: JsonRecord): Promise<T> => {
    const handler = dependencies.commands.get(command);
    if (!handler) throw new Error(`Backend command is unavailable: ${command}`);
    return (await handler(args, context)) as T;
  };

  register(launchCoordinatorTerminalCommand, async (args, context) => {
    const caller = await coordinatorCaller(args.scope, context);
    const input = record(args.input, "the terminal input");
    const requestId = asNonBlankString(input.requestId, "requestId");
    const remote = await remoteNode(context, caller, optionalText(input.nodeId, "nodeId", 200));
    const environmentId = remote
      ? asNonBlankString(input.environmentId, "environmentId")
      : (await requireCoordinatorWorker(context, caller, input.environmentId)).id;
    const launch = parseTerminalLaunch(input);
    if (remote) await remote.environment(environmentId);
    return withCoordinatorReceipt(
      context,
      caller,
      {
        requestId,
        action: "launch-terminal",
        payload: { environmentId, ...launch, ...(remote ? { nodeId: remote.nodeId } : {}) },
      },
      async () => {
        const key = requestKey(caller, requestId);
        if (remote)
          return {
            ...(await withRetryAdvice(RETRY_SAME_REQUEST, () =>
              remote.call<JsonRecord>(
                "launch_controller_terminal",
                {
                  projectId: remote.projectId,
                  environmentId,
                  input: { ...launch, tabType: launch.type },
                  key,
                },
                `terminal:${caller.coordinatorId}:${requestId}`,
              ),
            )),
            nodeId: remote.nodeId,
          };
        // Namespaced, so a coordinator request can never collide with the
        // renderer's or another coordinator's job of the same name.
        return launchWorkerTerminal(context, run, environmentId, launch, `coordinator:${key}`);
      },
    );
  });

  register(openCoordinatorBrowserCommand, async (args, context) => {
    const caller = await coordinatorCaller(args.scope, context);
    const input = record(args.input, "the browser input");
    const requestId = asNonBlankString(input.requestId, "requestId");
    const remote = await remoteNode(context, caller, optionalText(input.nodeId, "nodeId", 200));
    const environmentId = remote
      ? asNonBlankString(input.environmentId, "environmentId")
      : (await requireCoordinatorWorker(context, caller, input.environmentId)).id;
    const open = parseBrowserOpen(input, environmentId);
    if (remote) await remote.environment(environmentId);
    return withCoordinatorReceipt(
      context,
      caller,
      {
        requestId,
        action: "open-browser",
        payload: { environmentId, ...open, ...(remote ? { nodeId: remote.nodeId } : {}) },
      },
      async () => {
        const key = requestKey(caller, requestId);
        if (remote)
          return {
            ...(await withRetryAdvice(RETRY_SAME_REQUEST, () =>
              remote.call<JsonRecord>(
                "open_controller_browser",
                {
                  projectId: remote.projectId,
                  environmentId,
                  url: open.address,
                  ...(open.tabId ? { tabId: open.tabId } : {}),
                  ...(open.title ? { title: open.title } : {}),
                  key,
                },
                `browser:${caller.coordinatorId}:${requestId}`,
              ),
            )),
            nodeId: remote.nodeId,
          };
        return openWorkerBrowser(context, environmentId, open, key);
      },
    );
  });

  register(editCoordinatorWorkerTabCommand, async (args, context) => {
    const caller = await coordinatorCaller(args.scope, context);
    const input = record(args.input, "the tab edit");
    const remote = await remoteNode(context, caller, optionalText(input.nodeId, "nodeId", 200));
    const environmentId = remote
      ? asNonBlankString(input.environmentId, "environmentId")
      : (await requireCoordinatorWorker(context, caller, input.environmentId)).id;
    const edit = parseTabEdit(input);
    if (!remote) return editWorkerTabWithTeardown(context, run, environmentId, edit);
    await remote.environment(environmentId);
    const release =
      edit.operation === "close"
        ? context.runtime.coordinatorRequests.workerTabs.beginClose(
            environmentId,
            edit.tabId,
            remote.nodeId,
          )
        : () => {};
    try {
      // Delegations to that node's workers are kept here, not on the node.
      if (
        edit.operation === "close" &&
        (await context.storage.coordinators.listOpenCoordinatorDelegations()).some(
          (association) =>
            association.kind === "environment" &&
            association.nodeId === remote.nodeId &&
            association.resourceId === environmentId &&
            association.delegation?.workerTabId === edit.tabId,
        )
      )
        throw new Error("A coordinator is waiting on this tab's report; it cannot be closed now");
      return {
        ...(await withRetryAdvice(
          "Retry the same edit: it states an end state, so repeating it is harmless.",
          () =>
            remote.call<JsonRecord>("edit_controller_worker_tab", {
              projectId: remote.projectId,
              environmentId,
              ...edit,
            }),
        )),
        nodeId: remote.nodeId,
      };
    } finally {
      release();
    }
  });

  /** Control MCP says so when the newest turn answers a status question. */
  const isStatusTurn = (scope: unknown): boolean =>
    (scope as { statusTurn?: unknown } | undefined)?.statusTurn === true;

  register(mergeCoordinatorPrCommand, async (args, context) => {
    const caller = await coordinatorCaller(args.scope, context);
    if (isStatusTurn(args.scope)) {
      const url = await projectPullUrl(context.storage, caller.projectId, args.number);
      if (url) await assertSteeredMerge(context.storage, caller, url);
    }
    return mergeCoordinatorPr(context, caller, args.number);
  });

  register(cancelCoordinatorMergeCommand, async (args, context) => {
    const caller = await coordinatorCaller(args.scope, context);
    const url = await projectPullUrl(context.storage, caller.projectId, args.number);
    if (!url) throw new Error("Expected a pull request in this project's GitHub repository.");
    if (isStatusTurn(args.scope)) await assertSteeredMerge(context.storage, caller, url);
    return { url, ended: await cancelMergeRequest(context.storage, caller, url) };
  });

  /**
   * The Create PR button for a worker: the PR tab is the only place a
   * coordinator's work becomes a pull request, after review. A build
   * pipeline raises its own while active; forks and terminal leftovers can publish.
   */
  register(createCoordinatorPrCommand, async (args, context) => {
    const caller = await coordinatorCaller(args.scope, context);
    const input = record(args.input, "the pull request input");
    const requestId = asNonBlankString(input.requestId, "requestId");
    const environmentId = asNonBlankString(input.environmentId, "environmentId");
    const targetBranch = optionalText(input.targetBranch, "targetBranch", 500);
    const nodeId = optionalText(input.nodeId, "nodeId", 200);
    const remote = await remoteNode(context, caller, nodeId);
    if (remote) await remote.environment(environmentId);
    else await requireCoordinatorWorker(context, caller, environmentId);
    return withCoordinatorReceipt(
      context,
      caller,
      { requestId, action: "create-pr", payload: { environmentId, targetBranch, nodeId } },
      async (receipt) => {
        const launch = {
          environmentId,
          projectId: remote?.projectId ?? caller.projectId,
          targetBranch,
          requestId: `coordinator-pr:${requestKey(caller, requestId)}`,
        };
        const result = remote
          ? {
              ...(await withRetryAdvice(RETRY_SAME_REQUEST, () =>
                remote.call<JsonRecord>("create_controller_pr", launch, launch.requestId),
              )),
              nodeId: remote.nodeId,
            }
          : await launchWorkerPr(context, dependencies, launch);
        // Only a PR this request raises is followed; a skipped one is someone else's.
        if (result.status === "launched")
          await followPullRequest(context, caller, {
            environmentId,
            nodeId: remote?.nodeId,
            requestId: `pr-follow:${requestId}`,
            source: "create-pr",
            publication: {
              tabId: asNonBlankString(result.tabId, "PR tabId"),
              requestedAt: receipt.createdAt,
            },
          });
        return result;
      },
    );
  });

  /**
   * The Resolve Conflicts button for a worker's pull request. Its PR is then
   * followed (the same record `create_pr` writes), and the Resolve tab
   * finishing wakes the coordinator once with the refreshed PR state.
   */
  register(resolveCoordinatorConflictsCommand, async (args, context) => {
    const caller = await coordinatorCaller(args.scope, context);
    const input = record(args.input, "the conflict resolution input");
    const requestId = asNonBlankString(input.requestId, "requestId");
    const environmentId = asNonBlankString(input.environmentId, "environmentId");
    const targetBranch = optionalText(input.targetBranch, "targetBranch", 500);
    const nodeId = optionalText(input.nodeId, "nodeId", 200);
    const remote = await remoteNode(context, caller, nodeId);
    if (remote) await remote.environment(environmentId);
    else await requireCoordinatorWorker(context, caller, environmentId);
    return withCoordinatorReceipt(
      context,
      caller,
      {
        requestId,
        action: "resolve-conflicts",
        payload: { environmentId, targetBranch, nodeId },
      },
      async (receipt) => {
        const launch = {
          environmentId,
          projectId: remote?.projectId ?? caller.projectId,
          targetBranch,
          requestId: `coordinator-resolve:${requestKey(caller, requestId)}`,
        };
        const result = remote
          ? {
              ...(await withRetryAdvice(RETRY_SAME_REQUEST, () =>
                remote.call<JsonRecord>("resolve_controller_conflicts", launch, launch.requestId),
              )),
              nodeId: remote.nodeId,
            }
          : await launchWorkerResolve(context, dependencies, launch);
        if (typeof result.tabId !== "string" || !result.tabId)
          throw new Error("The Resolve tab did not report its tab");
        await followPullRequest(context, caller, {
          environmentId,
          nodeId: remote?.nodeId,
          requestId: `pr-follow:${requestId}`,
          source: "resolve-conflicts",
          ...(typeof result.prUrl === "string" && result.prUrl ? { prUrl: result.prUrl } : {}),
          resolve: { tabId: result.tabId, requestedAt: receipt.createdAt },
        });
        return result;
      },
    );
  });

  register(launchCoordinatorFeaturePlanCommand, async (args, context) => {
    const caller = await coordinatorCaller(args.scope, context);
    const input = record(args.input, "the feature plan input");
    const requestId = asNonBlankString(input.requestId, "requestId");
    const message = asNonBlankString(input.message, "message").trim();
    if (message.length > 100_000) throw new Error("message must be at most 100000 characters");
    const featureId = optionalText(input.featureId, "featureId", 200);
    if (featureId) {
      const plan = await context.storage.kanban.getFeaturePlan(featureId);
      if (!plan || plan.projectId !== caller.projectId)
        throw new Error("Feature plan not found in this project");
    }
    return withCoordinatorReceipt(
      context,
      caller,
      { requestId, action: "launch-feature-plan", payload: { featureId, message } },
      async () => {
        const key = requestKey(caller, requestId);
        const id =
          featureId ??
          (
            await context.storage.kanban.createFeaturePlan(
              caller.projectId,
              `feature-coordinator-${key}`,
            )
          ).id;
        const operationId = `planning-coordinator-${key}`;
        // Before planning starts: a full workflow store refuses here, not after the turn began.
        const association = await followFeaturePlan(context, caller, {
          featureId: id,
          operationId,
          requestId,
        });
        const attached = (
          plan: Awaited<ReturnType<typeof context.storage.kanban.getFeaturePlan>>,
        ) =>
          plan?.planning?.operationId === operationId ||
          Boolean(plan?.messages.some((entry) => entry.id === operationId));
        const plan = await context.storage.kanban.getFeaturePlan(id);
        if (attached(plan)) {
          await context.storage.coordinators.completeCoordinatorWorkflowAssociation(
            association.id,
            id,
          );
          return { featureId: id, phase: plan?.planning?.phase ?? null, reused: true };
        }
        try {
          const planning = await run<JsonRecord>(context, "start_feature_planning", {
            featureId: id,
            operationId,
            kind: "feature",
            userMessage: message,
          });
          await context.storage.coordinators.completeCoordinatorWorkflowAssociation(
            association.id,
            id,
          );
          return { featureId: id, phase: planning.phase ?? null, reused: false };
        } catch (error) {
          // Release only a confirmed pre-start refusal. An attached exchange (or
          // an unreadable plan) keeps its reservation for reconciliation/retry.
          const current = await context.storage.kanban.getFeaturePlan(id);
          if (!attached(current))
            await context.storage.coordinators.releasePendingCoordinatorWorkflowAssociation(
              association.id,
            );
          throw error;
        }
      },
    );
  });

  register(getCoordinatorFeaturePlanCommand, async (args, context) => {
    const caller = await coordinatorCaller(args.scope, context);
    const featureId = asNonBlankString(args.featureId, "featureId");
    const plan = await context.storage.kanban.getFeaturePlan(featureId);
    if (!plan || plan.projectId !== caller.projectId)
      throw new Error("Feature plan not found in this project");
    const lastAssistant = plan.messages.findLast((entry) => entry.role === "assistant");
    return {
      featureId: plan.id,
      title: plan.title,
      status: plan.status,
      summary: plan.summary.slice(0, 4_000),
      stories: plan.stories.slice(0, 100).map((story) => ({ id: story.id, title: story.title })),
      planning: isFeaturePlanningRecord(plan.planning)
        ? {
            phase: plan.planning.phase,
            ...(plan.planning.failure ? { failure: plan.planning.failure.message } : {}),
          }
        : null,
      lastReply: lastAssistant ? lastAssistant.content.slice(0, 8_000) : null,
      ...(plan.buildPipelineId ? { buildPipelineId: plan.buildPipelineId } : {}),
    };
  });

  register(requestCoordinatorRootChangesCommand, async (args, context) => {
    const caller = await coordinatorCaller(args.scope, context);
    const input = record(args.input, "the request");
    const requestId = asNonBlankString(input.requestId, "requestId");
    // A worker on another node gets a patch built here after approval (to-do 0395 (retired) task 2).
    const remote = await remoteNode(context, caller, optionalText(input.nodeId, "nodeId", 200));
    const environment = remote
      ? await remoteWorker(remote, asNonBlankString(input.environmentId, "environmentId"))
      : await requireCoordinatorWorker(context, caller, input.environmentId);
    const reason = asNonBlankString(input.reason, "reason").trim().slice(0, 500);
    const files = input.files === undefined ? [] : input.files;
    if (
      !Array.isArray(files) ||
      files.length > 200 ||
      !files.every(
        (file) =>
          typeof file === "string" &&
          file.length > 0 &&
          file.length <= 512 &&
          !file.startsWith("/") &&
          !file.split("/").includes(".."),
      )
    )
      throw new Error("files are up to 200 paths inside the project");
    const workspace = await context.storage.coordinators.getCoordinatorWorkspaceById(
      caller.coordinatorId,
    );
    const conversation = workspace?.conversations.find((item) => item.id === caller.conversationId);
    if (!conversation) throw new Error("This coordinator conversation has no mailbox");
    return withCoordinatorReceipt(
      context,
      caller,
      {
        requestId,
        action: "request-root-changes",
        payload: {
          environmentId: environment.id,
          files,
          reason,
          ...(remote ? { nodeId: remote.nodeId } : {}),
        },
      },
      async () => {
        const self = remote ? null : await run<JsonRecord>(context, "get_node_status", {});
        const created = await run<JsonRecord>(context, "create_node_action_request", {
          requestId: `root-changes-coordinator-${requestKey(caller, requestId)}`,
          kind: "apply-root-changes",
          targets: [
            {
              // `projectId` is this node's project, whose checkout the user
              // picks from; `nodeProjectId` is the copy that owns the worker.
              ...(remote
                ? {
                    nodeId: remote.nodeId,
                    nodeName: remote.nodeName,
                    nodeProjectId: remote.projectId,
                  }
                : { nodeId: self!.nodeId, nodeName: "this machine" }),
              environmentId: environment.id,
              environmentName: environment.name,
              projectId: caller.projectId,
              ...(files.length ? { files } : {}),
            },
          ],
          requestedBy: {
            coordinatorEnvironmentId: coordinatorRuntimeId(
              caller.coordinatorId,
              caller.conversationId,
            ),
            coordinatorTabId: conversation.tabId,
            projectId: caller.projectId,
          },
          reason,
        });
        return {
          environmentId: environment.id,
          approvalRequestId: created.requestId,
          state: "pending",
          ...(remote ? { nodeId: remote.nodeId } : {}),
        };
      },
    );
  });

  /** The user's file picker: the checkout's changed files. Read-only. */
  register(listProjectRootChangesCommand, async (args, context) => {
    const projectId = asNonBlankString(args.projectId, "projectId");
    return listRootChanges(await resolveProjectGitRoot(context.storage, projectId));
  });

  /**
   * Runs only from an approved `apply-root-changes` request (and the
   * coordinator's command invoker refuses it by name): the user picked these
   * paths.
   */
  register(applyProjectRootChangesCommand, async (args, context) => {
    const paths = args.paths;
    if (!Array.isArray(paths) || !paths.every((entry) => typeof entry === "string"))
      throw new Error("Expected paths");
    const input = {
      projectId: asNonBlankString(args.projectId, "projectId"),
      environmentId: asNonBlankString(args.environmentId, "environmentId"),
      paths: paths as string[],
    };
    // A worker on another node: the patch is built here and sent there.
    if (args.nodeId !== undefined)
      return applyRootChangesOnNode(context, {
        ...input,
        nodeId: asNonBlankString(args.nodeId, "nodeId"),
        nodeName: asNonBlankString(args.nodeName, "nodeName"),
        nodeProjectId: asNonBlankString(args.nodeProjectId, "nodeProjectId"),
        requestKey: asNonBlankString(args.requestKey, "requestKey"),
      });
    return applyRootChanges(context, input);
  });

  /**
   * The other half on the worker's node: a patch of the command node's
   * checkout the user approved there; the worker gets all of it or none
   * (to-do 0395 (retired) task 2).
   */
  register(applyControllerRootPatchCommand, async (args, context) =>
    applyControllerRootPatch(context, {
      projectId: asNonBlankString(args.projectId, "projectId"),
      environmentId: asNonBlankString(args.environmentId, "environmentId"),
      patch: args.patch,
      sha256: args.sha256,
    }),
  );
}
