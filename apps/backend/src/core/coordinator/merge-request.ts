import { parseGitHubRepositoryRemote } from "@orkestrator/protocol/github-repository";
import { gitHubPullRequestUrl } from "@orkestrator/protocol/github-pull-requests";
import type { StorageService } from "../storage/index.js";

export async function projectPullUrl(
  storage: Pick<StorageService, "getProject">,
  projectId: string,
  number: number,
) {
  const project = await storage.getProject(projectId);
  const parsed = parseGitHubRepositoryRemote(project?.gitUrl ?? "");
  if (!parsed.ok || !Number.isSafeInteger(number) || number < 1) return undefined;
  return gitHubPullRequestUrl({
    owner: parsed.repository.owner,
    repo: parsed.repository.name,
    number,
  });
}

// Only a standalone, affirmative instruction. Never search quoted text,
// pasted instructions, conditions or a provider's expanded prompt for a grant.
export async function requestedProjectMerge(
  storage: Pick<StorageService, "getProject">,
  projectId: string,
  prompt: string,
) {
  if (prompt.length > 512) return;
  const match =
    /^(?:(?:can|could|would) you )?(?:please[ ,]+)?merge\s+(?:the )?(?:(?:PR|pull request)\s*)?(?:#?(\d+)|(https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/(\d+)))\/?(?:[ ,]+(?:please|now|for me))?[.!?]?$/i.exec(
      prompt.trim(),
    );
  if (!match) return;
  const url = await projectPullUrl(storage, projectId, Number(match[1] ?? match[3]));
  if (match[2] && match[2].toLowerCase() !== url?.toLowerCase()) return;
  return url;
}
