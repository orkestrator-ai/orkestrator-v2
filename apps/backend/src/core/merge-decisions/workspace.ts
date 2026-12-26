/**
 * The Git work of a merge decision in the environment's workspace: bring it to
 * the pull request's commit, fetch the target branch and merge it in.
 *
 * Nothing here discards work. Uncommitted or unpushed changes stop it, and a
 * merge that conflicts is aborted, so the existing conflict step finds the
 * branch as it was.
 */
import type { Environment } from "../models.js";
import type { GraphEnvironmentShell } from "../graph/index.js";

export type MergeWorkspaceShell = Pick<GraphEnvironmentShell, "git" | "remoteGit">;

/** The workspace cannot be used as it is; the message says what is in the way. */
export class MergeWorkspaceError extends Error {}

const COMMIT = /^[a-f0-9]{40}$/;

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

  /**
   * Puts the workspace on the pull request's commit: it already is, or its
   * branch can move forward to it.
   */
  async checkoutHead(environment: Environment, headSha: string): Promise<void> {
    const head = await this.head(environment);
    if (head === headSha) return;
    await this.ensureCommit(environment, headSha);
    if (await this.succeeds(environment, "merge-base", "--is-ancestor", headSha, head))
      throw new MergeWorkspaceError(
        "The workspace has commits that are not in the pull request. Push them first.",
      );
    if (!(await this.succeeds(environment, "merge-base", "--is-ancestor", head, headSha)))
      throw new MergeWorkspaceError("The workspace is not on the pull request's branch.");
    await this.requireClean(environment);
    await this.git(environment, "merge", "--ff-only", headSha);
  }

  private async requireClean(environment: Environment): Promise<void> {
    if (await this.git(environment, "status", "--porcelain", "--untracked-files=no"))
      throw new MergeWorkspaceError("The workspace has changes that are not committed.");
  }

  /**
   * Merges the fetched target commit into the pull request's branch and pushes
   * it, only onto the commit the pull request had. Returns the new commit, or
   * null when the two conflict. A merge an earlier attempt made but did not
   * push is pushed as it is.
   */
  async mergeTarget(
    environment: Environment,
    headSha: string,
    targetSha: string,
    targetBranch: string,
  ): Promise<string | null> {
    if (environment.branch === targetBranch)
      throw new MergeWorkspaceError("The workspace is on the target branch itself.");
    const current = await this.head(environment);
    const parents = (await this.git(environment, "rev-list", "--parents", "-n", "1", current))
      .split(" ")
      .slice(1);
    let merged = current;
    const alreadyMerged =
      parents.length === 2 &&
      parents[0] === headSha &&
      (await this.succeeds(environment, "merge-base", "--is-ancestor", parents[1]!, targetSha));
    if (!alreadyMerged) {
      await this.checkoutHead(environment, headSha);
      await this.requireClean(environment);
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
    await this.shell.remoteGit(environment, "push", [
      `--force-with-lease=refs/heads/${environment.branch}:${headSha}`,
      "origin",
      `${merged}:refs/heads/${environment.branch}`,
    ]);
    return merged;
  }
}
