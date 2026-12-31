/**
 * Reads the output of a command line by line, for the scanners that say why it
 * ended: `docker-unavailable.ts` and `review/validation-stopped-by.ts`. `createOutputReader` is
 * embedded in the detached worker via toString(), so it must stay
 * self-contained.
 */

/**
 * - `text`: something a program printed. `body` is the line without the name a
 *   task runner puts before it, and `task` is that name.
 * - `ended`: a task runner's line that the program it ran failed.
 * - `failed`: an error of npm's own, which no program before it explains.
 */
export type OutputLine =
  | { kind: "text"; text: string; body: string; task: string }
  | { kind: "ended"; text: string }
  | { kind: "failed"; text: string };

export interface OutputReader {
  /** Feeds one chunk of stream `stream` (0 stdout, 1 stderr). */
  push(stream: number, chunk: Uint8Array): void;
  /** Reads what still waits for its line break. */
  end(): void;
  /** Whether a line says that a test or a check failed, or that a program crashed. */
  saysFailure(...lines: string[]): boolean;
}

/**
 * Calls `read` with each line that says something, and with the time its newest
 * text arrived. A line that waited for its end has an older time than what the
 * other stream said since, so it does not follow that. `stream` is the one it is of.
 */
export function createOutputReader(
  read: (line: OutputLine, at: number, stream: number) => void,
): OutputReader {
  // Enough to tell any of these lines apart, and short enough to stay cheap.
  const MAX_LINE = 1_024;
  const decoders = [new TextDecoder(), new TextDecoder()];
  const partial = ["", ""];
  // Counts the chunks, and says for each stream which one last added text to
  // `partial`. A line without its end waits there while the other stream goes on.
  let clock = 0;
  const arrived = [0, 0];
  // How mise, make, Yarn, pnpm and Bun say that the program they ran failed.
  // "Failed" alone, as `pnpm -r` prints it, could be a test's own result.
  const programFailed =
    /^\[[^\]\s]+\] ERROR task failed$|^g?make(?:\[\d+\])?: \*\*\* .*\bError \d+$|^error Command failed with exit code \d+\.$|^\s?ELIFECYCLE\s+Command failed\b|^error: script "[^"]+" exited with code \d+$|^\S+ [\w:.-]+: Exited with code \d+$/;
  // npm starts every line of an error with this, also when no script failed: a
  // lock file out of step, a script that does not exist, a package whose install
  // failed. Only the lines that name a script's end speak for the program before.
  const npmLine = /^npm (?:ERR!|error)(?: |$)/;
  const npmScriptFailed =
    /^npm \S+ (?:Lifecycle script\b|code (?:\d+|ELIFECYCLE)\b|command failed\b|Test failed\b)/i;
  const npmFailed =
    /^npm \S+ (?:code E(?!LIFECYCLE\b)[A-Z]|missing script:|command git |path .*[\\/]node_modules[\\/])/i;
  // What runners add around such a line. It says nothing about any program.
  const runnerNote =
    /^npm notice\b|^Finished in (?:\d+[hm] ?)*[\d.]+(?:n|µ|m)?s$|^info Visit https:\/\/yarnpkg\.com\/|^\s?WARN\s+Local package\.json exists\b|^g?make(?:\[\d+\])?: (?:Leaving directory |Target .* not remade because of errors|\*\*\* Waiting for unfinished jobs)/;
  const mayBeFailure =
    /fail|not ok|error|exception|problem|assert|expected|received|actual|panic|traceback|uncaught|unhandled|cannot find|not found|segmentation|core dumped|^\s+at |[✗✘✖×❌]/i;
  // "Failures: 0" and "0 failed" are no failure, whatever else the line counts.
  const zeroCounts =
    /(?<![\d.])\b(?:0|no)(?:\s*(?:\/|of|out of)\s*\d+)?\s+(?:(?:tests?|specs?|suites?|checks?|examples?|files?)\s+)?(?:fail(?:ed|ing|ures?)?|errors?|problems?)\b|\b(?:fail(?:ed|ing|ures?)?|errors?|problems?)(?:\s+(?:tests?|specs?|suites?|checks?|examples?|files?))?\s*[:=]\s*0(?=\s*(?:[,;)\]|]|\.(?!\d)|$|\w+\s*[:=]))/gi;
  const failures = [
    /^\s*(?:\(fail\)|not ok\b|--- FAIL\b|FAIL(?:ED|URE|URES)?\b|[✗✘✖×❌])/,
    /\b[1-9]\d*\s+(?:[a-z]+\s+)?(?:fail(?:ed|ing|ures?)?|errors?|problems?)\b/i,
    /\b(?:fail(?:ed|ures?)?|errors?)\s*[:=]\s*[1-9]/i,
    /\b(?:tests?|specs?|suites?|checks?|examples?)\b.*\bfail(?:ed|ures?|s)?\b/i,
    /\bfail(?:ed|ing|ures?)?\b.*\b(?:tests?|specs?|suites?|checks?|examples?)\b/i,
    /assertion|\bassert\b/i,
    /\bexpected\b.*\b(?:received|got|but|to|actual)\b|^\s*(?:Expected|Received|Actual)\b.*:/i,
    /\berror (?:TS|CS)\d+|\berror\[\w+\]|:\d+(?::\d+)?: (?:fatal )?error\b/,
    /^\s*panic: |\bpanicked at\b|^\s*Traceback \(most recent call last\)/,
    // A program that crashed: the error by its class name, and its stack.
    /^\s*(?:[\w$]+\.)*[\w$]*(?:Error|Exception)(?: \[[^\]]+\])?:|^\s*Exception in thread\b/,
    /\buncaught\b|\bunhandled\b.*\b(?:rejection|exception|error)\b/i,
    /\bcannot find (?:module|package)\b|\bmodule not found\b/i,
    /^\s+at .*:\d+:\d+\)?$|\bsegmentation fault\b|\bcore dumped\b/i,
  ];
  let npmScript = false;

  const line = (raw: string, at: number, stream: number) => {
    const text = raw.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "").trimEnd();
    if (!text || runnerNote.test(text)) return;
    let runnerFailed = programFailed.test(text);
    if (npmLine.test(text)) {
      if (npmFailed.test(text)) {
        read({ kind: "failed", text }, at, stream);
        return;
      }
      if (!npmScriptFailed.test(text)) {
        // The details of a script that failed, or an error of npm's own.
        if (!npmScript) read({ kind: "failed", text }, at, stream);
        return;
      }
      npmScript = true;
      runnerFailed = true;
    }
    if (runnerFailed) {
      read({ kind: "ended", text }, at, stream);
      return;
    }
    // Task runners name the task before each line; Docker and its callers "ERROR: ".
    const body = text.replace(/^(?:\[[^\]\s]+\] |@?[\w./-]+:[\w:-]+: |[\w@./-]+ [\w:.-]+: )/, "");
    read({ kind: "text", text, body, task: text.slice(0, text.length - body.length) }, at, stream);
  };

  return {
    push(stream, chunk) {
      clock += 1;
      const pieces = decoders[stream]!.decode(chunk, { stream: true }).split("\n");
      pieces.forEach((piece, index) => {
        if (index > 0) {
          line(partial[stream]!, arrived[stream]!, stream);
          partial[stream] = "";
        }
        // A line break alone ends the line but adds nothing to it.
        if (piece.trim()) arrived[stream] = clock;
        // The start of a line says what it is.
        partial[stream] = (partial[stream]! + piece).slice(0, MAX_LINE);
      });
    },
    end() {
      for (const stream of arrived[0]! <= arrived[1]! ? [0, 1] : [1, 0]) {
        line(partial[stream]! + decoders[stream]!.decode(), arrived[stream]!, stream);
        partial[stream] = "";
      }
    },
    saysFailure(...lines) {
      return lines.some((one) => {
        if (!mayBeFailure.test(one)) return false;
        const counted = one.replace(zeroCounts, "");
        return failures.some((pattern) => pattern.test(counted));
      });
    },
  };
}
