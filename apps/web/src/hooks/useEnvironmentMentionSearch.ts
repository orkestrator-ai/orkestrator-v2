import { useMemo } from "react";
import { useShallow } from "zustand/react/shallow";
import {
  environmentMentionCandidate,
  mentionableEnvironments,
  remoteEnvironmentMentions,
  searchEnvironmentMentions,
  withEnvironmentMentions,
  type EnvironmentMentionScope,
} from "@/lib/chat/environment-mentions";
import { useEnvironmentStore } from "@/stores/environmentStore";
import { repositoryHint, type NodeSummary } from "@orkestrator/protocol/node-summaries";
import { homeMentionSearch } from "@/lib/chat/home-mentions";
import { machineMentions, placeMachineMentions } from "@/lib/chat/machine-mentions";
import { useFederationScope, usePortalState } from "@/components/federation/FederationProvider";
import { useNodeScope } from "@/lib/node-scope/providers";
import { useProjectStore } from "@/stores/projectStore";
import type { FileCandidate } from "@/types";
import { useHomeMentionDirectory } from "./useHomeMentionDirectory";

const NO_REMOTE_NODES: NodeSummary[] = [];

/**
 * Project composers match their own environments ahead of files, and a
 * coordinator on the command node also matches machines. Only the open home
 * menu observes the full project and environment lists and machine filter.
 */
export function useEnvironmentMentionSearch(
  searchFiles: (query: string, limit?: number) => FileCandidate[],
  scope: EnvironmentMentionScope,
): (query: string, limit?: number) => FileCandidate[] {
  const { projectId, excludeEnvironmentId, includeRemote } = scope;
  const { nodeId, role } = useNodeScope();
  const directory = useHomeMentionDirectory(scope.homeDirectory === true);
  const { bound } = useFederationScope();
  // A home conversation has no project of its own, so it takes no nodes here.
  const coordinatesProject = useProjectStore(
    (state) =>
      includeRemote === true &&
      role === "command" &&
      state.projects.some((project) => project.id === projectId),
  );
  const repository = useProjectStore((state) =>
    coordinatesProject
      ? repositoryHint(state.projects.find((project) => project.id === projectId)?.gitUrl)
      : undefined,
  );
  const nodes = usePortalState((state) => (coordinatesProject ? state.nodes : NO_REMOTE_NODES));
  const remoteTargets = useMemo(
    () => remoteEnvironmentMentions(nodes, nodeId, repository),
    [nodes, nodeId, repository],
  );
  const machines = useMemo(
    () =>
      bound && nodes.length > 0
        ? machineMentions(nodes, { nodeId: bound.backendId, name: bound.name })
        : [],
    [bound, nodes],
  );
  const targets = useEnvironmentStore(
    useShallow((state) =>
      // Flattened so `useShallow` compares strings, not fresh objects.
      mentionableEnvironments(
        state.environments,
        { projectId, excludeEnvironmentId },
        state.deletingEnvironments,
      ).flatMap((target) => [target.id, target.name, target.branch ?? ""]),
    ),
  );
  return useMemo(() => {
    if (directory) return homeMentionSearch(searchFiles, directory);
    const unpacked = [];
    for (let index = 0; index + 2 < targets.length; index += 3) {
      const branch = targets[index + 2]!;
      unpacked.push({
        id: targets[index]!,
        name: targets[index + 1]!,
        ...(branch ? { branch } : {}),
      });
    }
    const environments = [...unpacked, ...remoteTargets];
    if (machines.length === 0) return withEnvironmentMentions(searchFiles, environments);
    return (query, limit) => [
      ...placeMachineMentions(
        searchEnvironmentMentions(environments, query).map(environmentMentionCandidate),
        machines,
        query,
      ),
      ...searchFiles(query, limit),
    ];
  }, [searchFiles, targets, remoteTargets, machines, directory]);
}
