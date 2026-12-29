import { promises as fs } from "node:fs";
import path from "node:path";

import type { ListedFile, OmittedReason } from "./files.js";
import { readFolder, type FolderReader } from "./folder-reader.js";
import { UPLOAD_PREFIX } from "./limits.js";
import { transferable } from "./scope-paths.js";

/** Entries read from a folder at once. */
const ENTRIES = 64;

interface OpenFolder {
  reader: FolderReader;
  segments: string[];
  relative: string;
  /** Folders among the entries read last, at most as many as those. */
  below: string[];
}

export interface FolderWalk {
  /** The scope's real path, and the folders from there to where the walk starts. */
  root: string;
  segments: string[];
  /** What the paths found are given in front. */
  prefix: string;
  add(file: ListedFile): void;
  omit(path: string, reason: OmittedReason): void;
  signal: AbortSignal;
}

/**
 * Finds the files below a folder, depth first. It keeps the folders on the
 * way down open and a few entries of each, so its memory follows the depth of
 * the tree and never its width.
 */
export async function walkFolder(walk: FolderWalk): Promise<void> {
  const { root, prefix, omit, signal } = walk;
  const open: OpenFolder[] = [];
  const enter = async (segments: string[], relative: string) => {
    try {
      open.push({ reader: await readFolder(root, segments), segments, relative, below: [] });
    } catch {
      omit(relative, "unreadable");
    }
  };
  try {
    await enter(walk.segments, prefix);
    for (;;) {
      signal.throwIfAborted();
      const folder = open.at(-1);
      if (!folder) return;
      const { reader, segments, relative, below } = folder;
      const next = below.shift();
      if (next !== undefined) {
        await enter([...segments, next], relative ? `${relative}/${next}` : next);
        continue;
      }
      if (await readEntries(walk, folder)) continue;
      open.pop();
      await reader.close();
    }
  } finally {
    for (const { reader } of open) await reader.close();
  }
}

/** Handles the next entries of a folder; false once it has no more. */
async function readEntries(
  { root, add, omit }: FolderWalk,
  { reader, segments, relative: folder, below }: OpenFolder,
): Promise<boolean> {
  const entries = await reader.next(ENTRIES).catch(() => null);
  if (!entries) {
    omit(folder, "unreadable");
    return false;
  }
  const looked = await Promise.all(
    entries.map(async ({ name, kind }) => {
      if (kind !== "file" && kind !== "unknown") return { kind, stats: null };
      const stats = await fs.lstat(path.join(root, ...segments, name)).catch(() => null);
      if (kind === "file" || !stats) return { kind: "file" as const, stats };
      return {
        kind: stats.isSymbolicLink()
          ? ("link" as const)
          : stats.isDirectory()
            ? ("folder" as const)
            : stats.isFile()
              ? ("file" as const)
              : ("special" as const),
        stats,
      };
    }),
  );
  for (const [index, { name }] of entries.entries()) {
    const { kind, stats } = looked[index]!;
    const relative = folder ? `${folder}/${name}` : name;
    if (name.toLowerCase() === ".git") omit(relative, "git");
    else if (kind === "link") omit(relative, "link");
    else if (kind === "special") omit(relative, "special");
    else if (kind === "file" && name.startsWith(UPLOAD_PREFIX)) omit(relative, "temporary");
    else if (!transferable(relative)) omit(relative, "unreadable");
    else if (kind === "folder") below.push(name);
    else if (stats?.isFile())
      add({
        path: relative,
        size: stats.size,
        executable: (stats.mode & 0o111) !== 0,
        found: true,
      });
    else omit(relative, "unreadable");
  }
  return entries.length > 0;
}
