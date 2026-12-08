/**
 * `nodes` commands for syncing one file across machines from the All Files
 * browser (`@orkestrator/protocol/file-sync`). The command node runs them,
 * whichever machines the file and its targets are on; they are never routed
 * to another node (`NODE_ROUTING_EXCLUDED_COMMANDS`).
 *
 * Only `read_file_sync_diff` returns file content, and only to the user's
 * own window for the diff preview. Arguments decode tolerantly; the handlers
 * check them.
 *
 * Browser-safe.
 */
import * as Schema from "effect/Schema";
import type {
  FileSyncComparisons,
  FileSyncDiff,
  FileSyncMachines,
  FileSyncResults,
} from "../../../file-sync.js";
import { defineCommand } from "../../command.js";
import { modelRecord, openRecord } from "../../model-schema.js";
import { nodesDomain } from "./domain.js";

const optionalUnknown = Schema.optionalKey(Schema.Unknown);
const AnyObject = openRecord({});

export const FileSyncMachinesSchema = modelRecord<FileSyncMachines>()({
  source: AnyObject,
  machines: Schema.Array(AnyObject),
});

export const FileSyncComparisonsSchema = modelRecord<FileSyncComparisons>()({
  sourceFingerprint: Schema.String,
  comparisons: Schema.Array(AnyObject),
});

export const FileSyncDiffSchema = modelRecord<FileSyncDiff>()({
  nodeId: Schema.String,
  path: Schema.String,
  target: Schema.String,
  source: Schema.String,
});

export const FileSyncResultsSchema = modelRecord<FileSyncResults>()({
  results: Schema.Array(AnyObject),
});

/** The machines a file can be synced to, each with why it cannot be when it cannot. */
export const getFileSyncMachinesCommand = defineCommand({
  domain: nodesDomain,
  name: "get_file_sync_machines",
  since: 1,
  access: "admin",
  read: true,
  args: Schema.Struct({ source: optionalUnknown, path: optionalUnknown }),
  result: FileSyncMachinesSchema,
  critical: [],
});

/** Line counts of the source against each named machine's copy; never content. */
export const compareFileAcrossMachinesCommand = defineCommand({
  domain: nodesDomain,
  name: "compare_file_across_machines",
  since: 1,
  access: "admin",
  read: true,
  args: Schema.Struct({
    source: optionalUnknown,
    path: optionalUnknown,
    nodeIds: optionalUnknown,
  }),
  result: FileSyncComparisonsSchema,
  critical: [],
});

/** Both texts for the user's read-only diff preview of one machine's copy. */
export const readFileSyncDiffCommand = defineCommand({
  domain: nodesDomain,
  name: "read_file_sync_diff",
  since: 1,
  access: "admin",
  read: true,
  args: Schema.Struct({
    source: optionalUnknown,
    path: optionalUnknown,
    nodeId: optionalUnknown,
    sourceFingerprint: optionalUnknown,
    targetFingerprint: optionalUnknown,
  }),
  result: FileSyncDiffSchema,
  critical: [],
});

/**
 * Copies the file to each named machine's project copy at the same path,
 * each only while it still matches the fingerprint the user saw.
 */
export const syncFileToMachinesCommand = defineCommand({
  domain: nodesDomain,
  name: "sync_file_to_machines",
  since: 1,
  access: "admin",
  read: false,
  args: Schema.Struct({
    source: optionalUnknown,
    path: optionalUnknown,
    sourceFingerprint: optionalUnknown,
    targets: optionalUnknown,
  }),
  result: FileSyncResultsSchema,
  critical: [],
});

export const FILE_SYNC_COMMANDS = [
  getFileSyncMachinesCommand,
  compareFileAcrossMachinesCommand,
  readFileSyncDiffCommand,
  syncFileToMachinesCommand,
] as const;
