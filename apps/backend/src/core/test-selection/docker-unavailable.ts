/**
 * Tells a command that ended because this machine does not let it use Docker
 * from one the change broke. `createDockerUnavailableScanner` is embedded in
 * the detached worker via toString(), so it must stay self-contained.
 */

/** How the worker words it, for readers that tell a machine problem from a failure. */
export const DOCKER_UNAVAILABLE_LIMITATION = /^Docker cannot be used on this machine: [^.]+\./;

export interface DockerUnavailableScanner {
  /** Feeds one chunk of stream `stream` (0 stdout, 1 stderr). */
  push(stream: number, chunk: Uint8Array): void;
  /** The limitation of a command that failed, or null when Docker does not explain it. */
  finish(): string | null;
}

/**
 * Reads what a command prints. Docker explains its failure only when all of
 * this holds, because a test may print Docker's message and fail for another
 * reason:
 *
 * - a line is Docker's own message that it could not connect;
 * - that message ended the program that printed it: nothing follows it, or the
 *   task runner's line that the program failed does. The runner's callers may
 *   print more after that, such as their clean-up, but then the output has to
 *   end with a task runner's line again. Otherwise another program went on;
 * - no line of the whole output says that a test or a check failed;
 * - no line shows that Docker answered.
 *
 * In doubt it says nothing, and Fix looks at the failure.
 */
export function createDockerUnavailableScanner(): DockerUnavailableScanner {
  // Enough to tell any of these lines apart, and short enough to stay cheap.
  const MAX_LINE = 1_024;
  const decoders = [new TextDecoder(), new TextDecoder()];
  const partial = ["", ""];
  // Counts the chunks, and says for each stream which one last added text to
  // `partial`. A line without its end waits there while the other stream goes on.
  let clock = 0;
  const arrived = [0, 0];
  // Docker names a missing socket since 29. Older versions word it as a
  // service that is not running, so that reason leaves room for both.
  const messages: Array<[RegExp, string]> = [
    [
      /^(?:Got )?permission denied while trying to connect to the docker (?:API|daemon socket) at \S/i,
      "this user has no permission to connect to it",
    ],
    [
      /^failed to connect to the docker API at \S.*: connect: no such file or directory\.?$/i,
      "its socket does not exist",
    ],
    [
      /^Cannot connect to the Docker daemon at \S.* Is the docker daemon running\?\.?$/i,
      "its service is not running or cannot be reached",
    ],
  ];
  // What the Docker CLI itself adds below its message.
  const dockerHint =
    /^(?:See 'docker [^']*--help'\.|Run 'docker [^']*--help' for more information|errors pretty printing info)$/;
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
    /^npm notice\b|^info Visit https:\/\/yarnpkg\.com\/|^\s?WARN\s+Local package\.json exists\b|^g?make(?:\[\d+\])?: (?:Leaving directory |Target .* not remade because of errors|\*\*\* Waiting for unfinished jobs)/;
  const reachedDocker =
    /\bError response from daemon\b|^#[1-9]\d* |^Step \d+\/\d+ : |^Unable to find image '[^']*' locally$/;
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
  // Words before a message that make it the value of a failed check, not a task's name.
  const blames = /\b(?:fail(?:s|ed|ing|ures?)?|assert\w*|expected|received|actual|got|not ok)\b/i;
  let failed = false;
  let reached = false;
  let npmScript = false;
  /** When the newest line that counts arrived. */
  let newest = 0;
  /** The cause named by the message nothing has followed yet. */
  let last: string | null = null;
  /** The cause that is known to have ended the program that printed it. */
  let ended: string | null = null;
  /** Whether the newest line is a task runner's that its program failed. */
  let closed = false;

  const line = (raw: string, at: number) => {
    const text = raw.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "").trimEnd();
    if (!text || runnerNote.test(text)) return;
    // A line that waited for its end cannot follow what the other stream said
    // since. It can still say that something failed.
    const late = at < newest;
    let runnerFailed = programFailed.test(text);
    if (npmLine.test(text)) {
      if (npmFailed.test(text)) {
        failed = true;
        return;
      }
      if (!npmScriptFailed.test(text)) {
        // The details of a script that failed, or an error of npm's own.
        failed ||= !npmScript;
        return;
      }
      npmScript = true;
      runnerFailed = true;
    }
    if (runnerFailed) {
      if (late) return;
      newest = at;
      ended ??= last;
      last = null;
      closed = true;
      return;
    }
    // Task runners name the task before each line; Docker and its callers "ERROR: ".
    const body = text.replace(/^(?:\[[^\]\s]+\] |@?[\w./-]+:[\w:-]+: |[\w@./-]+ [\w:.-]+: )/, "");
    const task = text.slice(0, text.length - body.length);
    // Compose names the image it needed before the message.
    const said = (blames.test(task) ? [text] : [text, body]).map((one) =>
      one.replace(/^(?:(?:error|docker): |unable to get image '[^']*': )+/i, ""),
    );
    const message = messages.find(([pattern]) => said.some((one) => pattern.test(one)));
    if (message) {
      if (late) return;
      newest = at;
      last = message[1];
      closed = false;
      return;
    }
    if (last && dockerHint.test(body)) return;
    if (!late) {
      newest = at;
      last = null;
      closed = false;
    }
    failed ||=
      mayBeFailure.test(text) &&
      [text, body].some((one) => {
        const counted = one.replace(zeroCounts, "");
        return failures.some((pattern) => pattern.test(counted));
      });
    if (reachedDocker.test(body)) reached = true;
  };

  return {
    push(stream, chunk) {
      clock += 1;
      const pieces = decoders[stream]!.decode(chunk, { stream: true }).split("\n");
      pieces.forEach((piece, index) => {
        if (index > 0) {
          line(partial[stream]!, arrived[stream]!);
          partial[stream] = "";
        }
        // A line break alone ends the line but adds nothing to it.
        if (piece.trim()) arrived[stream] = clock;
        // The start of a line says what it is.
        partial[stream] = (partial[stream]! + piece).slice(0, MAX_LINE);
      });
    },
    finish() {
      for (const stream of arrived[0]! <= arrived[1]! ? [0, 1] : [1, 0]) {
        line(partial[stream]! + decoders[stream]!.decode(), arrived[stream]!);
        partial[stream] = "";
      }
      const cause = last || closed ? (ended ?? last) : null;
      return cause && !failed && !reached
        ? "Docker cannot be used on this machine: " + cause + "."
        : null;
    },
  };
}
