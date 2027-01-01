/**
 * The reviewer shell guard, a server plugin of every ordinary OpenCode server.
 *
 * A reviewer's session rules (`policy-rules.ts`) decide what each part of a
 * shell command may be, and stay the gate. Three things are out of their
 * reach, shown on 2.6.6 by `opencode2-review-shell.live.test.ts`:
 *
 * - Declarations and assignments are dropped before matching, so
 *   `export GIT_EXTERNAL_DIFF=prog; git diff` ran `prog`.
 * - Patterns match raw text, so `git diff --out"put"=file` wrote a file.
 * - A plain `git status` or `git diff` runs the programs the checkout's own
 *   configuration names and may rewrite the index.
 *
 * This plugin reads the whole command before the rules do. It refuses what
 * they cannot see and says why, which a denied rule cannot ("Permission
 * denied: shell"). A command it accepts runs with Git hardened
 * ({@link REVIEW_SHELL_POLICY}), and the rules then check the hardened text, so
 * it can never run more than they allow.
 *
 * It acts only in a session whose rules carry `OPENCODE_REVIEW_SHELL_MARKER`,
 * which a reviewer's turn adds and its end removes: every other session, a
 * builder's or a plain read-only turn's, is left alone. A command of a session
 * that cannot be read is refused, whoever's it is. A turn gets the marker only
 * on a server that lists this plugin as active (`turn-grants.ts`).
 *
 * Coordinator servers do not load it; they refuse the shell altogether.
 */
import {
  OPENCODE_REVIEW_GIT_COMMANDS,
  OPENCODE_REVIEW_PROGRAMS,
  OPENCODE_REVIEW_SHELL_MARKER,
} from "./policy-rules.js";
import {
  OPENCODE_REVIEWER_SHELL_REFUSES,
  OPENCODE_REVIEWER_SHELL_RUNS,
} from "../reviewer-shell-instructions.js";

export const OPENCODE2_REVIEW_SHELL_PLUGIN_ID = "orkestrator-review-shell";

export interface ReviewShellPolicy {
  programs: readonly string[];
  git: readonly string[];
  /** Flags inserted after a Git subcommand. */
  gitFlags: Readonly<Record<string, readonly string[]>>;
  gitEnvironment: readonly string[];
  gitConfig: ReadonlyArray<readonly [key: string, value: string]>;
}

const DIFF_FLAGS = ["--no-ext-diff", "--no-textconv", "--submodule=short"];

/**
 * What a reviewer's shell may be, and how its Git runs. The Git part is the
 * Claude bridge's for an unsandboxed reviewer (`HARDENED_GIT_ARGUMENTS`,
 * `READ_ONLY_GIT_CONFIG` and `READ_ONLY_GIT_ENV` in `bridges/claude-bridge`),
 * which cannot be imported here:
 *
 * - **Flags** turn off the programs a checkout's attributes select by a driver
 *   name of its own choice, which no configuration entry can outrank.
 * - **Configuration** outranks the checkout's fsmonitor, hooks and signature
 *   programs, and keeps `git diff` from refreshing the index, which ignores
 *   `GIT_OPTIONAL_LOCKS`.
 * - **Environment** keeps `git status` from refreshing it, and a partial clone
 *   from fetching a missing object. Git before 2.44 ignores
 *   `GIT_NO_LAZY_FETCH`; `GIT_ALLOW_PROTOCOL` leaves its fetch no transport.
 *
 * A `filter.<driver>.clean` program, which Git runs to compare a changed
 * working file, is not reached, as on Claude.
 */
export const REVIEW_SHELL_POLICY: ReviewShellPolicy = {
  programs: OPENCODE_REVIEW_PROGRAMS,
  git: OPENCODE_REVIEW_GIT_COMMANDS,
  gitFlags: {
    blame: ["--no-textconv"],
    diff: DIFF_FLAGS,
    log: DIFF_FLAGS,
    show: DIFF_FLAGS,
    whatchanged: DIFF_FLAGS,
  },
  gitEnvironment: ["GIT_OPTIONAL_LOCKS=0", "GIT_NO_LAZY_FETCH=1", "GIT_ALLOW_PROTOCOL=none"],
  gitConfig: [
    ["core.fsmonitor", "false"],
    ["core.hooksPath", "/dev/null"],
    ["diff.autoRefreshIndex", "false"],
    ["diff.submodule", "short"],
    ["log.diffMerges", "separate"],
    ["log.showSignature", "false"],
    ["gpg.program", "false"],
    ["gpg.openpgp.program", "false"],
    ["gpg.ssh.program", "false"],
    ["gpg.x509.program", "false"],
  ],
};

export type ReviewShellVerdict = { refused: string } | { command: string };

/**
 * Why a reviewer's command is refused, or the command to run in its place when
 * every part only reads: the same text with Git hardened. Anything it cannot
 * read for certain is refused: expansions, substitutions, redirections, groups
 * and loops.
 *
 * The hardening is an `export` in front, in the command itself because
 * OpenCode's shell hook does not say whose shell it starts. The rules never see
 * it: they drop declarations. Should a later version check them, the command is
 * refused. `inheritedGitConfig` is the shell's own `GIT_CONFIG_COUNT`, whose
 * entries are kept.
 *
 * Self-contained: the plugin embeds this function's source.
 */
export function checkReviewShell(
  command: string,
  policy: ReviewShellPolicy,
  inheritedGitConfig?: string,
): ReviewShellVerdict {
  // `prefix` is the word up to its first unquoted `*`, `?` or `[`; `end` is where it ends.
  type Word = { text: string; prefix?: string; end: number };
  const commands: Word[][] = [];
  let words: Word[] = [];
  let word: Word | undefined;
  /**
   * 1 after an unquoted `{` of the current word, 2 after a later `,` or `..`.
   * Closing braces do not count down: bash makes `--{a},output=f}` two words.
   */
  let braces = 0;
  const add = (text: string) => {
    word ??= { text: "", end: 0 };
    word.text += text;
  };
  const endWord = (end: number) => {
    if (word) words.push({ ...word, end });
    word = undefined;
    braces = 0;
  };
  const endCommand = (end: number) => {
    endWord(end);
    if (words.length > 0) commands.push(words);
    words = [];
  };
  const expands = (index: number) => /[A-Za-z0-9_@*#?$!({[\-'"\\]/.test(command[index + 1] ?? "");
  // The rules match raw text, so they refuse these inside quotes too.
  const deniedInQuotes = /[<>`\r\n]|\$[({]/;
  const quoted =
    "a quoted or escaped <, >, backtick, $( or line break (in a search pattern, write . in its place)";

  if (command.length > 16_384) return { refused: "a command this long" };
  for (let index = 0; index < command.length; index++) {
    const char = command[index]!;
    const next = command[index + 1] ?? "";
    if (char === "'") {
      const end = command.indexOf("'", index + 1);
      if (end < 0) return { refused: "an unfinished quote" };
      const text = command.slice(index + 1, end);
      if (deniedInQuotes.test(text)) return { refused: quoted };
      add(text);
      index = end;
    } else if (char === '"') {
      const start = index;
      add("");
      for (index++; command[index] !== '"'; index++) {
        const inner = command[index];
        if (inner === undefined) return { refused: "an unfinished quote" };
        if (inner === "`") return { refused: "command substitution" };
        // `$"` ends the string after a literal `$`.
        if (inner === "$" && command[index + 1] !== '"' && expands(index)) {
          return { refused: "a variable or substitution ($)" };
        }
        if (inner === "\\" && '$`"\\\n'.includes(command[index + 1] ?? " ")) {
          index++;
          if (command[index] !== "\n") add(command[index]!);
        } else {
          add(inner);
        }
      }
      if (deniedInQuotes.test(command.slice(start, index))) return { refused: quoted };
    } else if (char === "\\") {
      if (next === "\n") return { refused: "a line continued with \\ (write it on one line)" };
      if (deniedInQuotes.test(next)) return { refused: quoted };
      index++;
      add(next);
    } else if (char === " " || char === "\t") {
      endWord(index);
    } else if (char === "#" && !word) {
      while (index + 1 < command.length && command[index + 1] !== "\n") index++;
    } else if (char === "\n" || char === ";") {
      endCommand(index);
    } else if (char === "|" || char === "&") {
      if (char === "&" && next !== "&") {
        return { refused: "a background command or redirection (&)" };
      }
      endCommand(index);
      if (next === char) index++;
      else if (next === "&") return { refused: "a redirection (|&)" };
    } else if (char === "<" || char === ">") {
      return { refused: "redirection (< or >, also 2>/dev/null)" };
    } else if (char === "`" || (char === "$" && expands(index))) {
      return { refused: "a variable or substitution ($)" };
    } else if (char === "(" || char === ")" || char === "\r") {
      return { refused: "a group or subshell" };
    } else {
      if (char === "{") braces ||= 1;
      if (braces > 0 && (char === "," || (char === "." && next === "."))) braces = 2;
      if (char === "}" && braces === 2) {
        return { refused: "an unquoted brace expansion (quote the word)" };
      }
      const before = (word as Word | undefined)?.text ?? "";
      add(char);
      if (char === "*" || char === "?" || char === "[") word!.prefix ??= before;
    }
  }
  endCommand(command.length);

  /** Whether `text` is `option`, one of Git's abbreviations of it, or either with a value. */
  const names = (text: string, option: string, subcommand: string) => {
    const name = text.split("=", 1)[0]!;
    // Options of their own, except for `cat-file`, where `--text` is short for `--textconv`.
    if (subcommand !== "cat-file" && (name === "--text" || name === "--filter")) return false;
    return name.length > 2 && option.startsWith(name);
  };
  const options: Record<string, readonly string[]> = {
    git: [
      "--output",
      "--ext-diff",
      "--textconv",
      "--filters",
      "--open-files-in-pager",
      "--show-signature",
      // Diffs inside a submodule, where the inserted flags do not reach.
      "--submodule",
      // Re-run a merge through the checkout's merge drivers.
      "--remerge-diff",
      "--diff-merges",
      // Runs `core.alternateRefsCommand`.
      "--alternate-refs",
    ],
    // Diffs without the inserted flags, which it does not take.
    "git status": ["--verbose"],
    // Both rewrite the index, whatever `GIT_OPTIONAL_LOCKS` says.
    "git describe": ["--dirty", "--broken"],
    find: [
      "-delete",
      "-exec",
      "-execdir",
      "-ok",
      "-okdir",
      "-fls",
      "-fprint",
      "-fprint0",
      "-fprintf",
    ],
    // `--search-zip` starts a decompressor.
    rg: ["--pre", "--hostname-bin", "--search-zip"],
  };
  // Single-dash spellings, alone or after flags that take no value.
  const clusters: Record<string, RegExp> = {
    "git grep": /^-[^-ABCefmO]*O/,
    "git status": /^-[^-u]*v/,
    rg: /^-[^-ABCEMTdefgjmrt]*z/,
  };
  const range = "(?:\\d+|\\$)(?:,(?:\\d+|\\$))?p";
  const ranges = new RegExp(`^${range}(?:; *${range})*;?$`);
  const insertions: Array<{ at: number; flags: string }> = [];
  let usesGit = false;
  for (const [first, ...args] of commands) {
    const program = first!.text;
    const subcommand = program === "git" ? (args[0]?.text ?? "") : "";
    if (program === "") return { refused: "a command with an empty name" };
    if (program === "cd") continue;
    if (program === "sed") {
      const [quiet, script, ...files] = args;
      if (
        quiet?.text === "-n" &&
        ranges.test(script?.text ?? "") &&
        files.every((file) => !file.text.startsWith("-") && file.prefix !== "")
      ) {
        continue;
      }
      return { refused: "sed for anything but printing lines by number" };
    }
    if (/^[A-Za-z_]\w*\+?=/.test(program)) return { refused: "a variable assignment" };
    if (program === "git") {
      if (!policy.git.includes(subcommand)) return { refused: `git ${subcommand}`.trim() };
      usesGit = true;
      const flags = policy.gitFlags[subcommand];
      if (flags) insertions.push({ at: args[0]!.end, flags: ` ${flags.join(" ")}` });
    } else if (!policy.programs.includes(program)) {
      return { refused: program };
    }
    if (program === "echo" && args.some(({ text }) => text.includes("$"))) {
      return { refused: "echo with a $" };
    }
    const key = `git ${subcommand}`;
    const refused = [
      ...(options[program] ?? []),
      ...(program === "git" ? (options[key] ?? []) : []),
    ];
    if (refused.length === 0) continue;
    const cluster = clusters[program === "git" ? key : program];
    let paths = false;
    let previous = "";
    for (const { text, prefix } of args) {
      // Only paths follow, unless this `--` is the value of the option before
      // it (`git log --grep -- …`, not `--grep=x -- …`). To `find` it never
      // means that.
      if (
        text === "--" &&
        program !== "find" &&
        (!previous.startsWith("-") || /^--[^=]+=/.test(previous))
      ) {
        paths = true;
      }
      // Up to a pattern only: `--gre[=p]` may become a plain `--grep`.
      previous = prefix ?? text;
      const name = text.split("=", 1)[0]!;
      if (
        (program === "git"
          ? refused.some((option) => names(text, option, subcommand))
          : refused.includes(name)) ||
        // `%G…` asks gpg about a signature.
        (program === "git" && text.includes("%G")) ||
        cluster?.test(text)
      ) {
        return { refused: `${program} with ${name}` };
      }
      // A file of the checkout could be named like one of these options.
      if (prefix !== undefined && !paths && refused.some((option) => option.startsWith(prefix))) {
        return {
          refused: `${program} with the unquoted pattern ${text} (quote it, or write ./${text})`,
        };
      }
    }
  }
  if (!usesGit) return { command };

  let hardened = command;
  for (const { at, flags } of insertions.toReversed()) {
    hardened = hardened.slice(0, at) + flags + hardened.slice(at);
  }
  const inherited = Number.parseInt(inheritedGitConfig ?? "", 10);
  const kept = Number.isSafeInteger(inherited) && inherited > 0 ? inherited : 0;
  const environment = [
    ...policy.gitEnvironment,
    `GIT_CONFIG_COUNT=${kept + policy.gitConfig.length}`,
    ...policy.gitConfig.flatMap(([name, value], index) => [
      `GIT_CONFIG_KEY_${kept + index}=${name}`,
      `GIT_CONFIG_VALUE_${kept + index}=${value}`,
    ]),
  ];
  return { command: `export ${environment.join(" ")}; ${hardened}` };
}

/** The plugin's source. It imports nothing: OpenCode loads it from its configuration directory. */
export function buildOpenCode2ReviewShellPluginSource(): string {
  const advice = `The whole command was refused; no part of it ran. ${OPENCODE_REVIEWER_SHELL_RUNS} ${OPENCODE_REVIEWER_SHELL_REFUSES} Git itself is not refused: run the plain reading command once by itself.`;
  return `// Written by Orkestrator. Refuses what a reviewer's permission rules cannot see in a shell command, and hardens its Git.
const MARKER = ${JSON.stringify(OPENCODE_REVIEW_SHELL_MARKER)};
const POLICY = ${JSON.stringify(REVIEW_SHELL_POLICY)};
const ADVICE = ${JSON.stringify(advice)};
const check = ${checkReviewShell.toString()};

export default {
  id: ${JSON.stringify(OPENCODE2_REVIEW_SHELL_PLUGIN_ID)},
  async setup(ctx) {
    const rulesOf = async (sessionID) => {
      const session = await ctx.session.get({ sessionID });
      const rules = session?.permissions;
      if (session?.id !== sessionID || (rules !== undefined && !Array.isArray(rules))) {
        throw new Error("malformed session");
      }
      return rules ?? [];
    };
    await ctx.tool.hook("execute.before", async (event) => {
      if (event?.tool !== "shell") return;
      let rules;
      try {
        rules = await rulesOf(event.sessionID).catch(() => rulesOf(event.sessionID));
      } catch {
        process.stderr.write("Orkestrator refused a shell command: its OpenCode session could not be read.\\n");
        throw new Error("The command did not run: Orkestrator could not check whether this is a read-only review session. Run it once more.");
      }
      if (!rules.some((rule) => rule?.action === MARKER)) return;
      const command = event.input?.command;
      const verdict =
        typeof command === "string"
          ? check(command, POLICY, process.env.GIT_CONFIG_COUNT)
          : { refused: "a command that is not text" };
      if (!("command" in verdict)) {
        throw new Error("This read-only review session does not run " + verdict.refused + ". " + ADVICE);
      }
      event.input = { ...event.input, command: verdict.command };
    });
  },
};
`;
}
