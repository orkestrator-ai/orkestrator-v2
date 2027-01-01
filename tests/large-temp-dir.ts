import { accessSync, constants, statfsSync } from "node:fs";
import { tmpdir } from "node:os";
import { createOwnedTempDir, namedByLiveProcess, sweepStaleTempDirs } from "./temp-sweep.js";

/** Names the one directory large fixtures go in, for a host where none of the usual ones fits. */
export const LARGE_TMPDIR_ENV = "ORKESTRATOR_TEST_LARGE_TMPDIR";

/** `f_type` of a tmpfs on Linux (`TMPFS_MAGIC`). */
const TMPFS_TYPE = 0x01021994;
const GIB = 1024 ** 3;

export interface LargeTempSpace {
  freeBytes: number;
  /** On a file system held in memory, which every other process of the host shares. */
  inMemory: boolean;
}

export interface LargeTempOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  /** The space below a directory; null when this user cannot write there. */
  probe?: (root: string) => LargeTempSpace | null;
}

function probeSpace(root: string, platform: NodeJS.Platform): LargeTempSpace | null {
  try {
    accessSync(root, constants.W_OK | constants.X_OK);
    const { bavail, bsize, type } = statfsSync(root);
    return { freeBytes: bavail * bsize, inMemory: platform === "linux" && type === TMPFS_TYPE };
  } catch {
    // No such folder, or not for this user.
    return null;
  }
}

/** Where a large fixture may go, the best place first. */
function candidateRoots({ platform = process.platform, env = process.env }: LargeTempOptions) {
  const chosen = env[LARGE_TMPDIR_ENV]?.trim();
  if (chosen) return [chosen];
  return platform === "linux" ? ["/var/tmp", tmpdir()] : [tmpdir()];
}

/**
 * Where a fixture of hundreds of megabytes or more goes: the first directory
 * on disk with `neededBytes` free. On Linux `/tmp` is often a tmpfs with a
 * limit per user that `statfs` does not report, so such a fixture fails there
 * with EDQUOT once other work has filled it (flake 10967), or uses up what
 * every other test process needs (flake 10818). `/var/tmp` is on disk. A
 * directory named in {@link LARGE_TMPDIR_ENV} is the only one considered, and
 * may be in memory.
 *
 * Throws when nothing fits: a test that returned early instead would pass
 * without having checked anything.
 */
export function largeTempRoot(neededBytes: number, options: LargeTempOptions = {}): string {
  const platform = options.platform ?? process.platform;
  const probe = options.probe ?? ((root: string) => probeSpace(root, platform));
  const chosen = Boolean((options.env ?? process.env)[LARGE_TMPDIR_ENV]?.trim());
  const refused: string[] = [];
  for (const root of candidateRoots(options)) {
    const space = probe(root);
    if (!space) refused.push(`${root} is not writable`);
    else if (space.inMemory && !chosen) refused.push(`${root} is held in memory`);
    else if (space.freeBytes < neededBytes)
      refused.push(`${root} has ${(space.freeBytes / GIB).toFixed(1)} GiB free`);
    else return root;
  }
  throw new Error(
    `No place for a test fixture that needs ${(neededBytes / GIB).toFixed(1)} GiB: ` +
      `${refused.join("; ")}. Free some space, or name a directory in ${LARGE_TMPDIR_ENV}.`,
  );
}

/**
 * Makes a directory for a fixture that needs `neededBytes`; its caller removes
 * it. The name carries this process's PID, so what a killed run leaves is
 * removed by the next call with the same prefix, before the space is measured.
 */
export function createLargeTempDir(
  prefix: string,
  neededBytes: number,
  options: LargeTempOptions = {},
): string {
  const isInUse = namedByLiveProcess();
  for (const root of candidateRoots(options)) {
    sweepStaleTempDirs({ prefix, maxAgeMs: 60 * 60 * 1_000, root, isInUse });
  }
  return createOwnedTempDir(prefix, largeTempRoot(neededBytes, options));
}
