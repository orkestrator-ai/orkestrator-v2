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
const CODE = /\.[cm]?[jt]sx?$/;
/** A quoted path that climbs out of its directory, or names a tree from the repository root. */
const RELATIVE = /["'`]((?:\.\.?\/)+[^"'`\s$]*)["'`]/g;
const FROM_ROOT = /["'`]((?:apps|docs|e2e|tests)\/[^"'`\s$]*)["'`]/g;
/**
 * A file at the repository root, joined to a variable named for it. A bare
 * `"README.md"` anywhere else is nearly always a fixture's own file, so a test
 * that reaches a root file another way must name it in a relative literal.
 */
const ROOT_FILE = /\b(?:join|resolve)\(\s*repo(?:sitory)?_?root\s*,\s*["'`]([^"'`/\s$]+)["'`]/gi;
/** Tests whose repository-root paths are sample data, never read. */
const SAMPLE_PATHS = [
  "apps/backend/src/core/validation-failure-classifier.test.ts",
  "apps/backend/src/core/worktrees/watcher-split.test.ts",
  "packages/protocol/src/permission-rules.test.ts",
];
/** Files a shard reads as text and never runs, so their `@/` imports are not loaded. */
const TEXT_ONLY = ["apps/web/src/lib/backend.ts"];
/** Trees whose tsconfig maps `@/*` to the web app's sources. */
const WEB_ALIAS_TREES = ["apps/web", "apps/web-public", "e2e"];
const COMMENT = /^\s*(?:\/\/|\/?\*)/;

const transpilers = {
  ts: new Bun.Transpiler({ loader: "ts" }),
  tsx: new Bun.Transpiler({ loader: "tsx" }),
};

/** The `@/` modules a web source loads at run time; type-only imports are erased. */
function aliasImports(file: string, source: string): string[] {
  if (!source.includes("@/") || !CODE.test(file) || !under(WEB_ALIAS_TREES, file)) return [];
  return transpilers[file.endsWith("x") ? "tsx" : "ts"]
    .scanImports(source)
    .map(({ path }) => path)
    .filter((path) => path.startsWith("@/"));
}

function under(dirs: readonly string[], file: string): boolean {
  return dirs.some((dir) => file.startsWith(`${dir}/`));
}

/** The repository files a scan sees. */
export interface ShardSourceTree {
  files: ReadonlySet<string>;
  /** A file's text, or `undefined` when the checkout no longer has it. */
  read(file: string): string | undefined;
}

/** The tracked files of this checkout. */
export function checkoutTree(): ShardSourceTree {
  const listed = spawnSync("git", ["ls-files", "-z"], { cwd: repoRoot, encoding: "utf8" });
  if (listed.status !== 0) throw new Error(`git ls-files failed: ${listed.stderr}`);
  return {
    files: new Set(listed.stdout.split("\0").filter(Boolean)),
    read(file) {
      try {
        return readFileSync(join(repoRoot, file), "utf8");
      } catch (error) {
        // Deleted in this checkout but not yet committed.
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }
    },
  };
}

/**
 * Files outside a shard's packages, in a tree its flag ignores, that its
 * sources (and, in turn, every file those reach) import or name by path. Each
 * maps to the file that names it. A path built at run time is not seen, so a
 * test that needs another package's file should name it in one literal. A
 * runtime `@/` import that resolves to no tracked file throws.
 */
export function ignoredShardInputs(
  flag: ShardFlag,
  tree: ShardSourceTree = checkoutTree(),
): Map<string, string> {
  const tracked = tree.files;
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
  /** Whether each file reached so far may run; one only read as text may later prove to. */
  const runs = new Map<string, boolean>();
  const queue: string[] = [];
  const reach = (file: string, mayRun: boolean) => {
    if (!SOURCE.test(file) || runs.get(file) || runs.get(file) === mayRun) return;
    runs.set(file, mayRun);
    queue.push(file);
  };
  for (const file of tracked) if (under(packages, file)) reach(file, true);
  for (let file = queue.pop(); file; file = queue.pop()) {
    const source = tree.read(file);
    if (source === undefined) continue;
    const mayRun = runs.get(file)! && !TEXT_ONLY.includes(file);
    const visit = (path: string) => {
      const target = path.endsWith("/*") ? path : resolve(normalize(path));
      if (!target || under(packages, target)) return;
      if (!found.has(target) && ignored.some((glob) => glob.match(target))) {
        found.set(target, file!);
      }
      reach(target, mayRun);
    };
    if (mayRun) {
      for (const specifier of aliasImports(file, source)) {
        const path = join("apps/web/src", specifier.slice(2));
        if (!resolve(path))
          throw new Error(`${file} imports ${specifier}, which is no tracked file`);
        visit(path);
      }
    }
    // Only a shard's own code names paths from the repository root.
    const fromRoot = under(packages, file) && !SAMPLE_PATHS.includes(file);
    for (const line of source.split("\n")) {
      if (COMMENT.test(line)) continue;
      if (fromRoot) for (const match of line.matchAll(ROOT_FILE)) visit(match[1]!);
      if (!line.includes("/")) continue;
      for (const match of line.matchAll(RELATIVE)) {
        const path = join(dirname(file), match[1]!);
        // A directory reached this way may be read whole.
        visit(directories.has(path.replace(/\/$/, "")) ? join(path, "*") : path);
      }
      if (fromRoot) for (const match of line.matchAll(FROM_ROOT)) visit(match[1]!);
    }
  }
  return found;
}
