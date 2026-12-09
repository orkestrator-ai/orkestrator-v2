import { afterEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import os from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  acpPromptContentBlock,
  assertPromptContentsDeclared,
  assertStableRead,
  base64EncodedLength,
  MAX_EMBEDDED_BLOB_BASE64_BYTES,
  MAX_IMAGE_ATTACHMENT_BYTES,
  MAX_PROMPT_ATTACHMENTS,
  parsePromptAttachments,
  PromptAttachmentError,
  readPromptContents,
  readPromptImages,
} from "./prompt-attachments.js";

const ONE_PIXEL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const JPEG_HEADER = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const directories = new Set<string>();

afterEach(async () => {
  await Promise.all(
    [...directories].map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
  directories.clear();
});

async function workspace(): Promise<string> {
  const directory = await fs.mkdtemp(resolve(os.tmpdir(), "acp-attachments-"));
  directories.add(directory);
  // The workspace root is compared against canonical paths, and macOS resolves
  // /var to /private/var, so an uncanonicalized root would reject every file.
  return await fs.realpath(directory);
}

function image(path: string): ReturnType<typeof parsePromptAttachments>[number] {
  return { type: "image", path };
}

describe("parsePromptAttachments", () => {
  test("accepts an absent list and a well-formed image", () => {
    expect(parsePromptAttachments(undefined)).toEqual([]);
    expect(parsePromptAttachments(null)).toEqual([]);
    expect(parsePromptAttachments([{ type: "image", path: " a.png ", filename: "a.png" }])).toEqual(
      [{ type: "image", path: "a.png", filename: "a.png" }],
    );
  });

  test("refuses anything it cannot faithfully forward", () => {
    // Dropping an entry would leave a prompt whose text names an image the
    // agent was never shown, so every one of these has to reject the request.
    expect(() => parsePromptAttachments("nope")).toThrow(PromptAttachmentError);
    expect(() => parsePromptAttachments([null])).toThrow(PromptAttachmentError);
    expect(parsePromptAttachments([{ type: "file", path: "a.txt" }])).toEqual([
      { type: "file", path: "a.txt" },
    ]);
    expect(() => parsePromptAttachments([{ type: "image" }])).toThrow(
      "Each attachment needs a workspace path",
    );
    expect(() => parsePromptAttachments([{ type: "image", path: "a\0.png" }])).toThrow(
      "null bytes",
    );
    expect(() =>
      parsePromptAttachments(
        Array.from({ length: MAX_PROMPT_ATTACHMENTS + 1 }, () => ({
          type: "image",
          path: "a.png",
        })),
      ),
    ).toThrow(`at most ${MAX_PROMPT_ATTACHMENTS}`);
  });
});

describe("readPromptImages", () => {
  test("reads a workspace image and identifies its format from the bytes", async () => {
    const root = await workspace();
    await fs.writeFile(resolve(root, "shot.png"), ONE_PIXEL_PNG);
    await fs.mkdir(resolve(root, "nested"));
    // Named .png but actually a JPEG: the model is shown bytes, so the
    // signature has to win over the caller-supplied extension.
    await fs.writeFile(resolve(root, "nested/mislabelled.png"), JPEG_HEADER);

    expect(
      await readPromptImages(
        [image("shot.png"), image(resolve(root, "nested/mislabelled.png"))],
        root,
      ),
    ).toEqual([
      {
        data: ONE_PIXEL_PNG.toString("base64"),
        mimeType: "image/png",
        path: "shot.png",
        // A relative request still yields an absolute path, so the transcript's
        // `file://` URL is well formed rather than `file://shot.png`.
        absolutePath: resolve(root, "shot.png"),
      },
      {
        data: JPEG_HEADER.toString("base64"),
        mimeType: "image/jpeg",
        path: resolve(root, "nested/mislabelled.png"),
        absolutePath: resolve(root, "nested/mislabelled.png"),
      },
    ]);
  });

  test("accepts safe workspace directories whose names begin with two dots", async () => {
    const root = await workspace();
    await fs.mkdir(resolve(root, "..screens"));
    await fs.writeFile(resolve(root, "..screens/shot.png"), ONE_PIXEL_PNG);

    await expect(readPromptImages([image("..screens/shot.png")], root)).resolves.toEqual([
      {
        data: ONE_PIXEL_PNG.toString("base64"),
        mimeType: "image/png",
        path: "..screens/shot.png",
        absolutePath: resolve(root, "..screens/shot.png"),
      },
    ]);
  });

  test("refuses a path that escapes the workspace, directly or through a symlink", async () => {
    const root = await workspace();
    const outside = await workspace();
    await fs.writeFile(resolve(outside, "secret.png"), ONE_PIXEL_PNG);
    await fs.symlink(resolve(outside, "secret.png"), resolve(root, "link.png"));
    await fs.symlink(outside, resolve(root, "escape"));

    for (const path of [
      resolve(outside, "secret.png"),
      "../secret.png",
      "link.png",
      "escape/secret.png",
    ]) {
      await expect(readPromptImages([image(path)], root)).rejects.toThrow(PromptAttachmentError);
    }
  });

  test("refuses unreadable, empty, oversized, and non-image files", async () => {
    const root = await workspace();
    await fs.writeFile(resolve(root, "empty.png"), "");
    await fs.writeFile(resolve(root, "notes.txt"), "plain text");
    await fs.writeFile(resolve(root, "huge.png"), Buffer.alloc(MAX_IMAGE_ATTACHMENT_BYTES + 1));
    await fs.mkdir(resolve(root, "directory.png"));

    await expect(readPromptImages([image("missing.png")], root)).rejects.toThrow(
      "could not be read",
    );
    await expect(readPromptImages([image("empty.png")], root)).rejects.toThrow("empty");
    await expect(readPromptImages([image("notes.txt")], root)).rejects.toThrow(
      "PNG, JPEG, GIF, or WebP",
    );
    await expect(readPromptImages([image("huge.png")], root)).rejects.toThrow("8MB");
    await expect(readPromptImages([image("directory.png")], root)).rejects.toThrow(
      PromptAttachmentError,
    );
  });

  test("bounds the total bytes one prompt can carry", async () => {
    const root = await workspace();
    const large = Buffer.concat([
      ONE_PIXEL_PNG,
      Buffer.alloc(MAX_IMAGE_ATTACHMENT_BYTES - ONE_PIXEL_PNG.length),
    ]);
    for (let index = 0; index < 5; index += 1) {
      await fs.writeFile(resolve(root, `large-${index}.png`), large);
    }
    await expect(
      readPromptImages(
        Array.from({ length: 5 }, (_, index) => image(`large-${index}.png`)),
        root,
      ),
    ).rejects.toThrow("32MB");
  });
});

describe("assertStableRead", () => {
  const identity = { dev: 1, ino: 2, size: 64, mtimeMs: 1_000, ctimeMs: 1_000 };

  test("accepts a file whose identity and length survived the read", () => {
    expect(() => assertStableRead(identity, { ...identity }, 64)).not.toThrow();
  });

  test("refuses every way a file can move under an in-flight read", () => {
    // Each of these is a real swap the opened handle cannot see by itself: the
    // bytes already read would be sent as an image the file no longer contains.
    const cases = [
      ["replaced on another device", { ...identity, dev: 9 }, 64],
      ["replaced by a new inode", { ...identity, ino: 9 }, 64],
      ["rewritten at a different length", { ...identity, size: 128 }, 64],
      ["rewritten in place", { ...identity, mtimeMs: 2_000 }, 64],
      ["relinked without a content change", { ...identity, ctimeMs: 2_000 }, 64],
      ["read short of the length it reports", { ...identity }, 32],
    ] as const;

    // Labelled outcomes rather than a bare loop of `toThrow`, so a regression
    // names the case that stopped rejecting instead of a line number.
    expect(
      cases.map(([label, final, bytesRead]) => {
        try {
          assertStableRead(identity, final, bytesRead);
          return [label, "accepted"];
        } catch (error) {
          return [label, error instanceof PromptAttachmentError ? error.code : "unexpected error"];
        }
      }),
    ).toEqual(cases.map(([label]) => [label, "attachment_changed"]));
  });
});

describe("the launcher's coordinator attachment root", () => {
  // A read-only coordinator's workspace is the user's own checkout, so its
  // attachments are staged under application data instead. That directory is
  // named by the process environment, never by a request.
  const previous = process.env.ORKESTRATOR_BRIDGE_ATTACHMENT_ROOT;

  afterEach(() => {
    if (previous === undefined) delete process.env.ORKESTRATOR_BRIDGE_ATTACHMENT_ROOT;
    else process.env.ORKESTRATOR_BRIDGE_ATTACHMENT_ROOT = previous;
  });

  test("reads an image staged outside the workspace", async () => {
    const root = await workspace();
    const attachments = await workspace();
    await fs.writeFile(resolve(attachments, "pasted.png"), ONE_PIXEL_PNG);
    process.env.ORKESTRATOR_BRIDGE_ATTACHMENT_ROOT = attachments;

    await expect(
      readPromptImages([image(resolve(attachments, "pasted.png"))], root),
    ).resolves.toEqual([
      {
        data: ONE_PIXEL_PNG.toString("base64"),
        mimeType: "image/png",
        path: resolve(attachments, "pasted.png"),
        absolutePath: resolve(attachments, "pasted.png"),
      },
    ]);
  });

  test("still refuses a path outside both roots, and a symlink out of the extra root", async () => {
    const root = await workspace();
    const attachments = await workspace();
    const elsewhere = await workspace();
    await fs.writeFile(resolve(elsewhere, "secret.png"), ONE_PIXEL_PNG);
    await fs.symlink(resolve(elsewhere, "secret.png"), resolve(attachments, "link.png"));
    process.env.ORKESTRATOR_BRIDGE_ATTACHMENT_ROOT = attachments;

    for (const path of [resolve(elsewhere, "secret.png"), resolve(attachments, "link.png")]) {
      await expect(readPromptImages([image(path)], root)).rejects.toThrow(PromptAttachmentError);
    }
  });
});

describe("PDF attachments as embedded binary resources", () => {
  // A minimal PDF header followed by a NUL, as real PDFs carry binary streams.
  const PDF = Buffer.concat([Buffer.from("%PDF-1.7\n%\xe2\xe3\n", "latin1"), Buffer.from([0])]);
  const pdfAllowed = { embeddedBinaryFormats: ["pdf"] as const };

  function file(path: string): ReturnType<typeof parsePromptAttachments>[number] {
    return { type: "file", path, filename: path };
  }

  async function refusal(promise: Promise<unknown>): Promise<string> {
    try {
      await promise;
      return "accepted";
    } catch (error) {
      return error instanceof PromptAttachmentError ? error.code : "unexpected error";
    }
  }

  test("reads a workspace PDF as a base64 blob when the provider allows PDF", async () => {
    const root = await workspace();
    await fs.mkdir(resolve(root, "docs"));
    await fs.writeFile(resolve(root, "docs/report.pdf"), PDF);

    const contents = await readPromptContents([file("docs/report.pdf")], root, pdfAllowed);
    expect(contents).toEqual([
      {
        type: "blob",
        data: PDF.toString("base64"),
        mimeType: "application/pdf",
        path: "docs/report.pdf",
        absolutePath: resolve(root, "docs/report.pdf"),
        filename: "docs/report.pdf",
      },
    ]);
    // The block the agent receives: an ACP embedded resource, never text.
    expect(acpPromptContentBlock(contents[0]!)).toEqual({
      type: "resource",
      resource: {
        uri: pathToFileURL(resolve(root, "docs/report.pdf")).href,
        mimeType: "application/pdf",
        blob: PDF.toString("base64"),
      },
    });
    const block = acpPromptContentBlock(contents[0]!) as { resource: { blob: string } };
    expect(Buffer.from(block.resource.blob, "base64")).toEqual(PDF);
  });

  test("refuses a PDF as an unsupported format unless the provider allows it", async () => {
    const root = await workspace();
    await fs.writeFile(resolve(root, "report.pdf"), PDF);
    // An all-ASCII PDF has no NUL byte, so before this check it would have gone
    // out as text/plain; the signature decides, not the text heuristic.
    await fs.writeFile(resolve(root, "ascii.pdf"), "%PDF-1.4\n1 0 obj << >> endobj\n%%EOF\n");

    for (const options of [undefined, {}, { embeddedBinaryFormats: [] }]) {
      expect(await refusal(readPromptContents([file("report.pdf")], root, options))).toBe(
        "attachment_unsupported_format",
      );
      expect(await refusal(readPromptContents([file("ascii.pdf")], root, options))).toBe(
        "attachment_unsupported_format",
      );
    }
    // Allowing PDF does not make an image attachment of one acceptable.
    expect(await refusal(readPromptContents([image("report.pdf")], root, pdfAllowed))).toBe(
      "attachment_unsupported_format",
    );
  });

  test("keeps the workspace boundary: symlinks and paths outside are refused", async () => {
    const root = await workspace();
    const outside = await workspace();
    await fs.writeFile(resolve(outside, "secret.pdf"), PDF);
    await fs.symlink(resolve(outside, "secret.pdf"), resolve(root, "link.pdf"));
    await fs.writeFile(resolve(root, "inside.pdf"), PDF);
    await fs.symlink(resolve(root, "inside.pdf"), resolve(root, "alias.pdf"));

    expect(
      await refusal(readPromptContents([file(resolve(outside, "secret.pdf"))], root, pdfAllowed)),
    ).toBe("attachment_outside_workspace");
    expect(await refusal(readPromptContents([file("../secret.pdf")], root, pdfAllowed))).toBe(
      "attachment_outside_workspace",
    );
    expect(await refusal(readPromptContents([file("link.pdf")], root, pdfAllowed))).toBe(
      "attachment_symlink_not_allowed",
    );
    expect(await refusal(readPromptContents([file("alias.pdf")], root, pdfAllowed))).toBe(
      "attachment_symlink_not_allowed",
    );
  });

  test("bounds a PDF by its base64 size, not its raw size", async () => {
    const root = await workspace();
    // The largest raw size whose encoding still fits the 8MB ceiling.
    const largestRaw = (MAX_EMBEDDED_BLOB_BASE64_BYTES / 4) * 3;
    expect(base64EncodedLength(largestRaw)).toBe(MAX_EMBEDDED_BLOB_BASE64_BYTES);
    const fits = Buffer.concat([PDF, Buffer.alloc(largestRaw - PDF.length)]);
    const tooBig = Buffer.concat([fits, Buffer.alloc(1)]);
    // Under the raw 8MB image limit, so only the encoded size refuses it.
    expect(tooBig.length).toBeLessThan(MAX_IMAGE_ATTACHMENT_BYTES);
    await fs.writeFile(resolve(root, "fits.pdf"), fits);
    await fs.writeFile(resolve(root, "too-big.pdf"), tooBig);
    await fs.writeFile(resolve(root, "notes.txt"), "a text attachment");

    await expect(readPromptContents([file("fits.pdf")], root, pdfAllowed)).resolves.toHaveLength(1);
    expect(await refusal(readPromptContents([file("too-big.pdf")], root, pdfAllowed))).toBe(
      "attachment_too_large",
    );
    // One refused attachment refuses the whole prompt: nothing partial is
    // returned for the attachments read before it.
    expect(
      await refusal(readPromptContents([file("notes.txt"), file("too-big.pdf")], root, pdfAllowed)),
    ).toBe("attachment_too_large");

    // The prompt total counts the encoded size too: four PDFs of 6MB raw fill
    // the 32MB total once encoded, so a fifth is refused although the raw
    // bytes (30MB) would fit.
    expect(
      await refusal(
        readPromptContents(
          Array.from({ length: 5 }, () => file("fits.pdf")),
          root,
          pdfAllowed,
        ),
      ),
    ).toBe("attachment_too_large");
  });

  test("needs the agent to declare embeddedContext, whatever the allowlist says", () => {
    const blob = {
      type: "blob" as const,
      data: PDF.toString("base64"),
      mimeType: "application/pdf",
      path: "report.pdf",
      absolutePath: "/workspace/report.pdf",
    };
    for (const capabilities of [undefined, {}, { image: true, embeddedContext: false }]) {
      let code = "accepted";
      try {
        assertPromptContentsDeclared([blob], capabilities, "acp-fixture");
      } catch (error) {
        code = error instanceof PromptAttachmentError ? error.code : "unexpected error";
      }
      expect(code).toBe("attachment_invalid");
    }
    expect(() =>
      assertPromptContentsDeclared([blob], { embeddedContext: true }, "acp-fixture"),
    ).not.toThrow();
  });
});
