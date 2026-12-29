/**
 * The reads behind the coordinator context block. The block itself is the pure
 * `buildCoordinatorContext` in `@orkestrator/protocol/coordinator-context`.
 */
import type { AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import {
  COORDINATOR_WAITING_ON_NAMES,
  coordinatorOpenWorkerRecords,
  coordinatorOpenWorkers,
  coordinatorRecordedWorkerName,
  type CoordinatorOpenWorkItem,
  type CoordinatorWaitingOn,
} from "@orkestrator/protocol/coordinator-context";
import type { CoordinatorWorkflowAssociation } from "@orkestrator/protocol/coordinator";
import { normalizeAgentMessagingSettings } from "@orkestrator/protocol/agent-mail";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import {
  type CoordinatorPendingInput,
  type CoordinatorPendingStorage,
  readCoordinatorOpenWork,
  readCoordinatorPendingWork,
} from "./pending-work.js";
import { coordinatorProviderQualification } from "./providers.js";
import type { StorageService } from "../storage/index.js";

const log = createLogger("coordinator");

export async function agentMessagingEnabled(
  storage: Pick<StorageService, "loadConfig">,
): Promise<boolean> {
  return (await storage.loadConfig()).global.agentMessaging?.enabled === true;
}

/**
 * Whether a main coordinator on this platform can delegate: launch a worker
 * and be woken when it finishes. Launching goes out over Control MCP on a
 * platform qualified for it, and every wake comes back as agent mail, so with
 * messaging off a coordinator would wait for a wake that cannot arrive.
 */
export async function coordinatorDelegationAvailable(
  platform: AgentPlatform,
  deps: { controlMcpRunning: () => boolean; storage: Pick<StorageService, "loadConfig"> },
): Promise<boolean> {
  return (
    deps.controlMcpRunning() &&
    coordinatorProviderQualification(platform).delegation &&
    (await agentMessagingEnabled(deps.storage))
  );
}

/**
 * The records with each pipeline worker known to have ended marked as such,
 * also while its request stays open because its mail cannot be collected yet.
 */
function withKnownEnds(
  workflows: readonly CoordinatorWorkflowAssociation[],
  readings: CoordinatorPendingInput["readings"],
): readonly CoordinatorWorkflowAssociation[] {
  if (!readings) return workflows;
  return workflows.map((association) => {
    const state =
      association.delegation?.state === "running" ? readings.workerEnd(association) : undefined;
    return state
      ? { ...association, delegation: { ...association.delegation!, state } }
      : association;
  });
}

/**
 * What will wake a main coordinator, told to it on every turn. Null means the
 * state could not be read: the line is then left out, never "nothing pending".
 * Reads one environment for each worker name it spells out, however many are
 * open; a worker whose name cannot be read is named by its id.
 */
export async function readCoordinatorWaitingOn(
  storage: CoordinatorPendingStorage & Pick<StorageService, "getEnvironment">,
  input: CoordinatorPendingInput,
): Promise<CoordinatorWaitingOn | null> {
  try {
    const [snapshot, config] = await Promise.all([
      storage.coordinators.readCoordinatorSnapshot(),
      storage.loadConfig(),
    ]);
    const workflows = withKnownEnds(snapshot.workflows, input.readings);
    const { coordinatorStatusWakes } = normalizeAgentMessagingSettings(
      config.global.agentMessaging,
    );
    const open = coordinatorOpenWorkers(workflows, input.coordinatorId, {
      waitsReported: coordinatorStatusWakes !== "off",
    });
    const workers = open.filter((worker) => !worker.needsAnswer);
    const [names, pending] = await Promise.all([
      Promise.all(
        workers.slice(0, COORDINATOR_WAITING_ON_NAMES).map(async (worker) => {
          // A worker on another node has no record here to read.
          const environment = worker.nodeId
            ? null
            : await storage.getEnvironment(worker.resourceId).catch(() => null);
          const read = worker.nodeId
            ? input.readings?.workerName(worker.nodeId, worker.resourceId)
            : environment?.name;
          return read || worker.recordedName || worker.resourceId;
        }),
      ),
      readCoordinatorPendingWork(storage, workflows, input),
    ]);
    const workersNeedingAnswer = open.length - workers.length;
    return {
      names,
      total: workers.length,
      ...(workersNeedingAnswer > 0 ? { workersNeedingAnswer } : {}),
      ...pending,
    };
  } catch (error) {
    log.warn("context.pending-work-unreadable", { error: formatLogError(error) });
    return null;
  }
}

/**
 * The same open work, record by record: every open request to a worker, and
 * every followed build, review, pull request, graph run and feature plan the
 * line mentions. Throws when it cannot be read.
 */
export async function listCoordinatorOpenWork(
  storage: CoordinatorPendingStorage,
  input: CoordinatorPendingInput,
): Promise<CoordinatorOpenWorkItem[]> {
  const [snapshot, config] = await Promise.all([
    storage.coordinators.readCoordinatorSnapshot(),
    storage.loadConfig(),
  ]);
  const workflows = withKnownEnds(snapshot.workflows, input.readings);
  const { coordinatorStatusWakes } = normalizeAgentMessagingSettings(config.global.agentMessaging);
  const workers = coordinatorOpenWorkerRecords(workflows, input.coordinatorId, {
    waitsReported: coordinatorStatusWakes !== "off",
  }).map(({ association, needsAnswer }): CoordinatorOpenWorkItem => {
    const name =
      (association.nodeId &&
        input.readings?.workerName(association.nodeId, association.resourceId)) ||
      coordinatorRecordedWorkerName(workflows, association);
    return {
      associationId: association.id,
      standing: needsAnswer ? "stopped" : "pending",
      ...(name ? { name } : {}),
    };
  });
  return [...workers, ...(await readCoordinatorOpenWork(storage, workflows, input))];
}
