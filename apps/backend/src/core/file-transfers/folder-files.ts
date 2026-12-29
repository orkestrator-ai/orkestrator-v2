import {
  closeSync,
  fchmodSync,
  fdatasync,
  fstatSync,
  promises as fs,
  read as readFd,
  write as writeFd,
} from "node:fs";
import path from "node:path";

import { validateRelativeFilePath } from "../path-safety.js";
import { PinnedFolder, sameVersion, versionOf, type FileStamp } from "./directory-fds.js";
import { changed, fatal, TransferError } from "./errors.js";
import type {
  DestinationFiles,
  Digest,
  ListedFile,
  OmittedReason,
  SmallFile,
  SmallFileResult,
  SourceFile,
  SourceFiles,
  SpaceReading,
  WriteRules,
} from "./files.js";
import { followFile, hashBlock, type FileFollower } from "./hashing.js";
import { PAGE_FILES, UPLOAD_PREFIX } from "./limits.js";

/**
 * A folder of this machine as one end of a transfer. Each path is resolved
 * against the scope's real root, then its folder is opened step by step
 * without following a link and every later operation is relative to that open
 * folder (`directory-fds.ts`).
 */

export interface FolderScope {
  /** The scope's root on this machine; throws when the scope is gone. */
  root(options: { create: boolean }): Promise<string>;
  /** A path of the scope nothing may write, such as its own manifest. */
  reserved?(relativePath: string): boolean;
  /** Called after a file was put in place. */
  published?(relativePath: string): Promise<void>;
}

function isGitPath(relativePath: string): boolean {
  return relativePath.split(/[\\/]/).some((part) => part.toLowerCase() === ".git");
}

/** A path inside the scope, with `/` between its parts. */
export function scopePath(value: string): string {
  let safe: string;
  try {
    safe = validateRelativeFilePath(value.replace(/\/+$/, ""), "file path");
  } catch (error) {
    throw fatal("invalid-path", error instanceof Error ? error.message : "Invalid file path.");
  }
  if (isGitPath(safe)) throw fatal("git-metadata", "Git metadata cannot be transferred.");
  return safe.split(path.sep).join("/");
}

function inside(root: string, target: string): string[] {
  const relative = path.relative(root, target);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
    throw fatal("outside-scope", "The file path leaves its scope.");
  if (isGitPath(relative)) throw fatal("git-metadata", "Git metadata cannot be transferred.");
  return relative.split(path.sep).filter(Boolean);
}

async function realRoot(scope: FolderScope, create: boolean): Promise<string> {
  const root = await scope.root({ create });
  return fs.realpath(root).catch(() => {
    throw fatal("scope-missing", "The folder does not exist on that machine.");
  });
}

const NOT_THERE = new Set(["ENOENT", "ENOTDIR"]);

/** The folder and name a path of the scope leads to, through links that stay inside it. */
async function pin(
  scope: FolderScope,
  relativePath: string,
  forWrite: boolean,
): Promise<{ folder: PinnedFolder; name: string }> {
  const safe = scopePath(relativePath);
  if (forWrite && scope.reserved?.(safe)) throw fatal("reserved", "That file cannot be written.");
  const root = await realRoot(scope, forWrite);
  if (!forWrite) {
    const real = await fs.realpath(path.join(root, safe)).catch((error: NodeJS.ErrnoException) => {
      throw NOT_THERE.has(error.code ?? "")
        ? fatal("not-found", `${safe} does not exist at the source.`)
        : fatal("unreadable", `${safe} could not be opened at the source.`);
    });
    const segments = inside(root, real);
    const name = segments.pop();
    if (!name) throw fatal("not-regular", "Only files can be transferred.");
    return { folder: PinnedFolder.open(root, segments, false), name };
  }
  const parts = safe.split("/");
  const name = parts.pop()!;
  // Links inside the scope may lead to another folder inside it, as before.
  let existing = root;
  let missing = 0;
  for (const [index, part] of parts.entries()) {
    const next = await fs
      .realpath(path.join(existing, part))
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw fatal("path-changed", "A folder on the way is not usable.");
      });
    if (next === null) {
      missing = parts.length - index;
      break;
    }
    inside(root, next);
    existing = next;
  }
  const segments = [...inside(root, existing), ...parts.slice(parts.length - missing)];
  return { folder: PinnedFolder.open(root, segments, true), name };
}

const stampOf = (fd: number): FileStamp => fstatSync(fd, { bigint: true });

async function readExactly(fd: number, offset: number, length: number): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(length);
  let at = 0;
  while (at < length) {
    const count = await new Promise<number>((resolve, reject) =>
      readFd(fd, buffer, at, length - at, offset + at, (error, read) =>
        error ? reject(error) : resolve(read),
      ),
    );
    if (count === 0) break;
    at += count;
  }
  return buffer.subarray(0, at);
}

async function writeAll(fd: number, data: Uint8Array, offset: number): Promise<void> {
  let at = 0;
  while (at < data.length) {
    const count = await new Promise<number>((resolve, reject) =>
      writeFd(fd, data, at, data.length - at, offset + at, (error, written) =>
        error ? reject(error) : resolve(written),
      ),
    );
    if (!count) throw fatal("write-failed", "The file could not be written there.");
    at += count;
  }
}

const datasync = (fd: number) =>
  new Promise<void>((resolve, reject) =>
    fdatasync(fd, (error) => (error ? reject(error) : resolve())),
  );

function digestOf(follower: FileFollower, sha256: Promise<string>): Digest {
  sha256.catch(() => undefined);
  return {
    advance: (limit) => follower.advance(limit),
    get at() {
      return follower.at;
    },
    sha256,
  };
}

async function hashDescriptor(fd: number, size: number): Promise<string> {
  const follower = followFile(fd, size);
  try {
    follower.advance(size);
    return await follower.sha256;
  } finally {
    await follower.close();
  }
}

interface OpenSource {
  folder: PinnedFolder;
  name: string;
  fd: number;
  stamp: FileStamp;
  info: SourceFile;
  follower?: FileFollower;
  digest?: Digest;
}

export class FolderSource implements SourceFiles {
  private readonly files = new Map<string, OpenSource>();

  constructor(private readonly scope: FolderScope) {}

  async list(
    paths: readonly string[],
    page: (files: ListedFile[]) => void,
    omit: (path: string, reason: OmittedReason) => void,
    signal: AbortSignal,
  ): Promise<void> {
    const root = await realRoot(this.scope, false);
    let ready: ListedFile[] = [];
    const flush = () => {
      if (ready.length > 0) page(ready);
      ready = [];
    };
    for (const requested of paths) {
      const safe = requested === "." || requested === "./" ? "" : scopePath(requested);
      const real = safe
        ? await fs.realpath(path.join(root, safe)).catch(() => {
            throw fatal("not-found", `${safe} does not exist at the source.`);
          })
        : root;
      inside(root, real);
      const stats = await fs.lstat(real);
      if (stats.isFile()) {
        ready.push({ path: safe, size: stats.size, executable: (stats.mode & 0o111) !== 0 });
        if (ready.length >= PAGE_FILES) flush();
        continue;
      }
      if (!stats.isDirectory())
        throw fatal("not-regular", `${safe} is not a regular file or folder.`);
      await this.walk(
        real,
        safe,
        (file) => {
          ready.push(file);
          if (ready.length >= PAGE_FILES) flush();
        },
        omit,
        signal,
      );
    }
    flush();
  }

  private async walk(
    start: string,
    prefix: string,
    add: (file: ListedFile) => void,
    omit: (path: string, reason: OmittedReason) => void,
    signal: AbortSignal,
  ): Promise<void> {
    const pending = [{ absolute: start, relative: prefix }];
    while (pending.length > 0) {
      signal.throwIfAborted();
      const folder = pending.pop()!;
      const entries = await fs
        .realpath(folder.absolute)
        .then((real) =>
          real === folder.absolute ? fs.readdir(real, { withFileTypes: true }) : null,
        )
        .catch(() => null);
      if (!entries) {
        omit(folder.relative, "unreadable");
        continue;
      }
      entries.sort((a, b) => (a.name < b.name ? -1 : 1));
      const folders: typeof pending = [];
      for (let at = 0; at < entries.length; at += 64) {
        const files = await Promise.all(
          entries.slice(at, at + 64).map(async (entry) => {
            const relative = folder.relative ? `${folder.relative}/${entry.name}` : entry.name;
            const absolute = path.join(folder.absolute, entry.name);
            if (entry.name.toLowerCase() === ".git") omit(relative, "git");
            else if (entry.isSymbolicLink()) omit(relative, "link");
            else if (entry.isDirectory()) folders.push({ absolute, relative });
            else if (!entry.isFile()) omit(relative, "special");
            else if (entry.name.startsWith(UPLOAD_PREFIX)) omit(relative, "temporary");
            else {
              const stats = await fs.lstat(absolute).catch(() => null);
              if (stats?.isFile() && !/[\0\r\n\\]/.test(entry.name))
                return {
                  path: relative,
                  size: stats.size,
                  executable: (stats.mode & 0o111) !== 0,
                  found: true,
                };
              omit(relative, "unreadable");
            }
            return null;
          }),
        );
        for (const file of files) if (file) add(file);
      }
      pending.push(...folders.reverse());
    }
  }

  async open(relativePath: string): Promise<SourceFile> {
    const current = this.files.get(relativePath);
    if (current) {
      if (this.unchanged(current)) return current.info;
      await this.release(relativePath);
    }
    const { folder, name } = await pin(this.scope, relativePath, false);
    let fd: number | null = null;
    try {
      fd = folder.openFile(name);
      if (fd === null) throw fatal("not-found", `${relativePath} does not exist at the source.`);
      const stamp = stampOf(fd);
      const info: SourceFile = {
        size: Number(stamp.size),
        version: versionOf(stamp),
        executable: (Number(stamp.mode) & 0o111) !== 0,
      };
      // Another call may have opened it meanwhile; one descriptor is enough.
      const raced = this.files.get(relativePath);
      if (raced) {
        closeSync(fd);
        folder.close();
        return raced.info;
      }
      this.files.set(relativePath, { folder, name, fd, stamp, info });
      return info;
    } catch (error) {
      if (fd !== null && !this.files.has(relativePath)) closeSync(fd);
      folder.close();
      throw error;
    }
  }

  /** The descriptor's file is as it was, and its name still leads to it. */
  private unchanged(file: OpenSource): boolean {
    if (!sameVersion(stampOf(file.fd), file.stamp)) return false;
    let named: number | null = null;
    try {
      named = file.folder.openFile(file.name);
      return named !== null && sameVersion(stampOf(named), file.stamp);
    } catch {
      return false;
    } finally {
      if (named !== null) closeSync(named);
    }
  }

  private async opened(relativePath: string, version: string): Promise<OpenSource> {
    if (!this.files.has(relativePath)) await this.open(relativePath);
    const file = this.files.get(relativePath);
    if (!file || file.info.version !== version) throw changed(relativePath);
    return file;
  }

  async read(
    relativePath: string,
    version: string,
    offset: number,
    length: number,
  ): Promise<Uint8Array> {
    const file = await this.opened(relativePath, version);
    const data = await readExactly(file.fd, offset, length);
    if (this.files.get(relativePath) !== file) throw changed(relativePath);
    if (data.length !== length || !sameVersion(stampOf(file.fd), file.stamp))
      throw changed(relativePath);
    return data;
  }

  digest(relativePath: string, version: string): Digest {
    const file = this.files.get(relativePath);
    if (!file || file.info.version !== version) throw changed(relativePath);
    if (file.digest) return file.digest;
    const follower = followFile(file.fd, file.info.size);
    file.follower = follower;
    file.digest = digestOf(
      follower,
      follower.sha256.then((sha256) => {
        if (this.files.get(relativePath) !== file || !this.unchanged(file))
          throw changed(relativePath);
        return sha256;
      }),
    );
    return file.digest;
  }

  async release(relativePath: string): Promise<void> {
    const file = this.files.get(relativePath);
    if (!file) return;
    this.files.delete(relativePath);
    await file.follower?.close();
    closeSync(file.fd);
    file.folder.close();
  }

  async close(): Promise<void> {
    for (const name of Array.from(this.files.keys())) await this.release(name);
  }
}

interface OpenDestination {
  folder: PinnedFolder;
  name: string;
  temp: string;
  fd: number;
  follower?: FileFollower;
  digest?: Digest;
}

function destinationChanged(relativePath: string): TransferError {
  return fatal("changed", `${relativePath} changed there since it was compared.`);
}

export class FolderDestination implements DestinationFiles {
  private readonly files = new Map<string, OpenDestination>();

  constructor(
    private readonly scope: FolderScope,
    private readonly hooks: { beforePublish?: (relativePath: string) => Promise<void> } = {},
  ) {}

  async space(): Promise<SpaceReading> {
    const root = await realRoot(this.scope, true);
    const [space, stats] = await Promise.all([fs.statfs(root), fs.stat(root)]);
    return { free: space.bavail * space.bsize, volume: String(stats.dev) };
  }

  async occupied(paths: readonly string[]): Promise<boolean[]> {
    const root = await realRoot(this.scope, true);
    return Promise.all(
      paths.map((entry) =>
        fs.lstat(path.join(root, scopePath(entry))).then(
          () => true,
          () => false,
        ),
      ),
    );
  }

  /** What is at the destination now, when it still satisfies the rules. */
  private async checkRules(
    relativePath: string,
    folder: PinnedFolder,
    name: string,
    rules: WriteRules,
  ): Promise<{ exists: boolean; current: FileStamp | null }> {
    if (rules.expectedSha256 === undefined) {
      return { exists: !rules.overwrite && folder.occupied(name), current: null };
    }
    const fd = folder.openFile(name);
    if (fd === null) {
      if (rules.expectedSha256 !== null) throw destinationChanged(relativePath);
      return { exists: false, current: null };
    }
    try {
      const before = stampOf(fd);
      if (
        rules.expectedSha256 === null ||
        (await hashDescriptor(fd, Number(before.size))) !== rules.expectedSha256 ||
        !sameVersion(before, stampOf(fd))
      )
        throw destinationChanged(relativePath);
      return { exists: false, current: before };
    } finally {
      closeSync(fd);
    }
  }

  async prepare(
    relativePath: string,
    temp: string,
    size: number,
    rules: WriteRules,
  ): Promise<{ state: "exists" } | { state: "open"; resumed: boolean }> {
    await this.release(relativePath);
    const { folder, name } = await pin(this.scope, relativePath, true);
    let fd: number | null = null;
    try {
      if ((await this.checkRules(relativePath, folder, name, rules)).exists) {
        folder.remove(temp);
        folder.close();
        return { state: "exists" };
      }
      fd = folder.openFile(temp, "write");
      let resumed = fd !== null;
      if (fd !== null) {
        const stats = fstatSync(fd);
        // Only this transfer's own private file may be continued.
        if (stats.nlink !== 1 || stats.size > size) {
          closeSync(fd);
          fd = null;
          folder.remove(temp);
          resumed = false;
        }
      }
      fd ??= folder.createFile(temp);
      this.files.set(relativePath, { folder, name, temp, fd });
      return { state: "open", resumed };
    } catch (error) {
      if (fd !== null) closeSync(fd);
      folder.close();
      throw error;
    }
  }

  private opened(relativePath: string): OpenDestination {
    const file = this.files.get(relativePath);
    if (!file) throw fatal("not-open", "The file is not open for writing.");
    return file;
  }

  async write(relativePath: string, offset: number, data: Uint8Array): Promise<void> {
    await writeAll(this.opened(relativePath).fd, data, offset);
  }

  async sync(relativePath: string): Promise<void> {
    await datasync(this.opened(relativePath).fd);
  }

  digest(relativePath: string, size: number): Digest {
    const file = this.opened(relativePath);
    if (file.digest) return file.digest;
    file.follower = followFile(file.fd, size);
    file.digest = digestOf(file.follower, file.follower.sha256);
    return file.digest;
  }

  async read(relativePath: string, offset: number, length: number): Promise<Uint8Array> {
    return readExactly(this.opened(relativePath).fd, offset, length);
  }

  async publish(
    relativePath: string,
    size: number,
    rules: WriteRules,
  ): Promise<"published" | "exists"> {
    const file = this.opened(relativePath);
    await file.follower?.close();
    file.follower = undefined;
    file.digest = undefined;
    const outcome = await this.putInPlace(relativePath, file, size, rules);
    await this.release(relativePath);
    if (outcome === "published") await this.scope.published?.(scopePath(relativePath));
    return outcome;
  }

  private async putInPlace(
    relativePath: string,
    file: Pick<OpenDestination, "folder" | "name" | "temp" | "fd">,
    size: number,
    rules: WriteRules,
  ): Promise<"published" | "exists"> {
    const { folder, name, temp, fd } = file;
    const { current } = await this.checkRules(relativePath, folder, name, {
      ...rules,
      // A name that is taken is settled by the link itself, below.
      overwrite: true,
    });
    await this.hooks.beforePublish?.(relativePath);
    // The scope may have moved or gone while the data arrived.
    await realRoot(this.scope, false);
    folder.assertInPlace();
    const staged = stampOf(fd);
    if (this.stampOfName(folder, temp)?.ino !== staged.ino || Number(staged.size) !== size)
      throw fatal("path-changed", "The temporary file was replaced.");

    const previous = folder.occupied(name) ? this.stampOfName(folder, name) : null;
    if (rules.expectedSha256 !== undefined) {
      if (current ? !previous || !sameVersion(previous, current) : folder.occupied(name))
        throw destinationChanged(relativePath);
    }
    const replacing = rules.overwrite && previous !== null;
    const mode = replacing
      ? (Number(previous.mode) & 0o777) |
        (rules.executable && rules.expectedSha256 === undefined ? 0o100 : 0)
      : rules.executable
        ? 0o700
        : 0o600;
    fchmodSync(fd, mode);
    if (rules.overwrite && !(rules.expectedSha256 === null)) {
      folder.rename(temp, name);
      return "published";
    }
    const linked = folder.link(temp, name);
    // A crash between the two steps below leaves both names on one file.
    const published = linked || this.stampOfName(folder, name)?.ino === staged.ino;
    folder.remove(temp);
    if (!published && rules.expectedSha256 === null) throw destinationChanged(relativePath);
    return published ? "published" : "exists";
  }

  private stampOfName(folder: PinnedFolder, name: string): FileStamp | null {
    let fd: number | null = null;
    try {
      fd = folder.openFile(name);
      return fd === null ? null : stampOf(fd);
    } catch {
      return null;
    } finally {
      if (fd !== null) closeSync(fd);
    }
  }

  async holds(relativePath: string, size: number, sha256: string): Promise<boolean> {
    const { folder, name } = await pin(this.scope, relativePath, true);
    let fd: number | null = null;
    try {
      fd = folder.openFile(name);
      if (fd === null || fstatSync(fd).size !== size) return false;
      return (await hashDescriptor(fd, size)) === sha256;
    } catch {
      return false;
    } finally {
      if (fd !== null) closeSync(fd);
      folder.close();
    }
  }

  async release(relativePath: string): Promise<void> {
    const file = this.files.get(relativePath);
    if (!file) return;
    this.files.delete(relativePath);
    await file.follower?.close();
    closeSync(file.fd);
    file.folder.close();
  }

  async discard(relativePath: string, temp: string): Promise<void> {
    await this.release(relativePath);
    const root = await realRoot(this.scope, false).catch(() => null);
    if (!root) return;
    // Never creates a folder only to clean it.
    const parent = path.dirname(path.join(root, scopePath(relativePath)));
    const real = await fs.realpath(parent).catch(() => null);
    if (!real) return;
    const folder = PinnedFolder.open(root, inside(root, real), false);
    try {
      folder.remove(temp);
    } finally {
      folder.close();
    }
  }

  async writeSmall(files: readonly SmallFile[]): Promise<SmallFileResult[]> {
    const results: SmallFileResult[] = [];
    // In order for each folder that must be created, then a few at a time.
    for (let at = 0; at < files.length; at += 16) {
      const settled = await Promise.allSettled(
        files.slice(at, at + 16).map((file) => this.writeOne(file)),
      );
      for (const entry of settled) {
        if (entry.status === "rejected") throw entry.reason;
        results.push(entry.value);
      }
    }
    return results;
  }

  private async writeOne(file: SmallFile): Promise<SmallFileResult> {
    const { folder, name } = await pin(this.scope, file.path, true);
    let fd: number | null = null;
    try {
      if ((await this.checkRules(file.path, folder, name, file.rules)).exists)
        return { status: "exists" };
      folder.remove(file.temp);
      fd = folder.createFile(file.temp);
      await writeAll(fd, file.data, 0);
      await datasync(fd);
      const outcome = await this.putInPlace(
        file.path,
        { folder, name, temp: file.temp, fd },
        file.data.length,
        file.rules,
      );
      if (outcome === "exists") return { status: "exists" };
      await this.scope.published?.(scopePath(file.path));
      return { status: "written" };
    } catch (error) {
      folder.remove(file.temp);
      throw error;
    } finally {
      if (fd !== null) closeSync(fd);
      folder.close();
    }
  }

  async close(): Promise<void> {
    for (const name of Array.from(this.files.keys())) await this.release(name);
  }
}

/** Reads and hashes one small file whole; null when it is not one any more. */
export async function readSmall(
  files: SourceFiles,
  relativePath: string,
  maxBytes: number,
): Promise<{ data: Uint8Array; sha256: string; executable: boolean } | null> {
  try {
    const info = await files.open(relativePath);
    if (info.size > maxBytes) return null;
    const data = await files.read(relativePath, info.version, 0, info.size);
    return { data, sha256: await hashBlock(data), executable: info.executable };
  } catch (error) {
    // The single-file path then reports what is wrong with it.
    if (error instanceof TransferError && error.kind !== "transient") return null;
    throw error;
  } finally {
    await files.release(relativePath);
  }
}
