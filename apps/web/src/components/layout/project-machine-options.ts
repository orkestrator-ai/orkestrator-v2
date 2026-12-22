/**
 * The machines the project page's machine switcher offers: every machine with
 * a project for the same repository as the one shown (the targets
 * `linearMachineTargets` finds, matched by `repositoryHint`), in the order
 * those arrive in: where the machine tiles show them, so the list does not
 * reshuffle when the user switches. Pure.
 */
import type { LinearMachineTarget } from "@/components/linear/linear-machines";

export interface ProjectMachineOption {
  /** Stable key for React and the select's value. */
  key: string;
  name: string;
  colorToken?: string;
  /** The node to open (`openMachineWorkspace`'s `connectionId`). */
  connectionId: string;
  /** The same repository's project on that machine. */
  projectId: string;
  /** The machine the project page is showing now. */
  current: boolean;
  /** The command node can reach it now. */
  available: boolean;
}

export function projectMachineOptions(
  targets: readonly LinearMachineTarget[],
  commandNodeId: string,
): ProjectMachineOption[] {
  return targets.map((target): ProjectMachineOption => ({
    key: target.key,
    name: target.name,
    ...(target.colorToken ? { colorToken: target.colorToken } : {}),
    connectionId: target.nodeId ?? commandNodeId,
    projectId: target.projectId,
    current: target.current,
    available: target.available,
  }));
}
