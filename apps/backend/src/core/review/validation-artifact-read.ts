/**
 * Opens one workspace artifact and gives the caller its checked descriptor.
 * Self-contained because it also runs inside the detached worker and container.
 */
export function withValidationArtifact<T>(
  file: string,
  maxBytes: number,
  req: (id: string) => any,
  read: (
    fd: number,
    info: { dev: number; ino: number; size: number; mtimeMs: number; ctimeMs: number },
  ) => T,
): T | null {
  const fs = req("node:fs");
  try {
    if (fs.realpathSync(file) !== file) return null;
    const fd = fs.openSync(
      file,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0),
    );
    try {
      const info = fs.fstatSync(fd);
      if (!info.isFile() || info.size > maxBytes || fs.realpathSync(file) !== file) return null;
      const named = fs.lstatSync(file);
      if (named.dev !== info.dev || named.ino !== info.ino) return null;
      return read(fd, info);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

/** Read at most the checked size and discard a file that grew during the read. */
export function readValidationArtifact(
  fs: typeof import("node:fs"),
  fd: number,
  size: number,
): Buffer | null {
  const content = Buffer.alloc(size);
  let offset = 0;
  while (offset < size) {
    const length = fs.readSync(fd, content, offset, size - offset, offset);
    if (length === 0) return null;
    offset += length;
  }
  return fs.fstatSync(fd).size === size ? content : null;
}
