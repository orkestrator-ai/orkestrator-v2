import { constants, type Stats } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * Prompt image attachments for the ACP providers.
 *
 * Both `cursor-agent` and `grok` accept ACP `image` content blocks carrying
 * inline base64, so an attached image reaches the model natively instead of
 * depending on the agent choosing to open the path named in the prompt text.
 * Both declare `promptCapabilities.image: true` (Grok since 1.0.67; 1.0.52
 * understated it, see `UNDECLARED_PROMPT_CAPABILITIES`), and the prompt route
 * refuses an image an agent does not declare.
 *
 * ACP has no local-path image block, which is why this reads the bytes itself.
 * That read is a trust boundary: the path arrives over HTTP, so it is confined
 * to the workspace, refused if any component is a symlink, bounded in size, and
 * re-checked after the read so a file swapped mid-read is rejected rather than
 * silently sent. This mirrors the Claude bridge's image attachment reader.
 *
 * File attachments go out as ACP embedded resources: UTF-8 text as a text
 * resource, and a PDF as a base64 `blob` only where the provider's allowlist
 * names PDF (`embeddedBinaryAttachmentFormats`, empty for every shipped
 * provider) and the agent declares `promptCapabilities.embeddedContext`.
 */
export interface AcpPromptAttachment {
  type: "image" | "file";
  path: string;
  filename?: string;
}

export interface AcpPromptImage {
  /** Base64 of the file's bytes, ready for an ACP `image` content block. */
  data: string;
  mimeType: string;
  /** The path as requested, which callers may have given relative to the cwd. */
  path: string;
  /** Absolute path, so a transcript `file://` URL is always well formed. */
  absolutePath: string;
  filename?: string;
}

export interface AcpPromptResource {
  type: "file";
  text: string;
  path: string;
  absolutePath: string;
  filename?: string;
}

/**
 * A binary attachment sent as an ACP embedded resource: a `blob` (base64) with
 * its MIME type. Only formats named in `EMBEDDED_BINARY_ATTACHMENT_FORMATS` for
 * the provider (`acp-provider-config.ts`) are read this way; PDF is the only
 * format so far.
 */
export interface AcpPromptBlobResource {
  type: "blob";
  /** Base64 of the file's bytes, ready for an ACP `BlobResourceContents`. */
  data: string;
  mimeType: string;
  path: string;
  absolutePath: string;
  filename?: string;
}

export type AcpPromptContent =
  ({ type: "image" } & AcpPromptImage) | AcpPromptResource | AcpPromptBlobResource;

/** Binary formats a provider may be qualified to receive as embedded resources. */
export type EmbeddedBinaryAttachmentFormat = "pdf";

export interface ReadPromptContentsOptions {
  /**
   * Binary formats this provider's allowlist names. Empty (the default) keeps
   * every binary file `attachment_unsupported_format`, as before PDF support.
   */
  embeddedBinaryFormats?: readonly EmbeddedBinaryAttachmentFormat[];
}

export type PromptAttachmentErrorCode =
  | "attachment_changed"
  | "attachment_empty"
  | "attachment_invalid"
  | "attachment_not_regular_file"
  | "attachment_outside_workspace"
  | "attachment_read_failed"
  | "attachment_symlink_not_allowed"
  | "attachment_too_large"
  | "attachment_unsupported_format";

/** Terminal, caller-actionable rejection: the route answers it as a 400. */
export class PromptAttachmentError extends Error {
  override readonly name = "PromptAttachmentError";

  constructor(
    readonly code: PromptAttachmentErrorCode,
    message: string,
  ) {
    super(message);
  }
}

/** Matches the per-image ceiling the renderer and both other bridges enforce. */
export const MAX_IMAGE_ATTACHMENT_BYTES = 8 * 1024 * 1024;
/** Matches `MAX_PROMPT_ATTACHMENTS` in the backend's attachment staging. */
export const MAX_PROMPT_ATTACHMENTS = 20;
/** Matches `MAX_TOTAL_ATTACHMENT_BYTES` in the backend's attachment staging. */
export const MAX_TOTAL_IMAGE_ATTACHMENT_BYTES = 32 * 1024 * 1024;
/**
 * The ceiling on an embedded blob's encoded size. An image is bounded by its
 * raw bytes; a blob travels as base64, which is a third larger, so the encoded
 * length is what is held to the same 8MB. That leaves about 6MB of raw PDF.
 */
export const MAX_EMBEDDED_BLOB_BASE64_BYTES = MAX_IMAGE_ATTACHMENT_BYTES;
const PDF_SIGNATURE = Buffer.from("%PDF-", "latin1");
const MAX_ATTACHMENT_PATH_BYTES = 4 * 1024;
const MAX_ATTACHMENT_FILENAME_BYTES = 1 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;

/**
 * Validate the untrusted `attachments` array from a prompt request.
 *
 * Throws rather than filtering. A dropped attachment produces a turn whose
 * prompt text references an image the agent was never shown, which reads to the
 * user as the model ignoring the picture they attached.
 */
export function parsePromptAttachments(value: unknown): AcpPromptAttachment[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new PromptAttachmentError("attachment_invalid", "attachments must be an array");
  }
  if (value.length > MAX_PROMPT_ATTACHMENTS) {
    throw new PromptAttachmentError(
      "attachment_invalid",
      `A prompt can carry at most ${MAX_PROMPT_ATTACHMENTS} attachments`,
    );
  }
  return value.map((candidate) => {
    if (candidate === null || typeof candidate !== "object" || Array.isArray(candidate)) {
      throw new PromptAttachmentError("attachment_invalid", "Each attachment must be an object");
    }
    const record = candidate as Record<string, unknown>;
    if (record.type !== "image" && record.type !== "file") {
      throw new PromptAttachmentError(
        "attachment_invalid",
        "ACP attachments must be images or files",
      );
    }
    const path = typeof record.path === "string" ? record.path.trim() : "";
    if (!path || Buffer.byteLength(path) > MAX_ATTACHMENT_PATH_BYTES) {
      throw new PromptAttachmentError(
        "attachment_invalid",
        "Each attachment needs a workspace path",
      );
    }
    if (path.includes("\0")) {
      throw new PromptAttachmentError(
        "attachment_invalid",
        "An attachment path must not contain null bytes",
      );
    }
    const filename =
      typeof record.filename === "string" &&
      record.filename.trim() &&
      Buffer.byteLength(record.filename) <= MAX_ATTACHMENT_FILENAME_BYTES
        ? record.filename
        : undefined;
    return { type: record.type, path, ...(filename ? { filename } : {}) } as AcpPromptAttachment;
  });
}

/**
 * Read every attachment's bytes from the workspace.
 *
 * `dataUrl` is deliberately ignored even when a caller supplies it: every
 * attachment that reaches a bridge is already staged on disk (both bridge
 * validators require `path`), so reading the file keeps one code path and keeps
 * the request body small enough for the bridge's body limit.
 */
export async function readPromptImages(
  attachments: readonly AcpPromptAttachment[],
  workspaceRoot: string,
): Promise<AcpPromptImage[]> {
  const images: AcpPromptImage[] = [];
  let totalBytes = 0;
  for (const attachment of attachments) {
    const { bytes, absolutePath } = await readWorkspaceImage(attachment.path, workspaceRoot);
    totalBytes += bytes.length;
    if (totalBytes > MAX_TOTAL_IMAGE_ATTACHMENT_BYTES) {
      throw new PromptAttachmentError(
        "attachment_too_large",
        "Image attachments exceed the 32MB total limit",
      );
    }
    images.push({
      data: bytes.toString("base64"),
      mimeType: imageMimeType(bytes),
      path: attachment.path,
      absolutePath,
      ...(attachment.filename ? { filename: attachment.filename } : {}),
    });
  }
  return images;
}

/** Length of the base64 encoding of `byteLength` bytes, padding included. */
export function base64EncodedLength(byteLength: number): number {
  return Math.ceil(byteLength / 3) * 4;
}

/** Whether the bytes start with a PDF header, the only signature this trusts. */
export function isPdf(bytes: Buffer): boolean {
  return (
    bytes.length >= PDF_SIGNATURE.length &&
    bytes.subarray(0, PDF_SIGNATURE.length).equals(PDF_SIGNATURE)
  );
}

/**
 * Read image, text-resource and allowed binary-resource attachments through
 * the same workspace trust boundary.
 *
 * Every attachment is read and checked before any is returned, so a refusal
 * anywhere in the list means nothing from the prompt reaches the agent.
 */
export async function readPromptContents(
  attachments: readonly AcpPromptAttachment[],
  workspaceRoot: string,
  options: ReadPromptContentsOptions = {},
): Promise<AcpPromptContent[]> {
  const pdfAllowed = options.embeddedBinaryFormats?.includes("pdf") === true;
  const contents: AcpPromptContent[] = [];
  let totalBytes = 0;
  for (const attachment of attachments) {
    const { bytes, absolutePath } = await readWorkspaceImage(attachment.path, workspaceRoot);
    if (attachment.type === "file" && isPdf(bytes)) {
      // Checked before the text path: a PDF can be entirely ASCII, and sending
      // one as `text/plain` would show the model its raw object syntax.
      if (!pdfAllowed) {
        throw new PromptAttachmentError(
          "attachment_unsupported_format",
          "PDF attachments are not supported for this agent",
        );
      }
      const encodedBytes = base64EncodedLength(bytes.length);
      if (encodedBytes > MAX_EMBEDDED_BLOB_BASE64_BYTES) {
        throw new PromptAttachmentError(
          "attachment_too_large",
          "PDF attachment exceeds the 8MB limit once encoded",
        );
      }
      totalBytes += encodedBytes;
      if (totalBytes > MAX_TOTAL_IMAGE_ATTACHMENT_BYTES) {
        throw new PromptAttachmentError(
          "attachment_too_large",
          "Attachments exceed the 32MB total limit",
        );
      }
      contents.push({
        type: "blob",
        data: bytes.toString("base64"),
        mimeType: "application/pdf",
        path: attachment.path,
        absolutePath,
        ...(attachment.filename ? { filename: attachment.filename } : {}),
      });
      continue;
    }
    totalBytes += bytes.length;
    if (totalBytes > MAX_TOTAL_IMAGE_ATTACHMENT_BYTES) {
      throw new PromptAttachmentError(
        "attachment_too_large",
        "Attachments exceed the 32MB total limit",
      );
    }
    if (attachment.type === "image") {
      contents.push({
        type: "image",
        data: bytes.toString("base64"),
        mimeType: imageMimeType(bytes),
        path: attachment.path,
        absolutePath,
        ...(attachment.filename ? { filename: attachment.filename } : {}),
      });
      continue;
    }
    if (bytes.includes(0)) {
      throw new PromptAttachmentError(
        "attachment_unsupported_format",
        "ACP file attachments must contain text",
      );
    }
    contents.push({
      type: "file",
      text: bytes.toString("utf8"),
      path: attachment.path,
      absolutePath,
      ...(attachment.filename ? { filename: attachment.filename } : {}),
    });
  }
  return contents;
}

/** What the agent's `initialize` declared it accepts in a prompt. */
export interface DeclaredPromptCapabilities {
  embeddedContext?: boolean;
  image?: boolean;
}

/**
 * Refuse content the agent did not declare it accepts. Text and binary
 * resources both need `embeddedContext`: a provider's allowlist naming PDF is
 * not enough on its own.
 */
export function assertPromptContentsDeclared(
  contents: readonly AcpPromptContent[],
  capabilities: DeclaredPromptCapabilities | undefined,
  provider: string,
): void {
  if (
    contents.some((content) => content.type === "file" || content.type === "blob") &&
    capabilities?.embeddedContext !== true
  ) {
    throw new PromptAttachmentError(
      "attachment_invalid",
      `${provider} does not advertise ACP embedded-context support`,
    );
  }
  if (contents.some((content) => content.type === "image") && capabilities?.image !== true) {
    throw new PromptAttachmentError(
      "attachment_invalid",
      `${provider} does not advertise ACP image support`,
    );
  }
}

/** The ACP `ContentBlock` for one attachment. */
export function acpPromptContentBlock(content: AcpPromptContent):
  | { type: "image"; mimeType: string; data: string }
  | {
      type: "resource";
      resource:
        | { uri: string; mimeType: string; text: string }
        | { uri: string; mimeType: string; blob: string };
    } {
  if (content.type === "image") {
    return { type: "image", mimeType: content.mimeType, data: content.data };
  }
  const uri = pathToFileURL(content.absolutePath).href;
  if (content.type === "blob") {
    return { type: "resource", resource: { uri, mimeType: content.mimeType, blob: content.data } };
  }
  return { type: "resource", resource: { uri, mimeType: "text/plain", text: content.text } };
}

/**
 * Identify the format from the file's own bytes.
 *
 * The extension is a caller-supplied label; the model is shown the bytes. A
 * mismatch between the two is what turns an attachment into an unreadable block
 * the model silently ignores, so the signature decides — and an unrecognised
 * signature is refused rather than guessed at.
 */
export function imageMimeType(bytes: Buffer): string {
  if (
    bytes.length >= 8 &&
    bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  )
    return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 6 &&
    (bytes.subarray(0, 6).toString("latin1") === "GIF87a" ||
      bytes.subarray(0, 6).toString("latin1") === "GIF89a")
  )
    return "image/gif";
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString("latin1") === "RIFF" &&
    bytes.subarray(8, 12).toString("latin1") === "WEBP"
  )
    return "image/webp";
  throw new PromptAttachmentError(
    "attachment_unsupported_format",
    "Image attachments must be PNG, JPEG, GIF, or WebP",
  );
}

function attachmentErrorForFsFailure(error: unknown): PromptAttachmentError {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ELOOP") {
    return new PromptAttachmentError(
      "attachment_symlink_not_allowed",
      "Image attachments must be regular workspace files, not symbolic links",
    );
  }
  return new PromptAttachmentError(
    "attachment_read_failed",
    "Image attachment could not be read from the workspace",
  );
}

/**
 * A second trusted root an attachment may be read from, named by the launcher.
 *
 * A read-only coordinator session runs against the user's own checkout and must
 * never write to it, so its attachments are staged under application data
 * instead — outside the workspace this reader otherwise confines them to. The
 * root arrives in the process environment, never in a request, so a caller
 * still cannot name a directory of its own.
 */
export const BRIDGE_ATTACHMENT_ROOT_ENV = "ORKESTRATOR_BRIDGE_ATTACHMENT_ROOT";

export function configuredAttachmentRoot(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const value = env[BRIDGE_ATTACHMENT_ROOT_ENV]?.trim();
  return value && isAbsolute(value) ? resolve(value) : undefined;
}

/**
 * The root an attachment is confined to: the extra root when the path names a
 * file inside it, and the workspace in every other case. Selecting rather than
 * unioning keeps one containment check per read, so the symlink, identity and
 * canonical-path rules still apply whole against whichever root won.
 */
export function attachmentContainmentRoot(
  filePath: string,
  workspaceRoot: string,
  extraRoot = configuredAttachmentRoot(),
): string {
  if (extraRoot && isAbsolute(filePath) && isPathWithin(extraRoot, resolve(filePath))) {
    return extraRoot;
  }
  return resolve(workspaceRoot);
}

function isPathWithin(root: string, candidate: string): boolean {
  if (candidate === root) return true;
  const childPath = relative(root, candidate);
  return (
    Boolean(childPath) &&
    childPath !== ".." &&
    !childPath.startsWith(`..${sep}`) &&
    !isAbsolute(childPath)
  );
}

async function assertNoSymlinkComponents(root: string, targetPath: string): Promise<void> {
  let currentPath = root;
  for (const segment of relative(root, targetPath).split(sep).filter(Boolean)) {
    currentPath = join(currentPath, segment);
    const stats = await lstat(currentPath).catch((error: unknown) => {
      throw attachmentErrorForFsFailure(error);
    });
    if (stats.isSymbolicLink()) {
      throw new PromptAttachmentError(
        "attachment_symlink_not_allowed",
        "Image attachments must be regular workspace files, not symbolic links",
      );
    }
  }
}

/**
 * Confirm the handle we read from is the same regular file the path still names
 * and that it is still inside the workspace. Called before and after the read so
 * a file replaced mid-read is rejected instead of half-sent.
 */
async function assertOpenedWorkspaceFile(
  targetPath: string,
  canonicalRoot: string,
  openedStats: Stats,
): Promise<void> {
  const [pathStats, canonicalTarget] = await Promise.all([
    lstat(targetPath),
    realpath(targetPath),
  ]).catch((error: unknown) => {
    throw attachmentErrorForFsFailure(error);
  });
  if (pathStats.isSymbolicLink()) {
    throw new PromptAttachmentError(
      "attachment_symlink_not_allowed",
      "Image attachments must be regular workspace files, not symbolic links",
    );
  }
  if (
    !pathStats.isFile() ||
    !openedStats.isFile() ||
    pathStats.dev !== openedStats.dev ||
    pathStats.ino !== openedStats.ino
  ) {
    throw new PromptAttachmentError(
      "attachment_not_regular_file",
      "Image attachment is not a stable regular workspace file",
    );
  }
  if (!isPathWithin(canonicalRoot, canonicalTarget)) {
    throw new PromptAttachmentError(
      "attachment_outside_workspace",
      "Image attachment must be contained in the current workspace",
    );
  }
}

/**
 * The identity a read must still hold when it finishes.
 *
 * Extracted from the read so the comparison itself is testable: reproducing a
 * genuine mid-read swap from a test would mean racing the read loop, and a hook
 * in this module to make that deterministic would put a test-only injection
 * point inside the very window these checks exist to protect.
 */
export interface ReadIdentity {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
}

/**
 * Reject a file that moved under the read.
 *
 * A short read counts too: `bytesRead` disagreeing with the size the file
 * reports is the same corruption as a changed inode, and sending a truncated
 * image is worse than refusing it, because a half-decoded picture reads to the
 * user as the model misunderstanding what they attached.
 */
export function assertStableRead(
  initial: ReadIdentity,
  final: ReadIdentity,
  bytesRead: number,
): void {
  if (
    final.dev !== initial.dev ||
    final.ino !== initial.ino ||
    final.size !== initial.size ||
    final.size !== bytesRead ||
    final.mtimeMs !== initial.mtimeMs ||
    final.ctimeMs !== initial.ctimeMs
  ) {
    throw new PromptAttachmentError(
      "attachment_changed",
      "Image attachment changed while it was being read; attach it again",
    );
  }
}

async function readWorkspaceImage(
  filePath: string,
  workspaceRoot: string,
): Promise<{ bytes: Buffer; absolutePath: string }> {
  const lexicalRoot = attachmentContainmentRoot(filePath, workspaceRoot);
  const targetPath = isAbsolute(filePath) ? resolve(filePath) : resolve(lexicalRoot, filePath);
  if (!isPathWithin(lexicalRoot, targetPath)) {
    throw new PromptAttachmentError(
      "attachment_outside_workspace",
      "Image attachment must be contained in the current workspace",
    );
  }

  const canonicalRoot = await realpath(lexicalRoot).catch((error: unknown) => {
    throw attachmentErrorForFsFailure(error);
  });
  await assertNoSymlinkComponents(lexicalRoot, targetPath);
  const canonicalTarget = await realpath(targetPath).catch((error: unknown) => {
    throw attachmentErrorForFsFailure(error);
  });
  if (!isPathWithin(canonicalRoot, canonicalTarget)) {
    throw new PromptAttachmentError(
      "attachment_outside_workspace",
      "Image attachment must be contained in the current workspace",
    );
  }

  const noFollow = constants.O_NOFOLLOW ?? 0;
  const handle = await open(targetPath, constants.O_RDONLY | noFollow).catch((error: unknown) => {
    throw attachmentErrorForFsFailure(error);
  });
  try {
    const initialStats = await handle.stat();
    await assertOpenedWorkspaceFile(targetPath, canonicalRoot, initialStats);
    if (initialStats.size > MAX_IMAGE_ATTACHMENT_BYTES) {
      throw new PromptAttachmentError(
        "attachment_too_large",
        "Image attachment exceeds the 8MB limit",
      );
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    while (totalBytes <= MAX_IMAGE_ATTACHMENT_BYTES) {
      const remaining = MAX_IMAGE_ATTACHMENT_BYTES + 1 - totalBytes;
      const chunk = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, remaining));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      chunks.push(chunk.subarray(0, bytesRead));
      totalBytes += bytesRead;
    }
    if (totalBytes > MAX_IMAGE_ATTACHMENT_BYTES) {
      throw new PromptAttachmentError(
        "attachment_too_large",
        "Image attachment exceeds the 8MB limit",
      );
    }
    if (totalBytes === 0) {
      throw new PromptAttachmentError("attachment_empty", "Image attachment file is empty");
    }

    const finalStats = await handle.stat();
    await assertOpenedWorkspaceFile(targetPath, canonicalRoot, finalStats);
    assertStableRead(initialStats, finalStats, totalBytes);
    return { bytes: Buffer.concat(chunks, totalBytes), absolutePath: targetPath };
  } catch (error) {
    if (error instanceof PromptAttachmentError) throw error;
    throw attachmentErrorForFsFailure(error);
  } finally {
    await handle.close();
  }
}
