/**
 * What `get_node_diagnostics` may answer with, and how an answer is checked or
 * cut to it. Apart from the command's schema, which the renderer loads at
 * startup with the rest of the domain: only a reader of an answer needs this
 * (`apps/web/src/startup-closure.test.ts` keeps it out of the startup graph).
 */
import { NODE_LOG_LIMITS, type NodeDiagnostics } from "./diagnostics.js";
import type { NodeSetup, NodeSetupSignIn, NodeSetupTool } from "./setup.js";

/**
 * A bridge's periodic look at a running turn, as a node log line. Each is
 * about 1 KB and one is written per turn and minute while bridge diagnostics
 * are on, so they crowd everything else out of a tail.
 */
export function isHeartbeatLine(line: string): boolean {
  return /^\S+ \w+ \[bridge-diagnostics\] heartbeat(?:\s|$)/.test(line);
}

export const NODE_SETUP_BOUNDS = {
  label: 128,
  timestamp: 40,
  text: 300,
  providers: 16,
  tasks: 8,
  unknown: 32,
} as const;

/** The setup part cut to its bounds, field by field. */
export function clipNodeSetup(value: NodeSetup): NodeSetup {
  const B = NODE_SETUP_BOUNDS;
  const label = (input: string) => input.slice(0, B.label);
  const cut = (input: string | null, max: number = B.label) => input && input.slice(0, max);
  const tool = (input: NodeSetupTool): NodeSetupTool => ({
    state: label(input.state),
    version: cut(input.version),
    pinnedVersion: cut(input.pinnedVersion),
  });
  const signIn = (input: NodeSetupSignIn): NodeSetupSignIn => ({
    state: label(input.state),
    checkedAt: cut(input.checkedAt, B.timestamp),
    ...(input.note === undefined ? {} : { note: input.note.slice(0, B.text) }),
  });
  return {
    run: {
      kind: cut(value.run.kind),
      unit: cut(value.run.unit),
      startedAt: cut(value.run.startedAt, B.timestamp),
      restart: cut(value.run.restart, B.text),
    },
    providers:
      value.providers &&
      value.providers.slice(0, B.providers).map((entry) => ({
        platform: label(entry.platform),
        tool: tool(entry.tool),
        signIn: signIn(entry.signIn),
      })),
    github: {
      credential: cut(value.github.credential),
      tool: tool(value.github.tool),
      signIn: signIn(value.github.signIn),
    },
    tasks:
      value.tasks &&
      value.tasks.slice(0, B.tasks).map((task) => ({
        kind: label(task.kind),
        state: label(task.state),
        stage: cut(task.stage),
        error: cut(task.error, B.text),
        version: cut(task.version),
        startedAt: task.startedAt.slice(0, B.timestamp),
        completedAt: cut(task.completedAt, B.timestamp),
        ...(task.needsRestart === undefined ? {} : { needsRestart: task.needsRestart }),
      })),
    image: {
      ...value.image,
      state: label(value.image.state),
      name: cut(value.image.name),
      builtForVersion: cut(value.image.builtForVersion),
    },
    restartInterrupts: value.restartInterrupts,
    unknown: value.unknown.slice(0, B.unknown).map(label),
  };
}

/** Whether every field is within its bounds: clipping it would change nothing. */
export function nodeSetupWithinBounds(value: NodeSetup): boolean {
  return JSON.stringify(clipNodeSetup(value)) === JSON.stringify(value);
}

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
