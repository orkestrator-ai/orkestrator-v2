/**
 * `transcript_media_pin` (`@orkestrator/protocol/transcript-media-pins`): the
 * bytes of a local image as the naming message first showed it.
 *
 * A saved pin answers without reading anything. Otherwise the file is read
 * through the backend's existing readers, invoked as the registered
 * commands so their confinement applies unchanged (as
 * `transcript_media_pdf_preview` does):
 * - `read_file_base64` for an absolute host path;
 * - `read_container_file_base64` for a `/workspace` path of the environment's
 *   own container (any other container id is refused).
 * A local pipeline image read can also use the exact temporary file named
 * by its stored provider row (see readPipelineImage), but only after the
 * workspace pin and reader refused the path as outside their roots. That
 * fallback has its own pin identity (stored row and part).
 * Reader errors propagate unchanged, so the renderer reports the same
 * outside-workspace, denied and too-large states it does for a direct read.
 *
 * A coordinator conversation has no environment row. For its runtime id the
 * command serves only the images staged in that coordinator's own attachment
 * directory (see readCoordinatorAttachment), and stores no pin: each staged
 * file is written once, under a fresh unique name or one made from its content
 * (a picture the coordinator shows, `shown-pictures.ts`), and never rewritten,
 * so the file already is the saved copy. That gives a sent or shown image the
 * same resized, cacheable tile an environment image gets. Any other coordinator path is
 * refused, and the renderer reads it directly instead.
 */
import { createHash } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import {
  coordinatorConversationIdFromRuntimeId,
  coordinatorIdFromRuntimeId,
} from "@orkestrator/protocol/coordinator";
import { transcriptMediaPinCommand } from "@orkestrator/protocol/contract/domains/transcripts";
import type {
  TranscriptMediaPinResponse,
  TranscriptMediaPipelineImage,
} from "@orkestrator/protocol/transcript-media-pins";
import type { CommandContext } from "./context.js";
import { isOutsideReadableRootsError } from "../path-safety.js";
import { readPipelineImage } from "./pipeline-image-read.js";
import { coordinatorAttachmentsRoot } from "../storage/coordinators.js";
import type { CommandRegistrar } from "./registry-types.js";
import {
  imageThumbnail,
  containerRelativePath,
  type CommandLookup,
} from "../transcript-artifacts/index.js";
import { transcriptMediaPins, type TranscriptMediaPinResult } from "../native-agent/index.js";

const MAX_IDENTIFIER_LENGTH = 512;
const MAX_PATH_LENGTH = 4_096;

function identifier(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > MAX_IDENTIFIER_LENGTH) {
    throw new Error(`${name} is required`);
  }
  return value;
}

async function invokeReader(
  lookup: CommandLookup,
  name: string,
  args: Record<string, unknown>,
  context: CommandContext,
): Promise<Uint8Array> {
  const handler = lookup(name);
  if (!handler) throw new Error("The file reader is unavailable");
  const base64 = await handler(args as never, context);
  if (typeof base64 !== "string") throw new Error("The file could not be read");
  return new Uint8Array(Buffer.from(base64.trim(), "base64"));
}

/** The untrusted pipeline row hint, or null when it is absent or malformed. */
function pipelineImageHint(value: unknown): TranscriptMediaPipelineImage | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { messageId, messageIndex, partIndex } = value as Record<string, unknown>;
  if (
    typeof messageId !== "string" ||
    !messageId ||
    messageId.length > MAX_IDENTIFIER_LENGTH ||
    typeof messageIndex !== "number" ||
    !Number.isSafeInteger(messageIndex) ||
    messageIndex < 0 ||
    typeof partIndex !== "number" ||
    !Number.isSafeInteger(partIndex) ||
    partIndex < 0
  )
    return null;
  return { messageId, messageIndex, partIndex };
}

/** Informational only: the read itself already passed the reader's confinement. */
async function hostModifiedAt(filePath: string): Promise<string | undefined> {
  const info = await stat(filePath).catch(() => null);
  return info ? info.mtime.toISOString() : undefined;
}

/** Whether `target` is strictly inside `root` (both already resolved). */
function isInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return Boolean(relative) && !relative.startsWith("..") && !path.isAbsolute(relative);
}

/**
 * A coordinator conversation's staged image, read through `read_file_base64`
 * so the host reader's confinement still applies. Only a file under this
 * coordinator's attachment directory (this conversation's, when the runtime
 * id names one) is served; symlinks are resolved before the check. Those
 * files are created exclusively under a random name and never rewritten, so
 * the bytes are reported as `pinned` without storing a second copy, and
 * coordinator deletion, which removes the directory, leaves nothing behind.
 */
async function readCoordinatorAttachment(
  lookup: CommandLookup,
  context: CommandContext,
  runtimeId: string,
  coordinatorId: string,
  filePath: string,
): Promise<{ bytes: Uint8Array; capturedAt: string }> {
  const conversationId = coordinatorConversationIdFromRuntimeId(runtimeId);
  const directory = path.join(
    coordinatorAttachmentsRoot(context.storage.getDataDir()),
    coordinatorId,
    ...(conversationId ? [conversationId] : []),
  );
  const notAttachment = () =>
    new Error("Access denied: the file is not an attachment of this coordinator conversation");
  if (!path.isAbsolute(filePath)) throw notAttachment();
  const [root, target] = await Promise.all([
    realpath(directory).catch(() => null),
    realpath(filePath).catch(() => null),
  ]);
  if (!root || !target || !isInside(root, target)) throw notAttachment();
  const bytes = await invokeReader(lookup, "read_file_base64", { filePath: target }, context);
  const modifiedAt = await hostModifiedAt(target);
  return { bytes, capturedAt: modifiedAt ?? new Date().toISOString() };
}

/** The response for authorized original bytes, resized when a tile was asked for. */
async function pinResponse(
  result: TranscriptMediaPinResult,
  thumbnail: boolean | undefined,
): Promise<TranscriptMediaPinResponse> {
  const bytes = thumbnail ? await imageThumbnail(result.bytes) : result.bytes;
  return {
    ...(thumbnail ? { thumbnail: true } : {}),
    status: result.status,
    capturedAt: result.capturedAt,
    ...(result.fileModifiedAt ? { fileModifiedAt: result.fileModifiedAt } : {}),
    ...(result.reason ? { reason: result.reason } : {}),
    sha256: thumbnail ? createHash("sha256").update(bytes).digest("hex") : result.sha256,
    byteLength: bytes.byteLength,
    dataBase64: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64"),
  };
}

export function registerTranscriptMediaCommands(
  register: CommandRegistrar,
  lookup: CommandLookup,
): void {
  // Tolerant since plan item 7004: keys the definition does not declare are
  // dropped before the handler runs, never refused.
  register(transcriptMediaPinCommand, async (args, context) => {
    const environmentId = identifier(args.environmentId, "environmentId");
    const logicalSessionKey = identifier(args.logicalSessionKey, "logicalSessionKey");
    const messageId = identifier(args.messageId, "messageId");
    const filePath = args.path;
    if (
      typeof filePath !== "string" ||
      !filePath ||
      filePath.length > MAX_PATH_LENGTH ||
      /[\0\r\n]/.test(filePath)
    ) {
      throw new Error("path is required");
    }
    const coordinatorId = coordinatorIdFromRuntimeId(environmentId);
    if (coordinatorId) {
      if (args.containerId !== undefined) {
        throw new Error("Access denied: a coordinator conversation has no container");
      }
      const staged = await readCoordinatorAttachment(
        lookup,
        context,
        environmentId,
        coordinatorId,
        filePath,
      );
      return pinResponse(
        {
          ...staged,
          status: "pinned",
          sha256: createHash("sha256").update(staged.bytes).digest("hex"),
        },
        args.thumbnail,
      );
    }
    const environment = await context.storage.getEnvironment(environmentId);
    if (!environment) throw new Error("Environment not found");

    const pins = transcriptMediaPins(context.storage.getDataDir());
    let result: TranscriptMediaPinResult;
    if (args.containerId !== undefined) {
      if (
        typeof args.containerId !== "string" ||
        !environment.containerId ||
        args.containerId !== environment.containerId
      ) {
        throw new Error("Access denied: the container does not belong to this environment");
      }
      const relative = containerRelativePath(filePath);
      if (!relative) throw new Error("Invalid file path: file is outside the container workspace");
      const containerId = environment.containerId;
      result = await pins.pin(
        { environmentId, logicalSessionKey, messageId, reference: `container:${relative}` },
        async () => ({
          bytes: await invokeReader(
            lookup,
            "read_container_file_base64",
            { containerId, filePath: relative },
            context,
          ),
        }),
      );
    } else {
      if (!filePath.startsWith("/")) throw new Error("A host path must be absolute");
      const hint = pipelineImageHint(args.pipelineImage);
      const pipelineImage =
        hint !== null &&
        filePath.startsWith("/tmp/") &&
        environment.environmentType === "local" &&
        !environment.projectHome &&
        !environment.containerId
          ? hint
          : null;
      try {
        // The workspace identity always comes first, so a worktree hosted
        // under /tmp keeps the pins its messages already hold, and the
        // temporary fallback never runs for a path the normal reader admits.
        result = await pins.pin(
          { environmentId, logicalSessionKey, messageId, reference: `host:${filePath}` },
          async () => {
            const bytes = await invokeReader(lookup, "read_file_base64", { filePath }, context);
            const modifiedAt = await hostModifiedAt(filePath);
            return { bytes, ...(modifiedAt ? { modifiedAt } : {}) };
          },
        );
      } catch (error) {
        if (!pipelineImage || !isOutsideReadableRootsError(error)) throw error;
        // A separate identity: the stored row and its exact part. A plain
        // Markdown reference or another view of the same scratch path in the
        // row can never reuse this saved copy.
        result = await pins.pin(
          {
            environmentId,
            logicalSessionKey,
            messageId: pipelineImage.messageId,
            reference: `pipeline-image:${pipelineImage.messageIndex}:${pipelineImage.partIndex}:${filePath}`,
          },
          () =>
            readPipelineImage(context.storage, {
              environmentId,
              logicalSessionKey,
              messageId: pipelineImage.messageId,
              index: pipelineImage.messageIndex,
              partIndex: pipelineImage.partIndex,
              filePath,
            }),
        );
      }
    }

    // The pin always stores the original. Resize only the authorized bytes,
    // outside the per-environment pin queue.
    return pinResponse(result, args.thumbnail);
  });
}
