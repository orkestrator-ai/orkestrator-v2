/**
 * `transcript_media_pin` uses the registered readers for workspace files,
 * refuses another environment's container, and answers with the first bytes
 * a message showed after the file is overwritten.
 */
import { registrarFrom } from "./registry-contracts.js";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import sharp from "sharp";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { TRANSCRIPT_MEDIA_PIN_COMMAND } from "@orkestrator/protocol/transcript-media-pins";
import type { CommandContext, CommandHandler } from "./context.js";
import { registerTranscriptMediaCommands } from "./registry-transcript-media.js";

let dataDir: string;
let workspace: string;
const commands = new Map<string, CommandHandler>();
const readerCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
let containerBytes = "container round 1";

registerTranscriptMediaCommands(
  registrarFrom((name, handler) => commands.set(name, handler)),
  (name) => commands.get(name),
);
commands.set("read_file_base64", async (args) => {
  readerCalls.push({ name: "read_file_base64", args: args as Record<string, unknown> });
  const { readFile } = await import("node:fs/promises");
  return (await readFile(String(args.filePath))).toString("base64");
});
commands.set("read_container_file_base64", async (args) => {
  readerCalls.push({ name: "read_container_file_base64", args: args as Record<string, unknown> });
  return `${Buffer.from(containerBytes).toString("base64")}\n`;
});

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(os.tmpdir(), "orkestrator-media-pin-data-"));
  workspace = await mkdtemp(path.join(os.tmpdir(), "orkestrator-media-pin-workspace-"));
  readerCalls.length = 0;
  containerBytes = "container round 1";
  pipelineLookups = 0;
});
afterEach(async () => {
  await rm(dataDir, { recursive: true, force: true });
  await rm(workspace, { recursive: true, force: true });
});

let pipelineLookups = 0;

function invoke(args: Record<string, unknown>, containerId: string | null = null): Promise<any> {
  const context = {
    storage: {
      getDataDir: () => dataDir,
      getEnvironment: async (id: string) =>
        id === "env-1" ? { id, containerId, environmentType: "local" } : null,
      // The temporary-image fallback's first read; counted, never answered.
      getBuildPipeline: async () => {
        pipelineLookups += 1;
        return null;
      },
    },
  } as unknown as CommandContext;
  return Promise.resolve(commands.get(TRANSCRIPT_MEDIA_PIN_COMMAND)!(args as never, context));
}

const decode = (response: { dataBase64: string }) =>
  Buffer.from(response.dataBase64, "base64").toString();
const scope = { environmentId: "env-1", logicalSessionKey: "tab-1" };

describe("transcript_media_pin", () => {
  test("a tile uses the same original pin, including after a workspace overwrite", async () => {
    const shot = path.join(workspace, "large.png");
    const original = await sharp({
      create: { width: 1800, height: 900, channels: 4, background: "#abcd" },
    })
      .png()
      .toBuffer();
    await writeFile(shot, original);
    const request = { ...scope, messageId: "tile", path: shot };
    const preview = await invoke({ ...request, thumbnail: true });
    const bytes = Buffer.from(preview.dataBase64, "base64");
    expect(preview.thumbnail).toBe(true);
    expect(preview.status).toBe("pinned");
    expect(bytes.length).toBeLessThan(original.length);
    expect(preview.byteLength).toBe(bytes.length);
    expect(preview.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
    expect(await sharp(bytes).metadata()).toMatchObject({
      format: "webp",
      width: 576,
      height: 288,
      hasAlpha: true,
    });
    await writeFile(shot, "overwritten");
    const full = await invoke(request);
    expect(full.thumbnail).toBeUndefined();
    expect(full.dataBase64).toBe(original.toString("base64"));
    expect(full.capturedAt).toBe(preview.capturedAt);
    expect(readerCalls).toHaveLength(1);
  });

  test("a container tile is resized on its host, with the original still available", async () => {
    const original = await sharp({
      create: { width: 300, height: 1200, channels: 3, background: "green" },
    })
      .png()
      .toBuffer();
    const saved = commands.get("read_container_file_base64")!;
    commands.set("read_container_file_base64", async () => original.toString("base64"));
    try {
      const request = { ...scope, messageId: "tile", path: "shot.png", containerId: "c" };
      await expect(invoke({ ...request, thumbnail: true }, "different")).rejects.toThrow(
        "Access denied",
      );
      const preview = await invoke({ ...request, thumbnail: true }, "c");
      expect(await sharp(Buffer.from(preview.dataBase64, "base64")).metadata()).toMatchObject({
        format: "webp",
        width: 192,
        height: 768,
      });
      expect((await invoke(request, "c")).dataBase64).toBe(original.toString("base64"));
    } finally {
      commands.set("read_container_file_base64", saved);
    }
  });

  test("a document disguised as a raster is never decoded or returned as a thumbnail", async () => {
    const shot = path.join(workspace, "bad.png");
    await writeFile(shot, "<svg></svg>");
    await expect(
      invoke({ ...scope, messageId: "tile", path: shot, thumbnail: true }),
    ).rejects.toThrow("Unsupported thumbnail source");
  });

  test("a host image keeps the version its message first showed", async () => {
    const shot = path.join(workspace, "1-top.png");
    await writeFile(shot, "round 1");
    const modified = new Date("2026-10-29T10:00:00.000Z");
    await utimes(shot, modified, modified);

    const first = await invoke({ ...scope, messageId: "m1", path: shot });
    expect(first).toMatchObject({
      status: "pinned",
      byteLength: 7,
      fileModifiedAt: "2026-10-29T10:00:00.000Z",
    });
    expect(decode(first)).toBe("round 1");
    expect(readerCalls).toEqual([{ name: "read_file_base64", args: { filePath: shot } }]);

    await writeFile(shot, "round 2!");
    expect(decode(await invoke({ ...scope, messageId: "m1", path: shot }))).toBe("round 1");
    expect(decode(await invoke({ ...scope, messageId: "m2", path: shot }))).toBe("round 2!");
    // The saved m1 copy answered without a second read.
    expect(readerCalls).toHaveLength(2);
  });

  test("a container image is read through the container reader with a relative path", async () => {
    const first = await invoke(
      { ...scope, messageId: "m1", path: "/workspace/shots/a.png", containerId: "c-1" },
      "c-1",
    );
    expect(decode(first)).toBe("container round 1");
    expect(readerCalls).toEqual([
      {
        name: "read_container_file_base64",
        args: { containerId: "c-1", filePath: "shots/a.png" },
      },
    ]);
    containerBytes = "container round 2";
    // Same reference written relatively: the same pin.
    const again = await invoke(
      { ...scope, messageId: "m1", path: "shots/a.png", containerId: "c-1" },
      "c-1",
    );
    expect(decode(again)).toBe("container round 1");
  });

  test("refuses another environment's container and paths that escape /workspace", async () => {
    await expect(
      invoke({ ...scope, messageId: "m1", path: "a.png", containerId: "c-other" }, "c-1"),
    ).rejects.toThrow("Access denied");
    await expect(
      invoke({ ...scope, messageId: "m1", path: "a.png", containerId: "c-1" }, null),
    ).rejects.toThrow("Access denied");
    await expect(
      invoke({ ...scope, messageId: "m1", path: "../etc/passwd", containerId: "c-1" }, "c-1"),
    ).rejects.toThrow("outside the container workspace");
    expect(readerCalls).toEqual([]);
  });

  test("validates its arguments before reading", async () => {
    await expect(invoke({ ...scope, messageId: "m1", path: "relative.png" })).rejects.toThrow(
      "must be absolute",
    );
    await expect(invoke({ ...scope, path: "/w/a.png" })).rejects.toThrow("messageId is required");
    // Tolerant since plan item 7004: an unknown key is dropped, never refused,
    // so the refusal is the path's.
    await expect(
      invoke({ ...scope, messageId: "m1", path: "relative.png", extra: true }),
    ).rejects.toThrow("must be absolute");
    await expect(
      invoke({ ...scope, environmentId: "env-missing", messageId: "m1", path: "/w/a.png" }),
    ).rejects.toThrow("Environment not found");
    expect(readerCalls).toEqual([]);
  });

  test("a pipeline row hint keeps the display message's workspace pin under /tmp", async () => {
    // A managed worktree can itself live under /tmp.
    const tmpWorkspace = await mkdtemp("/tmp/orkestrator-media-pin-worktree-");
    try {
      const shot = path.join(tmpWorkspace, "shot.png");
      await writeFile(shot, "round 1");
      const hint = { messageId: "stored-row", messageIndex: 3, partIndex: 1 };
      // Pinned before the hint existed, under the display message.
      expect(decode(await invoke({ ...scope, messageId: "row:block:2", path: shot }))).toBe(
        "round 1",
      );
      await writeFile(shot, "round 2!");
      expect(
        decode(
          await invoke({ ...scope, messageId: "row:block:2", path: shot, pipelineImage: hint }),
        ),
      ).toBe("round 1");
      await rm(shot);
      expect(
        decode(
          await invoke({ ...scope, messageId: "row:block:2", path: shot, pipelineImage: hint }),
        ),
      ).toBe("round 1");
      expect(readerCalls).toHaveLength(1);
      // A refusal inside the roots is the reader's own; it never falls through.
      await expect(
        invoke({
          ...scope,
          messageId: "row:block:3",
          path: path.join(tmpWorkspace, "missing.png"),
          pipelineImage: hint,
        }),
      ).rejects.toThrow("ENOENT");
      expect(pipelineLookups).toBe(0);
    } finally {
      await rm(tmpWorkspace, { recursive: true, force: true });
    }
  });

  test("reader errors reach the caller unchanged", async () => {
    await expect(
      invoke({ ...scope, messageId: "m1", path: path.join(workspace, "missing.png") }),
    ).rejects.toThrow("ENOENT");
  });
});
