import * as Schema from "effect/Schema";
import { defineCommand } from "../../command.js";
import { nodesDomain } from "./domain.js";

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
  truncated: Schema.Boolean,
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
  }),
  result: nodeDiagnosticsSchema,
  critical: [],
});
export type NodeDiagnosticsOptions = typeof getNodeDiagnosticsCommand.args.Type;
