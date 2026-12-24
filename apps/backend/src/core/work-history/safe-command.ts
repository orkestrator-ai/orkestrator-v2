/**
 * What a work record keeps of a command line.
 *
 * It works from what is known to be harmless, not from what looks like a
 * secret: a password or a line of code can be any text. A known build or test
 * tool keeps its script name, its flags, and arguments that name a file, a
 * package or a number. Any other program, shells included, keeps only its
 * name. Everything left out shows as `…`, and what this parser does not
 * understand ends the text.
 */
import { redactSecrets } from "@orkestrator/protocol/secret-redaction";
import { UNKNOWN, WORK_HISTORY_LIMITS } from "@orkestrator/protocol/work-history";

const INPUT_LIMIT = 4_096;
const OMITTED = "…";

/** Tools whose arguments say what was tested or built. */
const TOOLS = new Set(
  (
    "ant biome bun bundle cargo cd cmake composer ctest cypress deno dotnet eslint go gradle gradlew " +
    "jest just make mise mocha mvn mvnw mypy ninja node nox npm oxfmt oxlint php phpunit playwright " +
    "pnpm poetry prettier pytest rake rspec ruby ruff rustc swift task tox tsc tsgo turbo uv vite " +
    "vitest xcodebuild yarn"
  ).split(" "),
);
/** Tools that also run a program given as an argument. */
const INTERPRETERS = /^(?:bun|deno|node|php|python[\d.]*|ruby)$/;
const PYTHON = /^python[\d.]*$/;
const SHELLS = /^(?:ba|da|k|z|fi)?sh$/;
/** Programs that only run the command after them. */
const WRAPPERS = new Set(["bunx", "command", "env", "exec", "nohup", "npx", "time", "timeout"]);
/** First words after which the next word is the name of a script or a test filter. */
const VERBS = new Set(["check", "exec", "run", "run-script", "task", "test", "x"]);
/** Flags whose value names a package, a directory or a format. */
const NAMING_FLAGS = new Set(
  (
    "--config --coverage-reporter --cwd --filter --format --name --package --prefix --preload " +
    "--project --reporter --shard --target --workspace -run"
  ).split(" "),
);
/** Flags that take no value, so the word after them is an argument of its own. */
const SWITCHES = new Set("--bail --ci --if-present --only-failures --silent --yes".split(" "));
const INLINE_CODE = /^(?:-[a-z]*[cepr]|--?(?:eval|print)\b|eval$)/i;

const NUMBER = /^\d{1,9}(?:\.\d{1,3})?(?:ms|s|m|%)?$/;
const NAME = /^@?[\p{L}\p{N}_][\p{L}\p{N}_.:/@-]{0,99}$/u;
const PATH = /^(?:\.{1,2}|[\p{L}\p{N}_.@/*[\]-]*(?:\/|\.[a-z]{1,6})[\p{L}\p{N}_.@/*[\]:-]*)$/u;
/** A path that says it is one, even where a flag's value could stand. */
const PLAIN_PATH = /^\.{0,2}\/|\.[a-z]{1,6}$/;
const LONG_FLAG = /^--[a-z][a-z0-9-]{0,39}$/i;
const SHORT_FLAG = /^-(?:[a-z]{1,4}|[a-z]\d{1,4})$/i;
const SECRET_NAME = /token|secret|pass|credential|key|auth|header/i;
/** A long run of mixed letters and digits is a key or an id, never a name worth keeping. */
const OPAQUE_RUN = /(?=[A-Za-z]*\d)[A-Za-z\d]{20,}/;

const plain = (pattern: RegExp, word: string) =>
  word.length <= 200 && pattern.test(word) && !word.includes("://") && !OPAQUE_RUN.test(word);

type Token = { word: string } | { operator: string };

/**
 * Splits a line into words and the operators between commands. `complete` is
 * false when it stopped early: at a substitution, a redirection, a group, an
 * escape or a quote without an end, all of which can carry code or input.
 */
function tokens(line: string): { tokens: Token[]; complete: boolean } {
  const found: Token[] = [];
  const next =
    /\s*(?:(&&|\|\||\|&|[;|&])|((?:"[^"\\`$]*"|'[^']*'|[^\s"'\\`<>(){};|&#]|(?<=\S)#)+))/y;
  let at = 0;
  while (line.slice(at).trim()) {
    next.lastIndex = at;
    const match = next.exec(line);
    if (!match) {
      // What runs into the part not understood is part of it: `a$(b)`, `2>&1`.
      const last = found.at(-1);
      if (last && "word" in last && /\S/.test(line[at]!)) found.pop();
      return { tokens: found, complete: false };
    }
    at = next.lastIndex;
    if (match[1]) found.push({ operator: match[1] });
    else found.push({ word: match[2]!.replace(/"([^"]*)"|'([^']*)'/g, "$1$2") });
  }
  return { tokens: found, complete: true };
}

const programName = (word: string) =>
  word
    .replace(/^.*[/\\]/, "")
    .replace(/\.(?:exe|cmd)$/i, "")
    .toLowerCase();
const isTool = (name: string) => TOOLS.has(name) || INTERPRETERS.test(name);

/** The words of one command as kept; `stop` when the rest of the line is not to be trusted. */
function keptWords(words: readonly string[]): { kept: string[]; stop: boolean } {
  const kept: string[] = [];
  let index = 0;
  const assignment = () => {
    const name = /^([A-Za-z_]\w{0,63})=/.exec(words[index] ?? "")?.[1];
    if (name === undefined) return false;
    kept.push(`${name}=${OMITTED}`);
    index += 1;
    return true;
  };
  while (assignment());
  while (index < words.length && WRAPPERS.has(programName(words[index]!))) {
    kept.push(programName(words[index]!));
    index += 1;
    while (assignment());
    if (NUMBER.test(words[index] ?? "")) kept.push(words[index++]!);
  }
  const program = words[index];
  if (program === undefined) return { kept, stop: false };
  index += 1;
  const name = programName(program);
  kept.push(plain(NAME, program) || plain(PATH, program) ? program : OMITTED);
  if (SHELLS.test(name)) {
    const script = words[index];
    if (script !== undefined && script.endsWith(".sh") && plain(PATH, script)) {
      kept.push(script);
      index += 1;
    }
  }
  if (!isTool(name)) {
    if (index < words.length) kept.push(OMITTED);
    return { kept, stop: false };
  }

  let positional = 0;
  let verb = false;
  /** The flag before this word, whose value the word may be. */
  let flag: string | undefined;
  for (; index < words.length; index += 1) {
    const word = words[index]!;
    if (INTERPRETERS.test(name) && INLINE_CODE.test(word)) {
      const [label] = word.split("=", 1);
      if (word.startsWith("--") && label !== word) kept.push(`${label}=${OMITTED}`);
      else if (word.startsWith("--") || word.length === 2 || word === "eval")
        kept.push(word, OMITTED);
      else kept.push(OMITTED);
      return { kept, stop: true };
    }
    if (word === "--") {
      kept.push(word);
      flag = undefined;
      const following = words[index + 1];
      if (following === undefined || following.startsWith("-")) continue;
      // A task runner passes this on: another command, or files for the task.
      if (plain(PATH, following) && !isTool(programName(following))) continue;
      const nested = keptWords(words.slice(index + 1));
      return { kept: [...kept, ...nested.kept], stop: nested.stop };
    }
    if (word.startsWith("-")) {
      const equals = word.indexOf("=");
      const label = equals < 0 ? word : word.slice(0, equals);
      if (!LONG_FLAG.test(label) && !SHORT_FLAG.test(label)) {
        kept.push(OMITTED);
        flag = OMITTED;
      } else if (equals < 0) {
        kept.push(word);
        flag = SWITCHES.has(word) || /\d$/.test(word) ? undefined : word;
      } else {
        const value = word.slice(equals + 1);
        const safe =
          !SECRET_NAME.test(label) &&
          (NUMBER.test(value) ||
            value === "true" ||
            value === "false" ||
            (NAMING_FLAGS.has(label) && plain(NAME, value)));
        kept.push(`${label}=${safe ? value : OMITTED}`);
        flag = undefined;
      }
      continue;
    }
    const after = flag;
    flag = undefined;
    if (after !== undefined) {
      const safe =
        !SECRET_NAME.test(after) &&
        (NAMING_FLAGS.has(after) || (after === "-m" && PYTHON.test(name))
          ? plain(NAME, word) || plain(PATH, word)
          : NUMBER.test(word) || (PLAIN_PATH.test(word) && plain(PATH, word)));
      kept.push(safe ? word : OMITTED);
      continue;
    }
    positional += 1;
    const named = positional === 1 || (positional === 2 && verb);
    if (positional === 1) verb = VERBS.has(word);
    kept.push((named && plain(NAME, word)) || plain(PATH, word) ? word : OMITTED);
  }
  return { kept, stop: false };
}

/** The first line of a command, reduced to what is safe to keep for months. */
export function safeCommand(value: unknown): string {
  if (typeof value !== "string") return UNKNOWN;
  const text = value.slice(0, INPUT_LIMIT).trim();
  const [first = ""] = text.split(/\r?\n/, 1);
  if (!first) return UNKNOWN;
  const parsed = tokens(first);
  const kept: string[] = [];
  let words: string[] = [];
  let cut = !parsed.complete || first.length < text.length || value.trim().length > text.length;
  let stopped = false;
  const command = () => {
    const result = keptWords(words);
    words = [];
    kept.push(...result.kept);
    stopped = result.stop;
  };
  for (const token of parsed.tokens) {
    if ("word" in token) {
      words.push(token.word);
      continue;
    }
    command();
    if (stopped) break;
    kept.push(token.operator);
  }
  if (!stopped) command();
  if (stopped) cut = false;
  if (cut) kept.push(OMITTED);
  const line = redactSecrets(
    kept.filter((word, index) => word !== OMITTED || kept[index - 1] !== OMITTED).join(" "),
  );
  if (!line) return UNKNOWN;
  return line.length <= WORK_HISTORY_LIMITS.command
    ? line
    : `${line.slice(0, WORK_HISTORY_LIMITS.command - 1)}${OMITTED}`;
}
