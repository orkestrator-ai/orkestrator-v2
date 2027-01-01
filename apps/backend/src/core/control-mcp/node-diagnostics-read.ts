import {
  clipNodeDiagnostics,
  NODE_LOG_LIMITS,
  nodeDiagnosticsSchema,
  type NodeDiagnostics,
  type NodeDiagnosticsOptions,
} from "@orkestrator/protocol/contract/domains/nodes";
import { incompatibility } from "@orkestrator/protocol/contract/errors";
import { Schema } from "effect";

import { runWithTimeout, WorkTimeoutError } from "../abortable-timing.js";
import type { ControlMcpInvoker } from "../control-shared-actions.js";
import { isInvalidNodeResponse } from "../nodes/index.js";

/** A read scans one small log tail, and a portable worker's probes stop after 3 seconds. */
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

function failure(reason: Reason, timeoutMs: number): Error {
  const detail =
    reason === "timeout"
      ? `that machine did not answer within ${timeoutMs / 1000} seconds. It may be busy; try again.`
      : REASONS[reason];
  return new Error(`Could not read diagnostics: ${detail}`);
}

/** One leaf's diagnostics, cut to their limits, or an error that names why there are none. */
export async function readNodeDiagnosticsFrom(
  invoke: ControlMcpInvoker,
  nodeId: string,
  args: NodeDiagnosticsOptions,
  timeoutMs = NODE_DIAGNOSTICS_TIMEOUT_MS,
): Promise<NodeDiagnostics> {
  // The deadline aborts the routed request, so the leaf sees its caller go away.
  const routed = await runWithTimeout(
    (signal) =>
      invoke<{ outcome?: string; result?: unknown }>(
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
    return clipNodeDiagnostics(Schema.decodeUnknownSync(nodeDiagnosticsSchema)(routed.result));
  } catch {
    throw failure("bad-answer", timeoutMs);
  }
}
