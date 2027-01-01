import {
  NODE_LOG_LIMITS,
  nodeDiagnosticsSchema,
  type NodeDiagnostics,
  type NodeDiagnosticsOptions,
} from "@orkestrator/protocol/contract/domains/nodes";
import {
  clipNodeDiagnostics,
  isHeartbeatLine,
} from "@orkestrator/protocol/contract/domains/nodes/diagnostics-bounds";
import { incompatibility } from "@orkestrator/protocol/contract/errors";
import { Schema } from "effect";

import { runWithTimeout, WorkTimeoutError } from "../abortable-timing.js";
import type { ControlMcpInvoker } from "../control-shared-actions.js";
import { isInvalidNodeResponse, redactIdentity } from "../nodes/index.js";
import { readOlderNodeSetup } from "./node-setup-read.js";

/** A machine stops its own slowest part after 12 seconds and answers with the rest. */
export const NODE_DIAGNOSTICS_TIMEOUT_MS = 20_000;

const COMMAND = "get_node_diagnostics";

/**
 * What a failed read tells the coordinator. Fixed wording only: the other
 * machine's own error can name paths, hosts or secrets, so none of it is
 * repeated here or logged.
 */
const REASONS = {
  "too-old":
    "that machine runs an Orkestrator version without this read. Update it; list_nodes shows its version.",
  "not-connected":
    "that machine is not connected. Try again once list_nodes shows it as available.",
  "needs-update":
    "its Orkestrator version and this one cannot connect. Update Orkestrator on that machine, and here if this one is older.",
  credential:
    "this command node has no gateway token that machine accepts. Trying again will not help: ask the user to enter its current token in Settings → Machines.",
  "connection-lost":
    "the connection to that machine was lost before it answered. Try again once list_nodes shows it as available.",
  filters: `that machine refused the filters. since is an ISO time with a zone; filter is one line of up to ${NODE_LOG_LIMITS.filter} characters; with regex, only literals, ^, $, ., .* and | are allowed.`,
  link: "that machine does not recognise this command node's link. Trying again will not help, and you cannot repair it: ask the user to choose Repair link for that machine in Settings → Machines. Its settings, environments and running work stay as they are.",
  "leaf-failed": "that machine is connected but could not collect its own diagnostics.",
  "bad-answer":
    "that machine's answer was too large or not in a form this version can read. Update Orkestrator on both machines.",
  unknown: "that machine refused the read for a reason this version does not know.",
  unreadable: "that machine could not read it within its time limit.",
} as const;
type Reason = keyof typeof REASONS | "timeout";

/**
 * Leaves from before the refusal codes (v2.43) say why only in these exact
 * words. They are compared, never repeated.
 */
const UNCODED_REFUSALS: Readonly<Record<string, Reason>> = {
  "Invalid log filter.": "filters",
  "Use literals, anchors, dots, .* and | in a log expression.": "filters",
  "Expected 1–500 lines.": "filters",
  "Expected since to be an ISO timestamp with a time zone.": "filters",
  "Diagnostics require an attached command node.": "link",
  "The node could not provide diagnostics.": "leaf-failed",
};

function reasonOf(error: unknown): Reason {
  if (error instanceof WorkTimeoutError) return "timeout";
  if (incompatibility(error, COMMAND)) return "too-old";
  if (isInvalidNodeResponse(error)) return "bad-answer";
  const { code, reason } = (error ?? {}) as { code?: unknown; reason?: unknown };
  switch (code) {
    case "node-unavailable":
      if (reason === "needs-update") return "needs-update";
      return reason === "credential-rejected" ? "credential" : "not-connected";
    case "outcome-unknown":
      return "connection-lost";
    case "node-diagnostics-filters":
      return "filters";
    case "node-diagnostics-link":
      return "link";
  }
  const message = error instanceof Error ? error.message : "";
  return Object.hasOwn(UNCODED_REFUSALS, message) ? UNCODED_REFUSALS[message]! : "unknown";
}

function why(reason: Reason, timeoutMs: number): string {
  return reason === "timeout"
    ? `that machine did not answer within ${Math.round(timeoutMs / 100) / 10} seconds. It may be busy; try again.`
    : REASONS[reason];
}

/** A read that gave nothing. The message is fixed wording; `reason` is for the caller's fallback. */
function failure(reason: Reason, timeoutMs: number): Error & { diagnosticsReason: Reason } {
  return Object.assign(new Error(`Could not read diagnostics: ${why(reason, timeoutMs)}`), {
    diagnosticsReason: reason,
  });
}

/** Every free text of a snapshot without addresses and account names. */
function withoutIdentity(snapshot: NodeDiagnostics): NodeDiagnostics {
  return {
    ...snapshot,
    logs: snapshot.logs.map(redactIdentity),
    failures: snapshot.failures.map((failure) => ({
      ...failure,
      name: redactIdentity(failure.name),
      step: redactIdentity(failure.step),
      message: redactIdentity(failure.message),
      output: failure.output.map(redactIdentity),
    })),
    ...(snapshot.machine
      ? {
          machine: {
            ...snapshot.machine,
            canRun: snapshot.machine.canRun.map((entry) => ({
              ...entry,
              ...(entry.note === undefined ? {} : { note: redactIdentity(entry.note) }),
            })),
          },
        }
      : {}),
    ...(snapshot.processes
      ? {
          processes: snapshot.processes.map((entry) => ({
            ...entry,
            name: redactIdentity(entry.name),
            belongsTo: entry.belongsTo.map((owner) => ({
              ...owner,
              id: owner.id && redactIdentity(owner.id),
              name: owner.name && redactIdentity(owner.name),
            })),
          })),
        }
      : {}),
  };
}

/**
 * One machine's diagnostics, without addresses and account names and cut to
 * their limits, or an error that names why there are none. `null` reads this
 * machine itself, in process.
 */
export async function readNodeDiagnosticsFrom(
  invoke: ControlMcpInvoker,
  nodeId: string | null,
  args: NodeDiagnosticsOptions,
  timeoutMs = NODE_DIAGNOSTICS_TIMEOUT_MS,
): Promise<NodeDiagnostics> {
  // The deadline aborts the routed request, so the leaf sees its caller go away.
  const routed = await runWithTimeout(
    async (signal) =>
      nodeId === null
        ? { outcome: "ok", result: await invoke<unknown>(COMMAND, { ...args }, { signal }) }
        : invoke<{ outcome?: string; result?: unknown }>(
            "invoke_on_node",
            { nodeId, command: COMMAND, args },
            { signal },
          ),
    { timeoutMs },
  ).catch((error: unknown) => {
    throw failure(reasonOf(error), timeoutMs);
  });
  if (routed?.outcome !== "ok") throw failure("connection-lost", timeoutMs);
  try {
    return clipNodeDiagnostics(
      withoutIdentity(Schema.decodeUnknownSync(nodeDiagnosticsSchema)(routed.result)),
    );
  } catch {
    throw failure("bad-answer", timeoutMs);
  }
}

/** What a machine without the setup part gets to answer the older commands. */
const OLDER_SETUP_MS = 8_000;
/** Refusals about the diagnostics alone: the machine still answers other commands. */
const ONLY_DIAGNOSTICS: ReadonlySet<Reason> = new Set<Reason>([
  "link",
  "too-old",
  "leaf-failed",
  "bad-answer",
  "unknown",
]);
const MACHINE_PART = "machine and processes: what it can run, its disks and what keeps it busy";
const NO_MACHINE_PART = {
  part: MACHINE_PART,
  why: "that machine did not send it, as an older Orkestrator version does not. Update it.",
};
const OLDER_VERSION =
  "that machine runs an older Orkestrator version. Update it to get the rest; setup.unknown lists what is missing.";

export type MachineDiagnostics = Partial<Omit<NodeDiagnostics, "withheld" | "failures">> & {
  /** Without `output`: what a setup command printed is for Settings, not for an agent. */
  failures?: Array<Omit<NodeDiagnostics["failures"][number], "output">>;
  /** What the answer leaves out, and why. */
  missing?: Array<{ part: string; why: string }>;
};

/** An older machine sends its heartbeat lines; they are left out here. */
function withoutHeartbeats(snapshot: NodeDiagnostics): NodeDiagnostics {
  if (snapshot.heartbeatsOmitted !== undefined) return snapshot;
  const logs = snapshot.logs.filter((line) => !isHeartbeatLine(line));
  return { ...snapshot, logs, heartbeatsOmitted: snapshot.logs.length - logs.length };
}

function withoutOutput({ failures, ...rest }: Omit<NodeDiagnostics, "withheld">) {
  return {
    ...rest,
    failures: failures.map((failure) => {
      const { output: _output, ...kept } = failure;
      return kept;
    }),
  };
}

/**
 * What a coordinator reads about one machine: how Orkestrator is set up there,
 * what it can run and how its disks do, and its logs, failures and busiest
 * processes when the machine lets this command node have them.
 * A refusal of those alone does not fail the read. The answer then has no
 * `logs` at all, so nobody takes an empty list for a quiet machine, and
 * `missing` says why.
 */
export async function readMachineDiagnostics(
  invoke: ControlMcpInvoker,
  nodeId: string | null,
  args: NodeDiagnosticsOptions & { heartbeats?: boolean },
  timeoutMs = NODE_DIAGNOSTICS_TIMEOUT_MS,
): Promise<MachineDiagnostics> {
  const { heartbeats, ...options } = args;
  const started = Date.now();
  let snapshot: NodeDiagnostics | undefined;
  let refusal: (Error & { diagnosticsReason?: Reason }) | undefined;
  try {
    snapshot = await readNodeDiagnosticsFrom(
      invoke,
      nodeId,
      { ...options, setup: true, machine: true, ...(heartbeats ? {} : { omitHeartbeats: true }) },
      timeoutMs,
    );
    if (!heartbeats) snapshot = withoutHeartbeats(snapshot);
  } catch (error) {
    refusal = error as Error & { diagnosticsReason?: Reason };
    if (nodeId === null || !ONLY_DIAGNOSTICS.has(refusal.diagnosticsReason!)) throw error;
  }
  if (snapshot?.setup || nodeId === null) {
    const { withheld, ...read } = snapshot!;
    const answer = withoutOutput(read);
    const older = read.machine ? [] : [NO_MACHINE_PART];
    if (!withheld) return { ...answer, ...(older.length ? { missing: older } : {}) };
    const { logs: _, truncated: __, failures: ___, heartbeatsOmitted: ____, ...rest } = answer;
    const reason = Object.hasOwn(REASONS, withheld.reason)
      ? (withheld.reason as keyof typeof REASONS)
      : "unknown";
    return {
      ...rest,
      missing: [...withheld.parts.map((part) => ({ part, why: REASONS[reason] })), ...older],
    };
  }
  const startedAt = snapshot
    ? new Date(Date.parse(snapshot.capturedAt) - snapshot.uptimeSeconds * 1000)
    : null;
  // Both reads share one deadline: what the first one left is all there is.
  const remainingMs = timeoutMs - (Date.now() - started);
  const setup =
    remainingMs > 0
      ? await readOlderNodeSetup(
          invoke,
          nodeId,
          startedAt && Number.isFinite(startedAt.getTime()) ? startedAt.toISOString() : null,
          Math.min(OLDER_SETUP_MS, remainingMs),
        )
      : undefined;
  if (!snapshot) {
    if (!setup) throw refusal;
    const reason = why(refusal!.diagnosticsReason!, timeoutMs);
    return {
      setup,
      missing: [
        ...["logs", "failures", "version, uptime, memory and free disk"].map((part) => ({
          part,
          why: reason,
        })),
        NO_MACHINE_PART,
        ...(setup.unknown.length ? [{ part: "some of setup", why: OLDER_VERSION }] : []),
      ],
    };
  }
  return {
    ...withoutOutput(snapshot),
    ...(setup ? { setup } : {}),
    missing: [{ part: setup ? "some of setup" : "setup", why: OLDER_VERSION }, NO_MACHINE_PART],
  };
}
