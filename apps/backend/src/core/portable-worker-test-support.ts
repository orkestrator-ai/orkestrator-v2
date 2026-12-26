/**
 * Takes this process out of portable-worker mode and returns what puts it
 * back. A suite run from inside a portable worker's container inherits
 * `ORKESTRATOR_PORTABLE_WORKER=1`, and code under test then behaves as that
 * worker. A test about an ordinary backend calls this first, and the restore
 * in its cleanup.
 */
export function leavePortableWorker(): () => void {
  const inherited = process.env.ORKESTRATOR_PORTABLE_WORKER;
  delete process.env.ORKESTRATOR_PORTABLE_WORKER;
  return () => {
    if (inherited === undefined) delete process.env.ORKESTRATOR_PORTABLE_WORKER;
    else process.env.ORKESTRATOR_PORTABLE_WORKER = inherited;
  };
}
