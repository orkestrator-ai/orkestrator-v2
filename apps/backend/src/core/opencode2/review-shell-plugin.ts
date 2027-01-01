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
 * they cannot see, names it and gives a form that works, which a denied rule
 * cannot ("Permission denied: shell"). A command it accepts runs with Git
 * hardened ({@link REVIEW_SHELL_POLICY}) and its redirections and `sed` scripts
 * in the one spelling the rules know. The rules then check that text, so it can
 * never run more than they allow.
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
  /** What a refusal of each program's other forms suggests. */
  forms: Readonly<Record<string, string>>;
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
  forms: {
    command: "`command -v <program>` prints where a program is.",
    df: "`df -h` works.",
    find: "`find . -name '*.ts'` prints the files it finds; give them to another command yourself.",
    git: "Run the same Git command without it.",
    jq: "Write the program in the command, as in `jq '.name' file.json`, without `env`, `$ENV`, `import` or `include`: this session does not print its environment.",
    rg: "`rg <pattern> <path>` works without it.",
    sed: "`sed -n '10,20p;40,50p' file` works, with plain file names; find line numbers with `grep -n`.",
    sort: "`sort file` prints the sorted lines; leave the option out.",
    uniq: "`uniq -c file` and `sort file | uniq -c` work: at most one option and one file, because `uniq` writes to a second file.",
  },
};

/** `refused` is the part objected to, `instead` a form that works. */
export type ReviewShellVerdict = { refused: string; instead?: string } | { command: string };

/**
 * Why a reviewer's command is refused, or the command to run in its place when
 * every part only reads: the same text with Git hardened. Anything it cannot
 * read for certain is refused: expansions, substitutions, groups, loops and a
 * redirection to anything but `/dev/null` or stdout.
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
  type Word = { text: string; prefix?: string; start: number; end: number };
  type Command = { words: Word[]; redirected: boolean };
  const commands: Command[] = [];
  /** What the command that runs has in place of the text between two places. */
  const edits: Array<{ from: number; to: number; text: string }> = [];
  let redirection: { from: number; to: number; text: string } | undefined;
  let words: Word[] = [];
  let word: Word | undefined;
  /**
   * 1 after an unquoted `{` of the current word, 2 after a later `,` or `..`.
   * Closing braces do not count down: bash makes `--{a},output=f}` two words.
   */
  let braces = 0;
  const add = (text: string, start: number) => {
    word ??= { text: "", start, end: 0 };
    word.text += text;
  };
  const endWord = (end: number) => {
    if (word) words.push({ ...word, end });
    word = undefined;
    braces = 0;
  };
  const endCommand = (end: number) => {
    endWord(end);
    if (words.length > 0) commands.push({ words, redirected: redirection !== undefined });
    if (redirection) {
      // Last in its command, where the rules look for it.
      const { from, to, text } = redirection;
      const last = words.at(-1)?.end ?? 0;
      if (last <= from) edits.push({ from, to, text: ` ${text}` });
      else edits.push({ from, to, text: "" }, { from: last, to: last, text: ` ${text}` });
    }
    redirection = undefined;
    words = [];
  };
  const expands = (index: number) => /[A-Za-z0-9_@*#?$!({[\-'"\\]/.test(command[index + 1] ?? "");
  // The rules match raw text, so they refuse these inside quotes too.
  const deniedInQuotes = /[<>`\r\n]|\$[({]/;
  const quoted = {
    refused:
      "a quoted or escaped <, >, backtick, $( or line break (in a search pattern, write . in its place)",
  };
  const variable = {
    refused: "a variable or substitution ($)",
    instead:
      "Write its value out, with one command for each file instead of a loop, or run the inner command by itself first.",
  };
  const unfinished = { refused: "an unfinished quote", instead: "Close it." };

  if (command.length > 16_384) {
    return { refused: "a command this long", instead: "Split it into several commands." };
  }
  for (let index = 0; index < command.length; index++) {
    const char = command[index]!;
    const next = command[index + 1] ?? "";
    if (char === "'") {
      const end = command.indexOf("'", index + 1);
      if (end < 0) return unfinished;
      const text = command.slice(index + 1, end);
      if (deniedInQuotes.test(text)) return quoted;
      add(text, index);
      index = end;
    } else if (char === '"') {
      const start = index;
      add("", start);
      for (index++; command[index] !== '"'; index++) {
        const inner = command[index];
        if (inner === undefined) return unfinished;
        if (inner === "`") return { ...variable, refused: "command substitution" };
        // `$"` ends the string after a literal `$`.
        if (inner === "$" && command[index + 1] !== '"' && expands(index)) return variable;
        if (inner === "\\" && '$`"\\\n'.includes(command[index + 1] ?? " ")) {
          index++;
          if (command[index] !== "\n") add(command[index]!, start);
        } else {
          add(inner, start);
        }
      }
      if (deniedInQuotes.test(command.slice(start, index))) return quoted;
    } else if (char === "\\") {
      if (next === "\n") return { refused: "a line continued with \\ (write it on one line)" };
      if (deniedInQuotes.test(next)) return quoted;
      add(next, index);
      index++;
    } else if (char === " " || char === "\t") {
      endWord(index);
    } else if (char === "#" && !word) {
      while (index + 1 < command.length && command[index + 1] !== "\n") index++;
    } else if (char === "\n" || char === ";") {
      endCommand(index);
    } else if (char === "<" || char === ">" || (char === "&" && next === ">")) {
      // A bare number directly in front names a stream, and a quoted one does not.
      const open = word as Word | undefined;
      const stream =
        open && index - open.start === open.text.length && /^\d+$/.test(open.text) ? open.text : "";
      if (stream) word = undefined;
      else endWord(index);
      const rest = command.slice(index);
      const target = ["", "1", "2"].includes(stream)
        ? /^>>?[ \t]*\/dev\/null(?![^ \t\n;|&])/.exec(rest)
        : null;
      const merged = stream === "2" ? /^>&[ \t]*1(?![^ \t\n;|&])/.exec(rest) : null;
      const allowed = target ?? merged;
      if (!allowed) {
        const [written] = /^[<>&|]+[ \t]*[^\s;|&]{0,60}/.exec(rest)!;
        return {
          refused: `the redirection \`${stream}${written}\``,
          instead: "Only `2>/dev/null`, `>/dev/null` and `2>&1` run, one in each command.",
        };
      }
      if (redirection) {
        return {
          refused: "more than one redirection in a command",
          instead: "Keep one of `2>/dev/null`, `>/dev/null` and `2>&1`.",
        };
      }
      let from = index - stream.length;
      const last = words.at(-1);
      if (!last) {
        return { refused: "a redirection in front of the program", instead: "Write it last." };
      }
      // Not into the word before it, which may end in an escaped space.
      while (from > last.end && /[ \t]/.test(command[from - 1]!)) from--;
      const to = index + allowed[0].length;
      const text = merged ? "2>&1" : `${stream === "2" ? "2" : ""}>/dev/null`;
      redirection = { from, to, text };
      index = to - 1;
    } else if (char === "|" || char === "&") {
      if (char === "&" && next !== "&") {
        return { refused: "a background command (&)", instead: "Run it without the `&`." };
      }
      endCommand(index);
      if (next === char) index++;
      else if (next === "&") {
        return { refused: "a redirection (|&)", instead: "Write `2>&1 |`." };
      }
    } else if (char === "`" || (char === "$" && expands(index))) {
      return variable;
    } else if (char === "(" || char === ")" || char === "\r") {
      return {
        refused: "a group or subshell",
        instead: "Write the commands one after the other, joined with `;` or `&&`.",
      };
    } else {
      if (char === "{") braces ||= 1;
      if (braces > 0 && (char === "," || (char === "." && next === "."))) braces = 2;
      if (char === "}" && braces === 2) {
        return {
          refused: "an unquoted brace expansion (quote the word)",
          instead: "Write the words out: `a.ts b.ts` for `{a,b}.ts`.",
        };
      }
      const before = (word as Word | undefined)?.text ?? "";
      add(char, index);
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
    df: ["--sync"],
    jq: ["-f", "--from-file", "-L", "--library-path", "--run-tests"],
    sort: [
      "-o",
      "--output",
      "-T",
      "--temporary-directory",
      "--compress-program",
      // Reads file names from a file.
      "--files0-from",
    ],
  };
  /** Programs that take an option's abbreviations, and no unquoted pattern that could be one. */
  const abbreviated = ["df", "jq", "sort"];
  // Single-dash spellings, alone or after flags that take no value.
  const clusters: Record<string, RegExp> = {
    "git grep": /^-[^-ABCefmO]*O/,
    "git status": /^-[^-u]*v/,
    rg: /^-[^-ABCEMTdefgjmrt]*z/,
    jq: /^-[^-]*[fL]/,
    sort: /^-[^-]*[oT]/,
  };
  /**
   * Where jq's program is among its arguments: the first operand. -1 when an
   * option before it is not one known here, whose value could be taken for it.
   */
  const jqProgram = (args: readonly Word[]) => {
    const flags =
      /^(?:-[nRscrjaSCMehVb]+|--(?:null-input|raw-input|slurp|compact-output|raw-output0?|join-output|ascii-output|sort-keys|color-output|monochrome-output|tab|seq|stream|stream-errors|unbuffered|exit-status|args|jsonargs|binary|help|version))$/;
    for (let index = 0; index < args.length; index++) {
      const { text } = args[index]!;
      if (text === "--") return index + 1;
      if (!text.startsWith("-")) return index;
      if (/^--(?:arg|argjson|rawfile|slurpfile)$/.test(text)) index += 2;
      else if (text === "--indent") index++;
      else if (!flags.test(text)) return -1;
    }
    return -1;
  };
  const range = "(?:\\d+|\\$)(?:,(?:\\d+|\\$))?p";
  const ranges = new RegExp(`^${range}(?:; *${range})*;?$`);
  let usesGit = false;
  for (const {
    words: [first, ...args],
    redirected,
  } of commands) {
    const program = first!.text;
    const subcommand = program === "git" ? (args[0]?.text ?? "") : "";
    const instead = policy.forms[program];
    if (program === "") return { refused: "a command with an empty name" };
    if (redirected && (program === "cd" || program === "uniq")) {
      return { refused: `${program} with a redirection`, instead: "Leave the redirection out." };
    }
    if (program === "cd") continue;
    if (program === "sed") {
      const [quiet, script, ...files] = args;
      if (
        quiet?.text === "-n" &&
        script &&
        ranges.test(script.text) &&
        files.every(
          (file) =>
            !file.text.startsWith("-") &&
            file.prefix !== "" &&
            // The rules refuse a quote after the script.
            !/['"$]/.test(command.slice(file.start, file.end)),
        )
      ) {
        // The one spelling the rules tell from a file name.
        edits.push({ from: script.start, to: script.end, text: `'${script.text}'` });
        continue;
      }
      return { refused: "sed for anything but printing lines by number", instead };
    }
    if (program === "uniq") {
      const [option, file, ...more] = args;
      if (
        more.length === 0 &&
        // A lone `-` is the input, so a word after it is the output.
        (!file || /^-./.test(option!.text)) &&
        args.every(({ text, prefix }) => prefix === undefined && !/\s/.test(text))
      ) {
        continue;
      }
      return { refused: "uniq with more than one option and one file", instead };
    }
    if (program === "command") {
      if (args.length > 1 && args[0]!.text === "-v") continue;
      return { refused: "command without -v, which runs a program", instead };
    }
    if (/^[A-Za-z_]\w*\+?=/.test(program)) {
      return { refused: "a variable assignment", instead: "Write the value out where it is used." };
    }
    if (program === "git") {
      if (!policy.git.includes(subcommand)) {
        return {
          refused: `git ${subcommand}`.trim(),
          instead: `These Git commands run: ${policy.git.join(", ")}.`,
        };
      }
      // Or a file of the checkout named `--help`.
      const help = args[1];
      if (help && (help.text === "--help" || (help.prefix && "--help".startsWith(help.prefix)))) {
        return { refused: `git ${subcommand} --help, which starts the manual viewer`, instead };
      }
      usesGit = true;
      const flags = policy.gitFlags[subcommand];
      const at = args[0]!.end;
      if (flags) edits.push({ from: at, to: at, text: ` ${flags.join(" ")}` });
    } else if (!policy.programs.includes(program)) {
      return /^(?:for|while|until|if|case|select|do|then)$/.test(program)
        ? { refused: program, instead: "Write one command for each file, joined with `;`." }
        : { refused: program };
    }
    if (program === "echo" && args.some(({ text }) => text.includes("$"))) {
      return { refused: "echo with a $", instead: "Leave the $ out." };
    }
    if (program === "jq") {
      const at = jqProgram(args);
      // A file of the checkout could be named like a program. After a fixed
      // program a pattern gives only files or values.
      const pattern = args.find(
        ({ prefix }, index) => prefix !== undefined && (at < 0 || index <= at),
      );
      if (pattern) {
        return { refused: `jq with the unquoted pattern ${pattern.text} (quote it)`, instead };
      }
      const reads = ({ text }: Word, index: number) =>
        at < 0 || index === at
          ? /(?<![\w.])(?:env|import|include)(?!\w)|\bENV\b/.test(text)
          : // What the rules, which do not know the program's place, refuse anywhere.
            /(?:^|\s)env(?:\s|$)|\$ENV/.test(text);
      if (args.some(reads)) {
        return { refused: "jq with env, $ENV, import or include", instead };
      }
    }
    if (subcommand === "for-each-ref") {
      if (args.some(({ text }) => text.includes("signature"))) {
        return { refused: "git for-each-ref with a signature field, which runs gpg", instead };
      }
      // A file could be named like a format or sort key with such a field, as an
      // option or as the value of the one before it.
      const pattern = args.find(
        ({ prefix }, index) =>
          prefix !== undefined &&
          (/^(?:-|$)/.test(prefix) || /^-[^=]*$/.test(args[index - 1]?.text ?? "")),
      );
      if (pattern) {
        return {
          refused: `git for-each-ref with the unquoted pattern ${pattern.text} (quote it)`,
          instead,
        };
      }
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
          : refused.includes(name) ||
            (abbreviated.includes(program) &&
              refused.some((option) => names(text, option, subcommand)))) ||
        // `%G…` asks gpg about a signature.
        (program === "git" && text.includes("%G")) ||
        cluster?.test(text)
      ) {
        return { refused: `${program} with ${name}`, instead };
      }
      // A file of the checkout could be named like one of these options.
      if (
        prefix !== undefined &&
        (abbreviated.includes(program)
          ? prefix === "" || prefix.startsWith("-")
          : !paths &&
            (refused.some((option) => option.startsWith(prefix)) ||
              // A format a file name completes could hold `%G`.
              (program === "git" &&
                prefix.startsWith("-") &&
                ["--format", "--pretty"].some((option) =>
                  option.startsWith(prefix.split("=", 1)[0]!),
                ))))
      ) {
        return {
          refused: `${program} with the unquoted pattern ${text} (quote it, or write ./${text})`,
        };
      }
    }
  }
  let hardened = command;
  // Last first, so the earlier places still hold.
  for (const { from, to, text } of edits.toSorted((a, b) => b.from - a.from || b.to - a.to)) {
    hardened = hardened.slice(0, from) + text + hardened.slice(to);
  }
  if (!usesGit) return { command: hardened };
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
        const instead = verdict.instead ? verdict.instead + " " : "";
        throw new Error("This read-only review session does not run " + verdict.refused + ". " + instead + ADVICE);
      }
      event.input = { ...event.input, command: verdict.command };
    });
  },
};
`;
}
