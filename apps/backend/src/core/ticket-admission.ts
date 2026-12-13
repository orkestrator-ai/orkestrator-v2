import { randomUUID } from "node:crypto";
import { isBackendId } from "@orkestrator/protocol/federation";
import { repositoryHint } from "@orkestrator/protocol/node-summaries";
import { isBuildPipeline, type BuildPipeline } from "@orkestrator/protocol/build-pipeline";
import { getProjectCommand } from "@orkestrator/protocol/contract/domains/projects";
import {
  admitTicketBuildCommand,
  executeTicketBuildCommand,
  findTicketBuildCommand,
  getTicketAdmissionCommand,
  listBuildPipelinesCommand,
} from "@orkestrator/protocol/contract/domains/pipelines";
import { intentFingerprint, operationStatus, requestKey } from "./public-api/operation-ledger.js";
import { type Admission, newTicketOperation } from "./ticket-operations.js";
import { buildAdmissionKey } from "./build-pipeline/index.js";
import { launchBuildPipeline } from "./build-pipeline/launch.js";
import type { CommandContext } from "./commands/index.js";
import type { CommandRegistrar } from "./commands/index.js";

type RecoveryContext = Pick<CommandContext, "nodes" | "storage">;
type Input = (typeof admitTicketBuildCommand.args.Type)["input"];
const store = "ticket-admissions";
const unavailable =
  "Build owner unavailable or outcome unknown. Refresh the ticket before starting another build.";
async function identity(context: RecoveryContext) {
  return (await context.storage.previewServices.getPreviewBackendIdentity()).instanceId;
}
function link(context: RecoveryContext, nodeId: string) {
  const target =
    isBackendId(nodeId) && context.nodes?.mode() === "command" && context.nodes.link(nodeId);
  if (!target) throw new Error(unavailable);
  return target;
}
// The repository is resolved from the selected machine's registration. A local
// project without a remote has no cross-machine equivalent.
async function sourceKey(
  context: CommandContext,
  self: string,
  nodeId: string,
  projectId: string,
  kind: string,
  id: string,
) {
  const project =
    nodeId === self
      ? await context.storage.getProject(projectId)
      : await link(context, nodeId).invokeCommand(getProjectCommand, { projectId });
  if (!project || project.id !== projectId || !id.trim() || id !== id.trim())
    throw new Error("Invalid build source");
  const hint = repositoryHint(project.gitUrl);
  return sourceIdentity(hint, nodeId, projectId, kind, id);
}
function sourceIdentity(
  hint: string | undefined,
  nodeId: string,
  projectId: string,
  kind: string,
  id: string,
) {
  return intentFingerprint("build.launch", [
    hint ? ["repository", hint] : [nodeId, projectId],
    kind,
    id,
  ]);
}
function ticket(input: Input) {
  const source = input.source;
  if (
    !source ||
    typeof source !== "object" ||
    !("type" in source) ||
    typeof input.projectId !== "string"
  )
    throw new Error("Expected a ticket build");
  const id =
    source.type === "kanban" && "taskId" in source
      ? source.taskId
      : source.type === "linear" && "issueId" in source
        ? source.issueId
        : null;
  if (typeof id !== "string" || input.taskId !== id) throw new Error("Inconsistent build ticket");
  return { kind: String(source.type), id, projectId: input.projectId };
}
async function findLocal(
  context: RecoveryContext,
  projectId: string,
  operationId: string,
  pipelineId: string | null,
) {
  const snapshot = pipelineId
    ? (await context.storage.getBuildPipeline(pipelineId))?.snapshot
    : (await context.storage.listBuildPipelines(projectId)).find(
        ({ snapshot }) =>
          isBuildPipeline(snapshot) &&
          (snapshot.ticketOperationId === operationId ||
            snapshot.coordinatorLaunchId === operationId),
      )?.snapshot;
  return isBuildPipeline(snapshot) && snapshot.projectId === projectId ? snapshot : null;
}
function record(
  context: RecoveryContext,
  row: Admission,
  pipeline: Pick<BuildPipeline, "id" | "phase"> | null,
  rejected = false,
) {
  return context.storage.publicOperations.editTicketOperations(store, (rows) => {
    const current = rows.find((item) => item.operationId === row.operationId)!;
    if (
      (current.revision !== row.revision && current.state !== "unknown") ||
      current.state === "succeeded" ||
      current.state === "failed"
    )
      return current;
    const state = rejected
      ? "failed"
      : !pipeline
        ? "unknown"
        : pipeline.phase === "complete"
          ? "succeeded"
          : pipeline.phase === "failed"
            ? "failed"
            : "running";
    const stage = rejected ? "rejected" : (pipeline?.phase ?? "unavailable");
    if (
      current.state !== state ||
      current.stage !== stage ||
      (pipeline?.id && current.pipelineId !== pipeline.id)
    ) {
      current.revision++;
      current.state = state;
      current.stage = stage;
      if (pipeline) current.pipelineId = pipeline.id;
    }
    return current;
  });
}
async function reconcile(context: RecoveryContext, row: Admission) {
  const { nodeId, projectId, operationId, pipelineId, installationId } = row;
  let pipeline: BuildPipeline | null = null;
  try {
    const result =
      nodeId === installationId
        ? await findLocal(context, projectId, operationId, pipelineId)
        : await link(context, nodeId).invokeCommand(findTicketBuildCommand, {
            controllerId: installationId,
            ownerId: nodeId,
            projectId,
            operationId,
            pipelineId,
          });
    if (
      isBuildPipeline(result) &&
      result.projectId === projectId &&
      (pipelineId
        ? result.id === pipelineId
        : result.ticketOperationId === operationId || result.coordinatorLaunchId === operationId)
    )
      pipeline = result;
  } catch {
    /* Unknown is a fence, never permission to re-dispatch. */
  }
  return { row: record(context, row, pipeline), pipeline };
}
const held = (row: Admission) => row.state === "running" || row.state === "unknown";
function attemptKey(input: Input, nodeId: string) {
  const clean = (value: unknown) => (typeof value === "string" ? value.trim() || null : null);
  const environment = clean(input.existingEnvironmentId);
  return intentFingerprint("build.launch", [
    environment ? [nodeId, environment] : null,
    clean(input.featurePlanId),
    clean(input.delegationBaseBranch),
    clean(input.delegationBaseCommit)?.toLowerCase() ?? null,
  ]);
}

// Pipelines from before this ledger, or restarted by their owner, still count.
// Read matching copies only. The transactional reservation below closes the
// race between this read and another command-node client starting a build.
async function checkOtherCopies(
  context: CommandContext,
  self: string,
  destination: string,
  source: string,
  input: Input,
) {
  if (input.existingEnvironmentId) return;
  const { kind, id } = ticket(input);
  const matches = (hint: string | undefined, nodeId: string, projectId: string) =>
    sourceIdentity(hint, nodeId, projectId, kind, id) === source;
  const inspect = (
    nodeId: string,
    projectId: string,
    records: readonly { snapshot: unknown }[],
  ) => {
    for (const { snapshot } of records) {
      if (!isBuildPipeline(snapshot) || snapshot.projectId !== projectId)
        throw new Error(unavailable);
      if (
        snapshot.phase === "failed" ||
        snapshot.phase === "complete" ||
        snapshot.taskId !== id ||
        snapshot.source?.type !== kind
      )
        continue;
      // The snapshot stores the assigned environment, not whether the caller
      // chose it. Only an explicit checkout contributes to the admission key.
      if (
        snapshot.environmentId &&
        snapshot.admissionKey ===
          buildAdmissionKey({ ...snapshot, existingEnvironmentId: snapshot.environmentId })
      )
        continue;
      if (attemptKey(snapshot, nodeId) !== attemptKey(input, destination)) continue;
      throw new Error(`Build already reserved on ${nodeId} (${snapshot.id})`);
    }
  };
  if (destination !== self) {
    for (const project of await context.storage.loadProjects()) {
      if (matches(repositoryHint(project.gitUrl), self, project.id))
        inspect(self, project.id, await context.storage.listBuildPipelines(project.id));
    }
  }
  if (!context.nodePortal || context.nodes?.mode() !== "command") return;
  for (const node of (await context.nodePortal.summaries()).nodes) {
    if (node.nodeId === destination) continue;
    for (const project of node.projects) {
      const projectId = project.ref.projectId;
      if (!matches(project.repositoryHint, node.nodeId, projectId)) continue;
      const records = await link(context, node.nodeId).invokeCommand(listBuildPipelinesCommand, {
        projectId,
        omitDetail: true,
      });
      if (!Array.isArray(records)) throw new Error(unavailable);
      inspect(node.nodeId, projectId, records);
    }
  }
}

async function reserve(
  context: CommandContext,
  input: Input,
  {
    nodeId,
    self,
    projectId,
    requestId,
    key,
    fingerprint,
    source,
    associationId,
  }: {
    nodeId: string;
    self: string;
    projectId: string;
    requestId: string;
    key: string;
    fingerprint: string;
    source: string;
    associationId?: string;
  },
) {
  const ledger = context.storage.publicOperations;
  const rows = await ledger.ticketOperations(store);
  const attempt = attemptKey(input, nodeId);
  const matches = (row: Admission) =>
    row.installationId === self && row.source === source && row.attempt === attempt && held(row);
  const previous = rows.find(matches);
  const replay = rows.find((r) => r.key === key);
  if (replay) return { row: replay, created: false };
  if (previous) {
    const current = await reconcile(context, previous);
    if (held(current.row)) return { row: current.row, created: false };
  }
  if (!associationId) {
    await checkOtherCopies(context, self, nodeId, source, input);
    // Prove the owner understands outcome reads before dispatching any work.
    if (nodeId !== self)
      await link(context, nodeId).invokeCommand(findTicketBuildCommand, {
        controllerId: self,
        ownerId: nodeId,
        projectId,
        operationId: randomUUID(),
        pipelineId: null,
      });
  }
  const candidate: Admission = {
    ...newTicketOperation(self, projectId, requestId, key, fingerprint),
    source,
    lookup: intentFingerprint("build.launch", [
      associationId ? "kanban" : ticket(input).kind,
      String(input.taskId).trim(),
    ]),
    attempt,
    nodeId,
    pipelineId: null,
    ...(associationId ? { operationId: associationId } : {}),
  };
  const { row, created } = ledger.editTicketOperations(store, (all) => {
    const existing = all.find((item) => item.key === key) ?? all.find(matches);
    if (existing) return { row: existing, created: false };
    all.push(candidate);
    return { row: candidate, created: true };
  });

  return { created, row };
}

// Keep the coordinator's scoped dispatch and creation authority intact. Its
// existing durable association is already stamped on the destination pipeline.
export async function coordinateLaunch<T extends { id?: unknown; phase?: unknown }>(
  context: CommandContext,
  homeProjectId: string,
  projectId: string,
  destination: string | null,
  input: Input,
  associationId: string,
  dispatch: () => Promise<T>,
): Promise<T> {
  const self = await identity(context);
  const nodeId = destination ?? self;
  const requestId = associationId;
  const source = await sourceKey(
    context,
    self,
    self,
    homeProjectId,
    "kanban",
    String(input.taskId).trim(),
  );
  const key = requestKey("operator", "build.launch", "coordinator:" + self, requestId);
  const fingerprint = intentFingerprint("build.launch", { nodeId, input });
  const { row, created } = await reserve(context, input, {
    nodeId,
    self,
    projectId,
    requestId,
    key,
    fingerprint,
    source,
    associationId,
  });
  if (row.key !== key) throw new Error("Build already reserved on " + row.nodeId);
  if (row.fingerprint !== fingerprint) throw new Error("Coordinator launch choices changed");
  if (!created) {
    const found = await reconcile(context, row);
    if (found.pipeline) return found.pipeline as unknown as T;
    throw new Error(unavailable);
  }
  try {
    const result = await dispatch();
    if (typeof result.id === "string")
      record(context, row, {
        id: result.id,
        phase: isBuildPipeline(result) ? result.phase : "creating-environment",
      });
    return result;
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      error.code === "coordinator-build-ticket-required"
    )
      record(context, row, null, true);
    else await reconcile(context, row);
    throw error;
  }
}

export async function reconcileTicketAdmissions(
  context: RecoveryContext,
  active: () => boolean = () => true,
) {
  const rows = await context.storage.publicOperations.ticketOperations(store);
  if (!rows.some(held)) return;
  const self = await identity(context);
  for (const row of rows) {
    if (!active()) break;
    if (row.installationId === self && held(row)) await reconcile(context, row);
  }
}

export async function admitTicket(
  context: CommandContext,
  input: Input,
  destination: string | null,
  requestId: string = randomUUID(),
  localExecute?: (operationId: string) => Promise<BuildPipeline>,
) {
  if (context.nodes?.mode() === "leaf")
    throw new Error("Start ticket builds through the command node");
  const self = await identity(context);
  const nodeId = destination ?? self;
  const { kind, id, projectId } = ticket(input);
  const key = requestKey("operator", "build.launch", self, requestId);
  const fingerprint = intentFingerprint("build.launch", { nodeId, input });
  const ledger = context.storage.publicOperations;
  const replay = async (row: Admission) => {
    if (row.fingerprint !== fingerprint)
      throw new Error("Build request id already used with different choices");
    const { pipeline } = await reconcile(context, row);
    if (!pipeline) throw new Error(row.stage === "rejected" ? "Build rejected" : unavailable);
    if (pipeline.phase === "failed") throw new Error(pipeline.error ?? "Build failed to start");
    return pipeline;
  };
  const rows = await ledger.ticketOperations(store);
  const prior = rows.find((row) => row.key === key);
  if (prior) return replay(prior);
  const source = await sourceKey(context, self, nodeId, projectId, kind, id);
  const { created, row } = await reserve(context, input, {
    nodeId,
    self,
    projectId,
    requestId,
    key,
    fingerprint,
    source,
  });
  if (!created) {
    if (row.key === key) return replay(row);
    if (row.state === "unknown") throw new Error(unavailable);
    if (row.fingerprint === fingerprint && row.pipelineId) return replay(row);
    throw new Error(
      `Build already reserved on ${row.nodeId} (${row.pipelineId ?? row.operationId})`,
    );
  }
  let result;
  try {
    result =
      nodeId === self
        ? await (localExecute?.(row.operationId) ??
            launchBuildPipeline(input, context, row.operationId))
        : await link(context, nodeId).invokeCommand(executeTicketBuildCommand, {
            controllerId: self,
            ownerId: nodeId,
            operationId: row.operationId,
            projectId,
            source,
            input,
          });
  } catch (error) {
    if (nodeId === self) {
      const local = await findLocal(context, projectId, row.operationId, null);
      record(context, row, local, !local);
      if (!local || local.phase === "failed") throw error;
      return local;
    }
    const recovered = await reconcile(context, row);
    if (recovered.pipeline) {
      if (recovered.pipeline.phase === "failed") throw error;
      return recovered.pipeline;
    }
    throw new Error(unavailable);
  }
  if (result === null) {
    record(context, row, null, true);
    throw new Error("Destination refused the build");
  }
  if (
    !isBuildPipeline(result) ||
    result.projectId !== projectId ||
    result.taskId !== id ||
    result.source?.type !== kind
  )
    throw new Error(unavailable);
  record(context, row, result);
  if (result.phase === "failed") throw new Error(result.error ?? "Build failed to start");
  return result;
}
export function registerTicketAdmission(
  register: CommandRegistrar,
  attachedController: (args: { controllerId: string }, context: CommandContext) => string,
) {
  register(admitTicketBuildCommand, ({ input, nodeId, requestId }, context) =>
    admitTicket(context, input, nodeId, requestId),
  );
  register(
    findTicketBuildCommand,
    async ({ controllerId, ownerId, operationId, projectId, pipelineId }, context) => {
      attachedController({ controllerId }, context);
      if (ownerId !== (await identity(context))) throw new Error(unavailable);
      return findLocal(context, projectId, operationId, pipelineId);
    },
  );
  register(
    executeTicketBuildCommand,
    async ({ controllerId, ownerId, operationId, projectId, source, input }, context) => {
      attachedController({ controllerId }, context);
      if (ownerId !== (await identity(context)) || ticket(input).projectId !== projectId)
        throw new Error(unavailable);
      try {
        const target = ticket(input);
        if (
          source !== (await sourceKey(context, ownerId, ownerId, projectId, target.kind, target.id))
        )
          return null;
        return await launchBuildPipeline(input, context, operationId);
      } catch {
        return findLocal(context, projectId, operationId, null);
      }
    },
  );
  register(getTicketAdmissionCommand, async (args, context) => {
    const self = await identity(context);
    const all = await context.storage.publicOperations.ticketOperations(store);
    const nodeId = args.nodeId ?? self;
    let source: string;
    try {
      source = await sourceKey(context, self, nodeId, args.projectId, args.kind, args.ticketId);
    } catch (error) {
      // The destination may be offline. Its last reservation still identifies the owner.
      const lookup = intentFingerprint("build.launch", [args.kind, args.ticketId]);
      const direct = all.findLast(
        (row) =>
          row.installationId === self &&
          row.projectId === args.projectId &&
          row.nodeId === nodeId &&
          row.lookup === lookup,
      );
      if (!direct) throw error;
      source = direct.source;
    }
    const rows = all.filter(
      (row) =>
        row.installationId === self &&
        row.source === source &&
        (!args.requestId || row.requestId === args.requestId),
    );
    const found = rows.findLast(held) ?? rows.at(-1);
    if (!found) return null;
    const row = held(found) ? (await reconcile(context, found)).row : found;
    return {
      ...operationStatus(row),
      installationId: self,
      nodeId: row.nodeId,
      projectId: row.projectId,
      pipelineId: row.pipelineId,
      actions: held(row)
        ? row.state === "running" && row.pipelineId
          ? (["open", "refresh"] as const)
          : (["refresh"] as const)
        : (["start"] as const),
    };
  });
}
