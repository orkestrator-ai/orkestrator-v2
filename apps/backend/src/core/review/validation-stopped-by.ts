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
import type { createOutputReader, shownToolName } from "../test-selection/index.js";
import type { createPresenceCheck, namedAsMissing } from "./validation-missing-tools.js";

export interface StoppedByScanner {
  /** Feeds one chunk of stream `stream` (0 stdout, 1 stderr). */
  push(stream: number, chunk: Uint8Array): void;
  /** What a command that failed names as missing where it ended, or null. */
  finish(): ReviewValidationMissing[] | null;
}

/**
 * Reads what a command prints. What it names as missing explains its end only
 * when no line says that a test or a check failed or that a program crashed for
 * another reason, and when one of these holds:
 *
 * - the last thing any program said names it. The stack and the fields a runtime
 *   prints below its error, and a task runner's lines, are no other thing;
 * - the last thing said is that a program ended with exit code 127, which shells
 *   and the dynamic loader answer for something missing. The name can then stand
 *   further up, because a launcher prints the log of what it started first.
 *
 * Otherwise the command went on without it and failed for something else.
 */
export function createStoppedByScanner(
  createReader: typeof createOutputReader,
  named: typeof namedAsMissing,
): StoppedByScanner {
  const MAX_NAMES = 8;
  // Only such a line is worth the exact patterns: a command can print millions.
  const mayName =
    /not found|no such file|ENOENT|cannot open shared object|library not loaded|cannot run program|not recognized|: no \S+ in \(|doesn't exist at|not installed/i;
  const exit127 = /\b(?:code|status|exit(?:ed)?(?: with)?|error)[\s:=(]*127\b/i;
  // What Node, Bun and Python print around the error that ended them.
  const frame =
    /^\s+at |^\s*\^+\s*$|^\s*\d+ \| |^\s*throw [\w$]+; \/\/ |^[\]})]+[;,]?$|^(?:Node\.js|Bun) v\d|^Emitted '\w+' event on |^(?:node|file|\/)\S*:\d+$|^\s+File "[^"]+", line \d+|^\s*Traceback \(most recent call last\):$/;
  const field = /^\s+(?:[\w$]+|\[\w+\]): /;
  const errorName =
    /^\s*(?:Uncaught )?(?:Exception in thread "[^"]*" )?(?:[\w$]+\.)*[\w$]*(?:Error|Exception)(?: \[[^\]]+\])?: /;
  // A program that reports how another one ended says nothing about why.
  const commandFailed = /^\s*(?:[\w$]*Error|error): Command failed\b/;
  let failed = false;
  /** When the newest line that counts arrived. */
  let newest = 0;
  let last: ReviewValidationMissing[] = [];
  /** Whether the last thing said is that a program ended with exit code 127. */
  let ended127 = false;
  let python = false;
  /** Whether something is said to be missing that is no tool, as a script of the project. */
  let unnamed = false;
  const all = new Map<string, ReviewValidationMissing>();

  const reader = createReader((line, at) => {
    const late = at < newest;
    if (line.kind === "failed") {
      failed = true;
      return;
    }
    if (line.kind === "ended") {
      if (late) return;
      newest = at;
      if (exit127.test(line.text)) ended127 = true;
      return;
    }
    const { text, body } = line;
    if (/\bsubprocess\.py\b/.test(text)) python = true;
    const names: ReviewValidationMissing[] = [];
    if (mayName.test(text)) {
      // Python's error reads as that of any missing file without its caller.
      for (const { kind, name } of named((python ? "_execute_child\n" : "") + text)) {
        // A file in a person's own folder is nothing a machine provides, and its
        // path would name them.
        if (/^(?:\/var)?\/(?:home|Users|root)\//.test(name)) continue;
        names.push({ kind, name });
      }
      unnamed ||= names.length === 0;
    }
    // The error that names it is no failure of its own, unless it says so.
    const said = names.length > 0 || exit127.test(text);
    const plain = (one: string) =>
      said ? one.replace(errorName, "").replace(/\berror=2\b/, "") : one;
    if (frame.test(body)) return;
    if (!commandFailed.test(body)) failed ||= reader.saysFailure(plain(text), plain(body));
    if (field.test(body)) return;
    for (const one of names) if (all.size < MAX_NAMES + 1) all.set(one.name, one);
    if (late) return;
    newest = at;
    last = names;
    ended127 = exit127.test(text);
  });

  return {
    push: (stream, chunk) => reader.push(stream, chunk),
    finish() {
      reader.end();
      const found = last.length > 0 ? last : ended127 && !unnamed ? [...all.values()] : [];
      // Too many to look up all of them, so nothing is proven.
      return !failed && found.length > 0 && found.length <= MAX_NAMES ? found : null;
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
  const git = (...args: string[]): string | null => {
    if (Date.now() > deadline) return null;
    const done = spawnSync("git", ["-C", root, ...args], {
      encoding: "utf8",
      timeout: 5_000,
      maxBuffer: 16 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return done.status === 0 ? String(done.stdout) : null;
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
    // Without a lock file beside it, its dependencies are only in the manifest.
    if (files.some((file) => path.basename(file) === "package.json")) {
      const tree = git("ls-tree", "--name-only", headRef);
      if (!tree || !/^(?:package-lock\.json|bun\.lockb?|yarn\.lock|pnpm-lock\.yaml)$/m.test(tree))
        return true;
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
    return names.some(({ kind, name }) => {
      const word = path.basename(name);
      if (files.some((file) => path.basename(file) === word)) return true;
      if (kind !== "library")
        return editsLine("(^|[^A-Za-z0-9_.+-])" + literal(word) + "($|[^A-Za-z0-9_+-])");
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
      const buildFiles = ["CMakeLists.txt", "*.cmake", "Cargo.toml", "meson.build", "Makefile"]
        .concat(["*.mk", "*.am", "BUILD", "BUILD.bazel", "build.rs", "build.zig", "binding.gyp"])
        .concat(["setup.py", "pyproject.toml", "*.gradle", "*.gradle.kts", "*.pro"])
        .flatMap((file) => [file, "**/" + file]);
      return [mergeBase, headRef].some((ref) => {
        const found = spawnSync(
          "git",
          ["-C", root, "grep", "-qE", builds, ref, "--", ...buildFiles],
          {
            timeout: 5_000,
            stdio: "ignore",
          },
        );
        // 1 means that nothing matches. Anything else says nothing.
        return found.status !== 1;
      });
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
