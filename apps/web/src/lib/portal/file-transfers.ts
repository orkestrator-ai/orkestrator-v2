/**
 * The command node's file transfers (docs/architecture/file-transfers.md).
 * It runs every transfer, whichever two machines it is between; a client
 * follows them, stops one or has one continued.
 */
import {
  nodeFilesClient,
  type FileTransfersApi,
} from "@orkestrator/protocol/contract/domains/node-files";
import {
  nodeTransfersChangedEvent,
  type NodeTransferView,
} from "@orkestrator/protocol/node-transfers";
import type { UnlistenFn } from "@/lib/native/events";
import { domainApi } from "@/lib/node-scope/domains/domain-api";
import { backendClientOver } from "@/lib/node-scope/domains/invoke-over";
import { commandScopeInvoke, commandScopeListen } from "./command-scope";

function api(): FileTransfersApi {
  return domainApi(backendClientOver(commandScopeInvoke), nodeFilesClient).transfers;
}

/** Running and recent transfers, newest first. */
export async function listFileTransfers(): Promise<NodeTransferView[]> {
  const answer = await api().list({});
  return Array.isArray(answer?.transfers) ? (answer.transfers as NodeTransferView[]) : [];
}

export async function cancelFileTransfer(transferId: string): Promise<void> {
  await api().cancel({ transferId });
}

export async function retryFileTransfer(transferId: string): Promise<void> {
  await api().retry({ transferId });
}

/** A transfer started, moved on or ended; re-read with `listFileTransfers`. */
export function listenFileTransfers(onChange: () => void): Promise<UnlistenFn> {
  return commandScopeListen(nodeTransfersChangedEvent, () => onChange());
}
