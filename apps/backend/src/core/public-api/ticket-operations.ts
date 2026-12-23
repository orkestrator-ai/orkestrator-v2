import { runWithContinuation } from "./background.js";
import { createHash, randomUUID } from "node:crypto";
import {
  isBuildPipeline,
  isPipelineSource,
  type BuildPipeline,
  type StartBuildPipelineInput,
  type TaskSnapshot,
} from "@orkestrator/protocol/build-pipeline";
import type { ReviewTestCoverageMode } from "@orkestrator/protocol/review-test-coverage";
import type { PipelineTestOrder } from "@orkestrator/protocol/pipeline-test-order";
import {
  githubIssueBuildTicket,
  linearIssueBuildTicket,
  type LinearBuildIssue,
} from "@orkestrator/protocol/build-pipeline-tickets";
import type { ArgsOf } from "@orkestrator/protocol/contract/command";
import type { GitHubIssueDetail } from "@orkestrator/protocol/contract/domains/pull-requests";
import {
  createCompleteTicketCommand,
  getTicketOperationCommand,
  launchTicketBuildCommand,
  type TicketLaunch,
  type TicketOperationSnapshot,
} from "@orkestrator/protocol/contract/domains/pipelines";
import type { CommandContext, CommandRegistrar, RegistryDependencies } from "../commands/index.js";
import {
  buildPipelineStartWithSavedDefaults,
  freezeKanbanTicket,
  saveTicketDeliveryPolicy,
} from "../build-pipeline/launch.js";
import { buildAdmissionKey } from "../build-pipeline/index.js";
import { resolveGitHubRepository } from "../git/index.js";
import { listLinearIssueComments } from "../linear/index.js";
import { assertValidPromptImages } from "../prompt-attachments.js";
import { admitTicket, isBoardLaunch } from "../ticket-admission.js";
import { linearBoardLinkKey, type KanbanTask } from "../storage/index.js";
import { requireProject } from "./actions-discovery.js";
import { createPublicActionContext, runMutation } from "./dispatch.js";
import {
  isActiveRecord,
  operationStatus,
  requestKey,
  type PublicOperationRecord,
} from "./operation-ledger.js";
import { reconcileOperation, registerReconciler } from "./reconciler.js";
import type {
  MutationActionHandler,
  OperationHandle,
  OperationPatch,
  PublicActionContext,
} from "./types.js";

type Create = ArgsOf<typeof createCompleteTicketCommand>;
type Launch = TicketLaunch;
type Operation = NonNullable<TicketOperationSnapshot["operation"]>;

// Separate from the CLI scopes. Neither command accepts an action or authority.
function target(projectId: string, taskId?: string) {
  return taskId === undefined
    ? `complete-ticket:${projectId}`
    : `ticket-build:${JSON.stringify([projectId, taskId])}`;
}

async function snapshot(
  ctx: PublicActionContext,
  { projectId, taskId, requestId }: ArgsOf<typeof getTicketOperationCommand>,
): Promise<TicketOperationSnapshot> {
  const { storage } = ctx.command;
  const ledger = storage.publicOperations;
  const scope = target(projectId, taskId);
  const action = taskId === undefined ? "ticket.create" : "build.launch";
  let row =
    requestId === undefined
      ? await ledger.latestPublicOperation(ctx.authority, action, scope)
      : await ledger.findPublicOperationByKey(requestKey(ctx.authority, action, scope, requestId));
  if (taskId !== undefined) {
    const creation =
      requestId === undefined
        ? await ledger.latestPublicOperation(
            ctx.authority,
            "ticket.create",
            target(projectId),
            undefined,
            taskId,
          )
        : await ledger.findPublicOperationByKey(
            requestKey(ctx.authority, "ticket.create", target(projectId), requestId),
          );
    if (creation?.result?.ticketId === taskId && (!row || creation.createdAt > row.createdAt))
      row = creation;
  }
  const namespace = (await ledger.publicOperationNamespaces()).current;
  return {
    namespace,
    installationId: ctx.installationId,
    operation: row
      ? await progress(ctx, await repairedCreate(ctx, await reconcileOperation(row, ctx)))
      : null,
  };
}

async function progress(ctx: PublicActionContext, row: PublicOperationRecord): Promise<Operation> {
  const { storage } = ctx.command;
  const result = row.result;
  const ticketId = typeof result?.ticketId === "string" ? result.ticketId : undefined;
  const reserved = row.resolved?.pipelineId;
  const pipelineId =
    typeof result?.pipelineId === "string"
      ? result.pipelineId
      : typeof reserved === "string"
        ? reserved
        : undefined;
  const status: Operation = {
    ...operationStatus(row),
    ...(typeof result?.ticketRevision === "string"
      ? { ticketRevision: result.ticketRevision }
      : {}),
    ...(ticketId ? { ticketId } : {}),
    setup: isActiveRecord(row) && row.resolved?.pipelineId ? "starting" : "none",
    actions: isActiveRecord(row) ? ["refresh"] : row.state === "succeeded" ? [] : ["review"],
  };
  if (!pipelineId) return status;
  const pipeline = (await storage.getBuildPipeline(pipelineId))?.snapshot;
  if (!pipeline && !result?.pipelineId) return status;
  if (!isBuildPipeline(pipeline) || pipeline.projectId !== row.resources.projectId)
    return { ...status, pipelineId, setup: "unavailable", actions: ["review"] };
  const environmentId = pipeline.environmentId;
  const env = environmentId ? await storage.getEnvironment(environmentId) : null;
  const phase = pipeline.phase === "paused" ? pipeline.pausedFromPhase : pipeline.phase;
  const setupPhase = (value?: string) =>
    ["creating-environment", "starting-environment", "waiting-for-setup"].includes(value ?? "");
  const base = { ...status, pipelineId, ...(environmentId ? { environmentId } : {}) };
  const failedInSetup =
    phase === "failed" && (setupPhase(pipeline.failureContext?.phase) || !environmentId);
  // The environment's setup signals describe this pipeline's own setup only
  // while the pipeline is still in setup. Once it has passed setup, a later
  // setup attempt on the same (reused) environment belongs to other work.
  if (!setupPhase(phase) && !failedInSetup)
    return { ...base, setup: "admitted", actions: ["open"] };
  if (env?.setupPhase === "failed" && !env.setupOverride && env.setupApprovalRequired)
    return { ...base, setup: "approval", actions: ["approve", "refresh"] };
  if (failedInSetup || (env?.setupPhase === "failed" && !env.setupOverride))
    return { ...base, setup: "failed", actions: ["review"] };
  return { ...base, setup: "starting", actions: ["refresh"] };
}

async function kanbanStart(
  ctx: PublicActionContext,
  task: KanbanTask,
  choices: NonNullable<Create["build"]> | Launch,
) {
  const ticket = await freezeKanbanTicket(ctx.command, task, {
    includeComments: choices.includeComments,
  });
  return buildPipelineStartWithSavedDefaults(
    {
      ...choices,
      projectId: task.projectId,
      taskId: task.id,
      ...ticket,
      deliveryPolicy: choices.deliveryPolicy ?? ticket.deliveryPolicy,
    },
    ctx.command,
  );
}

async function persistPolicy(
  ctx: PublicActionContext,
  start: StartBuildPipelineInput,
  revision: string,
  includeComments: boolean,
) {
  if (start.source?.type === "kanban") {
    const task = await ctx.command.storage.kanban.getKanbanTask(start.taskId, start.projectId);
    if (!task || (task.updatedAt ?? task.createdAt) !== revision)
      throw new Error("Ticket changed. Reload before building.");
    if (!start.deliveryPolicy || task.sections?.delivery?.policy === start.deliveryPolicy)
      return start;
    const saved = await saveTicketDeliveryPolicy(ctx.command.storage, task, start.deliveryPolicy);
    Object.assign(start, await freezeKanbanTicket(ctx.command, saved, { includeComments }));
  }
  return start;
}

type DiscussionComment = {
  id?: string | number;
  body: string;
  createdAt?: string;
  updatedAt?: string;
  authorName?: string;
};

/** Identity of a discussion's exact content, to compare two reads of it. */
function discussion(comments: readonly DiscussionComment[] | undefined): string {
  return JSON.stringify(
    (comments ?? []).map((c) => [String(c.id ?? ""), c.updatedAt ?? c.createdAt ?? "", c.body]),
  );
}

async function resolveLaunch(ctx: PublicActionContext, input: Launch) {
  const { projectId, taskId, source, revision, includeComments, ...choices } = input;
  const project = await requireProject(ctx, projectId);
  if (
    !isPipelineSource(source) ||
    !revision ||
    revision.length > 100 ||
    !taskId ||
    taskId.length > 500
  )
    throw new Error("Missing build source revision");
  const stale = new Error("Ticket changed. Reload before building.");
  if (source.type === "kanban") {
    const task = await ctx.command.storage.kanban.getKanbanTask(taskId, projectId);
    if (!task || source.taskId !== taskId || (task.updatedAt ?? task.createdAt) !== revision)
      throw stale;
    return kanbanStart(ctx, task, input);
  }
  let ticket;
  if (source.type === "linear") {
    const link = await ctx.command.storage.linear.getLinearBoardLink(linearBoardLinkKey(project));
    const read = () =>
      ctx.invoke<LinearBuildIssue & { comments: DiscussionComment[] }>("get_linear_issue", {
        ...(link ? { projectId } : {}),
        issueId: source.issueId,
      });
    const issue = await read();
    if (
      issue.updatedAt !== revision ||
      issue.id !== source.issueId ||
      issue.identifier !== source.issueIdentifier
    )
      throw stale;
    let comments: DiscussionComment[] = [];
    if (includeComments) {
      // The display read tolerates a failed comment fetch with an empty list.
      // A build that selected the discussion must not run without it.
      const apiKey = (await ctx.command.storage.kanban.getLinearAuth())?.apiKey;
      if (!apiKey) throw new Error("Linear is not connected");
      try {
        comments = await listLinearIssueComments(apiKey, source.issueId);
      } catch {
        throw new Error(
          "Could not read the Linear issue's comments. Try again, or build without comments.",
        );
      }
      // Read the issue again after the discussion, so both describe one state.
      const after = await read();
      if (after.updatedAt !== revision || discussion(after.comments) !== discussion(comments))
        throw stale;
    }
    ticket = linearIssueBuildTicket({ ...issue, comments }, projectId, includeComments);
  } else {
    const repo = resolveGitHubRepository(project.gitUrl);
    if (
      repo.owner.toLowerCase() !== source.repositoryOwner.toLowerCase() ||
      repo.name.toLowerCase() !== source.repositoryName.toLowerCase()
    )
      throw stale;
    const read = () =>
      ctx.invoke<GitHubIssueDetail>("get_github_issue", {
        projectId,
        issueNumber: source.issueNumber,
      });
    const issue = await read();
    if (issue.updatedAt !== revision || issue.number !== source.issueNumber) throw stale;
    if (includeComments) {
      // The issue and its comments are fetched independently. A second read
      // that agrees on both proves they describe the same state.
      const after = await read();
      if (after.updatedAt !== revision || discussion(after.comments) !== discussion(issue.comments))
        throw stale;
    }
    ticket = githubIssueBuildTicket(
      {
        repositoryOwner: repo.owner,
        repositoryName: repo.name,
        number: issue.number,
        title: issue.title,
        body: issue.body,
        url: issue.htmlUrl,
        status: issue.status,
        updatedAt: issue.updatedAt,
        labels: issue.labels.map((label) => label.name),
        comments: includeComments
          ? issue.comments.map((c) => ({ ...c, authorLogin: c.author?.login }))
          : [],
      },
      projectId,
    );
  }
  if (ticket.id !== taskId) throw stale;
  ticket.taskSnapshot.sourceRevision = revision;
  return buildPipelineStartWithSavedDefaults(
    {
      ...choices,
      projectId,
      taskId,
      taskTitle: ticket.title,
      source: ticket.source,
      namingPrompt: ticket.namingPrompt,
      taskSnapshot: ticket.taskSnapshot,
    },
    ctx.command,
  );
}

/** The content a build runs, without the revision stamp the edit history adds. */
function snapshotContent(snapshot: TaskSnapshot): string {
  const hash = createHash("sha256");
  hash.update(
    JSON.stringify([
      snapshot.title,
      snapshot.description,
      snapshot.acceptanceCriteria,
      snapshot.acceptanceCriteriaItems ?? null,
      snapshot.kind ?? null,
      snapshot.comments.map((comment) => comment.text),
      snapshot.images.map((image) => image.filename),
    ]),
  );
  for (const image of snapshot.images) hash.update(image.data);
  return hash.digest("hex");
}

/**
 * Builds are admitted once per ticket while one is active, whatever revision
 * it runs. A new launch may answer with that build only when it runs exactly
 * the selected content and delivery choice; otherwise the user would be told a
 * build of the edited ticket started when the old one is still running.
 */
function incompatibleActiveBuild(existing: BuildPipeline, start: StartBuildPipelineInput) {
  return (
    snapshotContent(existing.taskSnapshot) !== snapshotContent(start.taskSnapshot) ||
    (start.deliveryPolicy !== undefined && existing.deliveryPolicy !== start.deliveryPolicy)
  );
}

const ACTIVE_BUILD_DIFFERS =
  "This ticket already has an active build of different content or choices. Open it, or stop it before building again.";

async function activeBuildFor(ctx: PublicActionContext, start: StartBuildPipelineInput) {
  const key = buildAdmissionKey(start);
  for (const { snapshot } of await ctx.command.storage.listBuildPipelines(start.projectId)) {
    if (
      isBuildPipeline(snapshot) &&
      snapshot.phase !== "complete" &&
      snapshot.phase !== "failed" &&
      snapshot.admissionKey === key
    )
      return snapshot;
  }
  return undefined;
}

/** Starts under the pipeline id the operation reserved, stamped with its admission when it has one. */
async function admit(
  ctx: PublicActionContext,
  operation: OperationHandle,
  start: StartBuildPipelineInput,
  ticketOperationId?: string,
  reviewTestCoverage?: ReviewTestCoverageMode,
  testOrder?: PipelineTestOrder,
) {
  const service = ctx.command.buildPipelines;
  const id = operation.current().resolved?.pipelineId;
  if (!service || typeof id !== "string") throw new Error("Build supervisor unavailable");
  return service.start(start, undefined, ticketOperationId, id, reviewTestCoverage, testOrder);
}

const LEAF_BUILD = "Start ticket builds through the command node";

/**
 * Outside standalone mode a Kanban build is admitted by the command node
 * first, so no other machine runs the same ticket attempt; a leaf refuses it.
 */
function admitCreatedBuild(
  ctx: PublicActionContext,
  operation: OperationHandle,
  start: StartBuildPipelineInput,
) {
  const mode = ctx.command.nodes?.mode();
  if (!mode || mode === "standalone") return admit(ctx, operation, start);
  return admitTicket(ctx.command, start, null, operation.operationId, (ticketOperationId) =>
    admit(ctx, operation, start, ticketOperationId),
  );
}

const create: MutationActionHandler<Create> = {
  kind: "mutation",
  action: "ticket.create",
  parse(raw) {
    const value = raw as Create;
    if (
      !value.title.trim() ||
      value.title.length > 500 ||
      value.description.length > 100000 ||
      value.acceptanceCriteria.length > 100000
    )
      throw new Error("Invalid ticket title or body length");
    assertValidPromptImages(value.images);
    return { value, scope: target(value.projectId), intent: value };
  },
  async prepare(input, ctx) {
    const { projectId, title, description, acceptanceCriteria, images, build } = input;
    // The ticket is saved here; its build is launched through the command node.
    if (build && ctx.command.nodes?.mode() === "leaf") throw new Error(LEAF_BUILD);
    await requireProject(ctx, projectId);
    return {
      resources: { projectId },
      resolved: build ? { pipelineId: randomUUID() } : undefined,
      async execute(operation) {
        let ticketId: string | undefined;
        try {
          await operation.update({ stage: "saving-ticket" });
          const task = await ctx.command.storage.kanban.addKanbanTask(
            projectId,
            title.trim(),
            description,
            {
              acceptanceCriteria,
              images,
              requestId: operation.operationId,
              ...(input.priority ? { priority: input.priority } : {}),
            },
          );
          ticketId = task.id;
          if (!build)
            return {
              state: "succeeded",
              result: { ticketId, ticketRevision: task.updatedAt ?? task.createdAt },
            };
          await operation.update({ stage: "starting-build", result: { ticketId } });
          const start = await kanbanStart(ctx, task, build);
          await persistPolicy(ctx, start, task.updatedAt ?? task.createdAt, build.includeComments);
          return runWithContinuation(operation, admitCreatedBuild(ctx, operation, start), {
            runningStage: "starting-build",
            runningResult: { ticketId },
            onSuccess: (pipeline) => ({
              state: "succeeded",
              result: { ticketId, pipelineId: pipeline.id },
            }),
            onFailure: () => ({
              state: "partial",
              result: { ticketId },
              error: { code: "partial-failure", message: "Ticket saved. Check build status." },
            }),
          });
        } catch {
          ticketId ??= (
            await ctx.command.storage.kanban.findKanbanTaskByRequestId(
              projectId,
              operation.operationId,
            )
          )?.id;
          return {
            state: ticketId ? "partial" : "failed",
            result: ticketId ? { ticketId } : {},
            error: {
              code: "operation-failed",
              message: ticketId ? "Ticket saved. Check build status." : "Ticket save failed.",
            },
          };
        }
      },
    };
  },
};

registerReconciler("ticket.create", async (row, ctx) => {
  if (row.generation === ctx.generation) return null;
  return recoveredCreate(row, ctx);
});

/**
 * What a creation actually committed, from the board and the reserved
 * pipeline id. Used after a restart and to repair a receipt whose final write
 * failed: a failed row without a ticket id is not proof that nothing was saved.
 */
async function recoveredCreate(
  row: PublicOperationRecord,
  ctx: PublicActionContext,
): Promise<OperationPatch> {
  const projectId = row.resources.projectId;
  const task = projectId
    ? await ctx.command.storage.kanban.findKanbanTaskByRequestId(projectId, row.operationId)
    : null;
  const id = row.resolved?.pipelineId;
  const pipeline =
    typeof id === "string" ? (await ctx.command.storage.getBuildPipeline(id))?.snapshot : null;
  if (task && (!id || (isBuildPipeline(pipeline) && pipeline.taskId === task.id)))
    return {
      state: "succeeded",
      stage: "completed",
      result: {
        ticketId: task.id,
        projectId,
        status: task.status,
        ...(row.scope.startsWith("complete-ticket:")
          ? { ticketRevision: task.updatedAt ?? task.createdAt }
          : {}),
        ...(id ? { pipelineId: id } : {}),
      },
    };
  return {
    state: task ? "partial" : "interrupted",
    result: task ? { ticketId: task.id } : {},
    error: { code: "run-interrupted", message: "Ticket request interrupted. Review the board." },
  };
}

/**
 * A finished creation whose receipt names no ticket: look for the ticket its
 * request saved, and repair the receipt from it. Only after this check does
 * a finished row without a ticket id mean that no ticket was saved.
 */
async function repairedCreate(
  ctx: PublicActionContext,
  row: PublicOperationRecord,
): Promise<PublicOperationRecord> {
  if (row.action !== "ticket.create" || isActiveRecord(row)) return row;
  if (typeof row.result?.ticketId === "string") return row;
  const projectId = row.resources.projectId;
  const task = projectId
    ? await ctx.command.storage.kanban.findKanbanTaskByRequestId(projectId, row.operationId)
    : null;
  if (!task) return row;
  const outcome = await recoveredCreate(row, ctx);
  const repaired = await ctx.command.storage.publicOperations.updatePublicOperation(
    row.operationId,
    ({ error: _stale, ...stored }) => ({ ...stored, ...outcome }),
  );
  return repaired ?? row;
}

async function ownerContext(command: CommandContext, dependencies: RegistryDependencies) {
  const identity = await command.storage.previewServices.getPreviewBackendIdentity();
  return createPublicActionContext(command, dependencies, {
    installationId: identity.instanceId,
    generation: command.storage.getResourceGeneration(),
  });
}

/** A launch acknowledgement without attachment bytes; the detail read hydrates them. */
function withoutImages(pipeline: BuildPipeline): BuildPipeline & { detailOmitted?: true } {
  return pipeline.taskSnapshot.images.length
    ? { ...pipeline, detailOmitted: true, taskSnapshot: { ...pipeline.taskSnapshot, images: [] } }
    : pipeline;
}

/**
 * The owner's half of a ticket launch: check the revision, freeze the content
 * and start, under the caller's request key. A command node's admission runs
 * it with its operation id, which the pipeline keeps so the admission can find
 * it after a lost answer.
 */
async function launchOnOwner(
  ctx: PublicActionContext,
  args: Launch,
  ticketOperationId?: string,
  reviewTestCoverage?: ReviewTestCoverageMode,
  testOrder?: PipelineTestOrder,
): Promise<BuildPipeline> {
  if (
    (args.installationId !== undefined || args.namespace !== undefined) &&
    (args.installationId !== ctx.installationId || !args.namespace)
  )
    throw new Error("Build owner changed");
  let admitted: BuildPipeline | undefined;
  const handler: MutationActionHandler<Launch> = {
    kind: "mutation",
    action: "build.launch",
    parse(raw) {
      return { scope: target(args.projectId, args.taskId), intent: raw, value: args };
    },
    async prepare(input) {
      const start = await resolveLaunch(ctx, input);
      return {
        resources: { projectId: input.projectId },
        resolved: { pipelineId: randomUUID() },
        async execute(operation) {
          const reserved = operation.current().resolved?.pipelineId;
          const refused = (message: string) =>
            ({
              state: "failed",
              result: { ticketId: input.taskId },
              error: { code: "operation-failed", message },
            }) as const;
          try {
            // Checked before the launch writes its delivery choice to the ticket.
            const active = await activeBuildFor(ctx, start);
            if (active && incompatibleActiveBuild(active, start))
              return refused(ACTIVE_BUILD_DIFFERS);
            await persistPolicy(ctx, start, input.revision, input.includeComments);
            admitted = await admit(
              ctx,
              operation,
              start,
              ticketOperationId,
              reviewTestCoverage,
              testOrder,
            );
          } catch {
            return refused("Build could not start. Check the ticket and environment setup.");
          }
          const reused = admitted.id !== reserved;
          // Another launch admitted first, between the check and admission.
          if (reused && incompatibleActiveBuild(admitted, start)) {
            admitted = undefined;
            return refused(ACTIVE_BUILD_DIFFERS);
          }
          return {
            state: "succeeded",
            result: {
              pipelineId: admitted.id,
              ticketId: input.taskId,
              ...(reused ? { reused: true } : {}),
            },
          };
        },
      };
    },
  };
  const response = await runMutation(handler, args, args, ctx);
  if (!response.ok) throw new Error(response.error.message);
  const id = (response.result as { pipelineId?: string }).pipelineId;
  const pipeline =
    admitted ?? (id ? (await ctx.command.storage.getBuildPipeline(id))?.snapshot : null);
  if (!isBuildPipeline(pipeline)) throw new Error("Build not confirmed. Check ticket progress.");
  return withoutImages(pipeline);
}

/** Runs a command node's admitted launch on this machine (`execute_ticket_build`). */
export async function launchTicketOnOwner(
  command: CommandContext,
  dependencies: RegistryDependencies,
  launch: Launch,
  ticketOperationId: string,
  reviewTestCoverage?: ReviewTestCoverageMode,
  testOrder?: PipelineTestOrder,
): Promise<BuildPipeline> {
  const owner = await ownerContext(command, dependencies);
  return launchOnOwner(owner, launch, ticketOperationId, reviewTestCoverage, testOrder);
}

export function registerTicketOperations(
  register: CommandRegistrar,
  dependencies: RegistryDependencies,
) {
  const owner = (command: CommandContext) => ownerContext(command, dependencies);
  register(getTicketOperationCommand, async (args, command) =>
    snapshot(await owner(command), args),
  );
  register(createCompleteTicketCommand, async (args, command) => {
    const ctx = await owner(command);
    if (ctx.installationId !== args.installationId) throw new Error("Ticket owner changed");
    const response = await runMutation(create, args, args, ctx);
    if (!response.ok && (!response.receipt || response.error.code === "request-conflict"))
      throw new Error(response.error.message);
    return snapshot(ctx, args);
  });
  register(
    launchTicketBuildCommand,
    async ({ nodeId, reviewTestCoverage, pipelineTestOrder, ...launch }, command) => {
      const ctx = await owner(command);
      const mode = command.nodes?.mode();
      if (isBoardLaunch(launch.source) && mode && mode !== "standalone") {
        // The command node admits a Kanban or Linear build before any machine
        // runs it (docs/architecture/backend-operations.md, "Ticket build
        // admission"); a leaf refuses it. The owner still resolves the content.
        const pipeline = await admitTicket(
          command,
          launch,
          nodeId ?? null,
          launch.requestId,
          (ticketOperationId) =>
            launchOnOwner(ctx, launch, ticketOperationId, reviewTestCoverage, pipelineTestOrder),
          launch,
          reviewTestCoverage,
          pipelineTestOrder,
        );
        return withoutImages(pipeline);
      }
      if (nodeId != null && nodeId !== ctx.installationId)
        throw new Error("Only a command node runs a build on another machine");
      return launchOnOwner(ctx, launch, undefined, reviewTestCoverage, pipelineTestOrder);
    },
  );
}
