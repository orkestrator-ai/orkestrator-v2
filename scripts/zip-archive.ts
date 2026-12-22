/**
 * Writes zip archives for the test harness and its fixtures without a `zip`
 * binary, which `unzip` being installed does not imply (the managed worker
 * image and minimal Linux hosts have only `unzip`). Entries are held in
 * memory, so callers bound what they pass.
 */
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { crc32, deflateRawSync } from "node:zlib";

export interface ZipEntry {
  /** Path inside the archive, `/`-separated. */
  name: string;
  data: Uint8Array;
}

/** 1980-01-01, the earliest DOS date: the same input always gives the same archive. */
const DOS_DATE = 0x0021;
const UTF8_NAMES = 0x0800;
/** Unix host, format 2.0: unzip then reads the mode below. */
const MADE_BY_UNIX = (3 << 8) | 20;
/** `-rw-r--r--` in the upper half of the external attributes. */
const REGULAR_FILE_MODE = 0o100644 * 0x10000;
const MAX_UINT16 = 0xffff;
const MAX_UINT32 = 0xffffffff;

/** The archive's bytes; `store` keeps entries uncompressed. */
export function zipArchive(entries: readonly ZipEntry[], options: { store?: boolean } = {}) {
  if (entries.length >= MAX_UINT16) throw new Error("Too many files for one zip archive");
  const local: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const body = options.store ? entry.data : deflateRawSync(entry.data);
    // The fields both headers share, from "version needed" to "extra length".
    const shared = Buffer.alloc(26);
    shared.writeUInt16LE(20, 0);
    shared.writeUInt16LE(UTF8_NAMES, 2);
    shared.writeUInt16LE(options.store ? 0 : 8, 4);
    shared.writeUInt16LE(DOS_DATE, 8);
    shared.writeUInt32LE(crc32(entry.data), 10);
    shared.writeUInt32LE(body.byteLength, 14);
    shared.writeUInt32LE(entry.data.byteLength, 18);
    shared.writeUInt16LE(name.byteLength, 22);

    const signature = Buffer.alloc(4);
    signature.writeUInt32LE(0x04034b50);
    local.push(signature, shared, name, body);

    const prefix = Buffer.alloc(6);
    prefix.writeUInt32LE(0x02014b50, 0);
    prefix.writeUInt16LE(MADE_BY_UNIX, 4);
    const suffix = Buffer.alloc(14);
    suffix.writeUInt32LE(REGULAR_FILE_MODE, 6);
    suffix.writeUInt32LE(offset, 10);
    central.push(prefix, shared, suffix, name);

    offset += 4 + shared.byteLength + name.byteLength + body.byteLength;
    if (offset > MAX_UINT32) throw new Error("The zip archive is too large");
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.byteLength, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}

/** Every regular file below `root`, named relative to it. Links are not followed. */
export async function directoryZipEntries(root: string): Promise<ZipEntry[]> {
  const entries: ZipEntry[] = [];
  const visit = async (directory: string, prefix: string) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const target = path.join(directory, entry.name);
      if (entry.isDirectory()) await visit(target, `${prefix}${entry.name}/`);
      else if (entry.isFile())
        entries.push({ name: `${prefix}${entry.name}`, data: await readFile(target) });
    }
  };
  await visit(root, "");
  return entries;
}
