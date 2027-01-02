import { nodeDiagnosticsSchema } from "@orkestrator/protocol/contract/domains/nodes";
import { clipMachineCondition } from "@orkestrator/protocol/contract/domains/nodes/diagnostics-bounds";
import type { ProjectMachineNeeds } from "@orkestrator/protocol/contract/domains/projects";
import type { BuildPipeline } from "@orkestrator/protocol/build-pipeline";
import { Schema } from "effect";

import { runWithTimeout } from "../abortable-timing.js";
import type { ControlMcpInvoker } from "../control-shared-actions.js";
import {
  namesToLookFor,
  needsOfChecks,
  PROJECT_NEEDS_TIMEOUT_MS,
} from "../machine-condition/index.js";
import { redactIdentity } from "../nodes/index.js";
import { buildTicketChecks } from "../test-selection/index.js";

/** Short: the build has started, and its answer must not be lost waiting for this. */
export const BUILD_NEEDS_TIMEOUT_MS = 6_000;
const MAX_CHECK_TEXT = 200;
/** Names one answer lists as unknown; a project's rules can hold far more. */
const MAX_UNKNOWN = 20;

interface Need {
  name: string;
  /** The check of the ticket that needs it. */
  check: string;
  note?: string;
  libraries?: readonly string[];
}

export interface ChecksNeed {
  missing?: Need[];
  /** Could not be found out. */
  unknown?: Need[];
  note: string;
}

const STARTED = "The build started all the same. ";

/** The list cut to what an answer holds, and what to say about the rest. */
function listed(unknown: Need[]): { unknown: Need[]; more: string } {
  const beyond = unknown.length - MAX_UNKNOWN;
  return {
    unknown: unknown.slice(0, MAX_UNKNOWN),
    more: beyond > 0 ? ` ${beyond} more names are unknown too and are left out here.` : "",
  };
}

/**
 * What the ticket's checks need and the chosen machine lacks, for the answer
 * of a build that has just started. Advice only: it never fails or holds up a
 * start, and says nothing when nothing is missing.
 *
 * A container has its own programs and libraries, so a build in one is not
 * compared with the machine around it.
 */
export async function checksNeedOf(
  invoke: ControlMcpInvoker,
  build: {
    projectId: string;
    /** Null: this machine. */
    nodeId: string | null;
    environmentType: string;
    pipeline: Pick<BuildPipeline, "source" | "taskSnapshot">;
  },
  timeoutMs = BUILD_NEEDS_TIMEOUT_MS,
): Promise<{ checksNeed?: ChecksNeed }> {
  if (build.environmentType !== "local") return {};
  let needs = new Map<string, string>();
  const need = (name: string): Need => ({
    name,
    check: needs.get(name)!.slice(0, MAX_CHECK_TEXT),
  });
  try {
    return await runWithTimeout(
      async (signal) => {
        const checks = buildTicketChecks(build.pipeline);
        needs = needsOfChecks(checks, { checks: [] });
        // A slow checkout must leave time to ask the machine.
        const project = await runWithTimeout(
          (short) =>
            invoke<ProjectMachineNeeds>(
              "get_project_machine_needs",
              { projectId: build.projectId },
              { signal: AbortSignal.any([signal, short]) },
            ),
          { timeoutMs: Math.min(PROJECT_NEEDS_TIMEOUT_MS, timeoutMs / 2) },
        ).catch(() => null);
        if (project) needs = needsOfChecks(checks, project);
        if (!needs.size) return {};
        // A name beyond the limit is not asked for, and so stays unknown.
        const { lookFor } = namesToLookFor(needs.keys());
        const args = { machine: true, machineOnly: true, lines: 1, lookFor };
        const answer =
          build.nodeId === null
            ? await invoke<unknown>("get_node_diagnostics", args, { signal })
            : (
                await invoke<{ result?: unknown }>(
                  "invoke_on_node",
                  { nodeId: build.nodeId, command: "get_node_diagnostics", args },
                  { signal },
                )
              ).result;
        const { machine } = Schema.decodeUnknownSync(nodeDiagnosticsSchema)(answer);
        if (!machine) throw new Error("It does not say what it can run.");
        const found = new Map(clipMachineCondition(machine).canRun.map((one) => [one.name, one]));
        const missing: Need[] = [];
        const unknown: Need[] = [];
        for (const name of needs.keys()) {
          const one = found.get(name);
          if (one?.state === "present") continue;
          (one?.state === "missing" ? missing : unknown).push({
            ...need(name),
            ...(one?.note ? { note: redactIdentity(one.note) } : {}),
            ...(one?.missing?.length ? { libraries: one.missing } : {}),
          });
        }
        if (!missing.length && !unknown.length) return {};
        const rest = listed(unknown);
        return {
          checksNeed: {
            ...(missing.length ? { missing } : {}),
            ...(unknown.length ? { unknown: rest.unknown } : {}),
            note: `${STARTED}${
              missing.length
                ? "What the checks need was worked out from their text. Those named in missing will probably not pass on this machine until it has it: tell the user, or build on a machine that has it."
                : "Whether this machine has what is in unknown could not be found out."
            }${rest.more}`,
          },
        };
      },
      { timeoutMs },
    );
  } catch {
    if (!needs.size) return {};
    const { unknown, more } = listed([...needs.keys()].map(need));
    return {
      checksNeed: {
        unknown,
        note: `${STARTED}That machine did not say in time what it can run, or its Orkestrator is too old to.${more}`,
      },
    };
  }
}
