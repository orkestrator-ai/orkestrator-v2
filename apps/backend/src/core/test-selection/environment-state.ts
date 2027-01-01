/**
 * One value for everything beside the commit that decides what a test gives:
 * the packages that are installed, the settings Git does not hold and what was
 * edited and not committed. Results from before and after a change of any of them
 * are never joined (`partial-runs.ts`).
 *
 * {@link readEnvironmentState} runs inside the environment, in the scan
 * (`scanner.ts`) and beside the listing (`list-tests.ts`), so it is self-contained:
 * only its arguments and Node built-ins reached through `req`.
 */

/** Answers undefined when something could not be read: nothing is joined then. */
export function readEnvironmentState(
  root: string,
  req: any,
  installedFile: string,
): string | undefined {
  const fs = req("node:fs");
  const path = req("node:path");
  const MAX_FILE_BYTES = 32 * 1024 * 1024;
  const hash = req("node:crypto").createHash("sha256");
  const note = (...parts: unknown[]): void => void hash.update(`${JSON.stringify(parts)}\n`);
  const git = (args: string[]): string => {
    const result = req("node:child_process").spawnSync("git", args, {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      timeout: 30_000,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    });
    if (result.status !== 0 || typeof result.stdout !== "string") throw new Error(`git ${args[0]}`);
    return result.stdout;
  };
  const absent = (error: unknown): boolean =>
    ["ENOENT", "ENOTDIR"].includes((error as { code?: string }).code ?? "");
  const contents = (file: string): void => {
    try {
      const { size } = fs.statSync(file);
      if (size > MAX_FILE_BYTES) throw new Error("too large");
      note("file", path.relative(root, file), fs.readFileSync(file, "base64"));
    } catch (error) {
      if (!absent(error)) throw error;
    }
  };
  const list = (directory: string): string[] => {
    try {
      return fs.readdirSync(directory).sort();
    } catch (error) {
      if (absent(error)) return [];
      throw error;
    }
  };
  const stamp = (file: string): void => {
    try {
      const { size, mtimeMs, ino } = fs.statSync(file);
      note("stamp", path.relative(root, file), size, mtimeMs, ino);
    } catch (error) {
      if (!absent(error)) throw error;
    }
  };
  // By what identifies an installed package. Its folder's own time also moves when
  // a runner keeps a cache in it.
  const nodePackages = (directory: string): void => {
    for (const name of list(directory)) {
      if (name === ".bun" || name === ".pnpm") note("store", list(path.join(directory, name)));
      if (name.startsWith(".")) continue;
      const found = path.join(directory, name);
      const packages = name.startsWith("@")
        ? list(found).map((own) => path.join(found, own))
        : [found];
      for (const entry of packages) {
        note("package", path.relative(root, entry));
        stamp(path.join(entry, "package.json"));
      }
    }
  };
  const pythonPackages = (directory: string): void => {
    for (const version of list(path.join(directory, "lib"))) {
      const packages = path.join(directory, "lib", version, "site-packages");
      for (const name of list(packages)) {
        if (name === "__pycache__") continue;
        note("package", path.relative(root, path.join(packages, name)));
        if (/\.(?:dist-info|egg-info|egg-link|pth)$/.test(name)) stamp(path.join(packages, name));
      }
    }
  };
  try {
    note("edits", git(["diff", "--no-ext-diff", "--no-textconv", "--binary", "HEAD"]));
    contents(path.resolve(root, git(["rev-parse", "--git-path", installedFile]).trim()));
    const manifest =
      /(?:^|\/)(?:package\.json|pyproject\.toml|setup\.(?:py|cfg)|Pipfile|[\w-]*requirements[\w-]*\.txt|Cargo\.toml)$/;
    const directories = new Set<string>(["."]);
    for (const file of git(["ls-files", "-z"]).split("\0"))
      if (manifest.test(file)) directories.add(path.posix.dirname(file));
    for (const relative of [...directories].sort()) {
      const directory = path.join(root, relative);
      // A lock file may be one Git ignores, and then only its content says what it pins.
      for (const name of list(directory))
        if (/^\.env(?:\.|$)|^[\w.-]*[.-]lock(?:b|\.json|\.yaml)?$/.test(name))
          contents(path.join(directory, name));
      nodePackages(path.join(directory, "node_modules"));
      for (const name of [".venv", "venv"]) pythonPackages(path.join(directory, name));
    }
    return hash.digest("hex");
  } catch {
    return undefined;
  }
}
