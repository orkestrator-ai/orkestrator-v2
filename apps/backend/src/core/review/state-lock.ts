/** How long a control waits for another one that is settling the same run. */
export const STATE_LOCK_WAIT_MS = 5000;

/**
 * Lets one control at a time compare a run's state and replace it. Two controls
 * can settle the same run: the one that saw its worker fail to start, and one
 * that cancels. Comparing and moving a file are two steps, so without the lock
 * each could replace what the other had just written.
 *
 * The lock is SQLite's own lock on an empty database in the run's directory. The
 * system gives it back when its holder ends, however it ends, so there is no
 * abandoned lock to judge. The file stays: removing it would let two hold it.
 *
 * The worker does not take it. A worker that is given up is kept out by the
 * `fenced` mark, and a launch is recorded as failed only after its process ended.
 * Self-contained: the validation control embeds the source.
 */
export function withStateLock<T>(
  runtimeRequire: NodeJS.Require,
  /** The run's own directory. */
  directory: string,
  waitMs: number,
  settle: () => T,
): T {
  const fs = runtimeRequire("node:fs") as typeof import("node:fs");
  const path = runtimeRequire("node:path") as typeof import("node:path");
  const { Database } = runtimeRequire("bun:sqlite") as typeof import("bun:sqlite");
  const file = path.join(directory, "state-lock");
  // Commands can write here, so a link or a FIFO in its place is refused.
  const { O_RDWR, O_CREAT, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const fd = fs.openSync(file, O_RDWR | O_CREAT | (O_NOFOLLOW || 0) | (O_NONBLOCK || 0), 0o600);
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error("Invalid validation state lock");
  } finally {
    fs.closeSync(fd);
  }
  const db = new Database(file);
  try {
    // Asked again here: SQLite's own wait does not hold on macOS (see `lock` in
    // host-test-scheduler.ts). Looks are counted, because the clock can be set.
    const LOOK_MS = 20;
    for (let left = Math.ceil(waitMs / LOOK_MS); ; left--) {
      try {
        db.exec("BEGIN EXCLUSIVE");
        break;
      } catch (error) {
        const locked = String((error as { code?: unknown }).code).startsWith("SQLITE_BUSY");
        if (!locked || left <= 0) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, LOOK_MS);
      }
    }
    return settle();
  } finally {
    // Ends the transaction too, which changed nothing.
    db.close();
  }
}
