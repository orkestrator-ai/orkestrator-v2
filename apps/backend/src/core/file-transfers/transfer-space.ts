import path from "node:path";

import type { DestinationFiles } from "./files.js";
import type { SpaceBook } from "./space.js";

/** Folders whose file system is remembered; past this they are asked for again. */
const MAX_FOLDERS = 10_000;

/** What one transfer still writes, for each file system its files go to. */
export class TransferSpace {
  private readonly needs = new Map<string, { free: number; bytes: number }>();
  private readonly volumes = new Map<string, string>();

  constructor(
    private readonly id: string,
    private readonly book: SpaceBook,
    private readonly files: DestinationFiles,
  ) {}

  private remember(file: string, volume: string): void {
    if (this.volumes.size >= MAX_FOLDERS) this.volumes.clear();
    this.volumes.set(path.posix.dirname(file), volume);
  }

  /** Starts adding up again. */
  clear(): void {
    this.needs.clear();
    this.volumes.clear();
  }

  /** Adds what these files still need. */
  async add(files: ReadonlyArray<{ path: string; bytes: number }>): Promise<void> {
    if (files.length === 0) return;
    const readings = await this.files.space(files.map((file) => file.path));
    for (const [index, file] of files.entries()) {
      const { free, volume } = readings[index]!;
      const need = this.needs.get(volume) ?? { free, bytes: 0 };
      need.free = Math.min(need.free, free);
      need.bytes += file.bytes;
      this.needs.set(volume, need);
      this.remember(file.path, volume);
    }
  }

  /** Refuses what does not fit, on any of the file systems; else holds the room. */
  claim(): void {
    this.book.claim(
      this.id,
      Array.from(this.needs, ([volume, need]) => ({
        volume,
        free: need.free,
        remaining: () => need.bytes,
      })),
    );
  }

  /** A file needs this many bytes more, or fewer, than before. */
  changed(file: string, bytes: number): void {
    const volume = this.volumes.get(path.posix.dirname(file));
    const need = volume === undefined ? undefined : this.needs.get(volume);
    if (need) need.bytes = Math.max(0, need.bytes + bytes);
  }

  /** Called before `bytes` of a file are written. */
  async allow(file: string, bytes: number): Promise<void> {
    const read = async () => (await this.files.space([file]))[0]!;
    let volume = this.volumes.get(path.posix.dirname(file));
    if (volume === undefined) {
      ({ volume } = await read());
      this.remember(file, volume);
    }
    await this.book.allow(volume, bytes, read);
  }

  release(): void {
    this.book.release(this.id);
  }
}
