/**
 * Reads what a change to a shared file really changes: a manifest whose version
 * or scripts moved concerns few tests, a changed dependency concerns the
 * packages that use it, and a change to the test setup reaches every test under
 * it. Decided from the two versions of the file, never from its name alone.
 *
 * {@link createSettingsReader} runs inside the environment beside the scan
 * (`scanner.ts`), so it is self-contained: only its arguments, Node built-ins
 * reached through `req`, and the `Bun` global.
 */
import type { ImportTracer } from "../import-tracing.js";
import type { PythonTracer } from "./python-tracing.js";
import type { RustTracer } from "./rust-tracing.js";

export interface SettingsChange {
  file: string;
  /** Changed dependencies, with the directory of each package that declares them. */
  dependencies: Array<{ name: string; directories: string[] }>;
  /** Whose dependencies those are. One folder may hold a package of each language. */
  language: "javascript" | "python" | "rust";
  /** The directories of the Rust packages that use a changed dependency. */
  rustPackages: string[];
  /** Changed packages no manifest here names, so nothing says who uses them. */
  indirect: string[];
  /** Changed, added or removed scripts or tasks. */
  scripts: string[];
  /** Files behind an entry point that was added, moved or removed. */
  entryPoints: string[];
  /** Directories whose tests start with this setting. Empty when it is no test setup. */
  setup: string[];
  /** Set when a lock file changed in a way that names no package. */
  unread?: true;
}

export interface SettingsReader {
  /** Whether a changed file is shared settings, a dependency list or test setup. */
  isSettings(file: string): boolean;
  read(file: string, before: string | null, after: string | null): SettingsChange;
}

export function createSettingsReader(
  req: any,
  tracer: Pick<
    ImportTracer,
    | "repositoryFiles"
    | "isRepositoryFile"
    | "readRepositoryText"
    | "isGlobalChange"
    | "preloads"
    | "isCodeFile"
    | "isHelperFile"
    | "dependenciesOf"
  >,
  python: Pick<PythonTracer, "projectOf" | "tests">,
  rust: Pick<RustTracer, "packages">,
): SettingsReader {
  const posix = req("node:path").posix;
  const { isRepositoryFile } = tracer;
  const JS_LOCK =
    /^(?:bun\.lockb?|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml)$/;
  const PYTHON_LOCK = /^(?:uv\.lock|poetry\.lock|pdm\.lock|Pipfile\.lock)$/;
  const REQUIREMENTS =
    /(?:^|\/)(?:[\w-]*requirements[\w-]*\.(?:txt|in)|requirements\/[\w-]+\.(?:txt|in))$/;
  const PYTHON_SETUP =
    /^(?:pytest\.ini|tox\.ini|setup\.cfg|setup\.py|conftest\.py|Pipfile|noxfile\.py)$/;
  const RUST_SETUP = /(?:^|\/)(?:rust-toolchain(?:\.toml)?|\.cargo\/config(?:\.toml)?)$/;
  const nameOf = (file: string): string => posix.basename(file);
  const isPatch = (file: string): boolean => /(?:^|\/)patches\/[^/]+$/.test(file);
  const isPythonSettings = (file: string): boolean =>
    python.tests.length > 0 &&
    (nameOf(file) === "pyproject.toml" ||
      PYTHON_LOCK.test(nameOf(file)) ||
      PYTHON_SETUP.test(nameOf(file)) ||
      REQUIREMENTS.test(file));
  const isRustSettings = (file: string): boolean =>
    rust.packages.length > 0 &&
    (/^Cargo\.(?:toml|lock)$/.test(nameOf(file)) || RUST_SETUP.test(file));

  const record = (value: unknown): Record<string, any> =>
    typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, any>)
      : {};
  const parse = (text: string | null, format: "json" | "toml"): Record<string, any> | null => {
    if (text === null) return {};
    try {
      return record(
        format === "json" ? JSON.parse(text) : (globalThis as any).Bun.TOML.parse(text),
      );
    } catch {
      return null;
    }
  };
  /** Keys whose values differ between two records. */
  const changedKeys = (before: unknown, after: unknown): string[] => {
    const [left, right] = [record(before), record(after)];
    return [...new Set([...Object.keys(left), ...Object.keys(right)])].filter(
      (key) => JSON.stringify(left[key]) !== JSON.stringify(right[key]),
    );
  };

  const GROUPS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];
  /** Fields that name packages for the whole repository, whoever uses them. */
  const SHARED = ["overrides", "resolutions", "patchedDependencies", "catalog", "catalogs"];
  /** What each `package.json` declares, by its directory. */
  const declared = new Map<string, Set<string>>();
  for (const file of tracer.repositoryFiles) {
    if (nameOf(file) !== "package.json" || declared.size >= 2_000) continue;
    const manifest = parse(tracer.readRepositoryText(file, 512 * 1024), "json") ?? {};
    declared.set(
      posix.dirname(file),
      new Set(GROUPS.flatMap((group) => Object.keys(record(manifest[group])))),
    );
  }
  const users = (name: string): string[] =>
    [...declared].filter(([, names]) => names.has(name)).map(([directory]) => directory);
  /** `zod@3.1.0`, `@scope/name@npm:1` and `zod@^3` all name a package. */
  const bareName = (text: string): string => /^@?[^@]+/.exec(text)?.[0] ?? text;

  const targetsOf = (value: unknown): string[] =>
    typeof value === "string" ? [value] : Object.values(record(value)).flatMap(targetsOf);

  /** Lines only one of the two versions holds. */
  function changedLines(before: string | null, after: string | null): string[] {
    const [left, right] = [(before ?? "").split("\n"), (after ?? "").split("\n")];
    const [inLeft, inRight] = [new Set(left), new Set(right)];
    return [
      ...left.filter((line) => !inRight.has(line)),
      ...right.filter((line) => !inLeft.has(line)),
    ];
  }
  /** `name` to `version` of each `[[package]]` block of a TOML lock file. */
  function lockedVersions(text: string | null): Record<string, string> {
    const found: Record<string, string> = {};
    for (const block of (text ?? "").split(/^\[\[package\]\]\s*$/m).slice(1)) {
      const name = /^name = "([^"]+)"/m.exec(block)?.[1];
      const version = /^version = "([^"]+)"/m.exec(block)?.[1];
      // A package of the repository itself has no source outside it.
      const own = /^source = \{ (?:editable|virtual|directory)/m.test(block);
      if (name && !own) found[name] = `${found[name] ?? ""} ${version ?? ""}`;
    }
    return found;
  }

  /** `name` to its entry in a `yarn.lock`, whose version may change under an unchanged name. */
  function yarnEntries(text: string | null): Record<string, string> {
    const found: Record<string, string> = {};
    for (const match of (text ?? "").matchAll(
      /^([^\s#][^\n]*):[ \t]*\r?\n((?:[ \t]+[^\n]*\n?)*)/gm,
    )) {
      // A package of the repository itself, or the file's own version.
      if (/@workspace:|^__metadata$/.test(match[1]!)) continue;
      const names = match[1]!.replace(/"/g, "").split(/\s*,\s*/);
      for (const name of new Set(names.map(bareName)))
        found[name] = `${found[name] ?? ""}${match[0]}`;
    }
    return found;
  }
  /** `name` to its entries in a `package-lock.json`; null when it cannot be read. */
  function npmEntries(text: string | null): Record<string, string> | null {
    const lock = parse(text, "json");
    if (!lock) return null;
    const found: Record<string, string> = {};
    const entries = lock.packages
      ? Object.entries(record(lock.packages)).filter(([key]) => key.includes("node_modules/"))
      : Object.entries(record(lock.dependencies));
    for (const [key, value] of entries) {
      const name = key.replace(/^.*node_modules\//, "");
      found[name] = `${found[name] ?? ""}${key}${JSON.stringify(value)}`;
    }
    return found;
  }

  /** Every file a test preload loads through other helpers, with the preloads that do. */
  let preloaded: Map<string, Set<string>> | undefined;
  function preloadsOf(file: string): ReadonlySet<string> | undefined {
    if (!preloaded) {
      preloaded = new Map();
      const roots = tracer.repositoryFiles.filter(
        (entry) => tracer.isCodeFile(entry) && /(?:^|\/)tests?\/setup[^/]*$/.test(entry),
      );
      for (const root of new Set([...tracer.preloads, ...roots])) {
        // A set grows while it is walked, so this follows every import.
        const reached = new Set([root]);
        for (const entry of reached) {
          const known = preloaded.get(entry) ?? new Set<string>();
          preloaded.set(entry, known.add(root));
          for (const dependency of tracer.dependenciesOf(entry).deps) {
            if (tracer.isHelperFile(dependency)) reached.add(dependency);
          }
        }
      }
    }
    return preloaded.get(file);
  }

  /** Directories under this one that hold tests of their own to sample. */
  function setupReach(file: string): string[] {
    return [...new Set([...(preloadsOf(file) ?? [file])].flatMap(ownReach))];
  }
  function ownReach(file: string): string[] {
    const reach = new Set<string>([posix.dirname(file)]);
    if (!isRepositoryFile(file)) return [...reach];
    // A preload is named by the packages that start with it.
    if (/\.[cm]?[jt]sx?$/.test(file) && !/\.config\.[cm]?[jt]s$/.test(file)) {
      reach.clear();
      const name = nameOf(file);
      for (const candidate of tracer.repositoryFiles) {
        if (!/(?:^|\/)(?:bunfig\.toml|package\.json)$/.test(candidate)) continue;
        if (tracer.readRepositoryText(candidate, 512 * 1024)?.includes(name)) {
          reach.add(posix.dirname(candidate));
        }
      }
      if (reach.size === 0) reach.add(posix.dirname(posix.dirname(file)));
    }
    return [...reach];
  }

  const pythonName = (text: string): string | null =>
    /^\s*["']?([A-Za-z][\w.-]*)/.exec(text)?.[1]?.toLowerCase().replaceAll(/[_.]/g, "-") ?? null;
  function pythonDependencies(manifest: Record<string, any>): Record<string, string> {
    const project = record(manifest.project);
    const poetry = record(record(manifest.tool).poetry);
    const lists = [
      project.dependencies,
      ...Object.values(record(project["optional-dependencies"])),
      ...Object.values(record(manifest["dependency-groups"])),
      record(record(manifest.tool).uv)["dev-dependencies"],
    ];
    const found: Record<string, string> = {};
    for (const entry of lists.flat()) {
      const name = typeof entry === "string" ? pythonName(entry) : null;
      if (name) found[name] = `${found[name] ?? ""}${entry}`;
    }
    const tables = [
      poetry.dependencies,
      poetry["dev-dependencies"],
      ...Object.values(record(poetry.group)).map((group) => record(group).dependencies),
      // A Pipfile.
      manifest.packages,
      manifest["dev-packages"],
    ];
    for (const table of tables) {
      for (const [key, value] of Object.entries(record(table))) {
        const name = pythonName(key);
        if (name) found[name] = `${found[name] ?? ""}${JSON.stringify(value)}`;
      }
    }
    return found;
  }
  /** What each Python manifest declares, by its directory. */
  const pythonDeclared = new Map<string, Set<string>>();
  if (python.tests.length > 0) {
    for (const file of tracer.repositoryFiles) {
      if (!/^(?:pyproject\.toml|Pipfile)$/.test(nameOf(file)) || pythonDeclared.size >= 2_000) {
        continue;
      }
      const manifest = parse(tracer.readRepositoryText(file, 512 * 1024), "toml") ?? {};
      const known = pythonDeclared.get(posix.dirname(file)) ?? new Set<string>();
      for (const name of Object.keys(pythonDependencies(manifest))) known.add(name);
      pythonDeclared.set(posix.dirname(file), known);
    }
  }
  /** The projects under a lock file that name a package themselves. */
  const pythonUsers = (name: string, directory: string): string[] =>
    [...pythonDeclared]
      .filter(
        ([project, names]) =>
          names.has(name) && (directory === "." || `${project}/`.startsWith(`${directory}/`)),
      )
      .map(([project]) => project);

  function read(file: string, before: string | null, after: string | null): SettingsChange {
    const directory = posix.dirname(file);
    const name = nameOf(file);
    const change: SettingsChange = {
      file,
      language:
        name === "package.json" || JS_LOCK.test(name)
          ? "javascript"
          : isRustSettings(file)
            ? "rust"
            : isPythonSettings(file)
              ? "python"
              : "javascript",
      dependencies: [],
      rustPackages: [],
      indirect: [],
      scripts: [],
      entryPoints: [],
      setup: [],
    };
    const depend = (dependency: string, directories: string[]): void => {
      if (directories.length === 0) change.indirect.push(dependency);
      else change.dependencies.push({ name: dependency, directories });
    };

    if (name === "package.json") {
      // Tests that were there before a manifest came, or stay after it went,
      // take their dependencies from somewhere else now.
      const [left, right] = [parse(before, "json"), parse(after, "json")];
      if (!left || !right) return { ...change, setup: [directory] };
      const own = new Set(GROUPS.flatMap((group) => changedKeys(left[group], right[group])));
      const shared = new Set(
        SHARED.flatMap((group) => [
          ...changedKeys(left[group], right[group]),
          ...changedKeys(record(left.pnpm)[group], record(right.pnpm)[group]),
          ...changedKeys(record(left.workspaces)[group], record(right.workspaces)[group]),
        ]).map(bareName),
      );
      for (const dependency of new Set([...own, ...shared])) {
        // The root's dependencies reach the packages that name them as well.
        const wider = shared.has(dependency) || directory === "." ? users(dependency) : [];
        depend(dependency, [...new Set([...(own.has(dependency) ? [directory] : []), ...wider])]);
      }
      change.scripts = changedKeys(left.scripts, right.scripts);
      const entries = ["exports", "imports", "main", "module", "types", "bin"];
      change.entryPoints = [
        ...new Set(
          entries.flatMap((field) => {
            const pair = [left[field], right[field]];
            // One entry of a table, or the field as a whole when it is one path.
            const keys = pair.some((value) => typeof value === "string")
              ? [null]
              : changedKeys(pair[0], pair[1]);
            if (JSON.stringify(pair[0]) === JSON.stringify(pair[1])) return [];
            return keys.flatMap((key) =>
              pair.flatMap((value) => targetsOf(key === null ? value : record(value)[key])),
            );
          }),
        ),
      ]
        .map((target) => posix.normalize(posix.join(directory, target)))
        .filter(isRepositoryFile);
      const running = ["type", "packageManager", "jest", "vitest", "mocha", "ava", "babel"];
      const listed = (value: unknown): string =>
        JSON.stringify(Array.isArray(value) ? value : (record(value).packages ?? null));
      if (
        running.some((field) => JSON.stringify(left[field]) !== JSON.stringify(right[field])) ||
        listed(left.workspaces) !== listed(right.workspaces)
      ) {
        change.setup = [directory];
      }
      return change;
    }

    if (isPatch(file)) {
      const patched = decodeURIComponent(name.replace(/%(?![0-9a-f]{2})/gi, "%25"));
      const dependency = patched.includes("+")
        ? patched.replace(/^(@[^+]+)\+/, "$1/").replace(/\+.*$/, "")
        : bareName(patched)
            .replace(/^(@[^_/]+)__/, "$1/")
            .replace(/\.patch$/, "");
      depend(dependency, users(dependency));
      return change;
    }

    if (JS_LOCK.test(name)) {
      if (name === "bun.lockb") return { ...change, setup: [directory] };
      const names = new Set<string>();
      const entriesOf =
        name === "yarn.lock" ? yarnEntries : name.endsWith(".json") ? npmEntries : null;
      if (entriesOf) {
        const [left, right] = [entriesOf(before), entriesOf(after)];
        if (!left || !right) return { ...change, unread: true };
        for (const dependency of changedKeys(left, right)) names.add(dependency);
      } else {
        for (const line of changedLines(before, after)) {
          // `"zod": ["zod@3.1.0"`, `zod@3.1.0:` and `.../zod/-/zod-3.1.0.tgz`.
          const found =
            /\/((?:@|%40)[\w.-]+(?:\/|%2f)[\w.-]+|[\w.-]+)\/-\//i.exec(line)?.[1] ??
            /["'\s/[(]((?:@[\w.-]+\/)?[\w.-]+)@(?:npm:)?\d/.exec(line)?.[1] ??
            // `/zod/3.1.0:` of an older pnpm.
            /^\s+\/((?:@[\w.-]+\/)?[\w.-]+)\/\d[^/]*:\s*$/.exec(line)?.[1];
          if (found) names.add(decodeURIComponent(found));
          // A version of the repository's own, a range its manifest holds as
          // well, or punctuation names nothing.
          else if (
            !/^\s*(?:"?[^"\s:]*"?:\s*(?:"?[^"{[]*"?|[{[]|\{.*\}),?|[\]{}[,\s]*|#.*|- .*)$/.test(
              line,
            )
          ) {
            change.unread = true;
          }
        }
      }
      for (const dependency of names) depend(dependency, users(dependency));
      return change;
    }

    if (name === "mise.toml" || name === ".mise.toml") {
      const [left, right] = [parse(before, "toml"), parse(after, "toml")];
      if (!left || !right || changedKeys(left, right).some((key) => key !== "tasks")) {
        change.setup = [directory];
      }
      if (left && right) change.scripts = changedKeys(left.tasks, right.tasks);
      return change;
    }

    if (isRustSettings(file)) {
      if (name === "Cargo.lock") {
        for (const dependency of changedKeys(lockedVersions(before), lockedVersions(after))) {
          const direct = rust.packages.filter(
            (entry) =>
              entry.workspace === directory &&
              entry.name !== dependency &&
              entry.dependencies.includes(dependency),
          );
          // One of the repository's own, whose version says nothing.
          const own = rust.packages.some(
            (entry) =>
              entry.workspace === directory &&
              [entry, ...entry.local].some((local) => local.name === dependency),
          );
          if (own) continue;
          if (direct.length === 0) change.indirect.push(dependency);
          change.rustPackages.push(...direct.map((entry) => entry.directory));
        }
      } else if (name === "Cargo.toml") {
        const [left, right] = [parse(before, "toml"), parse(after, "toml")];
        const names = changedKeys(
          record(left?.workspace).dependencies,
          record(right?.workspace).dependencies,
        );
        change.rustPackages = rust.packages
          .filter(
            (entry) =>
              entry.workspace === directory &&
              entry.inherited.some((dependency) => names.includes(dependency)),
          )
          .map((entry) => entry.directory);
        const rest = (manifest: Record<string, any> | null): string => {
          const {
            members: _members,
            dependencies: _own,
            ...workspace
          } = record(manifest?.workspace);
          return JSON.stringify([workspace, manifest?.profile, manifest?.patch]);
        };
        if (rest(left) !== rest(right)) change.setup = [directory];
      } else {
        change.setup = [/\.cargo\/[^/]+$/.test(file) ? posix.dirname(directory) : directory];
      }
      change.rustPackages = [...new Set(change.rustPackages)];
      return change;
    }

    if (isPythonSettings(file)) {
      // A project whose manifest is gone has its tests in the folder still.
      const project = after === null ? directory : python.projectOf(file);
      if (name === "pyproject.toml") {
        const [left, right] = [parse(before, "toml"), parse(after, "toml")];
        if (!left || !right) return { ...change, setup: [directory] };
        for (const dependency of changedKeys(pythonDependencies(left), pythonDependencies(right))) {
          depend(dependency, [project]);
        }
        const tools = changedKeys(left.tool, right.tool);
        if (
          tools.some((key) => /^(?:pytest|setuptools|tox|hatch)$/.test(key)) ||
          changedKeys(left["build-system"], right["build-system"]).length > 0
        ) {
          change.setup = [directory];
        }
      } else if (PYTHON_LOCK.test(name)) {
        const names =
          name === "Pipfile.lock"
            ? ["default", "develop"].flatMap((group) =>
                changedKeys(parse(before, "json")?.[group], parse(after, "json")?.[group]),
              )
            : changedKeys(lockedVersions(before), lockedVersions(after));
        for (const dependency of new Set(names.map(pythonName))) {
          if (dependency) depend(dependency, pythonUsers(dependency, directory));
        }
      } else if (REQUIREMENTS.test(file)) {
        const names = changedLines(before, after)
          .filter((line) => !/^\s*(?:#|-)/.test(line))
          .map(pythonName);
        for (const dependency of new Set(names)) if (dependency) depend(dependency, [project]);
      } else {
        change.setup = [directory];
      }
      return change;
    }

    return { ...change, setup: setupReach(file) };
  }

  return {
    isSettings: (file) =>
      tracer.isGlobalChange(file) ||
      isPythonSettings(file) ||
      isRustSettings(file) ||
      preloadsOf(file) !== undefined,
    read,
  };
}
