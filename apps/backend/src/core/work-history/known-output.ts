/**
 * Which lines of a command's output may be kept once its environment is gone.
 *
 * Like `safe-command.ts` it works from what is known to be harmless, not from
 * what looks like code or a prompt: a program may print any text. Kept are the
 * lines test runners, compilers and formatters are known to print for a result
 * or an error. Every other line shows as `…`, and so do the source lines, diffs
 * and listings those tools print around a failure, whatever they look like. To
 * keep more of a tool's output, add the shape of its lines here.
 */
import { safeCommand } from "./safe-command.js";

const OMITTED = "…";
/**
 * A message can quote what a test was given, so only its start is kept. It
 * also bounds the work of the patterns below.
 */
const LINE_LIMIT = 400;

/** What a runner prints of its results. These lines also end a printed prompt. */
const RESULTS: readonly RegExp[] = [
  // Bun, Vitest, Jest, Playwright, Mocha and Node.
  /^\s*\((?:pass|fail|skip|todo)\) \S/,
  /^\s*[✓✔√✗✘✕✖×] ?\S/,
  /^\s*(?:PASS|FAIL)\s+\S+\.\w+(?:\s|$)/,
  /^\s*(?:Test Suites|Tests|Test Files|Snapshots|Time|Start at|Duration|Type Errors|Errors):?\s+\d/,
  /^\s*\d+ (?:pass|fail|skip|todo|passed|failed|skipped|flaky|interrupted|did not run|passing|failing|pending)(?: \([\d.]+\w+\))?$/,
  /^(?:#|ℹ) (?:tests|suites|pass|fail|cancelled|skipped|todo|duration_ms) \d/,
  /^\s*(?:not )?ok \d+\b/,
  // cargo test, cargo-nextest and unittest.
  /^.{1,300} \.\.\. (?:ok|FAIL(?:ED)?|ERROR|ignored|skipped|expected failure|unexpected success)\b/,
  /^test result: (?:ok|FAILED)\. \d/,
  /^running \d+ tests?$/,
  /^\s*(?:PASS|FAIL|SKIP|SLOW|TIMEOUT|SIG[A-Z]+)\s+\[[\s>]*\d/,
  /^\s*Summary \[\s*[\d.]+s\]/,
  /^\s*Starting \d+ tests? across /,
  /^Ran \d+ tests?\b/,
  /^(?:OK|FAILED|NO TESTS RAN)(?: \([^()]*\))?$/,
  // pytest.
  /^={3,}.*={3,}$/,
  /^(?:no tests ran|\d+ [a-z]+(?:, \d+ [a-z]+)*) in [\d.]+s/,
  /^\S+\.py::\S.*\s(?:PASSED|FAILED|SKIPPED|ERROR|XFAIL|XPASS)\b/,
  /^\[gw\d+\] \[\s*\d+%\] /,
  /^(?:FAILED|ERROR|SUBFAILED|SKIPPED|XFAIL|XPASS)(?:\[[^\]]*\])?(?: \[\d+\])? \S+\.py\b/,
  // go test.
  /^\s*--- (?:PASS|FAIL|SKIP): \S+ \([\d.]+s\)$/,
  /^=== (?:RUN|PAUSE|CONT|NAME)\s+\S+$/,
  /^(?:ok|FAIL|\?)\s+\S+\s+(?:[\d.]+s\b|\(cached\)|\[)/,
  /^(?:ok|PASS|FAIL)$/,
  // Maven, .NET, RSpec and CTest.
  /^Tests run: \d+/,
  /^(?:Passed|Failed)!\s+- /,
  /^\d+ examples?, \d+ failures?/,
  /^\d+% tests passed/,
];

/** What tools print of errors and of their own progress. */
const DIAGNOSTICS: readonly RegExp[] = [
  // The message of an error, and the values an assertion compared.
  /^\s*(?:E\s+)?[\w.$]*(?:Error|Exception|Warning|Failure)(?: \[\w+\])?: \S/,
  /^\s*(?:E\s+)?[\w.$]*(?:Error|Exception)$/,
  /^(?:error|warning|fatal|panic|FAIL|ERROR|WARNING)(?:\[[\w:-]+\])?(?: [A-Z]+\d+)?: \S/,
  /^\s*(?:= )?(?:note|help|hint): \S/,
  /^E\s+(?:assert |\+\s+where |DID NOT )/,
  /^\s*(?:Expected|Received|expected|received|actual|left|right)(?: (?:string|pattern|substring|value|length|path|message|type|number of calls))?\s*: /,
  /^\s*[-+] (?:Expected|Received)\s+[-+] \d+$/,
  /^thread '.*' (?:\(\d+\) )?panicked at \S+:\d+:\d+:?$/,
  /^assertion (?:`[^`]*` )?failed\b/,
  /^\s*Timeout:? +\d+ ?ms\b/,
  // Where it happened.
  /^\s*--> \S+:\d+:\d+$/,
  /^\s*[╭,][─-]\[[^\]\s]+\]$/,
  /^\s*\(?(?:file:\/\/)?[\w@~.+/\\:-]+\.\w+:\d+(?::\d+)?\)?:?$/,
  /^\S+\.\w+:\d+(?::\d+)?:? (?:in \S+$|(?:- )?(?:[\w.]*(?:Error|Exception|Warning|Failed)|error|warning|note|fatal error)\b)/,
  /^\S+\(\d+,\d+\): (?:error|warning) \w+: /,
  /^\s+\d+:\d+\s+(?:error|warning)\s/,
  /^\s+\S+_test\.go:\d+: (?:got|want|expected|unexpected)\b/i,
  /^\s+at .{1,400}(?::\d+|<anonymous>|native|unknown)\)?$/,
  /^Traceback \(most recent call last\):$/,
  // The headings and the progress of a run.
  /^\s*[»↓○❯●⎯°±] ?\S/,
  /^(?:failures|successes):$/,
  /^\s+\w+(?:::\w+)+$/,
  /^---- .{1,300} stdout ----$/,
  /^(?:::group::)?\S+\.\w+:$/,
  /^\s*[\w@.+-]*\/[\w@./+-]+\.\w{1,6}$/,
  /^(?:\S+\.py )?[.sFExuX*·°±×]+(?:\s+\[\s*\d+%\])?$/,
  /^[-_=─]{3,}$/,
  /^-{3,} .{1,200} -{3,}$/,
  /^(?:rootdir|configfile|testpaths|plugins|cachedir): \S/,
  /^platform \w+ -- /,
  /^collect(?:ed \d+|ing) /,
  /^Running \d+ tests? using \d+ workers?/,
  /^\s+(?:\d+\) |-\s+\d+ )?(?:\[[\w -]+\] › )?\S+\.\w+:\d+:\d+ › /,
  /^\s*Retry #\d+/,
  /^Ran all test suites/,
  /^\s*RUN\s+v\d/,
  /^bun (?:test|install|run) v\d/,
  /^npm (?:ERR!|error|warn) \S/,
  /^exit status \d+$/,
  /^coverage: [\d.]+%/,
  /^goroutine \d+ \[/,
  /^\s*(?:Compiling|Checking|Fresh|Documenting|Downloaded|Locking|Adding) \S+ v?\d/,
  /^\s*Finished (?:in [\d.]|`|\w+ \[)/,
  /^\s*Running (?:unittests |benches )?\S+\.rs\b/,
  /^\s*Doc-tests \S+$/,
  /^\s*\d[\d,]* (?:tests?|files?|errors?|warnings?|problems?|snapshots?|suites?|checks?|assertions?|expect\(\) calls)\b.{0,120}$/,
  /^Found \d+ (?:errors?|warnings?|problems?)\b/,
  /^Done in [\d.]+/,
  /^Checking formatting/,
  /^All (?:matched files use|checks passed)/,
  /^Would reformat:? \S+$/i,
  /^BUILD (?:SUCCESS(?:FUL)?|FAIL(?:ED|URE))\b/,
  /^> Task :\S+/,
  // A secret was printed here: only the name it had is left.
  /^["']?[\w.-]{1,80}["']?\s*[:=]\s*\[redacted\]$/,
];

/** `[lint] ` of mise and `package:task: ` of Turbo. */
const TASK_PREFIX = /^(?:\[[\w:.@/-]{1,80}\]|@?[\w./-]+:[\w:-]+:) /;
/** What follows is what an agent was told or answered, of any length. */
const PROMPT_LABEL =
  /^[-=#<\s"'`]*(?:(?:system|user|developer|assistant|agent|initial|full|final)[ _-]?)?(?:prompt|instructions?|transcript|completion)(?: \([^)]*\))?[>"'`]*\s*(?:[:=]|[-=#\s]*$)/i;
const CARETS = /^\s*[~^]+\s*$/;

const matches = (shapes: readonly RegExp[], line: string): boolean => {
  if (shapes.some((shape) => shape.test(line))) return true;
  const body = line.replace(TASK_PREFIX, "");
  return body !== line && shapes.some((shape) => shape.test(body));
};

const clipped = (line: string): string =>
  line.length <= LINE_LIMIT
    ? line
    : `${line.slice(0, LINE_LIMIT - 1).replace(/[\uD800-\uDBFF]$/, "")}${OMITTED}`;

/** The lines of `text` that are known results and errors, with `…` for the others. */
export function knownOutput(text: string): string {
  const lines = text.split("\n").map((line) => clipped(line.trimEnd()));
  const kept: string[] = [];
  const omit = () => {
    if (kept.at(-1) !== OMITTED) kept.push(OMITTED);
  };
  /** Inside a diff hunk or a file's formatted lines. */
  let hunk = false;
  /** Inside pytest's listing of the failing function. */
  let listing = false;
  /** After a Python traceback's `File "…", line …`. */
  let frame = false;
  /** Inside a printed prompt or answer. */
  let prompt = false;
  for (const [index, line] of lines.entries()) {
    if (line === "") {
      frame = false;
      if (kept.at(-1) !== OMITTED) kept.push("");
      continue;
    }
    if (PROMPT_LABEL.test(line)) {
      prompt = true;
      omit();
      continue;
    }
    if (prompt) {
      if (!matches(RESULTS, line)) {
        omit();
        continue;
      }
      prompt = false;
    }
    if (/^@@ .*@@|^Diff in |^diff --git /.test(line)) {
      hunk = true;
      // Git repeats the enclosing line of code after the second `@@`.
      kept.push(line.replace(/^(@@ .*?@@).*$/, "$1"));
      continue;
    }
    if (hunk) {
      if (/^[ +\-\\]/.test(line)) {
        omit();
        continue;
      }
      hunk = false;
    }
    if (/^_{3,} .+ _{3,}$/.test(line)) {
      listing = true;
      kept.push(line);
      continue;
    }
    if (listing) {
      if (/^={3,}|^-{3,}/.test(line)) listing = false;
      // pytest marks what went wrong with `E`; the rest is the function itself.
      else if (!/^E\s|^\S+:\d+:/.test(line)) {
        omit();
        continue;
      }
    }
    if (/^\s*File ".+", line \d+/.test(line)) {
      frame = true;
      kept.push(line);
      continue;
    }
    if (frame) {
      if (/^\s{4,}/.test(line)) {
        omit();
        continue;
      }
      frame = false;
    }
    const command = /^((?:\[[\w:.@/-]{1,80}\] )?\$ )(.+)$/.exec(line);
    if (command) {
      kept.push(command[1]! + safeCommand(command[2]));
      continue;
    }
    const source =
      // `12 | code`, `> 12 | code`, `12 │ code`, and the marks below them.
      /^\s*>?\s*\d+\s*[|│┆]|^\s*[|│·]\s/.test(line) ||
      // Node and Python print the line of code above the marks.
      CARETS.test(lines[index + 1] ?? "");
    if (!source && (matches(RESULTS, line) || matches(DIAGNOSTICS, line))) kept.push(line);
    else omit();
  }
  return kept.join("\n");
}
