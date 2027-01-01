/**
 * The reviewer shell guard, a server plugin of every ordinary OpenCode server.
 *
 * A reviewer's session rules (`policy-rules.ts`) decide what each part of a
 * shell command may be, and stay the gate. Two things are out of their reach,
 * both shown on 2.6.6 by `opencode2-review-shell.live.test.ts`:
 *
 * - Declarations and assignments are dropped before matching, so
 *   `export GIT_EXTERNAL_DIFF=prog; git diff` ran `prog`.
 * - Patterns match raw text, so `git diff --out"put"=file` wrote a file.
 *
 * This plugin reads the whole command before the rules do and can only refuse.
 * It also says why, which a denied rule cannot ("Permission denied: shell").
 * It acts only in a session whose rules carry `OPENCODE_REVIEW_SHELL_MARKER`,
 * which a reviewer's turn adds and its end removes: every other session, a
 * builder's or a plain read-only turn's, is left alone. A session that cannot
 * be read is left to its rules, as on a server started before this plugin.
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

export interface ReviewShellCommands {
  programs: readonly string[];
  git: readonly string[];
}

/**
 * Why a reviewer's command is refused, or null when every part only reads.
 * Anything it cannot read for certain is refused: expansions, substitutions,
 * redirections, groups and loops.
 *
 * Self-contained: the plugin embeds this function's source.
 */
export function reviewShellRefusal(command: string, allowed: ReviewShellCommands): string | null {
  // `prefix` is the word up to its first unquoted `*`, `?` or `[`.
  type Word = { text: string; prefix?: string };
  const commands: Word[][] = [];
  let words: Word[] = [];
  let word: Word | undefined;
  /** Unquoted `{` of the current word still waiting for their `}`. */
  let braces = 0;
  const add = (text: string) => {
    word ??= { text: "" };
    word.text += text;
  };
  const endWord = () => {
    if (word) words.push(word);
    word = undefined;
    braces = 0;
  };
  const endCommand = () => {
    endWord();
    if (words.length > 0) commands.push(words);
    words = [];
  };
  const expands = (index: number) => /[A-Za-z0-9_@*#?$!({[\-'"\\]/.test(command[index + 1] ?? "");

  if (command.length > 16_384) return "a command this long";
  for (let index = 0; index < command.length; index++) {
    const char = command[index]!;
    const next = command[index + 1] ?? "";
    if (char === "'") {
      const end = command.indexOf("'", index + 1);
      if (end < 0) return "an unfinished quote";
      add(command.slice(index + 1, end));
      index = end;
    } else if (char === '"') {
      add("");
      for (index++; command[index] !== '"'; index++) {
        const inner = command[index];
        if (inner === undefined) return "an unfinished quote";
        if (inner === "`") return "command substitution";
        // `$"` ends the string after a literal `$`.
        if (inner === "$" && command[index + 1] !== '"' && expands(index)) {
          return "a variable or substitution ($)";
        }
        if (inner === "\\" && '$`"\\\n'.includes(command[index + 1] ?? " ")) {
          index++;
          if (command[index] !== "\n") add(command[index]!);
        } else {
          add(inner);
        }
      }
    } else if (char === "\\") {
      index++;
      if (next !== "\n") add(next);
    } else if (char === " " || char === "\t") {
      endWord();
    } else if (char === "#" && !word) {
      while (index + 1 < command.length && command[index + 1] !== "\n") index++;
    } else if (char === "\n" || char === ";") {
      endCommand();
    } else if (char === "|" || char === "&") {
      if (char === "&" && next !== "&") return "a background command or redirection (&)";
      if (next === char) index++;
      else if (next === "&") return "a redirection (|&)";
      endCommand();
    } else if (char === "<" || char === ">") {
      return "redirection (< or >, also 2>/dev/null)";
    } else if (char === "`" || (char === "$" && expands(index))) {
      return "a variable or substitution ($)";
    } else if (char === "(" || char === ")" || char === "\r") {
      return "a group or subshell";
    } else {
      if (char === "{") braces++;
      if (char === "}" && braces > 0) braces--;
      if (braces > 0 && (char === "," || (char === "." && next === "."))) {
        return "an unquoted brace expansion";
      }
      const before = (word as Word | undefined)?.text ?? "";
      add(char);
      if (char === "*" || char === "?" || char === "[") word!.prefix ??= before;
    }
  }
  endCommand();

  /** Whether `text` is `option`, one of Git's abbreviations of it, or either with a value. */
  const names = (text: string, option: string) => {
    const name = text.split("=", 1)[0]!;
    return name.length > 2 && option.startsWith(name) && name !== "--text" && name !== "--filter";
  };
  const options: Record<string, readonly string[]> = {
    git: [
      "--output",
      "--ext-diff",
      "--textconv",
      "--filters",
      "--open-files-in-pager",
      "--show-signature",
    ],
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
    rg: ["--pre", "--hostname-bin"],
  };
  const range = "(?:\\d+|\\$)(?:,(?:\\d+|\\$))?p";
  const ranges = new RegExp(`^${range}(?:; *${range})*;?$`);
  for (const [first, ...args] of commands) {
    const program = first!.text;
    const subcommand = args[0]?.text ?? "";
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
      return "sed for anything but printing lines by number";
    }
    if (/^[A-Za-z_]\w*\+?=/.test(program)) return "a variable assignment";
    if (program === "git" && !allowed.git.includes(subcommand)) {
      return `git ${subcommand}`.trim();
    }
    if (program !== "git" && !allowed.programs.includes(program)) return program;
    const refused = options[program];
    if (!refused) continue;
    let paths = false;
    for (const { text, prefix } of args) {
      if (text === "--") paths = true;
      const name = text.split("=", 1)[0]!;
      const git = program === "git";
      if (
        (git ? refused.some((option) => names(text, option)) : refused.includes(name)) ||
        // `%G…` asks gpg about a signature.
        (git && text.includes("%G")) ||
        // `-O<program>`, alone or after flags that take no value.
        (git && subcommand === "grep" && /^-[^-ABCefmO]*O/.test(text))
      ) {
        return `${program} with ${name}`;
      }
      // A file of the checkout could be named like one of these options.
      if (prefix !== undefined && !paths && refused.some((option) => option.startsWith(prefix))) {
        return `${program} with the unquoted pattern ${text} (quote it, or write ./${text})`;
      }
    }
  }
  return null;
}

/** The plugin's source. It imports nothing: OpenCode loads it from its configuration directory. */
export function buildOpenCode2ReviewShellPluginSource(): string {
  const allowed: ReviewShellCommands = {
    programs: OPENCODE_REVIEW_PROGRAMS,
    git: OPENCODE_REVIEW_GIT_COMMANDS,
  };
  const advice = `The whole command was refused; no part of it ran. ${OPENCODE_REVIEWER_SHELL_RUNS} ${OPENCODE_REVIEWER_SHELL_REFUSES} Git itself is not refused: run the plain reading command once by itself.`;
  return `// Written by Orkestrator. Refuses what a reviewer's permission rules cannot see in a shell command.
const MARKER = ${JSON.stringify(OPENCODE_REVIEW_SHELL_MARKER)};
const ALLOWED = ${JSON.stringify(allowed)};
const ADVICE = ${JSON.stringify(advice)};
const refusal = ${reviewShellRefusal.toString()};

export default {
  id: ${JSON.stringify(OPENCODE2_REVIEW_SHELL_PLUGIN_ID)},
  async setup(ctx) {
    await ctx.tool.hook("execute.before", async (event) => {
      if (event?.tool !== "shell") return;
      const session = await ctx.session.get({ sessionID: event.sessionID }).catch(() => undefined);
      const rules = session?.permissions;
      if (!Array.isArray(rules) || !rules.some((rule) => rule?.action === MARKER)) return;
      const command = event.input?.command;
      const reason = typeof command === "string" ? refusal(command, ALLOWED) : "a command that is not text";
      if (reason) throw new Error("This read-only review session does not run " + reason + ". " + ADVICE);
    });
  },
};
`;
}
