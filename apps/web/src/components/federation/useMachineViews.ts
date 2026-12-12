import { useSyncExternalStore } from "react";
import { useShallow } from "zustand/react/shallow";
import { FALLBACK_MACHINE_COLOR } from "@orkestrator/protocol/backend-profile";
import type { NodeConnectionState } from "@orkestrator/protocol/command-nodes";
import type { ConnectionTransportState } from "@orkestrator/protocol/connections";
import {
  environmentKey,
  environmentRef,
  projectKey,
  projectRef,
  type BackendId,
} from "@orkestrator/protocol/federation";
import {
  environmentDeletionFailure,
  environmentDeletionStep,
  environmentHasDeletionTombstone,
  NODE_DELETE_FAILURE,
  type NodeSummary,
} from "@orkestrator/protocol/node-summaries";
import { useBuildPipelineStore } from "@/stores/buildPipelineStore";
import { useEnvironmentStore } from "@/stores/environmentStore";
import { useProjectStore } from "@/stores/projectStore";
import type { MachineView } from "@/lib/federation/aggregate";
import { orderMachines, registryOrder } from "@/lib/federation/sidebar-layout";
import { usePortalLayout } from "@/lib/portal/portal-layout";
import { useWindowScopeWithFallback } from "@/lib/node-scope/providers";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import {
  machineViewWithScopeRows,
  scopeRowsSource,
  type ScopeRows,
} from "@/lib/federation/scope-overlay";
import {
  boundedText,
  repositoryHint,
  type FederatedEnvironment,
  type FederatedProject,
} from "@/lib/federation/summaries";
import type { Environment, Project } from "@/types";
import type { MachineRelease } from "@orkestrator/protocol/fleet-currency";
import type { PortalLayout } from "@orkestrator/protocol/portal-layout";
import type { PortalState } from "@/lib/portal/portal-store";
import {
  useFederationScope,
  usePortalNode,
  usePortalNodes,
  usePortalSelfId,
  usePortalState,
  type BoundMachine,
} from "./FederationProvider";

const TRANSPORT_FOR_STATE: Record<NodeConnectionState, ConnectionTransportState> = {
  connecting: "connecting",
  connected: "connected",
  degraded: "connected",
  unavailable: "unreachable",
  quarantined: "trust-blocked",
  "needs-credential": "authentication-required",
  "needs-update": "incompatible",
  suspended: "disabled",
  disabled: "disabled",
};

/**
 * How many times each machine projection was built. Every always-mounted
 * caller of these hooks shares one projection per input change (R-7 of the
 * 2026-12-05 efficiency review); the test counts the builds.
 */
export const machineViewBuilds = { node: 0, overlay: 0, bound: 0, remote: 0, ordered: 0 };

/**
 * A projection shared by every caller that passes the same inputs: the
 * first caller builds it, the others reuse that result. The first input is
 * the key (its identity, weakly held, so two scopes' inputs never evict each
 * other); the rest are compared by identity. The stores keep an unchanged
 * value's identity, which is what makes this a cache rather than a guess.
 */
function sharedProjection<K extends object, R extends readonly unknown[], T>(
  build: (key: K, ...rest: R) => T,
): (key: K, ...rest: R) => T {
  const held = new WeakMap<K, { rest: R; value: T }>();
  return (key, ...rest) => {
    const entry = held.get(key);
    if (
      entry &&
      entry.rest.length === rest.length &&
      entry.rest.every((value, index) => Object.is(value, rest[index]))
    ) {
      return entry.value;
    }
    const value = build(key, ...rest);
    held.set(key, { rest, value });
    return value;
  };
}

/**
 * One node of the portal, as the command node reports it. Built once per
 * summary object: the portal store keeps a node's object while it is
 * unchanged, so a change to one node rebuilds that node's view alone.
 */
export function viewFromNodeSummary(node: NodeSummary): MachineView {
  return nodeView(node);
}

const nodeView = sharedProjection((node: NodeSummary): MachineView => {
  machineViewBuilds.node += 1;
  const environmentsByProject = new Map<string, FederatedEnvironment[]>();
  for (const environment of node.environments) {
    const list = environmentsByProject.get(environment.projectId) ?? [];
    list.push(environment);
    environmentsByProject.set(environment.projectId, list);
  }
  const lastError = node.view.connection.lastError?.message;
  return {
    connectionId: node.nodeId,
    backendId: node.nodeId,
    name: node.view.displayName,
    colorToken: node.view.colorToken ?? FALLBACK_MACHINE_COLOR,
    bound: false,
    freshness: node.freshness,
    transport: TRANSPORT_FOR_STATE[node.view.connection.state] ?? "unreachable",
    ...(lastError && node.view.connection.state !== "connected"
      ? { transportDetail: lastError }
      : {}),
    projects: node.projects,
    environmentsByProject,
    truncated: node.truncated,
    loadedAt: node.loadedAt,
    ...(node.version !== undefined
      ? { release: { version: node.version, domains: node.domains ?? null } }
      : {}),
  };
});

function boundProjects(backendId: BackendId, projects: readonly Project[]): FederatedProject[] {
  return projects.map((project) => {
    const ref = projectRef(backendId, project.id);
    const hint = repositoryHint(project.gitUrl);
    return {
      ref,
      key: projectKey(ref),
      name: boundedText(project.name) || "Untitled project",
      order: project.order,
      ...(project.folder ? { folder: project.folder } : {}),
      ...(hint ? { repositoryHint: hint } : {}),
      ...(project.icon ? { icon: project.icon } : {}),
    };
  });
}

function boundEnvironments(
  backendId: BackendId,
  environments: readonly Environment[],
  activeBuildEnvironmentIds: ReadonlySet<string>,
): Map<string, FederatedEnvironment[]> {
  const byProject = new Map<string, FederatedEnvironment[]>();
  for (const environment of environments) {
    const ref = environmentRef(backendId, environment.id);
    const list = byProject.get(environment.projectId) ?? [];
    list.push({
      ref,
      key: environmentKey(ref),
      projectId: environment.projectId,
      name: environment.name,
      order: environment.order,
      ...(environment.branch ? { branch: environment.branch } : {}),
      status: environment.status,
      activity: environment.agentActivityState ?? "idle",
      ...(activeBuildEnvironmentIds.has(environment.id) ? { buildActive: true as const } : {}),
      ...(environment.agentActivityUpdatedAt
        ? { activityUpdatedAt: environment.agentActivityUpdatedAt }
        : {}),
      ...(environment.lastActivityAt ? { lastActivityAt: environment.lastActivityAt } : {}),
      ...(environment.lastUserInteractionAt
        ? { lastUserInteractionAt: environment.lastUserInteractionAt }
        : {}),
      ...(environment.prState ? { prState: environment.prState } : {}),
      // As a node summary carries it: the "Most recent" order dates a new
      // environment by its creation (`project-recency.ts`).
      ...(environment.createdAt ? { createdAt: environment.createdAt } : {}),
      hasUnreadWork: environment.hasUnreadWork === true,
      ...(environment.environmentType ? { environmentType: environment.environmentType } : {}),
      deleting: environmentHasDeletionTombstone(environment),
      deleteFailure: environmentDeletionFailure(environment) ? NODE_DELETE_FAILURE : null,
      deletingSince:
        !environmentDeletionFailure(environment) &&
        environmentHasDeletionTombstone(environment) &&
        environment.lifecycleOperationStartedAt
          ? environment.lifecycleOperationStartedAt
          : null,
      ...(environmentDeletionStep(environment)
        ? { deletingStep: environmentDeletionStep(environment)! }
        : {}),
      ...(environment.cleanupAfterMergeError ? { deletionRetryable: true as const } : {}),
      isProjectHome: environment.projectHome === true,
    });
    byProject.set(environment.projectId, list);
  }
  return byProject;
}

const BOUND_MACHINE_LOADED = 1;

/**
 * The bound machine's release, from the same command-node read as every
 * other machine's: the command node's own, or the node summary's.
 */
function boundRelease(
  boundId: BackendId | null,
  portalState: Pick<PortalState, "selfId" | "commandRelease"> & {
    boundNode: NodeSummary | null;
  },
): MachineRelease | null {
  if (!boundId) return null;
  if (boundId === portalState.selfId) return portalState.commandRelease;
  const node = portalState.boundNode;
  return node ? (viewFromNodeSummary(node).release ?? null) : null;
}

const selectCommandRelease = (state: PortalState) => state.commandRelease;

/** The bound machine's view; keyed by the environments list, its largest input. */
const boundView = sharedProjection(
  (
    environments: readonly Environment[],
    bound: BoundMachine,
    projects: readonly Project[],
    activeBuildEnvironmentIds: ReadonlySet<string>,
    boundEnvironmentsComplete: boolean,
    release: MachineRelease | null,
  ): MachineView => {
    machineViewBuilds.bound += 1;
    return {
      connectionId: bound.connectionId,
      backendId: bound.backendId,
      name: bound.name,
      colorToken: bound.colorToken,
      bound: true,
      freshness: "current",
      transport: "connected",
      projects: boundProjects(bound.backendId, projects),
      environmentsByProject: boundEnvironments(
        bound.backendId,
        environments,
        activeBuildEnvironmentIds,
      ),
      truncated: false,
      boundEnvironmentsComplete,
      // This window's own stores are its machine's live state.
      loadedAt: BOUND_MACHINE_LOADED,
      ...(release ? { release } : {}),
    };
  },
);

/** The machine this window is bound to, projected from its own full stores. */
export function useBoundMachineView(): MachineView | null {
  const { bound } = useFederationScope();
  const boundId = bound?.backendId ?? null;
  const selfId = usePortalSelfId();
  const commandRelease = usePortalState(selectCommandRelease);
  const boundNode = usePortalNode(boundId);
  const release = boundRelease(boundId, { selfId, commandRelease, boundNode });
  const projects = useProjectStore((state) => state.projects);
  const environments = useEnvironmentStore((state) => state.environments);
  const projectsLoaded = useProjectStore((state) => state.hasLoaded && !state.isLoading);
  const authoritativeProjectIds = useEnvironmentStore((state) => state.authoritativeProjectIds);
  const boundEnvironmentsComplete =
    projectsLoaded && projects.every((project) => authoritativeProjectIds.has(project.id));
  const activeBuildEnvironmentIds = useBuildPipelineStore(
    (state) => state.activeBuildEnvironmentIds,
  );
  if (!bound) return null;
  return boundView(
    environments,
    bound,
    projects,
    activeBuildEnvironmentIds,
    boundEnvironmentsComplete,
    release,
  );
}

/** The window's warm and live node scopes' own rows, by node (plan item 5007). */
function useScopeRows(): ReadonlyMap<BackendId, ScopeRows> {
  const source = scopeRowsSource(useWindowScopeWithFallback());
  return useSyncExternalStore(source.subscribe, source.getSnapshot, source.getSnapshot);
}

/** A node's summary view with the rows of its warm or live scope, when the window holds one. */
const overlaidView = sharedProjection(
  (view: MachineView, node: NodeSummary, rows: ScopeRows): MachineView => {
    machineViewBuilds.overlay += 1;
    return machineViewWithScopeRows(view, node, rows);
  },
);

function remoteView(node: NodeSummary, rows: ScopeRows | undefined) {
  const view = viewFromNodeSummary(node);
  return rows ? overlaidView(view, node, rows) : view;
}

const remoteViews = sharedProjection(
  (
    nodes: readonly NodeSummary[],
    boundId: BackendId | null,
    scopeRows: ReadonlyMap<BackendId, ScopeRows>,
  ): MachineView[] => {
    machineViewBuilds.remote += 1;
    return nodes
      .filter((node) => node.nodeId !== boundId)
      .map((node) => remoteView(node, scopeRows.get(node.nodeId)));
  },
);

/**
 * Every machine but the window's own: its other nodes, from the command
 * node's read model, with the rows of a node whose scope the window holds
 * warm or live taken from that scope's stores (`scope-overlay.ts`).
 */
export function useRemoteMachineViews(): MachineView[] {
  const { bound } = useFederationScope();
  const nodes = usePortalNodes();
  const scopeRows = useScopeRows();
  return remoteViews(nodes, bound?.backendId ?? null, scopeRows);
}

/**
 * One of the window's other machines, as `useRemoteMachineViews` gives it
 * (the same object). It reads that node alone, so another node's change
 * does not re-render it.
 */
export function useRemoteMachineView(nodeId: BackendId | null): MachineView | null {
  const { bound } = useFederationScope();
  const node = usePortalNode(nodeId);
  const source = scopeRowsSource(useWindowScopeWithFallback());
  const getRows = () => (nodeId === null ? undefined : source.getSnapshot().get(nodeId));
  const rows = useSyncExternalStore(source.subscribe, getRows, getRows);
  if (!node || node.nodeId === (bound?.backendId ?? null)) return null;
  return remoteView(node, rows);
}

/**
 * The machine a node scope works on, named the way its rows name it: the
 * window's own machine for the scope of the node the window is bound to, and
 * that other machine's view for any other node's scope. A leaf scope whose
 * machine the window cannot name yet is "another machine", never the window's
 * own: naming the bound machine there would put the wrong host in a
 * destructive confirmation.
 */
export function useNodeScopeMachine(
  scope: Pick<NodeScope, "role" | "nodeId">,
): { name: string; colorToken: string } | null {
  const { bound, boundMachine } = useFederationScope();
  const own = scope.role === "command" || scope.nodeId === (bound?.backendId ?? null);
  const remote = useRemoteMachineView(own ? null : scope.nodeId);
  if (own) return boundMachine;
  if (remote) return { name: remote.name, colorToken: remote.colorToken };
  return { name: "another machine", colorToken: FALLBACK_MACHINE_COLOR };
}

const orderedViews = sharedProjection(
  (
    remote: readonly MachineView[],
    bound: MachineView | null,
    layout: Pick<PortalLayout, "machineOrder">,
    nodes: readonly NodeSummary[],
    selfId: BackendId | null,
  ): MachineView[] => {
    machineViewBuilds.ordered += 1;
    const machines = registryOrder(bound ? [bound, ...remote] : remote, [
      ...(selfId ? [selfId] : []),
      ...nodes.map((node) => node.nodeId),
    ]);
    return orderMachines(machines, layout, selfId);
  },
);

/**
 * All machines, in the order the command node keeps for the sidebar: its own
 * first and the rest in its registry order until the user moves them. Which
 * machine the window works on never changes the order. Without machine tiles
 * only the bound machine and those contributing projects are needed.
 */
export function useMachineViews({ projectsOnly = false } = {}): MachineView[] {
  const bound = useBoundMachineView();
  const boundId = bound?.backendId ?? null;
  const scopeRows = useScopeRows();
  const nodes = usePortalState(
    useShallow((state: PortalState) => {
      if (!projectsOnly || !boundId) return state.nodes;
      return state.nodes.filter((node) => {
        if (node.nodeId === boundId) return true;
        const rows = scopeRows.get(node.nodeId);
        // Warm and live scopes can add or remove a machine's last project
        // before its summary catches up.
        return (rows ? remoteView(node, rows).projects : node.projects).length > 0;
      });
    }),
  );
  const remote = remoteViews(nodes, boundId, scopeRows);
  const selfId = usePortalSelfId();
  const layout = usePortalLayout();
  return orderedViews(remote, bound, layout, nodes, selfId);
}

export function useMachineView(connectionId: string | null): MachineView | null {
  const machines = useMachineViews();
  return machines.find((machine) => machine.connectionId === connectionId) ?? null;
}
