/**
 * Which branch a PR action targets. Kept apart from the prompts in
 * `git-workflow-prompts.ts`, which re-exports it: `github-repository.ts` reads
 * it, and the renderer loads that module at startup.
 */

/** The two repository settings a project's PR target is read from. */
export interface PrTargetRepositorySettings {
  prBaseBranch?: string | null;
  defaultBranch?: string | null;
}

/**
 * The base branch a PR-relative action works against when the caller named
 * none: the repository's configured PR base branch, else the branch its
 * environments are created from, else `main`. The default branch comes before
 * `main` because a project developed on `dev` with no PR base set would
 * otherwise have its PR, review and conflict-resolution prompts name a branch
 * the work is not destined for; the diff baseline
 * (`resolveComparisonRef` in `diff-stats.ts`) uses the same order. Falsy
 * rather than nullish, because repository settings persist a cleared base as
 * `""`, and an empty base would reach the agent as `gh pr create --base `.
 */
export function defaultPrTargetBranch(
  repository: PrTargetRepositorySettings | null | undefined,
): string {
  return repository?.prBaseBranch?.trim() || repository?.defaultBranch?.trim() || "main";
}

/**
 * The branch a PR action targets: the caller's choice, then the environment's
 * recorded base where the action uses one, then the repository default
 * ({@link defaultPrTargetBranch}). Blank values count as unset, because
 * settings persist a cleared base as "".
 */
export function resolvePrTargetBranch(input: {
  override?: string | null;
  environmentBase?: string | null;
  repository?: PrTargetRepositorySettings | null;
}): string {
  return (
    input.override?.trim() ||
    input.environmentBase?.trim() ||
    defaultPrTargetBranch(input.repository)
  );
}
