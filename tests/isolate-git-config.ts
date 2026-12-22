import { afterAll } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createOwnedTempDir, tempDirsSweptByRunner } from "./temp-sweep";
import { GIT_CONFIG_DIRECTORY_PREFIX, sweepStaleGitConfigDirectories } from "./test-temp-sweeps";

// Remove directories left by test processes that exited without cleaning up,
// unless the aggregate runner already did for this whole run.
if (!tempDirsSweptByRunner()) sweepStaleGitConfigDirectories();

// Tests must never read from or write to the developer's global Git config.
// A test that needs `git config --global` must override this with a path inside
// its own temporary directory. A real temporary file is required here: Git
// treats /dev/null as a read-only suppression hint but falls back to the normal
// global path when asked to write.
const gitConfigDirectory = createOwnedTempDir(GIT_CONFIG_DIRECTORY_PREFIX);
process.env.GIT_CONFIG_GLOBAL = join(gitConfigDirectory, "config");
// Fixture repositories must never start a git fsmonitor daemon: nothing stops
// one when the temporary repository is deleted, so each would outlive the run.
// A test that needs fsmonitor sets it in its own repository's config.
// Nor background maintenance: a commit or a push starts it detached, and its
// `objects/maintenance.lock` comes and goes while a fixture is being copied or
// removed, which fails the copy with ENOENT (flake 9936).
writeFileSync(
  process.env.GIT_CONFIG_GLOBAL,
  "[core]\n\tfsmonitor = false\n[maintenance]\n\tauto = false\n[gc]\n\tauto = 0\n",
);

// Configuration carried in the environment outranks that file. A portable
// worker's shell sets `include.path` this way, which would give every fixture
// the host's GitHub login. A test that needs such entries sets its own.
for (const key of Object.keys(process.env)) {
  if (/^GIT_CONFIG_(?:COUNT|PARAMETERS|KEY_\d+|VALUE_\d+)$/.test(key)) delete process.env[key];
}

// `bun test` does not deliver `exit` to preload handlers, and under
// `--parallel` it evaluates the preload again for every file in the same
// worker. A preload-level `afterAll` runs once after the tests that
// evaluation served, so it is the handler that actually cleans up; the `exit`
// handler covers any other runner.
function removeGitConfigDirectory(): void {
  rmSync(gitConfigDirectory, { recursive: true, force: true });
}
afterAll(removeGitConfigDirectory);
process.once("exit", removeGitConfigDirectory);
