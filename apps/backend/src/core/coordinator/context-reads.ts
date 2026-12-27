/**
 * The reads behind the coordinator context block. The block itself is the pure
 * `buildCoordinatorContext` in `@orkestrator/protocol/coordinator-context`.
 */
import type { AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import {
  COORDINATOR_WAITING_ON_NAMES,
  coordinatorOpenWorkers,
  type CoordinatorWaitingOn,
} from "@orkestrator/protocol/coordinator-context";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import { readCoordinatorPendingWork, type CoordinatorPendingStorage } from "./pending-work.js";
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
 * What will wake a main coordinator, told to it on every turn. Null means the
 * state could not be read: the line is then left out, never "nothing pending".
 * Reads one environment for each worker name it spells out, however many are
 * open; a worker whose name cannot be read is named by its id.
 */
export async function readCoordinatorWaitingOn(
  storage: CoordinatorPendingStorage & Pick<StorageService, "getEnvironment">,
  input: { coordinatorId: string; projectId: string; suborks?: number },
): Promise<CoordinatorWaitingOn | null> {
  try {
    const { workflows } = await storage.coordinators.readCoordinatorSnapshot();
    const workers = coordinatorOpenWorkers(workflows, input.coordinatorId);
    const [names, pending] = await Promise.all([
      Promise.all(
        workers.slice(0, COORDINATOR_WAITING_ON_NAMES).map(async (worker) => {
          // A worker on another node has no record here to read.
          const environment = worker.nodeId
            ? null
            : await storage.getEnvironment(worker.resourceId).catch(() => null);
          return environment?.name || worker.recordedName || worker.resourceId;
        }),
      ),
      readCoordinatorPendingWork(storage, workflows, input),
    ]);
    return { names, total: workers.length, ...pending };
  } catch (error) {
    log.warn("context.pending-work-unreadable", { error: formatLogError(error) });
    return null;
  }
}
