/**
 * Says when a whole command stopped because this machine lacks a program or a
 * shared library, before or between its tests, so that no failing test names it
 * (`docs/architecture/test-step.md`, "A command that stops for something
 * missing").
 *
 * Two halves run in the environment, shipped as source via toString(), so every
 * function here must stay self-contained:
 *
 * - `createStoppedByScanner` in the detached worker, which alone sees both
 *   output streams in order. It only notes what the output names.
 * - `attachStoppedBy` in the per-test reader (`validation-tests-read.ts`), which
 *   looks the names up on the machine and in the change.
 *
 * A wrong answer hides a failure the change caused, while a missed one only
 * costs a Fix, so everything in doubt stays a failure.
 */
import {
  type ReviewValidationMissing,
  type ReviewValidationTestReport,
} from "@orkestrator/protocol/review-workflow";
import type {
  createOutputReader,
  missingToolLimitation,
  shownToolName,
} from "../test-selection/index.js";
import type { createPresenceCheck, namedAsMissing } from "./validation-missing-tools.js";

export interface StoppedByScanner {
  /** Feeds one chunk of stream `stream` (0 stdout, 1 stderr). */
  push(stream: number, chunk: Uint8Array): void;
  /** What a command that failed with this code names as missing where it ended, or null. */
  finish(exitCode?: number | null): ReviewValidationMissing[] | null;
}

/**
 * Reads what a command prints. What it names as missing explains its end only
 * when no line says that a test or a check failed or that a program crashed for
 * another reason, and when one of these holds:
 *
 * - the last thing any program said names it. The stack and the fields a runtime
 *   prints below its error, and a task runner's lines, are no other thing;
 * - the last thing said, or the command's own exit code, is that a program ended
 *   with exit code 127, which shells and the dynamic loader answer for something
 *   missing. The name can then stand further up, because a launcher prints the
 *   log of what it started first.
 *
 * Otherwise the command went on without it and failed for something else. The
 * same is asked of each program a task runner reports as failed: a runner can go
 * on, or run several at once, and one that failed for a reason of its own is not
 * excused by a tool another one lacks.
 */
export function createStoppedByScanner(
  createReader: typeof createOutputReader,
  named: typeof namedAsMissing,
  missingTool: typeof missingToolLimitation,
): StoppedByScanner {
  const MAX_NAMES = 8;
  const MAX_BOX_LINES = 200;
  // Only such a line is worth the exact patterns: a command can print millions.
  const mayName =
    /not found|no such file|ENOENT|cannot open shared object|library not loaded|cannot run program|not recognized|: no \S+ in \(|doesn't exist at|not installed|no module named/i;
  const exit127 = /\b(?:code|status|exit(?:ed)?(?: with)?|error)[\s:=(]*127\b/i;
  // What Node, Bun, Python and Java print around the error that ended them.
  const frame =
    /^\s+at |^\s+\.\.\. \d+ (?:more|common frames omitted)$|^\s*\^+\s*$|^\s*\d+ \| |^\s*throw [\w$]+; \/\/ |^[\]})]+[;,]?$|^(?:Node\.js|Bun) v\d|^Emitted '\w+' event on |^(?:node|file|\/)\S*:\d+$|^\s+File "[^"]+", line \d+|^\s*Traceback \(most recent call last\):$/;
  const field = /^\s+(?:[\w$]+|\[\w+\]): /;
  const errorName =
    /^\s*(?:Uncaught )?(?:Exception in thread "[^"]*" )?(?:[\w$]+\.)*[\w$]*(?:Error|Exception)(?: \[[^\]]+\])?: /;
  // A program that reports how another one ended says nothing about why.
  const commandFailed = /^\s*(?:[\w$]*Error|error): Command failed\b/;
  // What follows the line that names it and is still the same error.
  const goesOn = {
    // macOS's loader: who asked for the library, where it looked, and its abort.
    loader: /^\s+Referenced from: |^\s+Reason: (?:tried: |image not found)|\bAbort trap: 6\b/,
    // Java's system error below the one that names the program.
    java: /\bCaused by: java\.io\.IOException: error=2, No such file or directory$/,
    playwright: /^\s*Call log:|^\s+- /,
  };
  let failed = false;
  /** When the newest line that counts arrived. */
  let newest = 0;
  let last: ReviewValidationMissing[] = [];
  /** Whether the last thing said is that a program ended with exit code 127. */
  let ended127 = false;
  /** Whether something is said to be missing that is no tool, as a script of the project. */
  let unnamed = false;
  const all = new Map<string, ReviewValidationMissing>();

  // Since the last line of a task runner that a program failed:
  /** whether the last thing said names something missing, */
  let fresh = false;
  /** and whether exit code 127 was reported. */
  let said127 = false;
  /** What explains the programs that task runners reported as failed. */
  const blamed = new Map<string, ReviewValidationMissing>();
  /**
   * The runners that reported the same failure since, each with its depth, or
   * null once something else was said. One around another reports it again, but
   * one that runs programs side by side and reports twice speaks of two.
   */
  let around: Map<string, number> | null = null;

  /** The error of the last line that named something, for the lines that go on with it. */
  let after: { key: string; rest: RegExp } | null = null;
  /** The Python traceback being read, and whether its last frame starts a program. */
  let traceback: { key: string; starts: boolean } | null = null;
  /** Playwright's error without its reason, which stands in the box below it. */
  let launch: string | null = null;
  let box: { key: string; lines: string[] } | null = null;

  /** The tools a text names; `starts` when a Python traceback says that a program was started. */
  const tools = (text: string, starts = false): ReviewValidationMissing[] => {
    // The worker's own shell has this name, and macOS's bash 3.2 adds no "line N".
    const said = text.replace(/^review-validation: (?=[^\s:]+: command not found)/, "bash: ");
    // Python's error reads as that of any missing file without its caller.
    const found = named((starts ? "_execute_child\n" : "") + said).map(({ kind, name }) => ({
      kind,
      name,
    }));
    // Forms only the worker's own reading knows: make's, and a Python test tool.
    const tool = /`([^`]+)`/.exec(
      missingTool(127, "./", said.replace(/^\[[^\]\s]+\] /, "")) ?? "",
    )?.[1];
    if (tool && !found.some((one) => one.name === tool)) {
      found.push({ kind: "program", name: tool });
    }
    // A file in a person's own folder is nothing a machine provides, and its
    // path would name them.
    return found.filter(({ name }) => !/^(?:\/var)?\/(?:home|Users|root)\//.test(name));
  };
  /** Notes what was said last, and what it names. */
  const note = (names: ReviewValidationMissing[], is127: boolean, at: number) => {
    for (const one of names) if (all.size < MAX_NAMES + 1) all.set(one.name, one);
    if (at < newest) return;
    newest = at;
    last = names;
    ended127 = is127;
    fresh = names.length > 0;
    said127 ||= is127;
    around = null;
  };

  const reader = createReader((line, at, stream) => {
    if (line.kind === "failed") {
      failed = true;
      return;
    }
    if (line.kind === "ended") {
      if (at < newest) {
        // Its place among the others is unknown, but nothing named can explain it.
        failed ||= all.size === 0;
        return;
      }
      newest = at;
      if (exit127.test(line.text)) ended127 = said127 = true;
      const make = /^g?make(?:\[(\d+)\])?: /.exec(line.text);
      const runner = make
        ? "make"
        : line.text.startsWith("[")
          ? "mise"
          : /: Exited with code \d+$/.test(line.text)
            ? "bun"
            : null;
      const depth = Number(make?.[1] ?? 0);
      const reasons = fresh ? last : said127 && !unnamed ? [...all.values()] : [];
      if (reasons.length > 0) {
        for (const one of reasons) blamed.set(one.name, one);
        around = new Map();
      } else if (!around || (runner && (around.get(runner) ?? Infinity) <= depth)) {
        failed = true;
      }
      if (runner) around?.set(runner, depth);
      fresh = said127 = false;
      return;
    }
    const { text, body } = line;
    // Tasks that run at once share a stream. These words only read as a task's name.
    const key = stream + " " + line.task.replace(/^(?:Caused by|Call log): $/, "");

    if (box?.key === key) {
      box.lines.push(body);
      const closed = body.includes("╚");
      if (!closed && box.lines.length < MAX_BOX_LINES) return;
      const names = closed ? tools(box.lines.join("\n")) : [];
      box = null;
      if (names.length === 0) failed = true;
      note(names, false, at);
      after = { key, rest: goesOn.playwright };
      return;
    }
    if (launch === key) {
      launch = null;
      if (/^\s*╔/.test(body)) {
        box = { key, lines: [body] };
        return;
      }
      failed = true;
    }
    if (/^(?:\w*Error: )?browserType\.launch\w*:$/i.test(body)) {
      failed ||= launch !== null || box !== null;
      launch = key;
      return;
    }
    if (after?.key === key && (after.rest.test(body) || after.rest.test(text))) return;

    let starts = false;
    if (/^\s*Traceback \(most recent call last\):$/.test(body)) {
      traceback = { key, starts: false };
    } else if (traceback?.key === key) {
      if (/^\s+File "/.test(body)) {
        traceback.starts = /\bsubprocess\.py", line \d+, in _execute_child$/.test(body);
      } else if (!/^\s/.test(body)) {
        // The error itself, which ends the traceback.
        starts = traceback.starts;
        traceback = null;
      }
    }
    const names = mayName.test(text) ? tools(text, starts) : [];
    if (names.length === 0 && mayName.test(text)) unnamed = true;
    // The error that names it is no failure of its own, unless it says so.
    const is127 = exit127.test(text);
    const said = names.length > 0 || is127;
    const plain = (one: string) =>
      said ? one.replace(errorName, "").replace(/\berror=2\b/, "") : one;
    if (frame.test(body)) return;
    if (!commandFailed.test(body)) failed ||= reader.saysFailure(plain(text), plain(body));
    if (field.test(body)) return;
    if (names.length > 0) {
      const rest = /\bLibrary not loaded: /.test(text)
        ? goesOn.loader
        : /\bCannot run program\b/.test(text)
          ? goesOn.java
          : null;
      after = rest && { key, rest };
    } else if (after?.key === key) after = null;
    note(names, is127, at);
  });

  return {
    push: (stream, chunk) => reader.push(stream, chunk),
    finish(exitCode) {
      reader.end();
      // An error whose reason never came says nothing about the machine.
      if (failed || launch !== null || box !== null) return null;
      const end =
        last.length > 0
          ? last
          : (ended127 || exitCode === 127) && !unnamed
            ? [...all.values()]
            : [];
      if (end.length === 0) return null;
      for (const one of end) blamed.set(one.name, one);
      // Too many to look up all of them, so nothing is proven.
      return blamed.size <= MAX_NAMES ? [...blamed.values()] : null;
    },
  };
}

export interface StoppedByInput {
  root: string;
  /** The commit the command ran at, and where the change left its target branch. */
  headRef: string | null;
  mergeBase: string | null;
  /** What the worker noted, from its saved state. */
  names: unknown;
}

/**
 * Adds to the report of a failed command what stopped it, and why that does not
 * settle it when something else may: the program is there, or the change can be
 * the reason that it is not found.
 */
export function attachStoppedBy(
  report: ReviewValidationTestReport,
  input: StoppedByInput,
  req: (id: string) => any,
  presenceCheck: typeof createPresenceCheck,
  shownName: typeof shownToolName,
): void {
  const { spawnSync } = req("node:child_process");
  const path = req("node:path");
  const { root, headRef, mergeBase } = input;
  if (report.status !== "failed" || !Array.isArray(input.names)) return;
  const names: ReviewValidationMissing[] = input.names
    .filter(
      (one) =>
        one &&
        ["program", "library", "package"].includes(one.kind) &&
        typeof one.name === "string" &&
        /^[\w@.+/:-]{1,300}$/.test(one.name),
    )
    .map(({ kind, name }) => ({ kind, name }));
  if (names.length === 0 || names.length !== input.names.length || names.length > 8) return;
  const home: string = req("node:os").homedir();
  const deadline = Date.now() + 10_000;
  /** Null status when it gave no answer, also because the time for all of them is over. */
  const runGit = (...args: string[]): { status: number | null; stdout: string } => {
    const left = deadline - Date.now();
    if (left <= 0) return { status: null, stdout: "" };
    const done = spawnSync("git", ["-C", root, ...args], {
      encoding: "utf8",
      timeout: Math.min(5_000, left),
      maxBuffer: 16 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return { status: done.status ?? null, stdout: String(done.stdout ?? "") };
  };
  const git = (...args: string[]): string | null => {
    const { status, stdout } = runGit(...args);
    return status === 0 ? stdout : null;
  };
  // Code the change edits; what its documentation says breaks nothing.
  const code = ["--", ".", ...["md", "mdx", "rst", "adoc"].map((end) => ":(exclude)*." + end)];
  const range = ["--no-ext-diff", "--no-textconv", "--no-renames", mergeBase ?? "", headRef ?? ""];
  const editsLine = (pattern: string): boolean =>
    git("diff", "--name-only", "-G" + pattern, ...range, ...code) !== "";
  const literal = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  /** `gtk-3` of `libgtk-3.so.0`, which packages and build files write in many ways. */
  const stemOf = (name: string): string =>
    path
      .basename(name)
      .replace(/^lib/, "")
      .replace(/\.(?:so|dylib)(?:\..*)?$/, "");
  const loosely = (stem: string): string =>
    stem
      .split(/[-_.]+/)
      .map(literal)
      .join("[-_.]?");
  /** mise.toml also holds the project's tasks, which provide no tool. */
  const withoutTasks = (ref: string, file: string): string | null => {
    const text = git("show", ref + ":" + file);
    return text === null
      ? null
      : text
          .split(/^(?=[ \t]*\[)/m)
          .filter((part) => !/^[ \t]*\[\[?"?tasks\b/.test(part))
          .join("");
  };

  /**
   * What a package.json gives an install to provide: its packages, and the
   * scripts an install runs. Undefined when it cannot be read.
   */
  const provided = (ref: string, file: string): string | undefined => {
    try {
      const manifest = JSON.parse(git("show", ref + ":" + file) ?? "");
      return JSON.stringify(
        [
          "dependencies",
          "devDependencies",
          "optionalDependencies",
          "peerDependencies",
          "overrides",
          "resolutions",
          "workspaces",
          "bin",
          "packageManager",
          "engines",
        ]
          .map((key) => manifest[key] ?? null)
          .concat(
            ["preinstall", "install", "postinstall", "prepare"].map(
              (key) => manifest.scripts?.[key] ?? null,
            ),
          ),
      );
    } catch {
      return undefined;
    }
  };
  /** Whether build files of either side of the change match, or cannot be searched. */
  const inBuildFiles = (pattern: string): boolean => {
    const files = ["CMakeLists.txt", "*.cmake", "Cargo.toml", "meson.build", "Makefile"]
      .concat(["*.mk", "*.am", "BUILD", "BUILD.bazel", "build.rs", "build.zig", "binding.gyp"])
      .concat(["setup.py", "setup.cfg", "pyproject.toml", "*.gradle", "*.gradle.kts", "*.pro"])
      .flatMap((file) => [file, "**/" + file]);
    // 1 means that nothing matches. Anything else says nothing.
    return [mergeBase!, headRef!].some(
      (ref) => runGit("grep", "-qE", pattern, ref, "--", ...files).status !== 1,
    );
  };
  /** Whether the project builds or holds this program itself, on either side of the change. */
  const isOwnProgram = (word: string): boolean => {
    const name = literal(word);
    const end = "([^A-Za-z0-9_.+-]|$)";
    // Where Go, Rust and scripts keep a program under its own name.
    const source = new RegExp("(?:^|/)(?:cmd|bin|crates)/" + name + "(?:/|\\.[^/.]+$|$)");
    for (const ref of [mergeBase!, headRef!]) {
      const tree = git("ls-tree", "-r", "--name-only", "-z", ref);
      if (tree === null || tree.split("\0").some((file) => source.test(file))) return true;
    }
    return inBuildFiles(
      [
        // CMake, Meson and Gradle; Cargo and Bazel; a compiler's output.
        "(executable|EXECUTABLE|binary|BINARY)[A-Za-z_]*[^A-Za-z0-9]+" + name + end,
        "(^|[^A-Za-z0-9_])(target_)?name[^A-Za-z0-9]+" + name + "[\"']",
        "-o +([^ ]*/)?" + name + end,
        // A make target that is a file: `docker:` alone is mostly a task.
        "^[^#]*/" + name + " *:|^" + name + " *:.*\\.(c|cc|cpp|cxx|o|go|rs)([^A-Za-z0-9]|$)",
        // A Python entry point: `zork = "pkg.cli:main"`.
        "(^|[\"'[:space:]])" + name + "[\"']? *= *[\"']?[A-Za-z0-9_.]+:[A-Za-z0-9_]",
      ].join("|"),
    );
  };

  /** Whether the change can be why something is not found. Unknown counts as yes. */
  const changeMayExplain = (): boolean => {
    if (!mergeBase || !headRef) return true;
    const listed = git("diff", "--name-only", "-z", ...range, "--");
    if (listed === null) return true;
    const files = listed.split("\0").filter(Boolean);
    // An install or the environment's own setup provides programs under names
    // these files need not spell the same way.
    const provides =
      /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|bun\.lockb?|yarn\.lock|pnpm-lock\.yaml|Cargo\.(?:toml|lock)|pyproject\.toml|poetry\.lock|uv\.lock|Pipfile(?:\.lock)?|requirements[^/]*\.txt|go\.(?:mod|sum)|Gemfile(?:\.lock)?|composer\.(?:json|lock)|\.tool-versions|\.(?:nvmrc|node-version|python-version|ruby-version|envrc)|\.env(?:\.[^/]+)?|flake\.(?:nix|lock)|(?:shell|default)\.nix|devbox\.json|Brewfile|[^/]*Dockerfile[^/]*|orkestrator-ai\.json)$|(?:^|\/)\.devcontainer\//;
    if (files.some((file) => provides.test(file))) return true;
    // No lock file above has changed, but none has to cover this manifest.
    for (const file of files) {
      if (path.basename(file) !== "package.json") continue;
      const before = provided(mergeBase, file);
      if (before === undefined || before !== provided(headRef, file)) return true;
    }
    for (const file of files) {
      if (!/(?:^|\/)(?:\.?mise(?:\.[\w-]+)*|\.?(?:config\/)?mise\/[^/]+)\.toml$/.test(file))
        continue;
      const before = withoutTasks(mergeBase, file);
      if (before === null || before !== withoutTasks(headRef, file)) return true;
    }
    if (
      editsLine(
        "(^|[^A-Za-z0-9])(PATH|LD_LIBRARY_PATH|DYLD_[A-Z_]*PATH|_\\.path|[Rr]path|RUNPATH)([^A-Za-z0-9_]|$)",
      )
    )
      return true;
    // Entering or making the project's own environment, and installing what it needs.
    if (
      editsLine(
        [
          "/activate([^A-Za-z0-9_/]|$)|(conda|mamba|mise)[[:space:]]+activate([^A-Za-z0-9_]|$)",
          "(^|[^A-Za-z0-9_])(venv|virtualenv|direnv|devbox|devenv|pyenv|rbenv|nvm|asdf|nix-shell)([^A-Za-z0-9_]|$)",
          "(^|[^A-Za-z0-9_])nix[[:space:]]+(develop|shell)",
          "(^|[;&|({:])[[:space:]]*(source|[.])[[:space:]]+[^[:space:]]*([/$~]|[.](sh|bash|zsh|env))",
          "(^|[^A-Za-z0-9_])(npm|pnpm|yarn|bun|pip3?|pipx|uv|poetry|pipenv|bundle|composer|cargo|go|gem|apt|apt-get|apk|dnf|yum|brew)[[:space:]]+(ci|i|install|sync|add)([^A-Za-z0-9_]|$)",
        ].join("|"),
      )
    )
      return true;
    // The files a program is built from: under its name, or in a folder of its name.
    const edited = git("diff", "--name-only", "-z", ...range, ...code);
    const removed = git("diff", "--name-only", "-z", "--diff-filter=D", ...range, ...code);
    if (edited === null || removed === null) return true;
    const sources = edited
      .split("\0")
      .map((file) => path.basename(file).replace(/(.)\.[^.]+$/, "$1"))
      .concat(removed.split(/[\0/]/));
    return names.some(({ kind, name }) => {
      const word = path.basename(name);
      if (sources.includes(word) || files.some((file) => path.basename(file) === word)) return true;
      if (kind !== "library")
        return (
          editsLine("(^|[^A-Za-z0-9_.+-])" + literal(word) + "($|[^A-Za-z0-9_+-])") ||
          (kind === "program" && isOwnProgram(word))
        );
      const stem = stemOf(name);
      const loose = loosely(stem);
      const mentioned = "(^|[^A-Za-z0-9])" + (stem.length < 3 ? "lib" : "(lib)?") + loose;
      if (editsLine(mentioned)) return true;
      // One the project builds itself is missing when its build broke.
      const builds =
        "(library|LIBRARY|Extension|LOCAL_MODULE)[A-Za-z_]*[^A-Za-z0-9]+(lib)?" +
        loose +
        "([^A-Za-z0-9]|$)|(^|[^A-Za-z0-9_])name[^A-Za-z0-9]+(lib)?" +
        loose +
        "[\"']|-o +[^ ]*lib" +
        loose +
        "\\.(so|dylib)|^[^#]*lib" +
        loose +
        "\\.(so|dylib)[^ ]* *:";
      return inBuildFiles(builds);
    });
  };

  const presence = presenceCheck(root, req, true);
  const missing = names.map(({ kind, name }) => ({ kind, name: shownName(name, home) }));
  const states = names.map(({ kind, name }) => presence(kind, name));
  const quoted = (state: string): string =>
    "`" + missing[states.findIndex((one) => one === state)]!.name + "`";
  const refused = states.includes("installed")
    ? "Its output says that " + quoted("installed") + " is missing, but it is installed here."
    : states.includes("unknown")
      ? "Its output says that " + quoted("unknown") + " is missing, which could not be checked."
      : changeMayExplain()
        ? "Its output says that " +
          quoted("missing") +
          " is missing, and the change may be why it is not found."
        : undefined;
  report.stoppedBy = { missing, ...(refused ? { refused } : {}) };
}
