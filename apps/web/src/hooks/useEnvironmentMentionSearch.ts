import { useMemo } from "react";
import { useShallow } from "zustand/react/shallow";
import {
  mentionableEnvironments,
  remoteEnvironmentMentions,
  withEnvironmentMentions,
  type EnvironmentMentionScope,
} from "@/lib/chat/environment-mentions";
import { useEnvironmentStore } from "@/stores/environmentStore";
import { repositoryHint, type NodeSummary } from "@orkestrator/protocol/node-summaries";
import { useMachineViewStore } from "@/stores/machineViewStore";
import { usePortalLayout } from "@/lib/portal/portal-layout";
import { homeMentionSearch } from "@/lib/chat/home-mentions";
import { useFederationScope, usePortalState } from "@/components/federation/FederationProvider";
import { useNodeScope } from "@/lib/node-scope/providers";
import { useProjectStore } from "@/stores/projectStore";
import type { FileCandidate } from "@/types";

const NO_REMOTE_NODES: NodeSummary[] = [];

/**
 * Project composers match their own environments ahead of files. Only the open
 * home menu observes the full project and environment lists and machine filter.
 */
export function useEnvironmentMentionSearch(
  searchFiles: (query: string, limit?: number) => FileCandidate[],
  scope: EnvironmentMentionScope,
): (query: string, limit?: number) => FileCandidate[] {
  const { projectId, excludeEnvironmentId, includeRemote } = scope;
  const { nodeId, role } = useNodeScope();
  const home = scope.homeDirectory === true && role === "command";
  const federation = useFederationScope();
  const bound = home ? federation.bound : null;
  const layout = usePortalLayout(home);
  const filter = useMachineViewStore((state) => (home ? state.machineFilter : undefined));
  const projects = useProjectStore((state) => (home ? state.projects : undefined));
  const environments = useEnvironmentStore((state) => (home ? state.environments : undefined));
  const deleting = useEnvironmentStore((state) => (home ? state.deletingEnvironments : undefined));
  const repository = useProjectStore((state) =>
    includeRemote && role === "command"
      ? repositoryHint(state.projects.find((project) => project.id === projectId)?.gitUrl)
      : undefined,
  );
  const nodes = usePortalState((state) => (home || repository ? state.nodes : NO_REMOTE_NODES));
  const remoteTargets = useMemo(
    () => remoteEnvironmentMentions(nodes, nodeId, repository),
    [nodes, nodeId, repository],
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
    if (bound && projects && environments && deleting && filter) {
      return homeMentionSearch(
        searchFiles,
        layout,
        bound.backendId,
        bound.name,
        nodes,
        filter,
        projects,
        environments,
        deleting,
      );
    }
    const unpacked = [];
    for (let index = 0; index + 2 < targets.length; index += 3) {
      const branch = targets[index + 2]!;
      unpacked.push({
        id: targets[index]!,
        name: targets[index + 1]!,
        ...(branch ? { branch } : {}),
      });
    }
    return withEnvironmentMentions(searchFiles, [...unpacked, ...remoteTargets]);
  }, [
    searchFiles,
    targets,
    remoteTargets,
    bound,
    layout,
    nodes,
    filter,
    projects,
    environments,
    deleting,
  ]);
}
