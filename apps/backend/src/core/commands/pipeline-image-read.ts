import path from "node:path";
import { isBuildPipeline } from "@orkestrator/protocol/build-pipeline";
import type { TranscriptMediaFileRead } from "../native-agent/index.js";
import { readReadableHostFile } from "../path-safety.js";
import { sniffServedMediaMime } from "../transcript-artifacts/index.js";
import type { CommandContext } from "./context.js";

const rasterTypes = new Map([
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".gif", "image/gif"],
  [".webp", "image/webp"],
  [".avif", "image/avif"],
  [".bmp", "image/bmp"],
]);

/**
 * Pipeline transcripts bypass native tool detail references. The client can
 * point to a row, but only the stored provider image read can name a file.
 * Neither Markdown, an attachment nor a container turn grants a host read.
 */
export async function readPipelineImage(
  storage: CommandContext["storage"],
  input: {
    environmentId: string;
    logicalSessionKey: string;
    messageId: string;
    index: number;
    partIndex: number;
    filePath: string;
  },
): Promise<TranscriptMediaFileRead> {
  const { environmentId, logicalSessionKey, messageId, index, partIndex, filePath } = input;
  const denied = new Error("Temporary image preview unavailable");
  const mime = rasterTypes.get(path.extname(filePath).toLowerCase());
  const separator = logicalSessionKey.indexOf(":");
  if (
    !mime ||
    !filePath.startsWith("/tmp/") ||
    path.resolve(filePath) !== filePath ||
    separator < 1 ||
    !Number.isSafeInteger(index) ||
    index < 0 ||
    !Number.isSafeInteger(partIndex) ||
    partIndex < 0
  )
    throw denied;

  const record = await storage.getBuildPipeline(logicalSessionKey.slice(0, separator));
  const pipeline = record?.snapshot;
  if (
    record?.environmentId !== environmentId ||
    !isBuildPipeline(pipeline) ||
    pipeline.environmentId !== environmentId ||
    pipeline.environmentType !== "local"
  )
    throw denied;
  const session = pipeline.sessions.find((entry) => entry.sessionKey === logicalSessionKey);
  if (
    !session?.transcript ||
    session.transcript.sdkSessionId !== session.sdkSessionId ||
    index >= session.transcript.messageCount
  )
    throw denied;

  const window = await storage.readBuildPipelineTranscript(record.id, session, {
    fromIndex: index,
    toIndex: index + 1,
  });
  if (window.status !== "found" || window.substituted) throw denied;
  const row = window.messages[0] as Record<string, unknown> | undefined;
  if (row?.role !== "assistant" || row.id !== messageId || !Array.isArray(row.parts)) throw denied;
  // The addressed part, not the first one naming the path: a row can view
  // the same scratch file twice, rewritten in between, and each view keeps
  // its own clock (and its own pin).
  const image = row.parts[partIndex] as Record<string, unknown> | null | undefined;
  if (
    image?.type !== "image" ||
    image.imageSource !== "viewed" ||
    image.filename !== filePath ||
    image.fileUrl !== `file://${filePath}`
  )
    throw denied;

  // A shared scratch name can be reused. Refuse a replacement, even when
  // the first display is long after the original stage finished.
  const started = Date.parse(session.startedAt);
  const timestamp = image.createdAt ?? row.createdAt;
  if (typeof timestamp !== "string") throw denied;
  const viewed = Math.min(Date.parse(timestamp), Date.parse(session.transcript.committedAt));
  if (!Number.isFinite(started) || !Number.isFinite(viewed)) throw denied;
  let modifiedAt: string | undefined;
  const bytes = await readReadableHostFile(filePath, ["/tmp"], {
    afterInitialValidation(stats) {
      if (
        stats.uid !== process.getuid?.() ||
        stats.nlink !== 1 ||
        stats.ctimeMs < started ||
        Math.floor(stats.ctimeMs) > viewed
      )
        throw denied;
      modifiedAt = stats.mtime.toISOString();
    },
  });
  if (sniffServedMediaMime(bytes) !== mime) throw denied;
  return { bytes, modifiedAt };
}
