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
import { promises as fs } from "node:fs";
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

type Conversation = { coordinatorId: string; conversationId: string };
type Attachments = Pick<
  StorageService["coordinators"],
  "prepareCoordinatorAttachmentDirectory" | "confirmCoordinatorAttachment"
>;

/** Saves in one directory run one after another, so the limits hold. */
const saves = new Map<string, Promise<unknown>>();

async function inOrder<T>(directory: string, work: () => Promise<T>): Promise<T> {
  const previous = saves.get(directory) ?? Promise.resolve();
  const run = previous.then(work, work);
  const settled = run.catch(() => undefined);
  saves.set(directory, settled);
  try {
    return await run;
  } finally {
    if (saves.get(directory) === settled) saves.delete(directory);
  }
}

/** Copies a picture into its conversation, or finds the copy already there. */
export async function saveShownPicture(
  coordinators: Attachments,
  { coordinatorId, conversationId }: Conversation,
  picture: ShownPicture,
  limits = { pictures: MAX_SHOWN_PICTURES, bytes: MAX_SHOWN_PICTURES_BYTES },
): Promise<string> {
  const directory = await coordinators.prepareCoordinatorAttachmentDirectory(
    coordinatorId,
    conversationId,
  );
  const digest = createHash("sha256").update(picture.bytes).digest("hex").slice(0, 32);
  const name = `shown-${digest}.${pictureExtension(picture.mediaType)}`;
  const target = path.join(directory, name);
  return inOrder(directory, async () => {
    const kept = (await fs.readdir(directory)).filter((entry) => SHOWN_NAME.test(entry));
    if (!kept.includes(name)) {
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
        await fs.link(temporary, target).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "EEXIST") throw error;
        });
      } finally {
        await fs.rm(temporary, { force: true });
      }
    }
    await coordinators.confirmCoordinatorAttachment(coordinatorId, conversationId, target);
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
