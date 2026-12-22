/**
 * Syncing one file across machines (`@orkestrator/protocol/file-sync`),
 * through the command node, which runs every step whichever machines the
 * file and its targets are on. Only `readFileSyncDiff` returns content, for
 * the user's own read-only preview; nothing here logs or stores it.
 */
import type {
  FileSyncComparisons,
  FileSyncDiff,
  FileSyncMachines,
  FileSyncResults,
  FileSyncSource,
  FileSyncTarget,
} from "@orkestrator/protocol/file-sync";
import { portalNodesApi } from "@/lib/node-scope/domains/nodes";
import { inKnownTileOrder } from "./machine-order";

/** The command node answers in its registry order; the machines are listed where their tiles are. */
export async function getFileSyncMachines(
  source: FileSyncSource,
  path: string,
): Promise<FileSyncMachines> {
  const answer = await portalNodesApi().get_file_sync_machines({ source, path });
  if (!Array.isArray(answer?.machines)) return answer;
  return { ...answer, machines: inKnownTileOrder(answer.machines, (machine) => machine.nodeId) };
}

export function compareFileAcrossMachines(
  source: FileSyncSource,
  path: string,
  nodeIds: string[],
): Promise<FileSyncComparisons> {
  return portalNodesApi().compare_file_across_machines({ source, path, nodeIds });
}

export function readFileSyncDiff(
  source: FileSyncSource,
  path: string,
  nodeId: string,
  sourceFingerprint: string,
  targetFingerprint: string,
): Promise<FileSyncDiff> {
  return portalNodesApi().read_file_sync_diff({
    source,
    path,
    nodeId,
    sourceFingerprint,
    targetFingerprint,
  });
}

export function syncFileToMachines(input: {
  source: FileSyncSource;
  path: string;
  sourceFingerprint: string;
  targets: FileSyncTarget[];
}): Promise<FileSyncResults> {
  return portalNodesApi().sync_file_to_machines(input);
}
