import { useMemo } from "react";
import { useShallow } from "zustand/react/shallow";
import {
  mentionableEnvironments,
  withEnvironmentMentions,
  type EnvironmentMentionScope,
} from "@/lib/chat/environment-mentions";
import { useEnvironmentStore } from "@/stores/environmentStore";
import type { FileCandidate } from "@/types";

/**
 * The `@` menu's search: the project's environments (other than this tab's
 * own) ahead of the workspace files. Stable while neither the files' search
 * nor the mentionable environments change, so the menu does not recompute on
 * an unrelated environment update.
 */
export function useEnvironmentMentionSearch(
  searchFiles: (query: string, limit?: number) => FileCandidate[],
  scope: EnvironmentMentionScope,
): (query: string, limit?: number) => FileCandidate[] {
  const { projectId, excludeEnvironmentId } = scope;
  const targets = useEnvironmentStore(
    useShallow((state) =>
      // Flattened so `useShallow` compares strings, not fresh objects.
      mentionableEnvironments(state.environments, { projectId, excludeEnvironmentId }).flatMap(
        (target) => [target.id, target.name, target.branch ?? ""],
      ),
    ),
  );
  return useMemo(() => {
    const unpacked = [];
    for (let index = 0; index + 2 < targets.length; index += 3) {
      const branch = targets[index + 2]!;
      unpacked.push({
        id: targets[index]!,
        name: targets[index + 1]!,
        ...(branch ? { branch } : {}),
      });
    }
    return withEnvironmentMentions(searchFiles, unpacked);
  }, [searchFiles, targets]);
}
