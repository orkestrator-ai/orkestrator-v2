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
  /\bexit(?:ed)?\b.*\b(?:code|status)\b|\bexited \(\d+\)|\bELIFECYCLE\b|\b(?:task|run|command) failed\b|^\s*npm (?:ERR!|error)|^\s*g?make(?:\[\d+\])?: \*\*\* \[|^\s*(?:failed|tasks|cached|time):/i;
/** How much a tool looked at, which says nothing about what it found. */
const SCOPE =
  /\b(?:checked|scanned|linted|analy[sz]ed|processed|ran|finished)\b[^:]{0,80}?\b\d+\b[^:]{0,80}?\bfiles?\b/i;
const SCOPE_LINE = new RegExp(`^\\s*${SCOPE.source}`, "i");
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

/** Its lines as they were printed, without colours. */
const printedLines = ({ text }: CheckOutput): string[] => text.replace(ANSI, "").split("\n");

/** Its lines without colours and the folder it ran in. Empty lines stay, as they end a block. */
export function outputLines(output: CheckOutput): string[] {
  // `/private/tmp` holds `/tmp`, so the longer one goes first.
  const longestFirst = [...output.roots].sort((left, right) => right.length - left.length);
  return printedLines(output).map((line) => {
    const shown = line.replace(/\r+$/, "");
    const start = shown.lastIndexOf("\r") + 1;
    return withoutRoots(shown.slice(start, start + LINE_CHARACTERS), longestFirst).trimEnd();
  });
}

/** All that a runner says beside the command it names. Anything more is about the code. */
const ECHO_WORD =
  /^(?:err|errors?|fail(?:ed|ure|s)?|commands?|scripts?|tasks?|run|runs|running|ran|exec|execut(?:e|ed|ing)|exit(?:ed|s)?|finished|completed?|with|code|status|in|the|while|to|did|not|because|of|npm|bun|yarn|pnpm|mise|make|sh|bash|info|warn|warning)$/i;

/**
 * The line without the check's own command, or undefined where it does not name
 * it. A command of one word, such as `tsc`, is also a part of names and a word of
 * messages, so it counts only in quotes or on a line of its own.
 */
function withoutCommand(line: string, command: string): string | undefined {
  if (!command) return undefined;
  for (let at = line.indexOf(command); at >= 0; at = line.indexOf(command, at + 1)) {
    const before = line.slice(0, at);
    const after = line.slice(at + command.length);
    if (/[\w@./\\-]$/.test(before) || /^(?:[\w@/\\-]|\.\w)/.test(after)) continue;
    const quoted = /["'`]$/.test(before) && /^["'`]/.test(after);
    if (quoted || /\s/.test(command) || line.trim() === command) return `${before} ${after}`;
  }
  return undefined;
}

/** Whether a line only repeats the command, or says that it failed. */
function echoes(line: string, command: string): boolean {
  const rest = withoutCommand(line, command);
  return (
    rest !== undefined &&
    (rest.match(/[A-Za-z][\w-]*/g) ?? []).every((word) => ECHO_WORD.test(word))
  );
}

const isNoise = (line: string, command: string): boolean =>
  !/\w/.test(line) ||
  ECHO.test(line) ||
  SUCCESS.test(line) ||
  (PROGRESS.test(line) && !ERROR.test(line)) ||
  echoes(line, command);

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

/** What a line says of itself. A runner's words about the command count for no other line. */
const besideOthers = (line: string): Severity =>
  WRAPPER.test(line) ? undefined : severityOf(line);

function severityAt(
  lines: readonly string[],
  index: number,
  own = severityOf(lines[index]!),
  beside = (at: number): Severity => besideOthers(lines[at]!),
): Severity {
  if (own) return own;
  const around = new Set(blockAround(lines, index).map(beside));
  return around.has("error") ? "error" : around.has("warning") ? "warning" : undefined;
}

export interface FileMention {
  /** The changed file, as the repository names it. */
  file: string;
  /** The line of {@link outputLines} that names it. */
  line: number;
  /**
   * The name as printed, which may be the end of a longer path only, so another
   * file of the repository may be meant. The caller can look that up. Absent where
   * it was printed in full, with the folder of the checkout.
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

/**
 * Where the output names one of `files` in something other than a warning or a
 * success. `output` is what `lines` were read from: it shows which names were
 * printed with the folder of the checkout, and so can mean no other file.
 */
export function mentionsOf(
  lines: readonly string[],
  files: Iterable<string>,
  command = "",
  output?: CheckOutput,
): FileMention[] {
  const byName = new Map<string, string[]>();
  for (const file of files) {
    const name = file.slice(file.lastIndexOf("/") + 1);
    byName.set(name, [...(byName.get(name) ?? []), file]);
  }
  if (byName.size === 0) return [];
  const printed = output && printedLines(output);
  const inFull = (file: string, line: number): boolean =>
    output !== undefined &&
    output.roots.some((root) => {
      const path = `${root}/${file}`;
      const at = printed![line]!.indexOf(path);
      return at >= 0 && !/^(?:[\w-]|\.\w)/.test(printed![line]!.slice(at + path.length));
    });
  const found: FileMention[] = [];
  const seen = new Set<string>();
  const named = lines.flatMap((text, line) => {
    if (isNoise(text, command) || QUOTED.test(text)) return [];
    const words = (withoutCommand(text, command) ?? text).split(WORD_ENDS);
    return words.flatMap((word): FileMention[] => {
      const match = word ? namedFile(word, byName) : undefined;
      if (!match) return [];
      return [inFull(match.file, line) ? { file: match.file, line } : { ...match, line }];
    });
  });
  if (named.length === 0) return found;
  const hasErrors = lines.some(
    (line) => !WRAPPER.test(line) && !isNoise(line, command) && severityOf(line) === "error",
  );
  for (const mention of named) {
    const weak = hasErrors && severityAt(lines, mention.line) === "warning";
    const key = `${mention.file}\0${weak}\0${mention.suffix === undefined}`;
    if (seen.has(key)) continue;
    seen.add(key);
    found.push(weak ? { ...mention, weak } : mention);
  }
  return found;
}

const TIMES = /[([]?\b\d+(?:\.\d+)?\s*(?:ms|s|seconds?|minutes?)\b[)\]]?/g;
/**
 * Where in a file something is, which moves when lines are added above it. Every
 * other number stays: it can be a part of a name, a rule or a message, or a count.
 */
const POSITIONS: readonly RegExp[] = [
  // `app.ts:12:3`, `app.ts(12,3)`
  /(\.[A-Za-z]\w{0,9}["')\]]?)(?:\(\d+(?:,\s*\d+)*\)|:\d+(?:[:.,-]\d+)*)/g,
  // `bin/run:12`, a file without an extension
  /((?:^|[\s"'`([])[\w@.\\/-]{0,200}[\\/][\w@.-]{1,120}):\d+(?::\d+)*(?=[:\s)\]]|$)/g,
  // `Makefile:12: …`
  /^(\s*[\w.-]{1,120}):\d+(?::\d+)?(?=:)/g,
  // `  12:3  error`, `12 | const a`
  /^(\s*)\d+(?:[:,]\d+(?=\s)|(?=\s*[|│┃·╎]))/g,
  /\b((?:line|column|col|character|char|row|ln|offset)[ :=#]{1,3}|lines )\d+(?:\s?[-–:,]\s?\d+)?/gi,
  /^(@@ )[-+\d, ]+(?=@@)/g,
];
/** A number that stands by itself, and so can be a count. */
const COUNT = /(?<![\w.#/@-])\d+(?:[.,]\d+)*(?![\w/]|[.-]\w)/g;
/** Lines of one shape that are searched for a count, so a long list stays quick to compare. */
const MAX_OF_A_SHAPE = 500;
const COUNTED = /\b(error|warning|problem|failure|issue|violation|file)s\b/gi;

/** A line as another run of the same check would print it. */
interface Comparable {
  text: string;
  /** The same without its counts, and those apart. */
  shape: string;
  counts: number[];
  /** It says where in a file it is. */
  placed: boolean;
}

/** `quiet` leaves out how many warnings there are, because something else is an error. */
function comparable(line: string, quiet: boolean): Comparable {
  const timeless = line.replace(SCOPE, "").replace(TIMES, "");
  const moved = POSITIONS.reduce((text, position) => text.replace(position, "$1#"), timeless);
  const counted =
    quiet && /\bwarnings?\b/i.test(moved)
      ? moved.replace(/\b\d+ (warning|problem)s?\b/gi, "# $1")
      : moved;
  const text = counted.replace(/\s+/g, " ").trim();
  return {
    text,
    shape: text.replace(COUNT, "#").replace(COUNTED, "$1"),
    counts: [...text.matchAll(COUNT)].map(([count]) => Number(count.replaceAll(",", ""))),
    placed: moved !== timeless,
  };
}

/** A line of an output that can say something about the code. */
interface Statement extends Comparable {
  line: number;
  /** It names a path or says that it is an error. */
  problem: boolean;
  /** It names a place that has a problem. */
  place: boolean;
  /** It stands in one paragraph with a problem, and is no quoted source. */
  detail: boolean;
  /** The file it is about: the one named last in its paragraph, or else the first. */
  about: string;
}

/** What an output states. Where `quiet`, without what it only warns about. */
function statements(lines: readonly string[], command: string, quiet: boolean): Statement[] {
  const own = lines.map(severityOf);
  const beside = lines.map((line, at) => (WRAPPER.test(line) ? undefined : own[at]));
  const found: Statement[] = [];
  let paragraph: Array<{ statement: Statement; path: boolean }> = [];
  const close = (): void => {
    let about = paragraph.find(({ path }) => path)?.statement.text ?? "";
    const hasProblem = paragraph.some(({ statement }) => statement.problem);
    for (const { statement, path } of paragraph) {
      if (path) about = statement.text;
      statement.about = path ? "" : about;
      statement.detail &&= hasProblem;
      found.push(statement);
    }
    paragraph = [];
  };
  for (const [line, text] of lines.entries()) {
    if (!text.trim()) {
      close();
      continue;
    }
    if (isNoise(text, command) || WRAPPER.test(text)) continue;
    const severity = severityAt(lines, line, own[line], (at) => beside[at]);
    if (quiet && severity === "warning") continue;
    if (own[line] !== "error" && SCOPE_LINE.test(text)) continue;
    const quoted = QUOTED.test(text);
    const path = !quoted && PATH.test(text);
    const words = comparable(text, quiet);
    paragraph.push({
      path,
      statement: {
        ...words,
        line,
        problem: path || own[line] === "error",
        place: path && (severity !== undefined || words.placed),
        detail: !/^\s*\d+\s*[|│┃·╎]/.test(text),
        about: "",
      },
    });
  }
  close();
  return found;
}

/**
 * The entries of `left` that `right` does not hold as often. A line without a
 * position is also held by one that differs in its counts alone, as long as none of
 * them went up: fewer errors than before are no new ones.
 */
function beyond(
  left: readonly Statement[],
  right: readonly Statement[],
  about: (entry: Statement) => string = () => "",
): Statement[] {
  const key = (entry: Statement, text: string): string => `${about(entry)}\0${text}`;
  const free = new Map<string, Statement[]>();
  for (const entry of right) {
    const at = key(entry, entry.text);
    const entries = free.get(at);
    if (entries) entries.push(entry);
    else free.set(at, [entry]);
  }
  const open = left.filter((entry) => !free.get(key(entry, entry.text))?.pop());
  if (!open.some((entry) => !entry.placed && entry.counts.length > 0)) return open;
  const byShape = new Map<string, Statement[]>();
  for (const entry of [...free.values()].flat()) {
    const at = key(entry, entry.shape);
    const entries = byShape.get(at);
    if (!entries) byShape.set(at, [entry]);
    else if (entries.length < MAX_OF_A_SHAPE) entries.push(entry);
  }
  return open.filter((entry) => {
    if (entry.placed || entry.counts.length === 0) return true;
    const entries = byShape.get(key(entry, entry.shape)) ?? [];
    const at = entries.findIndex(({ counts }) =>
      entry.counts.every((count, index) => count <= (counts[index] ?? -1)),
    );
    if (at < 0) return true;
    entries.splice(at, 1);
    return false;
  });
}

export interface OutputComparison {
  /** Everything it says is wrong is also in the other output, and that is something. */
  same: boolean;
  /** Lines with a problem that the other output does not hold. */
  added: number[];
  /** Both name one place with a problem, or count the same one: the check did its work in both. */
  comparable: boolean;
}

/** Compares a check's output with the one it gave on another commit. */
export function compareOutputs(
  lines: readonly string[],
  other: readonly string[],
  command = "",
): OutputComparison {
  // A warning decides nothing where an error does. Some tools fail for warnings alone.
  const quiet = lines.some((line) => besideOthers(line) === "error" && !isNoise(line, command));
  const own = statements(lines, command, quiet);
  const others = statements(other, command, quiet);
  const added = beyond(
    own.filter(({ problem }) => problem),
    others.filter(({ problem }) => problem),
  );
  // One file's message under another file's name is another problem.
  const details = beyond(
    own.filter(({ detail }) => detail),
    others,
    ({ about }) => about,
  );
  const places = own.filter(({ place }) => place);
  // Without a place in it, only the whole output can show that nothing else is wrong.
  const whole = own.length > 0 && beyond(own, others).length === 0;
  const otherPlaces = new Set(others.filter(({ place }) => place).map(({ shape }) => shape));
  const otherCounts = new Set(
    others.filter(({ counts }) => counts.length > 0).map(({ shape }) => shape),
  );
  return {
    same: added.length === 0 && details.length === 0 && (places.length > 0 || whole),
    added: added.map(({ line }) => line),
    comparable:
      places.some(({ shape }) => otherPlaces.has(shape)) ||
      added.some(
        ({ placed, counts, shape }) => !placed && counts.length > 0 && otherCounts.has(shape),
      ),
  };
}

const MAX_EXCERPT_LINES = 4;

/** The first problems, without the warnings where something else is an error. */
function firstProblems(lines: readonly string[], command: string): number[] {
  const all = lines.flatMap((text, line) =>
    !isNoise(text, command) &&
    !QUOTED.test(text) &&
    !WRAPPER.test(text) &&
    (PATH.test(text) || severityOf(text) === "error")
      ? [line]
      : [],
  );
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
