/**
 * Installs a pipeline environment's packages again when its branch took in
 * commits that changed them (`docs/architecture/test-step.md`, "Changed
 * packages"). An environment installs once, when it is created. A merge or a
 * rebase later changes what the branch needs and nothing else notices.
 *
 * The validation worker asks before a run's first command. Both functions here
 * are embedded in that worker via toString(), so they must stay self-contained:
 * only their arguments and Node built-ins reached through `req`.
 */

/** What the backend tells the worker about installing; absent when there is nothing to do. */
export interface PackageInstallInput {
  /** The commit the environment was created from, which its first setup installed. */
  createdFrom?: string;
  /** A local environment's setup commands, already trusted on this machine. */
  steps: string[];
  /** Why this machine may not run the setup commands. */
  held?: string;
  /** The login shell and `PATH` a local environment's setup runs with. */
  shell?: string;
  path?: string;
  /** Setup commands come from the workspace's own `setupContainer` instead. */
  container?: boolean;
}

export interface WorktreeEntry {
  /** The two status letters of `git status --porcelain`. */
  code: string;
  file: string;
}

export interface PackageInstallerDependencies {
  root: string;
  /** The run's artifact directory, for the install's output. */
  directory: string;
  headRef: string;
  targetRef?: string;
  install: PackageInstallInput;
  isPackageFile(file: string): boolean;
  isLockFile(file: string): boolean;
  /** Git's output, or null when the command failed. */
  git(args: string[]): string | null;
  /** Changed files in the checkout, or null when they could not be read. */
  worktree(): WorktreeEntry[] | null;
  /** Said while the install runs. */
  announce(reason: string): void;
  /** Runs one program to its end. `stopped` says what ended it early. */
  execute(
    argv: string[],
    env: Record<string, string | undefined>,
    log: string,
  ): Promise<{
    code: number | null;
    stopped?: string;
  }>;
}

/** Whether a package manager wrote this file to pin versions. */
export function isLockFile(file: string): boolean {
  return /^(?:bun\.lockb?|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|deno\.lock|uv\.lock|poetry\.lock|pdm\.lock|pylock(?:\.[\w-]+)?\.toml|Pipfile\.lock|conda-lock\.yml|Cargo\.lock|go\.sum|go\.work\.sum|Gemfile\.lock|composer\.lock|gradle\.lockfile|packages\.lock\.json|mix\.lock|Package\.resolved|pubspec\.lock|Podfile\.lock)$/.test(
    file.slice(file.lastIndexOf("/") + 1),
  );
}

/** Whether this is a package manifest or a package patch, of any common package manager. */
export function isPackageManifest(file: string): boolean {
  const name = file.slice(file.lastIndexOf("/") + 1);
  return (
    /^(?:package\.json|pnpm-workspace\.yaml|deno\.jsonc?|pyproject\.toml|setup\.(?:py|cfg)|Pipfile|environment\.ya?ml|Cargo\.toml|go\.(?:mod|work)|Gemfile|composer\.json|pom\.xml|build\.gradle(?:\.kts)?|libs\.versions\.toml|Directory\.Packages\.props|mix\.exs|Package\.swift|pubspec\.yaml|Podfile)$/.test(
      name,
    ) ||
    /\.(?:gemspec|csproj|fsproj)$/.test(name) ||
    /(?:^|\/)(?:[\w-]*requirements[\w-]*\.(?:txt|in)|requirements\/[\w-]+\.(?:txt|in))$/.test(
      file,
    ) ||
    /(?:^|\/)patches\/.+\.(?:patch|diff)$/.test(file)
  );
}

/** How a failed install starts what it says on every test it kept from running. */
export const PACKAGES_NOT_INSTALLED = "The packages this branch needs could not be installed";

/** Kept in the checkout's own Git folder: the commit whose packages were installed last. */
export const INSTALLED_PACKAGES_FILE = "orkestrator-installed-packages";

export function createPackageInstaller(
  req: any,
  deps: PackageInstallerDependencies,
  words: { notInstalled: string; markerFile: string },
): { ensure(): Promise<string | undefined> } {
  const fs = req("node:fs");
  const path = req("node:path");
  const { root, directory, headRef, install, git } = deps;
  /** Rebases and merges looked at, newest first. */
  const MAX_POINTS = 50;
  const quote = (value: string): string => `'${value.replaceAll("'", `'"'"'`)}'`;
  const lines = (text: string | null): string[] => (text ?? "").split("\n").filter(Boolean);
  const isCommit = (ref: string): boolean =>
    git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]) !== null;
  const changedFiles = (from: string, to: string): string[] | null =>
    git(["diff", "--no-renames", "--name-only", "-z", from, to, "--"])
      ?.split("\0")
      .filter(Boolean) ?? null;
  const mergeBase = (left: string, right: string): string | undefined =>
    git(["merge-base", left, right])?.trim() || undefined;

  /** A patch may lie anywhere, as long as a manifest names it. */
  const concernsPackages = (file: string): boolean =>
    deps.isPackageFile(file) ||
    (/\.(?:patch|diff)$/.test(file) &&
      git([
        "grep",
        "--quiet",
        "--fixed-strings",
        "-e",
        path.posix.basename(file),
        headRef,
        "--",
        "*package.json",
        "*pnpm-workspace.yaml",
      ]) !== null);

  function markerPath(): string | undefined {
    const file = git(["rev-parse", "--git-path", words.markerFile])?.trim();
    return file ? path.resolve(root, file) : undefined;
  }
  function installedCommit(): string | undefined {
    let recorded = "";
    try {
      recorded = fs.readFileSync(markerPath() ?? "", "utf8").trim();
    } catch {}
    return [recorded, install.createdFrom ?? ""].find(
      (commit) => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit) && isCommit(commit),
    );
  }

  /**
   * Commits this branch took other people's work in at. The target's tracking
   * ref alone is not enough: a clone that follows only its own branch does not
   * update it, and conflicts are resolved from a fetched commit.
   */
  function takenPoints(from: string): string[] {
    const merged = lines(
      git(["rev-list", "--merges", "--first-parent", "--parents", `${from}..${headRef}`]),
    ).flatMap((line) => line.split(" ").slice(2));
    const moves = lines(git(["log", "-g", "-n", "500", "--format=%H %gs", "HEAD"])).map((line) => ({
      commit: line.slice(0, line.indexOf(" ")),
      did: line.slice(line.indexOf(" ") + 1),
    }));
    // A rebase onto a commit the branch already had only rewrites its own.
    const rebased = moves.flatMap(({ commit, did }, index) => {
      const before = moves[index + 1]?.commit;
      return /\(start\): checkout /.test(did) &&
        before !== undefined &&
        git(["merge-base", "--is-ancestor", commit, before]) === null
        ? [commit]
        : [];
    });
    return [...new Set([...merged.slice(0, MAX_POINTS), ...rebased.slice(0, MAX_POINTS)])];
  }

  /**
   * The package files that commits from elsewhere changed since the last
   * install, or undefined when there are none. An empty list means nothing
   * says what is installed.
   */
  function takenIn(): string[] | undefined {
    const from = installedCommit();
    const all = from === undefined ? null : changedFiles(from, headRef);
    if (from === undefined || all === null) return [];
    const changed = all.filter(concernsPackages);
    if (changed.length === 0) return undefined;
    const target = [deps.targetRef, deps.targetRef?.replace(/^origin\//, "")].find(
      (ref) => ref !== undefined && isCommit(ref),
    );
    // Without the target nothing tells its commits from the branch's own.
    if (target === undefined) return changed;
    const taken = new Set<string>();
    for (const point of [target, ...takenPoints(from)]) {
      const [before, after] = [mergeBase(from, point), mergeBase(headRef, point)];
      if (!before || !after || before === after) continue;
      const files = changedFiles(before, after);
      if (files === null) return changed;
      for (const file of files) taken.add(file);
    }
    const files = changed.filter((file) => taken.has(file));
    return files.length > 0 ? files : undefined;
  }

  /** The workspace's `setupContainer`, each step in the shell the container's setup gives it. */
  function containerSteps(): string[] {
    let value: unknown;
    try {
      value = JSON.parse(fs.readFileSync(path.join(root, "orkestrator-ai.json"), "utf8"));
      value = (value as { setupContainer?: unknown } | null)?.setupContainer;
    } catch {}
    return (Array.isArray(value) ? value : [value]).filter(
      (step): step is string => typeof step === "string" && step.trim().length > 0,
    );
  }
  const inContainerShell = (step: string): string =>
    `/bin/zsh -lc ${quote(
      `source /usr/local/bin/orkestrator-runtime-env.sh 2>/dev/null || true; orkestrator_source_runtime_env 2>/dev/null || true; source ~/.zshrc 2>/dev/null || true; orkestrator_add_common_runtime_paths 2>/dev/null || true; ${step}`,
    )}`;

  /** Takes back what the install changed in files the branch tracks, and lock files it made. */
  function restore(before: WorktreeEntry[]): void {
    const known = new Set(before.map((entry) => entry.file));
    const made = (deps.worktree() ?? []).filter((entry) => !known.has(entry.file));
    const tracked = made.filter((entry) => entry.code !== "??").map((entry) => entry.file);
    for (let start = 0; start < tracked.length; start += 100) {
      git([
        "--literal-pathspecs",
        "restore",
        "--source=HEAD",
        "--staged",
        "--worktree",
        "--",
        ...tracked.slice(start, start + 100),
      ]);
    }
    for (const { code, file } of made) {
      if (code === "??" && deps.isLockFile(file)) fs.rmSync(path.join(root, file), { force: true });
    }
  }

  function recordInstalled(): void {
    const marker = markerPath();
    if (!marker) return;
    try {
      const temp = `${marker}.${process.pid}`;
      fs.writeFileSync(temp, `${headRef}\n`);
      fs.renameSync(temp, marker);
    } catch {
      // The next run installs once more.
    }
  }

  function describe(files: string[]): string {
    if (files.length === 0) return "it is not known which packages are installed";
    const shown = files
      .slice(0, 3)
      .map((file) => (file.length > 80 ? `…${file.slice(-79)}` : file));
    const more = files.length - shown.length;
    return `commits this branch took in changed ${shown.join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
  }

  /**
   * Installs when it is needed. Returns why the tests cannot run, or undefined
   * when they can.
   */
  async function ensure(): Promise<string | undefined> {
    const steps = install.container ? containerSteps() : install.steps;
    if (steps.length === 0 && !install.held) return undefined;
    const files = takenIn();
    if (!files) return undefined;
    const why = describe(files);
    const failed = (cause: string, log?: string): string =>
      `${words.notInstalled}, so this did not run: ${cause}. An install was due because ${why}. This says nothing about the change under test${
        log ? `. Its output is in ${path.relative(root, log).split(path.sep).join("/")}` : ""
      }`;
    if (install.held) return failed(install.held);
    const before = deps.worktree();
    if (before === null) return failed("Git could not read the checkout's status");
    deps.announce(`Installing packages, because ${why}`);
    const log = path.join(directory, "package-install.txt");
    const progress = path.join(directory, "package-install.step");
    // As at creation: steps share one subshell, and the first failure ends it.
    const script = `( ${steps
      .map(
        (step, index) =>
          `{ printf ${index} > ${quote(progress)}\neval ${quote(install.container ? inContainerShell(step) : step)}\n}`,
      )
      .join(" && ")} )`;
    const argv = install.container
      ? ["bash", "-c", script]
      : [install.shell ?? "bash", "-ilc", script];
    const env = { ...process.env, ...(install.path ? { PATH: install.path } : {}) };
    const { code, stopped } = await deps.execute(argv, env, log);
    restore(before);
    if (code === 0 && !stopped) {
      recordInstalled();
      return undefined;
    }
    let step = steps[0]!;
    try {
      step = steps[Number(fs.readFileSync(progress, "utf8"))] ?? step;
    } catch {}
    const line = step.split("\n", 1)[0]!;
    const shown = `the setup command \`${line.length > 120 ? `${line.slice(0, 119)}…` : line}\``;
    return failed(
      stopped ? `${shown} ${stopped}` : `${shown} ended with exit code ${code ?? "unknown"}`,
      log,
    );
  }

  return { ensure };
}
