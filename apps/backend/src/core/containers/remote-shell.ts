import { runCommand } from "../shell.js";
import { assertContainerNotDraining } from "./readiness.js";
import {
  containerRemoteShellRunArgs,
  containerRemoteShellStopArgs,
} from "./remote-shell-supervisor.js";
import { CONTAINER_ROOT_USER_ARGS } from "./scripts.js";
import { CONTAINER_TERMINAL_CLOSE_TIMEOUT_MS } from "./terminal-shell.js";

/**
 * The container side of a remote agent shell (`nodes/remote-shell-process.ts`).
 *
 * A closed terminal is best effort; a revoked remote shell has to be known to
 * have stopped. So it runs, as `node`, under a root supervisor that keeps hold
 * of everything it starts (`remote-shell-supervisor.ts`). The launch prints a
 * ready line once that supervisor is in place, so a failed `docker exec` never
 * counts as an open shell, and the stop's exit status says whether anything
 * is left.
 */
export interface ContainerRemoteShell {
  containerId: string;
  token: string;
}

/** `node` in every image: the account a remote shell runs as. */
const SHELL_UID = "1000";

/** Printed by the launch below when the shell is about to start. */
export function containerRemoteShellReadyLine(token: string): string {
  return `orkestrator-remote-shell-ready ${token}`;
}

/** `docker` arguments that start one remote shell on a terminal. */
export function containerRemoteShellArgs(shell: ContainerRemoteShell): string[] {
  return [
    "exec",
    "-it",
    ...CONTAINER_ROOT_USER_ARGS,
    "--workdir",
    "/",
    "--env",
    "HISTFILE=/dev/null",
    shell.containerId,
    ...containerRemoteShellRunArgs(shell.token, SHELL_UID),
  ];
}

/**
 * Ends a remote shell and everything it started. Resolves true only on proof:
 * its supervisor has nothing left, it never started and no longer can, or the
 * container itself is gone. `started` says the ready line was seen.
 */
export async function stopContainerRemoteShell(
  shell: ContainerRemoteShell,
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
        ...CONTAINER_ROOT_USER_ARGS,
        "--workdir",
        "/",
        shell.containerId,
        ...containerRemoteShellStopArgs(shell.token, SHELL_UID),
      ],
      { timeoutMs: CONTAINER_TERMINAL_CLOSE_TIMEOUT_MS },
    );
    return true;
  } catch (error) {
    if (!(error instanceof Error)) return false;
    // The image has no Perl, so the launch, which needs it too, never ran.
    if (!started && "exitCode" in error && (error.exitCode === 126 || error.exitCode === 127))
      return true;
    return /No such container|container \S+ is not running/i.test(error.message);
  }
}
