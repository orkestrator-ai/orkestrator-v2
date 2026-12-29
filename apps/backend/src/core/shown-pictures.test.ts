import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ShownPicture } from "./picture-read.js";
import { saveShownPicture, shownPictureMarkdown } from "./shown-pictures.js";

let directory: string;
beforeEach(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), "ork-shown-"));
});
afterEach(() => fs.rm(directory, { recursive: true, force: true }));

const conversation = { coordinatorId: "c", conversationId: "v" };
const picture = (text: string): ShownPicture => ({
  bytes: Buffer.from(text),
  mediaType: "image/png",
  width: 1,
  height: 1,
});
const open = {
  prepareCoordinatorAttachmentDirectory: async () => directory,
  confirmCoordinatorAttachment: async () => undefined,
};

describe("saveShownPicture", () => {
  test("keeps one copy of the same picture, also when it is shown twice at once", async () => {
    const [first, second] = await Promise.all([
      saveShownPicture(open, conversation, picture("a")),
      saveShownPicture(open, conversation, picture("a")),
    ]);
    expect(first).toBe(second);
    expect(await fs.readdir(directory)).toEqual([path.basename(first)]);
    expect((await fs.stat(first)).mode & 0o777).toBe(0o600);
  });

  test("refuses a new one at the limit, and still finds the earlier ones", async () => {
    await fs.writeFile(path.join(directory, "pasted.png"), "not counted");
    const limits = { pictures: 2, bytes: 100 };
    const save = (text: string) => saveShownPicture(open, conversation, picture(text), limits);
    const results = await Promise.allSettled([save("a"), save("b"), save("c")]);
    expect(results.map((entry) => entry.status)).toEqual(["fulfilled", "fulfilled", "rejected"]);
    await expect(save("c")).rejects.toThrow("already keeps 2 pictures");
    expect(await save("a")).toContain(directory);
    await expect(
      saveShownPicture(open, conversation, picture("d".repeat(20)), { pictures: 9, bytes: 20 }),
    ).rejects.toThrow("Earlier pictures stay");
  });

  test("refuses a copy that is not the picture any more, and leaves it as it is", async () => {
    const kept = await saveShownPicture(open, conversation, picture("abc"));
    const save = () => saveShownPicture(open, conversation, picture("abc"));
    const elsewhere = path.join(directory, "elsewhere.png");
    await fs.writeFile(elsewhere, "abc");
    for (const replace of [
      () => fs.writeFile(kept, "abd"),
      () => fs.writeFile(kept, "ab"),
      () => fs.mkdir(kept),
      () => fs.symlink(elsewhere, kept),
    ]) {
      await fs.rm(kept, { recursive: true });
      await replace();
      const before = await fs.lstat(kept);
      await expect(save()).rejects.toThrow("changed or damaged");
      expect((await fs.lstat(kept)).ino).toBe(before.ino);
    }
    // Nothing half written stays, and a copy that is gone is made again.
    await fs.rm(kept, { recursive: true });
    expect(await save()).toBe(kept);
    expect((await fs.readdir(directory)).sort()).toEqual(["elsewhere.png", path.basename(kept)]);
  });

  test("checks a copy that appears while it writes its own", async () => {
    const link = fs.link.bind(fs);
    for (const [content, outcome] of [
      ["abc", "fulfilled"],
      ["abd", "rejected"],
    ] as const) {
      const raced = spyOn(fs, "link").mockImplementation(async (from, to) => {
        await fs.writeFile(to, content);
        return link(from, to);
      });
      try {
        const [result] = await Promise.allSettled([
          saveShownPicture(open, conversation, picture("abc")),
        ]);
        expect(result!.status).toBe(outcome);
      } finally {
        raced.mockRestore();
      }
      const [only, ...others] = await fs.readdir(directory);
      expect(others).toEqual([]);
      expect(await fs.readFile(path.join(directory, only!), "utf8")).toBe(content);
      await fs.rm(path.join(directory, only!));
    }
  });

  test("leaves nothing half written when the conversation closed meanwhile", async () => {
    const closed = {
      ...open,
      confirmCoordinatorAttachment: async (
        _c: string,
        _v: string,
        target: string,
        options?: { reused?: boolean },
      ) => {
        expect(options).toEqual({ reused: false });
        await fs.rm(target);
        throw new Error("Coordinator conversation is unavailable");
      },
    };
    await expect(saveShownPicture(closed, conversation, picture("a"))).rejects.toThrow(
      "unavailable",
    );
    expect(await fs.readdir(directory)).toEqual([]);
  });
});

test("the Markdown survives spaces, brackets and line breaks", () => {
  expect(shownPictureMarkdown("/data/My App (1)/a%b.png", "one\n![x](y) `z`")).toBe(
    "![one !\\[x\\](y) \\`z\\`](/data/My%20App%20%281%29/a%25b.png)".replace("one !", "one \\!"),
  );
});
