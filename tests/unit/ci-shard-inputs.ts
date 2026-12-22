import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { SHARD_IGNORED_PATHS, type ShardFlag } from "../../scripts/ci-changes";

const repoRoot = join(import.meta.dir, "..", "..");

/** The packages whose suites each gated shard runs. */
export const SHARD_PACKAGES: Record<ShardFlag, readonly string[]> = {
  "test-backend": ["apps/backend"],
  "test-workspace": [
    "apps/web",
    "apps/web-public",
    "apps/desktop",
    "packages/cli",
    "packages/protocol",
    "packages/toolchain",
  ],
};

const SOURCE = /\.(?:[cm]?[jt]sx?|json|toml)$/;
/** A quoted path that climbs out of its directory, or names a tree from the repository root. */
const RELATIVE = /["'`]((?:\.\.?\/)+[^"'`\s$]*)["'`]/g;
const FROM_ROOT = /["'`]((?:apps|docs|e2e|tests)\/[^"'`\s$]*)["'`]/g;
/** Tests whose repository-root paths are sample data, never read. */
const SAMPLE_PATHS = [
  "apps/backend/src/core/validation-failure-classifier.test.ts",
  "apps/backend/src/core/worktrees/watcher-split.test.ts",
  "packages/protocol/src/permission-rules.test.ts",
];
const COMMENT = /^\s*(?:\/\/|\/?\*)/;

function under(dirs: readonly string[], file: string): boolean {
  return dirs.some((dir) => file.startsWith(`${dir}/`));
}

/**
 * Files outside a shard's packages, in a tree its flag ignores, that its
 * sources (and, in turn, those files) import or name by path. Each maps to the
 * file that names it. A path built at run time is not seen, so a test that
 * needs another package's file should name it in one literal.
 */
export function ignoredShardInputs(flag: ShardFlag): Map<string, string> {
  const listed = spawnSync("git", ["ls-files", "-z"], { cwd: repoRoot, encoding: "utf8" });
  if (listed.status !== 0) throw new Error(`git ls-files failed: ${listed.stderr}`);
  const tracked = new Set(listed.stdout.split("\0").filter(Boolean));
  const directories = new Set<string>();
  for (const file of tracked) {
    for (let dir = dirname(file); dir !== "."; dir = dirname(dir)) directories.add(dir);
  }
  const packages = SHARD_PACKAGES[flag];
  const ignored = SHARD_IGNORED_PATHS[flag].ignore.map((pattern) => new Bun.Glob(pattern));

  const resolve = (path: string): string | undefined => {
    const stem = path.replace(/\.[cm]?jsx?$/, "");
    return [path, `${stem}.ts`, `${stem}.tsx`, `${path}/index.ts`, `${path}/index.tsx`].find(
      (candidate) => tracked.has(candidate),
    );
  };
  const found = new Map<string, string>();
  const queue = [...tracked].filter((file) => under(packages, file) && SOURCE.test(file));
  for (let file = queue.pop(); file; file = queue.pop()) {
    let source: string;
    try {
      source = readFileSync(join(repoRoot, file), "utf8");
    } catch (error) {
      // Deleted in this checkout but not yet committed.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    // Only a shard's own code names paths from the repository root.
    const fromRoot = under(packages, file) && !SAMPLE_PATHS.includes(file);
    for (const line of source.split("\n")) {
      if (!line.includes("/") || COMMENT.test(line)) continue;
      const paths = [
        ...Array.from(line.matchAll(RELATIVE), (match) => {
          const path = join(dirname(file!), match[1]!);
          // A directory reached this way may be read whole.
          return directories.has(path.replace(/\/$/, "")) ? join(path, "*") : path;
        }),
        ...(fromRoot ? Array.from(line.matchAll(FROM_ROOT), (match) => match[1]!) : []),
      ];
      for (const path of paths) {
        const target = path.endsWith("/*") ? path : resolve(normalize(path));
        if (!target || found.has(target) || under(packages, target)) continue;
        if (!ignored.some((glob) => glob.match(target))) continue;
        found.set(target, file);
        if (SOURCE.test(target)) queue.push(target);
      }
    }
  }
  return found;
}
