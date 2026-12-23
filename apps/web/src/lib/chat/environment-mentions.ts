/**
 * `@` mentions of projects, environments and machines.
 *
 * The composer's `@` menu lists environments above files. Picking one inserts
 * `@name` like a file, but the mention carries the environment's id, and
 * sending turns it into a plain-text reference the agent can act on (a
 * coordinator's tools take the id). A file becomes a Markdown link instead
 * (`serializeMentionsForLLM`).
 */
import {
  formatDirectoryReference,
  formatProjectEnvironmentReference,
} from "@orkestrator/protocol/mention-references";
import {
  environmentHasDeletionTombstone,
  type NodeSummary,
} from "@orkestrator/protocol/node-summaries";
import type {
  Environment,
  EnvironmentMentionTarget,
  FileCandidate,
  FileMention,
  MachineMentionTarget,
  ProjectMentionTarget,
} from "@/types";

/** Maximum number of results for project-scoped environment searches. */
export const MAX_ENVIRONMENT_MENTION_RESULTS = 8;

export interface EnvironmentMentionScope {
  /** The project whose environments are offered outside the home directory. */
  projectId: string | undefined;
  /** The tab's own environment, which is not offered. */
  excludeEnvironmentId?: string | undefined;
  /** Coordinators on the command node can address same-repository workers elsewhere. */
  includeRemote?: boolean;
  /** Search across visible projects in the main home conversation. */
  homeDirectory?: boolean;
}

type MentionableEnvironment = Pick<
  Environment,
  "id" | "projectId" | "name" | "branch" | "deletionRequestedAt" | "lifecycleOperation"
>;

/** The environments of `scope.projectId` that can be mentioned, in sidebar order. */
export function mentionableEnvironments(
  environments: readonly MentionableEnvironment[],
  scope: EnvironmentMentionScope,
  deleting?: ReadonlySet<string>,
): EnvironmentMentionTarget[] {
  const { projectId, excludeEnvironmentId } = scope;
  if (!projectId) return [];
  const targets: EnvironmentMentionTarget[] = [];
  for (const environment of environments) {
    if (environment.projectId !== projectId) continue;
    if (environment.id === excludeEnvironmentId) continue;
    if (deleting?.has(environment.id) || environmentHasDeletionTombstone(environment)) continue;
    const name = environment.name.trim();
    if (!name) continue;
    targets.push({
      id: environment.id,
      name,
      ...(environment.branch ? { branch: environment.branch } : {}),
    });
  }
  return targets;
}

/** Use the same repository hint and project match as the coordinator's node tools. */
export function remoteEnvironmentMentions(
  nodes: readonly NodeSummary[],
  ownNodeId: string,
  repository: string | undefined,
): EnvironmentMentionTarget[] {
  if (!repository) return [];
  const targets: EnvironmentMentionTarget[] = [];
  for (const node of nodes) {
    if (!node.available || node.nodeId === ownNodeId) continue;
    const project = node.projects.find((candidate) => candidate.repositoryHint === repository);
    if (!project) continue;
    for (const environment of node.environments) {
      if (
        environment.projectId !== project.ref.projectId ||
        environment.deleting ||
        environment.isProjectHome
      )
        continue;
      const name = environment.name.trim();
      if (!name) continue;
      targets.push({
        id: environment.ref.environmentId,
        name,
        nodeId: node.nodeId,
        nodeName: node.view.displayName,
        ...(environment.branch ? { branch: environment.branch } : {}),
      });
    }
  }
  return targets;
}

/** How well a name matches a lower-case query: 0 exact, 1 prefix, 2 substring, -1 not at all. */
export function mentionNameRank(name: string, needle: string): number {
  const value = name.toLowerCase();
  if (value === needle) return 0;
  if (value.startsWith(needle)) return 1;
  return value.includes(needle) ? 2 : -1;
}

/**
 * The environments matching what follows `@`: exact name first, then a name prefix, then a name
 * containing the query, then a branch containing it. An empty query keeps
 * sidebar order.
 */
export function searchEnvironmentMentions(
  targets: readonly EnvironmentMentionTarget[],
  query: string,
  limit = MAX_ENVIRONMENT_MENTION_RESULTS,
): EnvironmentMentionTarget[] {
  if (limit <= 0) return [];
  const needle = query.trim().toLowerCase();
  if (!needle) return targets.slice(0, limit);
  const ranked: Array<{ target: EnvironmentMentionTarget; rank: number; index: number }> = [];
  targets.forEach((target, index) => {
    const nameRank = mentionNameRank(target.name, needle);
    const rank =
      nameRank >= 0
        ? nameRank
        : target.branch?.toLowerCase().includes(needle)
          ? 3
          : target.project &&
              (target.project.name.toLowerCase().includes(needle) ||
                target.nodeName?.toLowerCase().includes(needle))
            ? 4
            : -1;
    if (rank >= 0) ranked.push({ target, rank, index });
  });
  ranked.sort((a, b) => a.rank - b.rank || a.index - b.index);
  return ranked.slice(0, limit).map(({ target }) => target);
}

/** A menu row for an environment. */
export function environmentMentionCandidate(target: EnvironmentMentionTarget): FileCandidate {
  return { filename: target.name, relativePath: "", environment: target };
}

/**
 * A search that lists matching environments ahead of `searchFiles`' results,
 * so the `@` menu, its keyboard navigation and selection need no second list.
 */
export function withEnvironmentMentions(
  searchFiles: (query: string, limit?: number) => FileCandidate[],
  targets: readonly EnvironmentMentionTarget[],
): (query: string, limit?: number) => FileCandidate[] {
  if (targets.length === 0) return searchFiles;
  return (query, limit) => [
    ...searchEnvironmentMentions(targets, query).map(environmentMentionCandidate),
    ...searchFiles(query, limit),
  ];
}

/**
 * What the agent reads for an environment mention: its name, marked as an
 * Orkestrator environment, with the id its tools take and the branch. Plain
 * text, so no transcript renderer mistakes it for a file link.
 *
 * A home mention's names (environment, project and machine) may come from
 * another node and are refreshed when the message is sent. They are free text,
 * so they travel only in one JSON value the model reads as data, apart from
 * the identity it resolves by (`formatDirectoryReference`).
 *
 * The user's own bubble shows only `@name`: every display folds the reference
 * back (`foldMentionReferences` in `@orkestrator/protocol/mention-references`).
 */
export function describeEnvironmentMention(target: EnvironmentMentionTarget): string {
  if (target.project) {
    return formatDirectoryReference(
      "environment",
      {
        projectKey: target.project.key,
        environmentId: target.id,
        ...(target.nodeId ? { nodeId: target.nodeId } : {}),
        ...(target.branch ? { branch: target.branch } : {}),
      },
      {
        name: target.name,
        project: target.project.name,
        ...(target.nodeName ? { machine: target.nodeName } : {}),
      },
      target.status,
    );
  }
  return formatProjectEnvironmentReference(target);
}

const MENTION_STATUSES = new Set(["unconfirmed", "outside-view"]);

function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === "string";
}

/** Whether a mention names an environment rather than a file. */
export function isEnvironmentMention(
  mention: Pick<FileMention, "environment">,
): mention is FileMention & { environment: EnvironmentMentionTarget } {
  // Restored drafts are JSON from storage: check the shape, not just presence.
  const environment = mention.environment;
  return (
    typeof environment === "object" &&
    environment !== null &&
    typeof environment.id === "string" &&
    environment.id.length > 0 &&
    typeof environment.name === "string" &&
    isOptionalString(environment.branch) &&
    isOptionalString(environment.nodeId) &&
    isOptionalString(environment.nodeName) &&
    isOptionalString(environment.hint) &&
    (environment.status === undefined || MENTION_STATUSES.has(environment.status)) &&
    (environment.project === undefined ||
      (isProjectIdentity(environment.project) && !!environment.nodeId))
  );
}

function isProjectIdentity(value: unknown): value is { key: string; name: string } {
  return (
    typeof value === "object" &&
    value !== null &&
    "key" in value &&
    typeof value.key === "string" &&
    !!value.key &&
    "name" in value &&
    typeof value.name === "string" &&
    !!value.name
  );
}

export function isProjectMention(
  mention: Pick<FileMention, "project">,
): mention is FileMention & { project: ProjectMentionTarget } {
  const { project } = mention;
  return (
    isProjectIdentity(project) &&
    Array.isArray(project.machines) &&
    project.machines.length > 0 &&
    project.machines.every(
      (machine) =>
        typeof machine?.name === "string" && typeof machine.nodeId === "string" && !!machine.nodeId,
    ) &&
    isOptionalString(project.hint) &&
    (project.status === undefined || project.status === "outside-view")
  );
}

export function describeProjectMention(target: ProjectMentionTarget): string {
  return formatDirectoryReference(
    "project",
    { projectKey: target.key, nodeIds: target.machines.map((machine) => machine.nodeId) },
    { name: target.name, machines: target.machines.map((machine) => machine.name) },
    target.status,
  );
}

export function isMachineMention(
  mention: Pick<FileMention, "machine">,
): mention is FileMention & { machine: MachineMentionTarget } {
  const { machine } = mention;
  return (
    typeof machine === "object" &&
    machine !== null &&
    typeof machine.nodeId === "string" &&
    !!machine.nodeId &&
    typeof machine.name === "string" &&
    !!machine.name &&
    isOptionalString(machine.hint) &&
    (machine.status === undefined || machine.status === "outside-view")
  );
}

/** The machine's node ID, which coordinator tools take, apart from its untrusted name. */
export function describeMachineMention(target: MachineMentionTarget): string {
  return formatDirectoryReference(
    "machine",
    { nodeId: target.nodeId },
    { name: target.name },
    target.status,
  );
}

/** Whether a mention names something in Orkestrator rather than a workspace file. */
export function isNamedMention(mention: FileMention): boolean {
  return isProjectMention(mention) || isEnvironmentMention(mention) || isMachineMention(mention);
}

/** Whether a mention names a project, environment or machine the home directory can refresh. */
export function isDirectoryMention(mention: FileMention): boolean {
  return (
    isProjectMention(mention) ||
    isMachineMention(mention) ||
    (isEnvironmentMention(mention) && !!mention.environment.project)
  );
}

/** A stable identity for a menu row, so a highlighted row survives a live list update. */
export function mentionCandidateKey(file: FileCandidate): string {
  if (file.project) return `project:${file.project.key}`;
  if (file.machine) return `machine:${file.machine.nodeId}`;
  if (file.environment)
    return `environment:${file.environment.nodeId ?? ""}:${file.environment.id}`;
  return `file:${file.relativePath}`;
}

/** What a menu row shows under a directory entry's name. */
export function directoryMentionDetail(target: {
  project?: ProjectMentionTarget | undefined;
  environment?: EnvironmentMentionTarget | undefined;
  machine?: MachineMentionTarget | undefined;
}): string | undefined {
  const { project, environment, machine } = target;
  if (machine) return machine.hint;
  if (project)
    return [project.machines.map((machine) => machine.name).join(", "), project.hint]
      .filter(Boolean)
      .join(" · ");
  if (!environment?.project) return undefined;
  return [
    environment.project.name,
    environment.nodeName,
    environment.branch,
    environment.hint,
    environment.status === "unconfirmed" ? "last known" : undefined,
  ]
    .filter(Boolean)
    .join(" · ");
}

export function mentionLabel(target: {
  project?: ProjectMentionTarget | undefined;
  environment?: EnvironmentMentionTarget | undefined;
  machine?: MachineMentionTarget | undefined;
}): string | undefined {
  const { project, environment, machine } = target;
  if (machine) return `Machine ${machine.name}${machine.hint ? ` (${machine.hint})` : ""}`;
  if (project) {
    const hint = project.hint ? ` (${project.hint})` : "";
    return `Project ${project.name} on ${project.machines.map((machine) => machine.name).join(", ")}${hint}`;
  }
  if (environment) {
    const location = environment.project ? ` in ${environment.project.name}` : "";
    const owner = environment.nodeName ? ` on ${environment.nodeName}` : "";
    // Home rows show no separate detail, so the label carries what tells them apart.
    const extra = [
      environment.project && environment.branch ? `branch ${environment.branch}` : undefined,
      environment.hint,
      environment.status === "unconfirmed" ? "last known" : undefined,
    ].filter(Boolean);
    return `Environment ${environment.name}${location}${owner}${extra.length ? ` (${extra.join(", ")})` : ""}`;
  }
  return undefined;
}
