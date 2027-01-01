import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { DestinationEnd, type ExistingFiles } from "./destination-end.js";
import { TransferError } from "./errors.js";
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

/** Replaces some methods of an object whose methods live on its prototype. */
export function withMethods<T extends object>(target: T, methods: Partial<T>): T {
  return new Proxy(target, {
    get(object, key) {
      const replaced = Reflect.get(methods, key) as unknown;
      if (replaced !== undefined) return replaced;
      const value = Reflect.get(object, key) as unknown;
      return typeof value === "function" ? (value.bind(object) as unknown) : value;
    },
  });
}

/** The error a step ends with, which has to be a {@link TransferError}. */
export async function failure(run: Promise<unknown>): Promise<TransferError> {
  try {
    await run;
  } catch (error) {
    if (error instanceof TransferError) return error;
    throw error;
  }
  throw new Error("Expected a failure.");
}

/**
 * Keeps a transfer under way for as long as a test needs, however slow or busy
 * this computer is: a machine serves so many blocks, and requests for more wait
 * there, unanswered, until they are released.
 */
export class BlockGate {
  private hold: { blocks: number; served: Map<string, number>; released: Promise<void> } | null =
    null;

  /** Serves the next `blocks` blocks only; the answer releases the others. */
  holdAfter(blocks: number): () => void {
    const { promise: released, resolve } = Promise.withResolvers<void>();
    this.hold = { blocks, served: new Map(), released };
    return () => {
      this.hold = null;
      resolve();
    };
  }

  /** Before a request is served. A relay asks for each block and writes it: both are counted. */
  async pass(op: string): Promise<void> {
    const { hold } = this;
    if (!hold || (op !== "block" && op !== "write")) return;
    const served = (hold.served.get(op) ?? 0) + 1;
    hold.served.set(op, served);
    if (served > hold.blocks) await hold.released;
  }
}

export class TransferFixture {
  readonly from: string;
  readonly to: string;
  journal: TransferJournal;
  private readonly ends: Array<{ close(): Promise<void> }> = [];

  constructor(readonly root = mkdtempSync(path.join(tmpdir(), "file-transfer-"))) {
    this.from = path.join(root, "from");
    this.to = path.join(root, "to");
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
    const known = journal.readEnd("t", "destination") as { place?: string } | null;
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
      {
        existing: options.existing ?? "fail",
        ...(known?.place ? { place: known.place } : {}),
        onPlace: (place) => this.journal.saveEnd("t", "destination", { place }, 0),
      },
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
