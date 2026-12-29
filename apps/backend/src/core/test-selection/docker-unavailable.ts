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
 *   task runner's line that the program failed does. What the runner's callers
 *   print after that, such as their clean-up, does not matter;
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
  // How mise, make, npm, Yarn, pnpm and Bun say that the program they ran failed.
  // "Failed" alone, as `pnpm -r` prints it, could be a test's own result.
  const programFailed =
    /^\[[^\]\s]+\] ERROR task failed$|^g?make(?:\[\d+\])?: \*\*\* .*\bError \d+$|^npm (?:ERR!|error)(?: |$)|^error Command failed with exit code \d+\.$|^\s?ELIFECYCLE\s+Command failed\b|^error: script "[^"]+" exited with code \d+$|^\S+ [\w:.-]+: Exited with code \d+$/;
  const reachedDocker =
    /\bError response from daemon\b|^#[1-9]\d* |^Step \d+\/\d+ : |^Unable to find image '[^']*' locally$/;
  const mayBeFailure =
    /fail|not ok|error|problem|assert|expected|received|actual|panic|traceback|[✗✘✖×❌]/i;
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
  ];
  let failed = false;
  let reached = false;
  /** The cause named by the message nothing has followed yet. */
  let last: string | null = null;
  /** The cause that is known to have ended the program that printed it. */
  let ended: string | null = null;

  const line = (raw: string) => {
    const text = raw.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "").trimEnd();
    if (!text) return;
    if (programFailed.test(text)) {
      ended ??= last;
      return;
    }
    // Task runners name the task before each line; Docker and its callers "ERROR: ".
    const body = text.replace(/^(?:\[[^\]\s]+\] |@?[\w./-]+:[\w:-]+: |[\w@./-]+ [\w:.-]+: )/, "");
    const said = [text, body].map((one) => one.replace(/^(?:(?:error|docker): )+/i, ""));
    const message = messages.find(([pattern]) => said.some((one) => pattern.test(one)));
    if (message) {
      last = message[1];
      return;
    }
    if (last && dockerHint.test(body)) return;
    last = null;
    failed ||=
      mayBeFailure.test(text) &&
      failures.some((pattern) => pattern.test(text) || pattern.test(body));
    if (reachedDocker.test(body)) reached = true;
  };

  return {
    push(stream, chunk) {
      const lines = (partial[stream] + decoders[stream]!.decode(chunk, { stream: true })).split(
        "\n",
      );
      // The start of a line says what it is.
      partial[stream] = lines.pop()!.slice(0, MAX_LINE);
      for (const text of lines) line(text.slice(0, MAX_LINE));
    },
    finish() {
      partial.forEach((rest, stream) => line(rest + decoders[stream]!.decode()));
      partial[0] = partial[1] = "";
      const cause = ended ?? last;
      return cause && !failed && !reached
        ? "Docker cannot be used on this machine: " + cause + "."
        : null;
    },
  };
}
