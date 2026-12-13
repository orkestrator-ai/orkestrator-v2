import { runWithContinuation } from "./background.js";
import { randomUUID } from "node:crypto";
import {
  isBuildPipeline,
  isPipelineSource,
  type BuildPipeline,
  type StartBuildPipelineInput,
} from "@orkestrator/protocol/build-pipeline";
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
  type TicketOperationSnapshot,
} from "@orkestrator/protocol/contract/domains/pipelines";
import type { CommandContext, CommandRegistrar, RegistryDependencies } from "../commands/index.js";
import {
  buildPipelineStartWithSavedDefaults,
  freezeKanbanTicket,
  saveTicketDeliveryPolicy,
} from "../build-pipeline/launch.js";
import { resolveGitHubRepository } from "../git/index.js";
import { assertValidPromptImages } from "../prompt-attachments.js";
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
import type { MutationActionHandler, PublicActionContext, OperationHandle } from "./types.js";

type Create = ArgsOf<typeof createCompleteTicketCommand>;
type Launch = ArgsOf<typeof launchTicketBuildCommand>;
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
    operation: row ? await progress(ctx, await reconcileOperation(row, ctx)) : null,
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
  if (env?.setupPhase === "failed" && !env.setupOverride && env.setupApprovalRequired)
    return { ...base, setup: "approval", actions: ["approve", "refresh"] };
  if (
    (env?.setupPhase === "failed" && !env.setupOverride) ||
    (phase === "failed" && (setupPhase(pipeline.failureContext?.phase) || !environmentId))
  )
    return { ...base, setup: "failed", actions: ["review"] };
  if (setupPhase(phase)) return { ...base, setup: "starting", actions: ["refresh"] };
  return { ...base, setup: "admitted", actions: ["open"] };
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
    const issue = await ctx.invoke<LinearBuildIssue>("get_linear_issue", {
      ...(link ? { projectId } : {}),
      issueId: source.issueId,
    });
    if (
      issue.updatedAt !== revision ||
      issue.id !== source.issueId ||
      issue.identifier !== source.issueIdentifier
    )
      throw stale;
    ticket = linearIssueBuildTicket(issue, projectId, includeComments);
  } else {
    const repo = resolveGitHubRepository(project.gitUrl);
    if (
      repo.owner.toLowerCase() !== source.repositoryOwner.toLowerCase() ||
      repo.name.toLowerCase() !== source.repositoryName.toLowerCase()
    )
      throw stale;
    const issue = await ctx.invoke<GitHubIssueDetail>("get_github_issue", {
      projectId,
      issueNumber: source.issueNumber,
    });
    if (issue.updatedAt !== revision || issue.number !== source.issueNumber) throw stale;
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

async function admit(
  ctx: PublicActionContext,
  operation: OperationHandle,
  start: StartBuildPipelineInput,
) {
  const service = ctx.command.buildPipelines;
  const id = operation.current().resolved?.pipelineId;
  if (!service || typeof id !== "string") throw new Error("Build supervisor unavailable");
  return service.start(start, undefined, id);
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
            { acceptanceCriteria, images, requestId: operation.operationId },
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
          return runWithContinuation(operation, admit(ctx, operation, start), {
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
        ...(row.scope.startsWith("complete-ticket:") ? { ticketRevision: task.createdAt } : {}),
        ...(id ? { pipelineId: id } : {}),
      },
    };
  return {
    state: task ? "partial" : "interrupted",
    result: task ? { ticketId: task.id } : {},
    error: { code: "run-interrupted", message: "Ticket request interrupted. Review the board." },
  };
});

export function registerTicketOperations(
  register: CommandRegistrar,
  dependencies: RegistryDependencies,
) {
  async function owner(command: CommandContext) {
    const identity = await command.storage.previewServices.getPreviewBackendIdentity();
    return createPublicActionContext(command, dependencies, {
      installationId: identity.instanceId,
      generation: command.storage.getResourceGeneration(),
    });
  }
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
  register(launchTicketBuildCommand, async (args, command) => {
    const ctx = await owner(command);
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
            try {
              await persistPolicy(ctx, start, input.revision, input.includeComments);
              admitted = await admit(ctx, operation, start);
            } catch {
              return {
                state: "failed",
                result: { ticketId: input.taskId },
                error: {
                  code: "operation-failed",
                  message: "Build could not start. Check the ticket and environment setup.",
                },
              };
            }
            return {
              state: "succeeded",
              result: { pipelineId: admitted.id, ticketId: input.taskId },
            };
          },
        };
      },
    };
    const response = await runMutation(handler, args, args, ctx);
    if (!response.ok) throw new Error(response.error.message);
    const id = (response.result as { pipelineId?: string }).pipelineId;
    const pipeline =
      admitted ?? (id ? (await command.storage.getBuildPipeline(id))?.snapshot : null);
    if (!isBuildPipeline(pipeline)) throw new Error("Build not confirmed. Check ticket progress.");
    // Do not echo attachment bytes in a launch acknowledgement. The normal
    // detail read can hydrate the complete snapshot on demand.
    return pipeline.taskSnapshot.images.length
      ? { ...pipeline, detailOmitted: true, taskSnapshot: { ...pipeline.taskSnapshot, images: [] } }
      : pipeline;
  });
}
