import path from "node:path";
import { canonicalWorktreePathAsync } from "@orkestrator/protocol/node/worktree-paths";
import type { Environment } from "../models.js";

/**
 * The registered local environment whose worktree `worktreePath` names, or
 * undefined when none is.
 *
 * `read_local_file` and `write_local_file` take a client-supplied root and
 * confine the relative path beneath it, so the root must be one Orkestrator
 * owns. The editor sends the environment's own stored path, so a plain
 * comparison of resolved strings almost always finds it with no file-system
 * call. Equal resolved strings canonicalise to the same path (one function of
 * one input), so that match accepts nothing the `realpath` comparison would
 * refuse. Only on a miss (a symlinked or otherwise aliased spelling) is every
 * candidate canonicalised, through the asynchronous `realpath`.
 */
export async function findRegisteredLocalRoot(
  environments: readonly Environment[],
  worktreePath: string,
  realpath?: (value: string) => Promise<string>,
): Promise<(Environment & { worktreePath: string }) | undefined> {
  const local = environments.filter(
    (candidate): candidate is Environment & { worktreePath: string } =>
      candidate.environmentType === "local" && !!candidate.worktreePath,
  );
  const requested = path.resolve(worktreePath);
  const exact = local.find((candidate) => path.resolve(candidate.worktreePath) === requested);
  if (exact) return exact;
  const canonical = await canonicalWorktreePathAsync(requested, realpath);
  for (const candidate of local) {
    if ((await canonicalWorktreePathAsync(candidate.worktreePath, realpath)) === canonical) {
      return candidate;
    }
  }
  return undefined;
}
