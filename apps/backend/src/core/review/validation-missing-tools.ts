/**
 * Says which failing tests of a command this machine cannot run: the test's own
 * output names a program or library, and that is really missing here.
 *
 * Every function runs inside the environment as a part of the per-test reader
 * (`validation-tests-read.ts`), shipped as source via toString(). Each must stay
 * self-contained: no imports, no module-level constants, Node built-ins only
 * through `req`. How the answers are used is in `test-selection/settle.ts`.
 *
 * A wrong answer here hides a failure the change caused, while a missed one only
 * costs a Fix, so everything in doubt is left out.
 */
import type {
  ReviewValidationMissing,
  ReviewValidationTestReport,
} from "@orkestrator/protocol/review-workflow";
import type { shownToolName } from "../test-selection/index.js";

/** One name a test's output gives as missing. */
export interface NamedMissing extends ReviewValidationMissing {
  /** Said in a way that counts only for a name a Fix session gave as well. */
  claimedOnly?: true;
}

/**
 * The programs and libraries a failing test's output says are missing, in the
 * forms shells, language runtimes, the dynamic loader and Playwright use.
 * `claimed` are the names a Fix session gave.
 */
export function namedAsMissing(output: string, claimed: readonly string[] = []): NamedMissing[] {
  const lines = output
    .replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "")
    // Playwright frames its message.
    .replace(/[║╔╗╚╝═│┌┐└┘─]/g, " ")
    .split("\n")
    // Source excerpts and stack frames are code, not what the test printed.
    .filter((line) => !/^\s*>?\s*\d+ \|/.test(line) && !/^\s+at\s/.test(line));
  // What an assertion expected is the test's own text as well.
  const kept: string[] = [];
  let expected = false;
  const hasReceived = lines.some((line) => /^\s*Received\b/.test(line));
  for (const line of lines) {
    if (/^\s*Expected\b/.test(line)) {
      expected = hasReceived;
      continue;
    }
    if (/^\s*Received\b/.test(line)) expected = false;
    if (!expected && !/^\s*- /.test(line)) kept.push(line);
  }
  const text = kept.join("\n");
  const found = new Map<string, NamedMissing>();
  const add = (kind: NamedMissing["kind"], raw: string | undefined, claimedOnly = false): void => {
    const name = (raw ?? "").trim();
    if (!name || name.length > 300) return;
    // A path inside the repository is a file of the project, not a tool.
    if (kind === "program" && /[\\/]/.test(name) && !/^(?:\/|[A-Za-z]:\\)/.test(name)) return;
    if (!/^[\w@.+/: \\()-]+$/.test(name) || !/[A-Za-z]/.test(name)) return;
    const known = found.get(name);
    if (known && (!known.claimedOnly || claimedOnly)) return;
    found.set(name, { kind, name, ...(claimedOnly ? { claimedOnly: true as const } : {}) });
  };
  const all = (pattern: RegExp, kind: NamedMissing["kind"], claimedOnly = false): void => {
    for (const match of text.matchAll(pattern)) add(kind, match[1], claimedOnly);
  };
  const shell = "(?:^|[\\s\"'`(\\[/])(?:ba|da|z|k|a)?sh";
  // Shells: `sh: 1: x: not found`, `bash: line 1: x: command not found`,
  // `/a/script.sh: line 4: x: command not found`, `zsh: command not found: x`.
  all(
    new RegExp(shell + ": (?:(?:line )?\\d+: )?([^\\s:]+): (?:command )?not found\\b", "gm"),
    "program",
  );
  all(/^\W*\S+: line \d+: ([^\s:]+): command not found\b/gm, "program");
  all(
    new RegExp(
      "(?:" + shell + "|(?:^|[\\s\"'`(])bun):(?:\\d+:)? command not found: ([^\\s\"'`\\\\]+)",
      "gm",
    ),
    "program",
  );
  all(/(?:^|[\s"'`/])env: ['‘"]?([^\s'’":]+)['’"]?: No such file or directory/gm, "program");
  all(/(?:^|[\s"'`/])which: no (\S+) in \(/gm, "program");
  all(/['"]([^'"\s]+)['"] is not recognized as an internal or external command/g, "program");
  // Runtimes: Bun, Node, Go, Java, Python and Rust starting a program.
  all(/Executable not found in \$PATH: \\?["']([^"'\\\s]+)\\?["']/g, "program");
  all(/\bspawn(?:Sync)? ([^\s"'`]+) ENOENT\b/g, "program");
  all(/\bexec: \\?"([^"\\\s]+)\\?": executable file not found in\b/g, "program");
  all(/\bCannot run program \\?"([^"\\]+)\\?"[^\n]*error=2\b/g, "program");
  if (/\bsubprocess\.py\b|\b_execute_child\b/.test(output)) {
    all(/\bFileNotFoundError: \[Errno 2\] No such file or directory: '([^'\n]+)'/g, "program");
  }
  // Playwright: a browser that was never installed.
  all(/\bExecutable doesn't exist at (\/[^\n"'`]+?)\s*(?:$|["'`])/gm, "program");
  all(/\bdistribution '[^'\n]+' is not found at (\/[^\n"'`]+?)\s*(?:$|["'`])/gm, "program");
  // The dynamic loader.
  all(/\berror while loading shared libraries: ([^\s:]+): cannot open shared object/g, "library");
  all(/(?:^|[\s"'`:])([^\s:"'`]+\.so(?:\.\d+)*): cannot open shared object file/gm, "library");
  all(/\bLibrary not loaded: (\S+)/g, "library");
  // Playwright: the libraries a browser needs, or the packages that hold them.
  if (/\bHost system is missing dependencies\b/.test(text)) {
    const start = kept.findIndex((line) => /\bMissing libraries:/.test(line)) + 1;
    for (const line of start > 0 ? kept.slice(start) : []) {
      const name = line.trim();
      if (name && !/^\S+\.so[\d.]*$/.test(name)) break;
      add("library", name);
    }
    const packages = /\bapt-get install ((?:[^\n\\]*\\[^\S\n]*\n)*[^\n]*)/.exec(text);
    for (const name of (packages?.[1] ?? "").split(/[\s\\]+/)) {
      if (/^[a-z0-9][a-z0-9+.-]+$/.test(name)) add("package", name);
    }
  }
  // Prose. Any program can print "x is not installed", so by itself it counts
  // only beside the package manager's command that installs that same name.
  const installs = [
    ...text.matchAll(
      /\b(?:apt|apt-get|brew|dnf|yum|pacman|apk|zypper)\s+(?:-\w+\s+)*(?:install|add|-S)\s+([^\n)`"';]+)/g,
    ),
  ].map((match) => (match[1] ?? "").split(/\s+/));
  for (const match of text.matchAll(
    /(?:^|[\s"'`:,;(·])([A-Za-z][\w.+-]*)(?: \(([\w.+-]+)\))?(?:,)? (?:is |was |are )?not installed\b/gm,
  )) {
    const [, name = "", alias] = match;
    const hinted = installs.some((names) => names.includes(name) || names.includes(alias ?? ""));
    if (hinted) add("program", alias ?? name);
    for (const one of [name, alias]) {
      if (one && claimed.includes(one)) add("program", one, true);
    }
  }
  for (const name of claimed) {
    if (found.has(name) || !/^[\w.+-]+$/.test(name)) continue;
    // The wording may be in any case, the name not: `GIT` is another program than
    // `git`, and only the name the test printed says anything about the machine.
    const word = "[\"'`]?(" + name.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&") + ")[\"'`]?";
    const said = new RegExp(
      "(?:^|[^\\w.+-])(?:" +
        [
          "(?:executable|binary|program|command|tool|package|library) " +
            word +
            " (?:is |was )?(?:missing|not found|not available)",
          word +
            " (?:executable |binary |program |command |tool |package |library )?(?:is |was )?not (?:found )?(?:on|in) (?:the |your |\\$)?PATH",
          word +
            " (?:executable|binary|program|command|tool|package|library) (?:is |was )?(?:missing|not found|not available)",
          "install " + word + " (?:first|to )",
        ].join("|") +
        ")\\b",
      "gi",
    );
    if ([...text.matchAll(said)].some((match) => match.slice(1).includes(name))) {
      add(/\.so(?:\.|$)|\.dylib$/.test(name) ? "library" : "program", name, true);
    }
  }
  return [...found.values()].slice(0, 40);
}

/** What a check of this machine found; `unknown` when it could not be checked. */
export type Presence = "missing" | "installed" | "unknown";

/**
 * Looks a program, a library or a system package up on this machine. Found
 * anywhere it is installed: a test that hides it from itself is not the
 * machine's problem. With `asCommand` a program counts only where a command finds
 * it: a command runs in a login shell, which can drop folders this process has.
 * The project's own tool folders always count: when one of them holds the program,
 * the machine has it and the project does not use it.
 */
export function createPresenceCheck(
  root: string,
  req: (id: string) => any,
  asCommand = false,
): (kind: ReviewValidationMissing["kind"], name: string) => Presence {
  const fs = req("node:fs");
  const path = req("node:path");
  const os = req("node:os");
  const { spawnSync } = req("node:child_process");
  const run = (command: string, args: string[]) =>
    spawnSync(command, args, {
      encoding: "utf8",
      timeout: 5_000,
      maxBuffer: 8 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
  const home: string = os.homedir();
  /** The project's own folders for programs, beside each manifest that can fill one. */
  const projectFolders = (): string[] => {
    const manifests = ["package.json", "pyproject.toml", "requirements*.txt", "setup.py"]
      .concat(["Pipfile", "composer.json"])
      .flatMap((file) => [":(glob)" + file, ":(glob)**/" + file]);
    const listed = run("git", ["-C", root, "ls-files", "-z", "--", ...manifests]);
    const packages = String(listed.status === 0 ? listed.stdout : "").split("\0");
    const roots = [
      root,
      ...packages.filter(Boolean).map((file) => path.join(root, path.dirname(file))),
    ];
    return [...new Set(roots)]
      .slice(0, 2_000)
      .flatMap((folder) =>
        ["node_modules/.bin", ".venv/bin", "venv/bin", "vendor/bin"].map((bin) =>
          path.join(folder, bin),
        ),
      );
  };
  let programs: string[] | undefined;
  /** Whether the login shell said where it looks. Without that a program may be there. */
  let knowsShell = false;
  const programFolders = (): string[] => {
    if (programs) return programs;
    // Commands run in a login shell, whose PATH can hold more than this one's.
    const login = run("bash", ["-lc", 'printf "\\n@@%s" "$PATH"']);
    const said = String(login.stdout ?? "").split("\n@@")[1] ?? "";
    knowsShell =
      login.status === 0 && !login.error && said.split(path.delimiter).some(path.isAbsolute);
    const shell = knowsShell ? said : "";
    programs = [
      ...new Set([
        ...(asCommand && shell ? "" : (process.env.PATH ?? "")).split(path.delimiter),
        ...shell.split(path.delimiter),
        "/usr/local/bin",
        "/usr/bin",
        "/bin",
        "/usr/local/sbin",
        "/usr/sbin",
        "/sbin",
        "/opt/homebrew/bin",
        "/snap/bin",
        ...[".local/bin", ".bun/bin", ".cargo/bin", "go/bin", ".local/share/mise/shims"].map(
          (folder) => path.join(home, folder),
        ),
        ...projectFolders(),
      ]),
    ].filter((folder) => folder && path.isAbsolute(folder));
    return programs;
  };
  let libraries: Set<string> | null | undefined;
  const libraryNames = (): Set<string> | null => {
    if (libraries !== undefined) return libraries;
    const names = new Set<string>();
    for (const command of ["ldconfig", "/sbin/ldconfig", "/usr/sbin/ldconfig"]) {
      const listed = run(command, ["-p"]);
      if (listed.status !== 0) continue;
      for (const match of String(listed.stdout).matchAll(/^\s+(\S+) \(/gm)) names.add(match[1]!);
      break;
    }
    for (const folder of [
      ...(process.env.LD_LIBRARY_PATH ?? "").split(":"),
      "/lib",
      "/usr/lib",
      "/lib64",
      "/usr/lib64",
      "/usr/local/lib",
      ...["x86_64-linux-gnu", "aarch64-linux-gnu"].flatMap((triplet) => [
        "/lib/" + triplet,
        "/usr/lib/" + triplet,
      ]),
    ]) {
      if (!folder) continue;
      try {
        for (const entry of fs.readdirSync(folder)) names.add(entry);
      } catch {}
    }
    libraries = names.size > 0 ? names : null;
    return libraries;
  };
  const within = (folder: string, file: string): boolean =>
    file === folder || file.startsWith(folder.replace(/\/$/, "") + "/");
  return (kind, name) => {
    if (process.platform === "win32") return "unknown";
    if (path.isAbsolute(name)) {
      // The project's own files and what a test made for itself are no tools.
      const temporary = [os.tmpdir(), "/tmp", "/private/tmp", "/var/folders", root];
      if (temporary.some((folder: string) => within(folder, path.normalize(name))))
        return "unknown";
      // macOS keeps its own libraries in a cache and not as files.
      if (process.platform === "darwin" && /^\/(?:usr\/lib|System)\//.test(name)) return "unknown";
      return fs.existsSync(name) ? "installed" : "missing";
    }
    if (kind === "library") {
      if (process.platform !== "linux" || !/^[\w.+-]+$/.test(name)) return "unknown";
      const names = libraryNames();
      return names === null ? "unknown" : names.has(name) ? "installed" : "missing";
    }
    if (kind === "package") {
      const state = run("dpkg-query", ["-W", "-f", "${db:Status-Status}\\n", name]);
      if (state.error) return "unknown";
      const said = String(state.stdout ?? "").trim();
      // 1 means that no package has this name. Any other failure, such as 2 for a
      // database it cannot read, says nothing about the package.
      if (state.status === 1 && said === "") return "missing";
      if (state.status !== 0) return "unknown";
      // One line for each architecture it is known for.
      const states = said.split(/\s+/);
      if (states.some((one) => /^(?:installed|triggers-(?:awaited|pending))$/.test(one)))
        return "installed";
      return states.every((one) => /^(?:not-installed|config-files)$/.test(one))
        ? "missing"
        : "unknown";
    }
    if (!/^[\w@.+-]+$/.test(name)) return "unknown";
    if (programFolders().some((folder) => fs.existsSync(path.join(folder, name))))
      return "installed";
    return knowsShell ? "missing" : "unknown";
  };
}

/**
 * What Bun printed for each failing test, between the test before it and its
 * `(fail)` line. The output of a program the test started is only here.
 */
export function printedByFailures(
  output: string,
): Array<{ file: string | null; title: string; text: string }> {
  const MAX_LINES = 200;
  const tests: Array<{ file: string | null; title: string; text: string }> = [];
  const streams = new Map<string, { file: string | null; lines: string[] }>();
  for (const raw of output.split("\n")) {
    const plain = raw
      .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
      .replace(/\r$/, "")
      .replace(/^\[[\w:.-]+\] /, "");
    const task = /^((?:@[\w.-]+\/)?[\w.-]+):[\w:.-]+: ?(.*)$/.exec(plain);
    const key = task?.[1] ?? "";
    const line = task ? task[2]! : plain;
    let stream = streams.get(key);
    if (!stream) streams.set(key, (stream = { file: null, lines: [] }));
    const header = /^(?:::group::)?((?!::)\S[^:]*\.[cm]?[jt]sx?):$/.exec(line);
    if (header) {
      stream.file = header[1]!;
      stream.lines = [];
      continue;
    }
    const result = /^\((pass|fail|skip|todo)\) (.+?)(?: \[[\d.]+m?s\])?$/.exec(line);
    if (!result) {
      stream.lines.push(line.slice(0, 4_096));
      if (stream.lines.length > MAX_LINES) stream.lines.shift();
      continue;
    }
    if (result[1] === "fail" && tests.length < 1_000) {
      tests.push({ file: stream.file, title: result[2]!, text: stream.lines.join("\n") });
    }
    stream.lines = [];
  }
  return tests;
}

export interface MissingToolsInput {
  root: string;
  /** The commit the tests ran at, and where the change left its target branch. */
  headRef: string | null;
  mergeBase: string | null;
  /** What Fix sessions said is missing here. */
  lookFor: string[];
  /** The command's printed output, which holds what a test's programs said. */
  output: () => string;
}

/**
 * Adds to each failing test what it lacks here, and to the report what became
 * of the names in `lookFor`.
 */
export function attachMissingTools(
  report: ReviewValidationTestReport,
  input: MissingToolsInput,
  req: (id: string) => any,
  named: typeof namedAsMissing,
  presenceCheck: typeof createPresenceCheck,
  printed: typeof printedByFailures,
  shownName: typeof shownToolName,
): void {
  const fs = req("node:fs");
  const path = req("node:path");
  const { spawnSync } = req("node:child_process");
  const MAX_LOOKUPS = 24;
  const deadline = Date.now() + 8_000;
  const failing = report.tests.filter((test) => test.status === "failed").slice(0, 1_000);
  const lookFor = input.lookFor.slice(0, 50);
  if (failing.length === 0) return;

  const presence = presenceCheck(input.root, req);
  const looked = new Map<string, Presence>();
  const lookUp = (kind: ReviewValidationMissing["kind"], name: string): Presence => {
    const key = kind + " " + name;
    if (!looked.has(key)) {
      const spent = looked.size >= MAX_LOOKUPS || Date.now() > deadline;
      looked.set(key, spent ? "unknown" : presence(kind, name));
    }
    return looked.get(key)!;
  };

  /**
   * Whether the change's own lines name it: `dependencies` when that is in a
   * list of the project's packages, which an install and not the machine
   * provides. Unknown counts as `lines`.
   */
  const changes = new Map<string, "no" | "lines" | "dependencies">();
  const changedBy = (name: string): "no" | "lines" | "dependencies" => {
    const word = path.basename(name);
    if (!changes.has(word)) {
      let answer: "no" | "lines" | "dependencies" = "lines";
      if (input.mergeBase && input.headRef && Date.now() <= deadline) {
        const literal = word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const listed = spawnSync(
          "git",
          [
            "-C",
            input.root,
            "diff",
            "--name-only",
            "--no-ext-diff",
            "--no-textconv",
            "-G(^|[^A-Za-z0-9_.+-])" + literal + "($|[^A-Za-z0-9_+-])",
            input.mergeBase,
            input.headRef,
            "--",
          ],
          { encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "ignore"] },
        );
        if (listed.status === 0) {
          const files = String(listed.stdout).split("\n").filter(Boolean);
          answer =
            files.length === 0
              ? "no"
              : files.some((file) =>
                    /(?:^|\/)(?:package(?:-lock)?\.json|bun\.lockb?|yarn\.lock|pnpm-lock\.yaml|Cargo\.(?:toml|lock)|pyproject\.toml|poetry\.lock|uv\.lock|Pipfile(?:\.lock)?|requirements[^/]*\.txt|go\.(?:mod|sum)|Gemfile(?:\.lock)?|composer\.(?:json|lock))$/.test(
                      file,
                    ),
                  )
                ? "dependencies"
                : "lines";
        }
      }
      changes.set(word, answer);
    }
    return changes.get(word)!;
  };

  const same = (one: string | null, other: string | null): boolean => {
    if (!one || !other) return true;
    const [left, right] = [one, other].map((file) => file.replace(/^(?:\.{1,2}\/)+/, ""));
    return left === right || left!.endsWith("/" + right) || right!.endsWith("/" + left);
  };
  let excerpts: ReturnType<typeof printed> = [];
  try {
    excerpts = printed(input.output());
  } catch {}
  const home: string = req("node:os").homedir();
  const shown = (name: string): string => shownName(name, home);
  const titleOf = (test: (typeof failing)[number]): string =>
    [...test.groups, test.name].join(" > ");
  const isFrom = (entry: (typeof excerpts)[number], test: (typeof failing)[number]): boolean =>
    (entry.title === test.name || entry.title === titleOf(test)) && same(entry.file, test.file);

  for (const test of failing) {
    const title = titleOf(test);
    const own = excerpts.filter((entry) => isFrom(entry, test));
    // Two tests of one name cannot be told apart, so neither speaks for both.
    const printedText =
      own.length === 1 && failing.filter((other) => isFrom(own[0]!, other)).length === 1
        ? own[0]!.text
        : "";
    const message = test.message ?? "";
    // What the test itself failed with, wherever it is told.
    const failure = message || (/^(?:error|[A-Za-z]*Error): [\s\S]*/m.exec(printedText)?.[0] ?? "");
    const asserted =
      /\bexpect\(|\bAssertionError\b|\bassert\b|\bexpected\b[^\n]*\bto\b|^\s*(?:Expected|Received)\b/im.test(
        failure,
      );
    // A program a test started can complain and the test fail for another reason.
    // So what was only printed counts when the test failed because a program did:
    // an assertion only when it got 127, which shells answer for a missing one.
    const programFailed = asserted
      ? /^\s*Received:\s+127\s*$|\bexpected 127 to\b/m.test(failure)
      : /\bexit(?:ed|Code)?\b[^\n]{0,30}?\b[1-9]\d*\b|\bCommand failed\b/i.test(failure);
    const verdicts = (report.verdicts ?? []).filter(
      (entry) =>
        entry.outcome === "failed" &&
        same(entry.file, test.file) &&
        (entry.name === title || entry.name.endsWith(test.name)),
    );
    const failsOnBase =
      verdicts.length > 0 &&
      verdicts.every((entry) => entry.reasons.some((reason) => reason.startsWith("failed-on-")));
    // An assertion about a program that is meant to be missing prints the same
    // words. The test's own file then names it, and one that cannot be read may.
    const isItsSubject = (name: string): boolean => {
      if (!asserted || failsOnBase) return false;
      const file = verdicts.find((entry) => entry.file !== null)?.file ?? test.file;
      try {
        return fs
          .readFileSync(path.resolve(input.root, file ?? ""), "utf8")
          .includes(path.basename(name));
      } catch {
        return true;
      }
    };
    const missing: ReviewValidationMissing[] = [];
    for (const one of [...named(message), ...(programFailed ? named(printedText) : [])]) {
      if (one.claimedOnly || lookUp(one.kind, one.name) !== "missing") continue;
      if (changedBy(one.name) !== "no" || isItsSubject(one.name)) continue;
      const entry = { kind: one.kind, name: shown(one.name) };
      if (!missing.some((other) => other.name === entry.name)) missing.push(entry);
    }
    if (missing.length > 0) test.missing = missing.slice(0, 8);
    if (lookFor.length === 0) continue;
    const names = named(message + "\n" + printedText, lookFor)
      .filter((one) => lookFor.includes(one.name) || lookFor.includes(shown(one.name)))
      .map((one) => {
        lookUp(one.kind, one.name);
        return lookFor.includes(one.name) ? one.name : shown(one.name);
      });
    if (names.length > 0) test.namesMissing = [...new Set(names)].slice(0, 8);
  }
  if (lookFor.length === 0) return;
  report.lookedFor = lookFor.map((name) => {
    const known = [...looked].filter(([key]) => {
      const own = key.slice(key.indexOf(" ") + 1);
      return own === name || shown(own) === name;
    });
    const states = known.map(([, state]) => state);
    // Not in any failing test's output: look anyway, so that the answer can say so.
    if (states.length === 0) {
      states.push(lookUp(/\.so(?:\.|$)|\.dylib$/.test(name) ? "library" : "program", name));
    }
    const state: Presence = states.includes("installed")
      ? "installed"
      : states.includes("unknown")
        ? "unknown"
        : "missing";
    return {
      name,
      state,
      ...(state === "missing" && changedBy(name) === "dependencies"
        ? { projectDependency: true as const }
        : {}),
    };
  });
}
