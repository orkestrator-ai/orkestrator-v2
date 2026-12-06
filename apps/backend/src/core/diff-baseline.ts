import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { EnvironmentDiffBaseline } from "@orkestrator/protocol/diff-stats";
import { validateGitRefName } from "./commands/agent-support.js";
import { isImmutableCommitRef } from "./commands/files.js";
import { runCommand } from "./shell.js";
import type { Environment } from "./models.js";
import { resolveWorktreeGitPaths } from "./worktrees/index.js";

/** Runs one git command in a checkout; the trimmed stdout, or null when git fails. */
export type BaselineGit = ((args: string[]) => Promise<string | null>) & {
  hasAncestryOverrides?: () => Promise<boolean>;
};

export function localBaselineGit(worktreePath: string): BaselineGit {
  const git: BaselineGit = (args) =>
    runCommand("git", ["-C", worktreePath, ...args], { timeoutMs: 30_000 }).then(
      ({ stdout }) => stdout.trim(),
      () => null,
    );
  git.hasAncestryOverrides = async () => {
    // These settings can redirect Git away from the metadata discovered below.
    if (
      [
        "GIT_DIR",
        "GIT_COMMON_DIR",
        "GIT_SHALLOW_FILE",
        "GIT_GRAFT_FILE",
        "GIT_REPLACE_REF_BASE",
      ].some((key) => process.env[key] !== undefined)
    )
      return true;
    try {
      const metadata = await resolveWorktreeGitPaths(worktreePath, {
        read: (file) => unlessMissing(readFile(file, "utf8")),
      });
      if (!metadata) return true;
      return (
        await Promise.all([
          unlessMissing(stat(path.join(metadata.commonDir, "shallow"))),
          unlessMissing(stat(path.join(metadata.commonDir, "info", "grafts"))),
        ])
      ).some((file) => file !== undefined);
    } catch {
      return true;
    }
  };
  return git;
}

async function unlessMissing<T>(read: Promise<T>): Promise<T | undefined> {
  try {
    return await read;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/**
 * The branch whose newer history may move an environment's baseline: the PR's
 * actual base, else the branch a coordinator delegated from, else the
 * repository's configured branches.
 *
 * Null once the environment's PR is merged. Its own commits are then part of
 * the target, so taking the target back in would move the baseline past the
 * environment's work and report none. The baseline stays where it was.
 */
export function baselineTargetBranch(
  environment: Pick<Environment, "prBaseBranch" | "delegationBaseBranch"> &
    Partial<Pick<Environment, "prState">>,
  repositoryConfig: { prBaseBranch?: string; defaultBranch?: string } | undefined | null,
): string | null {
  if (environment.prState === "merged") return null;
  return (
    environment.prBaseBranch?.trim() ||
    environment.delegationBaseBranch?.trim() ||
    repositoryConfig?.prBaseBranch?.trim() ||
    repositoryConfig?.defaultBranch?.trim() ||
    "main"
  );
}

/**
 * Finds where the checkout's HEAD now leaves `targetBranch`, when that is later
 * than the commit the environment was created from.
 *
 * An environment is created at one commit, but its branch can take in newer
 * history from its target: an agent merges `origin/main`, rebases onto it, or
 * resets to it. Measured from the creation commit, every one of those incoming
 * commits reads as the environment's own work. The merge base with the target
 * is where the branch's own work starts, which is what a pull request shows.
 *
 * Only ever moves forward from the creation commit, and only along history
 * that contains it: a branch that has not taken in anything newer, or whose
 * target does not contain the creation commit (a launch from an unpushed local
 * commit), keeps measuring from where it was created. Reads local refs only;
 * a branch that took in `origin/main` already fetched it.
 *
 * Returns null when the creation commit is still the right baseline, and
 * undefined when Git cannot establish a baseline. An unavailable observation
 * must never clear a previously saved baseline.
 *
 * With a `memo`, an answer is reused while HEAD, the target ref and the
 * creation commit still identify the graph that was walked. Replacements,
 * shallow history and grafts bypass the memo. A cache hit costs one Git
 * process, and an undefined answer is never remembered.
 */
export async function findIntegratedBaseline(
  git: BaselineGit,
  createdFromCommit: string,
  targetBranch: string,
  memo?: IntegratedBaselineMemo,
): Promise<EnvironmentDiffBaseline | null | undefined> {
  if (!isImmutableCommitRef(createdFromCommit)) return undefined;
  const created = createdFromCommit.trim().toLowerCase();
  let branch: string;
  try {
    branch = validateGitRefName(targetBranch, "target branch");
  } catch {
    return undefined;
  }

  const refs = [`refs/remotes/origin/${branch}`, `refs/heads/${branch}`];
  // Only fall back to a local branch when the remote ref is positively absent.
  // Falling back after a failed merge-base can mistake a stale local branch for
  // evidence that an advanced baseline should be cleared.
  let canMemoize = memo && git.hasAncestryOverrides;
  // Read the replacement namespace alongside HEAD and the target refs. Git's
  // show-ref patterns match suffixes, so a memoized check needs the full ref list.
  let inventory = await git(["show-ref", "--head", ...(canMemoize ? [] : refs)]);
  if (inventory === null && canMemoize) {
    // A very large or partially unreadable ref inventory can still leave the
    // target readable. Recover the baseline without trusting the memo.
    canMemoize = undefined;
    inventory = await git(["show-ref", "--head", ...refs]);
  }
  if (inventory === null) return undefined;
  const oids = new Map<string, string>();
  let replacements = false;
  for (const line of inventory.split("\n")) {
    const [oid, name] = line.trim().split(/\s+/, 2);
    if (name?.startsWith("refs/replace/")) replacements = true;
    if (oid && name && (name === "HEAD" || refs.includes(name)) && isImmutableCommitRef(oid)) {
      oids.set(name, oid.toLowerCase());
    }
  }
  const ref = refs.find((candidate) => oids.has(candidate));
  if (!ref) return undefined;
  const head = oids.get("HEAD");
  const inputs =
    head && canMemoize && !replacements && !(await canMemoize())
      ? [head, ref, oids.get(ref), created].join("\0")
      : undefined;
  if (inputs !== undefined && memo?.last?.inputs === inputs) return memo.last.result;
  const mergeBase = (await git(["merge-base", head ?? "HEAD", oids.get(ref)!]))?.toLowerCase();
  if (!mergeBase || !isImmutableCommitRef(mergeBase)) return undefined;
  let result: EnvironmentDiffBaseline | null;
  if (mergeBase === created) result = null;
  else {
    // --is-ancestor exits nonzero for both "no" and a failed read. A successful
    // merge-base gives us positive evidence either way instead.
    const ancestor = (await git(["merge-base", created, mergeBase]))?.toLowerCase();
    if (!ancestor || !isImmutableCommitRef(ancestor)) return undefined;
    result = ancestor === created ? { createdFromCommit: created, commit: mergeBase } : null;
  }
  if (memo && inputs !== undefined) memo.last = { inputs, result };
  return result;
}

/**
 * The last answer {@link findIntegratedBaseline} gave for one worktree, and
 * the commits it was computed from. One per worktree; a new answer replaces it.
 */
export type IntegratedBaselineMemo = {
  last?: { inputs: string; result: EnvironmentDiffBaseline | null };
};

export function isSameDiffBaseline(
  a: EnvironmentDiffBaseline | null | undefined,
  b: EnvironmentDiffBaseline | null | undefined,
): boolean {
  if (!a || !b) return !a && !b;
  return (
    a.createdFromCommit.toLowerCase() === b.createdFromCommit.toLowerCase() &&
    a.commit.toLowerCase() === b.commit.toLowerCase()
  );
}
