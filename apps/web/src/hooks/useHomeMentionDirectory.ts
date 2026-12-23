import { useMemo } from "react";
import { useMachineViewStore } from "@/stores/machineViewStore";
import { usePortalLayout } from "@/lib/portal/portal-layout";
import {
  buildHomeMentionDirectory,
  refreshHomeMentions,
  type HomeMentionDirectory,
} from "@/lib/chat/home-mentions";
import { serializeMentionsForLLM } from "./useFileMentions";
import { useFederationScope, usePortalState } from "@/components/federation/FederationProvider";
import { useNodeScope } from "@/lib/node-scope/providers";
import { useEnvironmentStore } from "@/stores/environmentStore";
import { useProjectStore } from "@/stores/projectStore";
import type { NodeSummary } from "@orkestrator/protocol/node-summaries";

const NO_NODES: NodeSummary[] = [];

/**
 * The home coordinator's directory of visible projects, workers and machines, built
 * from the stores and portal summaries the window already holds. Nothing is
 * observed while `enabled` is false, on a node other than the command node,
 * or before the federation scope knows this machine: the answer is `null`.
 */
export function useHomeMentionDirectory(enabled: boolean): HomeMentionDirectory | null {
  const { role } = useNodeScope();
  const home = enabled && role === "command";
  const federation = useFederationScope();
  const bound = home ? federation.bound : null;
  const layout = usePortalLayout(home);
  const filter = useMachineViewStore((state) => (home ? state.machineFilter : undefined));
  const projects = useProjectStore((state) => (home ? state.projects : undefined));
  const environments = useEnvironmentStore((state) => (home ? state.environments : undefined));
  const deleting = useEnvironmentStore((state) => (home ? state.deletingEnvironments : undefined));
  const nodes = usePortalState((state) => (home ? state.nodes : NO_NODES));
  return useMemo(
    () =>
      bound && projects && environments && deleting && filter
        ? buildHomeMentionDirectory({
            layout,
            selfId: bound.backendId,
            displayName: bound.name,
            nodes,
            filter,
            projects,
            environments,
            deleting,
          })
        : null,
    [bound, layout, filter, projects, environments, deleting, nodes],
  );
}

/**
 * `serializeMentionsForLLM`, with the draft's directory mentions brought up
 * to date at send time (`refreshHomeMentions`). Pass `enabled` only while a
 * home draft holds a directory mention, so other composers observe nothing.
 */
export function useHomeMentionSerializer(enabled: boolean): typeof serializeMentionsForLLM {
  const directory = useHomeMentionDirectory(enabled);
  return useMemo(
    () =>
      directory
        ? (text, mentions, textOffset) =>
            serializeMentionsForLLM(text, refreshHomeMentions(mentions, directory), textOffset)
        : serializeMentionsForLLM,
    [directory],
  );
}
