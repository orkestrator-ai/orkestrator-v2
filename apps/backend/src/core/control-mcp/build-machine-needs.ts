import { nodeDiagnosticsSchema } from "@orkestrator/protocol/contract/domains/nodes";
import { clipMachineCondition } from "@orkestrator/protocol/contract/domains/nodes/diagnostics-bounds";
import type { ProjectMachineNeeds } from "@orkestrator/protocol/contract/domains/projects";
import type { BuildPipeline } from "@orkestrator/protocol/build-pipeline";
import { Schema } from "effect";

import { runWithTimeout } from "../abortable-timing.js";
import type { ControlMcpInvoker } from "../control-shared-actions.js";
import { needsOfChecks } from "../machine-condition/index.js";
import { redactIdentity } from "../nodes/index.js";
import { buildTicketChecks } from "../test-selection/index.js";

/** Short: the build has started, and its answer must not be lost waiting for this. */
export const BUILD_NEEDS_TIMEOUT_MS = 6_000;
const MAX_CHECK_TEXT = 200;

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
        const project = await invoke<ProjectMachineNeeds>(
          "get_project_machine_needs",
          { projectId: build.projectId },
          { signal },
        ).catch(() => null);
        if (project) needs = needsOfChecks(checks, project);
        if (!needs.size) return {};
        const args = { machine: true, machineOnly: true, lines: 1, lookFor: [...needs.keys()] };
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
        return {
          checksNeed: {
            ...(missing.length ? { missing } : {}),
            ...(unknown.length ? { unknown } : {}),
            note: `${STARTED}${
              missing.length
                ? "The checks named in missing cannot pass on this machine until it has what they need: tell the user, or build on a machine that has it."
                : "Whether this machine has what is in unknown could not be found out."
            }`,
          },
        };
      },
      { timeoutMs },
    );
  } catch {
    return needs.size
      ? {
          checksNeed: {
            unknown: [...needs.keys()].map(need),
            note: `${STARTED}That machine did not say in time what it can run, or its Orkestrator is too old to.`,
          },
        }
      : {};
  }
}
