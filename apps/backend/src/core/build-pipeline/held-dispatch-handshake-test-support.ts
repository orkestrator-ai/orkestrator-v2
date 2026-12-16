/**
 * The parent's half of the held-dispatch fixture handshake
 * (`held-dispatch-test-support.ts`), shared by the SIGKILL recovery test and
 * the handshake's own tests.
 *
 * The fixture prints `dispatch-ready` once its imports, storage and service
 * have started, then `dispatch-held` once send is parked after the durable
 * prompt attempt committed. Cold start is bounded by its own budget so a busy
 * host cannot spend the dispatch budget on imports (flake 10254).
 */
import type { Readable } from "node:stream";

export const HELD_DISPATCH_STARTUP_TIMEOUT_MS = 40_000;
export const HELD_DISPATCH_DISPATCH_TIMEOUT_MS = 8_000;

export const HELD_DISPATCH_STARTUP_TIMEOUT_MESSAGE = "held-dispatch startup timed out";
export const HELD_DISPATCH_DISPATCH_TIMEOUT_MESSAGE = "held-dispatch fixture timed out";
export const HELD_DISPATCH_EARLY_EXIT_MESSAGE = "fixture exited before dispatch was held";

/** The parts of a spawned child the handshake reads. */
export interface HeldDispatchChild {
  stdout: Readable;
  once(event: "error", listener: (error: Error) => void): unknown;
  once(event: "exit", listener: (...args: unknown[]) => void): unknown;
}

export interface HeldDispatchBudgets {
  startupMs?: number;
  dispatchMs?: number;
}

/**
 * Resolves when the fixture reports `dispatch-held` after `dispatch-ready`.
 * Rejects when startup or dispatch outlasts its budget, the child errors, or
 * the child exits first. Its timers are always cleared once it settles; the
 * caller still owns killing and reaping the child.
 */
export function waitForHeldDispatch(
  child: HeldDispatchChild,
  {
    startupMs = HELD_DISPATCH_STARTUP_TIMEOUT_MS,
    dispatchMs = HELD_DISPATCH_DISPATCH_TIMEOUT_MS,
  }: HeldDispatchBudgets = {},
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const settle = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      if (error) reject(error);
      else resolve();
    };
    deadline = setTimeout(
      () => settle(new Error(HELD_DISPATCH_STARTUP_TIMEOUT_MESSAGE)),
      startupMs,
    );
    let ready = false;
    let output = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (settled) return;
      // Either marker may span chunks, or both can arrive together.
      output = (output + chunk).slice(-64);
      if (!ready && output.includes("dispatch-ready\n")) {
        ready = true;
        clearTimeout(deadline);
        deadline = setTimeout(
          () => settle(new Error(HELD_DISPATCH_DISPATCH_TIMEOUT_MESSAGE)),
          dispatchMs,
        );
      }
      if (ready && output.includes("dispatch-held\n")) settle();
    });
    child.once("error", (error) => settle(error));
    child.once("exit", () => settle(new Error(HELD_DISPATCH_EARLY_EXIT_MESSAGE)));
  });
}
