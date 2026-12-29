/**
 * The parts of `scripts/benchmark-file-transfers.ts` that wait for something
 * that may never come: an answer of a helper process, a plain download, and
 * the end of an interrupted transfer. Each ends with an error that says what
 * did not happen, so the benchmark reports a failure instead of hanging.
 */
import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

/** A process that starts with `ready <port>` and answers each order with one line, in turn. */
export class Helper {
  port = 0;
  private readonly waiting: Array<{
    resolve: (line: string) => void;
    reject: (error: Error) => void;
  }> = [];
  private failure: Error | null = null;
  private readonly closed: Promise<void>;

  constructor(
    readonly name: string,
    readonly child: ChildProcess,
  ) {
    let spawnError: Error | null = null;
    child.once("error", (error) => {
      spawnError = error;
    });
    this.closed = new Promise((resolve) => {
      child.once("close", (code, signal) => {
        const why = spawnError?.message ?? signal ?? `code ${code}`;
        this.fail(new Error(`The helper process "${name}" ended (${why}).`));
        resolve();
      });
    });
    child.stdin!.on("error", (error) =>
      this.fail(new Error(`The helper process "${name}" takes no orders: ${error.message}`)),
    );
    createInterface({ input: child.stdout! }).on("line", (line) =>
      this.waiting.shift()?.resolve(line),
    );
  }

  /** Starts `link-process.ts` and waits until it serves. */
  static async start(...args: string[]): Promise<Helper> {
    const helper = new Helper(
      args.slice(0, 2).join(" "),
      spawn(process.execPath, [path.join(import.meta.dir, "link-process.ts"), ...args], {
        stdio: ["pipe", "pipe", "inherit"],
      }),
    );
    helper.port = Number((await helper.line()).split(" ")[1]);
    return helper;
  }

  /** Gives an order; answers the bytes carried so far. */
  async order(line: string): Promise<number> {
    const answer = this.line();
    if (!this.failure) this.child.stdin!.write(`${line}\n`);
    return Number((await answer).split(" ")[1]);
  }

  /** It ends by itself when its input does. */
  async stop(): Promise<void> {
    this.child.stdin!.end();
    await this.closed;
  }

  private line(): Promise<string> {
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => this.waiting.push({ resolve, reject }));
  }

  private fail(error: Error): void {
    this.failure ??= error;
    for (const { reject } of this.waiting.splice(0)) reject(this.failure);
  }
}

/** Downloads `url` to `target` with curl; answers the seconds it took. */
export async function plainDownload(url: string, target: string, curl = "curl"): Promise<number> {
  const from = performance.now();
  const child = spawn(curl, ["--silent", "--show-error", "--fail", "--output", target, url], {
    stdio: ["ignore", "ignore", "pipe"],
  });
  let said = "";
  child.stderr.on("data", (chunk) => {
    said = `${said}${chunk}`.slice(-1000);
  });
  await new Promise<void>((resolve, reject) => {
    child.once("error", (error) =>
      reject(new Error(`The plain download failed: ${curl} did not start (${error.message}).`)),
    );
    child.once("close", (code, signal) => {
      if (code === 0) resolve();
      else
        reject(
          new Error(`The plain download failed: ${curl} ended with ${signal ?? code}. ${said}`),
        );
    });
  });
  return (performance.now() - from) / 1000;
}

export interface TransferState {
  status: string;
  message?: string;
}

export interface WatchedTransfer {
  /** The run's name, for the error. */
  label: string;
  transferId: string;
  /** How long each wait may take. */
  limitMs: number;
  everyMs?: number;
  /** The transfer as the command node has it; null while it cannot say. */
  state: () => Promise<TransferState | null>;
}

const over = ({ status }: TransferState) => ["completed", "failed", "cancelled"].includes(status);

async function waitFor<T>(
  { label, transferId, limitMs, everyMs = 100 }: WatchedTransfer,
  what: string,
  look: () => Promise<T | null>,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let waiting = true;
  // A question that is never answered must not outlast the limit either.
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new Error(`${label}: transfer ${transferId} ${what} within ${limitMs / 1000} seconds.`),
        ),
      limitMs,
    );
  });
  const looking = async (): Promise<T> => {
    for (;;) {
      const found = await look();
      if (found !== null) return found;
      await delay(everyMs);
      if (!waiting) throw new Error("No longer waited for.");
    }
  };
  try {
    return await Promise.race([looking(), limit]);
  } finally {
    waiting = false;
    clearTimeout(timer);
  }
}

/** Waits until part of the file was carried, while the transfer can still be interrupted. */
export async function carriedPart(
  transfer: WatchedTransfer,
  enough: () => Promise<boolean>,
): Promise<void> {
  await waitFor(transfer, "did not carry enough to be interrupted", async () => {
    if (await enough()) return true;
    const state = await transfer.state();
    if (state && over(state))
      throw new Error(
        `${transfer.label}: transfer ${transfer.transferId} was ${state.status} before it could be interrupted. ${state.message ?? ""}`.trim(),
      );
    return null;
  });
}

/** Waits until the transfer is over, whatever way it ended. */
export function ended(transfer: WatchedTransfer): Promise<TransferState> {
  return waitFor(transfer, "did not end", async () => {
    const state = await transfer.state();
    return state && over(state) ? state : null;
  });
}
