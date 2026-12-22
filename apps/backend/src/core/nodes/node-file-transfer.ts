import { randomUUID } from "node:crypto";

import {
  nodeFilesApi,
  readNodeFilesCommand,
  writeNodeFilesCommand,
  type NodeFilesApi,
} from "@orkestrator/protocol/contract/domains/node-files";
import { incompatibility } from "@orkestrator/protocol/contract/errors";

import { NODE_FILE_BATCH_FILES, type InlineNodeFile } from "./node-file-batch.js";
import { NODE_FILE_CHUNK_BYTES, type NodeFileScope } from "./node-files.js";

/**
 * The command node's file-transfer framework: copies files between nodes
 * (including this one), in bounded chunks, verified by size and SHA-256 at
 * the destination, which writes atomically and never shows a partial file.
 *
 * Small files travel many to a call (`node-file-batch.ts`); a large file, a
 * guarded one and a node without the batch commands go one file at a time.
 * Either way the next read runs while the last one is being written, holding
 * at most one batch or chunk ahead.
 *
 * Content travels backend to backend only. It is never put in a log, a
 * receipt, an event or a model's context; a receipt records which files
 * moved, their sizes and hashes, who asked, and how it ended.
 */

export const MAX_TRANSFER_FILES = 1_000;
export const MAX_TRANSFER_BYTES = 256 * 1024 * 1024;
const MAX_RECEIPTS = 200;

export interface TransferEndpoint {
  nodeId: string;
  scope: NodeFileScope;
}

export interface TransferReceipt {
  transferId: string;
  from: TransferEndpoint;
  to: TransferEndpoint;
  files: Array<{ path: string; destination: string; bytes: number; sha256: string }>;
  /** Files left alone because the destination already had them (`skipExisting`). */
  skipped?: string[];
  bytes: number;
  actor: string;
  startedAt: string;
  finishedAt?: string;
  status: "running" | "completed" | "failed";
  error?: { code: string; message: string };
}

/** A destination refusing to replace a file (locally the code; through a node link, the text). */
function isExistsError(error: unknown): boolean {
  return (
    (error as { code?: unknown } | null)?.code === "exists" ||
    (error instanceof Error && error.message.endsWith("already exists there."))
  );
}

/** Runs one file command on a node (this one locally, others through the node link). */
export type NodeFileInvoker = (
  nodeId: string,
) => <T>(command: string, args: Record<string, unknown>) => Promise<T>;

/** The `node-files` API on one node: its domain client (plan item 1010), or this node's own commands. */
export type NodeFilesFor = (nodeId: string) => NodeFilesApi;

/** The `node-files` API over a plain invoker, without a contract envelope. */
export function nodeFilesOverInvoker(
  invoke: <T>(command: string, args: Record<string, unknown>) => Promise<T>,
): NodeFilesApi {
  return nodeFilesApi((def, args) => invoke(def.name, args as Record<string, unknown>));
}

export interface TransferInput {
  from: TransferEndpoint;
  to: TransferEndpoint;
  files: string[];
  toDirectory?: string;
  overwrite: boolean;
  /** With `overwrite` off: leave a file the destination already has and go on. */
  skipExisting?: boolean;
  /**
   * Per source path: replace the destination only while its SHA-256 is
   * still this, or while it is still absent (`null`). Send it only to a node
   * that advertises `node-file-sync`; an older one ignores it.
   */
  expectedDestinationSha256?: Readonly<Record<string, string | null>>;
  expectedSourceSha256?: Readonly<Record<string, string>>;
  actor: string;
  /** Called after each file is copied or skipped, for progress. */
  onFile?: (file: { path: string; bytes: number; skipped: boolean }) => void;
}

function coded(message: string, code: string): Error {
  return Object.assign(new Error(message), { code });
}

/** The node predates a batch command; nothing ran there. */
function predates(error: unknown, command: string): boolean {
  return incompatibility(error, command)?.code === "unknown-command";
}

/** A lost answer to a write that may have published files. */
function unconfirmedCommit(error: unknown): unknown {
  return (error as { code?: unknown } | null)?.code === "outcome-unknown"
    ? coded("The destination did not confirm the commit. Compare again.", "commit-outcome-unknown")
    : error;
}

/**
 * Starts a read whose result is awaited later, after a write that may fail
 * first. The rejection still reaches whoever awaits it; without a reader it is
 * not an unhandled one, which would end the process.
 */
function ahead<T>(read: Promise<T>): Promise<T> {
  read.catch(() => undefined);
  return read;
}

type SourceFile = { path: string; size: number; sha256: string; executable: boolean };

/** One transfer in progress: fills `receipt` file by file, in the order asked. */
class TransferRun {
  private batchReads: boolean;
  private batchWrites = true;

  constructor(
    private readonly input: TransferInput,
    private readonly receipt: TransferReceipt,
    private readonly source: NodeFilesApi,
    private readonly destination: NodeFilesApi,
  ) {
    // A guarded write checks each destination against what the user compared.
    this.batchReads = input.expectedDestinationSha256 === undefined;
  }

  async copy(): Promise<void> {
    const { files } = this.input;
    let index = 0;
    let next = ahead(this.readBatch(0));
    while (index < files.length) {
      const batch = await next;
      const following = index + Math.max(1, batch.length);
      if (batch.length > 0) {
        next = ahead(this.readBatch(following));
        await this.writeBatch(batch.map((file, at) => ({ ...file, path: files[index + at]! })));
      } else {
        await this.copyFile(files[index]!);
        next = ahead(this.readBatch(following));
      }
      index = following;
    }
  }

  private target(path: string): string {
    const { toDirectory } = this.input;
    return toDirectory ? `${toDirectory.replace(/\/+$/, "")}/${path}` : path;
  }

  /** The next files whole, or none: then the next one is copied on its own. */
  private async readBatch(from: number): Promise<InlineNodeFile[]> {
    const paths = this.input.files.slice(from, from + NODE_FILE_BATCH_FILES);
    if (!this.batchReads || paths.length === 0) return [];
    try {
      const read = await this.source.readBatch({ scope: this.input.from.scope, paths });
      return read.files.slice(0, paths.length);
    } catch (error) {
      if (!predates(error, readNodeFilesCommand.name)) throw error;
      this.batchReads = false;
      return [];
    }
  }

  private async writeBatch(batch: Array<InlineNodeFile & { path: string }>): Promise<void> {
    // Files before one that cannot be copied are still copied, then it fails.
    const ready: Array<{ file: SourceFile; contentBase64: string }> = [];
    let refused: unknown;
    let bytes = 0;
    for (const { path, sha256, contentBase64 } of batch) {
      const size = Buffer.byteLength(contentBase64, "base64");
      try {
        this.admit({ path, size, sha256 }, bytes);
      } catch (error) {
        refused = error;
        break;
      }
      bytes += size;
      ready.push({ file: { path, size, sha256, executable: false }, contentBase64 });
    }
    if (ready.length > 0) await this.writeInline(ready);
    if (refused) throw refused;
  }

  private async writeInline(
    ready: Array<{ file: SourceFile; contentBase64: string }>,
  ): Promise<void> {
    const results = this.batchWrites
      ? await this.destination
          .writeBatch({
            scope: this.input.to.scope,
            files: ready.map(({ file, contentBase64 }) => ({
              path: this.target(file.path),
              sha256: file.sha256,
              contentBase64,
            })),
            overwrite: this.input.overwrite,
            skipExisting: this.input.skipExisting === true,
          })
          .then((answer) => answer.files)
          .catch((error: unknown) => {
            if (!predates(error, writeNodeFilesCommand.name)) throw unconfirmedCommit(error);
            this.batchWrites = false;
            return null;
          })
      : null;
    if (!results) {
      // An older destination: the content is here already, so only write it.
      for (const { file, contentBase64 } of ready)
        await this.writeFile(file, () => Promise.resolve(contentBase64));
      return;
    }
    for (const [at, { file }] of ready.entries()) {
      const result = results[at];
      if (result?.status === "written") this.copied(file.path, file.size, file.sha256);
      else if (result?.status === "exists") this.skipped(file.path, file.size);
      else {
        const message = result?.message ?? `${this.target(file.path)} was not written there.`;
        throw result?.code ? coded(message, result.code) : new Error(message);
      }
    }
  }

  /** One file on its own: a large one in chunks, or any file of a node without batches. */
  private async copyFile(path: string): Promise<void> {
    const { scope } = this.input.from;
    const stat = await this.source.stat({ scope, path });
    this.admitVersion(path, stat.sha256);
    if (!stat.exists || stat.size === undefined || !stat.sha256) {
      throw coded(`${path} does not exist at the source.`, "not-found");
    }
    const file = {
      path,
      size: stat.size,
      sha256: stat.sha256,
      executable: stat.executable === true,
    };
    this.admit(file, 0);
    await this.writeFile(file, async (offset) => {
      const chunk = await this.source.read({ scope, path, offset, length: NODE_FILE_CHUNK_BYTES });
      return chunk.contentBase64 ?? "";
    });
  }

  private async writeFile(
    file: SourceFile,
    read: (offset: number) => Promise<string>,
  ): Promise<void> {
    const { input, destination } = this;
    const { path, size } = file;
    const target = this.target(path);
    const expected = input.expectedDestinationSha256;
    let uploadId: string;
    try {
      const begun = await destination.beginWrite({
        scope: input.to.scope,
        path: target,
        size,
        sha256: file.sha256,
        overwrite: input.overwrite,
        ...(expected && Object.hasOwn(expected, path)
          ? { expectedSha256: expected[path], executable: file.executable }
          : {}),
      });
      if (!begun.uploadId) throw new Error(`${target} could not be opened there.`);
      uploadId = begun.uploadId;
    } catch (error) {
      if (!input.overwrite && input.skipExisting && isExistsError(error)) {
        this.skipped(path, size);
        return;
      }
      throw error;
    }
    try {
      let offset = 0;
      let next = size > 0 ? ahead(read(0)) : null;
      while (next) {
        const contentBase64 = await next;
        const bytes = Buffer.byteLength(contentBase64, "base64");
        if (bytes === 0) break;
        offset += bytes;
        next = offset < size ? ahead(read(offset)) : null;
        await destination.appendWrite({ uploadId, contentBase64 });
      }
      const committed = await destination.commitWrite({ uploadId }).catch((error: unknown) => {
        throw unconfirmedCommit(error);
      });
      this.copied(path, committed.bytes ?? offset, committed.sha256 ?? file.sha256);
    } catch (error) {
      await destination.abortWrite({ uploadId }).catch(() => undefined);
      throw error;
    }
  }

  private admitVersion(path: string, sha256: string | undefined): void {
    const expected = this.input.expectedSourceSha256?.[path];
    if (expected !== undefined && expected !== sha256)
      throw coded(`${path} changed there since it was compared.`, "changed");
  }

  /** Refuses a source file that changed, or one past the transfer's bound with `pending` bytes. */
  private admit(file: Pick<SourceFile, "path" | "size" | "sha256">, pending: number): void {
    this.admitVersion(file.path, file.sha256);
    if (this.receipt.bytes + pending + file.size > MAX_TRANSFER_BYTES)
      throw coded("A transfer is at most 256 MiB.", "too-large");
  }

  private copied(path: string, bytes: number, sha256: string): void {
    this.receipt.files.push({ path, destination: this.target(path), bytes, sha256 });
    this.receipt.bytes += bytes;
    this.input.onFile?.({ path, bytes, skipped: false });
  }

  private skipped(path: string, bytes: number): void {
    (this.receipt.skipped ??= []).push(path);
    this.input.onFile?.({ path, bytes, skipped: true });
  }
}

export class NodeFileTransfer {
  private receipts: TransferReceipt[] = [];
  private loaded = false;

  constructor(
    private readonly options: {
      invokerFor: NodeFileInvoker;
      /** The file commands per node through its domain client; `invokerFor` otherwise. */
      filesFor?: NodeFilesFor;
      load?(): Promise<unknown>;
      save?(receipts: TransferReceipt[]): Promise<void>;
      now?: () => number;
    },
  ) {}

  private files(nodeId: string): NodeFilesApi {
    return this.options.filesFor?.(nodeId) ?? nodeFilesOverInvoker(this.options.invokerFor(nodeId));
  }

  private iso(): string {
    return new Date((this.options.now ?? Date.now)()).toISOString();
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    const raw = await this.options.load?.().catch(() => null);
    if (Array.isArray(raw)) this.receipts = (raw as TransferReceipt[]).slice(-MAX_RECEIPTS);
  }

  async list(): Promise<TransferReceipt[]> {
    await this.ensureLoaded();
    return structuredClone(this.receipts);
  }

  /**
   * Copy files. `files` are paths in the source scope; each lands at the
   * same relative path under `to` (or under `toDirectory`). Stops at the
   * first failure; files already copied stay copied and are listed.
   */
  async transfer(input: TransferInput): Promise<TransferReceipt> {
    await this.ensureLoaded();
    if (input.files.length === 0) throw new Error("Name at least one file to transfer.");
    if (input.files.length > MAX_TRANSFER_FILES)
      throw new Error("At most 1,000 files per transfer.");
    const receipt: TransferReceipt = {
      transferId: randomUUID(),
      from: structuredClone(input.from),
      to: structuredClone(input.to),
      files: [],
      bytes: 0,
      actor: input.actor.slice(0, 200),
      startedAt: this.iso(),
      status: "running",
    };
    try {
      await new TransferRun(
        input,
        receipt,
        this.files(input.from.nodeId),
        this.files(input.to.nodeId),
      ).copy();
      receipt.status = "completed";
    } catch (error) {
      receipt.status = "failed";
      receipt.error = {
        code:
          typeof (error as { code?: unknown }).code === "string"
            ? (error as { code: string }).code
            : "failed",
        // Messages here name paths and limits only; never file content.
        message: (error instanceof Error ? error.message : String(error)).slice(0, 300),
      };
    }
    receipt.finishedAt = this.iso();
    this.receipts = [...this.receipts, receipt].slice(-MAX_RECEIPTS);
    await this.options.save?.(this.receipts).catch(() => undefined);
    return structuredClone(receipt);
  }
}
