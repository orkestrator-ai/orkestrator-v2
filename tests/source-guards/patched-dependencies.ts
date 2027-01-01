import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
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
 * patch is applied, each hunk matches its resulting lines. It reads only
 * the copies the workspaces actually link, because Bun never prunes store
 * entries a lockfile no longer names.
 *
 * Those links miss a copy that only another package depends on: a workspace
 * can keep its exact pin on the patched version while an upgraded library
 * brings in a newer, unpatched one. The unscoped check therefore also reads
 * every version `bun.lock` resolves for a patched package.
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
  version?: string;
  workspaces?: string[] | { packages?: string[] };
  patchedDependencies?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}

export function parsePatchedDependencies(manifest: Manifest): PatchedDependency[] {
  return Object.entries(manifest.patchedDependencies ?? {}).map(([key, patch]) => {
    // The version follows the last `@`; a scoped name starts with one.
    const at = key.lastIndexOf("@");
    return { key, name: key.slice(0, at), version: key.slice(at + 1), patch };
  });
}

interface PatchHunk {
  start: number;
  before: string[];
  after: string[];
}

interface PatchedFile {
  file: string;
  deleted: boolean;
  created: boolean;
  hunks: PatchHunk[];
}

/** Read the postimage of each text hunk, keeping its context and target position. */
function readPatch(patch: string): PatchedFile[] {
  const files: PatchedFile[] = [];
  for (const section of patch.split(/^diff --git .*$/m)) {
    if (!section.trim()) continue;
    const lines = section.split(/\r?\n/);
    const header = lines.findIndex((line) => line.startsWith("--- "));
    const oldPath = lines[header]?.slice(4).trim();
    const target = lines[header + 1];
    if (!oldPath || !target?.startsWith("+++ ")) return [];
    const newPath = target.slice(4).trim();
    const deleted = newPath === "/dev/null";
    const created = oldPath === "/dev/null";
    const file = deleted ? oldPath.replace(/^a\//, "") : newPath.replace(/^b\//, "");
    const hunks: PatchHunk[] = [];
    let index = header + 2;
    while (index < lines.length && lines[index] !== "") {
      const range = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(lines[index++] ?? "");
      if (!range) return [];
      const oldCount = Number(range[1] ?? 1);
      const newStart = Number(range[2]);
      const newCount = Number(range[3] ?? 1);
      const before: string[] = [];
      const after: string[] = [];
      while (before.length < oldCount || after.length < newCount) {
        const line = lines[index++];
        if (line === "\\ No newline at end of file") continue;
        if (line === undefined) return [];
        const prefix = line[0];
        if (prefix !== " " && prefix !== "+" && prefix !== "-") return [];
        if (prefix !== "+") before.push(line.slice(1));
        if (prefix !== "-") after.push(line.slice(1));
      }
      if (before.length !== oldCount || after.length !== newCount) return [];
      if (lines[index] === "\\ No newline at end of file") index++;
      hunks.push({ start: newCount === 0 ? newStart : newStart - 1, before, after });
    }
    if (hunks.length === 0) return [];
    files.push({ file, deleted, created, hunks });
  }
  return files;
}

function matchesAt(lines: string[], expected: string[], start: number): boolean {
  return expected.every((line, offset) => lines[start + offset] === line);
}

function hasPatchedHunks(content: string, { created, hunks }: PatchedFile): boolean {
  const lines = content.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  if (created && lines.length !== hunks.reduce((count, hunk) => count + hunk.after.length, 0))
    return false;
  return hunks.every(({ start, before, after }) => {
    if (after.length > 0) return matchesAt(lines, after, start);
    // With no postimage context, the deleted lines must be gone at that position.
    return !matchesAt(lines, before, start);
  });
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

const INSTALL_ADVICE = "run `mise exec -- bun install` (and rerun the tests)";

function readManifest(directory: string): Manifest {
  return JSON.parse(readFileSync(path.join(directory, "package.json"), "utf8")) as Manifest;
}

function requestsVersion(manifest: Manifest, { name, version }: PatchedDependency): boolean {
  return [
    manifest.dependencies,
    manifest.devDependencies,
    manifest.optionalDependencies,
    manifest.peerDependencies,
  ].some((dependencies) => dependencies?.[name] === version);
}

function resolveInstalledPackage(
  root: string,
  directory: string,
  name: string,
): string | undefined {
  const local = path.join(directory, "node_modules", name);
  const candidate = lstatSync(local, { throwIfNoEntry: false })
    ? local
    : path.join(root, "node_modules", name);
  try {
    return realpathSync(candidate);
  } catch {
    return undefined;
  }
}

/**
 * Versions of patched packages that `bun.lock` resolves and no patch covers.
 * Each `packages` entry starts with its resolution, `name@version`; a second
 * version of a package gets its own entry, keyed by the package that needs it.
 */
function unpatchedResolutions(root: string, dependencies: PatchedDependency[]): string[] {
  const lockfile = path.join(root, "bun.lock");
  if (!existsSync(lockfile)) return [];
  const { packages = {} } = Bun.JSONC.parse(readFileSync(lockfile, "utf8")) as {
    packages?: Record<string, [resolution: string, ...rest: unknown[]]>;
  };
  const names = new Set(dependencies.map(({ name }) => name));
  const patched = new Set(dependencies.map(({ key }) => key));
  return Object.entries(packages).flatMap(([entry, [resolution]]) => {
    const name = resolution.slice(0, resolution.indexOf("@", 1));
    if (!names.has(name) || patched.has(resolution)) return [];
    return [
      `bun.lock resolves ${resolution} (entry ${entry}), which no patch covers; recreate the ` +
        "patch for that version, or remove it if the version no longer needs it",
    ];
  });
}

/**
 * Reports stale patches in linked installs, optionally scoped to selected
 * suites and a package. Without selected suites it also reports versions in
 * `bun.lock` that no patch covers.
 */
export function checkPatchedDependencies(
  root: string,
  scope: { directories?: readonly string[]; packageName?: string } = {},
): string[] {
  const manifest = readManifest(root);
  const directories =
    scope.directories?.map((directory) => path.resolve(root, directory)) ??
    workspaceDirectories(root, manifest);
  const workspaces = directories.flatMap((directory) => {
    if (directory === root) return [{ directory, manifest }];
    if (!existsSync(path.join(directory, "package.json"))) return [];
    return [{ directory, manifest: readManifest(directory) }];
  });
  const dependencies = parsePatchedDependencies(manifest).filter(
    ({ name }) => !scope.packageName || scope.packageName === name,
  );
  const problems = scope.directories ? [] : unpatchedResolutions(root, dependencies);
  for (const dependency of dependencies) {
    const installed = new Set<string>();
    let versionProblem = false;
    for (const workspace of workspaces) {
      const { directory } = workspace;
      const requested = requestsVersion(workspace.manifest, dependency);
      const local = path.join(directory, "node_modules", dependency.name);
      if (!requested && !existsSync(local)) continue;
      const resolved = resolveInstalledPackage(root, directory, dependency.name);
      const version =
        resolved && existsSync(path.join(resolved, "package.json"))
          ? readManifest(resolved).version
          : undefined;
      if (resolved && version === dependency.version) {
        installed.add(resolved);
      } else if (requested) {
        const where = path.relative(root, directory) || ".";
        const problem = version
          ? `resolves to version ${version}`
          : "is not installed in node_modules";
        problems.push(`${dependency.key} (${where}) ${problem}; ${INSTALL_ADVICE}`);
        versionProblem = true;
      }
    }
    if (installed.size === 0) {
      if (!scope.directories && !versionProblem)
        problems.push(`${dependency.key} is not installed in node_modules; ${INSTALL_ADVICE}`);
      continue;
    }
    let patch: string;
    try {
      patch = readFileSync(path.join(root, dependency.patch), "utf8");
    } catch {
      problems.push(`${dependency.key}: its patch file ${dependency.patch} does not exist`);
      continue;
    }
    const files = readPatch(patch);
    if (files.length === 0) {
      problems.push(`${dependency.key}: ${dependency.patch} has no readable text hunks`);
      continue;
    }
    for (const directory of installed) {
      const where = path.relative(root, directory);
      for (const target of files) {
        const { file, deleted } = target;
        const targetPath = path.join(directory, file);
        const label = `${dependency.key} (${where})`;
        if (deleted) {
          if (lstatSync(targetPath, { throwIfNoEntry: false }))
            problems.push(
              `${label}: ${file} remains but ${dependency.patch} deletes it; ${INSTALL_ADVICE}`,
            );
          continue;
        }
        let content: string;
        try {
          content = readFileSync(targetPath, "utf8");
        } catch {
          problems.push(
            `${label} has no ${file}, which ${dependency.patch} patches; ${INSTALL_ADVICE}`,
          );
          continue;
        }
        if (!hasPatchedHunks(content, target))
          problems.push(
            `${label}: ${file} does not match the patched hunks in ${dependency.patch}; ${INSTALL_ADVICE}`,
          );
      }
    }
  }
  return problems;
}
