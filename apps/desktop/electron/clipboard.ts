/**
 * Main-process clipboard access, written against Electron 44's W3C-shaped
 * `clipboard` module: every read and write is asynchronous, and images travel
 * as MIME-typed `ClipboardItem` payloads rather than `NativeImage`s.
 */

/** Structural subset of Electron's `ClipboardItem`. */
export type ClipboardItemLike = {
  readonly types: readonly string[];
  getType(type: string): Promise<unknown>;
};

/** Structural subset of Electron's `clipboard` module. */
export type ClipboardLike = {
  readText(): Promise<string>;
  writeText(text: string): Promise<void>;
  read(): Promise<ClipboardItemLike[]>;
  write(items: ClipboardItemLike[]): Promise<void>;
};

export type CreateClipboardItem = (items: Record<string, Blob>) => ClipboardItemLike;

export type ClipboardNativeImageLike = {
  isEmpty(): boolean;
  getSize(): { width: number; height: number };
  resize(options: {
    width?: number;
    height?: number;
    quality?: "good" | "better" | "best";
  }): ClipboardNativeImageLike;
  toDataURL(): string;
  toPNG(): Buffer;
};

export type ClipboardNativeImageApi = {
  createFromBuffer(buffer: Buffer): ClipboardNativeImageLike;
  createFromDataURL(dataUrl: string): ClipboardNativeImageLike;
};

export type ClipboardImageTransfer = { width: number; height: number; dataUrl: string };

export const MAX_CLIPBOARD_TRANSFER_DIMENSION = 2000;

/**
 * Upper bound on the encoded clipboard image the main process will copy into
 * its heap before decoding. A full-resolution 6K screenshot is well under this.
 */
export const MAX_CLIPBOARD_IMAGE_BYTES = 128 * 1024 * 1024;

/**
 * The encodings nativeImage decodes, in preference order. Electron's native
 * clipboard reader exposes a PNG conversion for TIFF-only macOS pasteboards;
 * electron-main.spec.ts exercises that OS conversion with a real public.tiff.
 */
const CLIPBOARD_IMAGE_TYPES = ["image/png", "image/jpeg"] as const;

type BlobLike = { readonly size: number; arrayBuffer(): Promise<ArrayBuffer> };

function isBlobLike(value: unknown): value is BlobLike {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as BlobLike).size === "number" &&
    typeof (value as BlobLike).arrayBuffer === "function"
  );
}

function findClipboardImage(
  items: readonly ClipboardItemLike[],
): { item: ClipboardItemLike; type: string } | null {
  for (const type of CLIPBOARD_IMAGE_TYPES) {
    const item = items.find((candidate) => candidate.types.includes(type));
    if (item) return { item, type };
  }
  return null;
}

/** Read the clipboard image, bounded to the renderer transfer dimension. */
export async function readClipboardImage(
  clipboardApi: Pick<ClipboardLike, "read">,
  nativeImageApi: Pick<ClipboardNativeImageApi, "createFromBuffer">,
): Promise<ClipboardImageTransfer | null> {
  const match = findClipboardImage(await clipboardApi.read());
  if (!match) return null;
  const payload = await match.item.getType(match.type);
  if (!isBlobLike(payload)) return null;
  if (payload.size > MAX_CLIPBOARD_IMAGE_BYTES) {
    throw new Error("Clipboard image is too large to transfer");
  }
  const clipboardImage = nativeImageApi.createFromBuffer(Buffer.from(await payload.arrayBuffer()));
  if (clipboardImage.isEmpty()) return null;
  const sourceSize = clipboardImage.getSize();
  const image =
    sourceSize.width > MAX_CLIPBOARD_TRANSFER_DIMENSION ||
    sourceSize.height > MAX_CLIPBOARD_TRANSFER_DIMENSION
      ? clipboardImage.resize({
          ...(sourceSize.width >= sourceSize.height
            ? { width: MAX_CLIPBOARD_TRANSFER_DIMENSION }
            : { height: MAX_CLIPBOARD_TRANSFER_DIMENSION }),
          quality: "best",
        })
      : clipboardImage;
  const size = image.getSize();
  return { width: size.width, height: size.height, dataUrl: image.toDataURL() };
}

/**
 * The platform clipboard format a WebP is offered under. No standard MIME
 * mapping exists for WebP on any desktop clipboard, so it travels as a raw
 * format: the `org.webmproject.webp` UTI on macOS and the MIME name elsewhere.
 */
export function webpClipboardFormat(platform: NodeJS.Platform): string {
  const name = platform === "darwin" ? "org.webmproject.webp" : "image/webp";
  return `electron application/osclipboard;format="${name}"`;
}

const WEBP_DATA_URL_PREFIX = "data:image/webp;base64,";

/** Decodes a base64 WebP data URL, bounded like every other clipboard image. */
function webpBytes(dataUrl: string): Uint8Array<ArrayBuffer> {
  if (!dataUrl.startsWith(WEBP_DATA_URL_PREFIX)) throw new Error("Expected a WebP data URL");
  const encoded = dataUrl.slice(WEBP_DATA_URL_PREFIX.length);
  if (encoded.length > Math.ceil(MAX_CLIPBOARD_IMAGE_BYTES / 3) * 4) {
    throw new Error("Clipboard image is too large to transfer");
  }
  // Buffer's base64 decoder ignores invalid characters and trailing junk.
  // Data URLs produced by FileReader are canonical, padded base64.
  if (!encoded || encoded.length % 4 !== 0) {
    throw new Error("Expected a WebP data URL");
  }
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.length > MAX_CLIPBOARD_IMAGE_BYTES) {
    throw new Error("Clipboard image is too large to transfer");
  }
  if (bytes.toString("base64") !== encoded) throw new Error("Expected a WebP data URL");
  // Validate the complete still-image RIFF container, including chunk lengths
  // and padding. Merely recognizing RIFF/WEBP also accepts truncated files.
  // https://developers.google.com/speed/webp/docs/riff_container
  if (
    bytes.length < 20 ||
    bytes.toString("latin1", 0, 4) !== "RIFF" ||
    bytes.toString("latin1", 8, 12) !== "WEBP" ||
    bytes.readUInt32LE(4) !== bytes.length - 8
  )
    throw new Error("Expected a WebP data URL");
  let hasImage = false;
  for (let offset = 12; offset < bytes.length;) {
    if (offset + 8 > bytes.length) throw new Error("Expected a WebP data URL");
    const kind = bytes.toString("latin1", offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    const start = offset + 8;
    const end = start + size;
    const next = end + (size % 2);
    if (next > bytes.length || (size % 2 && bytes[end] !== 0)) {
      throw new Error("Expected a WebP data URL");
    }
    if (kind === "VP8 " || kind === "VP8L") {
      if (hasImage || size < (kind === "VP8 " ? 10 : 5))
        throw new Error("Expected a WebP data URL");
      hasImage = true;
    }
    offset = next;
  }
  if (!hasImage) throw new Error("Expected a WebP data URL");
  return new Uint8Array(bytes);
}

/**
 * Write an image data URL to the clipboard as PNG. With `webpDataUrl` the same
 * clipboard entry also carries that WebP, so an app that reads WebP pastes it
 * and every other app still gets the PNG.
 */
export async function writeClipboardImage(
  clipboardApi: Pick<ClipboardLike, "write">,
  nativeImageApi: Pick<ClipboardNativeImageApi, "createFromDataURL">,
  createClipboardItem: CreateClipboardItem,
  dataUrl: string,
  options: { webpDataUrl?: string; platform?: NodeJS.Platform } = {},
): Promise<void> {
  const image = nativeImageApi.createFromDataURL(dataUrl);
  if (image.isEmpty()) throw new Error("Expected an image data URL");
  const png = new Uint8Array(image.toPNG());
  const payload: Record<string, Blob> = { "image/png": new Blob([png], { type: "image/png" }) };
  if (options.webpDataUrl !== undefined) {
    payload[webpClipboardFormat(options.platform ?? process.platform)] = new Blob(
      [webpBytes(options.webpDataUrl)],
      { type: "image/webp" },
    );
  }
  await clipboardApi.write([createClipboardItem(payload)]);
}

/**
 * Upper bound on the text plus HTML a renderer may put on the clipboard in one
 * rich-text write. A copied table is capped well below this by the message
 * parser; the bound only stops a runaway payload reaching the OS clipboard.
 */
export const MAX_CLIPBOARD_RICH_TEXT_CHARS = 16 * 1024 * 1024;

/**
 * Write one clipboard entry carrying plain text and HTML of the same content.
 * Apps that understand HTML (spreadsheets, word processors) paste the HTML;
 * everything else, a text editor or terminal, pastes the text.
 */
export async function writeClipboardTextAndHtml(
  clipboardApi: Pick<ClipboardLike, "write">,
  createClipboardItem: CreateClipboardItem,
  text: string,
  html: string,
): Promise<void> {
  if (text.length + html.length > MAX_CLIPBOARD_RICH_TEXT_CHARS) {
    throw new Error("Clipboard text is too large to copy");
  }
  await clipboardApi.write([
    createClipboardItem({
      "text/plain": new Blob([text], { type: "text/plain" }),
      "text/html": new Blob([html], { type: "text/html" }),
    }),
  ]);
}

/**
 * Fire-and-forget text writer for synchronous callers such as menu items.
 * `clipboard.writeText` returns a Promise in Electron 44; an unobserved
 * rejection would terminate the main process, so every failure is logged here.
 */
export function createClipboardTextWriter(
  clipboardApi: Pick<ClipboardLike, "writeText">,
  logError: (error: unknown) => void,
): (text: string) => void {
  return (text) => {
    let pending: Promise<void>;
    try {
      pending = Promise.resolve(clipboardApi.writeText(text));
    } catch (error) {
      logError(error);
      return;
    }
    pending.catch((error: unknown) => logError(error));
  };
}
