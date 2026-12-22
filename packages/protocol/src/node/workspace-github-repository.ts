import { parseGitHubRepositoryRemote, type GitHubRepositoryRef } from "../github-repository.js";
import { runCommand } from "./command-capture.js";

/** A local config read; a slow disk must not hold up a prompt for longer. */
const READ_TIMEOUT_MS = 5_000;
const MAX_URL_BYTES = 4 * 1024;
/** GitHub's own limits are lower (39 and 100). */
const MAX_NAME_LENGTH = 100;

/**
 * The GitHub repository `cwd`'s `origin` remote names, or undefined when it is
 * not a Git checkout, has no `origin`, or `origin` is not on github.com. Only
 * the owner and name leave this function: a remote URL can carry a credential.
 * Read from config rather than `remote get-url`, which applies `insteadOf`
 * rewrites.
 */
export async function readWorkspaceGitHubRepository(
  cwd: string,
): Promise<GitHubRepositoryRef | undefined> {
  try {
    const { stdout } = await runCommand("git", ["config", "--get", "remote.origin.url"], {
      cwd,
      timeoutMs: READ_TIMEOUT_MS,
      maxOutputBytes: MAX_URL_BYTES,
    });
    const parsed = parseGitHubRepositoryRemote(stdout);
    if (!parsed.ok) return undefined;
    const { owner, name } = parsed.repository;
    return owner.length <= MAX_NAME_LENGTH && name.length <= MAX_NAME_LENGTH
      ? { owner, name }
      : undefined;
  } catch {
    return undefined;
  }
}
