/**
 * Static import tracing over a checkout, shared by everything that asks which
 * tests a change can reach: the failure classifier
 * (`validation-failure-classifier.ts`) and the test list scanner
 * (`test-selection/scanner.ts`).
 *
 * {@link createImportTracer} executes inside the environment through
 * `bun -e`, so it is self-contained: it uses only its arguments, Node
 * built-ins reached through `req`, and the `Bun` global. Each caller ships its
 * source next to its own. Do not reference anything outside the function body.
 */

export interface ImportTracer {
  repositoryFiles: string[];
  isRepositoryFile(relative: string): boolean;
  readRepositoryText(relative: string, maxBytes?: number): string | null;
  /** Workspace package name to its directory. */
  packageDirectories: Map<string, string>;
  /** Files a `bunfig.toml` preloads into every Bun test. */
  preloads: string[];
  /** Whether a changed file is shared settings, a dependency list or test setup. */
  isGlobalChange(relative: string): boolean;
  isTestFile(relative: string): boolean;
  isCodeFile(relative: string): boolean;
  /** A test, or a file that only exists to support tests. */
  isHelperFile(relative: string): boolean;
  /**
   * The repository files `relative` imports, and the `packages` it imports from
   * outside; `incomplete` when a scan cannot see them all.
   */
  dependenciesOf(relative: string): { deps: string[]; incomplete: boolean; packages: string[] };
  dependencyCache: Map<string, { deps: string[]; incomplete: boolean }>;
  /** Bun's transpiler for a `ts` or `tsx` loader. */
  transpilerFor(loader: "ts" | "tsx"): any;
}

export function createImportTracer(
  root: string,
  req: any,
  outOfTime: () => boolean,
  /** Files a change removed. A relative import of one still leads to it. */
  removed: readonly string[] = [],
): ImportTracer {
  const fs = req("node:fs");
  const path = req("node:path");
  const childProcess = req("node:child_process");

  const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
  const CODE_FILE = /\.(?:[cm]?[jt]sx?)$/;
  const SKIPPED_DIRECTORIES = new Set([
    "node_modules",
    ".git",
    "dist",
    "build",
    "out",
    "output",
    "coverage",
    ".turbo",
    ".orkestrator",
    ".next",
  ]);

  function listRepositoryFiles(): string[] {
    const listed = childProcess.spawnSync(
      "git",
      ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
      { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 20_000 },
    );
    if (listed.status === 0 && typeof listed.stdout === "string") {
      return listed.stdout.split("\0").filter(Boolean);
    }
    // Not a Git checkout (or Git is missing): walk the tree instead, bounded.
    const files: string[] = [];
    const pending = [""];
    while (pending.length > 0 && files.length < 100_000 && !outOfTime()) {
      const directory = pending.pop()!;
      let entries: any[];
      try {
        entries = fs.readdirSync(path.join(root, directory), { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        const relative = directory ? `${directory}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          if (!SKIPPED_DIRECTORIES.has(entry.name)) pending.push(relative);
        } else if (entry.isFile()) {
          files.push(relative);
        }
      }
    }
    return files;
  }

  const repositoryFiles = listRepositoryFiles();
  const repositoryFileSet = new Set(repositoryFiles);
  const isRepositoryFile = (relative: string): boolean => repositoryFileSet.has(relative);
  function readRepositoryText(relative: string, maxBytes = 2 * 1024 * 1024): string | null {
    try {
      const absolute = path.join(root, relative);
      return fs.statSync(absolute).size <= maxBytes ? fs.readFileSync(absolute, "utf8") : null;
    } catch {
      return null;
    }
  }

  // Workspace package name -> directory, for output prefixed by a task runner
  // (`@scope/pkg:test: ...`), whose paths are relative to that package.
  const packageDirectories = new Map<string, string>();
  for (const file of repositoryFiles) {
    if (packageDirectories.size >= 500) break;
    if (!/(?:^|\/)package\.json$/.test(file) || file.includes("node_modules/")) continue;
    try {
      const manifest = JSON.parse(readRepositoryText(file, 512 * 1024) ?? "{}");
      if (typeof manifest.name === "string" && !packageDirectories.has(manifest.name)) {
        packageDirectories.set(manifest.name, path.posix.dirname(file));
      }
    } catch {
      // An unreadable manifest only loses its prefix mapping.
    }
  }

  const GLOBAL_CHANGE = [
    /(?:^|\/)package\.json$/,
    /(?:^|\/)(?:bun\.lockb?|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml)$/,
    /(?:^|\/)pnpm-workspace\.yaml$/,
    /(?:^|\/)tsconfig[^/]*\.json$/,
    /(?:^|\/)bunfig\.toml$/,
    /(?:^|\/)\.?mise\.toml$/,
    /(?:^|\/)turbo\.json$/,
    /(?:^|\/)\.env[^/]*$/,
    /(?:^|\/)[^/]*\.config\.[cm]?[jt]s$/,
    /(?:^|\/)tests?\/setup[^/]*$/,
    /(?:^|\/)patches\//,
  ];
  // Every bun test also loads the files a bunfig.toml preloads, so their
  // imports count as each test's own.
  const preloads: string[] = [];
  for (const file of repositoryFiles) {
    if (!/(?:^|\/)bunfig\.toml$/.test(file)) continue;
    const text = readRepositoryText(file, 256 * 1024) ?? "";
    const directory = path.posix.dirname(file);
    for (const match of text.matchAll(/preload\s*=\s*(\[[^\]]*\]|"[^"]*")/g)) {
      for (const entry of match[1]!.matchAll(/"([^"]+)"/g)) {
        const relative = path.posix.normalize(path.posix.join(directory, entry[1]!));
        if (isRepositoryFile(relative)) preloads.push(relative);
      }
    }
  }

  const BunRuntime = (globalThis as any).Bun;
  const transpilers = new Map<string, any>();
  const transpilerFor = (loader: "ts" | "tsx"): any => {
    let transpiler = transpilers.get(loader);
    if (!transpiler) {
      transpiler = new BunRuntime.Transpiler({ loader });
      transpilers.set(loader, transpiler);
    }
    return transpiler;
  };
  const builtins = new Set<string>(req("node:module").builtinModules ?? []);
  const workspaceNames = [...packageDirectories.keys()];
  type Dependencies = { deps: string[]; incomplete: boolean; packages: string[] };
  const dependencyCache = new Map<string, Dependencies>();

  const removedFiles = new Set(removed.filter((file) => !repositoryFileSet.has(file)));
  /** The removed file a relative import named, by the spellings that led to it. */
  function removedFile(specifier: string, relative: string): string | undefined {
    if (removedFiles.size === 0 || !/^\.{1,2}(?:\/|$)/.test(specifier)) return undefined;
    const target = path.posix.join(path.posix.dirname(relative), specifier.replace(/[?#].*$/, ""));
    // TypeScript is often imported by the name of the JavaScript it becomes.
    const source = target.replace(/\.([cm]?)js(x?)$/, ".$1ts$2");
    const extensions = ["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs", "json"];
    return [
      target,
      source,
      source.replace(/\.ts$/, ".tsx"),
      ...extensions.map((extension) => `${target}.${extension}`),
      ...extensions.map((extension) => path.posix.join(target, `index.${extension}`)),
    ].find((file) => removedFiles.has(file));
  }

  function dependenciesOf(relative: string): Dependencies {
    const cached = dependencyCache.get(relative);
    if (cached) return cached;
    const result: Dependencies = { deps: [], incomplete: false, packages: [] };
    dependencyCache.set(relative, result);
    if (!CODE_FILE.test(relative)) return result;
    if (!BunRuntime?.Transpiler || !BunRuntime?.resolveSync) {
      result.incomplete = true;
      return result;
    }
    const text = readRepositoryText(relative);
    if (text === null) {
      result.incomplete = true;
      return result;
    }
    // A static scan cannot prove what crosses a runtime or process boundary.
    if (
      /\b(?:import|require)\s*\(\s*(?![\s"'])/.test(text) ||
      /\b(?:spawn|spawnSync|exec|execSync|execFile|execFileSync|fork)\s*\(|\bBun\s*\.\s*(?:spawn|spawnSync)\b|child_process/.test(
        text,
      )
    ) {
      result.incomplete = true;
    }
    const loader = /\.[cm]?ts$/.test(relative) ? "ts" : "tsx";
    let imports: Array<{ path: string }>;
    try {
      imports = transpilerFor(loader).scanImports(text);
    } catch {
      result.incomplete = true;
      return result;
    }
    const directory = path.join(root, path.posix.dirname(relative));
    for (const { path: specifier } of imports) {
      if (/^(?:execa|cross-spawn|shelljs)(?:\/|$)/.test(specifier)) result.incomplete = true;
      if (/^(?:bun|node):/.test(specifier) || builtins.has(specifier)) continue;
      const outside = /^(?:@[^/]+\/)?[^./@][^/]*/.exec(specifier)?.[0];
      if (outside) result.packages.push(outside);
      let resolved: string;
      try {
        resolved = BunRuntime.resolveSync(specifier, directory);
      } catch {
        const gone = removedFile(specifier, relative);
        if (gone !== undefined) {
          result.deps.push(gone);
          continue;
        }
        const local =
          specifier.startsWith(".") ||
          specifier.startsWith("/") ||
          workspaceNames.some((name) => specifier === name || specifier.startsWith(`${name}/`));
        // A missing third-party package cannot be this branch's code.
        if (local) result.incomplete = true;
        continue;
      }
      if (!path.isAbsolute(resolved)) continue;
      let real = resolved;
      try {
        real = fs.realpathSync(resolved);
      } catch {
        // Keep the unresolved spelling.
      }
      if (!real.startsWith(`${root}/`)) continue;
      const dependency = real.slice(root.length + 1);
      if (dependency.includes("node_modules/")) continue;
      result.deps.push(dependency);
    }
    return result;
  }

  const HELPER_DIRECTORY =
    /(?:^|\/)(?:tests?|__tests__|testing|fixtures?|__fixtures__|mocks?|__mocks__|e2e)\//;
  const HELPER_BASENAME =
    /(?:^|[-_.])(?:tests?|testing|spec|fixtures?|mocks?|stubs?|fakes?)(?:[-_.])/;
  const isHelperFile = (relative: string): boolean =>
    TEST_FILE.test(relative) ||
    HELPER_DIRECTORY.test(relative) ||
    HELPER_BASENAME.test(path.posix.basename(relative));

  return {
    repositoryFiles,
    isRepositoryFile,
    readRepositoryText,
    packageDirectories,
    preloads,
    isGlobalChange: (file) =>
      GLOBAL_CHANGE.some((pattern) => pattern.test(file)) || preloads.includes(file),
    isTestFile: (file) => TEST_FILE.test(file),
    isCodeFile: (file) => CODE_FILE.test(file),
    isHelperFile,
    dependenciesOf,
    dependencyCache,
    transpilerFor,
  };
}
