/**
 * File transfers between machines, as the command node reports them
 * (docs/architecture/file-transfers.md). Names files and machines; never
 * holds content, an address or a pass. Browser-safe.
 */

export const nodeTransfersChangedEvent = "node-transfers-changed";

export type NodeTransferStatus =
  /** Building the list of files and checking the destination. */
  | "preparing"
  | "running"
  /** Lost a machine or a connection; goes on by itself. */
  | "waiting"
  | "completed"
  | "failed"
  | "cancelled";

export interface NodeTransferRoute {
  /** `local`: both ends are on one machine. */
  kind: "direct" | "relay" | "local";
  /** Relay: the machine the data passes through. */
  through?: string;
  /** Relay: why the two machines do not exchange the data directly. */
  reason?: string;
}

export interface NodeTransferEnd {
  nodeId: string;
  nodeName: string;
  environmentId?: string;
  projectId?: string;
}

export interface NodeTransferView {
  transferId: string;
  status: NodeTransferStatus;
  from: NodeTransferEnd;
  to: NodeTransferEnd;
  /** The files and folders that were asked for; at most the first 20. */
  paths: string[];
  pathCount: number;
  /** The folder at the destination, when it is not the same place. */
  toDirectory?: string;
  /** Who started it, for people. */
  actor: string;
  createdAt: string;
  finishedAt?: string;
  /** Known once the list is complete. */
  files?: number;
  bytes?: number;
  filesDone: number;
  bytesDone: number;
  /** Left alone, because the destination already had them. */
  filesKept: number;
  bytesPerSecond?: number;
  secondsLeft?: number;
  route?: NodeTransferRoute;
  /** What a waiting transfer waits for, or why it failed. */
  message?: string;
  failureCode?: string;
  /** Left out of a folder: Git data, links, special files, files that were gone. */
  leftOut: number;
  leftOutPaths?: Array<{ path: string; reason: string }>;
  /** Files that changed while they were sent and started again. */
  restartedFiles?: number;
  /** A failed or cancelled transfer that goes on from what has arrived. */
  canRetry?: boolean;
}

export interface NodeTransferListResult {
  transfers: NodeTransferView[];
}

/** The largest speed limit a machine can be given, in megabits per second. */
export const MAX_FILE_TRANSFER_LIMIT_MBPS = 100_000;

/** A machine's own limit for file transfers; without one they use the whole link. */
export function isValidFileTransferLimitMbps(value: unknown): value is number {
  return (
    Number.isSafeInteger(value) &&
    (value as number) >= 1 &&
    (value as number) <= MAX_FILE_TRANSFER_LIMIT_MBPS
  );
}

export function nodeTransferActive(transfer: Pick<NodeTransferView, "status">): boolean {
  return ["preparing", "running", "waiting"].includes(transfer.status);
}
