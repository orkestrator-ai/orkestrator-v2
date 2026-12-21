import type { CommandContext } from "../commands/index.js";
import type { LocalServerKind } from "../local-server-runtime.js";
import type { Environment } from "../models.js";

/** Use the persisted ID so Docker's abbreviated IDs cannot create a second lock. */
export async function containerBridgeOperationId(
  context: Pick<CommandContext, "storage">,
  containerId: string,
): Promise<string> {
  if (!containerId.trim()) return containerId.trim();
  return containerBridgeOperationIdIn(await context.storage.loadEnvironments(), containerId);
}

/** {@link containerBridgeOperationId} against environments the caller already read. */
export function containerBridgeOperationIdIn(
  environments: readonly Pick<Environment, "containerId">[],
  containerId: string,
): string {
  const id = containerId.trim();
  if (!id) return id;
  const environment = environments.find(
    ({ containerId: known }) =>
      known && (known === id || known.startsWith(id) || id.startsWith(known)),
  );
  return environment?.containerId ?? id;
}

export function enqueueContainerBridgeOperation<T>(
  context: Pick<CommandContext, "runtime">,
  agent: LocalServerKind,
  containerId: string,
  operation: () => Promise<T>,
): Promise<T> {
  return context.runtime.localServers.enqueueContainerBridgeOperation(
    agent,
    containerId,
    operation,
  );
}

/**
 * Queue a bridge operation under the container's persisted ID. Every start,
 * stop and login delivery for one container must share a key, or a caller
 * that passed Docker's abbreviated ID would run beside one that passed the
 * full ID. The operation receives the resolved ID.
 */
export async function enqueuePersistedContainerBridgeOperation<T>(
  context: Pick<CommandContext, "runtime" | "storage">,
  agent: LocalServerKind,
  containerId: string,
  operation: (operationId: string) => Promise<T>,
): Promise<T> {
  const operationId = await containerBridgeOperationId(context, containerId);
  return enqueueContainerBridgeOperation(context, agent, operationId, () => operation(operationId));
}
