/**
 * Syncing one file across machines from the All Files browser.
 *
 * The user right-clicks a file in an environment's workspace (or a project's
 * own checkout) and copies it to the same relative path in other machines'
 * copies of the same project, matched by repository identity. The command
 * node runs every step (`get_file_sync_machines`,
 * `compare_file_across_machines`, `read_file_sync_diff`,
 * `sync_file_to_machines`); file content moves backend to backend through
 * the node file transfer, and reaches a client only in the user's own diff
 * preview. See `docs/architecture/command-nodes.md` ("Syncing a file across
 * machines").
 *
 * Browser-safe.
 */

/** Text files at most this large get line counts and a diff preview. */
export const MAX_FILE_SYNC_TEXT_BYTES = 1024 * 1024;
/** Longest relative path a sync names. */
export const MAX_FILE_SYNC_PATH_CHARS = 1_024;
/** Most machines one comparison or sync names. */
export const MAX_FILE_SYNC_MACHINES = 64;

/** Where the file is read from: an environment's workspace or a project's checkout. */
export type FileSyncSourceScope = { environmentId: string } | { projectId: string };

export interface FileSyncSource {
  nodeId: string;
  scope: FileSyncSourceScope;
}

export interface FileSyncMachine {
  nodeId: string;
  nodeName: string;
  /** That machine's copy of the project, where the file is written. */
  projectId: string | null;
  /** Why the machine cannot be ticked; absent when it can. */
  unavailableReason?: string;
  /** The machine runs an Orkestrator without file sync. */
  needsUpdate?: boolean;
}

export interface FileSyncMachines {
  source: {
    nodeId: string;
    nodeName: string;
    path: string;
    projectName: string | null;
    /** The file is there as a regular file. */
    exists: boolean;
  };
  machines: FileSyncMachine[];
  /** Why no machine can be offered at all (no repository identity, no file). */
  unavailableReason?: string;
}

/**
 * One machine's copy against the source:
 * - `same`: identical, so a sync skips it;
 * - `new`: the machine has no file at that path;
 * - `text`: both are text within {@link MAX_FILE_SYNC_TEXT_BYTES}; counts given;
 * - `text-uncounted`: both are previewable text, but counting exceeded its budget;
 * - `differs`: they differ but one is binary or over the size bound;
 * - `error`: the comparison failed (`error` names paths and machines only).
 */
export type FileSyncComparisonStatus =
  "same" | "new" | "text" | "text-uncounted" | "differs" | "error";

export interface FileSyncComparison {
  nodeId: string;
  status: FileSyncComparisonStatus;
  /** Lines the target would gain (`text`, and `new` for a text source). */
  added?: number;
  /** Lines the target would lose (`text`). */
  removed?: number;
  /**
   * The target as compared: an opaque token, never a content hash, which a
   * sync sends back so a target that changed since is not overwritten.
   */
  fingerprint?: string;
  error?: string;
}

export interface FileSyncComparisons {
  /** The source as compared (opaque, like a target's). */
  sourceFingerprint: string;
  comparisons: FileSyncComparison[];
}

/** The user's own read-only preview: that machine's copy and the source. */
export interface FileSyncDiff {
  nodeId: string;
  path: string;
  /** That machine's copy; empty when the file is new there. */
  target: string;
  source: string;
}

export interface FileSyncTarget {
  nodeId: string;
  /** The fingerprint the user saw for that machine. */
  fingerprint: string;
}

/**
 * - `written`: an existing file was replaced;
 * - `created`: the file did not exist there;
 * - `skipped`: identical already;
 * - `changed`: the target (or the source) changed since it was compared, so
 *   nothing was written; compare again;
 * - `unknown`: the destination may have committed before the reply was lost;
 * - `failed`: the copy did not happen (`error` says why, without content).
 */
export type FileSyncOutcome = "written" | "created" | "skipped" | "changed" | "failed" | "unknown";

export interface FileSyncResult {
  nodeId: string;
  outcome: FileSyncOutcome;
  error?: string;
}

export interface FileSyncResults {
  results: FileSyncResult[];
}
