/**
 * The copies behind the pictures a coordinator shows
 * (docs/architecture/coordinator.md, "Showing pictures").
 *
 * Each is a file of the conversation's own attachment directory, named after
 * its content: showing the same picture again finds the copy it made before,
 * and a copy is never written twice or changed. The directory goes with its
 * conversation, so nothing here removes one.
 */
import { createHash, randomUUID } from "node:crypto";
import { constants, promises as fs } from "node:fs";
import path from "node:path";
import {
  formatPictureBytes,
  pictureExtension,
  PictureRefusedError,
  type ShownPicture,
} from "./picture-read.js";
import type { StorageService } from "./storage/index.js";

/** Pictures one call may name. */
export const MAX_SHOWN_PICTURES_PER_CALL = 10;
/** Different pictures one conversation keeps, and their size together. */
export const MAX_SHOWN_PICTURES = 300;
export const MAX_SHOWN_PICTURES_BYTES = 300 * 1024 * 1024;

const SHOWN_NAME = /^shown-[a-f0-9]{32}\.(?:png|jpg|gif|webp)$/;

const DAMAGED_COPY =
  "The conversation's earlier copy of this picture was changed or damaged, so it cannot be shown again; save the picture again with a small change, or use a new conversation.";

type Conversation = { coordinatorId: string; conversationId: string };
type Attachments = Pick<
  StorageService["coordinators"],
  "prepareCoordinatorAttachmentDirectory" | "confirmCoordinatorAttachment"
>;

/** Saves in one conversation run one after another, so the limits hold. */
const saves = new Map<string, Promise<unknown>>();

async function inOrder<T>(conversation: string, work: () => Promise<T>): Promise<T> {
  const previous = saves.get(conversation) ?? Promise.resolve();
  const run = previous.then(work, work);
  const settled = run.catch(() => undefined);
  saves.set(conversation, settled);
  try {
    return await run;
  } finally {
    if (saves.get(conversation) === settled) saves.delete(conversation);
  }
}

/**
 * Whether the conversation already keeps this picture under its name. Anything
 * else there is refused and left alone: an earlier reply may point at it.
 */
async function alreadyKept(target: string, bytes: Buffer): Promise<boolean> {
  const handle = await fs
    .open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      if (error.code === "ELOOP") throw new PictureRefusedError(DAMAGED_COPY);
      throw error;
    });
  if (!handle) return false;
  try {
    const stats = await handle.stat();
    // The size is compared first, so no more than the picture's own is read.
    if (stats.isFile() && stats.size === bytes.byteLength) {
      const kept = Buffer.alloc(bytes.byteLength);
      let read = 0;
      while (read < kept.byteLength) {
        const { bytesRead } = await handle.read(kept, read, kept.byteLength - read, read);
        if (bytesRead === 0) break;
        read += bytesRead;
      }
      if (read === kept.byteLength && kept.equals(bytes)) return true;
    }
  } finally {
    await handle.close();
  }
  throw new PictureRefusedError(DAMAGED_COPY);
}

/** Copies a picture into its conversation, or finds the copy already there. */
export async function saveShownPicture(
  coordinators: Attachments,
  { coordinatorId, conversationId }: Conversation,
  picture: ShownPicture,
  limits = { pictures: MAX_SHOWN_PICTURES, bytes: MAX_SHOWN_PICTURES_BYTES },
): Promise<string> {
  const digest = createHash("sha256").update(picture.bytes).digest("hex").slice(0, 32);
  const name = `shown-${digest}.${pictureExtension(picture.mediaType)}`;
  return inOrder(`${coordinatorId}/${conversationId}`, async () => {
    // Checked here, after the wait, so the folder used is the one just checked.
    const directory = await coordinators.prepareCoordinatorAttachmentDirectory(
      coordinatorId,
      conversationId,
    );
    const target = path.join(directory, name);
    let reused = await alreadyKept(target, picture.bytes);
    if (!reused) {
      const kept = (await fs.readdir(directory)).filter((entry) => SHOWN_NAME.test(entry));
      const sizes = await Promise.all(
        kept.map(async (entry) => (await fs.lstat(path.join(directory, entry))).size),
      );
      const bytes = sizes.reduce((total, size) => total + size, 0);
      if (kept.length >= limits.pictures || bytes + picture.bytes.byteLength > limits.bytes) {
        throw new PictureRefusedError(
          `This conversation already keeps ${kept.length} pictures (${formatPictureBytes(bytes)}); its limit is ${limits.pictures} pictures or ${formatPictureBytes(limits.bytes)}. Earlier pictures stay; a new conversation starts with room again.`,
        );
      }
      // Publish the finished file only: a hard link never replaces another.
      const temporary = path.join(directory, `.shown-upload-${randomUUID()}`);
      try {
        await fs.writeFile(temporary, picture.bytes, { flag: "wx", mode: 0o600 });
        try {
          await fs.link(temporary, target);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          reused = await alreadyKept(target, picture.bytes);
          if (!reused) throw error;
        }
      } finally {
        await fs.rm(temporary, { force: true });
      }
    }
    // Only a copy this call made is dropped when the conversation closed meanwhile.
    await coordinators.confirmCoordinatorAttachment(coordinatorId, conversationId, target, {
      reused,
    });
    return target;
  });
}

/** The Markdown that shows a saved picture where the coordinator puts it. */
export function shownPictureMarkdown(file: string, alt: string): string {
  const text = alt
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200)
    .replace(/[\\[\]`<>*_!]/g, (character) => `\\${character}`);
  // The conversation decodes this with `decodeURI`, so what that keeps
  // encoded (`#`, `?`) must stay as it is.
  const address = encodeURI(file).replace(/\(/g, "%28").replace(/\)/g, "%29");
  return `![${text}](${address})`;
}
