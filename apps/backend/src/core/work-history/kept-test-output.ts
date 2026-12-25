/**
 * Reads the end of each finished test command's output into the kept test
 * results (docs/architecture/work-history.md, "Kept test output").
 *
 * The output files belong to the environment, and a stopped container cannot
 * be read, so this runs when a run ends and not when the environment goes.
 * Deleting an environment waits for what is still missing, for a bounded time.
 */
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import {
  KEPT_TEST_RESULTS_LIMITS,
  type KeptTestOutput,
} from "@orkestrator/protocol/kept-test-results";
import type { ReviewValidationOutput } from "@orkestrator/protocol/review-workflow";
import { safeOutputEnd } from "./safe-output.js";

const log = createLogger("storage");

/** How long a deletion waits for output that was not read yet. */
export const KEPT_OUTPUT_DELETION_WAIT_MS = 15_000;
/** Commands waiting to be read; a later save asks again for what was refused. */
export const MAX_QUEUED = 500;
const UNREADABLE: KeptTestOutput = { stdout: "", stderr: "", missing: "unreadable" };

interface Target {
  key: string;
  environmentId: string;
  runId: string;
  commandId: string;
}

interface OutputStore {
  onFinishedCommands: ((pending: Target[]) => void) | undefined;
  /** Also what an earlier read could not get: a deletion is the last chance. */
  pendingOfEnvironment(environmentId: string, projectId: string): Promise<Target[]>;
  addOutput(target: Omit<Target, "environmentId">, output: KeptTestOutput): void;
}

type ReadOutput = (
  environmentId: string,
  runId: string,
  commandId: string,
) => Promise<ReviewValidationOutput>;

export function keptOutput(output: ReviewValidationOutput): KeptTestOutput {
  const end = (stream: ReviewValidationOutput["stdout"]) =>
    stream
      ? safeOutputEnd(
          Buffer.from(stream.contentBase64, "base64"),
          stream.startOffset === 0,
          KEPT_TEST_RESULTS_LIMITS.streamBytes,
        )
      : { text: "", cut: false };
  const stdout = end(output.stdout);
  const stderr = end(output.stderr);
  return {
    stdout: stdout.text,
    stderr: stderr.text,
    ...(stdout.cut || stderr.cut ? { cut: true } : {}),
  };
}

export class KeptTestOutputReader {
  private readonly queued = new Map<string, Promise<boolean>>();
  private tail: Promise<unknown> = Promise.resolve();
  private stopped = false;

  constructor(
    private readonly store: OutputStore,
    private readonly read: ReadOutput,
  ) {
    store.onFinishedCommands = (pending) => {
      for (const target of pending) void this.enqueue(target);
    };
  }

  /** Whether the target ended with a result in the store; false when it was refused. */
  private enqueue(target: Target): Promise<boolean> {
    const id = [target.key, target.runId, target.commandId].join("\0");
    const queued = this.queued.get(id);
    if (queued) return queued;
    if (this.stopped || this.queued.size >= MAX_QUEUED) return Promise.resolve(false);
    // One at a time: each read starts a process in the environment.
    const task = this.tail.then(() => this.keep(target)).finally(() => this.queued.delete(id));
    this.queued.set(id, task);
    this.tail = task;
    return task;
  }

  private async keep(target: Target): Promise<boolean> {
    if (this.stopped) return false;
    let output: KeptTestOutput;
    try {
      output = keptOutput(await this.read(target.environmentId, target.runId, target.commandId));
    } catch (error) {
      output = UNREADABLE;
      log.warn("kept-test-output.read-failed", {
        environmentId: target.environmentId,
        runId: target.runId,
        error: formatLogError(error, { message: false }),
      });
    }
    return this.write(target, output);
  }

  private write(target: Target, output: KeptTestOutput): boolean {
    try {
      this.store.addOutput(target, output);
      return true;
    } catch (error) {
      log.warn("kept-test-output.write-failed", {
        environmentId: target.environmentId,
        runId: target.runId,
        error: formatLogError(error, { message: false }),
      });
      return false;
    }
  }

  /**
   * Before an environment's files go: reads what is still missing, and records
   * as unreadable what the wait or the queue left without a result. A read that
   * still ends well replaces that. Never throws.
   */
  async captureEnvironment(
    environmentId: string,
    projectId: string,
    waitMs = KEPT_OUTPUT_DELETION_WAIT_MS,
  ): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const targets = await this.store.pendingOfEnvironment(environmentId, projectId);
      if (targets.length === 0) return;
      const done = new Set<Target>();
      await Promise.race([
        Promise.all(
          targets.map(async (target) => {
            if (await this.enqueue(target)) done.add(target);
          }),
        ),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, waitMs);
        }),
      ]);
      for (const target of targets) if (!done.has(target)) this.write(target, UNREADABLE);
    } catch (error) {
      log.warn("kept-test-output.read-failed", {
        environmentId,
        error: formatLogError(error, { message: false }),
      });
    } finally {
      clearTimeout(timer);
    }
  }

  /** Everything asked for so far; tests wait on it. */
  async idle(): Promise<void> {
    await this.tail;
  }

  /** Stops reading. Output not read by then is read after the next save. */
  stop(): void {
    this.stopped = true;
    this.store.onFinishedCommands = undefined;
  }
}
