/**
 * The machines the Linear connect dialog offers (docs/architecture/
 * tickets.md, "Linear": the connection is per machine): the one
 * this tab is on, plus every other machine the window knows of that has a
 * project for the same repository (matched by `repositoryHint`, as ticket
 * sync pairs projects). Without a Git remote there is nothing to match on, so
 * only this machine is offered. They are listed where the machine tiles show
 * them (`inTileOrder`), like every other list of machines, so the list reads
 * the same from every machine's tab.
 */
import { useMemo } from "react";
import { useStore } from "zustand";
import { sha256Hex } from "@orkestrator/protocol/graphs/sha256";
import type { BackendId } from "@orkestrator/protocol/federation";
import type { ScopeRows } from "@/lib/federation/scope-overlay";
import { repositoryHint, type NodeSummary } from "@orkestrator/protocol/node-summaries";
import type { AccountMachine } from "@/lib/backend/client";
import { inTileOrder } from "@/lib/federation/sidebar-layout";
import { useScopesWithCommandFallback } from "@/lib/node-scope/providers";
import { usePortalMachineOrder } from "@/lib/portal/portal-layout";
import { portalStore } from "@/lib/portal/portal-store";
import { useFederationScope } from "@/components/federation/FederationProvider";
import { projectStore } from "@/stores/projectStore";
import type { Project } from "@/types";

export interface LinearMachineTarget {
  /** Stable key for React and the checklist state. */
  key: string;
  /**
   * How to reach it (`AccountMachine`): `undefined` is this tab's node,
   * `null` the window's command node, a node id any other machine.
   */
  machine: AccountMachine;
  /** The machine's node id, when known. */
  nodeId: string | null;
  name: string;
  /**
   * The machine's colour token (`machine-colors.ts`), as the sidebar shows it;
   * absent when unknown, which draws the labelled neutral fallback.
   */
  colorToken?: string;
  /** The same repository's project on that machine. */
  projectId: string;
  /** This tab's machine: always included. */
  current: boolean;
  /** The command node can reach it now (a summary says it is available). */
  available: boolean;
  /**
   * That project has a checkout on its machine, so it can own local
   * worktrees. A peer's summary says so through `pathName`; one read before
   * `pathName` existed reports none, so the answer is "no" rather than a guess.
   */
  hasCheckout: boolean;
}

interface TargetInput {
  currentNodeId: string;
  currentRole: "command" | "leaf";
  projectId: string;
  gitUrl: string | undefined;
  commandNodeId: string | null;
  commandName: string;
  /** The command node's colour token, when known. */
  commandColorToken?: string;
  commandProjects: readonly (Pick<Project, "id" | "gitUrl"> & { localPath?: string | null })[];
  nodes: readonly NodeSummary[];
  scopeRows?: ReadonlyMap<BackendId, ScopeRows>;
  /** Whether this tab's own project has a checkout; true when unknown. */
  currentHasCheckout?: boolean;
  /** The order the command node keeps for its machines (`PortalLayout.machineOrder`). */
  machineOrder?: readonly string[];
}

/** Stands in for the command node in the machine order while its id is unknown. */
const UNKNOWN_COMMAND_NODE = "node:command";

export function linearMachineTargets(input: TargetInput): LinearMachineTarget[] {
  const hint = repositoryHint(input.gitUrl);
  const currentSummary = input.nodes.find((node) => node.nodeId === input.currentNodeId);
  const currentColor =
    input.currentRole === "command" ? input.commandColorToken : currentSummary?.view.colorToken;
  const current: LinearMachineTarget = {
    key: `node:${input.currentNodeId}`,
    machine: undefined,
    nodeId: input.currentNodeId,
    name:
      input.currentRole === "command"
        ? input.commandName
        : currentSummary?.view.displayName || "This machine",
    ...(currentColor ? { colorToken: currentColor } : {}),
    projectId: input.projectId,
    current: true,
    available: true,
    hasCheckout: input.currentHasCheckout ?? true,
  };
  if (!hint) return [current];

  const targets = [current];
  if (input.currentRole === "leaf") {
    const commandProject = input.commandProjects.find(
      (project) => repositoryHint(project.gitUrl) === hint,
    );
    if (commandProject) {
      targets.push({
        key: `node:${input.commandNodeId ?? "command"}`,
        machine: null,
        nodeId: input.commandNodeId,
        name: input.commandName,
        ...(input.commandColorToken ? { colorToken: input.commandColorToken } : {}),
        projectId: commandProject.id,
        current: false,
        available: true,
        hasCheckout: Boolean(commandProject.localPath),
      });
    }
  }
  for (const node of input.nodes) {
    if (node.nodeId === input.currentNodeId || node.nodeId === input.commandNodeId) continue;
    const liveRows = input.scopeRows?.get(node.nodeId);
    const liveProject = liveRows?.projects.find((entry) => repositoryHint(entry.gitUrl) === hint);
    const summaryProject = liveRows
      ? undefined
      : node.projects.find((entry) => entry.repositoryHint === hint);
    const projectId = liveProject?.id ?? summaryProject?.ref.projectId;
    if (!projectId) continue;
    targets.push({
      key: `node:${node.nodeId}`,
      machine: node.nodeId,
      nodeId: node.nodeId,
      name: node.view.displayName || "Unnamed machine",
      ...(node.view.colorToken ? { colorToken: node.view.colorToken } : {}),
      projectId,
      current: false,
      available: node.available,
      hasCheckout: Boolean(liveProject?.localPath ?? summaryProject?.pathName),
    });
  }
  const commandNodeId = input.commandNodeId ?? UNKNOWN_COMMAND_NODE;
  return inTileOrder(
    targets,
    (target) =>
      target.machine === null || (target.current && input.currentRole === "command")
        ? commandNodeId
        : target.nodeId,
    input.machineOrder ?? [],
    commandNodeId,
    input.nodes.map((node) => node.nodeId),
  );
}

/** The connect dialog's machines for `projectId` on this tab's node. */
export function useLinearMachineTargets(
  projectId: string,
  scopeRows?: ReadonlyMap<BackendId, ScopeRows>,
): LinearMachineTarget[] {
  const { windowScope, scope } = useScopesWithCommandFallback();
  const commandScope = windowScope.commandScope();
  // A window-owned form can keep its repository identity after its opening
  // scope closes, while it uses another machine.
  const projectStoreApi = useMemo(() => scope.store(projectStore), [scope]);
  const projects = useStore(projectStoreApi, (state) => state.projects);
  const commandProjects = useStore(commandScope.store(projectStore), (state) => state.projects);
  const nodes = useStore(portalStore.store, (state) => state.nodes);
  const selfId = useStore(portalStore.store, (state) => state.selfId);
  const { boundMachine } = useFederationScope();
  const commandName = boundMachine?.name ?? "This machine";
  const commandColorToken = boundMachine?.colorToken;
  const currentProject = projects.find((project) => project.id === projectId);
  const gitUrl = currentProject?.gitUrl;
  // As `useLocalEnvironmentAvailable`: an unknown project is not refused here.
  const currentHasCheckout = currentProject ? Boolean(currentProject.localPath) : true;
  // The order matters only with another machine to list.
  const machineOrder = usePortalMachineOrder(nodes.length > 0);
  return useMemo(
    () =>
      linearMachineTargets({
        currentNodeId: scope.nodeId,
        currentRole: scope.role,
        projectId,
        gitUrl,
        commandNodeId: selfId ?? (scope.role === "command" ? scope.nodeId : null),
        commandName,
        ...(commandColorToken ? { commandColorToken } : {}),
        commandProjects,
        nodes,
        scopeRows,
        currentHasCheckout,
        machineOrder,
      }),
    [
      commandColorToken,
      commandName,
      commandProjects,
      currentHasCheckout,
      gitUrl,
      machineOrder,
      nodes,
      projectId,
      scope,
      selfId,
      scopeRows,
    ],
  );
}

/**
 * The fingerprint each backend reports for its stored key (the first 16 hex
 * characters of the trimmed key's SHA-256), so the dialog can tell whether a
 * machine already holds the pasted key. Not a credential.
 */
export function linearKeyFingerprint(apiKey: string): string {
  return sha256Hex(apiKey.trim()).slice(0, 16);
}
