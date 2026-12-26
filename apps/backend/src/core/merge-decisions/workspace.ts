/**
 * The Git work of a merge decision in the environment's workspace: bring it to
 * the pull request's commit, fetch the target branch and merge it in.
 *
 * Nothing here discards work. Uncommitted or unpushed changes stop it, and a
 * merge that conflicts is aborted, so the existing conflict step finds the
 * branch as it was. The only commit it pushes, or takes back, is the merge its
 * caller recorded.
 */
import type { Environment } from "../models.js";
import type { GraphEnvironmentShell } from "../graph/index.js";

export type MergeWorkspaceShell = Pick<GraphEnvironmentShell, "git" | "remoteGit">;

/** The workspace cannot be used as it is; the message says what is in the way. */
export class MergeWorkspaceError extends Error {}

export interface TargetMerge {
  /** The pull request's commit. */
  headSha: string;
  /** The target branch's newest fetched commit. */
  targetSha: string;
  targetBranch: string;
  /** The merge an earlier attempt made and recorded, but may not have pushed. */
  createdMerge?: string;
  /**
   * Records the merge commit, and refuses by throwing when it must not be
   * published any more. Awaited before every push.
   */
  beforePush(merged: string): Promise<void>;
}

const COMMIT = /^[a-f0-9]{40}$/;
/** An untracked file of these types can change what a build or a test does. */
const SOURCE_CODE =
  /\.(?:[cm]?[jt]sx?|py|go|rs|rb|java|kt|kts|swift|m|mm|c|cc|cpp|h|hpp|cs|php|scala|ex|exs|dart|lua|sh|sql|vue|svelte)$/;

/** The first change in `git status --porcelain -z --no-renames` that no commit has, or null. */
function uncommittedPath(status: string): string | null {
  for (const entry of status.split("\0")) {
    const file = entry.slice(3);
    if (!file) continue;
    if (!entry.startsWith("??")) return file;
    if (!file.startsWith(".orkestrator/") && SOURCE_CODE.test(file)) return file;
  }
  return null;
}

export class MergeWorkspace {
  constructor(private readonly shell: MergeWorkspaceShell) {}

  private async git(environment: Environment, ...args: string[]): Promise<string> {
    return (await this.shell.git(environment, args)).trim();
  }

  private async succeeds(environment: Environment, ...args: string[]): Promise<boolean> {
    try {
      await this.shell.git(environment, args);
      return true;
    } catch {
      return false;
    }
  }

  /** Fetches a branch of the remote and returns its newest commit. */
  async fetch(environment: Environment, branch: string): Promise<string> {
    if (!(await this.succeeds(environment, "check-ref-format", `refs/heads/${branch}`)))
      throw new MergeWorkspaceError("The branch name is not valid.");
    await this.shell.remoteGit(environment, "fetch", [
      "--no-tags",
      "origin",
      `+refs/heads/${branch}:refs/remotes/origin/${branch}`,
    ]);
    const tip = await this.git(
      environment,
      "rev-parse",
      "--verify",
      `refs/remotes/origin/${branch}`,
    );
    if (!COMMIT.test(tip)) throw new MergeWorkspaceError("The remote branch could not be read.");
    return tip;
  }

  head(environment: Environment): Promise<string> {
    return this.git(environment, "rev-parse", "--verify", "HEAD^{commit}");
  }

  /** Makes sure the pull request's commit can be read here, without checking it out. */
  async ensureCommit(environment: Environment, headSha: string): Promise<void> {
    if (!(await this.succeeds(environment, "cat-file", "-e", `${headSha}^{commit}`)))
      await this.fetch(environment, environment.branch);
  }

  /** Whether `commit` already contains `ancestor`; both must be readable here. */
  contains(environment: Environment, commit: string, ancestor: string): Promise<boolean> {
    return this.succeeds(environment, "merge-base", "--is-ancestor", ancestor, commit);
  }

  /**
   * Puts the workspace on the pull request's commit: it already is, or its
   * branch can move forward to it.
   */
  async checkoutHead(environment: Environment, headSha: string): Promise<void> {
    await this.requireBranch(environment);
    await this.requireClean(environment);
    const head = await this.head(environment);
    if (head === headSha) return;
    await this.ensureCommit(environment, headSha);
    if (await this.contains(environment, head, headSha))
      throw new MergeWorkspaceError(
        "The workspace has commits that are not in the pull request. Push them first.",
      );
    if (!(await this.contains(environment, headSha, head)))
      throw new MergeWorkspaceError("The workspace is not on the pull request's branch.");
    await this.git(environment, "merge", "--ff-only", headSha);
  }

  /** Throws unless the workspace still is exactly at this commit, as it was when tests began. */
  async assertAt(environment: Environment, headSha: string): Promise<void> {
    await this.requireBranch(environment);
    await this.requireClean(environment);
    if ((await this.head(environment)) !== headSha)
      throw new MergeWorkspaceError("The workspace moved to another commit while the tests ran.");
  }

  private async requireBranch(environment: Environment): Promise<void> {
    // Empty while no branch is checked out.
    if ((await this.git(environment, "branch", "--show-current")) !== environment.branch)
      throw new MergeWorkspaceError("The workspace is not on the pull request's branch.");
  }

  private async requireClean(environment: Environment): Promise<void> {
    // Not trimmed: the first entry can start with a space.
    const status = await this.shell.git(environment, [
      "status",
      "--porcelain",
      "-z",
      "--no-renames",
      "--untracked-files=all",
    ]);
    if (uncommittedPath(status) !== null)
      throw new MergeWorkspaceError("The workspace has changes that are not committed.");
  }

  /**
   * Merges the fetched target commit into the pull request's branch and pushes
   * it, only onto the commit the pull request had. Returns the new commit, the
   * same one when it already has the target's changes, or null when the two
   * conflict. A recorded merge an earlier attempt did not push is pushed as it is.
   */
  async mergeTarget(environment: Environment, input: TargetMerge): Promise<string | null> {
    const { headSha, targetSha, targetBranch, createdMerge } = input;
    if (environment.branch === targetBranch)
      throw new MergeWorkspaceError("The workspace is on the target branch itself.");
    await this.requireBranch(environment);
    let merged = await this.head(environment);
    if (createdMerge === undefined || merged !== createdMerge) {
      await this.checkoutHead(environment, headSha);
      if (await this.contains(environment, headSha, targetSha)) return headSha;
      try {
        await this.git(
          environment,
          "merge",
          "--no-ff",
          "--no-edit",
          "-m",
          `Merge branch '${targetBranch}' before merging the pull request`,
          targetSha,
        );
      } catch (error) {
        const conflicts = await this.git(
          environment,
          "diff",
          "--name-only",
          "--diff-filter=U",
        ).catch(() => "");
        await this.succeeds(environment, "merge", "--abort");
        if (conflicts) return null;
        throw error;
      }
      merged = await this.head(environment);
    }
    await input.beforePush(merged);
    try {
      await this.shell.remoteGit(environment, "push", [
        `--force-with-lease=refs/heads/${environment.branch}:${headSha}`,
        "origin",
        `${merged}:refs/heads/${environment.branch}`,
      ]);
    } catch (error) {
      // The answer may be lost although the push arrived, now or before a restart.
      const tip = await this.fetch(environment, environment.branch);
      if (tip === merged) return merged;
      if (tip === headSha) throw error;
      await this.undoMerge(environment, merged, headSha);
      throw new MergeWorkspaceError(
        "The pull request got a new commit while the target branch was merged in.",
      );
    }
    return merged;
  }

  /**
   * Takes back a merge commit that was made here and never pushed. Does
   * nothing when the branch moved on since, and keeps uncommitted changes.
   */
  async undoMerge(environment: Environment, merged: string, headSha: string): Promise<void> {
    if ((await this.git(environment, "branch", "--show-current")) !== environment.branch) return;
    if ((await this.head(environment)) !== merged) return;
    await this.git(environment, "reset", "--keep", headSha);
  }
}
