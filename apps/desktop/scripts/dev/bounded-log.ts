import { appendFile, rename, rm, stat } from "node:fs/promises";

const MAX_LOG_BYTES = 4 * 1024 * 1024;

export type BoundedLogWriter = {
  write: (chunk: Buffer | string) => Promise<void>;
};

/**
 * Serializes writes and rotates before the active log exceeds its byte bound.
 * The old implementation launched overlapping append/stat/read/truncate jobs
 * for every child-process chunk, which both raced and re-read the whole file.
 */
export function createBoundedLogWriter(
  filePath: string,
  maxBytes = MAX_LOG_BYTES,
): BoundedLogWriter {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new Error("A bounded log writer requires a positive integer byte limit");
  }
  let queued = Promise.resolve();
  let size: number | undefined;
  const rotatedPath = `${filePath}.1`;

  return {
    write(chunk) {
      const source = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      // A single write can itself exceed the cap. Preserve its tail, which is
      // where compilers and process launchers normally put the useful summary.
      const bounded =
        source.byteLength > maxBytes ? source.subarray(source.byteLength - maxBytes) : source;
      queued = queued.then(async () => {
        size ??= (await stat(filePath).catch(() => null))?.size ?? 0;
        if (size > 0 && size + bounded.byteLength > maxBytes) {
          await rm(rotatedPath, { force: true });
          await rename(filePath, rotatedPath).catch(async (error: NodeJS.ErrnoException) => {
            if (error.code !== "ENOENT") throw error;
          });
          size = 0;
        }
        await appendFile(filePath, bounded, { mode: 0o600 });
        size += bounded.byteLength;
      });
      return queued;
    },
  };
}
