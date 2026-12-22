import { createHash } from "node:crypto";

import { NODE_FILE_CHUNK_BYTES, type NodeFiles, type NodeFileScope } from "./node-files.js";

/**
 * Several small files looked up, read or written in one node call
 * (`check_node_files`, `read_node_files`, `write_node_files`), so a transfer of many small files costs a few round
 * trips instead of five per file. Built only on {@link NodeFiles}' own
 * operations: every path, scope, size, hash and publication check is the one a
 * single file gets.
 */

/**
 * Bounds of one batch. Both ends enforce them, and nodes of different releases
 * talk to each other: a sender may lower them, but raising one needs a node
 * that says it accepts more.
 */
export const NODE_FILE_BATCH_FILES = 200;
export const NODE_FILE_BATCH_BYTES = NODE_FILE_CHUNK_BYTES;
/**
 * A batch read answers with what it has after this long, well inside the node
 * link's request timeout: a container's files are read by one exec each.
 */
export const NODE_FILE_BATCH_READ_MS = 10_000;

export interface InlineNodeFile {
  sha256: string;
  contentBase64: string;
}

export type NodeFileBatchWriteResult = {
  status: "written" | "exists" | "failed";
  code?: string;
  message?: string;
};

function errorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : undefined;
}

/**
 * The leading run of `paths` that fits the bounds, whole. The first file that
 * is too large, unreadable or past them ends the run: the caller reads that
 * one on its own, where its error is reported as it always was.
 */
export async function readNodeFileBatch(
  files: Pick<NodeFiles, "read">,
  scope: NodeFileScope,
  paths: readonly string[],
  options: { budgetMs?: number } = {},
): Promise<{ files: InlineNodeFile[] }> {
  const deadline = performance.now() + (options.budgetMs ?? NODE_FILE_BATCH_READ_MS);
  const inline: InlineNodeFile[] = [];
  let remaining = NODE_FILE_BATCH_BYTES;
  for (const path of paths.slice(0, NODE_FILE_BATCH_FILES)) {
    if (remaining === 0 || (inline.length > 0 && performance.now() >= deadline)) break;
    const chunk = await files.read(scope, path, 0, remaining).catch(() => null);
    if (!chunk?.eof) break;
    const content = Buffer.from(chunk.contentBase64, "base64");
    if (content.length !== chunk.size) break;
    remaining -= content.length;
    inline.push({
      sha256: createHash("sha256").update(content).digest("hex"),
      contentBase64: chunk.contentBase64,
    });
  }
  return { files: inline };
}

/** Which of `paths` a write that may not overwrite would leave alone, one answer per path. */
export async function checkNodeFileBatch(
  files: Pick<NodeFiles, "existingSize">,
  scope: NodeFileScope,
  paths: readonly string[],
): Promise<{ files: Array<{ exists: boolean; size?: number }> }> {
  if (paths.length > NODE_FILE_BATCH_FILES) throw new Error("At most 200 files per batch.");
  const found: Array<{ exists: boolean; size?: number }> = [];
  for (const path of paths) {
    const size = await files.existingSize(scope, path);
    found.push(size === null ? { exists: false } : { exists: true, size });
  }
  return { files: found };
}

/** Write `files` in order, stopping at the first failure; one result per file reached. */
export async function writeNodeFileBatch(
  files: Pick<NodeFiles, "beginWrite" | "appendWrite" | "commitWrite" | "abortWrite">,
  input: {
    scope: NodeFileScope;
    files: ReadonlyArray<InlineNodeFile & { path: string }>;
    overwrite: boolean;
    skipExisting: boolean;
  },
): Promise<{ files: NodeFileBatchWriteResult[] }> {
  if (input.files.length > NODE_FILE_BATCH_FILES) throw new Error("At most 200 files per batch.");
  const total = input.files.reduce(
    (sum, file) => sum + Buffer.byteLength(file.contentBase64, "base64"),
    0,
  );
  if (total > NODE_FILE_BATCH_BYTES) throw new Error("A batch is at most 4 MiB.");
  const results: NodeFileBatchWriteResult[] = [];
  for (const file of input.files) {
    let uploadId: string | undefined;
    try {
      ({ uploadId } = await files.beginWrite({
        scope: input.scope,
        path: file.path,
        size: Buffer.byteLength(file.contentBase64, "base64"),
        sha256: file.sha256,
        overwrite: input.overwrite,
      }));
      if (file.contentBase64) await files.appendWrite(uploadId, file.contentBase64);
      await files.commitWrite(uploadId);
      results.push({ status: "written" });
    } catch (error) {
      const code = errorCode(error);
      // Only a file found there before anything was sent counts as existing,
      // as in a single write; one that appears during the write is a failure.
      if (!uploadId && code === "exists" && !input.overwrite && input.skipExisting) {
        results.push({ status: "exists" });
        continue;
      }
      if (uploadId) await files.abortWrite(uploadId).catch(() => undefined);
      results.push({
        status: "failed",
        ...(code ? { code } : {}),
        // Messages here name paths and limits only; never file content.
        message: (error instanceof Error ? error.message : String(error)).slice(0, 300),
      });
      break;
    }
  }
  return { files: results };
}
