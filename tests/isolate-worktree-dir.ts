import { afterAll } from "bun:test";
import { realpathSync, rmSync } from "node:fs";
import { createOwnedTempDir, tempDirsSweptByRunner } from "./temp-sweep";
import { WORKTREE_DIRECTORY_PREFIX, sweepStaleWorktreeDirectories } from "./test-temp-sweeps";

// Unless the aggregate runner already swept for this whole run.
if (!tempDirsSweptByRunner()) sweepStaleWorktreeDirectories();

// Tests must never create worktrees in the user's real workspaces root. The
// backend falls back to `ORKESTRATOR_WORKTREE_DIR` when a command context has
// no `worktreeDir`, so point it at a temporary directory. It is assigned
// unconditionally because a value inherited from the shell names a real root.
// The path is canonical so worktree paths compare equal to Git's own output.
const worktreeDirectory = realpathSync(createOwnedTempDir(WORKTREE_DIRECTORY_PREFIX));
process.env.ORKESTRATOR_WORKTREE_DIR = worktreeDirectory;

// See isolate-git-config.ts for why both handlers are needed.
function removeWorktreeDirectory(): void {
  rmSync(worktreeDirectory, { recursive: true, force: true });
}
afterAll(removeWorktreeDirectory);
process.once("exit", removeWorktreeDirectory);
