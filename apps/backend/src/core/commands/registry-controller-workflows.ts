import {
  controllerMultiReviewSurfaceCommand,
  createControllerEnvironmentCommand,
  createControllerPrCommand,
  editControllerWorkerTabCommand,
  getMultiReviewLaunchDefaultsCommand,
  launchControllerMultiReviewCommand,
  launchControllerTerminalCommand,
  launchMultiReviewCommand,
  openControllerBrowserCommand,
  finishControllerMergeCommand,
  prepareControllerMergeCommand,
  resolveControllerConflictsCommand,
  startControllerBuildPipelineCommand,
  startControllerMultiReviewCommand,
} from "@orkestrator/protocol/contract/domains/coordinator";
import {
  isStartBuildPipelineInput,
  type StartBuildPipelineInput,
} from "@orkestrator/protocol/build-pipeline";
import { parseGitHubPullRequestLink } from "@orkestrator/protocol/github-pull-requests";
import { isReviewTestCoverageMode } from "@orkestrator/protocol/review-test-coverage";
import { isPipelineTestOrder } from "@orkestrator/protocol/pipeline-test-order";
import {
  isLaunchMultiReviewActionInput,
  isMultiReviewModelSelection,
  isMultiReviewTerminalPhase,
  splitMultiReviewTesting,
  isMultiReviewWorkflow,
  isStartMultiReviewInput,
  MULTI_REVIEW_CUSTOM_ADDRESS_FINDINGS_INSTRUCTION_MAX_LENGTH,
  type MultiReviewActionResult,
  type StartMultiReviewInput,
} from "@orkestrator/protocol/multi-review";
import { COORDINATOR_DELEGATION_PRESENTATION } from "@orkestrator/protocol/review-evidence-frames";

import type { ResultOf } from "@orkestrator/protocol/contract/command";
import type { CommandContext } from "./context.js";
import { conciseError } from "./error-text.js";
import { asNonBlankString, stripWorkflowSnapshotSecrets } from "./helpers.js";
import { coordinatorBuildTicket } from "../build-pipeline/launch.js";
import { assertContainerDelegationCommitPublished } from "./registry-coordinator.js";
import type { CommandRegistrar, RegistryDependencies } from "./registry-types.js";
import {
  buildPipelineInputWithDefaults,
  multiReviewButtonStart,
  multiReviewInputWithDefaults,
  readLaunchModelCatalog,
  runMultiReviewSurface,
  savedLaunchSettings,
  startMultiReviewAt,
} from "../coordinator/index.js";
import { launchWorkerPr, launchWorkerResolve } from "../coordinator/pr.js";
import { isProjectHomeEnvironment } from "../project-home-environment.js";
import { openMultiReviewTab } from "../review/index.js";
import { MULTIPLE_CONTROLLERS } from "../ticket-operations.js";
import {
  editWorkerTabWithTeardown,
  launchWorkerTerminal,
  openWorkerBrowser,
  parseBrowserOpen,
  parseTabEdit,
  parseTerminalLaunch,
  requireProjectWorker,
  surfaceKey,
  surfaceRecord,
} from "../worker-surface-runs.js";

/**
 * Workflow actions a command node's coordinator runs on this node.
 *
 * The coordinator, its delegations and its workflow associations live on the
 * command node; these run the work here with this node's saved defaults (its
 * own settings under the command node's inherited ones) and this node's model
 * catalogue, exactly as the button or a local coordinator would. Each one is
 * idempotent for a retried request: an environment by its control request ID,
 * a build by its admission key, a review by the ID the command node reserved.
 *
 * The command node calls them through the node link, which only an attached
 * command node can use.
 */

/** The surfaces `controller_multi_review_surface` opens. */
const MULTI_REVIEW_SURFACES = [
  "root",
  "address-findings",
  "address",
  "reviewer",
  "custom-address",
] as const;

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

async function environmentOf(context: CommandContext, environmentId: unknown) {
  const environment = await context.storage.getEnvironment(
    asNonBlankString(environmentId, "environmentId"),
  );
  if (!environment) throw new Error("That environment does not exist on this node.");
  if (isProjectHomeEnvironment(environment)) {
    throw new Error("The project checkout is not a worker environment.");
  }
  return environment;
}

function actionResult(
  workflow: MultiReviewActionResult["workflow"],
  reused: boolean,
  ui: MultiReviewActionResult["ui"],
  recovery?: string,
): MultiReviewActionResult {
  return {
    workflow: stripWorkflowSnapshotSecrets(workflow),
    reused,
    outcome: ui.status === "opened" ? "opened" : "partial",
    ui,
    ...(recovery ? { recovery } : {}),
  };
}

export function registerControllerWorkflowCommands(
  register: CommandRegistrar,
  dependencies: Pick<RegistryDependencies, "commands">,
): void {
  const running = new Map<string, Promise<unknown>>();
  const serialize = async <T>(key: string, action: () => Promise<T>): Promise<T> => {
    const prior = running.get(key);
    const next = (prior ?? Promise.resolve()).catch(() => undefined).then(action);
    running.set(key, next);
    try {
      return await next;
    } finally {
      if (running.get(key) === next) running.delete(key);
    }
  };

  const run = async <T>(
    context: CommandContext,
    command: string,
    args: Record<string, unknown>,
  ): Promise<T> => {
    const handler = dependencies.commands.get(command);
    if (!handler) throw new Error(`Backend command is unavailable: ${command}`);
    return (await handler(args, context)) as T;
  };
  const worker = (args: Record<string, unknown>, context: CommandContext) =>
    requireProjectWorker(
      context,
      asNonBlankString(args.projectId, "projectId"),
      args.environmentId,
    );

  /*
   * A coordinator's worker surfaces (to-do 0395, retired). The command node holds the
   * receipt and passes the key it derived from it, so a retry after a lost
   * answer reattaches to the same job or tab here.
   */
  register(launchControllerTerminalCommand, async (args, context) => {
    const environment = await worker(args, context);
    const launch = parseTerminalLaunch(surfaceRecord(args.input, "the terminal input"));
    return launchWorkerTerminal(
      context,
      run,
      environment.id,
      launch,
      `controller:${surfaceKey(args.key)}`,
    );
  });

  register(openControllerBrowserCommand, async (args, context) => {
    const environment = await worker(args, context);
    const open = parseBrowserOpen(args, environment.id);
    return openWorkerBrowser(context, environment.id, open, surfaceKey(args.key));
  });

  register(editControllerWorkerTabCommand, async (args, context) => {
    const environment = await worker(args, context);
    return editWorkerTabWithTeardown(context, run, environment.id, parseTabEdit(args));
  });

  register(createControllerPrCommand, async (args, context) => {
    const targetBranch = args.targetBranch;
    if (
      targetBranch !== undefined &&
      (typeof targetBranch !== "string" || !targetBranch.trim() || targetBranch.length > 500)
    )
      throw new Error("Expected targetBranch of 1-500 characters");
    return launchWorkerPr(context, dependencies, {
      projectId: asNonBlankString(args.projectId, "projectId"),
      environmentId: asNonBlankString(args.environmentId, "environmentId"),
      requestId: asNonBlankString(args.requestId, "requestId"),
      ...(typeof targetBranch === "string" ? { targetBranch: targetBranch.trim() } : {}),
    });
  });

  // A command node's coordinator wants to merge a worker's pull request: this
  // node's setting and pipeline results decide, and its workspace runs the tests.
  register(prepareControllerMergeCommand, async (args, context) => {
    const environment = await worker(args, context);
    if (!context.mergeDecisions) throw new Error("Merge decisions are unavailable");
    const headSha = asNonBlankString(args.headSha, "headSha");
    if (!/^[a-f0-9]{40}$/.test(headSha)) throw new Error("Expected headSha to be a commit");
    const baseRef = args.baseRef;
    const prUrl = asNonBlankString(args.prUrl, "prUrl");
    const service = context.mergeDecisions;
    const { lanes } = service;
    const { request, headBranch } = args;
    const decide = () =>
      service.decide({
        environmentId: environment.id,
        prUrl,
        headSha,
        ...(typeof baseRef === "string" && baseRef.trim() ? { baseRef: baseRef.trim() } : {}),
        ...(typeof headBranch === "string" && headBranch.trim()
          ? { headBranch: headBranch.trim() }
          : {}),
        origin: {
          kind: "remote-coordinator",
          at: new Date().toISOString(),
          // Absent from a machine with an older version, which then tests again as before.
          ...(typeof request === "string" && request.trim()
            ? { request: request.trim().slice(0, 200) }
            : {}),
        },
      });
    if (await service.requiresChecks()) return decide();
    const link = parseGitHubPullRequestLink(prUrl);
    if (!link) throw new Error("Expected prUrl to be a pull request");
    // This node's own merges of the repository wait until that one is through. Another
    // environment asked about the same merge shares the turn the first one has.
    const turn = await lanes.lease(`${link.owner}/${link.repo}`, environment.id, {
      merge: `${link.number}@${headSha}`,
    });
    if (turn === null)
      return {
        kind: "refused" as const,
        reason:
          "Other pull requests of this repository are merging on its machine. Try again in a few minutes.",
      };
    let kept = false;
    try {
      const decision = await decide();
      kept = decision.kind === "ready";
      return kept ? { ...decision, turn } : decision;
    } finally {
      if (!kept) lanes.endLease(environment.id, turn);
    }
  });

  // The merge that `prepare_controller_merge` allowed is through, or was given up.
  // The environment may be gone by then, so nothing else is looked up.
  register(finishControllerMergeCommand, async (args, context) => {
    const environmentId = asNonBlankString(args.environmentId, "environmentId");
    const turn = asNonBlankString(args.turn, "turn");
    return { ended: context.mergeDecisions?.lanes.endLease(environmentId, turn) === true };
  });

  // The Resolve Conflicts button for a command node's coordinator: this
  // node's PR reading, repository defaults and Resolve action default decide.
  register(resolveControllerConflictsCommand, async (args, context) => {
    const targetBranch = args.targetBranch;
    if (
      targetBranch !== undefined &&
      (typeof targetBranch !== "string" || !targetBranch.trim() || targetBranch.length > 500)
    )
      throw new Error("Expected targetBranch of 1-500 characters");
    return launchWorkerResolve(context, dependencies, {
      projectId: asNonBlankString(args.projectId, "projectId"),
      environmentId: asNonBlankString(args.environmentId, "environmentId"),
      requestId: asNonBlankString(args.requestId, "requestId"),
      ...(typeof targetBranch === "string" ? { targetBranch: targetBranch.trim() } : {}),
    });
  });

  /** A worker environment whose first prompt is shown as the coordinator's delegation. */
  register(createControllerEnvironmentCommand, async (args, context) => {
    if (!record(args.input)) throw new Error("Expected input.");
    const controlRequestId = asNonBlankString(args.controlRequestId, "controlRequestId");
    const input = args.input;
    // A container is made from the remote: its base commit must be published,
    // as for a coordinator's container worker on its own node.
    if (
      input.environmentType === "containerized" &&
      typeof input.projectId === "string" &&
      typeof input.delegationBaseCommit === "string"
    ) {
      await assertContainerDelegationCommitPublished(
        context,
        input.projectId,
        input.delegationBaseCommit,
      );
    }
    const create = dependencies.commands.get("create_environment");
    if (!create) throw new Error("Environment creation is unavailable.");
    const created = await create({ ...args.input, controlRequestId }, context);
    if (!record(created) || typeof created.id !== "string") {
      throw new Error("Environment creation returned no environment.");
    }
    const presentation = args.presentation;
    if (
      record(presentation) &&
      presentation.kind === COORDINATOR_DELEGATION_PRESENTATION &&
      typeof presentation.frame === "string"
    ) {
      return context.storage.updateEnvironment(created.id, {
        initialPromptPresentation: {
          kind: COORDINATOR_DELEGATION_PRESENTATION,
          frame: presentation.frame,
        },
      });
    }
    return created as ResultOf<typeof createControllerEnvironmentCommand>;
  });

  register(startControllerBuildPipelineCommand, async (args, context) => {
    if (!context.buildPipelines) throw new Error("Build pipeline supervisor is unavailable");
    if (!record(args.input) || typeof args.input.projectId !== "string") {
      throw new Error("Invalid build pipeline request");
    }
    const projectId = args.input.projectId;
    if (!(await context.storage.getProject(projectId))) {
      throw new Error("That project does not exist on this node.");
    }
    // A ticket build here is admitted by the command node asking. Two command
    // nodes each see only their own admissions, so neither can guarantee one
    // build per ticket attempt: refuse before anything starts, as
    // execute_ticket_build does, with the code the caller reads as "not started".
    if (
      typeof args.input.taskId === "string" &&
      args.input.taskId.trim() &&
      (context.nodes?.listControllers().length ?? 0) > 1
    ) {
      throw Object.assign(new Error(MULTIPLE_CONTROLLERS), {
        code: "coordinator-build-ticket-required",
      });
    }
    // Choices the coordinator left out run this node's Build button defaults.
    const input = buildPipelineInputWithDefaults(
      args.input,
      savedLaunchSettings(await context.storage.loadConfig(), projectId),
    );
    if (!isStartBuildPipelineInput(input) || input.projectId !== projectId) {
      throw new Error("Invalid build pipeline request");
    }
    if (!input.delegationBaseBranch || !input.delegationBaseCommit) {
      throw new Error("Coordinator build pipelines require an explicit base branch and commit");
    }
    // The ticket is this node's: the build links to it here, as on the command node.
    // The snapshot is the ticket's own text, so Verify judges the ticket's criteria.
    const ticket = await coordinatorBuildTicket(context, projectId, input);
    if (input.existingEnvironmentId) {
      const environment = await context.storage.getEnvironment(input.existingEnvironmentId);
      if (
        !environment ||
        environment.projectId !== projectId ||
        environment.createdFromCommit?.toLowerCase() !== input.delegationBaseCommit.toLowerCase()
      ) {
        throw new Error(
          "The existing worker environment was not created from the requested delegation commit",
        );
      }
    } else if (input.environmentType === "containerized") {
      await assertContainerDelegationCommitPublished(
        context,
        projectId,
        input.delegationBaseCommit,
      );
    }
    // The pipeline's admission key makes a retried start return the first one.
    return context.buildPipelines.start(
      { ...(input as StartBuildPipelineInput), ...ticket },
      typeof args.coordinatorLaunchId === "string" && args.coordinatorLaunchId.trim()
        ? args.coordinatorLaunchId
        : undefined,
      undefined,
      undefined,
      isReviewTestCoverageMode(args.reviewTestCoverage) ? args.reviewTestCoverage : undefined,
      isPipelineTestOrder(args.pipelineTestOrder) ? args.pipelineTestOrder : undefined,
      // The command node's caller is waiting on the link: creating the
      // environment can outlast it, and the saved pipeline is the answer.
      true,
    );
  });

  /** The Multi Review button, under an ID the caller reserved for this request. */
  const launchMultiReviewButton = async (
    args: Record<string, unknown>,
    context: CommandContext,
  ): Promise<MultiReviewActionResult> => {
    if (!context.multiReviews) throw new Error("Multi Review supervisor is unavailable");
    const service = context.multiReviews;
    const input: unknown = args.input;
    if (!isLaunchMultiReviewActionInput(input)) {
      throw new Error("Invalid Multi Review button action");
    }
    const reservedId = asNonBlankString(args.reservedId, "reservedId");
    const environment = await environmentOf(context, input.environmentId);
    const start = await multiReviewButtonStart(
      context,
      dependencies,
      environment.projectId,
      environment,
      input,
    );
    return serialize(environment.id, async () => {
      let saved = await context.storage.getMultiReviewWorkflow(reservedId);
      let reused = Boolean(saved);
      if (!saved) {
        // An active review is reused, as the button reuses it.
        const active = (await context.storage.listMultiReviewWorkflows(environment.id)).find(
          (entry) =>
            isMultiReviewWorkflow(entry.snapshot) &&
            !isMultiReviewTerminalPhase(entry.snapshot.phase),
        );
        if (active) {
          saved = active;
          reused = true;
        } else {
          const started = await startMultiReviewAt(
            context,
            service,
            start,
            reservedId,
            isReviewTestCoverageMode(args.reviewTestCoverage) ? args.reviewTestCoverage : undefined,
            isPipelineTestOrder(args.pipelineTestOrder) ? args.pipelineTestOrder : undefined,
          );
          saved = started.saved;
          reused = started.reused;
        }
      }
      if (!saved || !isMultiReviewWorkflow(saved.snapshot)) {
        throw new Error(
          "Multi Review did not produce a valid durable snapshot; retry the same requestId",
        );
      }
      let workflow = { ...saved.snapshot, backendRevision: saved.revision };
      try {
        return actionResult(workflow, reused, await openMultiReviewTab(context.storage, workflow));
      } catch (error) {
        let recovery = `The review is saved but its tab could not be opened: ${conciseError(error)} Start the environment, close a tab if needed, then use open_multi_review with this workflow ID.`;
        if (!reused && !isMultiReviewTerminalPhase(workflow.phase)) {
          try {
            workflow = await service.cancel(workflow.id);
            recovery +=
              workflow.phase === "cancelled"
                ? " The new review was cancelled; its record is retained for recovery."
                : " Cancellation is still in progress; the saved review is retained for recovery.";
          } catch {
            recovery +=
              " Cancellation could not be confirmed. The review may still be running; inspect it and use cancel_multi_review before launching another.";
          }
        }
        return actionResult(workflow, reused, { status: "unavailable" }, recovery);
      }
    });
  };
  register(launchControllerMultiReviewCommand, async (args, context) => {
    // A command node that predates the Test step refuses a workflow holding a
    // field it does not know, and would report a review that started as failed.
    const result = await launchMultiReviewButton(args, context);
    const { snapshot, testing } = splitMultiReviewTesting(result.workflow);
    return { ...result, workflow: snapshot, ...(testing === undefined ? {} : { testing }) };
  });
  /**
   * The same button for a renderer on this node: `{ input, reservedId }`, with
   * `reservedId` minted once per click. Omitted rows, target branch and review
   * instruction take this node's saved defaults, an active review is reused,
   * and the root tab is written into the environment's pane layout here, so
   * a renderer that disappears mid-launch cannot leave a review without a tab.
   */
  register(launchMultiReviewCommand, launchMultiReviewButton);

  /**
   * The rows a plain Multi Review click runs on this environment, for the
   * configure dialog to open on. Resolved by the same `multiReviewButtonStart`
   * the launch uses, over this node's saved settings and its own model
   * catalogue, so the dialog and a plain click can never disagree and a
   * window's stale copy of the catalogue never decides a model.
   */
  register(getMultiReviewLaunchDefaultsCommand, async (args, context) => {
    const environment = await environmentOf(context, args.environmentId);
    const start = await multiReviewButtonStart(
      context,
      dependencies,
      environment.projectId,
      environment,
      { environmentId: environment.id },
    );
    return {
      reviewers: start.reviewers,
      // Always filled for omitted rows; the fallback only satisfies the type.
      reviewModel: start.reviewModel ?? start.addressFindingsModel,
      addressFindingsModel: start.addressFindingsModel,
      autoAddressFindings: start.autoAddressFindings ?? false,
      autoPr: start.autoPr ?? false,
    };
  });

  /**
   * Open a saved review's root, Address Findings or reviewer tab, address its
   * findings, or start a custom Address Findings.
   */
  register(controllerMultiReviewSurfaceCommand, async (args, context) => {
    const surface = args.surface;
    if (!(MULTI_REVIEW_SURFACES as readonly unknown[]).includes(surface)) {
      throw new Error(`Expected surface ${MULTI_REVIEW_SURFACES.join(", ")}.`);
    }
    const id = asNonBlankString(args.workflowId, "workflowId");
    const saved = await context.storage.getMultiReviewWorkflow(id);
    if (!saved || !isMultiReviewWorkflow(saved.snapshot)) {
      throw new Error("Multi Review not found on this node");
    }
    const review = { snapshot: saved.snapshot, revision: saved.revision };
    if (surface === "reviewer") {
      const reviewerId = asNonBlankString(args.reviewerId, "reviewerId");
      return runMultiReviewSurface(context, review, "root", undefined, reviewerId);
    }
    if (surface === "address" || surface === "custom-address") {
      const environment = await context.storage.getEnvironment(saved.snapshot.environmentId);
      if (isProjectHomeEnvironment(environment)) {
        throw new Error("The project checkout is not a worker environment.");
      }
    }
    if (surface === "custom-address") {
      const instruction = asNonBlankString(args.instruction, "instruction").trim();
      if (instruction.length > MULTI_REVIEW_CUSTOM_ADDRESS_FINDINGS_INSTRUCTION_MAX_LENGTH) {
        throw new Error("The custom Address Findings instruction is too long");
      }
      const model = args.addressFindingsModel;
      if (model !== undefined && !isMultiReviewModelSelection(model)) {
        throw new Error("Expected addressFindingsModel to be { agent, model, reasoningEffort? }");
      }
      // A command node's retry after a lost answer can arrive once that run is
      // past its handoff, when the review is no longer ready: report the run
      // this instruction started instead of refusing it.
      const launch = saved.snapshot.addressFindingsLaunch;
      if (
        saved.snapshot.phase !== "ready" &&
        !saved.snapshot.addressPromptPending &&
        launch?.kind === "custom" &&
        launch.instruction === instruction &&
        (model === undefined ||
          (launch.model.agent === model.agent &&
            launch.model.model === model.model &&
            launch.model.reasoningEffort === model.reasoningEffort))
      ) {
        return runMultiReviewSurface(context, review, "address-findings");
      }
      return runMultiReviewSurface(context, review, "address", undefined, undefined, {
        instruction,
        // Omitted, the custom Address Findings runs the review's own Address
        // Findings model, as the dialog's model picker starts on it.
        addressFindingsModel: model ?? saved.snapshot.addressFindingsModel,
      });
    }
    return runMultiReviewSurface(
      context,
      review,
      surface as "root" | "address-findings" | "address",
    );
  });

  /** The low-level start after a successful build, under a reserved ID. */
  register(startControllerMultiReviewCommand, async (args, context) => {
    if (!context.multiReviews) throw new Error("Multi review supervisor is unavailable");
    const reservedId = asNonBlankString(args.reservedId, "reservedId");
    const buildPipelineId = asNonBlankString(args.buildPipelineId, "buildPipelineId");
    if (!record(args.input) || typeof args.input.environmentId !== "string") {
      throw new Error("Invalid multi-review request");
    }
    const existing = await context.storage.getMultiReviewWorkflow(reservedId);
    if (existing) return existing.snapshot as ResultOf<typeof startControllerMultiReviewCommand>;
    const environment = await environmentOf(context, args.input.environmentId);
    const build = (await context.storage.getBuildPipeline(buildPipelineId))?.snapshot;
    if (
      !record(build) ||
      build.projectId !== environment.projectId ||
      build.environmentId !== environment.id ||
      build.phase !== "complete"
    ) {
      throw new Error(
        "Multi-review can start only after the associated build pipeline completed successfully",
      );
    }
    const requested = args.input;
    // Validate explicit automation before defaults: the resolver treats an
    // omitted flag as a saved preference, which must not repair malformed input.
    if (
      (requested.autoAddressFindings !== undefined &&
        typeof requested.autoAddressFindings !== "boolean") ||
      (requested.autoPr !== undefined && typeof requested.autoPr !== "boolean")
    ) {
      throw new Error("Invalid multi-review request");
    }
    const input = await multiReviewInputWithDefaults(
      { ...requested, projectId: environment.projectId },
      savedLaunchSettings(await context.storage.loadConfig(), environment.projectId, environment),
      () =>
        readLaunchModelCatalog(
          dependencies.commands.get("get_native_agent_model_catalog"),
          environment.id,
          context,
        ),
    );
    if (!isStartMultiReviewInput(input)) throw new Error("Invalid multi-review request");
    return context.multiReviews.start(input as StartMultiReviewInput, reservedId) as Promise<
      ResultOf<typeof startControllerMultiReviewCommand>
    >;
  });
}
