import { runCommand } from "../shell.js";
import { assertContainerNotDraining } from "./readiness.js";
import {
  CONTAINER_TERMINAL_PID_DIR_PREFIX,
  CONTAINER_TERMINAL_PID_RECORD_COMMAND,
  CONTAINER_TERMINAL_SESSION_ENV,
  containerTerminalUserArgs,
} from "./scripts.js";
import {
  CONTAINER_TERMINAL_CLOSE_TIMEOUT_MS,
  type ContainerTerminalShell,
} from "./terminal-shell.js";

/**
 * The container side of a remote agent shell (`nodes/remote-shell-process.ts`).
 *
 * A closed terminal is best effort; a revoked remote shell has to be known to
 * have stopped. Two things differ from `terminal-shell.ts`:
 *
 * - The launch prints a ready line once its PID is recorded, so a failed
 *   `docker exec` never counts as an open shell.
 * - The stop first leaves a `<token>.closed` fence and then ends every process
 *   that carries the token. A shell starting later finds the fence and exits,
 *   so either order of start and stop leaves nothing running. The exit status
 *   says whether anything is left.
 */

/** Printed by the launch below when the shell is about to start. */
export function containerRemoteShellReadyLine(token: string): string {
  return `orkestrator-remote-shell-ready ${token}`;
}

export const CONTAINER_REMOTE_SHELL_COMMAND = [
  CONTAINER_TERMINAL_PID_RECORD_COMMAND,
  `if [ -e "${CONTAINER_TERMINAL_PID_DIR_PREFIX}$(id -u)/$${CONTAINER_TERMINAL_SESSION_ENV}.closed" ]; then exit 1; fi`,
  `printf "orkestrator-remote-shell-ready %s\\n" "$${CONTAINER_TERMINAL_SESSION_ENV}"`,
  "exec /bin/bash --noprofile --norc -i",
].join("\n");

/** The fence could not be written: proof only for a shell that already started. */
const STOPPED_WITHOUT_FENCE = 3;

export const CONTAINER_REMOTE_SHELL_STOP_SCRIPT = [
  'token="$1"',
  'case "$token" in ""|*[!0-9a-f-]*) exit 2 ;; esac',
  `marker="${CONTAINER_TERMINAL_SESSION_ENV}=$token"`,
  `dir="${CONTAINER_TERMINAL_PID_DIR_PREFIX}$(id -u)"`,
  `result=${STOPPED_WITHOUT_FENCE}`,
  'mkdir -p -m 700 "$dir" 2>/dev/null',
  'if [ -d "$dir" ] && [ ! -L "$dir" ] && [ -O "$dir" ]; then',
  '  : > "$dir/$token.closed" && result=0',
  '  rm -f "$dir/$token.pid"',
  '  find "$dir" -name "*.closed" -mmin +60 -exec rm -f {} + 2>/dev/null',
  "fi",
  "signal_marked() {",
  "  left=1",
  "  for environ in /proc/[0-9]*/environ; do",
  '    candidate="${environ#/proc/}"',
  '    candidate="${candidate%/environ}"',
  '    [ "$candidate" = "$$" ] && continue',
  '    grep -qzxF "$marker" "$environ" 2>/dev/null || continue',
  "    left=0",
  '    kill -s "$1" "$candidate" 2>/dev/null',
  "  done",
  '  return "$left"',
  "}",
  "attempt=0",
  "signal=HUP",
  'while signal_marked "$signal"; do',
  "  attempt=$((attempt + 1))",
  '  [ "$attempt" -ge 30 ] && exit 1',
  '  [ "$attempt" -ge 10 ] && signal=KILL',
  "  sleep 0.1",
  "done",
  'exit "$result"',
].join("\n");

/**
 * Ends a remote shell and everything carrying its token. Resolves true only
 * on proof: the script found nothing left, or the container itself is gone.
 * `started` says the ready line was seen.
 */
export async function stopContainerRemoteShell(
  shell: ContainerTerminalShell,
  started: boolean,
  execute: typeof runCommand = runCommand,
): Promise<boolean> {
  try {
    // An explicit stop is draining this container: no new exec. The caller
    // retries, and finds it stopped.
    assertContainerNotDraining(shell.containerId);
    await execute(
      "docker",
      [
        "exec",
        ...containerTerminalUserArgs(shell.user),
        shell.containerId,
        "sh",
        "-c",
        CONTAINER_REMOTE_SHELL_STOP_SCRIPT,
        "orkestrator-remote-shell-stop",
        shell.token,
      ],
      { timeoutMs: CONTAINER_TERMINAL_CLOSE_TIMEOUT_MS },
    );
    return true;
  } catch (error) {
    if (!(error instanceof Error)) return false;
    if ("exitCode" in error && error.exitCode === STOPPED_WITHOUT_FENCE) return started;
    return /No such container|container \S+ is not running/i.test(error.message);
  }
}
