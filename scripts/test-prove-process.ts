/**
 * Child processes for `test-prove.ts`: one at a time, each in a process group
 * of its own, with a time limit. Only those groups are ever signalled.
 */
import { spawn } from "node:child_process";
import process from "node:process";

/** Between asking a step's processes to stop and killing them. */
const STOP_GRACE_MS = 2_000;
/** How long to wait for a stopped step's exit and output before moving on. */
const SETTLE_GRACE_MS = 5_000;
const DEFAULT_OUTPUT_BYTES = 256 * 1024;

export class InterruptedError extends Error {
  constructor(readonly signal: NodeJS.Signals) {
    super(`interrupted by ${signal}`);
  }
}

export interface StepOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  /** Bytes kept of each stream's end. */
  outputBytes?: number;
}

export interface StepResult {
  /** The exit status, or null when a signal ended the step or it never started. */
  status: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  /** True when a stream was longer than `outputBytes`, so its start is missing. */
  truncated: boolean;
  /** Why the command could not be started. */
  startError?: string;
}

export interface StepRunner {
  /** Runs one command. Rejects with {@link InterruptedError} once interrupted. */
  run(command: string, args: readonly string[], options: StepOptions): Promise<StepResult>;
  /** Stops the running step and refuses further ones. */
  interrupt(signal: NodeJS.Signals): void;
}

/** Signals a process group this module created; a group that is gone is fine. */
function signalOwnGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch (error) {
    // macOS answers EPERM for a group whose only members are zombies.
    if (!["ESRCH", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
  }
}

/** The last `limit` bytes written to a stream. */
function tailBuffer(limit: number) {
  let chunks: Buffer[] = [];
  let size = 0;
  let truncated = false;
  return {
    push(chunk: Buffer) {
      chunks.push(chunk);
      size += chunk.length;
      if (size <= limit * 2) return;
      chunks = [Buffer.concat(chunks).subarray(-limit)];
      size = chunks[0]!.length;
      truncated = true;
    },
    read(): { text: string; truncated: boolean } {
      const all = Buffer.concat(chunks);
      return {
        text: all.subarray(-limit).toString("utf8"),
        truncated: truncated || all.length > limit,
      };
    },
  };
}

export function createStepRunner(): StepRunner {
  let interrupted: NodeJS.Signals | undefined;
  let stopCurrent: (() => void) | undefined;

  const execute = (
    command: string,
    args: readonly string[],
    { cwd, env, timeoutMs, outputBytes = DEFAULT_OUTPUT_BYTES }: StepOptions,
  ) =>
    new Promise<StepResult>((resolve) => {
      const stdout = tailBuffer(outputBytes);
      const stderr = tailBuffer(outputBytes);
      const timers = new Set<ReturnType<typeof setTimeout>>();
      const later = (ms: number, action: () => void) => timers.add(setTimeout(action, ms));
      let timedOut = false;
      let settled = false;
      let stopping = false;
      let exit: { status: number | null; signal: NodeJS.Signals | null } | undefined;
      const child = spawn(command, [...args], {
        cwd,
        env,
        // Its own group, so a stop reaches Bun's workers and nothing else.
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const settle = (startError?: string) => {
        if (settled) return;
        settled = true;
        stopCurrent = undefined;
        for (const timer of timers) clearTimeout(timer);
        child.stdout.destroy();
        child.stderr.destroy();
        const out = stdout.read();
        const err = stderr.read();
        resolve({
          status: exit?.status ?? null,
          signal: exit?.signal ?? null,
          timedOut,
          stdout: out.text,
          stderr: err.text,
          truncated: out.truncated || err.truncated,
          ...(startError ? { startError } : {}),
        });
      };
      const stop = () => {
        if (stopping || settled || !child.pid) return;
        stopping = true;
        const pid = child.pid;
        signalOwnGroup(pid, "SIGTERM");
        later(STOP_GRACE_MS, () => {
          signalOwnGroup(pid, "SIGKILL");
          later(SETTLE_GRACE_MS, () => settle());
        });
      };
      child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
      child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
      child.once("error", (error) => settle(error.message));
      child.once("exit", (status, signal) => {
        exit = { status, signal };
        // Anything the step left behind in its group would keep writing to the
        // temporary folder, or hold the output pipes open.
        if (child.pid) signalOwnGroup(child.pid, "SIGKILL");
        later(SETTLE_GRACE_MS, () => settle());
      });
      child.once("close", () => settle());
      later(timeoutMs, () => {
        timedOut = true;
        stop();
      });
      stopCurrent = stop;
    });

  return {
    async run(command, args, options) {
      if (interrupted) throw new InterruptedError(interrupted);
      const result = await execute(command, args, options);
      if (interrupted) throw new InterruptedError(interrupted);
      return result;
    },
    interrupt(signal) {
      interrupted ??= signal;
      stopCurrent?.();
    },
  };
}
