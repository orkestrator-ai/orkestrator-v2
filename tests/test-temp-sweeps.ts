import { sweepStalePrivateTmpdirs } from "./private-tmpdir";
import { sweepStaleTempDirs } from "./temp-sweep";

// The stale-directory sweeps of the test isolation preloads, without their
// side effects, so the aggregate runner can run them once per run
// (`TEST_TEMP_SWEPT_ENV` in temp-sweep.ts) and the preloads only when a test
// process was started some other way.

export const GIT_CONFIG_DIRECTORY_PREFIX = "orkestrator-test-git-config-";
export const WORKTREE_DIRECTORY_PREFIX = "orkestrator-test-worktrees-";
/** No test process runs this long, so an older directory of an exited owner is a leftover. */
const STALE_AFTER_MS = 60 * 60 * 1_000;

/**
 * Directories `tests/isolate-git-config.ts` left behind. Names from before the
 * PID was embedded are removed on age alone: that format is no longer created.
 */
export function sweepStaleGitConfigDirectories(): string[] {
  return sweepStaleTempDirs({
    prefix: GIT_CONFIG_DIRECTORY_PREFIX,
    maxAgeMs: STALE_AFTER_MS,
    legacyMaxAgeMs: STALE_AFTER_MS,
  });
}

/** Directories `tests/isolate-worktree-dir.ts` left behind. */
export function sweepStaleWorktreeDirectories(): string[] {
  return sweepStaleTempDirs({ prefix: WORKTREE_DIRECTORY_PREFIX, maxAgeMs: STALE_AFTER_MS });
}

/** All three sweeps the preloads run, as the aggregate runner runs them once. */
export function sweepTestTempDirs(): string[] {
  return [
    ...sweepStaleGitConfigDirectories(),
    ...sweepStaleWorktreeDirectories(),
    ...sweepStalePrivateTmpdirs(),
  ];
}
