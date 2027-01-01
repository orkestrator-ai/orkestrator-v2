import * as Schema from "effect/Schema";
import { defineCommand } from "../../command.js";
import { nodesDomain } from "./domain.js";
import { clipNodeSetup, nodeSetupSchema, nodeSetupWithinBounds } from "./setup.js";

export const NODE_LOG_LIMITS = {
  lines: 500,
  defaultLines: 100,
  bytes: 64 * 1024,
  filter: 128,
} as const;

/**
 * A bridge's periodic look at a running turn, as a node log line. Each is
 * about 1 KB and one is written per turn and minute while bridge diagnostics
 * are on, so they crowd everything else out of a tail.
 */
export function isHeartbeatLine(line: string): boolean {
  return /^\S+ \w+ \[bridge-diagnostics\] heartbeat(?:\s|$)/.test(line);
}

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
  /**
   * Parts left empty in an answer that `setup` asked for, and why: `link` (the
   * caller did not prove it is an attached command node) or `unreadable`.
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

/**
 * What a leaf may send for one snapshot, field by field. The leaf already
 * keeps within these; the command node checks them on receipt, because the
 * schema alone admits any length and a faulty leaf's snapshot reaches both a
 * coordinator's tool result and the Settings view.
 */
export const NODE_DIAGNOSTICS_BOUNDS = {
  label: 128,
  timestamp: 40,
  step: 80,
  message: 512,
  failures: 10,
  outputRows: 6,
  outputRow: 320,
  containers: 25,
  withheldParts: 8,
} as const;

/**
 * Bytes of one encoded response on the wire: the bounded fields above, with
 * room for JSON to escape every character of the 64 KiB log tail.
 */
export const NODE_DIAGNOSTICS_WIRE_BYTES = 1024 * 1024;

/** Throws when a decoded snapshot exceeds the published bounds. */
export function assertNodeDiagnosticsBounds(value: NodeDiagnostics): NodeDiagnostics {
  const B = NODE_DIAGNOSTICS_BOUNDS;
  const fail = (what: string): never => {
    throw new Error(`The node's diagnostics exceed the ${what} limit.`);
  };
  const text = (input: string | null, max: number, what: string) => {
    if (input !== null && input.length > max) fail(what);
  };
  text(value.capturedAt, B.timestamp, "timestamp");
  text(value.version, B.label, "version");
  text(value.buildCommit, B.label, "build");
  if (value.logs.length > NODE_LOG_LIMITS.lines) fail("log line");
  let bytes = 0;
  for (const line of value.logs) {
    bytes += new TextEncoder().encode(line).byteLength + 1;
    if (bytes > NODE_LOG_LIMITS.bytes) fail("log size");
  }
  if (value.failures.length > B.failures) fail("failure count");
  for (const failure of value.failures) {
    text(failure.environmentId, B.label, "environment");
    text(failure.name, B.label, "name");
    text(failure.at, B.timestamp, "timestamp");
    text(failure.step, B.step, "step");
    text(failure.message, B.message, "message");
    if (failure.output.length > B.outputRows) fail("output");
    for (const row of failure.output) text(row, B.outputRow, "output");
  }
  if (value.setup && !nodeSetupWithinBounds(value.setup)) fail("setup");
  if (value.withheld) {
    text(value.withheld.reason, B.label, "withheld");
    if (value.withheld.parts.length > B.withheldParts) fail("withheld");
    for (const part of value.withheld.parts) text(part, B.label, "withheld");
  }
  const portable = value.portable;
  if (portable) {
    text(portable.docker?.version ?? null, B.label, "Docker");
    text(portable.docker?.driver ?? null, B.label, "Docker");
    if (portable.containers && portable.containers.length > B.containers) fail("container count");
    for (const container of portable.containers ?? []) {
      text(container.id, B.label, "container");
      text(container.name, B.label, "container");
      text(container.state, B.label, "container");
    }
    text(portable.tailscale.name, B.label, "Tailscale");
    text(portable.tailscale.state, B.label, "Tailscale");
  }
  return value;
}

/**
 * A decoded snapshot cut to the published bounds, with `truncated` or
 * `failuresTruncated` set for what was left out: the newest log lines and
 * failures stay. For a reader that would rather have part of a faulty leaf's
 * answer than none.
 */
export function clipNodeDiagnostics(value: NodeDiagnostics): NodeDiagnostics {
  const B = NODE_DIAGNOSTICS_BOUNDS;
  const label = (input: string) => input.slice(0, B.label);
  const encoder = new TextEncoder();
  let first = value.logs.length;
  let bytes = 0;
  while (first > 0 && value.logs.length - first < NODE_LOG_LIMITS.lines) {
    bytes += encoder.encode(value.logs[first - 1]).byteLength + 1;
    if (bytes > NODE_LOG_LIMITS.bytes) break;
    first -= 1;
  }
  const { portable, setup, withheld } = value;
  return {
    ...value,
    capturedAt: value.capturedAt.slice(0, B.timestamp),
    version: label(value.version),
    buildCommit: value.buildCommit && label(value.buildCommit),
    logs: value.logs.slice(first),
    truncated: value.truncated || first > 0,
    failures: value.failures.slice(0, B.failures).map((failure) => ({
      ...failure,
      environmentId: label(failure.environmentId),
      name: label(failure.name),
      at: failure.at.slice(0, B.timestamp),
      step: failure.step.slice(0, B.step),
      message: failure.message.slice(0, B.message),
      output: failure.output.slice(-B.outputRows).map((row) => row.slice(0, B.outputRow)),
    })),
    ...(value.failures.length > B.failures ? { failuresTruncated: true } : {}),
    ...(setup ? { setup: clipNodeSetup(setup) } : {}),
    ...(withheld
      ? {
          withheld: {
            reason: label(withheld.reason),
            parts: withheld.parts.slice(0, B.withheldParts).map(label),
          },
        }
      : {}),
    ...(portable
      ? {
          portable: {
            docker: portable.docker && {
              ...portable.docker,
              version: label(portable.docker.version),
              driver: label(portable.docker.driver),
            },
            containers:
              portable.containers &&
              portable.containers.slice(0, B.containers).map((container) => ({
                id: label(container.id),
                name: label(container.name),
                state: label(container.state),
              })),
            tailscale: {
              name: portable.tailscale.name && label(portable.tailscale.name),
              state: portable.tailscale.state && label(portable.tailscale.state),
              serve: portable.tailscale.serve,
            },
          },
        }
      : {}),
  };
}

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
    /** Leave heartbeat lines out of `logs` and count them. Ignored by an older leaf. */
    omitHeartbeats: Schema.optionalKey(Schema.Boolean),
  }),
  result: nodeDiagnosticsSchema,
  critical: [],
});
export type NodeDiagnosticsOptions = typeof getNodeDiagnosticsCommand.args.Type;
