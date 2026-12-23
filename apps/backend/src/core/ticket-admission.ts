import { randomUUID } from "node:crypto";
import { repositoryHint } from "@orkestrator/protocol/node-summaries";
import { isBuildPipeline, type BuildPipeline } from "@orkestrator/protocol/build-pipeline";
import { getProjectCommand } from "@orkestrator/protocol/contract/domains/projects";
import {
  executeTicketBuildCommand,
  fenceTicketBuildCommand,
  findTicketBuildCommand,
  type TicketLaunch,
} from "@orkestrator/protocol/contract/domains/pipelines";
import type { ReviewTestCoverageMode } from "@orkestrator/protocol/review-test-coverage";
import type { PipelineTestOrder } from "@orkestrator/protocol/pipeline-test-order";
import { intentFingerprint, requestKey } from "./public-api/operation-ledger.js";
import { type Admission, MULTIPLE_CONTROLLERS, newTicketOperation } from "./ticket-operations.js";
import { isRecordedProcessAlive } from "./process-identity.js";
import { launchBuildPipeline } from "./build-pipeline/launch.js";
import { relayLeafTicketLaunch } from "./ticket-launch-relay.js";
import { applyTicketFence } from "./ticket-fences.js";
import {
  attemptKey,
  checkOtherCopies,
  fenceCopy,
  isNotStarted,
  link,
  notStarted,
  noteDispatchedCopy,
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
/**
 * Admissions this process holds from before their row is saved until their
 * dispatch has an answer: fencing copies, then handing the build over. Recovery
 * never settles one of these as "not started", whatever its owner says.
 */
const dispatching = new Set<string>();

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
  rejected: false | "rejected" | "absent" | "abandoned" = false,
) {
  if (pipeline) noteDispatchedCopy(context, row, pipeline);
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
  // Still being fenced or sent by this process: its sender records the outcome.
  if (!pipeline && dispatching.has(row.operationId)) return { row, pipeline };
  if (!pipeline && answered && provenAbsent(row))
    return { row: await settleNotStarted(context, row, "absent"), pipeline };
  if (!pipeline && !answered && (await forgotten(context, row)))
    return { row: record(context, row, null, "abandoned"), pipeline };
  return { row: record(context, row, pipeline), pipeline };
}
/**
 * Whether the operator removed the admission's machine from this command
 * node (forgot it, or it was paired again under a new id). Nothing here can
 * ever read its outcome, so the reservation is abandoned rather than held for
 * good. Abandoned is not "never ran": the fences it set stay, and the machine's
 * copies count again through the copy scan if it is attached again.
 */
async function forgotten(context: RecoveryContext, row: Admission) {
  if (row.nodeId === row.installationId || context.nodes?.mode() !== "command") return false;
  const registered = await context.nodes.registeredNodeIds?.().catch(() => null);
  return !!registered && !registered.has(row.nodeId);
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
  // A key whose only admission provably never ran is taken again: retrying
  // under the same key is how a caller recovers from a definite refusal.
  const reclaimable = (row: Admission) =>
    row.key === key && row.fingerprint === fingerprint && neverRan(row) && !row.fenced?.length;
  const replay = rows.find((r) => r.key === key);
  if (replay && !reclaimable(replay)) return { row: replay, created: false };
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
  const { kind, id } = ticket(input);
  const candidate: Admission = {
    ...newTicketOperation(self, projectId, requestId, key, fingerprint),
    source,
    attempt,
    kind,
    ticketId: id,
    nodeId,
    pipelineId: null,
    dispatchedAt: Date.now(),
    ...(fenced.length ? { fenced } : {}),
    ...(associationId ? { operationId: associationId } : {}),
  };
  // Marked before the row is visible, so a recovery sweep or a second launch
  // cannot settle it "not started" while it fences copies or dispatches.
  dispatching.add(candidate.operationId);
  let reserved: { row: Admission; created: boolean };
  try {
    reserved = ledger.editTicketOperations(store, (all) => {
      const keyed = all.findIndex((item) => item.key === key);
      if (keyed !== -1 && reclaimable(all[keyed]!)) all.splice(keyed, 1);
      const existing = all.find((item) => item.key === key) ?? all.find(matches);
      if (existing) return { row: existing, created: false };
      all.push(candidate);
      return { row: candidate, created: true };
    });
  } catch (error) {
    dispatching.delete(candidate.operationId);
    throw error;
  }
  const { row, created } = reserved;
  if (!created) {
    dispatching.delete(candidate.operationId);
    return { row, created };
  }
  const refuse = async (error: Error) => {
    dispatching.delete(row.operationId);
    await settleNotStarted(context, row, "rejected");
    throw notStarted(error);
  };
  // Fence terminal copies only once this admission holds the source. A copy
  // restarted meanwhile is active again, so this admission must not run.
  for (const copy of fenced) {
    let ok = false;
    try {
      ok = await fenceCopy(context, self, copy, row.operationId, false);
    } catch {
      ok = false;
    }
    if (!ok)
      await refuse(
        new Error(`Build already reserved on ${copy.nodeId} (${copy.pipelineId}) or unavailable`),
      );
  }
  // Still this admission's to send: nothing settled it meanwhile.
  const current = (await ledger.ticketOperations(store)).find(
    (item) => item.operationId === row.operationId,
  );
  if (!current || current.revision !== row.revision || current.state !== "running")
    await refuse(new Error("Build reservation was settled before it was sent"));
  return { row, created };
}

/**
 * Runs one dispatch of an admission `reserve` created, which already marked
 * this process as its sender. The mark is lifted once the send has an answer,
 * so the caller's own reconciliation can then judge the outcome.
 */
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

/** Kanban and Linear builds: one per ticket attempt across the fleet. GitHub builds stay local. */
export function isBoardLaunch(source: unknown) {
  return (
    !!source &&
    typeof source === "object" &&
    "type" in source &&
    (source.type === "kanban" || source.type === "linear")
  );
}

/**
 * Admits one ticket build on the command node and runs it on its owner.
 * `localExecute` runs it here (the default fills saved defaults and starts).
 * Another machine runs only a revision-bound `launch`, which it resolves
 * against its own copy of the ticket (`execute_ticket_build`).
 */
export async function admitTicket(
  context: CommandContext,
  input: Input,
  destination: string | null,
  requestId: string = randomUUID(),
  localExecute?: (operationId: string) => Promise<BuildPipeline>,
  launch?: TicketLaunch,
  /** The mode of the project the ticket was opened in, for a build another machine runs. */
  reviewTestCoverage?: ReviewTestCoverageMode,
  testOrder?: PipelineTestOrder,
) {
  // A leaf's own board launch is admitted by its one command node, which runs
  // it here (`ticket-launch-relay.ts`); a leaf never admits one itself.
  if (context.nodes?.mode() === "leaf") return relayLeafTicketLaunch(context, requestId, launch);
  const self = await identity(context);
  const nodeId = destination ?? self;
  if (nodeId !== self && !launch)
    throw notStarted(new Error("Only a revision-bound ticket launch can run on another machine"));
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
        current.stage === "rejected" || current.stage === "absent"
          ? "Build rejected"
          : current.stage === "abandoned"
            ? "The machine that held this build was removed. Start the ticket again."
            : unavailable,
      );
    if (pipeline.phase === "failed") throw new Error(pipeline.error ?? "Build failed to start");
    return pipeline;
  };
  const rows = await ledger.ticketOperations(store);
  let prior = rows.find((row) => row.key === key);
  if (prior && neverRan(prior) && prior.fingerprint === fingerprint && prior.fenced?.length) {
    // Lift what the refused attempt fenced before taking its key again.
    await releaseFences(context, prior).catch(() => undefined);
    prior = (await ledger.ticketOperations(store)).find((row) => row.key === key);
  }
  if (prior && !(neverRan(prior) && prior.fingerprint === fingerprint && !prior.fenced?.length))
    return replay(prior);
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
      dispatching.delete(row.operationId);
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
          launch: launch!,
          ...(reviewTestCoverage ? { reviewTestCoverage } : {}),
          ...(testOrder ? { pipelineTestOrder: testOrder } : {}),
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

/** Runs an admitted launch on this machine, as `launch_ticket_build` would, stamped with the admission. */
export type OwnerTicketLaunch = (
  launch: TicketLaunch,
  ticketOperationId: string,
  context: CommandContext,
  reviewTestCoverage?: ReviewTestCoverageMode,
  testOrder?: PipelineTestOrder,
) => Promise<BuildPipeline>;

export function registerTicketAdmission(
  register: CommandRegistrar,
  attachedController: (args: { controllerId: string }, context: CommandContext) => string,
  runOwnerLaunch: OwnerTicketLaunch,
) {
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
    async (
      {
        controllerId,
        ownerId,
        operationId,
        projectId,
        source,
        launch,
        reviewTestCoverage,
        pipelineTestOrder,
      },
      context,
    ) => {
      attachedController({ controllerId }, context);
      if (ownerId !== (await identity(context)) || ticket(launch).projectId !== projectId)
        throw new Error(unavailable);
      try {
        // Two command nodes sharing this machine each see only their own
        // reservations, so neither could prove the ticket is free.
        if ((context.nodes?.listControllers().length ?? 0) > 1)
          throw new Error(MULTIPLE_CONTROLLERS);
        const target = ticket(launch);
        if (
          source !== (await sourceKey(context, ownerId, ownerId, projectId, target.kind, target.id))
        )
          throw new Error("This machine's project is not the ticket's repository");
        return await runOwnerLaunch(
          launch,
          operationId,
          context,
          reviewTestCoverage,
          pipelineTestOrder,
        );
      } catch (error) {
        const local = await findLocal(context, projectId, operationId, null);
        if (local) return local;
        // Nothing was saved: a definite refusal with its own reason.
        throw notStarted(error);
      }
    },
  );
}
