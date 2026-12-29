/**
 * Where a transfer's files are read and written: one interface with two
 * implementations, a folder of this machine (`folder-files.ts`) and the
 * workspace of a container it hosts (`container-files.ts`). The journal,
 * blocks, checks and recovery above it are the same for both.
 *
 * Every path is relative to the scope, uses `/`, and was checked by the
 * implementation against the scope's root without following a link out of it.
 */

export interface SourceFile {
  size: number;
  /** Changes whenever the file does; opaque. */
  version: string;
  executable: boolean;
}

export interface ListedFile {
  path: string;
  size: number;
  executable: boolean;
  /** Found in a folder rather than named; it may be gone when its turn comes. */
  found?: boolean;
}

export const OMITTED_REASONS = [
  "git",
  "link",
  "special",
  "unreadable",
  "temporary",
  "gone",
] as const;
export type OmittedReason = (typeof OMITTED_REASONS)[number];

export interface SourceFiles {
  /**
   * The regular files under each named file or folder, in pages. A named path
   * that does not exist is an error; `.git` and links below a folder are
   * reported to `omit`.
   */
  list(
    paths: readonly string[],
    page: (files: ListedFile[]) => void,
    omit: (path: string, reason: OmittedReason) => void,
    signal: AbortSignal,
  ): Promise<void>;
  open(path: string): Promise<SourceFile>;
  /** Exactly `length` bytes of that version, or a `changed` error. */
  read(path: string, version: string, offset: number, length: number): Promise<Uint8Array>;
  /** The whole version's SHA-256, following `advance`. */
  digest(path: string, version: string): Digest;
  /** The file is not needed any more. */
  release(path: string): Promise<void>;
  close(): Promise<void>;
}

/** A whole-file hash under way. */
export interface Digest {
  advance(limit: number): void;
  readonly at: number;
  readonly sha256: Promise<string>;
}

export interface WriteRules {
  overwrite: boolean;
  /** Replace only while the destination still has this SHA-256 (`null`: is absent). */
  expectedSha256?: string | null;
  /** The mark the source file has. */
  executable: boolean;
}

export interface SpaceReading {
  /** Bytes an unprivileged program may still write. */
  free: number;
  /** Names the file system, so transfers into the same one add up. */
  volume: string;
}

/**
 * A disk is known by its size: a container and a folder on one disk, or two
 * containers, then share what is free, although each sees a device of its own.
 */
export function volumeOf(free: number, total: number): SpaceReading {
  return { free, volume: String(total) };
}

export interface SmallFile {
  path: string;
  temp: string;
  data: Uint8Array;
  sha256: string;
  rules: WriteRules;
}

export type SmallFileResult = { status: "written" | "exists" };

export interface DestinationFiles {
  /**
   * What is free for each of these paths: on the file system of its nearest
   * existing folder, where its temporary file will be. A folder of the scope
   * may be another disk's mount.
   */
  space(paths: readonly string[]): Promise<SpaceReading[]>;
  /**
   * Names the workspace the files are in now. Another name means that another
   * workspace took its place, perhaps without what was put in place before.
   * Left out where that cannot happen.
   */
  place?(): Promise<string>;
  /** Which of these paths hold something already. */
  occupied(paths: readonly string[]): Promise<boolean[]>;
  /**
   * Opens the temporary file beside `path`, creating folders. `exists` when
   * the rules keep what is there. `length` is what the file holds already.
   */
  prepare(
    path: string,
    temp: string,
    size: number,
    rules: WriteRules,
  ): Promise<{ state: "exists" } | { state: "open"; length: number }>;
  write(path: string, offset: number, data: Uint8Array): Promise<void>;
  /** Everything written so far survives a power loss once this resolves. */
  sync(path: string): Promise<void>;
  digest(path: string, size: number): Digest;
  /** One block of the temporary file, to find a damaged one. */
  read(path: string, offset: number, length: number): Promise<Uint8Array>;
  /**
   * Checks the paths and rules again and puts the file in place in one step.
   * Its hash was verified already. A `staged-changed` error, with the file
   * left open, when another program wrote to it since it was opened.
   */
  publish(path: string, size: number, rules: WriteRules): Promise<"published" | "exists">;
  /** Whether `path` holds exactly this file: an earlier publish that went unrecorded. */
  holds(path: string, size: number, sha256: string): Promise<boolean>;
  /**
   * Repeats what follows a file being put in place, for a publish whose end
   * was not recorded. May run twice for one file.
   */
  announce?(path: string): Promise<void>;
  /** Closes the temporary file and keeps it. */
  release(path: string): Promise<void>;
  /** Removes a temporary file, open or not. */
  discard(path: string, temp: string): Promise<void>;
  writeSmall(files: readonly SmallFile[]): Promise<SmallFileResult[]>;
  close(): Promise<void>;
}
