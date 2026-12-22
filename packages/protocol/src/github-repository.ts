import { defaultPrTargetBranch, type PrTargetRepositorySettings } from "./git-workflow-prompts.js";

/** Shared so notifications can keep all of the recovery options visible. */
export const GITHUB_WORKSPACE_ACCESS_ERROR =
  "This machine has no GitHub access for this repository. Check the repository URL, use a public repository or choose another machine. You can approve a short-lived development token for a requested command, but it won’t authenticate the automatic clone.";

export type GitHubRepositoryRef = {
  owner: string;
  name: string;
};

export type GitHubRepositoryParseFailureReason =
  "missing" | "invalid-url" | "unsupported-host-or-protocol" | "invalid-path";

export type GitHubRepositoryParseResult =
  | { ok: true; repository: GitHubRepositoryRef }
  | { ok: false; reason: GitHubRepositoryParseFailureReason };

const VALID_GITHUB_REPOSITORY_PART = /^[A-Za-z0-9_.-]+$/;

function repositoryRef(owner: string, name: string): GitHubRepositoryRef | null {
  const normalizedOwner = owner.trim();
  const normalizedName = name.trim().replace(/\.git$/i, "");
  if (
    !normalizedOwner ||
    !normalizedName ||
    !VALID_GITHUB_REPOSITORY_PART.test(normalizedOwner) ||
    !VALID_GITHUB_REPOSITORY_PART.test(normalizedName)
  ) {
    return null;
  }
  return { owner: normalizedOwner, name: normalizedName };
}

/**
 * Parses the GitHub URL stored on a project into a repository identity.
 *
 * Only github.com HTTPS and SSH remotes are accepted. The returned identity
 * contains no protocol, userinfo, port, query, or fragment from the input, so
 * callers can safely construct their own API paths and canonical page URLs.
 */
export function parseGitHubRepositoryRemote(gitUrl: string): GitHubRepositoryParseResult {
  const value = gitUrl.trim();
  if (!value) return { ok: false, reason: "missing" };

  const scpMatch = value.match(/^(?:[^@\s]+@)?github\.com:([^/\s]+)\/([^/\s]+)\/?$/i);
  if (scpMatch?.[1] && scpMatch[2]) {
    const repository = repositoryRef(scpMatch[1], scpMatch[2]);
    return repository ? { ok: true, repository } : { ok: false, reason: "invalid-url" };
  }

  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return { ok: false, reason: "invalid-url" };
  }

  if (
    parsed.hostname.toLowerCase() !== "github.com" ||
    (parsed.protocol !== "https:" && parsed.protocol !== "ssh:")
  ) {
    return { ok: false, reason: "unsupported-host-or-protocol" };
  }

  const parts = parsed.pathname.split("/").filter(Boolean);
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return { ok: false, reason: "invalid-path" };
  }

  const repository = repositoryRef(parts[0], parts[1]);
  return repository ? { ok: true, repository } : { ok: false, reason: "invalid-url" };
}

/** The repository `gitUrl` names, or null when it is missing or not on GitHub. */
export function gitHubRepositoryOf(gitUrl: string | null | undefined): GitHubRepositoryRef | null {
  const parsed = parseGitHubRepositoryRemote(gitUrl ?? "");
  return parsed.ok ? parsed.repository : null;
}

type PrTargetProject = { id: string; gitUrl: string };

/**
 * The configured target for a pull request opened by reference, found
 * through the project whose GitHub remote is the PR's repository. A pull
 * request in a repository no project tracks has no configured target. When
 * several projects track the repository and their settings disagree, the
 * target is ambiguous and nothing is flagged.
 */
export function configuredPrTargetForPullRequest(
  ref: { owner: string; repo: string },
  projects: readonly PrTargetProject[],
  repositories: Readonly<Record<string, PrTargetRepositorySettings | undefined>>,
  projectId?: string,
): string | null {
  const owner = ref.owner.toLowerCase();
  const repo = ref.repo.toLowerCase();
  const targets = new Set<string>();
  for (const project of projects) {
    const parsed = parseGitHubRepositoryRemote(project.gitUrl);
    if (!parsed.ok) continue;
    if (
      parsed.repository.owner.toLowerCase() !== owner ||
      parsed.repository.name.toLowerCase() !== repo
    ) {
      continue;
    }
    const repository = repositories[project.id];
    const target = repository ? defaultPrTargetBranch(repository) : null;
    if (project.id === projectId) return target;
    if (target) targets.add(target);
  }
  return targets.size === 1 ? ([...targets][0] ?? null) : null;
}
