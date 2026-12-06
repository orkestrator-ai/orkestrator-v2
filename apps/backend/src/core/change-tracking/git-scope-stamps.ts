/**
 * Stat stamps for the files a scan's shared Git reads depend on (efficiency
 * plan 3003, S-7). A full read of the scan's revisions and diff inputs runs
 * Git; it also records a stamp of every file those answers came from: the
 * configuration files and their includes, `HEAD` and the loose refs it and
 * the pull request's base resolve through, `packed-refs`, the index, the
 * attribute files and the history files. A later scan whose stamps all match
 * reuses those answers and spawns no Git process.
 *
 * A stamp is the file type, size, mtime, ctime, inode and device; a missing
 * file stamps as `-`, so a file that appears is a change. Git writes refs,
 * configuration and the index through a lock file and a rename, which gives
 * each write a new inode. A stamp is recorded only when every file's ctime is
 * older than the start of the read, by a margin wider than the kernel's
 * timestamp tick (two seconds for a whole-second ctime), so a write that
 * raced the read cannot hide behind an unchanged stamp.
 */

import { stat } from "node:fs/promises";
import { runCommandBuffer } from "../shell.js";
import type { WorktreeTarget } from "./worktree-owner.js";

/** The paths a scan's reads came from and their stamps, in the same order. */
export interface GitReadStamps {
  paths: string[];
  values: string[];
}

export const MAX_STAMP_PATHS = 4_096;
export const MAX_STAMP_BYTES = 256 * 1024;
const SETTLE_MS = 50;
const COARSE_SETTLE_MS = 2_000;
const PROBE_TIMEOUT_MS = 5_000;
const MISSING = "-";

/** Global and system configuration files Git reads when they exist. */
export const SYSTEM_CONFIG_FILES = [
  "/etc/gitconfig",
  "/usr/local/etc/gitconfig",
  "/opt/homebrew/etc/gitconfig",
];

/** The loose refs `git rev-parse <name>` tries, in Git's own order (`git help revisions`). */
export function refCandidates(name: string): string[] {
  if (name === "HEAD") return ["HEAD"];
  return [
    name,
    `refs/${name}`,
    `refs/tags/${name}`,
    `refs/heads/${name}`,
    `refs/remotes/${name}`,
    `refs/remotes/${name}/HEAD`,
  ];
}

/** `stampOf(fs, path)` for the container helpers; the host uses {@link localStamp}. */
export const STAMP_JS = String.raw`
function stampOf(fs, p) {
  try {
    const s = fs.statSync(p, { bigint: true });
    return (s.isFile() ? "f" : s.isDirectory() ? "d" : "o") + ":" + s.size + ":" + s.mtimeNs + ":" + s.ctimeNs + ":" + s.ino + ":" + s.dev;
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return ${JSON.stringify(MISSING)};
    throw error;
  }
}
`;

/** Stats the paths read from stdin (a JSON array) and prints their stamps as JSON. */
export const STAMP_PROBE_SCRIPT = String.raw`
const fs = require("node:fs");
${STAMP_JS}
const paths = JSON.parse(fs.readFileSync(0, "utf8"));
if (!Array.isArray(paths) || paths.length > ${MAX_STAMP_PATHS}) process.exit(1);
process.stdout.write(JSON.stringify(paths.map((p) => stampOf(fs, String(p)))));
`;

/** The host's stamp of one path, in {@link STAMP_JS}'s format. */
export async function localStamp(path: string): Promise<string> {
  try {
    const s = await stat(path, { bigint: true });
    const type = s.isFile() ? "f" : s.isDirectory() ? "d" : "o";
    return `${type}:${s.size}:${s.mtimeNs}:${s.ctimeNs}:${s.ino}:${s.dev}`;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return MISSING;
    throw error;
  }
}

/** Whether a stamp list fits the bounds a stored memo and a probe accept. */
export function stampsWithinBounds(paths: readonly string[]): boolean {
  if (paths.length > MAX_STAMP_PATHS) return false;
  let bytes = 0;
  for (const path of paths) bytes += Buffer.byteLength(path) + 4;
  return bytes <= MAX_STAMP_BYTES;
}

/**
 * Whether every stamped file last changed before `readStartedAtMs` (on the
 * clock the stamps were taken with) by more than a timestamp tick.
 */
export function stampsSettled(values: readonly string[], readStartedAtMs: number): boolean {
  if (!Number.isFinite(readStartedAtMs)) return false;
  const started = BigInt(Math.floor(readStartedAtMs)) * 1_000_000n;
  for (const value of values) {
    if (value === MISSING) continue;
    const ctime = value.split(":")[3];
    if (!ctime || !/^\d+$/.test(ctime)) return false;
    const ns = BigInt(ctime);
    const margin = BigInt(ns % 1_000_000_000n === 0n ? COARSE_SETTLE_MS : SETTLE_MS) * 1_000_000n;
    if (ns >= started - margin) return false;
  }
  return true;
}

/** Current stamps of `paths` in the checkout's file system, or null if any cannot be read. */
export async function probeStamps(
  target: WorktreeTarget,
  paths: readonly string[],
): Promise<string[] | null> {
  if (!stampsWithinBounds(paths)) return null;
  if (target.kind === "local") {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        Promise.all(paths.map(localStamp)).catch(() => null),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), PROBE_TIMEOUT_MS);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  const output = await runCommandBuffer(
    "docker",
    ["exec", "-i", target.containerId, "node", "-e", STAMP_PROBE_SCRIPT],
    {
      stdin: JSON.stringify(paths),
      timeoutMs: PROBE_TIMEOUT_MS,
      maxOutputBytes: MAX_STAMP_PATHS * 128 + 1024,
    },
  ).catch(() => null);
  return output ? parseStampValues(output.stdout.toString("utf8"), paths.length) : null;
}

/** A JSON array of `count` stamps, or null. */
export function parseStampValues(output: string, count: number): string[] | null {
  try {
    const values: unknown = JSON.parse(output);
    return Array.isArray(values) &&
      values.length === count &&
      values.every((value) => typeof value === "string")
      ? (values as string[])
      : null;
  } catch {
    return null;
  }
}
