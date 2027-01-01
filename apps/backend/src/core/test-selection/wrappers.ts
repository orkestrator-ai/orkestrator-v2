/**
 * Which commands run the same suite: a command, and that command inside a
 * wrapper that changes nothing about what runs, such as one that only logs the
 * output. What is such a wrapper is the project's to say (`wrappers` in its
 * rules file); Orkestrator knows none by name.
 *
 * In doubt two commands are different, and both run. So everything around the
 * wrapped command has to match the declared form word for word, and a command
 * with shell syntax, an environment setting or an option of the wrapper in front
 * of it is never taken for the suite by itself.
 */

/** Where the wrapped command goes. It is the last word of every wrapper. */
const COMMAND = "{command}";
/** One free word, such as the name of a log. */
const WORD = "{word}";

/** What a wrapper's fixed words may hold: nothing a shell expands or a pattern reads. */
const FIXED = /^[\w.,:/@+=-]*$/;
/**
 * A free word: no option, no `NAME=value`, and nothing a shell expands. A
 * command an outside issue names may run because of this, so it stays strict.
 */
const FREE = String.raw`(?:[\w.,:/@+][\w.,:/@+-]*|"[^"$\x60\\!\r\n]*"|'[^'\r\n]*')`;
/** Shell syntax: a part of such a command may run outside the wrapper. */
const SHELL = /[|&;<>()$`\\*?{}[\]!~#\r\n]/;

const patterns = new Map<string, RegExp>();

/** The pattern of a declared wrapper, or an error that says what is wrong with it. */
function patternOf(wrapper: string): RegExp {
  const known = patterns.get(wrapper);
  if (known) return known;
  const words = wrapper.trim().split(/\s+/);
  if (words.length < 2 || words.pop() !== COMMAND) {
    throw new Error(`must be a command that ends with ${COMMAND}`);
  }
  const parts = words.map((word) => word.split(WORD));
  if (!parts.flat().every((part) => FIXED.test(part)) || words[0]!.includes(WORD)) {
    throw new Error(`may hold only plain words and ${WORD} before ${COMMAND}`);
  }
  const before = parts.map((part) => part.map((text) => text.replace(/[.+]/g, "\\$&")).join(FREE));
  const pattern = new RegExp(String.raw`^${before.join("[ \\t]+")}[ \t]+(\S.*)$`, "s");
  if (patterns.size > 500) patterns.clear();
  patterns.set(wrapper, pattern);
  return pattern;
}

/** Refuses a rule that is no wrapper, so that it cannot be taken for one that never matches. */
export function checkWrappers(wrappers: readonly string[]): string[] {
  return wrappers.map((wrapper, index) => {
    try {
      patternOf(wrapper);
    } catch (error) {
      throw new Error(`wrappers[${index}] ${(error as Error).message}`);
    }
    return wrapper;
  });
}

/**
 * The command a declared wrapper runs, or the command itself. Two commands run
 * the same suite when this gives the same for both.
 */
export function unwrapped(command: string, wrappers: readonly string[]): string {
  let text = command.trim();
  for (;;) {
    const inner = wrappers
      .map((wrapper) => patternOf(wrapper).exec(text)?.[1])
      .find((found) => found && !SHELL.test(found) && !/^(?:-|["']|\w+=)/.test(found));
    if (!inner) return text;
    text = inner;
  }
}
