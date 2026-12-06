/**
 * Per-rollout memo of the small facts a session-list entry is built from
 * (efficiency item 2006, B-6).
 *
 * The transcript catalogue re-reads the 64 KiB head of every rollout on disk
 * each time it is rebuilt, and it is rebuilt every few seconds while anything
 * lists sessions. What it derives from a head is a handful of short strings,
 * and a rollout's head changes only when its file does. So the facts are kept
 * per path and reused while the file's size, modification and change times
 * and inode are the ones they were read at; a rebuild then costs one `stat`
 * per unchanged rollout instead of an open and a 64 KiB read.
 *
 * Resident entries are reused without a time-based expiry. When the count or
 * byte budget fills, bypass new admissions so repeated catalogue walks cannot
 * churn the whole resident set. Failed stats and reads are not memoised.
 */
import { stat } from "node:fs/promises";

export const MAX_SESSION_HEAD_MEMO_ENTRIES = 8_192;
export const MAX_SESSION_HEAD_MEMO_BYTES = 8 * 1024 * 1024;

/** What a rollout's head says, before any per-caller fallback is applied. */
export interface SessionHeadFacts {
  id: string;
  /** Built from the first user message; undefined when there is none. */
  transcriptTitle?: string;
  /** `session_meta.timestamp`, when it is a string. */
  timestamp?: string;
  cwd?: string;
  parentThreadId?: string;
  agentPath?: string;
}

interface FileIdentity {
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  ino: number;
}

interface MemoEntry extends FileIdentity {
  facts: SessionHeadFacts | null;
  bytes: number;
}

const memo = new Map<string, MemoEntry>();
let memoBytes = 0;
let maxEntries = MAX_SESSION_HEAD_MEMO_ENTRIES;
let maxBytes = MAX_SESSION_HEAD_MEMO_BYTES;
let headReads = 0;

function sameFile(entry: FileIdentity, current: FileIdentity): boolean {
  return (
    entry.size === current.size &&
    entry.mtimeMs === current.mtimeMs &&
    entry.ctimeMs === current.ctimeMs &&
    entry.ino === current.ino
  );
}

/** UTF-16 strings at two bytes a unit, plus a fixed allowance per entry. */
function estimateBytes(path: string, facts: SessionHeadFacts | null): number {
  let units = path.length;
  if (facts) {
    for (const value of Object.values(facts)) {
      if (typeof value === "string") units += value.length;
    }
  }
  return units * 2 + 160;
}

function forget(path: string): void {
  const entry = memo.get(path);
  if (!entry) return;
  memo.delete(path);
  memoBytes -= entry.bytes;
}

/**
 * The head facts of `path`, from the memo when the file is unchanged since
 * they were read, otherwise from `readHead`. A successful headerless read
 * returns null; an I/O failure returns undefined and is eligible for retry.
 */
export async function readSessionHeadFacts(
  path: string,
  readHead: (path: string) => Promise<SessionHeadFacts | null | undefined>,
): Promise<SessionHeadFacts | null> {
  let identity: FileIdentity;
  try {
    const info = await stat(path);
    identity = { size: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs, ino: info.ino };
  } catch {
    // Gone or unreadable: nothing worth remembering, and the reader reports
    // the same absence it always did.
    forget(path);
    headReads += 1;
    return (await readHead(path)) ?? null;
  }
  const cached = memo.get(path);
  if (cached && sameFile(cached, identity)) return cached.facts;
  forget(path);
  headReads += 1;
  const facts = await readHead(path);
  if (facts === undefined) return null;
  const bytes = estimateBytes(path, facts);
  // A concurrent read may already have admitted this path.
  if (memo.has(path) || memo.size >= maxEntries || memoBytes + bytes > maxBytes) return facts;
  memo.set(path, { ...identity, facts, bytes });
  memoBytes += bytes;
  return facts;
}

export function getSessionHeadMemoStatsForTesting(): {
  entries: number;
  bytes: number;
  headReads: number;
} {
  return { entries: memo.size, bytes: memoBytes, headReads };
}

/** Smaller bounds for a test; no argument restores the defaults. Also resets. */
export function resetSessionHeadMemoForTesting(limits?: {
  entries?: number;
  bytes?: number;
}): void {
  memo.clear();
  memoBytes = 0;
  headReads = 0;
  maxEntries = limits?.entries ?? MAX_SESSION_HEAD_MEMO_ENTRIES;
  maxBytes = limits?.bytes ?? MAX_SESSION_HEAD_MEMO_BYTES;
}
