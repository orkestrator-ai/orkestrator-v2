import { projectKey, type BackendId } from "@orkestrator/protocol/federation";
import {
  environmentHasDeletionTombstone,
  type NodeSummary,
} from "@orkestrator/protocol/node-summaries";
import { homeDirectory, type PortalLayout } from "@orkestrator/protocol/portal-layout";
import type {
  Environment,
  EnvironmentMentionTarget,
  FileCandidate,
  Project,
  ProjectMentionTarget,
} from "@/types";
import { environmentMentionCandidate, searchEnvironmentMentions } from "./environment-mentions";

/** The same directory keys, visible copies and machine selection as list_visible_projects. */
export function homeMentionSearch(
  searchFiles: (query: string, limit?: number) => FileCandidate[],
  layout: PortalLayout,
  selfId: BackendId,
  displayName: string,
  nodes: NodeSummary[],
  filter: readonly string[],
  projects: readonly Project[],
  environments: readonly Environment[],
  deleting: ReadonlySet<string>,
) {
  const directory = homeDirectory(layout, { selfId, nodes }, projects, { displayName }, filter);
  const byCopy = new Map<string, { key: string; name: string }>();
  const groups = directory.map(({ project: { key, label }, copies }) => {
    const identity = { key, name: label };
    const machines = new Map<BackendId, string>();
    for (const { project, machine } of copies) {
      byCopy.set(project.key, identity);
      machines.set(project.ref.backendId, machine);
    }
    const project: ProjectMentionTarget = {
      ...identity,
      machines: Array.from(machines, ([nodeId, name]) => ({ nodeId, name })),
    };
    return {
      project,
      terms: [key, label, ...machines.values(), ...copies.map((copy) => copy.project.name)].map(
        (term) => term.toLowerCase(),
      ),
    };
  });

  const targets: EnvironmentMentionTarget[] = [];
  function add(
    nodeId: BackendId,
    nodeName: string,
    id: string,
    row: { projectId: string; name: string; branch?: string | undefined },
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
    });
  }
  for (const row of environments) {
    if (row.projectHome || deleting.has(row.id) || environmentHasDeletionTombstone(row)) continue;
    add(selfId, displayName, row.id, row);
  }
  for (const node of nodes) {
    for (const row of node.environments) {
      if (row.isProjectHome || row.deleting) continue;
      add(node.nodeId, node.view.displayName, row.ref.environmentId, row);
    }
  }

  return (query: string, limit?: number): FileCandidate[] => {
    const needle = query.trim().toLowerCase();
    return [
      ...groups
        .filter(({ terms }) => terms.some((term) => term.includes(needle)))
        .map(({ project }) => ({ filename: project.name, relativePath: "", project })),
      ...searchEnvironmentMentions(targets, query, targets.length).map(environmentMentionCandidate),
      ...searchFiles(query, limit),
    ];
  };
}
