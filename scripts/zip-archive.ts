import { open, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { crc32, deflateRawSync } from "node:zlib";

/** What the format holds without its 64-bit extension, which this omits. */
const MAX_ENTRIES = 0xffff;
const MAX_BYTES = 0xffffffff;

const UTF8_NAMES = 0x0800;
/** 1980-01-01, the earliest date the format holds: archives are reproducible. */
const DOS_DATE = (1 << 5) | 1;
/** Unix, so `unzip` applies the mode in the external attributes. */
const MADE_BY_UNIX = (3 << 8) | 20;
const REGULAR_FILE_0644 = (0o100644 << 16) >>> 0;

/**
 * Writes the files at `names` (relative to `directory`) to a new zip archive.
 * In process, because minimal hosts have `unzip` but no `zip` command.
 * `compress: false` stores the bytes as they are.
 */
export async function writeZipArchive(
  archivePath: string,
  directory: string,
  names: readonly string[],
  { compress = true }: { compress?: boolean } = {},
): Promise<void> {
  if (names.length > MAX_ENTRIES) throw new Error("Too many files for a zip archive");
  const archive = await open(archivePath, "wx");
  try {
    const central: Buffer[] = [];
    let offset = 0;
    const append = async (bytes: Buffer) => {
      if (offset + bytes.length > MAX_BYTES) throw new Error("Too much data for a zip archive");
      await archive.writeFile(bytes);
      offset += bytes.length;
    };
    for (const name of names) {
      const content = await readFile(path.join(directory, name));
      const stored = compress ? deflateRawSync(content) : content;
      const encodedName = Buffer.from(name.split(path.sep).join("/"));
      // The fields the local and central headers share, from "version needed".
      const shared = Buffer.alloc(26);
      shared.writeUInt16LE(20, 0);
      shared.writeUInt16LE(UTF8_NAMES, 2);
      shared.writeUInt16LE(compress ? 8 : 0, 4);
      shared.writeUInt16LE(DOS_DATE, 8);
      shared.writeUInt32LE(crc32(content), 10);
      shared.writeUInt32LE(stored.length, 14);
      shared.writeUInt32LE(content.length, 18);
      shared.writeUInt16LE(encodedName.length, 22);

      const start = Buffer.alloc(6);
      start.writeUInt32LE(0x02014b50, 0);
      start.writeUInt16LE(MADE_BY_UNIX, 4);
      const end = Buffer.alloc(14);
      end.writeUInt32LE(REGULAR_FILE_0644, 6);
      end.writeUInt32LE(offset, 10);
      central.push(start, shared, end, encodedName);

      const signature = Buffer.alloc(4);
      signature.writeUInt32LE(0x04034b50, 0);
      await append(Buffer.concat([signature, shared, encodedName]));
      await append(stored);
    }
    const directoryStart = offset;
    await append(Buffer.concat(central));
    const trailer = Buffer.alloc(22);
    trailer.writeUInt32LE(0x06054b50, 0);
    trailer.writeUInt16LE(names.length, 8);
    trailer.writeUInt16LE(names.length, 10);
    trailer.writeUInt32LE(offset - directoryStart, 12);
    trailer.writeUInt32LE(directoryStart, 16);
    await append(trailer);
  } finally {
    await archive.close();
  }
}

/** Every regular file under `directory`, as sorted relative paths. */
export async function filesUnder(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(directory, path.join(entry.parentPath, entry.name)))
    .sort();
}
