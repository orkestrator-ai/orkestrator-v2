/**
 * `transcript_media_pin` uses the registered readers for workspace files,
 * refuses another environment's container, and answers with the first bytes
 * a message showed after the file is overwritten.
 */
import { registrarFrom } from "./registry-contracts.js";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import sharp from "sharp";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { coordinatorRuntimeId } from "@orkestrator/protocol/coordinator";
import { TRANSCRIPT_MEDIA_PIN_COMMAND } from "@orkestrator/protocol/transcript-media-pins";
import { coordinatorAttachmentsRoot } from "../storage/coordinators.js";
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

describe("transcript_media_pin for a coordinator conversation", () => {
  const coordinator = (conversationId?: string) => ({
    environmentId: coordinatorRuntimeId("c1", conversationId),
    logicalSessionKey: "tab-1",
    messageId: "user-1",
  });

  async function stage(conversationId: string, name: string, bytes: Uint8Array | string) {
    const directory = path.join(coordinatorAttachmentsRoot(dataDir), "c1", conversationId);
    await mkdir(directory, { recursive: true });
    const file = path.join(directory, name);
    await writeFile(file, bytes);
    return file;
  }

  test("a staged attachment gets a cached-as-pinned tile and original without an environment row or a stored pin", async () => {
    const original = await sharp({
      create: { width: 2400, height: 1200, channels: 3, background: "navy" },
    })
      .png()
      .toBuffer();
    const staged = await stage("v1", "staged.png", original);
    const modified = new Date("2026-12-18T10:00:00.000Z");
    await utimes(staged, modified, modified);

    const tile = await invoke({ ...coordinator("v1"), path: staged, thumbnail: true });
    const tileBytes = Buffer.from(tile.dataBase64, "base64");
    expect(tile).toMatchObject({
      thumbnail: true,
      status: "pinned",
      capturedAt: modified.toISOString(),
      byteLength: tileBytes.length,
      sha256: createHash("sha256").update(tileBytes).digest("hex"),
    });
    expect(tile.fileModifiedAt).toBeUndefined();
    expect(tileBytes.length).toBeLessThan(original.length);
    expect(await sharp(tileBytes).metadata()).toMatchObject({
      format: "webp",
      width: 576,
      height: 288,
    });

    const full = await invoke({ ...coordinator("v1"), path: staged });
    expect(full.thumbnail).toBeUndefined();
    expect(full.status).toBe("pinned");
    expect(full.dataBase64).toBe(original.toString("base64"));
    expect(full.sha256).toBe(createHash("sha256").update(original).digest("hex"));

    // Both went through the confined host reader; nothing was saved twice.
    expect(readerCalls.map(({ name }) => name)).toEqual(["read_file_base64", "read_file_base64"]);
    expect(await readdir(dataDir)).toEqual(["coordinator-attachments"]);
  });

  test("a runtime id without a conversation serves any of that coordinator's attachments", async () => {
    const staged = await stage("v2", "a.png", "bytes");
    expect(decode(await invoke({ ...coordinator(), path: staged }))).toBe("bytes");
  });

  test("anything outside the conversation's attachment directory is refused before it is read", async () => {
    const otherConversation = await stage("v2", "other.png", "other");
    const workspaceFile = path.join(workspace, "shot.png");
    await writeFile(workspaceFile, "workspace");
    const escape = path.join(coordinatorAttachmentsRoot(dataDir), "c1", "v1", "escape.png");
    await mkdir(path.dirname(escape), { recursive: true });
    await symlink(workspaceFile, escape);
    const otherCoordinator = path.join(coordinatorAttachmentsRoot(dataDir), "c2", "v1", "x.png");
    await mkdir(path.dirname(otherCoordinator), { recursive: true });
    await writeFile(otherCoordinator, "c2");

    for (const target of [
      otherConversation,
      workspaceFile,
      escape,
      otherCoordinator,
      path.join(coordinatorAttachmentsRoot(dataDir), "c1", "v1"),
      path.join(coordinatorAttachmentsRoot(dataDir), "c1", "v1", "missing.png"),
      "relative.png",
    ]) {
      await expect(invoke({ ...coordinator("v1"), path: target })).rejects.toThrow(
        "not an attachment of this coordinator conversation",
      );
    }
    expect(readerCalls).toEqual([]);
  });

  test("a container reference is refused for a coordinator conversation", async () => {
    await expect(
      invoke({ ...coordinator("v1"), path: "shot.png", containerId: "c" }),
    ).rejects.toThrow("a coordinator conversation has no container");
    expect(readerCalls).toEqual([]);
  });
});
