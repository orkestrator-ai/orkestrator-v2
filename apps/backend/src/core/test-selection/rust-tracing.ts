/**
 * Finds a repository's Rust packages, the files each one is built from and the
 * tests it holds, by reading files only: Cargo does not have to be installed.
 *
 * {@link createRustTracer} runs inside the environment beside the scan
 * (`scanner.ts`), so it is self-contained: only its arguments, Node built-ins
 * reached through `req`, and the `Bun` global.
 */
import type { ImportTracer } from "../import-tracing.js";
import type { TestFileRun } from "./python-tracing.js";

export interface RustPackage {
  name: string;
  /** Its directory, from the repository root. */
  directory: string;
  /** The directory of the workspace it is built in, which may be its own. */
  workspace: string;
  /** Names of the packages it depends on. */
  dependencies: string[];
  /** Those it takes from its workspace's own list. */
  inherited: string[];
}

export interface RustTracer {
  packages: RustPackage[];
  /** Rust files that hold a test. */
  tests: string[];
  isTestFile(file: string): boolean;
  /** The packages a file is a part of. A shared source file can belong to several. */
  packagesOf(file: string): RustPackage[];
  /** Whether a file is the root of an integration test, or a module only that test uses. */
  isIntegrationTest(file: string): boolean;
  hasTests(target: RustPackage): boolean;
  /** Runs every test of a package, from the repository root. */
  commandOf(target: RustPackage): string;
  /** Packages of the repository that depend on this one, at any distance. */
  dependentsOf(target: RustPackage): RustPackage[];
  /** Whether a change to the file can reach the package through its dependencies. */
  reaches(target: RustPackage, file: string): boolean;
  runOf(file: string): TestFileRun | null;
}

export function createRustTracer(
  req: any,
  tracer: Pick<ImportTracer, "repositoryFiles" | "isRepositoryFile" | "readRepositoryText">,
): RustTracer {
  const posix = req("node:path").posix;
  const { isRepositoryFile } = tracer;
  const texts = new Map<string, string>();
  const read = (file: string): string => {
    let text = texts.get(file);
    if (text === undefined) {
      text = tracer.readRepositoryText(file) ?? "";
      texts.set(file, text);
    }
    return text;
  };
  const join = (directory: string, name: string): string =>
    posix.normalize(posix.join(directory, name));
  const within = (file: string, directory: string): boolean =>
    directory === "." || file === directory || file.startsWith(`${directory}/`);
  const list = (value: unknown): any[] => (Array.isArray(value) ? value : []);
  const strings = (value: unknown): string[] =>
    list(value).filter((entry): entry is string => typeof entry === "string");

  // ------------------------------------------------------------------ packages
  interface Known extends RustPackage {
    /** Integration tests by the file they start at. */
    targets: Map<string, { name: string; features: string[] }>;
    /** Folders outside its directory that it is built from. */
    outside: string[];
  }
  const manifests = new Map<string, any>();
  for (const file of tracer.repositoryFiles) {
    if (!/(?:^|\/)Cargo\.toml$/.test(file)) continue;
    try {
      const manifest = (globalThis as any).Bun.TOML.parse(read(file));
      if (manifest) manifests.set(posix.dirname(file), manifest);
    } catch {
      // Its files then have no package, and are named as not covered.
    }
  }
  const rustFiles =
    manifests.size > 0 ? tracer.repositoryFiles.filter((file) => file.endsWith(".rs")) : [];

  function workspaceOf(directory: string, manifest: any): string {
    const named = manifest.package?.workspace;
    if (typeof named === "string") return join(directory, named);
    for (let above = directory; ; above = posix.dirname(above)) {
      const workspace = manifests.get(above)?.workspace;
      if (workspace) {
        const excluded = strings(workspace.exclude).some((entry) =>
          within(directory, join(above, entry)),
        );
        if (!excluded || above === directory) return above;
      }
      if (above === ".") return directory;
    }
  }
  function dependenciesIn(manifest: any): { all: string[]; inherited: string[] } {
    const all = new Set<string>();
    const inherited = new Set<string>();
    const tables = [manifest, ...Object.values(manifest.target ?? {})] as any[];
    for (const table of tables) {
      for (const kind of ["dependencies", "dev-dependencies", "build-dependencies"]) {
        for (const [key, value] of Object.entries(table?.[kind] ?? {}) as [string, any][]) {
          all.add(typeof value?.package === "string" ? value.package : key);
          if (value?.workspace === true) inherited.add(key);
        }
      }
    }
    return { all: [...all], inherited: [...inherited] };
  }
  const packages: Known[] = [];
  for (const [directory, manifest] of manifests) {
    const name = manifest.package?.name;
    if (typeof name !== "string") continue;
    const targets: Known["targets"] = new Map();
    if (manifest.package.autotests !== false) {
      const prefix = directory === "." ? "tests/" : `${directory}/tests/`;
      for (const file of rustFiles) {
        if (!file.startsWith(prefix)) continue;
        const found = /^([^/]+)(?:\.rs|\/main\.rs)$/.exec(file.slice(prefix.length));
        if (found) targets.set(file, { name: found[1]!, features: [] });
      }
    }
    for (const test of list(manifest.test)) {
      if (typeof test?.name !== "string") continue;
      const file = [
        typeof test.path === "string" ? test.path : null,
        `tests/${test.name}.rs`,
        `tests/${test.name}/main.rs`,
      ]
        .filter((entry): entry is string => entry !== null)
        .map((entry) => join(directory, entry))
        .find(isRepositoryFile);
      if (file)
        targets.set(file, { name: test.name, features: strings(test["required-features"]) });
    }
    const paths = [
      manifest.lib?.path,
      manifest.package.build,
      ...["bin", "test", "example", "bench"].flatMap((kind) =>
        list(manifest[kind]).map((entry) => entry?.path),
      ),
    ].filter((entry): entry is string => typeof entry === "string");
    const { all, inherited } = dependenciesIn(manifest);
    packages.push({
      name,
      directory,
      workspace: workspaceOf(directory, manifest),
      dependencies: all,
      inherited,
      targets,
      outside: [
        ...new Set(
          paths
            .map((entry) => join(directory, entry))
            .filter((entry) => !entry.startsWith("..") && !within(entry, directory))
            .map((entry) => posix.dirname(entry)),
        ),
      ],
    });
  }

  const nearestCache = new Map<string, Known | null>();
  function nearest(directory: string): Known | null {
    const known = nearestCache.get(directory);
    if (known !== undefined) return known;
    const own = packages.find((entry) => entry.directory === directory);
    const found = own ?? (directory === "." ? null : nearest(posix.dirname(directory)));
    nearestCache.set(directory, found);
    return found;
  }
  function builtFrom(file: string): Known[] {
    const own = nearest(posix.dirname(file));
    return [
      ...(own ? [own] : []),
      ...packages.filter(
        (entry) =>
          entry !== own &&
          entry.outside.some((directory) => within(posix.dirname(file), directory)),
      ),
    ];
  }

  // Files a package's code takes in by path: modules, embedded files and what
  // its build script watches.
  const taken = new Map<string, Set<Known>>();
  const hasTest = new Set<string>();
  const TEST =
    /#\[\s*(?:\w+\s*::\s*)*(?:test|rstest|test_case|quickcheck|wasm_bindgen_test|proptest)\b/;
  /** Whether a documentation comment holds an example Cargo runs. */
  function hasDocumentationTest(text: string): boolean {
    let open = false;
    for (const match of text.matchAll(/^\s*\/\/[/!]\s*```([^\n]*)$/gm)) {
      if (
        !open &&
        /^\s*(?:(?:rust|should_panic|no_run|compile_fail|edition\d+)[\s,]*)*$/.test(match[1]!)
      ) {
        return true;
      }
      open = !open;
    }
    return false;
  }
  for (const file of rustFiles) {
    const text = read(file);
    if (TEST.test(text) || (text.includes("```") && hasDocumentationTest(text))) hasTest.add(file);
    if (!/#\[path|include|rerun-if-changed/.test(text)) continue;
    const owners = builtFrom(file);
    if (owners.length === 0) continue;
    const take = (directory: string, relative: string): void => {
      const target = join(directory, relative);
      const known = taken.get(target) ?? new Set<Known>();
      for (const owner of owners) known.add(owner);
      taken.set(target, known);
    };
    for (const match of text.matchAll(
      /#\[path\s*=\s*"([^"]+)"\]|\binclude(?:_str|_bytes|_dir)?!\s*\(\s*"([^"]+)"/g,
    )) {
      take(posix.dirname(file), (match[1] ?? match[2])!);
    }
    for (const match of text.matchAll(
      /env!\s*\(\s*"CARGO_MANIFEST_DIR"\s*\)\s*,\s*"\/?([^"]+)"|rerun-if-changed=([^"\s\\]+)/g,
    )) {
      for (const owner of owners) take(owner.directory, (match[1] ?? match[2])!);
    }
  }
  const takenBy = (file: string): Known[] => {
    const found: Known[] = [];
    for (let entry = file; entry !== "."; entry = posix.dirname(entry)) {
      found.push(...(taken.get(entry) ?? []));
    }
    return found;
  };

  function packagesOf(file: string): Known[] {
    if (packages.length === 0) return [];
    const found = takenBy(file);
    const own = nearest(posix.dirname(file));
    const relative = own ? posix.relative(own.directory, file) : "";
    if (file.endsWith(".rs")) found.push(...builtFrom(file));
    else if (
      own &&
      (relative === "Cargo.toml" ||
        // Data its tests or sources read. Other languages have tests of their own.
        (/^(?:tests|src)\//.test(relative) && !/\.(?:md|py|[cm]?[jt]sx?|vue|css|html)$/.test(file)))
    ) {
      found.push(own);
    }
    return [...new Set(found)];
  }

  const targetOf = (file: string): { owner: Known; name: string; features: string[] } | null => {
    for (const owner of packages) {
      const target = owner.targets.get(file);
      if (target) return { owner, ...target };
      // `tests/api/users.rs` is a module of `tests/api/main.rs`.
      for (const [start, entry] of owner.targets) {
        if (posix.basename(start) === "main.rs" && within(file, posix.dirname(start))) {
          return file.endsWith(".rs") ? { owner, ...entry } : null;
        }
      }
    }
    return null;
  };

  const quote = (value: string): string =>
    /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", `'"'"'`)}'`;
  const testCommand = (target: RustPackage): string => `cargo test -p ${quote(target.name)}`;
  const files = new Map<Known, string[]>();
  for (const file of hasTest) {
    for (const owner of builtFrom(file)) files.set(owner, [...(files.get(owner) ?? []), file]);
  }

  return {
    packages,
    tests: [...hasTest].sort(),
    isTestFile: (file) => hasTest.has(file),
    packagesOf,
    isIntegrationTest: (file) => targetOf(file) !== null,
    hasTests: (target) => (files.get(target as Known)?.length ?? 0) > 0,
    // The folder decides the toolchain and Cargo settings in force.
    commandOf: (target) =>
      `${target.workspace === "." ? "" : `cd ${quote(target.workspace)} && `}${testCommand(target)}`,
    dependentsOf(target) {
      const found = new Set<RustPackage>();
      const queue = [target];
      for (let next = 0; next < queue.length; next += 1) {
        for (const entry of packages) {
          if (entry === target || found.has(entry)) continue;
          if (!entry.dependencies.includes(queue[next]!.name)) continue;
          found.add(entry);
          queue.push(entry);
        }
      }
      return [...found];
    },
    reaches(target, file) {
      const changed = new Set(packagesOf(file).map((entry) => entry.name));
      if (/(?:^|\/)(?:Cargo\.(?:toml|lock)|rust-toolchain(?:\.toml)?|\.cargo\/.*)$/.test(file)) {
        return true;
      }
      const seen = new Set<string>([target.name]);
      const queue: string[] = [target.name];
      for (let next = 0; next < queue.length; next += 1) {
        if (changed.has(queue[next]!)) return true;
        for (const name of packages.find((entry) => entry.name === queue[next])?.dependencies ??
          []) {
          if (seen.has(name)) continue;
          seen.add(name);
          queue.push(name);
        }
      }
      return false;
    },
    runOf(file) {
      if (!file.endsWith(".rs")) return null;
      const target = targetOf(file);
      const owner = target?.owner ?? builtFrom(file)[0];
      if (!owner) return null;
      return {
        command: `${testCommand(owner)} {files}`,
        cwd: owner.workspace,
        args: target
          ? [
              "--test",
              target.name,
              ...(target.features.length > 0 ? ["--features", target.features.join(",")] : []),
            ]
          : [],
        byDefault: target === null || target.features.length === 0,
      };
    },
  };
}
