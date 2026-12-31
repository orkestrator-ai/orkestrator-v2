/**
 * Remembers, per version, which machine a Linux release build was started on,
 * so that a retry and `attach` go back to it from any checkout of this account.
 * `lock` lets one run at a time start a version's build or move it to another
 * machine. Runs on other computers are kept apart by the claim the builder
 * takes on origin (`release-linux-remote.sh`).
 */
import { Database } from "bun:sqlite";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

export type BuilderRecord = {
  host: string;
  checkout: string;
  /** The run that wrote this; only that run may change it later. */
  owner: string;
  /** False until the builder says that the build runs. */
  started: boolean;
  /** The build was seen to end well. */
  finished: boolean;
};

function errorCode(error: unknown): string | undefined {
  return error instanceof Error && "code" in error ? String(error.code) : undefined;
}

export class BuilderRecords {
  constructor(private readonly directory: string) {}

  file(version: string): string {
    return path.join(this.directory, `${version}.json`);
  }

  read(version: string): BuilderRecord | null {
    let text: string;
    try {
      text = readFileSync(this.file(version), "utf8");
    } catch (error) {
      if (errorCode(error) === "ENOENT") return null;
      throw error;
    }
    try {
      const value = JSON.parse(text) as Partial<BuilderRecord>;
      if (typeof value.host === "string" && typeof value.checkout === "string") {
        return {
          host: value.host,
          checkout: value.checkout,
          owner: typeof value.owner === "string" ? value.owner : "",
          started: value.started === true,
          finished: value.finished === true,
        };
      }
    } catch {
      // Reported below: guessing here could start a second build elsewhere.
    }
    throw new Error(
      `${this.file(version)} is unreadable. It names the machine that builds v${version}; correct or delete it once you know no build is running.`,
    );
  }

  /**
   * Takes the version's lock and returns what releases it, or null while
   * another run holds it. SQLite holds it as a file lock, which the system
   * drops when the process dies, so a killed run never leaves one behind.
   */
  lock(version: string): (() => void) | null {
    mkdirSync(this.directory, { recursive: true });
    const database = new Database(path.join(this.directory, `${version}.lock`), { create: true });
    try {
      database.run("PRAGMA busy_timeout = 0");
      database.run("BEGIN EXCLUSIVE");
    } catch (error) {
      database.close();
      if (errorCode(error)?.startsWith("SQLITE_BUSY")) return null;
      throw error;
    }
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      database.run("ROLLBACK");
      database.close();
    };
  }

  save(version: string, record: BuilderRecord): void {
    renameSync(this.writeTemporary(version, record), this.file(version));
  }

  remove(version: string): void {
    rmSync(this.file(version), { force: true });
  }

  private writeTemporary(version: string, record: BuilderRecord): string {
    mkdirSync(this.directory, { recursive: true });
    const temporary = `${this.file(version)}.${process.pid}.${crypto.randomUUID()}`;
    writeFileSync(temporary, `${JSON.stringify(record, null, 2)}\n`);
    return temporary;
  }
}
