import { readFileSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SourceIndex } from "./repository-index";

/**
 * Names that must not reach this public repository: the maintainers' machines,
 * their accounts and their private network addresses
 * (docs/development/machine-names.md).
 *
 * Two checks run over every text file a commit could contain, paths included:
 *
 * - **Listed names.** The names themselves come from a file outside the
 *   repository, because a list in here would publish them. Without that file
 *   this half is skipped, and the guard says so once.
 * - **Recognisable forms**, which need no list: a home folder with an account
 *   name, and a tailnet address or name, other than the documented examples.
 *
 * A finding never repeats what it matched. CI logs are public, so it gives the
 * file, the line and, for a listed name, the line of the private list.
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

const HOME_FOLDER =
  /(?:(?<![\w.~}>)-])\/(?:home|Users)\/|(?<![A-Za-z0-9])[A-Za-z]:(?:\\+|\/)Users(?:\\+|\/))([A-Za-z0-9_][\w.-]*)/g;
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
  /** The file's path, with any listed name in it masked. */
  file: string;
  /** 0 when the path itself holds the name. */
  line: number;
  what: string;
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
/** Text before a name that ends in a letter or digit without being part of the word. */
const ESCAPE_BEFORE =
  /(?:\\[nrtfv]|%[0-9a-f]{2}|\\x[0-9a-f]{2}|\\u[0-9a-f]{4}|[\x1b\]e3]\[[0-9;]*m)$/i;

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
    ESCAPE_BEFORE.test(text.slice(Math.max(0, start - 16), start));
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

function findForms(text: string): { start: number; what: string }[] {
  if (!MAY_HOLD_FORM.test(text)) return [];
  const found: { start: number; what: string }[] = [];
  for (const match of text.matchAll(HOME_FOLDER))
    if (!EXAMPLE_ACCOUNTS.has(match[1]!.replace(/[.-]+$/, "").toLowerCase()))
      found.push({ start: match.index, what: "a home folder with an account name" });
  for (const match of text.matchAll(TAILNET_IPV4)) {
    const second = Number(match[1]);
    if (second < 64 || second > 127 || EXAMPLE_TAILNET_ADDRESSES.has(match[0])) continue;
    if (second === 64 && match[2] === "0") continue;
    found.push({ start: match.index, what: "a tailnet address" });
  }
  for (const match of text.matchAll(TAILNET_IPV6))
    if (!EXAMPLE_IPV6_REST.test(match[1]!))
      found.push({ start: match.index, what: "a tailnet address" });
  for (const match of text.matchAll(TAILNET_NAME))
    if (!EXAMPLE_TAILNETS.has(match[1]!.toLowerCase()))
      found.push({ start: match.index, what: "a tailnet name" });
  return found;
}

/** Every listed name and recognisable form in the indexed files and their paths. */
export function findPrivateNames(
  index: SourceIndex,
  names: readonly PrivateName[],
): PrivateNameFinding[] {
  const searchNames = createNameSearch(names);
  const findings: PrivateNameFinding[] = [];
  const listed = (entry: PrivateName) => `a private name (line ${entry.line} of the private list)`;
  for (const file of index.files) {
    if (!index.exists(file)) continue;
    const inPath = searchNames(file);
    let shown = file;
    for (const { start, end } of [...inPath].sort((a, b) => b.start - a.start))
      shown = `${shown.slice(0, start)}[private name]${shown.slice(end)}`;
    for (const { entry } of inPath) findings.push({ file: shown, line: 0, what: listed(entry) });

    if (BINARY_FILE.test(file)) continue;
    const text = index.read(file);
    if (text === null || text.includes("\0")) continue;
    const found = [
      ...searchNames(text).map(({ start, entry }) => ({ start, what: listed(entry) })),
      ...findForms(text),
    ].sort((a, b) => a.start - b.start);
    const reported = new Set<string>();
    let line = 1;
    let counted = 0;
    for (const { start, what } of found) {
      for (let at = text.indexOf("\n", counted); at !== -1 && at < start;) {
        line += 1;
        counted = at + 1;
        at = text.indexOf("\n", counted);
      }
      const key = `${line} ${what}`;
      if (!reported.has(key)) findings.push({ file: shown, line, what });
      reported.add(key);
    }
  }
  return findings;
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
    if (!inside.startsWith("..") && !path.isAbsolute(inside))
      return {
        names: [],
        problem: `the private list (${source}) is inside the repository; move it out`,
      };
    text = readFileSync(file, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "unknown error";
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
  index: SourceIndex,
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
    ...findPrivateNames(index, list.names).map(({ file, line, what }) =>
      line === 0 ? `${file}: the path holds ${what}` : `${file}:${line} holds ${what}`,
    ),
  ];
}
