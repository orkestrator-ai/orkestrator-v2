import * as Schema from "effect/Schema";
import { defineCommand } from "../../command.js";
import { nodesDomain } from "./domain.js";
import { busyProcessSchema, machineConditionSchema } from "./machine.js";
import { nodeSetupSchema } from "./setup.js";

export const NODE_LOG_LIMITS = {
  lines: 500,
  defaultLines: 100,
  bytes: 64 * 1024,
  filter: 128,
} as const;

const optionalText = Schema.optionalKey(Schema.String);
const textOrNull = Schema.NullOr(Schema.String);
const numberOrNull = Schema.NullOr(Schema.Number);

export const nodeDiagnosticsSchema = Schema.Struct({
  capturedAt: Schema.String,
  version: Schema.String,
  buildCommit: textOrNull,
  uptimeSeconds: Schema.Number,
  freeDiskBytes: numberOrNull,
  freeMemoryBytes: Schema.Number,
  logs: Schema.Array(Schema.String),
  /** Matching log lines were left out. */
  truncated: Schema.Boolean,
  /** Older failures were left out. Absent from a leaf that predates the mark. */
  failuresTruncated: Schema.optionalKey(Schema.Boolean),
  /** Heartbeat lines passed over on the way to `logs`, when `omitHeartbeats` asked for that. */
  heartbeatsOmitted: Schema.optionalKey(Schema.Number),
  /** How Orkestrator is set up there, when `setup` asked for it. */
  setup: Schema.optionalKey(nodeSetupSchema),
  /** What it can run, its disks and the backend's pauses, when `machine` asked for it. */
  machine: Schema.optionalKey(machineConditionSchema),
  /** The busiest first, for `machine` with the link proof. Null: could not be read. */
  processes: Schema.optionalKey(Schema.NullOr(Schema.Array(busyProcessSchema))),
  /**
   * Parts left empty in an answer that `setup` or `machine` asked for, and why:
   * `link` (the caller did not prove it is an attached command node),
   * `unreadable` or `not-asked` (`machineOnly`).
   */
  withheld: Schema.optionalKey(
    Schema.Struct({ reason: Schema.String, parts: Schema.Array(Schema.String) }),
  ),
  failures: Schema.Array(
    Schema.Struct({
      environmentId: Schema.String,
      name: Schema.String,
      at: Schema.String,
      step: Schema.String,
      exitCode: numberOrNull,
      message: Schema.String,
      output: Schema.Array(Schema.String),
    }),
  ),
  portable: Schema.optionalKey(
    Schema.Struct({
      docker: Schema.NullOr(
        Schema.Struct({
          version: Schema.String,
          driver: Schema.String,
          total: Schema.Number,
          running: Schema.Number,
          images: Schema.Number,
        }),
      ),
      containers: Schema.NullOr(
        Schema.Array(
          Schema.Struct({
            id: Schema.String,
            name: Schema.String,
            state: Schema.String,
          }),
        ),
      ),
      tailscale: Schema.Struct({
        name: textOrNull,
        state: textOrNull,
        serve: Schema.Literals(["enabled", "disabled", "unavailable"]),
      }),
    }),
  ),
});
export type NodeDiagnostics = typeof nodeDiagnosticsSchema.Type;

export const getNodeDiagnosticsCommand = defineCommand({
  domain: nodesDomain,
  name: "get_node_diagnostics",
  since: 1,
  access: "internal",
  read: true,
  args: Schema.Struct({
    lines: Schema.optionalKey(Schema.Int),
    since: optionalText,
    filter: optionalText,
    regex: Schema.optionalKey(Schema.Boolean),
    /**
     * Also say how Orkestrator is set up. It needs no link proof, so with this
     * a caller without one gets an answer that names what was withheld instead
     * of a refusal. A leaf that predates it ignores it.
     */
    setup: Schema.optionalKey(Schema.Boolean),
    /**
     * Also say what the machine can run, how its disks do and, with the link
     * proof, which processes keep it busy. A leaf that predates it ignores it.
     */
    machine: Schema.optionalKey(Schema.Boolean),
    /** Further programs and libraries to look for, by name. Nothing here is ever run. */
    lookFor: Schema.optionalKey(Schema.Array(Schema.String)),
    /** With `machine`: only what it can run, its disks and pauses. Reads no log and no process. */
    machineOnly: Schema.optionalKey(Schema.Boolean),
    /** Leave heartbeat lines out of `logs` and count them. Ignored by an older leaf. */
    omitHeartbeats: Schema.optionalKey(Schema.Boolean),
  }),
  result: nodeDiagnosticsSchema,
  critical: [],
});
export type NodeDiagnosticsOptions = typeof getNodeDiagnosticsCommand.args.Type;
