import { useState } from "react";
import type { EnvironmentMentionScope } from "@/lib/chat/environment-mentions";
import { useEnvironmentMentionSearch } from "./useEnvironmentMentionSearch";
import { useFileMentions } from "./useFileMentions";
import { useFileSearch } from "./useFileSearch";

const NO_ENVIRONMENTS: EnvironmentMentionScope = { projectId: undefined };

/**
 * Workspace files with the project's other environments or the home directory.
 */
export function useComposerFileMentions(
  containerId: string | undefined,
  worktreePath: string | undefined,
  environmentScope: EnvironmentMentionScope = NO_ENVIRONMENTS,
) {
  const [open, setOpen] = useState(false);
  const fileSearch = useFileSearch(containerId, worktreePath, open, "composer");
  const searchMentions = useEnvironmentMentionSearch(fileSearch.searchFiles, {
    ...environmentScope,
    homeDirectory: environmentScope.homeDirectory === true && open,
  });
  const mentions = useFileMentions({
    searchFiles: searchMentions,
    openState: { open, setOpen },
    onEmptyEnter: fileSearch.error ? fileSearch.refresh : undefined,
  });
  return { ...mentions, fileSearch };
}
