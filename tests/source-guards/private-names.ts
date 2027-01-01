import { readFileSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CommitIndex, StagedEntry } from "./repository-index";

/**
 * Names that must not reach this public repository: the maintainers' machines,
 * their accounts and their private network addresses
 * (docs/development/machine-names.md).
 *
 * They are looked for in everything a commit could contain: the text and the
 * path of every file, the target of every symbolic link, and the staged version
 * of a file whose working copy differs from it. Two checks run:
 *
 * - **Listed names.** The names themselves come from a file outside the
 *   repository, because a list in here would publish them. Without that file
 *   this half is skipped, and the guard says so once.
 * - **Recognisable forms**, which need no list: a home folder with an account
 *   name, and a tailnet address or name, other than the documented examples.
 *
 * A finding never repeats what it matched. CI logs are public, so it gives the
 * file, the line and, for a listed name, the line of the private list. A match
 * in the path is masked, and a file that cannot be read is reported by its error
 * code, since the error's message holds the whole path.
 */

/** Names another path for the private list. */
export const PRIVATE_NAMES_FILE_ENV = "ORKESTRATOR_PRIVATE_NAMES_FILE";
/** Where the list goes by default, as the guide and the guard's output print it. */
export const DEFAULT_PRIVATE_NAMES_FILE =
  "${XDG_CONFIG_HOME:-~/.config}/orkestrator-dev/private-names.txt";

/** Account names that stand for nobody, or that an image or a CI runner creates. */
const EXAMPLE_ACCOUNTS: ReadonlySet<string> = new Set([
  "a",
  "t",
  "u",
  "x",
  "me",
  "user",
  "username",
  "example",
  "sample",
  "test",
  "tester",
  "dev",
  "developer",
  "owner",
  "person",
  "other",
  "someone",
  "someone-else",
  "somebody-else",
  "ada",
  "alice",
  "bob",
  "alice-probe",
  "user-alice",
  "macperson",
  "winperson",
  "private",
  "secret-user",
  "fixture-user",
  "scrubber",
  "login",
  "backend",
  "desk",
  // Accounts of container images and CI runners, and folders tests put in /home.
  "bun",
  "node",
  "ci",
  "runner",
  "data",
  "nodes",
]);

/** First labels of example tailnets: `machine.example.ts.net`. */
const EXAMPLE_TAILNETS: ReadonlySet<string> = new Set([
  "example",
  "tailnet",
  "second-tailnet",
  "one",
  "two",
  "other",
  "desk",
  "host",
]);

/** Single addresses in 100.64.0.0/10 that belong to no machine, beside `100.64.0.x`. */
const EXAMPLE_TAILNET_ADDRESSES: ReadonlySet<string> = new Set([
  "100.100.100.100", // Tailscale's own resolver, the same in every tailnet.
  "100.100.100.200", // A cloud provider's metadata service.
  "100.101.102.103", // The made-up address Tailscale's own documentation uses.
  "100.127.255.254", // The end of the range, for boundary tests.
  "100.127.255.255",
]);

/**
 * An escape in source text or a colour code, which ends in a letter or digit
 * without being part of the word after it. A colour code's escape character may
 * be the byte itself or any of its spellings.
 */
const ESCAPE = String.raw`(?:\\[nrtfv]|%[0-9a-fA-F]{2}|\\x[0-9a-fA-F]{2}|\\u[0-9a-fA-F]{4}|(?:[\x1b\]e3]|[xX]1[bB]|[uU]001[bB]|[uU]\{1[bB]\})\[[0-9;]*m)`;
/** Windows ignores the capitals in `Users`; in a URL or on Linux `/users/` is no home. */
const HOME_FOLDER = new RegExp(
  String.raw`(?:(?:(?<![\w.~}>)-])|(?<=${ESCAPE}))/(?:home|Users)/` +
    String.raw`|(?:(?<![A-Za-z0-9])|(?<=${ESCAPE}))[A-Za-z]:(?:\\+|/)[Uu][Ss][Ee][Rr][Ss](?:\\+|/))` +
    String.raw`([A-Za-z0-9_][\w.-]*)`,
  "g",
);
const TAILNET_IPV4 = /(?<![\d.])100\.(\d{1,3})\.(\d{1,3})\.\d{1,3}(?!\d|\.\d)/g;
/** What follows Tailscale's IPv6 prefix; an example is short, a real address is not. */
const TAILNET_IPV6 = /fd7a:115c:a1e0:([0-9a-f:]*)/gi;
const EXAMPLE_IPV6_REST = /^(?:|(?:abcd:)?:[0-9a-f]{0,4})$/i;
const TAILNET_NAME = /(?<![A-Za-z0-9-])([A-Za-z0-9-]+)\.ts\.net(?![A-Za-z0-9-])/gi;
const MAY_HOLD_FORM = /\/home\/|Users[\\/]|100\.\d|fd7a:115c|\.ts\.net/i;

/** Files that hold no text to read a name from. */
const BINARY_FILE =
  /\.(?:png|jpe?g|gif|webp|ico|icns|ttf|otf|woff2?|zip|gz|pdf|afdesign|mp[34]|webm|wasm)$/i;

export interface PrivateName {
  name: string;
  /** Its line in the private list, which a finding can give without the name. */
  line: number;
}

export interface PrivateNameFinding {
  /** The file's path, with any match in it masked. */
  file: string;
  /** What holds the match; `unread` when the file could not be checked. */
  place: "path" | "text" | "link" | "unread";
  /** The line in the text, and 0 for every other place. */
  line: number;
  /** The kind of match, or the error code of an `unread` file. */
  what: string;
  /** Set when only the staged version holds it, and the working copy does not. */
  staged?: boolean;
}

/** One name per line; blank lines and lines starting with `#` are skipped. */
export function parsePrivateNames(text: string): PrivateName[] {
  const names = new Map<string, PrivateName>();
  text.split(/\r?\n/).forEach((raw, index) => {
    const name = raw.trim().toLowerCase();
    if (name && !name.startsWith("#") && !names.has(name))
      names.set(name, { name, line: index + 1 });
  });
  return [...names.values()];
}

function namePattern(name: string): string {
  // A name of several words may be wrapped over two lines.
  return name
    .split(/\s+/)
    .map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("\\s+");
}

const isLetterOrDigit = (character: string) => /[\p{L}\p{N}]/u.test(character);
const isUpper = (character: string) => /\p{Lu}/u.test(character);
const ESCAPE_BEFORE = new RegExp(`${ESCAPE}$`, "i");
/** Longer than any escape, a 24-bit colour code included. */
const ESCAPE_LENGTH = 32;

/**
 * Whether the text at `start`..`end` is a whole word. A hyphen or underscore
 * ends a word, and so does a capital inside an identifier (`nameSeen`,
 * `onName`). A closing `s` is allowed, since a heading's "name's" is "names" in
 * its anchor.
 */
function isWholeWord(text: string, start: number, end: number): boolean {
  const before = text[start - 1] ?? "";
  const after = text[end] ?? "";
  const startsWord =
    !isLetterOrDigit(before) ||
    (isUpper(text[start]!) && !isUpper(before)) ||
    ESCAPE_BEFORE.test(text.slice(Math.max(0, start - ESCAPE_LENGTH), start));
  const endsWord =
    !isLetterOrDigit(after) ||
    (isUpper(after) && !isUpper(text[end - 1]!)) ||
    (after === "s" && !isLetterOrDigit(text[end + 1] ?? ""));
  return startsWord && endsWord;
}

/** Finds listed names in a text; the combined pattern rejects most files in one pass. */
function createNameSearch(names: readonly PrivateName[]) {
  if (names.length === 0) return () => [];
  const any = new RegExp(names.map(({ name }) => namePattern(name)).join("|"), "i");
  const each = names.map((entry) => ({
    entry,
    pattern: new RegExp(namePattern(entry.name), "gi"),
  }));
  return (text: string): { start: number; end: number; entry: PrivateName }[] => {
    if (!any.test(text)) return [];
    return each.flatMap(({ entry, pattern }) =>
      [...text.matchAll(pattern)]
        .map((match) => ({ start: match.index, end: match.index + match[0].length, entry }))
        .filter(({ start, end }) => isWholeWord(text, start, end)),
    );
  };
}

/** A match's range is what has to be masked when it is in a path. */
interface Match {
  start: number;
  end: number;
  what: string;
}

function findForms(text: string): Match[] {
  if (!MAY_HOLD_FORM.test(text)) return [];
  const found: Match[] = [];
  const add = (match: RegExpExecArray, what: string, start = match.index) =>
    found.push({ start, end: match.index + match[0].length, what });
  for (const match of text.matchAll(HOME_FOLDER))
    if (!EXAMPLE_ACCOUNTS.has(match[1]!.replace(/[.-]+$/, "").toLowerCase()))
      add(
        match,
        "a home folder with an account name",
        match.index + match[0].length - match[1]!.length,
      );
  for (const match of text.matchAll(TAILNET_IPV4)) {
    const second = Number(match[1]);
    if (second < 64 || second > 127 || EXAMPLE_TAILNET_ADDRESSES.has(match[0])) continue;
    if (second === 64 && match[2] === "0") continue;
    add(match, "a tailnet address");
  }
  for (const match of text.matchAll(TAILNET_IPV6))
    if (!EXAMPLE_IPV6_REST.test(match[1]!)) add(match, "a tailnet address");
  for (const match of text.matchAll(TAILNET_NAME))
    if (!EXAMPLE_TAILNETS.has(match[1]!.toLowerCase())) {
      // The machine's own name comes before the tailnet's; 253 is a host name's limit.
      const before = text.slice(Math.max(0, match.index - 253), match.index);
      const machine = /[A-Za-z0-9.-]*$/.exec(before)![0];
      add(match, "a tailnet name", match.index - machine.length);
    }
  return found;
}

/** `text` with every match masked; matches that overlap share one mask. */
function masked(text: string, matches: readonly Match[]): string {
  let shown = "";
  let at = 0;
  for (const { start, end } of [...matches].sort((a, b) => a.start - b.start)) {
    if (start >= at) shown += `${text.slice(at, start)}[private name]`;
    at = Math.max(at, end);
  }
  return shown + text.slice(at);
}

/** An error's code, which unlike its message never holds a path. */
function errorCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" && /^[A-Z][A-Z0-9_]*$/.test(code) ? code : "unknown error";
}

/** Every listed name and recognisable form in what a commit of the index could contain. */
export function findPrivateNames(
  index: CommitIndex,
  names: readonly PrivateName[],
): PrivateNameFinding[] {
  const searchNames = createNameSearch(names);
  const search = (text: string): Match[] =>
    [
      ...searchNames(text).map(({ start, end, entry }) => ({
        start,
        end,
        what: `a private name (line ${entry.line} of the private list)`,
      })),
      ...findForms(text),
    ].sort((a, b) => a.start - b.start);
  const findings: PrivateNameFinding[] = [];
  let allStaged: ReadonlyMap<string, StagedEntry> = new Map();
  try {
    allStaged = index.staged((file) => !BINARY_FILE.test(file));
  } catch (error) {
    const file = "the staged versions";
    findings.push({ file, place: "unread", line: 0, what: errorCode(error) });
  }
  for (const file of index.files) {
    const inPath = search(file);
    const shown = masked(file, inPath);
    const reported = new Set<string>();
    const report = (finding: Omit<PrivateNameFinding, "file">) => {
      const key = `${finding.place} ${finding.line} ${finding.what}`;
      if (!reported.has(key)) findings.push({ file: shown, ...finding });
      reported.add(key);
    };
    const searchText = (text: string, staged: { staged?: boolean }) => {
      if (text.includes("\0")) return;
      let line = 1;
      let counted = 0;
      for (const { start, what } of search(text)) {
        for (let at = text.indexOf("\n", counted); at !== -1 && at < start;) {
          line += 1;
          counted = at + 1;
          at = text.indexOf("\n", counted);
        }
        report({ place: "text", line, what, ...staged });
      }
    };
    const searchLink = (target: string, staged: { staged?: boolean }) => {
      for (const { what } of search(target)) report({ place: "link", line: 0, what, ...staged });
    };

    const staged = allStaged.get(file);
    try {
      const exists = index.exists(file);
      if (!exists && !staged) continue;
      for (const { what } of inPath) report({ place: "path", line: 0, what });
      const target = exists ? index.linkTarget(file) : null;
      if (target !== null) searchLink(target, {});
      else if (exists && !BINARY_FILE.test(file)) searchText(index.read(file) ?? "", {});
    } catch (error) {
      for (const { what } of inPath) report({ place: "path", line: 0, what });
      report({ place: "unread", line: 0, what: errorCode(error) });
    }
    // After the working copy, so a match in both is reported once, as the working copy's.
    if (staged && staged.text !== null)
      (staged.isLink ? searchLink : searchText)(staged.text, { staged: true });
  }
  return findings;
}

function describeFinding({ file, place, line, what, staged }: PrivateNameFinding): string {
  const version = staged ? " (staged)" : "";
  switch (place) {
    case "path":
      return `${file}: the path holds ${what}`;
    case "link":
      return `${file}${version}: the link's target holds ${what}`;
    case "text":
      return `${file}:${line}${version} holds ${what}`;
    case "unread":
      return `${file} could not be checked: ${what}`;
  }
}

export interface PrivateNamesList {
  names: PrivateName[];
  /** Why no names were checked, when there is no list. */
  missing?: string;
  /** Why the list cannot be used at all; never names its path, which is private too. */
  problem?: string;
}

/** Reads the private list from outside `root`. */
export function readPrivateNames(
  root: string,
  environment: NodeJS.ProcessEnv = process.env,
): PrivateNamesList {
  const configured = environment[PRIVATE_NAMES_FILE_ENV];
  const home = environment.HOME || os.homedir();
  const file =
    configured ||
    path.join(
      environment.XDG_CONFIG_HOME || path.join(home, ".config"),
      "orkestrator-dev",
      "private-names.txt",
    );
  const source = configured
    ? `the file ${PRIVATE_NAMES_FILE_ENV} names`
    : DEFAULT_PRIVATE_NAMES_FILE;
  let text: string;
  try {
    const inside = path.relative(realpathSync(root), realpathSync(file));
    const outside =
      inside === ".." || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside);
    if (!outside)
      return {
        names: [],
        problem: `the private list (${source}) is inside the repository; move it out`,
      };
    text = readFileSync(file, "utf8");
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR")
      return { names: [], missing: `there is no private list at ${source}` };
    return { names: [], problem: `the private list (${source}) cannot be read: ${code}` };
  }
  const names = parsePrivateNames(text);
  return names.length > 0
    ? { names }
    : { names, missing: `the private list (${source}) holds no names` };
}

/** One problem line per finding, for the guard stage. */
export function checkPrivateNames(
  index: CommitIndex,
  root: string,
  note: (line: string) => void = () => {},
  environment: NodeJS.ProcessEnv = process.env,
): string[] {
  const list = readPrivateNames(root, environment);
  if (list.missing)
    note(
      `machine names were not checked: ${list.missing}. Home folders and tailnet addresses ` +
        "were (docs/development/machine-names.md).",
    );
  return [
    ...(list.problem ? [list.problem] : []),
    ...findPrivateNames(index, list.names).map(describeFinding),
  ];
}
