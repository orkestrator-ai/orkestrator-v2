import { parseGitHubRepositoryRemote, type GitHubRepositoryRef } from "../github-repository.js";
import { runCommand } from "./command-capture.js";

/** A local config read; a slow disk must not hold up a prompt for longer. */
const READ_TIMEOUT_MS = 5_000;
const MAX_CONFIG_BYTES = 16 * 1024;
/** GitHub's own limits are lower (39 and 100). */
const MAX_NAME_LENGTH = 100;

/**
 * The GitHub repository `cwd`'s `origin` remote names, or undefined when it is
 * not a Git checkout, has no `origin`, or `origin` is not on github.com. Only
 * the owner and name leave this function: a remote URL can carry a credential.
 * Read from config rather than `remote get-url`, which applies `insteadOf`
 * rewrites. An `origin` set outside the checkout (the user's or the system's
 * config) does not name this checkout's repository and is ignored.
 */
export async function readWorkspaceGitHubRepository(
  cwd: string,
): Promise<GitHubRepositoryRef | undefined> {
  try {
    const { stdout } = await runCommand(
      "git",
      ["config", "--null", "--show-scope", "--get-all", "remote.origin.url"],
      { cwd, timeoutMs: READ_TIMEOUT_MS, maxOutputBytes: MAX_CONFIG_BYTES },
    );
    const url = firstCheckoutValue(stdout);
    if (!url) return undefined;
    const parsed = parseGitHubRepositoryRemote(url);
    if (!parsed.ok) return undefined;
    const { owner, name } = parsed.repository;
    return owner.length <= MAX_NAME_LENGTH && name.length <= MAX_NAME_LENGTH
      ? { owner, name }
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The first value the checkout's own config holds, which is the URL Git
 * fetches from when `origin` has several. `output` is `--null --show-scope`
 * output: scope and value alternate, each ended by a NUL.
 */
function firstCheckoutValue(output: string): string | undefined {
  const fields = output.split("\0");
  for (let index = 0; index + 1 < fields.length; index += 2) {
    if (fields[index] === "local" || fields[index] === "worktree") return fields[index + 1];
  }
  return undefined;
}
