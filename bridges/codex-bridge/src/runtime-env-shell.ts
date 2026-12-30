/**
 * Runs the shell that reads the managed runtime environment, for a bounded
 * time. The script sources set-up a user can change, so it can wait for a lock
 * or the network for ever, and a prompt waits for the script.
 */
import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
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
/** Marks every process one read starts, because the environment is inherited. */
const READ_ID_ENV = "ORKESTRATOR_RUNTIME_ENV_READ_ID";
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

export function isRuntimeEnvironmentTimeout(error: unknown): boolean {
  return error instanceof CommandFailedError && error.timedOut;
}

/**
 * Kills what a cut-off read started outside its process group (`setsid`, or a
 * job-control shell). Linux only, where the script is installed: a process's
 * environment is readable there, and the id is unique to this read, so nothing
 * else can match.
 */
async function killMarkedProcesses(readId: string): Promise<void> {
  if (process.platform !== "linux") return;
  const marker = `${READ_ID_ENV}=${readId}`;
  for (let sweep = 0; sweep < MAX_SWEEPS; sweep += 1) {
    const pids = (await readdir("/proc").catch(() => [])).filter((name) => /^\d+$/.test(name));
    const killed = await Promise.all(
      pids.map(async (pid) => {
        try {
          const environment = await readFile(`/proc/${pid}/environ`, "latin1");
          if (!environment.split("\0").includes(marker)) return false;
          process.kill(Number(pid), "SIGKILL");
          return true;
        } catch {
          return false; // Already gone, or another user's.
        }
      }),
    );
    if (!killed.includes(true)) return;
  }
}

/**
 * `runCommand` gives the shell its own session and closes its stdin, so it can
 * wait for neither a terminal nor input, and kills its whole process group at
 * the limit. It does not wait for the group to be seen gone: a process stuck in
 * the kernel (a dead network mount) dies late, and must not hold the prompt.
 */
export const runRuntimeEnvironmentShell: RuntimeEnvironmentShell = async (file, args, options) => {
  const readId = randomUUID();
  try {
    return await runCommand(file, args, {
      env: { ...options.env, [READ_ID_ENV]: readId },
      timeoutMs: options.timeoutMs,
      maxOutputBytes: MAX_OUTPUT_BYTES,
    });
  } catch (error) {
    if (error instanceof CommandFailedError && (error.timedOut || error.outputLimitExceeded)) {
      await killMarkedProcesses(readId);
    }
    throw error;
  }
};
