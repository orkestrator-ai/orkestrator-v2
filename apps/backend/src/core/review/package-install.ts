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
  /** The login shell and `PATH` a local environment's setup runs with. A container's shell is zsh. */
  shell?: string;
  path?: string;
  /** Setup commands come from the workspace's own `setupContainer` instead. */
  container?: boolean;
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
  /** Git's output, or null when the command failed. `index` is used in place of the checkout's own. */
  git(args: string[], index?: string): string | null;
  /** Said while the install runs. */
  announce(reason: string): void;
  /** Something the run's reader has to know, also when the tests pass. */
  note(text: string): void;
  /**
   * Runs one program to its end, with its output in a new file at `log`.
   * Its standard input is an empty file opened for reading and writing.
   * `stopped` says what ended it early, `progress` what it wrote to that file,
   * of which only the end has to be there.
   */
  execute(
    argv: string[],
    env: Record<string, string | undefined>,
    log: string,
  ): Promise<{ code: number | null; stopped?: string; progress?: string }>;
}

/** What Git sees in a checkout: the commit, what is staged, and every file it does not ignore. */
interface CheckoutState {
  head: string;
  index: string;
  tree: string;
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

/**
 * Kept in the checkout's own Git folder: the commit whose packages were
 * installed last, or `unknown` from an install's start until it succeeds.
 */
export const INSTALLED_PACKAGES_FILE = "orkestrator-installed-packages";

/** The checkout as it was before an install that has not been cleaned up after. Per worktree. */
export const BEFORE_INSTALL_REF = "refs/worktree/orkestrator/before-package-install";

/**
 * What files held that an install's cleanup took back, one ref per cleanup. Not
 * per worktree: Git's garbage collection does not spare another worktree's refs.
 */
export const KEPT_INSTALL_CHANGES_REFS = "refs/orkestrator/package-install";

/** A time limit in words, exact to the millisecond. */
export function describeDuration(ms: number): string {
  const [amount, unit] =
    ms >= 60000 && ms % 60000 === 0 ? [ms / 60000, "minute"] : [ms / 1000, "second"];
  return `${amount} ${unit}${amount === 1 ? "" : "s"}`;
}

export function createPackageInstaller(
  req: any,
  deps: PackageInstallerDependencies,
  words: { notInstalled: string; markerFile: string; beforeRef: string; keptRefs: string },
): { ensure(): Promise<string | undefined> } {
  const fs = req("node:fs");
  const path = req("node:path");
  const { root, directory, headRef, install, git } = deps;
  /** Merges and other moves looked at, newest first. */
  const MAX_POINTS = 50;
  /** Kept copies of what a cleanup took back; older ones are dropped. */
  const MAX_KEPT = 50;
  /** How a setup ends when it cannot say which command comes next. */
  const NOT_RECORDED = 97;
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
  /** The creation commit counts only until an install was tried: that may have broken what was there. */
  function installedCommit(): string | undefined {
    let commit = install.createdFrom ?? "";
    try {
      commit = fs.readFileSync(markerPath() ?? "", "utf8").trim();
    } catch (error) {
      if ((error as { code?: string }).code !== "ENOENT") return undefined;
    }
    return /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit) && isCommit(commit) ? commit : undefined;
  }
  function recordInstalled(what: string): boolean {
    const marker = markerPath();
    if (!marker) return false;
    try {
      const temp = `${marker}.${process.pid}`;
      fs.writeFileSync(temp, `${what}\n`);
      fs.renameSync(temp, marker);
      return true;
    } catch {
      return false;
    }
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
    // A fast-forward leaves no merge commit, and neither does a reset to a
    // fetched one. A move to a commit the branch already had takes nothing in.
    const moved = moves.flatMap(({ commit, did }, index) => {
      const before = moves[index + 1]?.commit;
      const arrived =
        /\(start\): checkout |: Fast-forward\b/.test(did) ||
        (did.startsWith("reset: moving to ") &&
          !moves.slice(index + 1).some((earlier) => earlier.commit === commit));
      return arrived &&
        before !== undefined &&
        git(["merge-base", "--is-ancestor", commit, before]) === null
        ? [commit]
        : [];
    });
    return [...new Set([...merged.slice(0, MAX_POINTS), ...moved.slice(0, MAX_POINTS)])];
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

  /**
   * The workspace's `setupContainer`, or undefined when it cannot be read. Each
   * step gets a shell of its own that starts in the workspace, as
   * `docker/workspace-setup.sh` does at creation: `cd` and `export` end with it.
   */
  function containerSteps(): string[] | undefined {
    let value: unknown;
    try {
      value = JSON.parse(fs.readFileSync(path.join(root, "orkestrator-ai.json"), "utf8"));
    } catch (error) {
      return (error as { code?: string }).code === "ENOENT" ? [] : undefined;
    }
    value = (value as { setupContainer?: unknown } | null)?.setupContainer;
    return (Array.isArray(value) ? value : [value]).filter(
      (step): step is string => typeof step === "string" && step.trim().length > 0,
    );
  }
  const inContainerShell = (step: string): string =>
    `${quote(install.shell ?? "/bin/zsh")} -lc ${quote(
      `source /usr/local/bin/orkestrator-runtime-env.sh 2>/dev/null || true; orkestrator_source_runtime_env 2>/dev/null || true; source ~/.zshrc 2>/dev/null || true; orkestrator_add_common_runtime_paths 2>/dev/null || true; ${step}`,
    )}`;

  const head = (): string | undefined =>
    git(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"])?.trim() || undefined;

  /**
   * Reads the checkout into Git's object store through a copy of its index, so
   * the checkout itself is not touched. Undefined when that failed.
   */
  function readCheckout(): CheckoutState | undefined {
    const index = git(["rev-parse", "--git-path", "index"])?.trim();
    const commit = head();
    if (!index || !commit) return undefined;
    const copy = path.join(directory, "package-install.index");
    try {
      const source = path.resolve(root, index);
      const { atime, mtime } = fs.statSync(source);
      fs.rmSync(copy, { force: true });
      fs.copyFileSync(source, copy, fs.constants.COPYFILE_EXCL);
      // Git looks into a file again that is no older than its index. A newer
      // time on the copy would hide a change of the same size.
      fs.utimesSync(copy, atime, mtime);
      const staged = git(["write-tree"], copy)?.trim();
      if (!staged || git(["add", "--all", "--", "."], copy) === null) return undefined;
      const own = [
        "rm",
        "-r",
        "--force",
        "--quiet",
        "--cached",
        "--ignore-unmatch",
        "--",
        ".orkestrator",
      ];
      if (git(own, copy) === null) return undefined;
      const tree = git(["write-tree"], copy)?.trim();
      return tree ? { head: commit, index: staged, tree } : undefined;
    } catch {
      return undefined;
    } finally {
      try {
        fs.rmSync(copy, { force: true });
      } catch {}
    }
  }
  /** Files that differ between two trees. A submodule's commit is the install's to move. */
  const differing = (from: string, to: string, ...options: string[]): string[] | undefined =>
    git([
      "diff",
      "--no-renames",
      "--name-only",
      "--ignore-submodules=all",
      ...options,
      "-z",
      from,
      to,
    ])
      ?.split("\0")
      .filter(Boolean);

  /** Keeps a state in Git under a ref, in the form of a stash: `<ref>` the files, `<ref>^2` what was staged. */
  function keep(state: CheckoutState, ref: string): boolean {
    const commit = (tree: string, parents: string[]): string | undefined =>
      git([
        "-c",
        "user.name=Orkestrator",
        "-c",
        "user.email=orkestrator@localhost",
        "commit-tree",
        ...parents.flatMap((parent) => ["-p", parent]),
        "-m",
        "Checkout beside a package install",
        tree,
      ])?.trim() || undefined;
    const staged = commit(state.index, [state.head]);
    const files = staged && commit(state.tree, [state.head, staged]);
    return files ? git(["update-ref", ref, files]) !== null : false;
  }
  function keptBefore(): CheckoutState | undefined {
    const ref = words.beforeRef;
    if (git(["rev-parse", "--verify", "--quiet", ref]) === null) return undefined;
    const [commit, index, tree] = lines(
      git(["rev-parse", `${ref}^1`, `${ref}^2^{tree}`, `${ref}^{tree}`]),
    );
    if (commit && index && tree) return { head: commit, index, tree };
    forgetBefore();
    return undefined;
  }
  function forgetBefore(): boolean {
    return git(["update-ref", "-d", words.beforeRef]) !== null;
  }
  function dropOldKept(): void {
    const refs = git([
      "for-each-ref",
      "--sort=-creatordate",
      "--format=%(refname)",
      words.keptRefs,
    ]);
    for (const ref of lines(refs).slice(MAX_KEPT)) git(["update-ref", "-d", ref]);
  }

  const inBatches = (files: string[], run: (batch: string[]) => void): void => {
    for (let start = 0; start < files.length; start += 100) run(files.slice(start, start + 100));
  };
  let cleanups = 0;

  /**
   * Puts every file the checkout has besides the ignored ones back as it was,
   * and says why when that failed. Nothing shows who changed a file while the
   * setup commands ran, an install or a person, so what the files held is kept
   * first and nothing is lost. Each pass reads the checkout again: the last one
   * proves it is as it was, and a short-lived `index.lock` gets another try.
   */
  async function putBack(before: CheckoutState): Promise<string | undefined> {
    const PASSES = 4;
    const taken = new Set<string>();
    let kept: CheckoutState | undefined;
    // A pass that restored only some files leaves the rest to a second copy.
    const refs: string[] = [];
    for (let pass = 1; pass <= PASSES; pass++) {
      if (pass > 1) await new Promise((resolve) => setTimeout(resolve, 250));
      const now = readCheckout();
      if (!now) continue;
      if (now.head !== before.head) {
        forgetBefore();
        return "the branch moved to another commit while the setup commands ran, so what they changed was left in the checkout";
      }
      const staged = differing(before.index, now.index);
      const files = differing(before.tree, now.tree);
      const made = differing(before.tree, now.tree, "--diff-filter=A");
      if (!staged || !files || !made) continue;
      if (staged.length === 0 && files.length === 0) {
        if (!forgetBefore()) continue;
        const notable = [...taken].filter((file) => !deps.isLockFile(file));
        if (refs.length > 0 && notable.length > 0) {
          deps.note(
            `Files that changed in the checkout while packages were installed were put back as they were: ${list(notable)}. What they held is kept in Git under ${refs.join(" and ")}, for example for \`git show ${refs[0]}:<file>\` (\`${refs[0]}^2\` holds what was staged)`,
          );
        }
        return undefined;
      }
      if (pass === PASSES) break;
      if (kept?.index !== now.index || kept.tree !== now.tree) {
        const ref = `${words.keptRefs}/${path.basename(directory)}-${++cleanups}`;
        if (!keep(now, ref)) continue;
        kept = now;
        refs.push(ref);
        dropOldKept();
      }
      for (const file of [...staged, ...files]) taken.add(file);
      const added = new Set(made);
      for (const file of added) {
        try {
          fs.rmSync(path.join(root, file), { force: true });
        } catch {}
      }
      const restore = (source: string, where: string) => (batch: string[]) => {
        git(["--literal-pathspecs", "restore", `--source=${source}`, where, "--", ...batch]);
      };
      inBatches(staged, restore(before.index, "--staged"));
      inBatches(
        files.filter((file) => !added.has(file)),
        restore(before.tree, "--worktree"),
      );
    }
    return "what changed in the checkout while the setup commands ran could not be put back";
  }

  function list(files: string[]): string {
    const shown = files
      .slice(0, 3)
      .map((file) => (file.length > 80 ? `…${file.slice(-79)}` : file));
    const more = files.length - shown.length;
    return `${shown.join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
  }
  function describe(files: string[]): string {
    return files.length === 0
      ? "it is not known which packages are installed"
      : `commits this branch took in changed ${list(files)}`;
  }

  /**
   * Installs when it is needed. Returns why the tests cannot run, or undefined
   * when they can.
   */
  async function ensure(): Promise<string | undefined> {
    const failed = (cause: string, why: string, log?: string): string =>
      `${words.notInstalled}, so this did not run: ${cause}. An install was due because ${why}. This says nothing about the change under test${
        log ? `. Its output is in ${path.relative(root, log).split(path.sep).join("/")}` : ""
      }`;
    // Left by a worker that ended during an install. Once the branch has moved
    // on, nothing tells its changes from later work any more.
    const interrupted = keptBefore();
    if (interrupted && interrupted.head !== head()) forgetBefore();
    else if (interrupted) {
      const problem = await putBack(interrupted);
      if (problem) return failed(problem, "an earlier install was interrupted");
    }
    const steps = install.container ? containerSteps() : install.steps;
    const held =
      install.held ??
      (steps ? undefined : "the project's setup commands in orkestrator-ai.json could not be read");
    if (!held && !steps?.length) return undefined;
    const files = takenIn();
    if (!files) return undefined;
    const why = describe(files);
    if (held || !steps) return failed(held ?? "", why);
    const before = readCheckout();
    if (!before) return failed("Git could not read the state of the checkout", why);
    // From here on a failure may leave half an install behind.
    if (!recordInstalled("unknown") || !keep(before, words.beforeRef)) {
      return failed("the state of the checkout could not be saved", why);
    }
    deps.announce(`Installing packages, because ${why}`);
    const log = path.join(directory, "package-install.txt");
    // A local environment's steps share one subshell, as at creation, and the
    // first failure ends it. Each says its number first, on standard input:
    // an interactive login bash 3.2, the one macOS has, closes descriptors 3 to
    // 19 before it runs anything. The command itself gets an empty input, but a
    // trap it sets runs without that, so a number counts only behind a word that
    // no command prints by chance.
    const mark = req("node:crypto").randomUUID();
    // The shell writes it itself where it can: once a command has exported more
    // than a program may be given, no other program starts. `/bin/sh` is for an
    // older ksh, which cannot write to its standard input. In zsh only `print -u`
    // says that a write failed. When nothing can write, the setup ends there: the
    // record would blame an earlier command for whatever happens next.
    const record = (step: number): string =>
      `if [ -n "\${ZSH_VERSION-}" ]; then print -ru0 -- '${mark} ${step}'; else printf '%s\\n' '${mark} ${step}' >&0; fi 2>/dev/null || /bin/sh -c 'echo "${mark} ${step}"' >&0 || { echo 'Setup command ${step} was not run, because its start could not be recorded.' >&2; exit ${NOT_RECORDED}; }`;
    const script = `( ${steps
      .map(
        (step, index) =>
          `{ ${record(index + 1)}\neval ${quote(install.container ? inContainerShell(step) : step)} </dev/null\n}`,
      )
      .join(" && ")} )`;
    const argv = install.container
      ? ["bash", "-c", script]
      : [install.shell ?? "bash", "-ilc", script];
    const env = { ...process.env, ...(install.path ? { PATH: install.path } : {}) };
    const { code, stopped, progress } = await deps.execute(argv, env, log);
    const records = [...(progress ?? "").matchAll(new RegExp(`${mark} (\\d+)\\n`, "g"))];
    const step = code === NOT_RECORDED ? undefined : records.pop()?.[1];
    const problem = await putBack(before);
    // Never the command itself: it may hold a token or a private address.
    const which = step ? `setup command ${step} of ${steps.length}` : "the project's setup";
    const causes = [
      ...(stopped ? [`${which} ${stopped}`] : []),
      ...(!stopped && code !== 0 ? [`${which} ended with exit code ${code ?? "unknown"}`] : []),
      ...(problem ? [problem] : []),
    ];
    if (causes.length > 0) return failed(causes.join(", and "), why, log);
    // Without the record the next run installs once more.
    recordInstalled(headRef);
    return undefined;
  }

  return { ensure };
}
