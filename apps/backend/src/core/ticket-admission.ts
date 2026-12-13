import { randomUUID } from "node:crypto";
import { repositoryHint } from "@orkestrator/protocol/node-summaries";
import { isBuildPipeline, type BuildPipeline } from "@orkestrator/protocol/build-pipeline";
import { getProjectCommand } from "@orkestrator/protocol/contract/domains/projects";
import {
  admitTicketBuildCommand,
  executeTicketBuildCommand,
  fenceTicketBuildCommand,
  findTicketBuildCommand,
  getTicketAdmissionCommand,
} from "@orkestrator/protocol/contract/domains/pipelines";
import { intentFingerprint, operationStatus, requestKey } from "./public-api/operation-ledger.js";
import { type Admission, newTicketOperation } from "./ticket-operations.js";
import { isRecordedProcessAlive } from "./process-identity.js";
import { launchBuildPipeline } from "./build-pipeline/launch.js";
import { applyTicketFence } from "./ticket-fences.js";
import {
  attemptKey,
  checkOtherCopies,
  fenceCopy,
  isNotStarted,
  link,
  notStarted,
  sourceIdentity,
  ticket,
  unavailable,
  type Input,
  type RecoveryContext,
} from "./ticket-admission-copies.js";
import type { CommandContext } from "./commands/index.js";
import type { CommandRegistrar } from "./commands/index.js";

const store = "ticket-admissions";
/**
 * A remote dispatch whose answer was lost settles as "not started" only once
 * its owner has answered that it holds no pipeline for this long after the
 * request: far past any link call's timeout, so the request cannot still land.
 */
export const DISPATCH_SETTLE_MS = 10 * 60 * 1000;
/** Requests this process is handing to a destination now. */
const dispatching = new Set<string>();
const MAX_LOOKUP_RECONCILES = 20;

async function identity(context: RecoveryContext) {
  return (await context.storage.previewServices.getPreviewBackendIdentity()).instanceId;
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
  rejected: false | "rejected" | "absent" = false,
) {
  return context.storage.publicOperations.editTicketOperations(store, (rows) => {
    const current = rows.find((item) => item.operationId === row.operationId);
    if (!current) return row;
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
    const stage = rejected || (pipeline?.phase ?? "unavailable");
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
/** Lifts the fences of an admission that never ran. Retried by the recovery sweep. */
async function releaseFences(context: RecoveryContext, row: Admission) {
  if (!row.fenced?.length) return;
  const self = row.installationId;
  const left: typeof row.fenced = [];
  for (const copy of row.fenced) {
    try {
      await fenceCopy(context, self, copy, row.operationId, true);
    } catch {
      left.push(copy);
    }
  }
  context.storage.publicOperations.editTicketOperations(store, (rows) => {
    const current = rows.find((item) => item.operationId === row.operationId);
    if (current) current.fenced = left;
  });
}
const neverRan = (row: Admission) =>
  row.state === "failed" && (row.stage === "rejected" || row.stage === "absent");
async function settleNotStarted(
  context: RecoveryContext,
  row: Admission,
  stage: "rejected" | "absent",
) {
  const settled = record(context, row, null, stage);
  if (neverRan(settled)) await releaseFences(context, settled).catch(() => undefined);
  return settled;
}
/**
 * Whether an owner's authoritative "no such pipeline" proves nothing ran:
 * the recorded pipeline was deleted, or the request can no longer land.
 */
function provenAbsent(row: Admission) {
  if (dispatching.has(row.operationId)) return false;
  if (row.pipelineId) return true;
  if (row.nodeId === row.installationId)
    return !(row.pid !== process.pid && isRecordedProcessAlive(row.pid, row.start));
  return Date.now() - (row.dispatchedAt ?? 0) > DISPATCH_SETTLE_MS;
}
async function reconcile(context: RecoveryContext, row: Admission) {
  const { nodeId, projectId, operationId, pipelineId, installationId } = row;
  let pipeline: BuildPipeline | null = null;
  let answered = false;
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
    answered = result === null;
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
  if (!pipeline && answered && provenAbsent(row))
    return { row: await settleNotStarted(context, row, "absent"), pipeline };
  return { row: record(context, row, pipeline), pipeline };
}
const held = (row: Admission) => row.state === "running" || row.state === "unknown";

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
  const replay = rows.find((r) => r.key === key);
  if (replay) return { row: replay, created: false };
  const previous = rows.find(matches);
  if (previous) {
    const current = await reconcile(context, previous);
    if (held(current.row)) return { row: current.row, created: false };
  }
  // Coordinator and board launches alike: pre-ledger or restarted copies
  // count, and the destination must answer outcome reads before any dispatch.
  let fenced;
  try {
    fenced = await checkOtherCopies(context, self, nodeId, source, input);
    if (nodeId !== self)
      await link(context, nodeId).invokeCommand(findTicketBuildCommand, {
        controllerId: self,
        ownerId: nodeId,
        projectId,
        operationId: randomUUID(),
        pipelineId: null,
      });
  } catch (error) {
    throw notStarted(error);
  }
  const candidate: Admission = {
    ...newTicketOperation(self, projectId, requestId, key, fingerprint),
    source,
    lookup: intentFingerprint("build.launch", [ticket(input).kind, String(input.taskId).trim()]),
    attempt,
    nodeId,
    pipelineId: null,
    dispatchedAt: Date.now(),
    ...(fenced.length ? { fenced } : {}),
    ...(associationId ? { operationId: associationId } : {}),
  };
  const { row, created } = ledger.editTicketOperations(store, (all) => {
    const existing = all.find((item) => item.key === key) ?? all.find(matches);
    if (existing) return { row: existing, created: false };
    all.push(candidate);
    return { row: candidate, created: true };
  });
  if (!created) return { row, created };
  // Fence failed copies only once this admission holds the source. A copy
  // restarted meanwhile is active again, so this admission must not run.
  for (const copy of fenced) {
    let ok = false;
    try {
      ok = await fenceCopy(context, self, copy, row.operationId, false);
    } catch {
      ok = false;
    }
    if (!ok) {
      await settleNotStarted(context, row, "rejected");
      throw notStarted(
        new Error(`Build already reserved on ${copy.nodeId} (${copy.pipelineId}) or unavailable`),
      );
    }
  }
  return { row, created };
}

/** Runs one dispatch with this process marked as its sender. */
async function sending<T>(operationId: string, send: () => Promise<T>) {
  dispatching.add(operationId);
  try {
    return { ok: true as const, value: await send() };
  } catch (error) {
    return { ok: false as const, error };
  } finally {
    dispatching.delete(operationId);
  }
}

// Keep the coordinator's scoped dispatch and creation authority intact. Its
// existing durable association is already stamped on the destination pipeline.
// `intent` is the coordinator's own request: saved defaults and the ticket's
// current text are prepared again on every retry and must not change identity.
export async function coordinateLaunch<T extends { id?: unknown; phase?: unknown }>(
  context: CommandContext,
  homeProjectId: string,
  projectId: string,
  destination: string | null,
  input: Input,
  associationId: string,
  intent: unknown,
  dispatch: () => Promise<T>,
): Promise<T> {
  const self = await identity(context);
  const nodeId = destination ?? self;
  const requestId = associationId;
  const taskId = String(input.taskId).trim();
  const normalized = {
    ...input,
    projectId,
    taskId,
    source: { type: "kanban", taskId },
  } as Input;
  const source = await sourceKey(context, self, self, homeProjectId, "kanban", taskId);
  const key = requestKey("operator", "build.launch", "coordinator:" + self, requestId);
  const fingerprint = intentFingerprint("build.launch", { nodeId, intent });
  const { row, created } = await reserve(context, normalized, {
    nodeId,
    self,
    projectId,
    requestId,
    key,
    fingerprint,
    source,
    associationId,
  });
  if (row.key !== key)
    throw notStarted(
      new Error(`Build already reserved on ${row.nodeId} (${row.pipelineId ?? row.operationId})`),
    );
  if (row.fingerprint !== fingerprint) throw new Error("Coordinator launch choices changed");
  if (!created) {
    const found = await reconcile(context, row);
    if (found.pipeline) return found.pipeline as unknown as T;
    if (neverRan(found.row)) throw notStarted(new Error("Build did not start"));
    throw new Error(unavailable);
  }
  const sent = await sending(row.operationId, dispatch);
  if (sent.ok) {
    const result = sent.value;
    if (typeof result.id === "string")
      record(context, row, {
        id: result.id,
        phase: isBuildPipeline(result) ? result.phase : "creating-environment",
      });
    return result;
  }
  const error = sent.error;
  if (
    isNotStarted(error) ||
    (error instanceof Error &&
      "code" in error &&
      error.code === "coordinator-build-ticket-required")
  ) {
    await settleNotStarted(context, row, "rejected");
    throw error;
  }
  const found = await reconcile(context, row);
  // A local start that saved nothing is a definite refusal: say so, so the
  // caller can release its association and try again under a new one.
  if (!found.pipeline && neverRan(found.row)) throw notStarted(error);
  throw error;
}

export async function reconcileTicketAdmissions(
  context: RecoveryContext,
  active: () => boolean = () => true,
) {
  const rows = await context.storage.publicOperations.ticketOperations(store);
  if (!rows.some((row) => held(row) || (neverRan(row) && row.fenced?.length))) return;
  const self = await identity(context);
  for (const row of rows) {
    if (!active()) break;
    if (row.installationId !== self) continue;
    if (held(row)) await reconcile(context, row);
    else if (neverRan(row) && row.fenced?.length)
      await releaseFences(context, row).catch(() => undefined);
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
    const { row: current, pipeline } = await reconcile(context, row);
    if (!pipeline)
      throw new Error(
        current.stage === "rejected" || current.stage === "absent" ? "Build rejected" : unavailable,
      );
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
  let target: ReturnType<typeof link> | null = null;
  if (nodeId !== self) {
    try {
      target = link(context, nodeId);
    } catch (error) {
      // Nothing left this process: the reservation is released.
      await settleNotStarted(context, row, "rejected");
      throw error;
    }
  }
  const sent = await sending(row.operationId, () =>
    target
      ? target.invokeCommand(executeTicketBuildCommand, {
          controllerId: self,
          ownerId: nodeId,
          operationId: row.operationId,
          projectId,
          source,
          input,
        })
      : (localExecute?.(row.operationId) ?? launchBuildPipeline(input, context, row.operationId)),
  );
  if (!sent.ok) {
    const error = sent.error;
    if (!target) {
      const local = await findLocal(context, projectId, row.operationId, null);
      if (!local) {
        await settleNotStarted(context, row, "rejected");
        throw error;
      }
      record(context, row, local);
      if (local.phase === "failed") throw error;
      return local;
    }
    if (isNotStarted(error)) {
      await settleNotStarted(context, row, "rejected");
      throw new Error((error as Error).message);
    }
    const recovered = await reconcile(context, row);
    if (recovered.pipeline) {
      if (recovered.pipeline.phase === "failed") throw error;
      return recovered.pipeline;
    }
    throw new Error(unavailable);
  }
  const result = sent.value;
  if (result === null) {
    await settleNotStarted(context, row, "rejected");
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

const MULTIPLE_CONTROLLERS =
  "This machine is attached to more than one command node, so no single command node can guarantee one build per ticket. Detach the other command node, or start the build from a machine attached to only one.";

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
    fenceTicketBuildCommand,
    async ({ controllerId, ownerId, operationId, projectId, pipelineId, release }, context) => {
      attachedController({ controllerId }, context);
      if (ownerId !== (await identity(context))) throw new Error(unavailable);
      const fenced = await applyTicketFence(
        context.storage,
        { controllerId, projectId, pipelineId, operationId },
        release,
      );
      return { fenced };
    },
  );
  register(
    executeTicketBuildCommand,
    async ({ controllerId, ownerId, operationId, projectId, source, input }, context) => {
      attachedController({ controllerId }, context);
      if (ownerId !== (await identity(context)) || ticket(input).projectId !== projectId)
        throw new Error(unavailable);
      try {
        // Two command nodes sharing this machine each see only their own
        // reservations, so neither could prove the ticket is free.
        if ((context.nodes?.listControllers().length ?? 0) > 1)
          throw new Error(MULTIPLE_CONTROLLERS);
        const target = ticket(input);
        if (
          source !== (await sourceKey(context, ownerId, ownerId, projectId, target.kind, target.id))
        )
          throw new Error("This machine's project is not the ticket's repository");
        return await launchBuildPipeline(input, context, operationId);
      } catch (error) {
        const local = await findLocal(context, projectId, operationId, null);
        if (local) return local;
        // Nothing was saved: a definite refusal with its own reason.
        throw notStarted(error);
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
    // Several attempts may be held. Reconcile them before choosing, so a
    // finished attempt cannot hide another that is still running.
    const current = [];
    for (const [index, row] of rows.entries())
      current.push(
        held(row) && index >= rows.length - MAX_LOOKUP_RECONCILES
          ? (await reconcile(context, row)).row
          : row,
      );
    const row = current.findLast(held) ?? current.at(-1);
    if (!row) return null;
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
