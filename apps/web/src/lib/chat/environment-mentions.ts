/**
 * `@` mentions of the current project's environments.
 *
 * The composer's `@` menu lists environments above files. Picking one inserts
 * `@name` like a file, but the mention carries the environment's id, and
 * sending turns it into a plain-text reference the agent can act on (a
 * coordinator's tools take the id). A file becomes a Markdown link instead
 * (`serializeMentionsForLLM`).
 */
import {
  environmentHasDeletionTombstone,
  type NodeSummary,
} from "@orkestrator/protocol/node-summaries";
import type { Environment, EnvironmentMentionTarget, FileCandidate, FileMention } from "@/types";

/** Most environments the menu shows above the files. */
export const MAX_ENVIRONMENT_MENTION_RESULTS = 8;

export interface EnvironmentMentionScope {
  /** The project whose environments are offered; none offers nothing. */
  projectId: string | undefined;
  /** The tab's own environment, which is not offered. */
  excludeEnvironmentId?: string | undefined;
  /** Coordinators on the command node can address same-repository workers elsewhere. */
  includeRemote?: boolean;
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
    const name = target.name.toLowerCase();
    const rank =
      name === needle
        ? 0
        : name.startsWith(needle)
          ? 1
          : name.includes(needle)
            ? 2
            : target.branch?.toLowerCase().includes(needle)
              ? 3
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
 * What the agent reads for an environment mention: the name the user typed,
 * marked as an Orkestrator environment, with the id its tools take and the
 * branch. Plain text, so no transcript renderer mistakes it for a file link.
 */
export function describeEnvironmentMention(target: EnvironmentMentionTarget): string {
  const details = [`environment id: ${target.id}`];
  if (target.nodeId) details.push(`node id: ${target.nodeId}`);
  if (target.branch) details.push(`branch: ${target.branch}`);
  return `@${target.name} (Orkestrator environment in this project; ${details.join("; ")})`;
}

/** Whether a mention names an environment rather than a file. */
export function isEnvironmentMention(
  mention: Pick<FileMention, "environment">,
): mention is FileMention & { environment: EnvironmentMentionTarget } {
  // Restored drafts are JSON from storage: check the shape, not just presence.
  const environment = mention.environment as Partial<EnvironmentMentionTarget> | undefined;
  return (
    typeof environment === "object" &&
    environment !== null &&
    typeof environment.id === "string" &&
    environment.id.length > 0 &&
    typeof environment.name === "string" &&
    (environment.branch === undefined || typeof environment.branch === "string") &&
    (environment.nodeId === undefined || typeof environment.nodeId === "string") &&
    (environment.nodeName === undefined || typeof environment.nodeName === "string")
  );
}
