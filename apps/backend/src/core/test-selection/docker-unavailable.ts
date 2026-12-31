import type { createOutputReader } from "./command-output.js";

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
export function createDockerUnavailableScanner(
  createReader: typeof createOutputReader,
): DockerUnavailableScanner {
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
  const reachedDocker =
    /\bError response from daemon\b|^#[1-9]\d* |^Step \d+\/\d+ : |^Unable to find image '[^']*' locally$/;
  // Words before a message that make it the value of a failed check, not a task's name.
  const blames = /\b(?:fail(?:s|ed|ing|ures?)?|assert\w*|expected|received|actual|got|not ok)\b/i;
  let failed = false;
  let reached = false;
  /** When the newest line that counts arrived. */
  let newest = 0;
  /** The cause named by the message nothing has followed yet. */
  let last: string | null = null;
  /** The cause that is known to have ended the program that printed it. */
  let ended: string | null = null;
  /** Whether the newest line is a task runner's that its program failed. */
  let closed = false;

  const reader = createReader((line, at) => {
    // A line that waited for its end cannot follow what the other stream said
    // since. It can still say that something failed.
    const late = at < newest;
    if (line.kind === "failed") {
      failed = true;
      return;
    }
    if (line.kind === "ended") {
      if (late) return;
      newest = at;
      ended ??= last;
      last = null;
      closed = true;
      return;
    }
    const { text, body, task } = line;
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
    failed ||= reader.saysFailure(text, body);
    if (reachedDocker.test(body)) reached = true;
  });

  return {
    push: (stream, chunk) => reader.push(stream, chunk),
    finish() {
      reader.end();
      const cause = last || closed ? (ended ?? last) : null;
      return cause && !failed && !reached
        ? "Docker cannot be used on this machine: " + cause + "."
        : null;
    },
  };
}
