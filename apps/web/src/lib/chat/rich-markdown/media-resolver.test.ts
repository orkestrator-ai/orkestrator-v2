import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import {
  IMAGE_THUMBNAIL_FAILURES,
  imageThumbnailFailure,
  TRANSCRIPT_MEDIA_PIN_COMMAND,
} from "@orkestrator/protocol/transcript-media-pins";
import { coordinatorRuntimeId } from "@orkestrator/protocol/coordinator";
import { invoke } from "@/lib/native/backend";
import { clearImagePreviewCache } from "@/lib/chat/image-preview-cache";
import { cacheToolDetails, cachedToolDetails } from "@/components/chat/NativeMessage.shared";
import {
  clearMediaResolverInflight,
  resolveMedia,
  resolveMediaUrl,
  setThumbnailBusyRetryDelaysForTesting,
} from "./media-resolver";

const invokeMock = invoke as unknown as ReturnType<typeof mock>;

afterEach(() => {
  clearMediaResolverInflight();
  invokeMock.mockReset();
});

test.each(["?v=2", "#preview"])(
  "keeps image/webp on a local image path with %s",
  async (suffix) => {
    const path = `/workspace/photo.webp${suffix}`;
    invokeMock.mockResolvedValue("UklGRgAAAABXRUJQ");
    await expect(resolveMediaUrl({ path }, { cacheImage: true })).resolves.toBe(
      "data:image/webp;base64,UklGRgAAAABXRUJQ",
    );
    expect(invokeMock).toHaveBeenCalledWith("read_file_base64", { filePath: path });
  },
);

test("reads the path from a file URL without the query or fragment", async () => {
  invokeMock.mockResolvedValue("UklGRgAAAABXRUJQ");
  await expect(
    resolveMediaUrl(
      { path: "photo", fileUrl: "file:///workspace/photo.webp?v=2#preview" },
      { cacheImage: true },
    ),
  ).resolves.toBe("data:image/webp;base64,UklGRgAAAABXRUJQ");
  expect(invokeMock).toHaveBeenCalledWith("read_file_base64", {
    filePath: "/workspace/photo.webp",
  });
});

describe("thumbnail failures", () => {
  const pin = { environmentId: "env-1", logicalSessionKey: "tab-1", messageId: "m1" };
  const reference = { path: "/workspace/shot.png" };
  const pinned = (dataBase64: string, extra: Record<string, unknown> = {}) => ({
    status: "pinned",
    capturedAt: "2026-10-29T10:00:01.000Z",
    sha256: "0".repeat(64),
    byteLength: dataBase64.length,
    dataBase64,
    ...extra,
  });
  let savedDelays: readonly number[] = [];
  beforeEach(() => {
    savedDelays = setThumbnailBusyRetryDelaysForTesting([1, 1]);
  });
  afterEach(() => {
    setThumbnailBusyRetryDelaysForTesting(savedDelays);
    clearImagePreviewCache();
  });
  const pinCalls = () =>
    invokeMock.mock.calls.filter(([name]) => name === TRANSCRIPT_MEDIA_PIN_COMMAND);

  test("a busy node is asked again after a backoff", async () => {
    let attempts = 0;
    invokeMock.mockImplementation(async () => {
      attempts += 1;
      if (attempts < 3) throw new Error(`Error: ${IMAGE_THUMBNAIL_FAILURES.busy}`);
      return pinned("dGlsZQ==", { thumbnail: true });
    });
    await expect(
      resolveMedia(reference, { cacheImage: true, thumbnail: true, pin }),
    ).resolves.toMatchObject({ url: "data:image/webp;base64,dGlsZQ==", thumbnail: true });
    expect(pinCalls()).toHaveLength(3);
  });

  test("a node that stays busy reports it as retryable, without reading the original", async () => {
    invokeMock.mockRejectedValue(new Error(IMAGE_THUMBNAIL_FAILURES.busy));
    const error = await resolveMedia(reference, { cacheImage: true, thumbnail: true, pin }).catch(
      (failure: unknown) => failure,
    );
    expect(imageThumbnailFailure(error)).toBe("busy");
    expect(pinCalls()).toHaveLength(3);
    expect(pinCalls().every(([, args]) => (args as { thumbnail?: boolean }).thumbnail)).toBe(true);
    expect(invokeMock.mock.calls.some(([name]) => name === "read_file_base64")).toBe(false);
  });

  test("a raster the resizer cannot convert is read as its original", async () => {
    invokeMock.mockImplementation(async (_name: string, args: { thumbnail?: boolean }) => {
      if (args.thumbnail) throw new Error(IMAGE_THUMBNAIL_FAILURES.unavailable);
      return pinned("b3JpZ2luYWw=");
    });
    const resolved = await resolveMedia(reference, { cacheImage: true, thumbnail: true, pin });
    expect(resolved.url).toBe("data:image/png;base64,b3JpZ2luYWw=");
    expect(resolved.thumbnail).toBeUndefined();
    expect(pinCalls().map(([, args]) => (args as { thumbnail?: boolean }).thumbnail)).toEqual([
      true,
      undefined,
    ]);
  });

  test.each([
    ["a size limit", IMAGE_THUMBNAIL_FAILURES.tooLarge],
    ["an unsupported source", IMAGE_THUMBNAIL_FAILURES.unsupported],
    ["a pin storage or read failure", "Saved image storage could not be read"],
  ])("%s fails the tile closed without reading the original", async (_label, message) => {
    invokeMock.mockRejectedValue(new Error(message));
    await expect(
      resolveMedia(reference, { cacheImage: true, thumbnail: true, pin }),
    ).rejects.toThrow(message);
    expect(pinCalls()).toHaveLength(1);
    expect(invokeMock.mock.calls.some(([name]) => name === "read_file_base64")).toBe(false);
  });

  test("a deferred detail that could not be converted is read as its original", async () => {
    const load = mock(async (detailRef: string, thumbnail?: boolean) => {
      if (thumbnail) throw new Error(IMAGE_THUMBNAIL_FAILURES.unavailable);
      return { detailRef, fileDataUrl: "data:image/png;base64,b3JpZ2luYWw=" };
    });
    const resolved = await resolveMedia(
      { path: "shot.png", detailRef: "resolver-unconvertible" },
      { cacheImage: true, thumbnail: true, loadToolDetails: load },
    );
    expect(resolved.url).toBe("data:image/png;base64,b3JpZ2luYWw=");
    expect(load.mock.calls).toEqual([["resolver-unconvertible", true], ["resolver-unconvertible"]]);
  });

  test("a thumbnail written to the shared detail cache never answers an original read", async () => {
    const detailRef = "resolver-thumbnail-cache";
    cacheToolDetails({ detailRef, thumbnail: true, fileDataUrl: "data:image/webp;base64,AAAA" });
    const load = mock(async (ref: string) => ({
      detailRef: ref,
      fileDataUrl: "data:image/png;base64,b3JpZ2luYWw=",
    }));
    await expect(
      resolveMedia(
        { path: "shot.png", detailRef },
        {
          cacheImage: true,
          loadToolDetails: load,
          detailCache: { read: cachedToolDetails, write: cacheToolDetails },
        },
      ),
    ).resolves.toMatchObject({ url: "data:image/png;base64,b3JpZ2luYWw=" });
    expect(load.mock.calls).toEqual([[detailRef]]);
  });
});

describe("coordinator conversations", () => {
  // A coordinator transcript's pin scope names its runtime id; there is no
  // environment row behind it.
  const pin = {
    environmentId: coordinatorRuntimeId("c1", "v1"),
    logicalSessionKey: "tab-1",
    messageId: "user-1",
  };
  const staged = { path: "/data/coordinator-attachments/c1/v1/staged.png" };
  const pinned = (dataBase64: string, extra: Record<string, unknown> = {}) => ({
    status: "pinned",
    capturedAt: "2026-12-18T10:00:00.000Z",
    sha256: "0".repeat(64),
    byteLength: dataBase64.length,
    dataBase64,
    ...extra,
  });
  const callsOf = (command: string) =>
    invokeMock.mock.calls.filter(([name]) => name === command).map(([, args]) => args);
  afterEach(() => {
    clearImagePreviewCache();
  });

  test("a staged attachment's tile and original are pinned and cached, with no full read for the tile", async () => {
    invokeMock.mockImplementation(async (command: string, args: { thumbnail?: boolean }) => {
      if (command !== TRANSCRIPT_MEDIA_PIN_COMMAND) throw new Error(`unexpected ${command}`);
      return args.thumbnail ? pinned("dGlsZQ==", { thumbnail: true }) : pinned("ZnVsbA==");
    });
    const tile = () => resolveMedia(staged, { cacheImage: true, thumbnail: true, pin });
    await expect(tile()).resolves.toMatchObject({
      url: "data:image/webp;base64,dGlsZQ==",
      thumbnail: true,
    });
    // A remount is served from the cache.
    await expect(tile()).resolves.toMatchObject({ url: "data:image/webp;base64,dGlsZQ==" });
    const original = () => resolveMedia(staged, { cacheImage: true, pin });
    await expect(original()).resolves.toMatchObject({ url: "data:image/png;base64,ZnVsbA==" });
    await expect(original()).resolves.toMatchObject({ url: "data:image/png;base64,ZnVsbA==" });
    expect(callsOf(TRANSCRIPT_MEDIA_PIN_COMMAND)).toEqual([
      { ...pin, path: staged.path, thumbnail: true },
      { ...pin, path: staged.path },
    ]);
    expect(callsOf("read_file_base64")).toEqual([]);
  });

  test.each([
    ["a node that predates coordinator pins", "Environment not found"],
    [
      "a path outside the conversation's attachments",
      "Access denied: the file is not an attachment of this coordinator conversation",
    ],
  ])("%s falls back to the confined direct read, never cached", async (_label, refusal) => {
    invokeMock.mockImplementation(async (command: string) => {
      if (command === "read_file_base64") return "ZnVsbA==";
      throw new Error(refusal);
    });
    for (const thumbnail of [true, true, false]) {
      await expect(
        resolveMedia(staged, { cacheImage: true, thumbnail, pin }),
      ).resolves.toMatchObject({ url: "data:image/png;base64,ZnVsbA==" });
    }
    expect(callsOf(TRANSCRIPT_MEDIA_PIN_COMMAND)).toHaveLength(3);
    expect(callsOf("read_file_base64")).toEqual([
      { filePath: staged.path },
      { filePath: staged.path },
      { filePath: staged.path },
    ]);
  });

  test("a tile the node could not resize is not answered with the full file", async () => {
    invokeMock.mockImplementation(async () => {
      throw new Error(`Error: ${IMAGE_THUMBNAIL_FAILURES.tooLarge}`);
    });
    const error = await resolveMedia(staged, { cacheImage: true, thumbnail: true, pin }).catch(
      (caught: unknown) => caught,
    );
    expect(imageThumbnailFailure(error)).toBe("tooLarge");
    expect(callsOf("read_file_base64")).toEqual([]);
  });

  test("a container reference the node refuses is read through the container reader", async () => {
    invokeMock.mockImplementation(async (command: string) => {
      if (command === "read_container_file_base64") return "Y29udGFpbmVy";
      throw new Error("Access denied: a coordinator conversation has no container");
    });
    await expect(
      resolveMedia(
        { path: "/workspace/shot.png", containerId: "abc" },
        { cacheImage: true, thumbnail: true, pin },
      ),
    ).resolves.toMatchObject({ url: "data:image/png;base64,Y29udGFpbmVy" });
    expect(callsOf(TRANSCRIPT_MEDIA_PIN_COMMAND)).toEqual([
      { ...pin, path: "shot.png", containerId: "abc", thumbnail: true },
    ]);
    expect(callsOf("read_container_file_base64")).toEqual([
      { containerId: "abc", filePath: "shot.png" },
    ]);
  });
});
