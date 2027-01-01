type StandardStream = { on(event: "error", listener: (error: Error) => void): unknown };

/**
 * Keeps a dead stdout or stderr from becoming an uncaught exception.
 *
 * Whoever started the app can die before it: a `dev:test` launcher, or the
 * terminal it was started from. Every later write then fails with EPIPE, which
 * Node emits as an `error` on the stream. With no listener that is an uncaught
 * exception, and the app's handler logs it to the same dead stream, which fails
 * again: three leftover test apps each held a processor core that way for 19
 * hours. Nothing can be reported on a stream that cannot be written, so the
 * error ends here. The log file and the essential log do not use these streams.
 */
export function installStandardStreamGuard(
  streams: readonly StandardStream[] = [process.stdout, process.stderr],
): void {
  for (const stream of streams) stream.on("error", () => undefined);
}
