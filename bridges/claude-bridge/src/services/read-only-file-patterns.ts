/**
 * File patterns and brace lists of a read-only turn's commands, expanded here
 * instead of by the shell.
 *
 * The read-only policy is sound only when the words it judges are the words
 * that run. A pattern the shell expands breaks that: `sort *` is
 * `sort -o a.txt b.txt` where the checkout holds a file named `-o`. So the
 * pattern is replaced by the names it matches before the policy judges the
 * command, and what runs is those names, quoted. A file created in between is
 * simply not part of the command.
 *
 * A pattern may only list folders inside the checkout (links that lead out are
 * not followed), and the entries read, the names produced and the text brace
 * lists and variables become are all bounded. One that matches nothing stays as
 * written, as in bash.
 *
 * Names come in byte order, which is bash's own order only in the C locale: a
 * shell in another language may put `b` before `A`. Its collation differs
 * between systems, so it is not imitated; the names are the same, and the order
 * judged is the order that runs.
 */
import { lstatSync, opendirSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";

/** What a refusal names, and a form that works. */
export interface ShellRefusal {
  construct: string;
  instead: string;
}

/** One character of a word. `live` when unquoted, so the shell may read it as an operator. */
export interface WordUnit {
  char: string;
  live: boolean;
}

/** An unquoted file pattern: which word of which pipeline stage, and its characters. */
export interface ShellPattern {
  stage: number;
  word: number;
  units: WordUnit[];
}

type PatternToken =
  | { kind: "char"; char: string }
  | { kind: "any" }
  | { kind: "star" }
  | { kind: "class"; negated: boolean; ranges: Array<readonly [from: number, to: number]> };

/** Braces in one word, and words one brace list may become. */
const MAX_BRACES = 64;
const MAX_BRACE_WORDS = 256;
/** Characters one command's variables and brace lists may become. */
const MAX_EXPANDED_CHARACTERS = 64 * 1024;
/** Directory entries one command's patterns may read, and names they may produce. */
const MAX_PATTERN_ENTRIES = 20_000;
const MAX_PATTERN_WORDS = 1_000;
const MAX_PATTERN_CHARACTERS = 128 * 1024;

export const unitText = (units: readonly WordUnit[]) => units.map(({ char }) => char).join("");

const isLive = (unit: WordUnit | undefined, char: string) =>
  unit?.live === true && unit.char === char;

/** How many more characters the variables and brace lists of one command may become. */
export interface ExpansionBudget {
  characters: number;
}

export const newExpansionBudget = (): ExpansionBudget => ({ characters: MAX_EXPANDED_CHARACTERS });

const totalLength = (words: readonly WordUnit[][]) =>
  words.reduce((total, word) => total + word.length, 0);

/**
 * The words a word with brace lists becomes (`a.{ts,md}` is `a.ts` and
 * `a.md`), decided from its text alone. Braces without a comma are literal, as
 * in `HEAD@{1}`. A range (`{1..9}`) is refused. The size of each result is
 * checked against `budget` before it is built.
 */
export function expandBraceLists(
  units: readonly WordUnit[],
  budget: ExpansionBudget,
): WordUnit[][] | ShellRefusal {
  if (!units.some((unit) => isLive(unit, "{"))) return [[...units]];
  const text = unitText(units);
  const instead = "Write the words out, or quote the word when the braces are text.";
  if (units.filter((unit) => isLive(unit, "{")).length > MAX_BRACES) {
    return { construct: "a word with this many brace lists", instead };
  }
  const tooLong = {
    construct: "a brace list that becomes this much text",
    instead: "Write fewer or shorter words, or split the command.",
  };
  const expand = (part: readonly WordUnit[]): WordUnit[][] | ShellRefusal => {
    const open = part.findIndex((unit) => isLive(unit, "{"));
    if (open < 0) return [[...part]];
    let depth = 0;
    let close = -1;
    const commas: number[] = [];
    for (let index = open; index < part.length; index += 1) {
      const unit = part[index];
      if (isLive(unit, "{")) depth += 1;
      else if (isLive(unit, "}")) depth -= 1;
      else if (depth === 1 && isLive(unit, ",")) commas.push(index);
      if (depth === 0) {
        close = index;
        break;
      }
    }
    if (close < 0) {
      if (!part.slice(open).some((unit) => isLive(unit, ","))) return [[...part]];
      return { construct: `the unfinished brace list in \`${text}\``, instead };
    }
    const inner = part.slice(open + 1, close);
    if (
      commas.length === 0 &&
      inner.some((unit, index) => isLive(unit, ".") && isLive(inner[index + 1], "."))
    ) {
      return { construct: `the brace range in \`${text}\``, instead };
    }
    const bounds = [open, ...commas, close];
    const middles: WordUnit[][] = [];
    let middleLength = 0;
    for (let index = 1; index < bounds.length; index += 1) {
      const words = expand(part.slice(bounds[index - 1]! + 1, bounds[index]));
      if (!Array.isArray(words)) return words;
      middleLength += totalLength(words) + (commas.length > 0 ? 0 : 2 * words.length);
      if (middleLength > budget.characters) return tooLong;
      middles.push(
        ...(commas.length > 0 ? words : words.map((word) => [part[open]!, ...word, part[close]!])),
      );
    }
    const rest = expand(part.slice(close + 1));
    if (!Array.isArray(rest)) return rest;
    if (middles.length * rest.length > MAX_BRACE_WORDS) {
      return { construct: `a brace list of more than ${MAX_BRACE_WORDS} words`, instead };
    }
    const before = part.slice(0, open);
    const length =
      before.length * middles.length * rest.length +
      middleLength * rest.length +
      totalLength(rest) * middles.length;
    if (length > budget.characters) return tooLong;
    return middles.flatMap((middle) => rest.map((after) => [...before, ...middle, ...after]));
  };
  const words = expand(units);
  if (Array.isArray(words)) budget.characters -= totalLength(words);
  // The shell drops an empty unquoted word (`{a,}` is `a`).
  return Array.isArray(words) ? words.filter((word) => word.length > 0) : words;
}

/** One path component's tokens; null for a class this does not read (`[[:alpha:]]`). */
function patternTokens(units: readonly WordUnit[]): PatternToken[] | null {
  const tokens: PatternToken[] = [];
  for (let index = 0; index < units.length; index += 1) {
    const unit = units[index]!;
    if (isLive(unit, "*")) {
      if (tokens.at(-1)?.kind !== "star") tokens.push({ kind: "star" });
      continue;
    }
    if (isLive(unit, "?")) {
      tokens.push({ kind: "any" });
      continue;
    }
    if (isLive(unit, "[")) {
      let start = index + 1;
      const negated = isLive(units[start], "!") || isLive(units[start], "^");
      if (negated) start += 1;
      // A `]` directly after the opening is a member, not the end.
      let end = start + 1;
      while (end < units.length && !isLive(units[end], "]")) end += 1;
      if (end < units.length) {
        const members = units.slice(start, end);
        const ranges: Array<readonly [number, number]> = [];
        for (let at = 0; at < members.length; at += 1) {
          if (isLive(members[at], "[") && ":.=".includes(members[at + 1]?.char ?? " ")) return null;
          const from = members[at]!.char.codePointAt(0)!;
          const to =
            isLive(members[at + 1], "-") && members[at + 2]
              ? members[at + 2]!.char.codePointAt(0)!
              : undefined;
          ranges.push([from, to ?? from]);
          if (to !== undefined) at += 2;
        }
        tokens.push({ kind: "class", negated, ranges });
        index = end;
        continue;
      }
    }
    tokens.push({ kind: "char", char: unit.char });
  }
  return tokens;
}

/** The word's `/`-separated components. A `/` separates whether quoted or not. */
function pathComponents(units: readonly WordUnit[]): WordUnit[][] {
  const components: WordUnit[][] = [[]];
  for (const unit of units) {
    if (unit.char === "/") components.push([]);
    else components.at(-1)!.push(unit);
  }
  return components;
}

const isPattern = (tokens: readonly PatternToken[] | null) =>
  tokens === null || tokens.some(({ kind }) => kind !== "char");

/** Whether the shell would match `units` against file names. */
export function hasFilePattern(units: readonly WordUnit[]): boolean {
  return pathComponents(units).some((component) => isPattern(patternTokens(component)));
}

/** Linear in name times pattern: on a mismatch only the last `*` takes one more character. */
function matches(tokens: readonly PatternToken[], name: string): boolean {
  const chars = [...name];
  let at = 0;
  let token = 0;
  let star = -1;
  let starAt = 0;
  while (at < chars.length) {
    const current = tokens[token];
    if (current?.kind === "star") {
      star = token++;
      starAt = at;
      continue;
    }
    if (current && matchesOne(current, chars[at]!)) {
      token += 1;
      at += 1;
      continue;
    }
    if (star < 0) return false;
    token = star + 1;
    at = ++starAt;
  }
  while (tokens[token]?.kind === "star") token += 1;
  return token === tokens.length;
}

function matchesOne(token: PatternToken, char: string): boolean {
  if (token.kind === "any") return true;
  if (token.kind === "char") return token.char === char;
  if (token.kind === "star") return false;
  const code = char.codePointAt(0)!;
  return token.ranges.some(([from, to]) => code >= from && code <= to) !== token.negated;
}

/** What the patterns of one command have used so far. */
export interface PatternBudget {
  entries: number;
  words: number;
  characters: number;
}

export const newPatternBudget = (): PatternBudget => ({ entries: 0, words: 0, characters: 0 });

function real(path: string): string | null {
  try {
    return realpathSync.native(path);
  } catch {
    return null;
  }
}

function insideOf(root: string, path: string): boolean {
  const from = relative(root, path);
  return from !== ".." && !from.startsWith(`..${sep}`) && !isAbsolute(from);
}

/**
 * The names `pattern` matches from `directory`, in byte order, or the pattern
 * itself when it matches none. `root` is the checkout no listing may leave.
 */
export function expandFilePattern(
  pattern: ShellPattern,
  directory: string,
  root: string,
  budget: PatternBudget,
): string[] | ShellRefusal {
  const text = unitText(pattern.units);
  const construct = `the unquoted file pattern \`${text}\``;
  const components = pathComponents(pattern.units);
  const tokens = components.map(patternTokens);
  if (tokens.includes(null)) {
    return { construct, instead: "Write the characters out, as in `[a-z]`, or name the files." };
  }
  const first = tokens.findIndex(isPattern);
  if (components.slice(first + 1).some((component) => unitText(component) === "..")) {
    return { construct: `\`..\` after ${construct}`, instead: "Name the folder instead." };
  }
  const top = real(root);
  const prefix = components
    .slice(0, first)
    .map((component) => `${unitText(component)}/`)
    .join("");
  const start = prefix.startsWith("/") ? prefix : `${directory}${sep}${prefix}`;
  const base = real(start);
  const outside = {
    construct: `${construct} outside this checkout`,
    instead: "Name the files exactly, or list the folder with `ls`.",
  };
  if (!top || (base !== null && !insideOf(top, base))) return outside;
  let found = base === null ? [] : [prefix];
  const pathOf = (word: string) => (word.startsWith("/") ? word : `${directory}${sep}${word}`);
  const tooMany = {
    construct: `${construct}, which matches too many files`,
    instead: "Use a narrower pattern, or `rg --files` or `find` with a quoted pattern.",
  };
  for (let index = first; index < components.length; index += 1) {
    const last = index === components.length - 1;
    const name = unitText(components[index]!);
    const next: string[] = [];
    for (const word of found) {
      if (!isPattern(tokens[index]!)) {
        const path = pathOf(`${word}${name}`);
        // `a*/` keeps folders only; `a*/b` keeps those that hold a `b`.
        if (name === "" ? !isDirectory(path) : !entryExists(path)) continue;
        // The folder a pattern matched may be a link that leads out. `a*/`
        // names only that folder, as `a*` does; `a*/b` looks inside it.
        if (name !== "") {
          const folder = real(pathOf(word));
          if (!folder || !insideOf(top, folder)) return outside;
        }
        next.push(`${word}${name}${last ? "" : "/"}`);
        continue;
      }
      const folder = real(pathOf(word === "" ? "." : word));
      if (!folder || !insideOf(top, folder)) continue;
      const names = entriesOf(folder, budget);
      if (!names) return tooMany;
      // A hidden file is matched only by a pattern that starts with a dot.
      const startsWithDot = components[index]![0]!.char === ".";
      for (const entry of names) {
        if (entry.startsWith(".") && !startsWithDot) continue;
        if (!matches(tokens[index]!, entry)) continue;
        const expanded = `${word}${entry}`;
        if (last) next.push(expanded);
        else if (isDirectory(pathOf(expanded))) next.push(`${expanded}/`);
      }
    }
    found = next;
  }
  if (found.length === 0) found = [text];
  budget.words += found.length;
  budget.characters += found.reduce((total, word) => total + word.length, 0);
  if (budget.words > MAX_PATTERN_WORDS || budget.characters > MAX_PATTERN_CHARACTERS) {
    return tooMany;
  }
  return found.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
}

function entryExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** A folder's names, none when it cannot be read, null when the budget is spent. */
function entriesOf(folder: string, budget: PatternBudget): string[] | null {
  const names: string[] = [];
  try {
    const handle = opendirSync(folder);
    try {
      for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
        budget.entries += 1;
        if (budget.entries > MAX_PATTERN_ENTRIES) return null;
        names.push(entry.name);
      }
    } finally {
      handle.closeSync();
    }
  } catch {
    return [];
  }
  return names;
}
