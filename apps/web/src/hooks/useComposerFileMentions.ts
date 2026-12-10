import { useState } from "react";
import type { EnvironmentMentionScope } from "@/lib/chat/environment-mentions";
import { useEnvironmentMentionSearch } from "./useEnvironmentMentionSearch";
import { useFileMentions } from "./useFileMentions";
import { useFileSearch } from "./useFileSearch";

const NO_ENVIRONMENTS: EnvironmentMentionScope = { projectId: undefined };

/**
 * The `@` menu of a composer: workspace files, plus the other environments of
 * `environmentScope.projectId` when one is given.
 */
export function useComposerFileMentions(
  containerId: string | undefined,
  worktreePath: string | undefined,
  environmentScope: EnvironmentMentionScope = NO_ENVIRONMENTS,
) {
  const [open, setOpen] = useState(false);
  const fileSearch = useFileSearch(containerId, worktreePath, open, "composer");
  const searchMentions = useEnvironmentMentionSearch(fileSearch.searchFiles, environmentScope);
  const mentions = useFileMentions({
    searchFiles: searchMentions,
    openState: { open, setOpen },
    onEmptyEnter: fileSearch.error ? fileSearch.refresh : undefined,
  });
  return { ...mentions, fileSearch };
}
