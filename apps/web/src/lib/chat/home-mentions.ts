import { projectKey, type BackendId } from "@orkestrator/protocol/federation";
import {
  environmentHasDeletionTombstone,
  type NodeSummary,
} from "@orkestrator/protocol/node-summaries";
import {
  homeDirectory,
  machineOrder,
  shownMachineIds,
  type PortalLayout,
} from "@orkestrator/protocol/portal-layout";
import type {
  Environment,
  EnvironmentMentionTarget,
  FileCandidate,
  FileMention,
  MachineMentionTarget,
  Project,
  ProjectMentionTarget,
} from "@/types";
import {
  environmentMentionCandidate,
  isEnvironmentMention,
  isMachineMention,
  isProjectMention,
  mentionNameRank,
  searchEnvironmentMentions,
} from "./environment-mentions";
import { machineMentions, placeMachineMentions } from "./machine-mentions";

/**
 * Rows of each directory section the menu shows for one query. A broad query
 * on a large fleet would otherwise render every project and worker on each
 * keystroke; a narrower query reaches the rest.
 */
export const MAX_HOME_PROJECT_RESULTS = 20;
export const MAX_HOME_ENVIRONMENT_RESULTS = 20;

interface HomeProjectEntry {
  project: ProjectMentionTarget;
  label: string;
  /** Lower-case names searched by substring: label, machines, copy names, repository hints. */
  terms: string[];
}

/** The visible projects and their workers, as the home coordinator's directory lists them. */
export interface HomeMentionDirectory {
  projects: HomeProjectEntry[];
  environments: EnvironmentMentionTarget[];
  /** The connected machines the filter shows, this one included. */
  machines: MachineMentionTarget[];
  /** Whether other machines are registered; alone, this one is not worth offering. */
  multiMachine: boolean;
}

export interface HomeMentionDirectoryInput {
  layout: PortalLayout;
  selfId: BackendId;
  displayName: string;
  nodes: readonly NodeSummary[];
  filter: readonly string[];
  projects: readonly Project[];
  environments: readonly Environment[];
  deleting: ReadonlySet<string>;
}

/** The same directory keys, visible copies and machine selection as list_visible_projects. */
export function buildHomeMentionDirectory({
  layout,
  selfId,
  displayName,
  nodes,
  filter,
  projects,
  environments,
  deleting,
}: HomeMentionDirectoryInput): HomeMentionDirectory {
  const directory = homeDirectory(
    layout,
    { selfId, nodes: nodes as NodeSummary[] },
    projects,
    { displayName },
    filter,
  );
  const byCopy = new Map<string, { key: string; name: string }>();
  const entries = directory.map(({ project: { key, label, coordinator }, copies }) => {
    const identity = { key, name: label };
    const machines = new Map<BackendId, string>();
    const repositories = new Set<string>();
    for (const { project, machine } of copies) {
      byCopy.set(project.key, identity);
      machines.set(project.ref.backendId, machine);
      const repository = project.repositoryHint ?? project.pathName;
      if (repository) repositories.add(repository);
    }
    const project: ProjectMentionTarget = {
      ...identity,
      machines: Array.from(machines, ([nodeId, name]) => ({ nodeId, name })),
    };
    return {
      project,
      label,
      repositories: Array.from(repositories),
      projectId: coordinator.projectId,
      terms: [
        label,
        ...machines.values(),
        ...copies.map((copy) => copy.project.name),
        ...repositories,
      ].map((term) => term.toLowerCase()),
    };
  });
  // Two entries that would read the same get the repository and project id.
  const projectRows = new Map<string, typeof entries>();
  for (const entry of entries) {
    const shown = `${entry.label}\u0000${entry.project.machines.map((machine) => machine.name).join("\u0000")}`;
    projectRows.set(shown, [...(projectRows.get(shown) ?? []), entry]);
  }
  for (const same of projectRows.values()) {
    if (same.length < 2) continue;
    for (const entry of same) {
      entry.project.hint = [entry.repositories[0], `project ${entry.projectId}`]
        .filter(Boolean)
        .join(" · ");
    }
  }

  const targets: EnvironmentMentionTarget[] = [];
  function add(
    nodeId: BackendId,
    nodeName: string,
    id: string,
    row: { projectId: string; name: string; branch?: string | undefined },
    unconfirmed = false,
  ) {
    const project = byCopy.get(projectKey({ backendId: nodeId, projectId: row.projectId }));
    const name = row.name.trim();
    if (!project || !name) return;
    targets.push({
      id,
      name,
      nodeId,
      nodeName,
      project,
      ...(row.branch ? { branch: row.branch } : {}),
      ...(unconfirmed ? { status: "unconfirmed" as const } : {}),
    });
  }
  for (const row of environments) {
    if (row.projectHome || deleting.has(row.id) || environmentHasDeletionTombstone(row)) continue;
    add(selfId, displayName, row.id, row);
  }
  for (const node of nodes) {
    // A "degraded" summary kept the previous environment rows after a failed
    // read (its projects are current). Offer them, marked as last known.
    const unconfirmed = node.freshness !== "current";
    for (const row of node.environments) {
      if (row.isProjectHome || row.deleting) continue;
      add(node.nodeId, node.view.displayName, row.ref.environmentId, row, unconfirmed);
    }
  }
  const environmentRows = new Map<string, EnvironmentMentionTarget[]>();
  for (const target of targets) {
    const shown = [target.name, target.project!.name, target.nodeName, target.branch ?? ""].join(
      "\u0000",
    );
    environmentRows.set(shown, [...(environmentRows.get(shown) ?? []), target]);
  }
  for (const same of environmentRows.values()) {
    if (same.length < 2) continue;
    for (const target of same) target.hint = `id ${target.id.slice(0, 8)}`;
  }

  return {
    projects: entries.map(({ project, label, terms }) => ({ project, label, terms })),
    environments: targets,
    machines: visibleMachines(layout, selfId, displayName, nodes, filter),
    multiMachine: nodes.length > 0,
  };
}

/** The connected machines the filter shows, in the sidebar's machine order. */
function visibleMachines(
  layout: PortalLayout,
  selfId: BackendId,
  displayName: string,
  nodes: readonly NodeSummary[],
  filter: readonly string[],
): MachineMentionTarget[] {
  const known = [selfId, ...nodes.map((node) => node.nodeId)].map((id) => ({ connectionId: id }));
  // Every known machine counts here, so filtering to an offline one shows
  // nothing, as for its projects, rather than falling back to all of them.
  const shown = shownMachineIds(known, filter);
  const machines = machineMentions(nodes, { nodeId: selfId, name: displayName }).filter((machine) =>
    shown.has(machine.nodeId),
  );
  const position = new Map(
    machineOrder(known, layout, selfId).map((id, index) => [id, index] as const),
  );
  return machines.sort((a, b) => position.get(a.nodeId)! - position.get(b.nodeId)!);
}

/**
 * Projects matching what follows `@`: an exact directory key or name first,
 * then a name prefix, a name substring, then a machine, copy or repository
 * match. The opaque key is never matched by substring: an ungrouped
 * project's key contains the word "project".
 */
export function searchHomeProjects(
  projects: readonly HomeProjectEntry[],
  query: string,
  limit = MAX_HOME_PROJECT_RESULTS,
): ProjectMentionTarget[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return projects.slice(0, limit).map(({ project }) => project);
  const ranked: Array<{ project: ProjectMentionTarget; rank: number; index: number }> = [];
  projects.forEach(({ project, label, terms }, index) => {
    const nameRank = mentionNameRank(label, needle);
    const rank =
      project.key.toLowerCase() === needle
        ? 0
        : nameRank >= 0
          ? nameRank
          : terms.some((term) => term.includes(needle))
            ? 3
            : -1;
    if (rank >= 0) ranked.push({ project, rank, index });
  });
  ranked.sort((a, b) => a.rank - b.rank || a.index - b.index);
  return ranked.slice(0, limit).map(({ project }) => project);
}

/**
 * Matching projects, workers and machines, then `searchFiles`' results, in one
 * keyboard list. Machines whose names match best come first
 * (`placeMachineMentions`).
 */
export function homeMentionSearch(
  searchFiles: (query: string, limit?: number) => FileCandidate[],
  directory: HomeMentionDirectory,
) {
  return (query: string, limit?: number): FileCandidate[] => [
    ...placeMachineMentions(
      [
        ...searchHomeProjects(directory.projects, query).map((project) => ({
          filename: project.name,
          relativePath: "",
          project,
        })),
        ...searchEnvironmentMentions(
          directory.environments,
          query,
          MAX_HOME_ENVIRONMENT_RESULTS,
        ).map(environmentMentionCandidate),
      ],
      directory.multiMachine ? directory.machines : [],
      query,
    ),
    ...searchFiles(query, limit),
  ];
}

/**
 * The draft's directory mentions as the current directory has them. A chip
 * keeps what was true when it was picked; a send uses the current machines,
 * branch and freshness, and marks a target the machine view no longer shows
 * so the prompt never names machines the turn cannot reach.
 */
export function refreshHomeMentions(
  mentions: FileMention[],
  directory: HomeMentionDirectory,
): FileMention[] {
  return mentions.map((mention) => {
    if (isProjectMention(mention)) {
      const current = directory.projects.find(({ project }) => project.key === mention.project.key);
      return {
        ...mention,
        project: current ? current.project : { ...mention.project, status: "outside-view" },
      };
    }
    if (isMachineMention(mention)) {
      const { nodeId } = mention.machine;
      const current = directory.machines.find((machine) => machine.nodeId === nodeId);
      return { ...mention, machine: current ?? { ...mention.machine, status: "outside-view" } };
    }
    if (isEnvironmentMention(mention) && mention.environment.project) {
      const { id, nodeId } = mention.environment;
      const current = directory.environments.find(
        (target) => target.id === id && target.nodeId === nodeId,
      );
      return {
        ...mention,
        environment: current ?? { ...mention.environment, status: "outside-view" },
      };
    }
    return mention;
  });
}
