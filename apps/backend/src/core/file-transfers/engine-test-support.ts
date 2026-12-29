import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { DestinationEnd, type ExistingFiles } from "./destination-end.js";
import type { DestinationFiles, SourceFiles } from "./files.js";
import { FolderDestination, FolderSource } from "./folder-files.js";
import { TransferJournal, type NewJournalFile } from "./journal.js";
import { SourceEnd } from "./source-end.js";
import { SpaceBook } from "./space.js";

/** Test-only: a transfer between two temporary folders of this machine. */

export const MIB = 1024 * 1024;

export function sha256(data: Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(data).digest("hex");
}

export async function fileSha256(file: string): Promise<string> {
  const hash = new Bun.CryptoHasher("sha256");
  for await (const chunk of Bun.file(file).stream()) hash.update(chunk);
  return hash.digest("hex");
}

/** Bytes that do not compress. */
export function noise(size: number): Buffer {
  return randomBytes(size);
}

export class TransferFixture {
  readonly root = mkdtempSync(path.join(tmpdir(), "file-transfer-"));
  readonly from = path.join(this.root, "from");
  readonly to = path.join(this.root, "to");
  journal: TransferJournal;
  private readonly ends: Array<{ close(): Promise<void> }> = [];

  constructor() {
    mkdirSync(this.from);
    mkdirSync(this.to);
    this.journal = new TransferJournal(path.join(this.root, "journal"));
  }

  /** The source and destination of transfer `t`, opened as a (re)start opens them. */
  async ends_(
    paths: string[],
    options: {
      existing?: ExistingFiles;
      source?: (files: SourceFiles) => SourceFiles;
      destination?: (files: DestinationFiles) => DestinationFiles;
      space?: SpaceBook;
      expectedSource?: Record<string, string>;
      expectedDestination?: Record<string, string | null>;
      seal?: boolean;
    } = {},
  ) {
    const { journal, from, to } = this;
    const known = journal.readEnd("t", "destination") as { sealed?: boolean } | null;
    if (!known) {
      journal.saveEnd("t", "source", {}, 0);
      journal.saveEnd("t", "destination", {}, 0);
    }
    const sourceFiles = new FolderSource({ root: async () => from });
    const destinationFiles = new FolderDestination({ root: async () => to });
    const source = new SourceEnd("t", journal, options.source?.(sourceFiles) ?? sourceFiles);
    this.ends.push(source);
    source.start(paths, {
      listed: known !== null,
      expected: options.expectedSource,
      onListed: () => undefined,
    });
    if (!known) {
      for (let after = -1; ;) {
        const page = await source.page(after);
        journal.addFiles(
          "t",
          "destination",
          page.files.map((file): NewJournalFile => {
            const expected = options.expectedDestination?.[file.path];
            return expected === undefined ? file : { ...file, expected: expected ?? "" };
          }),
        );
        if (page.done) break;
        after = page.files.at(-1)?.file ?? after;
      }
    }
    const destination = new DestinationEnd(
      "t",
      journal,
      options.destination?.(destinationFiles) ?? destinationFiles,
      options.space ?? new SpaceBook({ reserve: 0 }),
      { existing: options.existing ?? "fail" },
    );
    this.ends.push(destination);
    if (options.seal !== false) await destination.seal();
    return { source, destination };
  }

  /** The process ends: open files close, the journal is opened again. */
  async restart(): Promise<void> {
    for (const end of this.ends.splice(0)) await end.close();
    this.journal.close();
    this.journal = new TransferJournal(path.join(this.root, "journal"));
  }

  async dispose(): Promise<void> {
    for (const end of this.ends.splice(0)) await end.close();
    this.journal.close();
    rmSync(this.root, { recursive: true, force: true });
  }
}
