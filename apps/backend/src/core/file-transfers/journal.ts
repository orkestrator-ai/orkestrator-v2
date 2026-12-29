import { chmodSync, mkdirSync } from "node:fs";
import path from "node:path";
import { Database } from "bun:sqlite";

import { fatal } from "./errors.js";

/**
 * What survives a restart: for each transfer this machine takes part in, its
 * files and the blocks of the open ones that were verified and written; on
 * the command node also the transfer's record.
 *
 * A file of its own (`node-transfers/journal.sqlite` in the data folder, 0600),
 * because a large transfer writes to it several times a second and none of it
 * belongs in a backup. It holds paths, sizes and hashes; never file content,
 * a pass or an address.
 */

export type EndRole = "source" | "destination";

export const FILE_WAITING = 0;
export const FILE_OPEN = 1;
/** Verified and about to be put in place: a restart checks whether it was. */
export const FILE_PUBLISHING = 2;
export const FILE_DONE = 3;
/** Left alone, because the destination already had it. */
export const FILE_KEPT = 4;
/** In a folder when it was listed, and gone or unreadable when its turn came. */
export const FILE_GONE = 5;

export interface JournalFile {
  file: number;
  /** Relative to the scope at this end. */
  path: string;
  size: number;
  executable: boolean;
  status: number;
  version: string | null;
  sha256: string | null;
  restarts: number;
  /** Found in a folder rather than named. */
  found: boolean;
  /**
   * The SHA-256 the caller compared: of the source file at the source, of the
   * file to replace at the destination, where "" means it must be absent.
   */
  expected: string | null;
}

export type NewJournalFile = Pick<JournalFile, "file" | "path" | "size" | "executable"> &
  Partial<Pick<JournalFile, "found" | "expected">>;

export interface JournalTotals {
  files: number;
  bytes: number;
  filesDone: number;
  bytesDone: number;
  filesKept: number;
  bytesKept: number;
  filesGone: number;
  bytesGone: number;
}

interface FileRow {
  file: number;
  path: string;
  size: number;
  executable: number;
  status: number;
  version: string | null;
  sha256: string | null;
  restarts: number;
  found: number;
  expected: string | null;
}

function fileOf(row: FileRow): JournalFile {
  return { ...row, executable: row.executable !== 0, found: row.found !== 0 };
}

const COLUMNS = "file, path, size, executable, status, version, sha256, restarts, found, expected";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS ends (
  id TEXT NOT NULL, role TEXT NOT NULL, meta TEXT NOT NULL, updated_at INTEGER NOT NULL,
  omitted INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (id, role)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS files (
  id TEXT NOT NULL, role TEXT NOT NULL, file INTEGER NOT NULL, path TEXT NOT NULL,
  size INTEGER NOT NULL, executable INTEGER NOT NULL, status INTEGER NOT NULL DEFAULT 0,
  version TEXT, sha256 TEXT, restarts INTEGER NOT NULL DEFAULT 0,
  found INTEGER NOT NULL DEFAULT 0, expected TEXT,
  PRIMARY KEY (id, role, file)) WITHOUT ROWID;
CREATE UNIQUE INDEX IF NOT EXISTS files_by_path ON files (id, role, path);
CREATE TABLE IF NOT EXISTS published (
  id TEXT NOT NULL, path TEXT NOT NULL, size INTEGER NOT NULL, sha256 TEXT NOT NULL,
  PRIMARY KEY (id, path)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS blocks (
  id TEXT NOT NULL, file INTEGER NOT NULL, block INTEGER NOT NULL, hash BLOB NOT NULL,
  PRIMARY KEY (id, file, block)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS omitted (
  id TEXT NOT NULL, path TEXT NOT NULL, reason TEXT NOT NULL, PRIMARY KEY (id, path)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS records (
  id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, record TEXT NOT NULL) WITHOUT ROWID;
`;

export class TransferJournal {
  private readonly db: Database;

  constructor(directory: string) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const file = path.join(directory, "journal.sqlite");
    this.db = new Database(file, { create: true, strict: true });
    chmodSync(file, 0o600);
    // A power loss may drop the newest commits. They only claim blocks that
    // were synced first, so what is left still holds; the blocks are sent again.
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
    this.db.exec("PRAGMA busy_timeout = 2000; PRAGMA journal_size_limit = 8388608;");
    this.db.exec(SCHEMA);
  }

  close(): void {
    this.db.close();
  }

  /*
   * Ends
   */

  saveEnd(id: string, role: EndRole, meta: object, now: number): void {
    this.db
      .query(
        `INSERT INTO ends (id, role, meta, updated_at) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT (id, role) DO UPDATE SET meta = ?3, updated_at = ?4`,
      )
      .run(id, role, JSON.stringify(meta), now);
  }

  readEnd(id: string, role: EndRole): unknown {
    const row = this.db
      .query<{ meta: string }, [string, string]>("SELECT meta FROM ends WHERE id = ? AND role = ?")
      .get(id, role);
    return row ? (JSON.parse(row.meta) as unknown) : null;
  }

  listEnds(): Array<{ id: string; role: EndRole; meta: unknown; updatedAt: number }> {
    return this.db
      .query<{ id: string; role: EndRole; meta: string; updated_at: number }, []>(
        "SELECT id, role, meta, updated_at FROM ends",
      )
      .all()
      .map((row) => ({
        id: row.id,
        role: row.role,
        meta: JSON.parse(row.meta) as unknown,
        updatedAt: row.updated_at,
      }));
  }

  touchEnd(id: string, role: EndRole, now: number): void {
    this.db.query("UPDATE ends SET updated_at = ? WHERE id = ? AND role = ?").run(now, id, role);
  }

  removeEnd(id: string, role: EndRole): void {
    this.db.transaction(() => {
      this.db.query("DELETE FROM ends WHERE id = ? AND role = ?").run(id, role);
      this.db.query("DELETE FROM files WHERE id = ? AND role = ?").run(id, role);
      if (role === "destination") {
        this.db.query("DELETE FROM blocks WHERE id = ?").run(id);
        this.db.query("DELETE FROM published WHERE id = ?").run(id);
      } else this.db.query("DELETE FROM omitted WHERE id = ?").run(id);
    })();
  }

  /*
   * Files
   */

  /**
   * Adds a page of the list. A page that is there already changes nothing;
   * another path under a known number, or a path twice, is refused.
   */
  addFiles(id: string, role: EndRole, files: readonly NewJournalFile[]): void {
    const insert = this.db.query(
      `INSERT INTO files (id, role, file, path, size, executable, found, expected)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8 WHERE NOT EXISTS
         (SELECT 1 FROM files WHERE id = ?1 AND role = ?2 AND file = ?3 AND path = ?4)`,
    );
    try {
      this.db.transaction(() => {
        for (const file of files)
          insert.run(
            id,
            role,
            file.file,
            file.path,
            file.size,
            file.executable ? 1 : 0,
            file.found ? 1 : 0,
            file.expected ?? null,
          );
      })();
    } catch (error) {
      if (String((error as { code?: unknown }).code).startsWith("SQLITE_CONSTRAINT"))
        throw fatal("ambiguous-list", "The list of files names one of them twice.");
      throw error;
    }
  }

  clearFiles(id: string, role: EndRole): void {
    this.db.transaction(() => {
      this.db.query("DELETE FROM files WHERE id = ? AND role = ?").run(id, role);
      if (role === "destination") return;
      this.db.query("DELETE FROM omitted WHERE id = ?").run(id);
      this.db.query("UPDATE ends SET omitted = 0 WHERE id = ? AND role = ?").run(id, role);
    })();
  }

  /**
   * The source built its list anew, so the numbers of this one mean nothing
   * any more. Files that were put in place are remembered by their path.
   */
  forgetList(id: string): void {
    this.db.transaction(() => {
      this.db
        .query(
          `INSERT OR REPLACE INTO published (id, path, size, sha256)
           SELECT id, path, size, sha256 FROM files
           WHERE id = ? AND role = 'destination' AND status IN (?, ?) AND sha256 IS NOT NULL`,
        )
        .run(id, FILE_PUBLISHING, FILE_DONE);
      this.db.query("DELETE FROM files WHERE id = ? AND role = 'destination'").run(id);
      this.db.query("DELETE FROM blocks WHERE id = ?").run(id);
    })();
  }

  /** What an earlier list of this transfer put in place, among these paths. */
  publishedAmong(
    id: string,
    paths: readonly string[],
  ): Array<{ path: string; size: number; sha256: string }> {
    const any = this.db
      .query<{ path: string }, [string]>("SELECT path FROM published WHERE id = ? LIMIT 1")
      .get(id);
    if (!any) return [];
    const one = this.db.query<{ path: string; size: number; sha256: string }, [string, string]>(
      "SELECT path, size, sha256 FROM published WHERE id = ? AND path = ?",
    );
    return paths.flatMap((each) => one.get(id, each) ?? []);
  }

  forgetPublished(id: string, path: string): void {
    this.db.query("DELETE FROM published WHERE id = ? AND path = ?").run(id, path);
  }

  file(id: string, role: EndRole, file: number): JournalFile | null {
    const row = this.db
      .query<FileRow, [string, string, number]>(
        `SELECT ${COLUMNS}
         FROM files WHERE id = ? AND role = ? AND file = ?`,
      )
      .get(id, role, file);
    return row ? fileOf(row) : null;
  }

  /** Files after `after`, in order; only unfinished ones with `unfinished`. */
  filesAfter(
    id: string,
    role: EndRole,
    after: number,
    limit: number,
    unfinished = false,
  ): JournalFile[] {
    return this.db
      .query<FileRow, [string, string, number, number, number]>(
        `SELECT ${COLUMNS}
         FROM files WHERE id = ? AND role = ? AND file > ? AND status < ?
         ORDER BY file LIMIT ?`,
      )
      .all(id, role, after, unfinished ? FILE_DONE : FILE_GONE + 1, limit)
      .map(fileOf);
  }

  /** Files after `after` that are in place or were left alone, in order. */
  presentAfter(id: string, after: number, limit: number): JournalFile[] {
    return this.db
      .query<FileRow, [string, number, number, number, number]>(
        `SELECT ${COLUMNS}
         FROM files WHERE id = ? AND role = 'destination' AND file > ? AND status IN (?, ?)
         ORDER BY file LIMIT ?`,
      )
      .all(id, after, FILE_DONE, FILE_KEPT, limit)
      .map(fileOf);
  }

  openFiles(id: string): JournalFile[] {
    return this.db
      .query<FileRow, [string, number, number]>(
        `SELECT ${COLUMNS}
         FROM files WHERE id = ? AND role = 'destination' AND status IN (?, ?)`,
      )
      .all(id, FILE_OPEN, FILE_PUBLISHING)
      .map(fileOf);
  }

  updateFile(
    id: string,
    role: EndRole,
    file: number,
    change: Partial<Omit<JournalFile, "file" | "path">>,
  ): void {
    const names = Object.keys(change) as Array<keyof typeof change>;
    const values = names.map((name) => {
      const value = change[name];
      return typeof value === "boolean" ? Number(value) : (value ?? null);
    });
    this.db
      .query(
        `UPDATE files SET ${names.map((name) => `${name} = ?`).join(", ")}
         WHERE id = ? AND role = ? AND file = ?`,
      )
      .run(...values, id, role, file);
  }

  /** Continuing counts a file's fresh starts from zero again. */
  forgetRestarts(id: string): void {
    this.db
      .query("UPDATE files SET restarts = 0 WHERE id = ? AND role = 'destination' AND restarts > 0")
      .run(id);
  }

  /** Several small files settled in one commit. */
  settleFiles(
    id: string,
    files: ReadonlyArray<{ file: number; status: number; size: number; sha256: string | null }>,
  ): void {
    const update = this.db.query(
      `UPDATE files SET status = ?, size = ?, sha256 = ?
       WHERE id = ? AND role = 'destination' AND file = ?`,
    );
    this.db.transaction(() => {
      for (const file of files) update.run(file.status, file.size, file.sha256, id, file.file);
    })();
  }

  totals(id: string, role: EndRole): JournalTotals {
    const total: JournalTotals = {
      files: 0,
      bytes: 0,
      filesDone: 0,
      bytesDone: 0,
      filesKept: 0,
      bytesKept: 0,
      filesGone: 0,
      bytesGone: 0,
    };
    const rows = this.db
      .query<{ status: number; files: number; bytes: number }, [string, string]>(
        `SELECT status, COUNT(*) AS files, SUM(size) AS bytes FROM files
         WHERE id = ? AND role = ? GROUP BY status`,
      )
      .all(id, role);
    for (const row of rows) {
      total.files += row.files;
      total.bytes += row.bytes;
      if (row.status === FILE_DONE) {
        total.filesDone += row.files;
        total.bytesDone += row.bytes;
      } else if (row.status === FILE_KEPT) {
        total.filesKept += row.files;
        total.bytesKept += row.bytes;
      } else if (row.status === FILE_GONE) {
        total.filesGone += row.files;
        total.bytesGone += row.bytes;
      }
    }
    return total;
  }

  /*
   * Blocks
   */

  addBlocks(
    id: string,
    file: number,
    blocks: ReadonlyArray<{ block: number; hash: string }>,
  ): void {
    const insert = this.db.query(
      "INSERT OR REPLACE INTO blocks (id, file, block, hash) VALUES (?, ?, ?, ?)",
    );
    this.db.transaction(() => {
      for (const { block, hash } of blocks) insert.run(id, file, block, Buffer.from(hash, "hex"));
    })();
  }

  /** The recorded blocks from `from` to before `to`. */
  blocks(id: string, file: number, from: number, to: number): number[] {
    return this.db
      .query<{ block: number }, [string, number, number, number]>(
        `SELECT block FROM blocks WHERE id = ? AND file = ? AND block >= ? AND block < ?
         ORDER BY block`,
      )
      .all(id, file, from, to)
      .map((row) => row.block);
  }

  countBlocks(id: string, file: number, from: number, to: number): number {
    return this.db
      .query<{ blocks: number }, [string, number, number, number]>(
        `SELECT COUNT(*) AS blocks FROM blocks
         WHERE id = ? AND file = ? AND block >= ? AND block < ?`,
      )
      .get(id, file, from, to)!.blocks;
  }

  /** Forgets every block from `from` on. */
  dropBlocksFrom(id: string, file: number, from: number): void {
    this.db
      .query("DELETE FROM blocks WHERE id = ? AND file = ? AND block >= ?")
      .run(id, file, from);
  }

  blockHash(id: string, file: number, block: number): string | null {
    const row = this.db
      .query<{ hash: Uint8Array }, [string, number, number]>(
        "SELECT hash FROM blocks WHERE id = ? AND file = ? AND block = ?",
      )
      .get(id, file, block);
    return row ? Buffer.from(row.hash).toString("hex") : null;
  }

  dropBlocks(id: string, file: number, blocks?: readonly number[]): void {
    if (!blocks) {
      this.db.query("DELETE FROM blocks WHERE id = ? AND file = ?").run(id, file);
      return;
    }
    const remove = this.db.query("DELETE FROM blocks WHERE id = ? AND file = ? AND block = ?");
    this.db.transaction(() => {
      for (const block of blocks) remove.run(id, file, block);
    })();
  }

  /** Files and verified blocks of the open ones, per file: what an unfinished transfer holds. */
  blockCounts(id: string): Map<number, number> {
    return new Map(
      this.db
        .query<{ file: number; blocks: number }, [string]>(
          "SELECT file, COUNT(*) AS blocks FROM blocks WHERE id = ? GROUP BY file",
        )
        .all(id)
        .map((row) => [row.file, row.blocks]),
    );
  }

  /*
   * What a listing left out
   */

  /** Counts every path left out and names the first `named` of them. */
  addOmitted(id: string, entry: { path: string; reason: string }, named: number): void {
    this.db.transaction(() => {
      this.db
        .query(
          `INSERT OR IGNORE INTO omitted (id, path, reason)
           SELECT ?1, ?2, ?3 WHERE (SELECT COUNT(*) FROM omitted WHERE id = ?1) < ?4`,
        )
        .run(id, entry.path, entry.reason, named);
      this.db
        .query("UPDATE ends SET omitted = omitted + 1 WHERE id = ? AND role = 'source'")
        .run(id);
    })();
  }

  omitted(id: string): { count: number; named: Array<{ path: string; reason: string }> } {
    const count = this.db
      .query<{ omitted: number }, [string]>(
        "SELECT omitted FROM ends WHERE id = ? AND role = 'source'",
      )
      .get(id);
    const named = this.db
      .query<{ path: string; reason: string }, [string]>(
        "SELECT path, reason FROM omitted WHERE id = ? ORDER BY path",
      )
      .all(id);
    return { count: count?.omitted ?? 0, named };
  }

  /*
   * Records (command node)
   */

  saveRecord(id: string, createdAt: number, record: object): void {
    this.db
      .query(
        `INSERT INTO records (id, created_at, record) VALUES (?1, ?2, ?3)
         ON CONFLICT (id) DO UPDATE SET record = ?3`,
      )
      .run(id, createdAt, JSON.stringify(record));
  }

  loadRecords(): unknown[] {
    return this.db
      .query<{ record: string }, []>("SELECT record FROM records ORDER BY created_at")
      .all()
      .map((row) => JSON.parse(row.record) as unknown);
  }

  removeRecord(id: string): void {
    this.db.query("DELETE FROM records WHERE id = ?").run(id);
  }
}
