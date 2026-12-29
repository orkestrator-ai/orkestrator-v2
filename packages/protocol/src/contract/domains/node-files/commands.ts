/**
 * `node-files` commands (plan item 1010): one node's files read and written
 * in bounded chunks (any node; a command node calls them on itself and its
 * nodes), and the command node's transfers between nodes.
 *
 * Every command here was strict before (`assertOnlyKeys`); the argument
 * schemas declare exactly those keys and decode tolerantly (§11.4). The
 * handlers keep their own checks (`parseNodeFileScope`, the non-negative
 * integer checks), so those arguments stay `Unknown` here and their error
 * text is unchanged. Results crossing the node link have optional fields: a
 * pre-contract node, or a fake in a test, may answer less.
 *
 * Browser-safe.
 */
import * as Schema from "effect/Schema";
import { defineCommand } from "../../command.js";
import { nodeFilesDomain } from "./domain.js";
import { readNodeImageCommand } from "./image-commands.js";
import { NODE_TRANSFER_COMMANDS } from "./transfer-commands.js";

const optionalString = Schema.optionalKey(Schema.String);
const optionalBoolean = Schema.optionalKey(Schema.Boolean);
const optionalUnknown = Schema.optionalKey(Schema.Unknown);
const optionalSize = Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)));

/** Whether a file exists in a scope, and its size and SHA-256 when it does. */
export const statNodeFileCommand = defineCommand({
  domain: nodeFilesDomain,
  name: "stat_node_file",
  since: 1,
  access: "internal",
  read: false,
  args: Schema.Struct({ scope: optionalUnknown, path: optionalUnknown }),
  result: Schema.Struct({
    exists: optionalBoolean,
    size: optionalSize,
    sha256: optionalString,
    occupied: optionalBoolean,
    executable: optionalBoolean,
  }),
  critical: [],
});

/** One chunk of a file, base64. */
export const readNodeFileCommand = defineCommand({
  domain: nodeFilesDomain,
  name: "read_node_file",
  since: 1,
  access: "internal",
  read: true,
  args: Schema.Struct({
    scope: optionalUnknown,
    path: optionalUnknown,
    offset: optionalUnknown,
    length: optionalUnknown,
  }),
  result: Schema.Struct({
    contentBase64: optionalString,
    size: optionalSize,
    eof: optionalBoolean,
  }),
  critical: [],
});

/** Starts an upload; the file appears only when commit verifies its size and hash. */
export const beginNodeFileWriteCommand = defineCommand({
  domain: nodeFilesDomain,
  name: "begin_node_file_write",
  since: 1,
  access: "internal",
  read: false,
  args: Schema.Struct({
    scope: optionalUnknown,
    path: optionalUnknown,
    size: optionalUnknown,
    sha256: optionalUnknown,
    overwrite: optionalUnknown,
    /**
     * With `overwrite`: replace the file only while its SHA-256 is still this
     * (checked at begin and again at commit), so a file that changed since the
     * user compared it is refused with "changed there since it was compared".
     * A node that predates it would ignore it and overwrite, so it is sent
     * only to a node advertising the `node-file-sync` capability.
     */
    expectedSha256: optionalUnknown,
    executable: optionalBoolean,
  }),
  result: Schema.Struct({ uploadId: optionalString }),
  // sha256: the destination verifies the file against it before it appears;
  // ignoring it would accept a corrupted copy. (An ignored `overwrite` falls
  // back to refusing to replace a file, which is safe.) `expectedSha256` is
  // capability-gated rather than critical: adding a critical key would bump
  // the domain.
  critical: ["sha256"],
});

export const appendNodeFileWriteCommand = defineCommand({
  domain: nodeFilesDomain,
  name: "append_node_file_write",
  since: 1,
  access: "internal",
  read: false,
  args: Schema.Struct({ uploadId: optionalUnknown, contentBase64: optionalUnknown }),
  result: Schema.Struct({ written: optionalSize }),
  critical: [],
});

export const commitNodeFileWriteCommand = defineCommand({
  domain: nodeFilesDomain,
  name: "commit_node_file_write",
  since: 1,
  access: "internal",
  read: false,
  args: Schema.Struct({ uploadId: optionalUnknown }),
  result: Schema.Struct({ bytes: optionalSize, sha256: optionalString }),
  critical: [],
});

export const abortNodeFileWriteCommand = defineCommand({
  domain: nodeFilesDomain,
  name: "abort_node_file_write",
  since: 1,
  access: "internal",
  read: false,
  args: Schema.Struct({ uploadId: optionalUnknown }),
  result: Schema.Struct({ aborted: optionalBoolean }),
  critical: [],
});

/**
 * Which of up to 200 files are already there, in order and without reading
 * them, so a transfer that keeps existing files need not send their content.
 * A path the node cannot look up counts as missing: writing it says what is
 * wrong. An older node answers `unknown-command`.
 */
export const checkNodeFilesCommand = defineCommand({
  domain: nodeFilesDomain,
  name: "check_node_files",
  since: 1,
  access: "internal",
  read: true,
  args: Schema.Struct({ scope: optionalUnknown, paths: Schema.Array(Schema.String) }),
  result: Schema.Struct({
    files: Schema.Array(Schema.Struct({ exists: Schema.Boolean, size: optionalSize })),
  }),
  critical: [],
});

/**
 * Several small files whole, in one answer: the leading run of `paths` that
 * fits the node's batch bounds, in order. The run ends early (and may be empty)
 * at a file that is too large, unreadable or past the bounds; the caller reads
 * that one with `stat_node_file` and `read_node_file`, which also report what
 * is wrong with it. An older node answers `unknown-command`.
 */
export const readNodeFilesCommand = defineCommand({
  domain: nodeFilesDomain,
  name: "read_node_files",
  since: 1,
  access: "internal",
  read: true,
  args: Schema.Struct({ scope: optionalUnknown, paths: Schema.Array(Schema.String) }),
  result: Schema.Struct({
    files: Schema.Array(Schema.Struct({ sha256: Schema.String, contentBase64: Schema.String })),
  }),
  critical: [],
});

/**
 * Writes several small files, each verified against its own `sha256` and
 * published atomically, in order. Stops at the first failure: files before it
 * stay written, and the answer has one entry per file reached. An older node
 * answers `unknown-command` and writes nothing.
 *
 * Nothing is critical: an ignored `overwrite` or `skipExisting` refuses to
 * replace a file, and a node that knows the command verifies every hash.
 */
export const writeNodeFilesCommand = defineCommand({
  domain: nodeFilesDomain,
  name: "write_node_files",
  since: 1,
  access: "internal",
  read: false,
  args: Schema.Struct({
    scope: optionalUnknown,
    files: Schema.Array(
      Schema.Struct({
        path: Schema.String,
        sha256: Schema.String,
        contentBase64: Schema.String,
      }),
    ),
    overwrite: optionalBoolean,
    /** Without `overwrite`: leave a file that is already there and go on. */
    skipExisting: optionalBoolean,
  }),
  result: Schema.Struct({
    files: Schema.Array(
      Schema.Struct({
        status: Schema.Literals(["written", "exists", "failed"]),
        code: optionalString,
        message: optionalString,
      }),
    ),
  }),
  critical: [],
});

/**
 * A transfer receipt. Only the fields every receipt has are described; the
 * endpoints, files and error pass through unchanged.
 */
export const NodeTransferReceiptSchema = Schema.Struct({
  transferId: Schema.String,
  status: Schema.Literals(["running", "completed", "failed"]),
  bytes: Schema.Finite,
  actor: Schema.String,
  startedAt: Schema.String,
});

/** Copies files between nodes (command node). */
export const transferNodeFilesCommand = defineCommand({
  domain: nodeFilesDomain,
  name: "transfer_node_files",
  since: 1,
  access: "admin",
  read: false,
  args: Schema.Struct({
    from: optionalUnknown,
    to: optionalUnknown,
    files: optionalUnknown,
    toDirectory: optionalUnknown,
    overwrite: optionalUnknown,
    actor: optionalUnknown,
    /** Answer after this long at most; the receipt then says `running`. */
    waitMs: optionalUnknown,
    /** The coordinator conversation to wake when a running transfer ends. */
    notify: optionalUnknown,
  }),
  result: NodeTransferReceiptSchema,
  critical: [],
});

export const listNodeTransfersCommand = defineCommand({
  domain: nodeFilesDomain,
  name: "list_node_transfers",
  since: 1,
  access: "admin",
  read: true,
  args: Schema.Struct({}),
  result: Schema.Array(NodeTransferReceiptSchema),
  critical: [],
});

/** Every `node-files` command definition, in registration order. */
export const NODE_FILES_COMMANDS = [
  statNodeFileCommand,
  readNodeFileCommand,
  beginNodeFileWriteCommand,
  appendNodeFileWriteCommand,
  commitNodeFileWriteCommand,
  abortNodeFileWriteCommand,
  checkNodeFilesCommand,
  readNodeFilesCommand,
  writeNodeFilesCommand,
  transferNodeFilesCommand,
  listNodeTransfersCommand,
  readNodeImageCommand,
  ...NODE_TRANSFER_COMMANDS,
] as const;
