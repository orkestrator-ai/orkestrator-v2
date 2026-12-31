import { createImportTracer } from "./import-tracing.js";
import { bunFailureFingerprint } from "./validation-bun-diagnostics.js";

/**
 * Environment-side classifier for a review package's failing tests.
 *
 * It reads only data that already exists — the validation commands' recorded
 * output, the branch's changed paths, the tests' static imports, the
 * repository's flake registry and the target branch's CI result — and never
 * runs a test. The contract it fills is `ValidationFailureTriage`
 * (`@orkestrator/protocol/validation-failure-triage`); the backend wraps it in
 * `validation-failure-triage-service.ts`.
 *
 * {@link classifyValidationFailures} executes inside the environment (a local
 * worktree or a container) through `bun -e`, so it is self-contained: it uses
 * only its arguments, Node built-ins reached through `req`, and the `Bun`
 * global. The diagnostics fingerprint and the import tracer
 * (`import-tracing.ts`) are passed in and shipped beside it. Do not reference
 * anything else outside the function body; it is shipped as source by {@link VALIDATION_FAILURE_CLASSIFIER_SCRIPT}. Its limits mirror
 * the protocol's bounds, which `isValidationFailureTriage` enforces on the
 * result.
 */

export interface ValidationFailureClassifierCommand {
  command: string;
  /** Workspace-relative cwd the command ran in. */
  cwd: string;
  status: "failed" | "incomplete";
  stdoutPath: string | null;
  stderrPath: string | null;
}

export interface ValidationFailureClassifierInput {
  root: string;
  commands: ValidationFailureClassifierCommand[];
  /** Repository-relative paths the branch changed since its merge-base. */
  changedFiles: string[];
  /** Set when {@link changedFiles} was cut to fit the transport. */
  changedFilesTruncated?: boolean;
  mergeBase: string | null;
  /** The target branch's CI, read with `gh`; null when it is not a GitHub repository. */
  ci: { repository: string; gh: string } | null;
  /** Wall-clock budget for the whole classification. */
  budgetMs?: number;
  includeBaselineFingerprints?: boolean;
}

export function classifyValidationFailures(
  input: ValidationFailureClassifierInput,
  req: any,
  fingerprint = bunFailureFingerprint,
  importTracer = createImportTracer,
): any {
  const fs = req("node:fs");
  const path = req("node:path");
  const childProcess = req("node:child_process");
  const { createHash } = req("node:crypto");
  const hashDiagnostic = (text: string) => createHash("sha256").update(text).digest("hex");
  const deadline = Date.now() + Math.max(1_000, Math.min(120_000, input.budgetMs ?? 45_000));
  const root: string = fs.realpathSync(input.root);
  const limitations: string[] = [];
  const clip = (text: string, max = 1_000): string =>
    text.length <= max ? text : `${text.slice(0, max - 1)}…`;
  const note = (text: string): void => {
    const value = clip(text);
    if (limitations.length < 20 && !limitations.includes(value)) limitations.push(value);
  };
  const outOfTime = (): boolean => Date.now() > deadline;
  const normalizeName = (name: string): string =>
    name
      .replace(/\s+\[\d+(?:\.\d+)?\s*m?s\]\s*$/, "")
      .replace(/\s+/g, " ")
      .trim();
  const keyOf = (runner: string, file: string | null, name: string): string =>
    `${runner}:${file ?? "?"}::${normalizeName(name)}`;
  // ---------------------------------------------------------------------------
  // Repository files
  // ---------------------------------------------------------------------------
  const tracer = importTracer(root, req, outOfTime);
  const {
    repositoryFiles,
    isRepositoryFile,
    readRepositoryText,
    packageDirectories,
    preloads,
    isTestFile,
    isCodeFile,
    isHelperFile,
    dependenciesOf,
    dependencyCache,
    transpilerFor,
  } = tracer;
  // Only the few files read more than once (titles, helpers) are cached; an
  // import graph reads thousands, once each.
  const textCache = new Map<string, string | null>();
  function cachedRepositoryText(relative: string): string | null {
    if (!textCache.has(relative)) textCache.set(relative, readRepositoryText(relative));
    return textCache.get(relative)!;
  }

  function bySuffix(candidate: string): string | null {
    const trimmed = candidate.replace(/^\.\//, "");
    const matches = repositoryFiles.filter(
      (file) => file === trimmed || file.endsWith(`/${trimmed}`),
    );
    return matches.length === 1 ? matches[0]! : null;
  }

  /** Repository-relative path for a path printed by a runner, or null. */
  function toRepositoryPath(candidate: string, bases: string[]): string | null {
    const cleaned = candidate.replace(/\\/g, "/");
    if (path.posix.isAbsolute(cleaned) || /^[A-Za-z]:\//.test(cleaned)) {
      if (cleaned.startsWith(`${root}/`)) {
        const relative = cleaned.slice(root.length + 1);
        if (isRepositoryFile(relative)) return relative;
      }
      // A path from another checkout (CI, a container mount): find the
      // shortest suffix that names exactly one file here.
      const parts = cleaned.split("/").filter(Boolean);
      for (let start = 0; start < parts.length; start += 1) {
        const suffix = parts.slice(start).join("/");
        if (isRepositoryFile(suffix)) return suffix;
      }
      return null;
    }
    for (const base of bases) {
      const joined = path.posix.normalize(path.posix.join(base || ".", cleaned));
      if (!joined.startsWith("..") && isRepositoryFile(joined)) return joined;
    }
    return bySuffix(cleaned);
  }

  /**
   * The repository directory a runner ran in, told by a test file it printed
   * relative to that. A task runner starts each package's tests in that package,
   * so the command's own directory does not say.
   */
  function runDirectory(printed: string, bases: string[]): string | null {
    const cleaned = printed.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
    if (/^(?:\/|[A-Za-z]:|\.\.\/)/.test(cleaned)) return null;
    const file = toRepositoryPath(cleaned, bases);
    if (file === cleaned) return ".";
    return file?.endsWith(`/${cleaned}`) ? file.slice(0, -cleaned.length - 1) : null;
  }

  function leafTitle(name: string): string {
    const parts = normalizeName(name).split(/ > | › /);
    return parts[parts.length - 1]!.trim();
  }

  function textMentionsTitle(text: string | null, name: string): boolean {
    const leaf = leafTitle(name);
    if (!text || leaf.length === 0) return false;
    return text.includes(leaf) || text.includes(JSON.stringify(leaf).slice(1, -1));
  }
  const fileMentionsTitle = (relative: string, name: string): boolean =>
    textMentionsTitle(cachedRepositoryText(relative), name);

  let testFiles: string[] | null = null;
  /** The one test file whose source contains the title, when exactly one does. */
  function findByTitle(name: string): string | null {
    testFiles ??= repositoryFiles.filter((file) => isTestFile(file)).slice(0, 10_000);
    const leaf = leafTitle(name);
    if (leaf.length < 8) return null;
    let found: string | null = null;
    for (const file of testFiles) {
      if (outOfTime()) return null;
      if (!textMentionsTitle(readRepositoryText(file), name)) continue;
      if (found) return null;
      found = file;
    }
    return found;
  }

  // ---------------------------------------------------------------------------
  // Runner output
  // ---------------------------------------------------------------------------
  type ParsedFailure = {
    runner: string;
    file: string | null;
    name: string;
    outcome: "failed" | "flaky";
    fingerprint?: string;
    /** The repository directory the test ran in; null or absent when nothing shows it. */
    directory?: string | null;
  };
  type ParsedOutput = {
    failures: ParsedFailure[];
    unattributed: string | null;
    /** The runner named an error outside any test. */
    outsideTests: boolean;
  };

  function readArtifact(relative: string | null): string {
    if (!relative) return "";
    try {
      const absolute = path.join(root, relative);
      const real = fs.realpathSync(absolute);
      if (!real.startsWith(`${root}/`)) return "";
      const size = fs.statSync(real).size;
      const limit = 32 * 1024 * 1024;
      if (size <= limit) return fs.readFileSync(real, "utf8");
      const descriptor = fs.openSync(real, "r");
      try {
        const buffer = Buffer.alloc(limit);
        fs.readSync(descriptor, buffer, 0, limit, size - limit);
        return buffer.toString("utf8");
      } finally {
        fs.closeSync(descriptor);
      }
    } catch {
      return "";
    }
  }

  const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
  const TASK_PREFIX = /^((?:@[\w.-]+\/)?[\w.-]+):([\w:.-]+): ?(.*)$/;

  function parseOutput(text: string, cwd: string): ParsedOutput {
    const lines = text.split("\n").map((line) =>
      line
        .replace(ANSI, "")
        .replace(/\r$/, "")
        // GitHub Actions log timestamps, then a mise task label.
        .replace(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z ?/, "")
        .replace(/^\[[\w:.-]+\] /, ""),
    );
    const failures: ParsedFailure[] = [];
    const problems: string[] = [];

    // Bun, per output stream (a task runner prefixes each package's lines).
    type BunStream = {
      header: string | null;
      grouped: boolean;
      stackFile: string | null;
      fails: Array<{
        name: string;
        stackFile: string | null;
        header: string | null;
        fingerprint?: string;
      }>;
      diagnostic: string[];
      failTotal: number | null;
      errors: number;
      exited: boolean;
    };
    const streams = new Map<string, BunStream>();
    let unhandled = false;
    let outsideTests = false;
    // Playwright's closing summary.
    let playwrightSection: "failed" | "flaky" | null = null;
    const playwrightCounts = { failed: 0, flaky: 0 };
    const playwrightListed = { failed: 0, flaky: 0 };
    let playwrightInterrupted = false;
    // Vitest, Jest and pytest.
    let vitestCount: number | null = null;
    let jestCount: number | null = null;
    let jestFile: string | null = null;
    let pytestCount: number | null = null;
    let suiteLevelFailure = false;

    for (const raw of lines) {
      const prefixed = TASK_PREFIX.exec(raw);
      const stream = prefixed ? prefixed[1]! : "";
      const line = prefixed ? prefixed[3]! : raw;
      let state = streams.get(stream);
      if (!state) {
        state = {
          header: null,
          grouped: false,
          stackFile: null,
          fails: [],
          diagnostic: [],
          failTotal: null,
          errors: 0,
          exited: false,
        };
        streams.set(stream, state);
      }

      // --- Bun -------------------------------------------------------------
      // Under GITHUB_ACTIONS Bun opens each file's group with `::group::`.
      const header = /^(::group::)?((?!::)\S[^:]*\.[cm]?[jt]sx?):$/.exec(line);
      if (header && (!header[1] || !state.diagnostic.length)) {
        state.grouped = Boolean(header[1]);
        state.header = header[2]!;
        state.diagnostic = [];
        state.stackFile = null;
        continue;
      }
      if (state.grouped && line === "::endgroup::" && !state.diagnostic.length) {
        state.grouped = false;
        continue;
      }
      const stack =
        /^\s+at\s.*?\(?((?:[A-Za-z]:)?[^\s()]*\.(?:test|spec)\.[cm]?[jt]sx?):\d+:\d+\)?\s*$/.exec(
          line,
        );
      if (stack) state.stackFile ??= stack[1]!;
      const bunFail = /^\(fail\) (.+)$/.exec(line);
      if (bunFail) {
        state.fails.push({
          name: bunFail[1]!,
          stackFile: state.stackFile,
          header: state.header,
          fingerprint: fingerprint(state.diagnostic, hashDiagnostic, state.grouped),
        });
        state.diagnostic = [];
        state.stackFile = null;
        continue;
      }
      if (/^\((?:pass|skip|todo)\) /.test(line)) {
        state.diagnostic = [];
        state.stackFile = null;
      } else if (
        // Allow the grouped reporter's two trailing lines and one overflow
        // sentinel. The fingerprint enforces 128 lines after removing padding.
        state.diagnostic.length <= (state.grouped ? 130 : 128) &&
        (state.diagnostic.length || line.startsWith("error: "))
      ) {
        state.diagnostic.push(line.slice(0, 8_193));
      }

      const bunTotal = /^\s*(\d+) fail$/.exec(line);
      if (bunTotal) {
        state.failTotal = (state.failTotal ?? 0) + Number(bunTotal[1]);
        continue;
      }
      const bunErrors = /^\s*(\d+) errors?$/.exec(line);
      if (bunErrors) {
        state.errors += Number(bunErrors[1]);
        continue;
      }
      if (/Unhandled error between tests/.test(line)) unhandled = true;
      if (/^error: script ".*" exited with code \d+/.test(line)) state.exited = true;

      // --- Playwright ------------------------------------------------------
      const playwrightCount =
        /^\s+(\d+) (failed|flaky|interrupted|did not run|skipped|passed)\b/.exec(line);
      if (playwrightCount) {
        const kind = playwrightCount[2]!;
        playwrightSection = kind === "failed" || kind === "flaky" ? kind : null;
        if (kind === "failed" || kind === "flaky")
          playwrightCounts[kind] += Number(playwrightCount[1]);
        if ((kind === "interrupted" || kind === "did not run") && Number(playwrightCount[1]) > 0) {
          playwrightInterrupted = true;
        }
        continue;
      }
      if (playwrightSection) {
        const entry = /^\s+(?:\[([^\]]+)\] › )?(\S+?):\d+:\d+ › (.+?)\s*$/.exec(line);
        if (entry) {
          failures.push({
            runner: "playwright",
            file: toRepositoryPath(entry[2]!, [cwd]),
            name: entry[3]!,
            outcome: playwrightSection,
          });
          playwrightListed[playwrightSection] += 1;
          continue;
        }
        playwrightSection = null;
      }
      if (/errors? (?:was|were) not a part of any test/i.test(line)) {
        playwrightInterrupted = true;
        outsideTests = true;
      }

      // --- Vitest ----------------------------------------------------------
      const vitest = /^\s*(?:FAIL|×|✗)\s+(\S+\.(?:test|spec)\.[cm]?[jt]sx?)\s+>\s+(.+?)\s*$/.exec(
        line,
      );
      if (vitest) {
        failures.push({
          runner: "vitest",
          file: toRepositoryPath(vitest[1]!, [cwd]),
          directory: runDirectory(vitest[1]!, [cwd]),
          name: vitest[2]!,
          outcome: "failed",
        });
        continue;
      }
      const vitestTotal = /^\s*Tests\s+(\d+) failed/.exec(line);
      if (vitestTotal) {
        vitestCount = (vitestCount ?? 0) + Number(vitestTotal[1]);
        continue;
      }

      // --- Jest ------------------------------------------------------------
      const jestHeader = /^\s*FAIL\s+(\S+\.(?:test|spec)\.[cm]?[jt]sx?)\s*(?:\(.*\))?$/.exec(line);
      if (jestHeader) {
        jestFile = jestHeader[1]!;
        continue;
      }
      const jestEntry = /^\s+● (.+?)\s*$/.exec(line);
      if (jestEntry && jestFile) {
        if (/^Test suite failed to run$/.test(jestEntry[1]!)) suiteLevelFailure = true;
        else {
          failures.push({
            runner: "jest",
            file: toRepositoryPath(jestFile, [cwd]),
            directory: runDirectory(jestFile, [cwd]),
            name: jestEntry[1]!,
            outcome: "failed",
          });
        }
        continue;
      }
      const jestTotal = /^Tests:\s+(\d+) failed/.exec(line);
      if (jestTotal) {
        jestCount = (jestCount ?? 0) + Number(jestTotal[1]);
        continue;
      }

      // --- pytest ----------------------------------------------------------
      const pytest = /^FAILED (\S+?\.py)::(\S.*?)(?: - .*)?$/.exec(line);
      if (pytest) {
        failures.push({
          runner: "pytest",
          file: toRepositoryPath(pytest[1]!, [cwd]),
          name: pytest[2]!,
          outcome: "failed",
        });
        continue;
      }
      if (/^ERROR \S+\.py/.test(line)) suiteLevelFailure = true;
      const pytestTotal = /^=+ .*?\b(\d+) failed\b.* =+$/.exec(line);
      if (pytestTotal) pytestCount = (pytestCount ?? 0) + Number(pytestTotal[1]);
    }

    // Bun: attribute each failure to its file and check every stream's count.
    for (const [stream, state] of streams) {
      const packageDirectory = stream ? packageDirectories.get(stream) : undefined;
      const bases = [packageDirectory, cwd, "."].filter(
        (base): base is string => typeof base === "string",
      );
      const keys = new Set<string>();
      for (const fail of state.fails) {
        let file: string | null = null;
        // A stack frame names the failing file; the nearest header can belong
        // to another file when a parallel run interleaves output.
        if (fail.stackFile) file = toRepositoryPath(fail.stackFile, bases);
        if (!file && fail.header) {
          const candidate = toRepositoryPath(fail.header, bases);
          if (candidate && fileMentionsTitle(candidate, fail.name)) file = candidate;
        }
        const labeledFile = file;
        file ??= findByTitle(fail.name);
        // Interleaved output can hold another package's header.
        const directory = fail.header ? runDirectory(fail.header, bases) : null;
        const ranThere = directory === "." || file?.startsWith(`${directory}/`) === true;
        failures.push({
          runner: "bun",
          file,
          name: fail.name,
          outcome: "failed",
          // A title-only search is enough to classify, but not to attribute diagnostics.
          fingerprint: labeledFile ? fail.fingerprint : undefined,
          directory: ranThere ? directory : null,
        });
        keys.add(keyOf("bun", file, fail.name));
      }
      if (state.fails.length > 0 && state.failTotal === null) {
        problems.push(
          "Bun reported failing tests without its closing summary, so others may be unlisted",
        );
      } else if (state.failTotal !== null && state.failTotal !== keys.size) {
        problems.push(
          `Bun counted ${state.failTotal} failing tests but the output names ${keys.size}`,
        );
      }
      if (state.errors > 0) {
        problems.push("Bun reported errors outside any test");
        outsideTests = true;
      }
      if (state.exited && state.failTotal === null && state.fails.length === 0) {
        problems.push(
          `${stream || "A command"} exited with an error without reporting a failing test`,
        );
      }
    }
    if (unhandled) {
      problems.push("Bun reported an unhandled error between tests");
      outsideTests = true;
    }
    if (playwrightCounts.failed !== playwrightListed.failed) {
      problems.push(
        `Playwright counted ${playwrightCounts.failed} failed tests but listed ${playwrightListed.failed}`,
      );
    }
    if (playwrightInterrupted) {
      problems.push("Playwright interrupted tests or reported errors outside any test");
    }
    const countOf = (runner: string) =>
      new Set(
        failures
          .filter((failure) => failure.runner === runner)
          .map((f) => keyOf(runner, f.file, f.name)),
      ).size;
    if (vitestCount !== null && vitestCount !== countOf("vitest")) {
      problems.push(
        `Vitest counted ${vitestCount} failed tests but the output names ${countOf("vitest")}`,
      );
    }
    if (jestCount !== null && jestCount !== countOf("jest")) {
      problems.push(
        `Jest counted ${jestCount} failed tests but the output names ${countOf("jest")}`,
      );
    }
    if (pytestCount !== null && pytestCount !== countOf("pytest")) {
      problems.push(
        `pytest counted ${pytestCount} failed tests but the output names ${countOf("pytest")}`,
      );
    }
    if (suiteLevelFailure) problems.push("A test file failed to load, so its tests never ran");
    return {
      failures,
      unattributed: problems.length > 0 ? problems.join("; ") : null,
      outsideTests,
    };
  }

  // ---------------------------------------------------------------------------
  // Evidence: what the branch changed
  // ---------------------------------------------------------------------------
  const changed = new Set(input.changedFiles);
  const globalChanges = input.changedFiles.filter((file) => tracer.isGlobalChange(file));
  if (input.changedFilesTruncated)
    note(
      "The changed-file list was too long to send in full, so no failure was classified unrelated by its imports",
    );

  // ---------------------------------------------------------------------------
  // Evidence: static import graph
  // ---------------------------------------------------------------------------
  let graphBudget = 40_000;
  let graphBudgetSpent = false;

  // Mirrors the protocol's MAX_RELATED_IMPORT_HOPS (this function cannot
  // import it): a changed file further than this many import edges from the
  // test's own code makes the failure `undetermined`, not `related`.
  const MAX_RELATED_IMPORT_HOPS = 2;

  /**
   * The files a test loads, and the changed file among them closest to the
   * test's own code, with its distance in import edges (`changedHops`).
   *
   * The test's own code is the test file and the helpers it reaches through
   * other helpers; a file any of them imports is one hop away. A bunfig
   * preload is itself one hop away, as a file the test imports. The walk is
   * breadth-first by distance, every own file first, so the first changed file
   * it meets is the closest. Only a close hit stops the walk; a distant hit
   * keeps walking within the budget so path references see the full closure.
   */
  function importClosure(
    testFile: string,
    withPreloads: boolean,
  ): {
    files: string[];
    changedHit: string | null;
    changedHops: number | null;
    incomplete: boolean;
  } {
    const seen = new Set<string>();
    // Own files expand before anything else; distances in `queue` never
    // decrease, so each file is settled at its shortest distance.
    const own = [testFile];
    const queue: Array<{ file: string; hops: number }> = withPreloads
      ? preloads.map((file) => ({ file, hops: 1 }))
      : [];
    let changedHit: string | null = null;
    let changedHops: number | null = null;
    let incomplete = false;
    let nextOwn = 0;
    let nextQueued = 0;
    while (nextOwn < own.length || nextQueued < queue.length) {
      const isOwn = nextOwn < own.length;
      const file = isOwn ? own[nextOwn++]! : queue[nextQueued]!.file;
      // An own helper is a direct import of the test or of another helper.
      const hops = isOwn ? 1 : queue[nextQueued++]!.hops;
      if (seen.has(file)) continue;
      seen.add(file);
      if (changedHit === null && file !== testFile && changed.has(file)) {
        changedHit = file;
        changedHops = hops;
        if (hops <= MAX_RELATED_IMPORT_HOPS) break;
      }
      if (graphBudget <= 0 || outOfTime()) {
        graphBudgetSpent = true;
        incomplete = true;
        break;
      }
      graphBudget -= 1;
      const { deps, incomplete: partial } = dependenciesOf(file);
      if (partial) incomplete = true;
      for (const dependency of deps) {
        if (seen.has(dependency)) continue;
        if (isOwn && isHelperFile(dependency)) own.push(dependency);
        else queue.push({ file: dependency, hops: isOwn ? 1 : hops + 1 });
      }
    }
    return { files: [...seen], changedHit, changedHops, incomplete };
  }

  // ---------------------------------------------------------------------------
  // Evidence: paths a test names (fixtures, documents, directories it scans)
  // ---------------------------------------------------------------------------
  // A test and its own helpers may name a changed file, its basename or a
  // directory above it. Any other module the test loads counts only by a
  // changed file's full path in its code, as a module that reads that file at
  // run time does: a directory or a basename there is a description (a doc
  // comment's `apps/web`, a `config.json` read from elsewhere), not evidence
  // that this test depends on the change. Comments never count. Neither does the
  // bare name of a root file that many files carry: it is that file's full path
  // too, so only code that reads it from the root counts (`readsRootFile`).
  const GENERIC_BASENAMES = new Set([
    "index.ts",
    "index.tsx",
    "index.js",
    "types.ts",
    "utils.ts",
    "package.json",
    "README.md",
    "AGENTS.md",
  ]);
  const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // One entry per distinct literal; a cheap `includes` gates each pattern.
  // `path` is what a match reports: the changed file, or the directory named.
  type PathToken = { path: string; helperOnly: boolean; pattern: RegExp; rootOnly?: boolean };
  const pathTokens = new Map<string, PathToken>();
  const carriedByMany = (name: string): boolean =>
    GENERIC_BASENAMES.has(name) ||
    repositoryFiles.some((file) => file !== name && path.posix.basename(file) === name);
  for (const file of input.changedFiles) {
    if (!pathTokens.has(file)) {
      pathTokens.set(file, {
        path: file,
        helperOnly: false,
        pattern: new RegExp(`(?:^|[^\\w./-])${escapeRegExp(file)}(?![\\w-])`),
        ...(!file.includes("/") && carriedByMany(file) ? { rootOnly: true } : {}),
      });
    }
    const basename = path.posix.basename(file);
    if (
      basename.length >= 8 &&
      basename.includes(".") &&
      !GENERIC_BASENAMES.has(basename) &&
      !pathTokens.has(basename)
    ) {
      pathTokens.set(basename, {
        path: file,
        helperOnly: true,
        pattern: new RegExp(`["'\`/]${escapeRegExp(basename)}["'\`]`),
      });
    }
    const segments = file.split("/");
    for (let length = segments.length - 1; length >= 2; length -= 1) {
      // A directory counts only as a whole literal or a glob over it: a test
      // that reads or scans that directory.
      const directory = segments.slice(0, length).join("/");
      if (pathTokens.has(directory)) continue;
      pathTokens.set(directory, {
        path: directory,
        helperOnly: true,
        pattern: new RegExp(`["'\`]${escapeRegExp(directory)}/?(?:["'\`]|/\\*)`),
      });
    }
  }

  /**
   * Bun drops ordinary comments but preserves legal block comments. Walk its
   * JavaScript output to remove those too, keeping quoted and template text.
   * A slash outside those tokens can be division or a regexp: refuse that
   * ambiguous analysis rather than interpreting regexp contents as comments.
   */
  function withoutComments(code: string): string | null {
    if (!code.includes("/*") && !code.includes("//")) return code;
    const output: string[] = [];
    let next = 0;
    function quoted(quote: string): boolean {
      output.push(code[next++]!);
      while (next < code.length) {
        const character = code[next++]!;
        output.push(character);
        if (character === "\\") {
          if (next >= code.length) return false;
          output.push(code[next++]!);
        } else if (character === quote) {
          return true;
        } else if (quote === "`" && character === "$" && code[next] === "{") {
          output.push(code[next++]!);
          if (!expression(true)) return false;
        }
      }
      return false;
    }
    function expression(template: boolean): boolean {
      let braces = 0;
      while (next < code.length) {
        const character = code[next]!;
        if (character === '"' || character === "'" || character === "`") {
          if (!quoted(character)) return false;
          continue;
        }
        if (character === "/") {
          if (code[next + 1] === "*") {
            const end = code.indexOf("*/", next + 2);
            if (end < 0) return false;
            output.push(" ");
            next = end + 2;
            continue;
          }
          if (code[next + 1] === "/") {
            const end = code.indexOf("\n", next + 2);
            next = end < 0 ? code.length : end;
            output.push("\n");
            continue;
          }
          return false;
        }
        output.push(character);
        next += 1;
        if (character === "{") braces += 1;
        if (character === "}") {
          if (template && braces === 0) return true;
          braces -= 1;
        }
      }
      return !template;
    }
    return expression(false) ? output.join("") : null;
  }

  /** Null means path evidence is unavailable, never a raw-source fallback. */
  function codeOf(relative: string, text: string): string | null {
    if (!isCodeFile(relative) || !(globalThis as any).Bun?.Transpiler) return null;
    const loader = /\.[cm]?ts$/.test(relative) ? "ts" : "tsx";
    try {
      return withoutComments(transpilerFor(loader).transformSync(text));
    } catch {
      return null;
    }
  }

  /** The arguments of a call, split at its own commas. Null when it is cut off. */
  function callArguments(code: string, open: number): string[] | null {
    const parts: string[] = [];
    let depth = 0;
    let start = open + 1;
    let quote = "";
    for (let at = open; at < code.length && at < open + 2_000; at += 1) {
      const character = code[at]!;
      if (quote) {
        if (character === "\\") at += 1;
        else if (character === quote) quote = "";
      } else if (character === '"' || character === "'" || character === "`") quote = character;
      else if ("([{".includes(character)) depth += 1;
      else if (")]}".includes(character)) {
        depth -= 1;
        if (depth === 0) {
          parts.push(code.slice(start, at).trim());
          return parts;
        }
      } else if (character === "," && depth === 1) {
        parts.push(code.slice(start, at).trim());
        start = at + 1;
      }
    }
    return null;
  }

  const PATH_JOIN = /(?:^|[^\w$])(?:path\.|posix\.)*(?:join|resolve)\(/g;
  const literalOf = (text: string): string | null =>
    /^(["'`])([^"'`$\\]*)\1$/.exec(text)?.[2] ?? null;
  const READS =
    "(?:readFile|readFileSync|createReadStream|existsSync|statSync|readText|Bun\\.file)";
  /** A call whose relative path starts where the command runs, not at the file. */
  const FROM_CWD = new RegExp(`(?<!require\\.|import\\.meta\\.)\\b(?:${READS}|join|resolve)\\($`);

  /** Whether the value at `at` is a list with this name in it, or a variable that is. */
  function holdsName(code: string, at: number, name: string, depth = 0): boolean {
    const start = at + /^\s*/.exec(code.slice(at, at + 200))![0].length;
    if (code[start] === "[") {
      return (callArguments(code, start) ?? []).some((part) => literalOf(part) === name);
    }
    const word = /^[A-Za-z_$][\w$]*/.exec(code.slice(start, start + 200))?.[0];
    if (!word || depth >= 3) return false;
    const declared = new RegExp(`(?:const|let|var)\\s+${escapeRegExp(word)}\\s*=\\s*`).exec(code);
    return (
      declared !== null && holdsName(code, declared.index + declared[0].length, name, depth + 1)
    );
  }

  /**
   * Whether a variable stands for this name where it is used (`before`): it was
   * last bound to the name itself, or to each entry of a list that holds it, by a
   * loop, by a list's own method or by a runner's `each`.
   */
  function standsForName(variable: string, before: number, code: string, name: string): boolean {
    if (!/^[A-Za-z_$][\w$]*$/.test(variable)) return false;
    const word = escapeRegExp(variable);
    const inside = new RegExp(`(?:^|[\\s,{[])${word}(?=$|[\\s,=:}\\]])`);
    const bindings = new RegExp(
      `(?:const|let|var)\\s+${word}\\s*(=|of)\\s*` +
        `|(?:const|let|var)\\s*[{[][^=;]*?\\b${word}\\b[^=;]*?[}\\]]\\s*(?:=|of)` +
        `|(?<!\\b(?:if|while|for|switch)\\s*)\\((?!\\s*(?:const|let|var)\\b)([^()]*)\\)\\s*(?:=>|\\{)`,
      "g",
    );
    let last: RegExpExecArray | null = null;
    for (const found of code.slice(0, before).matchAll(bindings)) {
      if (found[2] === undefined || inside.test(found[2])) last = found;
    }
    if (!last) return false;
    const end = last.index + last[0].length;
    if (last[1] === "of") return holdsName(code, end, name);
    if (last[1] === "=") return literalOf(code.slice(end, end + name.length + 2)) === name;
    if (last[2]?.split(",")[0]!.trim() !== variable) return false;
    const call = code
      .slice(0, last.index)
      .replace(/\basync\s*$/, "")
      .trimEnd();
    const method = /\.(?:map|flatMap|forEach|filter|some|every|find)\($/.exec(call);
    if (method) {
      const list = call.slice(0, method.index);
      if (list.endsWith("]")) return holdsName(code, list.lastIndexOf("["), name);
      const named = /(?<![\w$.])[A-Za-z_$][\w$]*$/.exec(list);
      return named !== null && holdsName(code, named.index, name);
    }
    const each = /\.each\([^()]*\)\(\s*(["'`])[^\n]*\1,$/.exec(call);
    return each !== null && holdsName(code, each.index + ".each(".length, name);
  }

  /** Whether the path joined by the call that opens at `open` is read, at once or by name. */
  function isRead(open: number, code: string): boolean {
    const head = code.slice(Math.max(0, open - 200), open + 1);
    const call = "(?:path\\.|posix\\.)*(?:join|resolve)\\($";
    if (new RegExp(`(?:^|[^\\w$])${READS}\\(\\s*${call}`).test(head)) return true;
    const kept = new RegExp(`(?:const|let|var)\\s+([\\w$]+)\\s*=\\s*${call}`).exec(head)?.[1];
    return (
      kept !== undefined &&
      new RegExp(`(?:^|[^\\w$])${READS}\\(\\s*${escapeRegExp(kept)}(?![\\w$])`).test(
        code.slice(open),
      )
    );
  }

  /**
   * The repository directory an expression of `file` stands for (`.` is the
   * root), or null when its text does not say. A parameter or a temporary
   * folder says nothing, whatever it is called; only an imported name is taken
   * at its word, because its value is in another module. `cwd` is where the test
   * ran, or null when that is not known.
   */
  function directoryOf(
    expression: string,
    file: string,
    code: string,
    cwd: string | null,
    depth = 0,
  ): string | null {
    const own = path.posix.dirname(file);
    const text = expression.trim().replace(/^await\s+/, "");
    if (depth > 6 || text.length === 0 || text.length > 1_000) return null;
    if (/^(?:import\.meta\.(?:dir|dirname)|__dirname)$/.test(text)) return own;
    if (/^(?:path\.|posix\.)*dirname\((?:__filename|import\.meta\.(?:path|filename))\)$/.test(text))
      return own;
    if (/^(?:path\.|posix\.)*dirname\((?:url\.)?fileURLToPath\(import\.meta\.url\)\)$/.test(text))
      return own;
    if (/^(?:globalThis\.)?process\.cwd\(\)$/.test(text)) return cwd;
    if (/["'`]--show-toplevel["'`\s]/.test(text)) return ".";
    const url =
      /^(?:(?:url\.)?fileURLToPath\()?new URL\((["'`])([^"'`$]*)\1,\s*import\.meta\.url\)(?:\.pathname|\))?$/.exec(
        text,
      );
    if (url) return path.posix.join(own, url[2]!).replace(/(.)\/$/, "$1");
    const joined = /^(?:path\.|posix\.)*(?:join|resolve)(?=\()/.exec(text);
    if (joined) {
      const parts = callArguments(text, joined[0].length);
      const base = parts?.length ? startOf(parts[0]!, file, code, cwd, depth + 1) : null;
      const rest = (parts ?? []).slice(1).map(literalOf);
      if (base === null || rest.some((part) => part === null || part.startsWith("/"))) return null;
      return path.posix.join(base, ...(rest as string[])).replace(/(.)\/$/, "$1");
    }
    const name = /^([A-Za-z_$][\w$]*)(?:\(\))?$/.exec(text)?.[1];
    if (!name) return null;
    const declared = new RegExp(
      `(?:const|let|var)\\s+${escapeRegExp(name)}\\s*=\\s*([^;\\n]+(?:\\n[ \\t]+[^;\\n]+)*);?`,
    ).exec(code);
    if (declared) return directoryOf(declared[1]!, file, code, cwd, depth + 1);
    const imported = new RegExp(`import[^;]*[{,\\s]${escapeRegExp(name)}[},\\s][^;]*from`).test(
      code,
    );
    return imported && /repo|root/i.test(name) ? "." : null;
  }

  /** The directory a path starts in that is joined from this first part. */
  function startOf(
    expression: string,
    file: string,
    code: string,
    cwd: string | null,
    depth = 0,
  ): string | null {
    const literal = literalOf(expression.trim());
    if (literal === null) return directoryOf(expression, file, code, cwd, depth);
    return cwd === null || literal.startsWith("/") ? null : path.posix.join(cwd, literal);
  }

  /**
   * Whether this code reads a root file from the root: by a path relative to
   * itself, joined onto a directory that is the root, or by its bare name where
   * the test ran in the root. In a test's own code a read of `join(ROOT, name)`
   * counts too when `name` comes from a list that holds it.
   */
  function readsRootFile(
    name: string,
    file: string,
    code: string,
    helper: boolean,
    cwd: string | null,
  ): boolean {
    const escaped = escapeRegExp(name);
    const isRoot = (expression: string, rest = "."): boolean => {
      const base = startOf(expression, file, code, cwd);
      return base !== null && path.posix.join(base, rest) === ".";
    };
    const own = path.posix.dirname(file);
    for (const match of code.matchAll(new RegExp(`["'\`]((?:\\.{1,2}/)+)${escaped}["'\`]`, "g"))) {
      // Joined onto a directory it is judged below, as a part of that path.
      const before = code.slice(Math.max(0, match.index - 60), match.index).trimEnd();
      if (before.endsWith(",")) continue;
      const from = FROM_CWD.test(before) ? cwd : own;
      if (from !== null && path.posix.join(from, match[1]!).replace(/\/$/, "") === ".") return true;
    }
    if (cwd === "." && new RegExp(`(?:^|[^\\w$])${READS}\\(\\s*["'\`]${escaped}["'\`]`).test(code))
      return true;
    for (const match of code.matchAll(
      new RegExp(`\`\\$\\{([^{}]*)\\}((?:/\\.\\.)*)/${escaped}\``, "g"),
    )) {
      if (isRoot(match[1]!, `.${match[2]}`)) return true;
    }
    for (const match of code.matchAll(
      new RegExp(`([\\w$.]+(?:\\(\\))?)\\s*\\+\\s*["'\`]/${escaped}["'\`]`, "g"),
    )) {
      if (isRoot(match[1]!)) return true;
    }
    const listed = helper && new RegExp(`["'\`]${escaped}["'\`]`).test(code);
    // A promise has a `resolve` as well.
    const importsResolve =
      /import\s*\{[^}]*\bresolve\b[^}]*\}\s*from\s*["'](?:node:)?path(?:\/posix)?["']/.test(code);
    for (const match of code.matchAll(PATH_JOIN)) {
      const open = match.index + match[0].length - 1;
      const parts = callArguments(code, open);
      if (parts?.length === 1 && literalOf(parts[0]!) === name) {
        // `resolve("AGENTS.md")` starts where the test ran.
        const ofPath =
          /(?:path|posix)\.resolve\($/.test(match[0]) ||
          (importsResolve && /^[^.]?resolve\($/.test(match[0]));
        if (cwd === "." && ofPath) return true;
      }
      if (!parts || parts.length < 2) continue;
      const last = literalOf(parts.at(-1)!);
      const middle = parts.slice(1, -1).map(literalOf);
      if (middle.some((part) => part === null)) continue;
      if (last === null) {
        if (
          listed &&
          isRead(open, code) &&
          standsForName(parts.at(-1)!, match.index, code, name) &&
          isRoot(parts[0]!, path.posix.join(".", ...(middle as string[])))
        )
          return true;
      } else if (path.posix.basename(last) === name) {
        const rest = path.posix.join(".", ...(middle as string[]), path.posix.dirname(last));
        if (isRoot(parts[0]!, rest)) return true;
      }
    }
    return false;
  }

  const referenceCache = new Map<string, string | null>();
  // Both depend on where the test ran (`cwd`), as a relative read does.
  const unavailableReferences = new Set<string>();
  const unavailableKey = (file: string, cwd: string | null): string => `${cwd ?? "?"}:${file}`;
  function referenceIn(file: string, helper: boolean, cwd: string | null): string | null {
    const cacheKey = `${helper ? "helper" : "module"}:${unavailableKey(file, cwd)}`;
    if (referenceCache.has(cacheKey)) return referenceCache.get(cacheKey)!;
    let found: string | null = null;
    const text = textCache.get(file) ?? readRepositoryText(file);
    if (text) {
      const candidates = [...pathTokens].filter(
        ([literal, token]) => (helper || !token.helperOnly) && text.includes(literal),
      );
      // Most files name no changed path at all, so only those that might are
      // parsed to drop their comments.
      const code = candidates.length > 0 ? codeOf(file, text) : "";
      if (code === null) {
        // A substring can be only a prefix of a longer path. Failed analysis
        // leaves uncertainty only when a complete raw pattern could match;
        // raw text still never supplies positive path evidence.
        if (candidates.some(([, token]) => token.pattern.test(text))) {
          unavailableReferences.add(unavailableKey(file, cwd));
        }
        referenceCache.set(cacheKey, null);
        return null;
      }
      for (const [literal, token] of candidates) {
        if (token.rootOnly) {
          if (readsRootFile(literal, file, code, helper, cwd)) {
            found = token.path;
            break;
          }
          // A mention is no evidence of a dependency, nor that there is none.
          if (token.pattern.test(code)) unavailableReferences.add(unavailableKey(file, cwd));
        } else if (token.pattern.test(code)) {
          found = token.path;
          break;
        }
      }
    }
    referenceCache.set(cacheKey, found);
    return found;
  }

  /** The test file and the helpers it reaches through its own imports. */
  function helpersOf(testFile: string, closure: string[]): Set<string> {
    const inClosure = new Set(closure);
    const reached = new Set([testFile]);
    const queue = [testFile];
    for (let next = 0; next < queue.length; next += 1) {
      for (const dependency of dependencyCache.get(queue[next]!)?.deps ?? []) {
        if (reached.has(dependency) || !inClosure.has(dependency)) continue;
        reached.add(dependency);
        queue.push(dependency);
      }
    }
    return new Set([testFile, ...[...reached].filter(isHelperFile)]);
  }

  function referencedChange(testFile: string, files: string[], cwd: string | null): string | null {
    const helpers = helpersOf(testFile, files);
    for (const file of files) {
      if (outOfTime()) return null;
      const found = referenceIn(file, helpers.has(file), cwd);
      if (found) return found;
    }
    return null;
  }

  // ---------------------------------------------------------------------------
  // Evidence: the repository's flake registry
  // ---------------------------------------------------------------------------
  const registryRows: Array<{ file: string | null; names: string[] }> = [];
  for (const file of repositoryFiles) {
    if (!/^docs\/tests\/flaky-tests\/(?:[^/]+\/)*0000-index\.md$/.test(file)) continue;
    const text = cachedRepositoryText(file) ?? "";
    let columns: { status: number; test: number; file: number } | null = null;
    for (const line of text.split("\n")) {
      if (!line.trim().startsWith("|")) {
        columns = null;
        continue;
      }
      const cells = line
        .split("|")
        .slice(1, -1)
        .map((cell) => cell.trim());
      const lowered = cells.map((cell) => cell.toLowerCase());
      if (lowered.includes("status") && lowered.includes("test")) {
        columns = {
          status: lowered.indexOf("status"),
          test: lowered.indexOf("test"),
          file: lowered.indexOf("file"),
        };
        continue;
      }
      if (!columns || /^:?-+:?$/.test(cells[0] ?? "")) continue;
      const status = (cells[columns.status] ?? "").toLowerCase();
      if (!status || /resolved|fixed|closed|removed|deleted/.test(status)) continue;
      const testCell = cells[columns.test] ?? "";
      const quoted = [...testCell.matchAll(/`([^`]+)`/g)].map((match) => match[1]!);
      const names = (
        quoted.length > 0 ? quoted : [testCell.replace(/\s*\(\d{4}-\d\d-\d\d\)\s*$/, "")]
      )
        .map(normalizeName)
        .filter((name) => name.length > 0);
      const fileCell =
        columns.file >= 0
          ? (cells[columns.file] ?? "")
              .replace(/`/g, "")
              .replace(/:\d+(?::\d+)?$/, "")
              .trim()
          : "";
      registryRows.push({ file: fileCell || null, names });
    }
  }
  function inFlakeRegistry(failure: ParsedFailure): boolean {
    const name = normalizeName(failure.name);
    const leaf = leafTitle(name);
    return registryRows.some((row) => {
      if (row.file && failure.file && row.file !== failure.file) return false;
      return row.names.some(
        (entry) =>
          entry === name ||
          ((row.file !== null || failure.file === null) &&
            (name.endsWith(entry) || (leaf.length >= 12 && entry.endsWith(leaf)))),
      );
    });
  }

  // ---------------------------------------------------------------------------
  // Evidence: the target branch's CI on the merge-base commit
  // ---------------------------------------------------------------------------
  let ciKeys: Set<string> | null | undefined;
  function targetCiFailures(): Set<string> | null {
    if (ciKeys !== undefined) return ciKeys;
    ciKeys = null;
    if (!input.ci || !input.mergeBase) return null;
    const { repository, gh } = input.ci;
    const commit = input.mergeBase.slice(0, 12);
    const listed = childProcess.spawnSync(
      gh,
      ["api", `repos/${repository}/commits/${input.mergeBase}/check-runs?per_page=100`],
      { cwd: root, encoding: "utf8", maxBuffer: 8 * 1024 * 1024, timeout: 20_000 },
    );
    if (listed.status !== 0) {
      note(`The target branch's CI result for ${commit} could not be read`);
      return null;
    }
    let runs: any[] = [];
    try {
      runs = JSON.parse(listed.stdout).check_runs ?? [];
    } catch {
      note(`The target branch's CI result for ${commit} was unreadable`);
      return null;
    }
    if (runs.length === 0) {
      note(`No CI ran on the merge-base commit ${commit}`);
      return null;
    }
    if (runs.some((run) => run.status !== "completed")) {
      note(`CI on the merge-base commit ${commit} had not finished`);
    }
    const failed = runs
      .filter(
        (run) =>
          run.status === "completed" &&
          run.conclusion === "failure" &&
          run.app?.slug === "github-actions" &&
          Number.isSafeInteger(run.id),
      )
      .slice(0, 6);
    const keys = new Set<string>();
    // Check runs and Actions jobs have distinct IDs. Resolve the job through
    // its check_run_url instead of treating the check ID as a job ID.
    const jobs: any[] = [];
    if (failed.length > 0 && !outOfTime()) {
      try {
        const workflows = childProcess.spawnSync(
          gh,
          ["api", `repos/${repository}/actions/runs?head_sha=${input.mergeBase}&per_page=100`],
          { cwd: root, encoding: "utf8", maxBuffer: 8 * 1024 * 1024, timeout: 10_000 },
        );
        if (workflows.status !== 0) throw new Error("workflow lookup failed");
        for (const workflow of (JSON.parse(workflows.stdout).workflow_runs ?? []).slice(0, 6)) {
          if (outOfTime()) break;
          if (!Number.isSafeInteger(workflow.id)) continue;
          const listedJobs = childProcess.spawnSync(
            gh,
            ["api", `repos/${repository}/actions/runs/${workflow.id}/jobs?per_page=100`],
            { cwd: root, encoding: "utf8", maxBuffer: 8 * 1024 * 1024, timeout: 10_000 },
          );
          if (listedJobs.status !== 0) continue;
          jobs.push(...(JSON.parse(listedJobs.stdout).jobs ?? []));
        }
      } catch {
        note(`Actions jobs on ${commit} could not be resolved`);
      }
    }
    for (const run of failed) {
      if (outOfTime()) {
        note(`Reading CI logs for ${commit} ran out of time`);
        break;
      }
      const job = jobs.find(
        (job) =>
          Number.isSafeInteger(job.id) &&
          job.check_run_url === `https://api.github.com/repos/${repository}/check-runs/${run.id}`,
      );
      if (!job) {
        note(
          `The Actions job for CI check ${run.name ?? run.id} on ${commit} could not be resolved`,
        );
        continue;
      }
      // Logs can be large; the failing tests and summaries are at the end.
      // Current gh refuses output with terminal escapes unless allowed; an
      // older gh rejects the flag, so it is retried without it.
      const logs = childProcess.spawnSync(
        "sh",
        [
          "-c",
          '{ "$0" api --allow-escape-sequences "$1" 2>/dev/null || "$0" api "$1"; } | tail -c 16777216',
          gh,
          `repos/${repository}/actions/jobs/${job.id}/logs`,
        ],
        { cwd: root, encoding: "utf8", maxBuffer: 20 * 1024 * 1024, timeout: 30_000 },
      );
      if (logs.status !== 0 || typeof logs.stdout !== "string" || logs.stdout.length === 0) {
        note(`The log of CI job ${run.name ?? run.id} on ${commit} could not be read`);
        continue;
      }
      for (const failure of parseOutput(logs.stdout, ".").failures) {
        if (failure.outcome === "failed")
          keys.add(keyOf(failure.runner, failure.file, failure.name));
      }
    }
    ciKeys = keys;
    return keys;
  }

  // ---------------------------------------------------------------------------
  // Classification
  // ---------------------------------------------------------------------------
  function classify(failure: ParsedFailure): any {
    const reasons: string[] = [];
    let changedPath: string | undefined;
    let changedPathHops: number | undefined;
    const cwd = failure.directory ?? null;
    if (failure.outcome === "flaky") reasons.push("passed-on-retry");
    if (inFlakeRegistry(failure)) reasons.push("known-flaky");
    const traceable =
      failure.runner === "bun" || failure.runner === "vitest" || failure.runner === "jest";
    if (!failure.file) {
      reasons.push("test-file-unknown");
    } else {
      if (changed.has(failure.file)) reasons.push("test-file-changed");
      if (!traceable || !isCodeFile(failure.file)) {
        reasons.push("not-import-traceable");
      } else if (!changed.has(failure.file)) {
        const closure = importClosure(failure.file, failure.runner === "bun");
        const close =
          closure.changedHit !== null && (closure.changedHops ?? 0) <= MAX_RELATED_IMPORT_HOPS;
        // A distant import still lets path references across the bounded
        // closure decide, including references in non-helper modules.
        const referenced = close ? null : referencedChange(failure.file, closure.files, cwd);
        if (close) {
          reasons.push("imports-changed-file");
          changedPath = closure.changedHit!;
          changedPathHops = closure.changedHops!;
        } else if (referenced) {
          reasons.push("references-changed-path");
          changedPath = referenced;
        } else if (closure.changedHit) {
          // Never `unrelated`: the verifier sees the distant import.
          reasons.push("reaches-changed-file-indirectly");
          changedPath = closure.changedHit;
          changedPathHops = closure.changedHops!;
        } else if (input.changedFilesTruncated || globalChanges.length > 0) {
          reasons.push("global-change");
          changedPath ??= globalChanges[0];
        } else if (
          closure.incomplete ||
          closure.files.some((file) => unavailableReferences.has(unavailableKey(file, cwd))) ||
          input.changedFiles.some((file) => !isCodeFile(file) && !/^docs\/.*\.md$/.test(file))
        ) {
          reasons.push("dependency-graph-incomplete");
        } else {
          reasons.push("no-changed-dependency");
        }
      }
    }
    let verdict: string;
    if (reasons.includes("passed-on-retry")) verdict = "unrelated";
    else if (
      reasons.includes("test-file-changed") ||
      reasons.includes("imports-changed-file") ||
      reasons.includes("references-changed-path")
    )
      verdict = "related";
    else if (reasons.includes("no-changed-dependency")) verdict = "unrelated";
    else verdict = "undetermined";
    return {
      key: clip(keyOf(failure.runner, failure.file, failure.name)),
      runner: failure.runner,
      file: failure.file === null ? null : clip(failure.file),
      name: clip(normalizeName(failure.name) || failure.name.trim() || "(unnamed test)"),
      outcome: failure.outcome,
      verdict,
      reasons,
      ...(changedPath ? { changedPath: clip(changedPath) } : {}),
      ...(changedPathHops !== undefined ? { changedPathHops } : {}),
    };
  }

  const commands: any[] = [];
  const fingerprints: Array<Array<string | null>> = [];
  let listedTotal = 0;
  for (const command of input.commands.slice(0, 32)) {
    const text = `${readArtifact(command.stdoutPath)}\n${readArtifact(command.stderrPath)}`;
    const parsed = parseOutput(text, command.cwd || ".");
    const unique = new Map<string, ParsedFailure>();
    for (const failure of parsed.failures) {
      const key = keyOf(failure.runner, failure.file, failure.name);
      const existing = unique.get(key);
      // A test listed as both failed and flaky (two projects) stays failed.
      if (!existing || (existing.outcome === "flaky" && failure.outcome === "failed")) {
        unique.set(key, failure);
      } else if (existing.fingerprint !== failure.fingerprint) {
        existing.fingerprint = undefined;
      }
    }
    const room = Math.max(0, Math.min(100, 200 - listedTotal));
    const all = [...unique.values()];
    const selected = all.slice(0, room);
    const listed = selected.map(classify);
    if (input.includeBaselineFingerprints) {
      fingerprints.push(selected.map((failure) => failure.fingerprint ?? null));
    }
    listedTotal += listed.length;
    let unattributed = parsed.unattributed;
    if (command.status === "incomplete") {
      unattributed = unattributed
        ? `The command did not finish; ${unattributed}`
        : "The command did not finish, so tests it never reached are unlisted";
    } else if (all.length === 0) {
      unattributed ??=
        "The output names no failing test (for example a type, lint or build error, a crash or a timeout)";
    } else if (all.every((failure) => failure.outcome === "flaky") && !unattributed) {
      unattributed = "Every listed test passed on retry, yet the command still failed";
    }
    commands.push({
      command: command.command,
      failures: listed,
      omittedFailures: all.length - listed.length,
      unattributed: unattributed !== null,
      ...(unattributed ? { unattributedReason: clip(unattributed) } : {}),
      ...(parsed.outsideTests ? { outsideTests: true } : {}),
    });
  }

  // CI is read last, and only when a failure is still blocking or open.
  const open = commands.flatMap((command) =>
    command.failures.filter((failure: any) => failure.verdict !== "unrelated"),
  );
  if (open.length > 0) {
    const keys = targetCiFailures();
    if (keys) {
      for (const failure of open) {
        if (!keys.has(failure.key)) continue;
        failure.reasons.push("failed-on-target-ci");
        failure.verdict = "unrelated";
      }
    }
  }
  if (graphBudgetSpent) {
    note(
      "The import graph ran out of budget, so some failures are undetermined rather than classified",
    );
  }

  const triage = { version: 1, mergeBase: input.mergeBase, commands, limitations };
  return input.includeBaselineFingerprints ? { triage, fingerprints } : triage;
}

/** `bun -e` source: decodes the base64 JSON input in argv[1] and prints the triage. */
export const VALIDATION_FAILURE_CLASSIFIER_SCRIPT = `const input = JSON.parse(Buffer.from(process.argv[1], "base64").toString());
process.stdout.write(JSON.stringify((${classifyValidationFailures.toString()})(input, require, (${bunFailureFingerprint.toString()}), (${createImportTracer.toString()}))));`;
