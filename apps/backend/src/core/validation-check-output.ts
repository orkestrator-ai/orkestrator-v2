/**
 * Reads the output of a failed format, lint, type or guard check, whatever
 * tool printed it: which changed files its errors name, and which of its
 * errors another run of the same check also gave.
 *
 * Nothing here knows a tool's own format. It relies on what such tools have in
 * common: an error names a file by its path, a warning says that it is one, and
 * the same problem is printed in the same words. What does not read like that
 * proves nothing, and the caller then says that the cause is unclear.
 */
import { redactOutput } from "./work-history/safe-output.js";

/** Bytes of the end of an output that are read. One that reaches this may miss its start. */
export const CHECK_OUTPUT_BYTES = 500_000;

export interface CheckOutput {
  text: string;
  /** Folders its absolute paths may start with: those of the checkout it ran in. */
  roots: readonly string[];
}

export const isCut = ({ text }: CheckOutput): boolean =>
  Buffer.byteLength(text) >= CHECK_OUTPUT_BYTES;

const ANSI = /\u001b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-_])/g;
/** What a script runner prints of the command it starts. */
const ECHO = /^\s*(?:\[[^\]\s]+\]\s*|[\w@./#-]+:\s+)?[$>]\s/;
const PROGRESS =
  /^\s*(?:checking|linting|formatting|compiling|processing|running|scanning|analy[sz]ing)\b/i;
const SUCCESS =
  /^\s*[✓✔]|(?:^|[\s.(])(?<!\bnot )(?:ok|passed|unchanged|done|[✓✔])\)?\s*(?:[([]?[\d.,]+\s*m?s[)\]]?)?\s*$/i;
/** What a runner says about the command it ran, and not about the code. */
const WRAPPER =
  /\bexit(?:ed)?\b.*\b(?:code|status)\b|\bexited \(\d+\)|\bELIFECYCLE\b|\b(?:task|run|command) failed\b|^\s*npm (?:ERR!|error)|^\s*(?:failed|tasks|cached|time):/i;
/** Source that a tool quotes under an error. */
const QUOTED = /^\s*\d*\s*[|│┃·╎╭╰┌└]\s*(?![-─]*\[)/;
const ERROR = /\b(?:errors?|fatal|fail(?:ed|ures?)?)\b|[×✖✘✗]|\bERR!/i;
const WARNING = /\bwarn(?:ings?)?\b|⚠|^\s*!\s/i;
const ZERO = /\b(?:0|no) (?:errors?|warnings?|failures?|problems?)\b/gi;
/**
 * A path with a folder in it, a file with a position, or a line that is only a
 * file. Every repeat is bounded, so no output can keep the search busy.
 */
const PATH =
  /(?:[\w@.()[\]-]{1,120}[\\/]){1,30}[\w@.()[\]-]{0,120}\w|\b[\w-]{1,80}(?:\.[\w-]{1,80}){0,6}\.[A-Za-z]\w{0,9}(?=[:(]\d)|^\s*[\w-]{1,80}(?:\.[\w-]{1,80}){0,6}\.[A-Za-z]\w{0,9}\s*$/;
const PATHS = new RegExp(PATH.source, "g");
/** What stands between words, the lines of a drawn box included. */
const WORD_ENDS = /[\s"'`<>|=,;\u2500-\u257f]+/;
/** Characters of a line that are read. An error is far shorter than a line of minified code. */
const LINE_CHARACTERS = 1_000;
/** Lines around a file's name that are read for whether it is an error or a warning. */
const BLOCK_LINES = 30;

const withoutRoots = (line: string, roots: readonly string[]): string =>
  roots.reduce((text, root) => text.replaceAll(`${root}/`, "").replaceAll(root, "."), line);

/** Its lines without colours and the folder it ran in. Empty lines stay, as they end a block. */
export function outputLines({ text, roots }: CheckOutput): string[] {
  // `/private/tmp` holds `/tmp`, so the longer one goes first.
  const longestFirst = [...roots].sort((left, right) => right.length - left.length);
  return text
    .replace(ANSI, "")
    .split("\n")
    .map((line) => {
      const shown = line.replace(/\r+$/, "");
      const start = shown.lastIndexOf("\r") + 1;
      return withoutRoots(shown.slice(start, start + LINE_CHARACTERS), longestFirst).trimEnd();
    });
}

const isNoise = (line: string, command: string): boolean =>
  !/\w/.test(line) ||
  ECHO.test(line) ||
  SUCCESS.test(line) ||
  (PROGRESS.test(line) && !ERROR.test(line)) ||
  (command.length > 0 && line.includes(command));

type Severity = "error" | "warning" | undefined;

function severityOf(line: string): Severity {
  if (QUOTED.test(line)) return undefined;
  // A file may be called `error.ts`, and "0 errors" reports none.
  const words = line.replace(PATHS, " ").replace(ZERO, " ");
  // "✖ 3 problems (0 errors, 3 warnings)" says by its counts what it is.
  if (ERROR.test(words.replace(/[✖×]\s*\d+ problems?/g, " "))) return "error";
  return WARNING.test(words) ? "warning" : undefined;
}

/** The lines of the same paragraph, `index` included. */
function blockAround(lines: readonly string[], index: number): number[] {
  let start = index;
  while (start > 0 && index - start < BLOCK_LINES && lines[start - 1]!.trim()) start -= 1;
  let end = index;
  while (end + 1 < lines.length && end - index < BLOCK_LINES && lines[end + 1]!.trim()) end += 1;
  return Array.from({ length: end - start + 1 }, (_, offset) => start + offset);
}

function severityAt(lines: readonly string[], index: number): Severity {
  const own = severityOf(lines[index]!);
  if (own) return own;
  const around = new Set(
    blockAround(lines, index)
      .filter((at) => !WRAPPER.test(lines[at]!))
      .map((at) => severityOf(lines[at]!)),
  );
  return around.has("error") ? "error" : around.has("warning") ? "warning" : undefined;
}

export interface FileMention {
  /** The changed file, as the repository names it. */
  file: string;
  /** The line of {@link outputLines} that names it. */
  line: number;
  /**
   * The name as printed also fits the end of this file's path only, so another
   * file of the repository may be meant. The caller can look that up.
   */
  suffix?: string;
  /** It is only warned about, while something else in the output is an error. */
  weak?: true;
}

/** The changed file a word of the output names, and the end of its path that was printed. */
function namedFile(
  word: string,
  byName: ReadonlyMap<string, readonly string[]>,
): { file: string; suffix?: string } | undefined {
  const text = word.replaceAll("\\", "/").replace(/^(?:[[(]*\.\/|[[(]+(?=[^)\]]*\/))/, "");
  const slash = text.lastIndexOf("/");
  const last = text.slice(slash + 1);
  for (let length = last.length; length > 0; length -= 1) {
    const candidates = byName.get(last.slice(0, length));
    if (!candidates || /^(?:[\w-]|\.\w)/.test(last.slice(length))) continue;
    const printed = text.slice(0, slash + 1) + last.slice(0, length);
    const exact = candidates.find((file) => file === printed);
    if (exact) return { file: exact, suffix: printed };
    const ends = candidates.filter((file) => file.endsWith(`/${printed}`));
    if (ends.length === 1) return { file: ends[0]!, suffix: printed };
    return undefined;
  }
  return undefined;
}

/** Where the output names one of `files` in something other than a warning or a success. */
export function mentionsOf(
  lines: readonly string[],
  files: Iterable<string>,
  command = "",
): FileMention[] {
  const byName = new Map<string, string[]>();
  for (const file of files) {
    const name = file.slice(file.lastIndexOf("/") + 1);
    byName.set(name, [...(byName.get(name) ?? []), file]);
  }
  if (byName.size === 0) return [];
  const found: FileMention[] = [];
  const seen = new Set<string>();
  const named = lines.flatMap((text, line) => {
    if (isNoise(text, command) || QUOTED.test(text)) return [];
    return text.split(WORD_ENDS).flatMap((word) => {
      const match = word ? namedFile(word, byName) : undefined;
      return match ? [{ ...match, line }] : [];
    });
  });
  if (named.length === 0) return found;
  const hasErrors = lines.some(
    (line) => !WRAPPER.test(line) && !isNoise(line, command) && severityOf(line) === "error",
  );
  for (const mention of named) {
    const weak = hasErrors && severityAt(lines, mention.line) === "warning";
    const key = `${mention.file}\0${weak}`;
    if (seen.has(key)) continue;
    seen.add(key);
    found.push(weak ? { ...mention, weak } : mention);
  }
  return found;
}

/** What makes two runs print the same problem differently: positions, counts, times, spacing. */
const comparable = (line: string): string =>
  line
    .replace(/[([]?\b\d+(?:\.\d+)?\s*(?:ms|s|seconds?|minutes?)\b[)\]]?/g, "")
    .replace(/\d+/g, "#")
    .replace(/\s+/g, " ")
    .trim();

interface Problem {
  line: number;
  text: string;
  path: boolean;
}

function problems(lines: readonly string[], command: string): Problem[] {
  return lines.flatMap((text, line) => {
    if (isNoise(text, command) || QUOTED.test(text) || WRAPPER.test(text)) return [];
    const path = PATH.test(text);
    return path || severityOf(text) === "error" ? [{ line, text: comparable(text), path }] : [];
  });
}

const everyLine = (lines: readonly string[], command: string): string[] =>
  lines.filter((line) => !isNoise(line, command) && !WRAPPER.test(line)).map(comparable);

/** The entries of `left` that `right` does not hold as often. */
function beyond<T>(left: readonly T[], right: readonly string[], text: (entry: T) => string): T[] {
  const counts = new Map<string, number>();
  for (const entry of right) counts.set(entry, (counts.get(entry) ?? 0) + 1);
  return left.filter((entry) => {
    const count = counts.get(text(entry)) ?? 0;
    counts.set(text(entry), count - 1);
    return count <= 0;
  });
}

export interface OutputComparison {
  /** Every problem is also in the other output, and there is something to compare. */
  same: boolean;
  /** Lines with a problem that the other output does not hold. */
  added: number[];
  /** Both name at least one place with a problem, so the check itself did its work in both. */
  comparable: boolean;
}

/** Compares a check's output with the one it gave on another commit. */
export function compareOutputs(
  lines: readonly string[],
  other: readonly string[],
  command = "",
): OutputComparison {
  const own = problems(lines, command);
  const others = problems(other, command);
  const added = beyond(
    own,
    others.map((problem) => problem.text),
    (problem) => problem.text,
  );
  const places = own.filter((problem) => problem.path);
  const all = everyLine(lines, command);
  // Without a place in it, only the whole output can show that nothing else is wrong.
  const whole =
    all.length > 0 && beyond(all, everyLine(other, command), (text) => text).length === 0;
  const otherPlaces = new Set(others.filter(({ path }) => path).map(({ text }) => text));
  return {
    same: added.length === 0 && (places.length > 0 || whole),
    added: added.map((problem) => problem.line),
    comparable: places.some((problem) => otherPlaces.has(problem.text)),
  };
}

const MAX_EXCERPT_LINES = 4;

/** The first problems, without the warnings where something else is an error. */
function firstProblems(lines: readonly string[], command: string): number[] {
  const all = problems(lines, command).map(({ line }) => line);
  const errors: number[] = [];
  for (const line of all) {
    if (errors.length >= MAX_EXCERPT_LINES) break;
    if (severityAt(lines, line) !== "warning") errors.push(line);
  }
  return errors.length > 0 ? errors : all;
}

/**
 * The lines that say what is wrong, on one line of at most `max` characters:
 * those at `at` with the message beside each, or the first problems. Without
 * credentials and the names of home folders.
 */
export function errorExcerpt(
  lines: readonly string[],
  at: readonly number[],
  max: number,
  command = "",
): string | undefined {
  const starts = at.length > 0 ? at : firstProblems(lines, command);
  const chosen = new Set<number>();
  for (const start of starts) {
    if (chosen.size >= MAX_EXCERPT_LINES) break;
    chosen.add(start);
    if (severityOf(lines[start]!)) continue;
    // The message stands above the file's name, or below it.
    const message = blockAround(lines, start)
      .filter((line) => line !== start && severityOf(lines[line]!) === "error")
      .sort((left, right) => Math.abs(left - start) - Math.abs(right - start))[0];
    if (message !== undefined) chosen.add(message);
  }
  if (chosen.size === 0) {
    const last = lines.findLastIndex((line) => !isNoise(line, command) && !WRAPPER.test(line));
    if (last < 0) return undefined;
    chosen.add(last);
  }
  const text = redactOutput(
    [...chosen]
      .sort((left, right) => left - right)
      .map((line) => lines[line]!.replace(/\s+/g, " ").trim())
      .join("\n"),
  )
    .replace(/(^|[\s"'(=:])\/(?:Users|home)\/[^/\s:]+/g, "$1~")
    // Control characters would spoil the record and the pull request.
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "")
    .replaceAll("\n", " | ")
    .trim();
  if (!text) return undefined;
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}
