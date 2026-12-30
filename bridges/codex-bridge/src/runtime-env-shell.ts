/**
 * Runs the shell that reads the managed runtime environment, for a bounded
 * time. The script sources set-up a user can change, so it can wait for a lock
 * or the network for ever, and a prompt waits for the script.
 */
import { randomInt } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { CommandFailedError, runCommand } from "@orkestrator/protocol/node/command-capture";

/**
 * How long one read may take before it is cut off.
 *
 * Chosen from `docker/runtime-env.sh` timed on 2026-12-30 on an 18-core Linux
 * host at load average 175 to 192. One read at a time took 10 to 29 ms at the
 * median and 86 ms at worst; 72 at a time took 276 ms at the median and 694 ms
 * at worst; pinned to one core with 12 busy loops, 600 ms at worst (1,720 reads
 * in all). Five seconds is about seven times the slowest of them, so a slow
 * but healthy read finishes, and it is still a wait a user can sit through.
 */
export const RUNTIME_ENV_READ_TIMEOUT_MS = 5_000;

const MAX_OUTPUT_BYTES = 256 * 1024;
/** The third column of `/proc/<pid>/limits`: name, soft limit, hard limit. */
const HARD_FILE_LOCK_LIMIT = /^Max file locks\s+\S+\s+(\S+)/m;
/** A process can fork while the table is read, so look again, but not for ever. */
const MAX_SWEEPS = 5;

export interface RuntimeEnvironmentShellOptions {
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
}

/** Replaceable in tests. Rejects when the shell fails or is cut off. */
export type RuntimeEnvironmentShell = (
  file: string,
  args: string[],
  options: RuntimeEnvironmentShellOptions,
) => Promise<{ stdout: string }>;

/**
 * Marks every process one read starts, then becomes the command in `$0` and `$@`.
 *
 * The mark is the read's id as the hard limit on file locks. The kernel hands
 * limits to every child, through `setsid`, `env -i` and closed descriptors, and
 * an ordinary user cannot raise a hard limit again. Linux has not enforced this
 * one since 2.4, so any value is harmless. The option is `-w` in dash and
 * busybox and `-x` in bash; where neither works the read runs unmarked.
 */
function markedCommand(readId: string): string {
  return `ulimit -w ${readId} 2>/dev/null || ulimit -x ${readId} 2>/dev/null
exec "$0" "$@"`;
}

export function isRuntimeEnvironmentTimeout(error: unknown): boolean {
  return error instanceof CommandFailedError && error.timedOut;
}

/**
 * Kills what a cut-off read started outside its process group (`setsid`, or a
 * job-control shell). Linux only, where the script is installed.
 *
 * Synchronous on purpose. `/proc/<pid>/limits` answers from kernel memory, so
 * unlike `environ` it cannot wait for a stuck process, and unlike an async read
 * it needs no thread from the pool that stats of a dead mount can use up.
 */
function killMarkedProcesses(readId: string): void {
  if (process.platform !== "linux") return;
  for (let sweep = 0; sweep < MAX_SWEEPS; sweep += 1) {
    let killed = false;
    for (const pid of processIds()) {
      try {
        const limits = readFileSync(`/proc/${pid}/limits`, "latin1");
        if (HARD_FILE_LOCK_LIMIT.exec(limits)?.[1] !== readId) continue;
        process.kill(Number(pid), "SIGKILL");
        killed = true;
      } catch {
        // Already gone, or another user's.
      }
    }
    if (!killed) return;
  }
}

function processIds(): string[] {
  try {
    return readdirSync("/proc").filter((name) => /^\d+$/.test(name));
  } catch {
    return [];
  }
}

/**
 * `runCommand` gives the shell its own session and closes its stdin, so it can
 * wait for neither a terminal nor input, and kills its whole process group at
 * the limit. It does not wait for the group to be seen gone: a process stuck in
 * the kernel (a dead network mount) dies late, and must not hold the prompt.
 */
export const runRuntimeEnvironmentShell: RuntimeEnvironmentShell = async (file, args, options) => {
  const readId = String(randomInt(2 ** 47, 2 ** 48));
  try {
    return await runCommand("/bin/sh", ["-c", markedCommand(readId), file, ...args], {
      env: options.env,
      timeoutMs: options.timeoutMs,
      maxOutputBytes: MAX_OUTPUT_BYTES,
    });
  } catch (error) {
    if (error instanceof CommandFailedError && (error.timedOut || error.outputLimitExceeded)) {
      killMarkedProcesses(readId);
    }
    throw error;
  }
};
