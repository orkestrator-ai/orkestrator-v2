/**
 * The Git work of a merge decision in the environment's workspace: bring it to
 * the pull request's commit, fetch the target branch and merge it in.
 *
 * Nothing here discards work. Uncommitted or unpushed changes stop it, and a
 * merge that conflicts is aborted, so the existing conflict step finds the
 * branch as it was. The only commit it pushes, or takes back, is the merge its
 * caller recorded.
 *
 * A file that is still as the environment's setup left it (`setup-files.ts`)
 * is nobody's work, so it stops nothing. It is not committed either, and stays
 * in the workspace as it is when a commit that changed it comes in.
 */
import type { Environment } from "../models.js";
import { commitIdentityArgs } from "../git/index.js";
import type { GraphEnvironmentShell } from "../graph/index.js";

export type MergeWorkspaceShell = Pick<GraphEnvironmentShell, "git" | "remoteGit">;

/** The workspace cannot be used as it is; the message says what is in the way and what to do. */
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

interface MergeCommit {
  message: string;
  /** Goes before Git's command where Git has no identity of its own (`commitIdentityArgs`). */
  identity: string[];
  /** The project's `commit.gpgsign`, which `git merge` follows by itself. */
  signs: boolean;
}

const COMMIT = /^[a-f0-9]{40}$/;
/** GitHub's words when a rule for the branch asks for signatures. */
const SIGNATURE_REQUIRED = /must have (?:verified|valid) signatures/i;
/**
 * The words of Git, `gpg`, `gpgsm` or `ssh-keygen` when there is no signature.
 * Git passes on what `ssh-keygen` said, and `git merge` adds only that it could
 * not write the commit. Read only where the project signs.
 */
const SIGNING_FAILED =
  /failed to sign|gpg\.ssh|user\.signingkey|ssh-keygen|signing key|couldn't load public key|no private key found|load key "|failed to write commit object/i;
/** A change can be a local file with secrets that setup copied, so never "commit everything". */
const REVIEW_CHANGES =
  "Look at each change, and commit and push only those that belong in the pull request. Keep local setup files such as .env out of the commit, and save a copy of anything you still need before you undo it.";
/** An untracked file of these types can change what a build or a test does. */
const SOURCE_CODE =
  /\.(?:[cm]?[jt]sx?|py|go|rs|rb|java|kt|kts|swift|m|mm|c|cc|cpp|h|hpp|cs|php|scala|ex|exs|dart|lua|sh|sql|vue|svelte)$/;

/**
 * The changes in `git status --porcelain -z --no-renames` that no commit has.
 * `edited` is a change of a file's contents only, not staged, or a new file:
 * all that a copy by setup can look like.
 */
function uncommittedChanges(status: string): { file: string; edited: boolean }[] {
  return status.split("\0").flatMap((entry) => {
    const file = entry.slice(3);
    if (!file) return [];
    if (!entry.startsWith("??")) return [{ file, edited: entry.startsWith(" M") }];
    return !file.startsWith(".orkestrator/") && SOURCE_CODE.test(file)
      ? [{ file, edited: true }]
      : [];
  });
}

export class MergeWorkspace {
  constructor(
    private readonly shell: MergeWorkspaceShell,
    /** The files that still are as the environment's setup left them. */
    private readonly readSetupFiles: (environment: Environment) => Promise<ReadonlySet<string>>,
  ) {}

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
      throw new MergeWorkspaceError(
        "The workspace is not on the pull request's branch: each has commits the other lacks. Merge the pull request's commits in and push.",
      );
    await this.move(environment, head, headSha, ["merge", "--ff-only", "--no-autostash", headSha]);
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
      throw new MergeWorkspaceError(
        `The workspace is not on the pull request's branch. Check out ${environment.branch} there.`,
      );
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
    const changes = uncommittedChanges(status);
    if (changes.length === 0) return;
    const setup = changes.every((change) => change.edited)
      ? await this.setupFiles(environment)
      : new Set<string>();
    if (changes.some((change) => !setup.has(change.file)))
      throw new MergeWorkspaceError(
        `The workspace has changes that are not committed. ${REVIEW_CHANGES}`,
      );
  }

  private async setupFiles(environment: Environment): Promise<ReadonlySet<string>> {
    try {
      return await this.readSetupFiles(environment);
    } catch {
      throw new MergeWorkspaceError(
        `The files that setup copied into the workspace could not be compared, so its changes may be setup's or somebody's work. The comparison is tried again by itself. If it keeps failing, settle them yourself. ${REVIEW_CHANGES}`,
      );
    }
  }

  /** Setup's files that differ between two commits, or a commit and a tree. */
  private async setupFilesBetween(
    environment: Environment,
    from: string,
    to: string,
  ): Promise<string[]> {
    const setup = await this.setupFiles(environment);
    if (setup.size === 0) return [];
    const changed = await this.shell.git(environment, [
      "diff",
      "--name-only",
      "-z",
      "--no-renames",
      from,
      to,
    ]);
    return changed.split("\0").filter((file) => setup.has(file));
  }

  /**
   * Takes the checkout from one commit to another with the given command. Git
   * refuses that when it changes a file with a local change, and overwrites the
   * file when it is ignored. When it would change one of setup's own files, the
   * index gets the new commit's version of those first and the checkout follows
   * the index: Git then takes the files as done, and never touches the ones in
   * the workspace. Any other local change still makes it refuse.
   */
  private async move(
    environment: Environment,
    from: string,
    to: string,
    command: string[],
  ): Promise<void> {
    const kept = await this.setupFilesBetween(environment, from, to);
    if (kept.length === 0) {
      await this.git(environment, ...command);
      return;
    }
    const index = (...args: string[]) =>
      this.git(environment, "--literal-pathspecs", "update-index", ...args);
    try {
      for (const file of kept) {
        const entry = await this.git(
          environment,
          "--literal-pathspecs",
          "ls-tree",
          "-z",
          to,
          "--",
          file,
        );
        const [mode, type, blob] = entry.split(/\s/);
        if (!entry) await index("--force-remove", "--", file);
        else if (type === "blob") await index("--add", "--cacheinfo", `${mode},${blob},${file}`);
        else
          throw new MergeWorkspaceError(
            `${file}, which setup copied into the workspace, is a folder in the new commit. Move that file away.`,
          );
      }
      // Compares files whose times alone changed; status 1 names the edited ones.
      await this.succeeds(environment, "update-index", "-q", "--refresh");
      await this.git(environment, "read-tree", "-m", "-u", to);
    } catch (error) {
      await this.succeeds(environment, "--literal-pathspecs", "reset", "-q", "--", ...kept);
      throw error;
    }
    await this.git(environment, "reset", "--soft", to);
  }

  /**
   * Merges the target when that changes a file setup left its own version of,
   * where `git merge` would refuse: the merge is made beside the checkout,
   * which then moves to it. `none` leaves the merge to `git merge`.
   */
  private async mergeAroundSetupFiles(
    environment: Environment,
    headSha: string,
    targetSha: string,
    { message, identity, signs }: MergeCommit,
  ): Promise<"merged" | "conflict" | "none"> {
    if ((await this.setupFiles(environment)).size === 0) return "none";
    // Exit status 1 is a conflict, which adds the files in question to the output.
    const tree = await this.git(
      environment,
      "-c",
      `alias.orkestrator-merge-tree=!merge() { git merge-tree --write-tree --no-messages "$1" "$2" || test $? -eq 1; }; merge`,
      "orkestrator-merge-tree",
      headSha,
      targetSha,
    ).catch(() => null);
    // Git before 2.38 cannot do this. `git merge` still refuses what it would lose.
    if (tree === null) return "none";
    if (!COMMIT.test(tree)) return "conflict";
    if ((await this.setupFilesBetween(environment, headSha, tree)).length === 0) return "none";
    const merged = await this.git(
      environment,
      ...identity,
      "commit-tree",
      ...(signs ? ["-S"] : []),
      "-p",
      headSha,
      "-p",
      targetSha,
      "-m",
      message,
      tree,
    );
    await this.move(environment, headSha, merged, ["merge", "--ff-only", "--no-autostash", merged]);
    return "merged";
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
      throw new MergeWorkspaceError(
        "The workspace is on the target branch itself. Check out the pull request's branch there.",
      );
    await this.requireBranch(environment);
    let merged = await this.head(environment);
    if (createdMerge === undefined || merged !== createdMerge) {
      await this.checkoutHead(environment, headSha);
      if (await this.contains(environment, headSha, targetSha)) return headSha;
      const commit = await this.mergeCommit(environment, targetBranch);
      try {
        const around = await this.mergeAroundSetupFiles(environment, headSha, targetSha, commit);
        if (around === "conflict") return null;
        if (around === "none" && !(await this.mergeInCheckout(environment, targetSha, commit)))
          return null;
      } catch (error) {
        if (commit.signs && error instanceof Error && SIGNING_FAILED.test(error.message))
          throw new MergeWorkspaceError(
            `This project signs its commits, and Git could not sign the merge of ${targetBranch}. Check the signing key Git uses where this environment runs, or merge ${targetBranch} into the branch yourself and push it.`,
          );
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
      const signature = error instanceof Error && SIGNATURE_REQUIRED.test(error.message);
      if (tip === headSha && !signature) throw error;
      // The next try makes the merge anew, on the newer commit or signed.
      await this.undoMerge(environment, merged, headSha);
      if (tip === headSha)
        throw new MergeWorkspaceError(
          `This repository takes only signed commits, and the merge of ${targetBranch} has no signature it accepts. Set up commit signing for Git where this environment runs, or merge ${targetBranch} into the branch yourself and push it.`,
        );
      throw new MergeWorkspaceError(
        "The pull request got a new commit while the target branch was merged in. Merge it again.",
      );
    }
    return merged;
  }

  /**
   * How the merge commit is made here. A project that signs its commits gets no
   * commit from Orkestrator's own identity: no key can vouch for that one.
   */
  private async mergeCommit(environment: Environment, targetBranch: string): Promise<MergeCommit> {
    const identity = await commitIdentityArgs((args) => this.shell.git(environment, args));
    const signs =
      (await this.git(
        environment,
        "config",
        "--type=bool",
        "--default=false",
        "--get",
        "commit.gpgsign",
      )) === "true";
    if (signs && identity.length > 0)
      throw new MergeWorkspaceError(
        `This project signs its commits, and Git has no name and email to sign the merge of ${targetBranch} with. Set user.name and user.email for Git where this environment runs, or merge ${targetBranch} into the branch yourself and push it.`,
      );
    return {
      message: `Merge branch '${targetBranch}' before merging the pull request`,
      identity,
      signs,
    };
  }

  /** `git merge` of the target; false when the two conflict, with the branch as it was. */
  private async mergeInCheckout(
    environment: Environment,
    targetSha: string,
    { message, identity }: MergeCommit,
  ): Promise<boolean> {
    try {
      await this.git(
        environment,
        ...identity,
        "merge",
        "--no-ff",
        "--no-edit",
        "--no-autostash",
        "-m",
        message,
        targetSha,
      );
      return true;
    } catch (error) {
      const conflicts = await this.git(environment, "diff", "--name-only", "--diff-filter=U").catch(
        () => "",
      );
      await this.succeeds(environment, "merge", "--abort");
      if (conflicts) return false;
      throw error;
    }
  }

  /**
   * Takes back a merge commit that was made here and never pushed. Does
   * nothing when the branch moved on since, and keeps uncommitted changes.
   */
  async undoMerge(environment: Environment, merged: string, headSha: string): Promise<void> {
    if ((await this.git(environment, "branch", "--show-current")) !== environment.branch) return;
    if ((await this.head(environment)) !== merged) return;
    await this.move(environment, merged, headSha, ["reset", "--keep", headSha]);
  }
}
