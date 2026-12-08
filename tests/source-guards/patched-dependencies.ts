import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import path from "node:path";

/**
 * Whether every dependency the root manifest patches (`patchedDependencies`)
 * is installed with the patch file the checkout holds now.
 *
 * `bun.lock` records a patch by its path only, and Bun's isolated store names
 * the patched package's directory without the patch's content. A change to a
 * patch file therefore changes no lockfile line and no link: a worktree that
 * installed before the change and merged it afterwards keeps the old patched
 * copy until someone runs `bun install` again, and every test of the patched
 * behaviour then fails there and nowhere else. On 2026-12-08 a branch that
 * merged main after #2703 changed the react-virtuoso patch failed
 * `virtuoso-cancellation.test.tsx` that way (flake 10202).
 *
 * The check is content-based and needs no knowledge of Bun's hashes: once a
 * patch is applied, every line it adds is in the patched file. It reads only
 * the copies the workspaces actually link, because Bun never prunes store
 * entries a lockfile no longer names.
 */

export interface PatchedDependency {
  /** The manifest key, `name@version`. */
  key: string;
  name: string;
  version: string;
  /** Repository-relative path of the patch file. */
  patch: string;
}

interface Manifest {
  workspaces?: string[] | { packages?: string[] };
  patchedDependencies?: Record<string, string>;
}

export function parsePatchedDependencies(manifest: Manifest): PatchedDependency[] {
  return Object.entries(manifest.patchedDependencies ?? {}).map(([key, patch]) => {
    // The version follows the last `@`; a scoped name starts with one.
    const at = key.lastIndexOf("@");
    return { key, name: key.slice(0, at), version: key.slice(at + 1), patch };
  });
}

/**
 * The lines a unified diff adds, per target file (the path after `b/`),
 * without blank lines. A file the patch deletes has none.
 */
export function addedLinesByFile(patch: string): Map<string, string[]> {
  const added = new Map<string, string[]>();
  let current: string[] | null = null;
  let inHunk = false;
  for (const raw of patch.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line.startsWith("diff --git ")) {
      current = null;
      inHunk = false;
    } else if (!inHunk && line.startsWith("+++ ")) {
      const target = line.slice(4).trim();
      if (target === "/dev/null") current = null;
      else {
        const file = target.replace(/^b\//, "");
        current = added.get(file) ?? [];
        added.set(file, current);
      }
    } else if (line.startsWith("@@")) {
      inHunk = true;
    } else if (inHunk && current && line.startsWith("+") && line.slice(1).trim() !== "") {
      current.push(line.slice(1));
    }
  }
  return added;
}

/** Workspace directories, from the manifest's globs of the form `dir/*` or `dir`. */
function workspaceDirectories(root: string, manifest: Manifest): string[] {
  const globs = Array.isArray(manifest.workspaces)
    ? manifest.workspaces
    : (manifest.workspaces?.packages ?? []);
  const directories = [root];
  for (const glob of globs) {
    if (glob.endsWith("/*")) {
      const parent = path.join(root, glob.slice(0, -2));
      if (!existsSync(parent)) continue;
      for (const entry of readdirSync(parent, { withFileTypes: true }))
        if (entry.isDirectory()) directories.push(path.join(parent, entry.name));
    } else directories.push(path.join(root, glob));
  }
  return directories;
}

/**
 * The distinct installed copies of `name@version` that the root or a
 * workspace links as `node_modules/<name>`, as real paths.
 */
export function linkedPackageDirectories(
  root: string,
  manifest: Manifest,
  dependency: Pick<PatchedDependency, "name" | "version">,
): string[] {
  const found = new Set<string>();
  for (const directory of workspaceDirectories(root, manifest)) {
    const candidate = path.join(directory, "node_modules", dependency.name);
    let real: string;
    let version: unknown;
    try {
      real = realpathSync(candidate);
      version = (
        JSON.parse(readFileSync(path.join(real, "package.json"), "utf8")) as {
          version?: unknown;
        }
      ).version;
    } catch {
      continue;
    }
    if (version === dependency.version) found.add(real);
  }
  return [...found].sort();
}

const INSTALL_ADVICE = "run `mise exec -- bun install` (and rerun the tests)";

/** One line per patched dependency whose linked copy lacks its patch; empty when all are current. */
export function checkPatchedDependencies(root: string): string[] {
  const manifest = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as Manifest;
  const problems: string[] = [];
  for (const dependency of parsePatchedDependencies(manifest)) {
    let patch: string;
    try {
      patch = readFileSync(path.join(root, dependency.patch), "utf8");
    } catch {
      problems.push(`${dependency.key}: its patch file ${dependency.patch} does not exist`);
      continue;
    }
    const added = addedLinesByFile(patch);
    if (added.size === 0) {
      problems.push(`${dependency.key}: ${dependency.patch} adds no lines this check can read`);
      continue;
    }
    const installed = linkedPackageDirectories(root, manifest, dependency);
    if (installed.length === 0) {
      problems.push(`${dependency.key} is not installed in node_modules; ${INSTALL_ADVICE}`);
      continue;
    }
    for (const directory of installed) {
      const where = path.relative(root, directory) || ".";
      for (const [file, lines] of added) {
        let content: string;
        try {
          content = readFileSync(path.join(directory, file), "utf8");
        } catch {
          problems.push(
            `${dependency.key} (${where}) has no ${file}, which ${dependency.patch} patches; ${INSTALL_ADVICE}`,
          );
          continue;
        }
        const missing = lines.filter((line) => !content.includes(line)).length;
        if (missing > 0)
          problems.push(
            `${dependency.key} (${where}): ${file} lacks ${missing} of the ${lines.length} lines ` +
              `${dependency.patch} adds, so it was installed with an older patch; ${INSTALL_ADVICE}`,
          );
      }
    }
  }
  return problems;
}
