/**
 * `node-files` commands of the file-transfer engine
 * (docs/architecture/file-transfers.md): the end of a transfer on one node,
 * which its command node opens, starts, watches and closes, and the transfer
 * list a person sees on the command node.
 *
 * The end commands are control only: names, numbers and passes. File data
 * takes the binary data route between the machines. A node without the
 * `node-transfers` capability has none of them, and its command node uses the
 * chunked file commands instead.
 *
 * A failure is part of an end command's answer (`failure`), because its kind
 * decides whether the transfer waits, changes its route or ends. The handlers
 * check every argument themselves, as for the older file commands.
 *
 * Browser-safe.
 */
import * as Schema from "effect/Schema";
import { defineCommand } from "../../command.js";
import { nodeFilesDomain } from "./domain.js";

const optionalString = Schema.optionalKey(Schema.String);
const optionalNumber = Schema.optionalKey(Schema.Finite);
const optionalUnknown = Schema.optionalKey(Schema.Unknown);

const FailureSchema = Schema.Struct({
  kind: Schema.String,
  code: Schema.String,
  message: Schema.String,
});

/** An end command's answer: its own fields, or why it failed. */
const answer = <Fields extends Schema.Struct.Fields>(fields: Fields) =>
  Schema.Struct({ failure: Schema.optionalKey(FailureSchema), ...fields });

const PageSchema = Schema.Struct({
  files: Schema.Array(
    Schema.Struct({
      file: Schema.Finite,
      path: Schema.String,
      size: Schema.Finite,
      executable: Schema.Boolean,
    }),
  ),
  done: Schema.Boolean,
  /** With the last page: what the list left out. */
  omissions: optionalUnknown,
});

const endStatusFields = {
  open: Schema.optionalKey(Schema.Boolean),
  sealed: Schema.optionalKey(Schema.Boolean),
  run: optionalUnknown,
  progress: optionalUnknown,
  restarted: optionalNumber,
  /** Destination, once its own run has finished: what happened to its files. */
  results: optionalUnknown,
};

const end = { domain: nodeFilesDomain, since: 1, access: "internal", critical: [] } as const;

/** Opens the source or destination end of a transfer, or the one a restart left. */
export const openTransferEndCommand = defineCommand({
  ...end,
  name: "open_transfer_end",
  read: false,
  args: Schema.Struct({
    transferId: Schema.String,
    role: Schema.String,
    controllerId: optionalString,
    scope: optionalUnknown,
    paths: optionalUnknown,
    expected: optionalUnknown,
    existing: optionalString,
    /** Source: answer with the first page of the list too. */
    page: Schema.optionalKey(Schema.Boolean),
  }),
  result: answer({
    publicKey: optionalString,
    sealed: Schema.optionalKey(Schema.Boolean),
    /** The list the source built, or the one the destination was given. */
    listing: optionalString,
    page: Schema.optionalKey(PageSchema),
  }),
});

/** A page of the source's list, waiting while it is still being built. */
export const listTransferEndFilesCommand = defineCommand({
  ...end,
  name: "list_transfer_end_files",
  read: true,
  args: Schema.Struct({ transferId: Schema.String, after: Schema.Finite }),
  result: answer({ page: Schema.optionalKey(PageSchema) }),
});

/** Adds a page to the destination's list; the last one has the list checked. */
export const addTransferEndFilesCommand = defineCommand({
  ...end,
  name: "add_transfer_end_files",
  read: false,
  args: Schema.Struct({
    transferId: Schema.String,
    /** The source's list this page is of; another one replaces the list there. */
    listing: optionalString,
    files: optionalUnknown,
    last: Schema.optionalKey(Schema.Boolean),
  }),
  /** `pending`, once sealed: the first files it needs. */
  result: answer({ progress: optionalUnknown, pending: optionalUnknown }),
});

/** A new pass to this node's end, for one other machine. Never logged or stored. */
export const issueTransferPassCommand = defineCommand({
  ...end,
  name: "issue_transfer_pass",
  read: false,
  args: Schema.Struct({
    transferId: Schema.String,
    role: Schema.String,
    peerKey: Schema.String,
  }),
  result: answer({ pass: optionalString, session: optionalString, publicKey: optionalString }),
});

/** Tries whether another machine's addresses lead to it from this node. */
export const probeTransferRoutesCommand = defineCommand({
  ...end,
  name: "probe_transfer_routes",
  read: false,
  args: Schema.Struct({
    transferId: Schema.String,
    installationId: Schema.String,
    publicKey: Schema.String,
    urls: Schema.Array(Schema.String),
  }),
  /** `unreachable` instead of `failure`: the question itself was answered. */
  result: answer({ url: optionalString, unreachable: Schema.optionalKey(FailureSchema) }),
});

/** Starts moving the data on this node, over the given route. */
export const runTransferEndCommand = defineCommand({
  ...end,
  name: "run_transfer_end",
  read: false,
  args: Schema.Struct({
    transferId: Schema.String,
    role: Schema.String,
    source: optionalUnknown,
    destination: optionalUnknown,
    waitMs: optionalNumber,
  }),
  result: answer(endStatusFields),
});

/** An end's state now, or once its run settles within `waitMs`. */
export const getTransferEndCommand = defineCommand({
  ...end,
  name: "get_transfer_end",
  read: true,
  args: Schema.Struct({
    transferId: Schema.String,
    role: Schema.String,
    waitMs: optionalNumber,
  }),
  result: answer(endStatusFields),
});

/** Ends a transfer here; `parked` keeps what arrived so that it can be continued. */
export const closeTransferEndCommand = defineCommand({
  ...end,
  name: "close_transfer_end",
  read: false,
  args: Schema.Struct({
    transferId: Schema.String,
    role: Schema.String,
    parked: Schema.optionalKey(Schema.Boolean),
  }),
  result: answer({
    progress: optionalUnknown,
    results: optionalUnknown,
    omissions: optionalUnknown,
  }),
});

const TransferEndSchema = Schema.Struct({
  nodeId: Schema.String,
  nodeName: Schema.String,
  environmentId: optionalString,
  projectId: optionalString,
});

/** One transfer as people and agents see it (`@orkestrator/protocol/node-transfers`). */
export const FileTransferSchema = Schema.Struct({
  transferId: Schema.String,
  status: Schema.String,
  from: TransferEndSchema,
  to: TransferEndSchema,
  paths: Schema.Array(Schema.String),
  pathCount: Schema.Finite,
  toDirectory: optionalString,
  actor: Schema.String,
  createdAt: Schema.String,
  finishedAt: optionalString,
  files: optionalNumber,
  bytes: optionalNumber,
  filesDone: Schema.Finite,
  bytesDone: Schema.Finite,
  filesKept: Schema.Finite,
  bytesPerSecond: optionalNumber,
  secondsLeft: optionalNumber,
  route: Schema.optionalKey(
    Schema.Struct({ kind: Schema.String, through: optionalString, reason: optionalString }),
  ),
  message: optionalString,
  failureCode: optionalString,
  leftOut: Schema.Finite,
  leftOutPaths: Schema.optionalKey(
    Schema.Array(Schema.Struct({ path: Schema.String, reason: Schema.String })),
  ),
  restartedFiles: optionalNumber,
  canRetry: Schema.optionalKey(Schema.Boolean),
});

/** Running and recent transfers, newest first; one of them with `transferId`. */
export const listFileTransfersCommand = defineCommand({
  domain: nodeFilesDomain,
  name: "list_file_transfers",
  since: 1,
  access: "admin",
  read: true,
  args: Schema.Struct({ transferId: optionalString }),
  result: Schema.Struct({ transfers: Schema.Array(FileTransferSchema) }),
  critical: [],
});

/** Stops a transfer. What arrived is kept for a week, so that it can be continued. */
export const cancelFileTransferCommand = defineCommand({
  domain: nodeFilesDomain,
  name: "cancel_file_transfer",
  since: 1,
  access: "admin",
  read: false,
  args: Schema.Struct({ transferId: Schema.String }),
  result: FileTransferSchema,
  critical: [],
});

/** Continues a failed or cancelled transfer from what has arrived. */
export const retryFileTransferCommand = defineCommand({
  domain: nodeFilesDomain,
  name: "retry_file_transfer",
  since: 1,
  access: "admin",
  read: false,
  args: Schema.Struct({ transferId: Schema.String }),
  result: FileTransferSchema,
  critical: [],
});

export const NODE_TRANSFER_COMMANDS = [
  openTransferEndCommand,
  listTransferEndFilesCommand,
  addTransferEndFilesCommand,
  issueTransferPassCommand,
  probeTransferRoutesCommand,
  runTransferEndCommand,
  getTransferEndCommand,
  closeTransferEndCommand,
  listFileTransfersCommand,
  cancelFileTransferCommand,
  retryFileTransferCommand,
] as const;
