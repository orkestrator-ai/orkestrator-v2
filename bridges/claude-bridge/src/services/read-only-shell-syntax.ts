/**
 * The shell grammar a read-only turn's commands may use, and nothing more.
 *
 * The read-only policy (`read-only-policy.ts`) judges a command by its words,
 * so it is only sound when the words it judges are exactly the words the shell
 * will pass to the program. This module admits the small part of the shell
 * whose words can be known before it runs, and refuses everything else:
 *
 * - **Words** are separated by spaces and tabs. A word may mix unquoted
 *   characters, backslash escapes (`\x` is `x`), single-quoted text (taken
 *   literally) and double-quoted text (taken literally, except that `\`
 *   before `$`, a backtick, `"` or `\` escapes it).
 * - **Lists**: `;`, a newline, `&&` and `||` separate commands, and `|`
 *   separates the stages of a pipeline. Each command is judged on its own, so
 *   a list runs only commands that were each admitted.
 * - **Variables**: a command that is nothing but `NAME=value`, with a plain
 *   value (no spaces, quotes-only characters or globs), sets `NAME` for the
 *   commands after it, and `$NAME` or `${NAME}` then expands to that value,
 *   unquoted or in double quotes. The assignment must run whatever came before
 *   it (first in the list, or after `;` or a newline) and may not be followed
 *   by `||`. A `$` that starts no expansion (`"foo$"`) is a literal `$`; any
 *   other is refused.
 * - **Brace lists** (`a.{ts,md}`) become their words here. An unquoted **file
 *   pattern** (`*`, `?`, `[a-z]`) is reported in `patterns`; the policy, which
 *   knows the folder, replaces it with the names it matches
 *   (`read-only-file-patterns.ts`).
 *   What variables and brace lists become is bounded before it is built.
 * - **Redirection** only to `/dev/null` or between the two output streams,
 *   reported in `redirections` in one fixed spelling.
 * - **Refused unquoted**: any other redirection, background or `|&` (`&`),
 *   command substitution (a backtick, `$(`), grouping (`(`, `)`, a `{` or `}`
 *   of its own), loops and conditions, a line continuation, a `#` that starts
 *   a comment, and a `~` that would expand to a home directory. Each refusal
 *   names what it found and a form that works.
 *
 * Whoever admits a parsed command runs `serializeShellList` of what it
 * checked, not the original text: assignments are dropped, variables are
 * already substituted and every word is quoted, so the words checked are the
 * words that run by construction rather than by trusting this parser to agree
 * with the shell on every input. An unexpanded pattern is quoted too, so it
 * can only ever be text.
 */
import {
  expandBraceLists,
  hasFilePattern,
  newExpansionBudget,
  unitText,
  type ShellPattern,
  type ShellRefusal,
  type WordUnit,
} from "./read-only-file-patterns.js";

/** A separator between the commands of a list. A newline is read as `;`. */
export type ShellListOperator = ";" | "&&" | "||";

/** The redirections a command may carry, as they run. */
export type ShellRedirection = ">/dev/null" | "2>/dev/null" | "2>&1" | ">&2";

/** One element of a list: a pipeline of one or more commands, each its words. */
export interface ShellListItem {
  /** The operator before this item; absent on the first. */
  operator?: ShellListOperator;
  /** The pipeline's commands in order, each as the words the shell passes on. */
  pipeline: string[][];
  /** Words that are unquoted file patterns; `pipeline` holds their text. */
  patterns?: ShellPattern[];
  /** Each command's redirections in order, by its place in `pipeline`. */
  redirections?: ShellRedirection[][];
}

export type ShellParse =
  { items: ShellListItem[]; refused?: undefined } | { items?: undefined; refused: ShellRefusal };

/** Longer commands are refused unread. */
const MAX_COMMAND_CHARACTERS = 32_768;

/** Characters a double-quoted `\` escapes; before any other it is literal. */
const DOUBLE_QUOTE_ESCAPABLE = new Set(["$", "`", '"', "\\"]);

const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * A value a variable may hold: one that expands to exactly itself unquoted,
 * with no word splitting or globbing in either bash or zsh. An expansion's
 * result is not tilde-expanded, so `HEAD~1` is plain here.
 */
const PLAIN_VALUE = /^[A-Za-z0-9_@%+,./:~-][A-Za-z0-9_@%+,./:=~-]*$/;

/** Unquoted first words that start a loop, a condition or a definition. */
const COMPOUND_WORDS: ReadonlySet<string> = new Set([
  "for",
  "while",
  "until",
  "if",
  "case",
  "select",
  "function",
  "[[",
]);

/** What ends a word; a redirection's target must be followed by one. */
const WORD_END = "(?=[ \\t\\n;|&]|$)";
const TO_NULL = new RegExp(`^>>?[ \\t]*/dev/null${WORD_END}`);
const TO_STREAM = new RegExp(`^>&([12])${WORD_END}`);

const REDIRECTION_FORM =
  "Only `>/dev/null`, `2>/dev/null` and `2>&1` may redirect; leave it out to see the output.";

/**
 * Parse `command` into a list of pipelines, or name the first thing this
 * grammar does not admit (see the module comment). A trailing `;` or newline
 * is allowed; any other empty command (`a ;; b`, `| grep x`, `a &&`), and a
 * command that is only assignments, is refused.
 */
export function parseReadOnlyShell(command: string): ShellParse {
  const items: ShellListItem[] = [];
  const variables = new Map<string, string>();
  const expansionBudget = newExpansionBudget();
  // The operator the next item is joined by.
  let operator: ShellListOperator | undefined;
  let pipeline: string[][] = [];
  let words: string[] = [];
  let patterns: ShellPattern[] = [];
  let redirections: ShellRedirection[][] = [];
  let redirected: ShellRedirection[] = [];
  // The word being read, whether anything has made it a word yet (`''` is an
  // empty one), and the name it assigns when it starts `NAME=` unquoted.
  let word: WordUnit[] = [];
  let inWord = false;
  let quoted = false;
  let assigns: string | undefined;
  let firstAssigns: string | undefined;
  let trailingSeparator = false;
  // After `&&`, `||` or `|`, a newline continues the command rather than ending it.
  let awaitingCommand = false;
  let refusal: ShellRefusal | undefined;

  /** Notes the first refusal; every caller then stops. */
  const refuse = (construct: string, instead: string): false => {
    refusal ??= { construct, instead };
    return false;
  };
  const refuseEmpty = () =>
    refuse(
      "an empty command (an operator with nothing on one side)",
      "Put a command on both sides of `|`, `;`, `&&` and `||`.",
    );
  const add = (text: string, live: boolean) => {
    // By code point, so a pattern's `?` takes a whole character.
    for (const char of text) word.push({ char, live });
    inWord = true;
  };

  const finishWord = (): boolean => {
    if (inWord) {
      const text = unitText(word);
      if (words.length === 0) {
        if (pipeline.length === 0) firstAssigns = assigns;
        if (!quoted && COMPOUND_WORDS.has(text)) {
          return refuse(
            `the loop or condition \`${text}\``,
            "Write each command out, joined with `;`.",
          );
        }
        if (!quoted && (text === "{" || text === "}")) {
          return refuse("a group in braces", "Write the commands without `{` and `}`.");
        }
        if (!quoted && text === "!") {
          return refuse("the negation `!`", "Run the command without `!`.");
        }
      }
      // The shell expands nothing in an assignment's value.
      const expanded =
        words.length === 0 && assigns !== undefined
          ? [word]
          : word.length
            ? expandBraceLists(word, expansionBudget)
            : [word];
      if (!Array.isArray(expanded)) return refuse(expanded.construct, expanded.instead);
      for (const units of expanded) {
        if (!(words.length === 0 && assigns !== undefined) && hasFilePattern(units)) {
          patterns.push({ stage: pipeline.length, word: words.length, units });
        }
        words.push(unitText(units));
      }
    }
    word = [];
    inWord = false;
    quoted = false;
    assigns = undefined;
    return true;
  };
  /** Close the current pipeline stage; false when it is empty or not admitted. */
  const finishStage = (): boolean => {
    if (!finishWord()) return false;
    if (words.length === 0) return refuseEmpty();
    pipeline.push(words);
    redirections.push(redirected);
    words = [];
    redirected = [];
    return true;
  };
  /** Close the current list item before `next`; false when it is empty or not admitted. */
  const finishItem = (next: ShellListOperator | undefined): boolean => {
    if (!finishStage()) return false;
    const name = firstAssigns;
    firstAssigns = undefined;
    if (pipeline.length === 1 && pipeline[0]!.length === 1 && name !== undefined) {
      // `cmd && D=x` may not run the assignment, and `D=x || cmd` never runs `cmd`.
      if (
        (operator !== undefined && operator !== ";") ||
        next === "||" ||
        redirections[0]!.length > 0
      ) {
        return refuse(
          `the assignment \`${name}=\` where it may not run`,
          `Put \`${name}=value;\` first, on its own.`,
        );
      }
      const value = pipeline[0]![0]!.slice(name.length + 1);
      if (!PLAIN_VALUE.test(value)) {
        return refuse(
          `the value given to the variable \`${name}\``,
          "Use a plain path or name without spaces or patterns, or write the words out.",
        );
      }
      variables.set(name, value);
      // Dropped: what follows joins the list as the assignment did.
      operator = items.length === 0 ? undefined : (operator ?? ";");
    } else {
      items.push({
        ...(operator ? { operator } : {}),
        pipeline,
        ...(patterns.length > 0 ? { patterns } : {}),
        ...(redirections.some((stage) => stage.length > 0) ? { redirections } : {}),
      });
      operator = next;
    }
    pipeline = [];
    patterns = [];
    redirections = [];
    return true;
  };
  /**
   * Read the `$` at `index`: `$NAME` or `${NAME}` becomes its value, and a `$`
   * that starts no expansion is itself. The index after it, or -1.
   */
  const expand = (index: number, inDoubleQuotes: boolean): number => {
    const next = command[index + 1] ?? "";
    const fail = (construct: string, instead: string) => {
      refuse(construct, instead);
      return -1;
    };
    if (next === "(") {
      return fail(
        "command substitution (`$(`)",
        "Run the inner command by itself first, then write its result out.",
      );
    }
    if (next === "[") return fail("arithmetic (`$[`)", "Write the number out.");
    if (!inDoubleQuotes && (next === "'" || next === '"')) {
      return fail(`\`$${next}\` quoting`, "Use plain single quotes.");
    }
    let name: string;
    let end: number;
    if (next === "{") {
      const close = command.indexOf("}", index + 2);
      name = close < 0 ? "" : command.slice(index + 2, close);
      end = close + 1;
      if (!VARIABLE_NAME.test(name)) {
        return fail("a `${...}` expansion", "Write the value out.");
      }
    } else if (/[0-9@*#?$!-]/.test(next)) {
      return fail(
        `the shell parameter \`$${next}\``,
        "Write the value out, or put a literal `$` in single quotes.",
      );
    } else {
      name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(command.slice(index + 1, index + 257))?.[0] ?? "";
      end = index + 1 + name.length;
    }
    if (name === "") {
      add("$", false);
      quoted = true;
      return end;
    }
    const value = variables.get(name);
    if (value === undefined) {
      return fail(
        `the variable \`$${name}\`, which this command does not set`,
        `Write its value out, start with \`${name}=value;\`, or put a literal \`$\` in single quotes.`,
      );
    }
    expansionBudget.characters -= value.length;
    if (expansionBudget.characters < 0) {
      return fail(
        "variables that become this much text",
        "Use them fewer times, or split the command.",
      );
    }
    add(value, false);
    quoted = true;
    return end;
  };
  /** Read the redirection whose `>` is at `index`; the index after it, or -1. */
  const redirect = (index: number, both: boolean): number => {
    // A `1` or `2` right before the `>` names the stream instead of a word.
    let stream = "1";
    if (!both && inWord && !quoted && /^[0-9]+$/.test(unitText(word))) {
      stream = unitText(word);
      word = [];
      inWord = false;
    }
    if (!finishWord()) return -1;
    const rest = command.slice(index);
    const toNull = TO_NULL.exec(rest);
    const toStream = both ? null : TO_STREAM.exec(rest);
    if ((stream !== "1" && stream !== "2") || (!toNull && !toStream)) {
      const shown = `${both ? "&" : stream === "1" ? "" : stream}${/^>[>|&]?[ \t]*[^ \t\n;|&]*/.exec(rest)?.[0] ?? ">"}`;
      refuse(`the redirection \`${shown}\``, REDIRECTION_FORM);
      return -1;
    }
    if (both) redirected.push(">/dev/null", "2>&1");
    else if (toNull) redirected.push(stream === "2" ? "2>/dev/null" : ">/dev/null");
    else if (stream !== toStream![1]) redirected.push(stream === "2" ? "2>&1" : ">&2");
    return index + (toNull ?? toStream)![0].length;
  };

  if (command.length > MAX_COMMAND_CHARACTERS) {
    return { refused: { construct: "a command this long", instead: "Split it into several." } };
  }
  const read = (): boolean => {
    for (let index = 0; index < command.length;) {
      const char = command[index]!;
      if (char !== "\n" && char !== ";" && char !== " " && char !== "\t") {
        trailingSeparator = false;
        awaitingCommand = false;
      }
      if (char === " " || char === "\t" || (char === "\n" && awaitingCommand)) {
        if (!finishWord()) return false;
        index += 1;
      } else if (char === "\n" || char === ";") {
        // Only a run of blank lines after a complete item is harmless.
        if (trailingSeparator ? char === ";" : false) return refuseEmpty();
        if (!trailingSeparator && !finishItem(";")) return false;
        trailingSeparator = true;
        index += 1;
      } else if (char === "&") {
        if (command[index + 1] === ">") {
          index = redirect(index + 1, true);
          if (index < 0) return false;
          continue;
        }
        if (command[index + 1] !== "&") {
          return refuse("a background command (`&`)", "Run it in the foreground, without `&`.");
        }
        if (!finishItem("&&")) return false;
        index += 2;
        awaitingCommand = true;
      } else if (char === "|") {
        if (command[index + 1] === "&") {
          return refuse("the pipe `|&`", "Write `2>&1 |`.");
        }
        if (command[index + 1] === "|") {
          if (!finishItem("||")) return false;
          index += 2;
          awaitingCommand = true;
          continue;
        }
        if (!finishStage()) return false;
        index += 1;
        awaitingCommand = true;
      } else if (char === ">") {
        index = redirect(index, false);
        if (index < 0) return false;
      } else if (char === "'") {
        const end = command.indexOf("'", index + 1);
        if (end < 0) return refuse("an unfinished single quote", "Close the quote.");
        add(command.slice(index + 1, end), false);
        quoted = true;
        index = end + 1;
      } else if (char === '"') {
        inWord = true;
        quoted = true;
        index += 1;
        for (;;) {
          const inner = command[index];
          if (inner === undefined) return refuse("an unfinished double quote", "Close the quote.");
          if (inner === "`") {
            return refuse(
              "command substitution (a backtick in double quotes)",
              "Put text that holds a backtick in single quotes.",
            );
          }
          if (inner === '"') {
            index += 1;
            break;
          }
          if (inner === "$") {
            index = expand(index, true);
            if (index < 0) return false;
            continue;
          }
          if (inner === "\\") {
            const next = command[index + 1];
            if (next === "\n") return refuseContinuation();
            if (next !== undefined && DOUBLE_QUOTE_ESCAPABLE.has(next)) {
              add(next, false);
              index += 2;
              continue;
            }
          }
          const end = index + String.fromCodePoint(command.codePointAt(index)!).length;
          add(command.slice(index, end), false);
          index = end;
        }
      } else if (char === "\\") {
        const following = command.codePointAt(index + 1);
        const next = following === undefined ? undefined : String.fromCodePoint(following);
        // A line continuation joins lines in ways a word-by-word reading misses.
        if (next === undefined || next === "\n" || next === "\r") return refuseContinuation();
        add(next, false);
        quoted = true;
        index += 1 + next.length;
      } else if (char === "$") {
        index = expand(index, false);
        if (index < 0) return false;
      } else {
        if (char === "<") {
          return refuse(
            "input redirection (`<`)",
            "Give the file to the program as an argument, or pipe it from `cat`.",
          );
        }
        if (char === "`") {
          return refuse(
            "command substitution (a backtick)",
            "Run the inner command by itself first, then write its result out.",
          );
        }
        if (char === "(" || char === ")") {
          return refuse(
            `an unquoted \`${char}\` (a subshell or group)`,
            "Quote it when it is text, or write the commands without parentheses.",
          );
        }
        if (char === "\r") return refuse("a carriage return", "End lines with a newline only.");
        if (!inWord && char === "#") {
          return refuse("a comment (`#`)", "Leave the comment out, or quote the word.");
        }
        // Tilde expansion: at the start of a word or of a brace list's element,
        // and after an `=` or `:`.
        if (
          char === "~" &&
          (!inWord || (word.at(-1)?.live && "=:{,".includes(word.at(-1)!.char)))
        ) {
          return refuse("the home folder `~`", "Write the folder's full path.");
        }
        if (
          char === "=" &&
          !quoted &&
          assigns === undefined &&
          VARIABLE_NAME.test(unitText(word))
        ) {
          assigns = unitText(word);
        }
        const end = index + String.fromCodePoint(command.codePointAt(index)!).length;
        add(command.slice(index, end), true);
        index = end;
      }
    }
    if (!trailingSeparator && !finishItem(undefined)) return false;
    // A list operator with nothing after it (`a &&`, `a ||`).
    if (operator === "&&" || operator === "||") return refuseEmpty();
    return (
      items.length > 0 ||
      refuse("a command that only sets a variable", "Add the command that uses it.")
    );
  };
  const refuseContinuation = () =>
    refuse("a line continued with `\\`", "Write the command on one line.");

  return read() ? { items } : { refused: refusal! };
}

/**
 * Words that mean nothing to a shell: no quoting, no expansion. `~` is literal
 * inside a word except after `=` or `:`, and a leading `=` is zsh's path
 * expansion. `^` is left out for zsh's extended globbing.
 */
const PLAIN_WORD = /^[A-Za-z0-9_@%+,./:-][A-Za-z0-9_@%+,./:=~-]*$/;

/** `word` as shell text that passes exactly `word`: as it is when plain, single-quoted otherwise. */
export function quoteShellWord(word: string): string {
  if (PLAIN_WORD.test(word) && !/[=:]~/.test(word)) return word;
  return `'${word.replaceAll("'", `'\\''`)}'`;
}

/** The shell text for a parsed list, every word quoted as `quoteShellWord` does. */
export function serializeShellList(items: readonly ShellListItem[]): string {
  return items
    .map((item, index) => {
      const pipeline = item.pipeline
        .map((words, stage) =>
          [...words.map(quoteShellWord), ...(item.redirections?.[stage] ?? [])].join(" "),
        )
        .join(" | ");
      if (index === 0) return pipeline;
      return item.operator === ";" ? `; ${pipeline}` : ` ${item.operator ?? ";"} ${pipeline}`;
    })
    .join("");
}
