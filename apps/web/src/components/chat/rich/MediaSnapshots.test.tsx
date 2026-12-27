/**
 * Transcript images keep the version their message first showed: inside a
 * message a local image is read through `transcript_media_pin` and that copy
 * is cached; outside one, a file is read again on every mount so it is never
 * shown stale. Images that may not match their message say so.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useCallback, useState, type ComponentProps, type ReactNode } from "react";
import {
  IMAGE_THUMBNAIL_FAILURES,
  TRANSCRIPT_MEDIA_PIN_COMMAND,
} from "@orkestrator/protocol/transcript-media-pins";
import { coordinatorRuntimeId } from "@orkestrator/protocol/coordinator";
import { invoke } from "@/lib/native/backend";
import { cleanupNodeScopes, FakeNodeClient, renderInNodeScope } from "@/test/render-in-node-scope";
import { clearImagePreviewCache, readImagePreviewCache } from "@/lib/chat/image-preview-cache";
import { mediaSnapshotNote } from "@/lib/chat/media-snapshot";
import { RichMessageContext, RichTranscriptScopeContext } from "@/lib/chat/rich-identity";
import {
  clearMediaResolverInflight,
  setThumbnailBusyRetryDelaysForTesting,
} from "@/lib/chat/rich-markdown/media-resolver";
import { cachedToolDetails, ToolDetailLoaderContext } from "@/components/chat/NativeMessage.shared";
import { mediaCacheKey } from "@/lib/chat/rich-markdown/media-resolver";
import { toPipelineTranscriptRows } from "@/components/build-pipeline/pipeline-transcript";
import { ImagePart } from "@/components/chat/NativeMessage.notice-parts";
import { FilePart } from "@/components/chat/NativeMessage.file-parts";
import { setDataSavingChosen } from "@/lib/link-quality";
import { MarkdownImage } from "./MediaBlock";

const invokeMock = invoke as unknown as ReturnType<typeof mock>;
type ImagePartProps = ComponentProps<typeof ImagePart>;
const SHOT = "/worktrees/app/output/1-top.png";
const SCOPE = {
  backendId: "backend-1",
  environmentId: "env-1",
  logicalSessionKey: "tab-1",
  generation: "g1",
};
const MESSAGE_AT = "2026-10-29T10:00:00.000Z";

type ObserverGlobal = { IntersectionObserver?: unknown };
const realIntersectionObserver = (globalThis as ObserverGlobal).IntersectionObserver;

/** Distinct, valid PNG headers so each version decodes as an image. */
function png(width: number): string {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(bytes.buffer).setUint32(16, width);
  new DataView(bytes.buffer).setUint32(20, 10);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function pinResponse(dataBase64: string, extra: Record<string, unknown> = {}) {
  return {
    status: "pinned",
    capturedAt: "2026-10-29T10:00:01.000Z",
    fileModifiedAt: "2026-10-29T09:59:00.000Z",
    sha256: "0".repeat(64),
    byteLength: dataBase64.length,
    dataBase64,
    ...extra,
  };
}

function calls(command: string): unknown[][] {
  return invokeMock.mock.calls.filter(([name]) => name === command);
}

function InMessage({ messageId = "m1", children }: { messageId?: string; children: ReactNode }) {
  return (
    <RichTranscriptScopeContext.Provider value={SCOPE}>
      <RichMessageContext.Provider value={{ messageId, role: "assistant", createdAt: MESSAGE_AT }}>
        {children}
      </RichMessageContext.Provider>
    </RichTranscriptScopeContext.Provider>
  );
}

function imageSource(): string | null {
  return document.querySelector("img")?.getAttribute("src") ?? null;
}

beforeEach(() => {
  invokeMock.mockReset();
  invokeMock.mockImplementation(() => Promise.resolve());
  delete (globalThis as ObserverGlobal).IntersectionObserver;
});

afterEach(() => {
  cleanupNodeScopes();
  cleanup();
  clearImagePreviewCache();
  clearMediaResolverInflight();
  invokeMock.mockReset();
  invokeMock.mockImplementation(() => Promise.resolve());
  (globalThis as ObserverGlobal).IntersectionObserver = realIntersectionObserver;
});

describe("pinned transcript images", () => {
  test("a pipeline image tool read names the original stored row even after display splitting", async () => {
    const rows = toPipelineTranscriptRows(
      [
        { id: "prompt", role: "user", content: "fixture" },
        {
          id: "original",
          role: "assistant",
          parts: [
            { type: "text", content: "Preview" },
            {
              type: "image",
              imageSource: "viewed",
              filename: "/tmp/m.png",
              fileUrl: "file:///tmp/m.png",
              content: "m.png",
            },
          ],
        },
      ],
      "codex",
      MESSAGE_AT,
    );
    const block = rows.at(-1)!;
    expect(block.id).toBe("original:text-block:1");
    const part = block.parts[0]!;
    if (part.type !== "image") throw new Error("Expected an image");
    invokeMock.mockImplementation((name: string) =>
      Promise.resolve(name === TRANSCRIPT_MEDIA_PIN_COMMAND ? pinResponse(png(90)) : undefined),
    );
    render(
      <InMessage messageId={block.id}>
        <ImagePart part={part} />
      </InMessage>,
    );
    await waitFor(() => expect(imageSource()).toBe(`data:image/png;base64,${png(90)}`));
    expect(calls(TRANSCRIPT_MEDIA_PIN_COMMAND)).toEqual([
      [
        TRANSCRIPT_MEDIA_PIN_COMMAND,
        {
          environmentId: "env-1",
          logicalSessionKey: "tab-1",
          // The display block keeps its own workspace pin identity.
          messageId: "original:text-block:1",
          path: "/tmp/m.png",
          thumbnail: true,
          pipelineImage: { messageId: "original", messageIndex: 1, partIndex: 1 },
        },
      ],
    ]);
    expect(calls("read_file_base64")).toEqual([]);
  });

  /** The image part of a one-row pipeline transcript viewing `filename`. */
  function pipelineImagePart(filename: string) {
    const rows = toPipelineTranscriptRows(
      [
        { id: "prompt", role: "user", content: "fixture" },
        {
          id: "original",
          role: "assistant",
          parts: [
            {
              type: "image",
              imageSource: "viewed",
              filename,
              // As Codex and Cursor report it: the raw path after `file://`.
              fileUrl: `file://${filename}`,
              content: "chart",
            },
          ],
        },
      ],
      "codex",
      MESSAGE_AT,
    );
    const row = rows.at(-1)!;
    const part = row.parts[0]!;
    if (part.type !== "image") throw new Error("Expected an image");
    return { id: row.id, part };
  }

  test.each(["/tmp/chart#2.png", "/tmp/a%20b?.png"])(
    "a pipeline image read keeps the provider's literal file name %s",
    async (filename) => {
      const { id, part } = pipelineImagePart(filename);
      invokeMock.mockImplementation((name: string) =>
        Promise.resolve(name === TRANSCRIPT_MEDIA_PIN_COMMAND ? pinResponse(png(91)) : undefined),
      );
      render(
        <InMessage messageId={id}>
          <ImagePart part={part} />
        </InMessage>,
      );
      await waitFor(() => expect(imageSource()).toBe(`data:image/png;base64,${png(91)}`));
      expect(calls(TRANSCRIPT_MEDIA_PIN_COMMAND)).toEqual([
        [
          TRANSCRIPT_MEDIA_PIN_COMMAND,
          {
            environmentId: "env-1",
            logicalSessionKey: "tab-1",
            messageId: id,
            path: filename,
            thumbnail: true,
            pipelineImage: { messageId: "original", messageIndex: 1, partIndex: 0 },
          },
        ],
      ]);
    },
  );

  test("a remote pipeline requests the tile and the selected original from its own node", async () => {
    const client = new FakeNodeClient({
      domains: { transcripts: { min: 1, max: 1 } },
      invoke: {
        [TRANSCRIPT_MEDIA_PIN_COMMAND]: (args: Record<string, unknown>) =>
          args.thumbnail ? pinResponse(png(60), { thumbnail: true }) : pinResponse(png(1000)),
      },
    });
    const { id, part } = pipelineImagePart("/tmp/remote.png");
    renderInNodeScope(
      <InMessage messageId={id}>
        <ImagePart part={part} />
      </InMessage>,
      { client, role: "leaf" },
    );
    const tile = await screen.findByAltText("Thumbnail: /tmp/remote.png");
    expect(tile.getAttribute("src")).toBe(`data:image/webp;base64,${png(60)}`);
    const reads = () => client.calls(TRANSCRIPT_MEDIA_PIN_COMMAND);
    expect(reads()).toHaveLength(1);
    expect(reads()[0]).toMatchObject({
      envelope: { domain: "transcripts", version: 1 },
      args: { thumbnail: true, path: "/tmp/remote.png" },
    });
    fireEvent.click(screen.getByRole("button"));
    const original = await screen.findByAltText("/tmp/remote.png");
    expect(original.getAttribute("src")).toBe(`data:image/png;base64,${png(1000)}`);
    expect(reads()).toHaveLength(2);
    expect(reads()[0]!.args).toEqual({ ...reads()[1]!.args, thumbnail: true });
    expect(reads()[1]!.args.thumbnail).toBeUndefined();
    expect(calls(TRANSCRIPT_MEDIA_PIN_COMMAND)).toHaveLength(0);
  });

  test("tiles and originals stay separate across remounts and gallery navigation", async () => {
    const tile = `data:image/webp;base64,${png(60)}`;
    const full = `data:image/png;base64,${png(1000)}`;
    invokeMock.mockImplementation(async (_name: string, args: { thumbnail?: boolean }) =>
      args.thumbnail ? pinResponse(png(60), { thumbnail: true }) : pinResponse(png(1000)),
    );
    const view = () => (
      <InMessage>
        <FilePart path={SHOT} eagerPreview />
        <FilePart path="/worktrees/app/next.png" eagerPreview />
      </InMessage>
    );
    const first = render(view());
    await waitFor(() => expect(screen.getAllByRole("img")).toHaveLength(2));
    expect(calls(TRANSCRIPT_MEDIA_PIN_COMMAND).map((call) => call[1])).toEqual([
      expect.objectContaining({ path: SHOT, thumbnail: true }),
      expect.objectContaining({ path: "/worktrees/app/next.png", thumbnail: true }),
    ]);
    first.unmount();
    render(view());
    expect(imageSource()).toBe(tile);
    fireEvent.click(screen.getByRole("button", { name: "Open full image: 1-top.png" }));
    expect((await screen.findByAltText("1-top.png")).getAttribute("src")).toBe(full);
    expect(calls(TRANSCRIPT_MEDIA_PIN_COMMAND)).toHaveLength(3);
    fireEvent.click(screen.getByRole("button", { name: "Next image" }));
    expect((await screen.findByAltText("next.png")).getAttribute("src")).toBe(full);
    expect(
      calls(TRANSCRIPT_MEDIA_PIN_COMMAND)
        .slice(2)
        .map((call) => call[1]),
    ).toEqual([
      { environmentId: "env-1", logicalSessionKey: "tab-1", messageId: "m1", path: SHOT },
      {
        environmentId: "env-1",
        logicalSessionKey: "tab-1",
        messageId: "m1",
        path: "/worktrees/app/next.png",
      },
    ]);
    expect(screen.getByAltText("Thumbnail: next.png").getAttribute("src")).toBe(tile);
  });

  test("a backend that ignored the thumbnail hint transfers its pinned original only once", async () => {
    invokeMock.mockImplementation(async () => pinResponse(png(1000)));
    const view = (
      <InMessage>
        <FilePart path={SHOT} eagerPreview />
      </InMessage>
    );
    const first = render(view);
    await screen.findByAltText("Thumbnail: 1-top.png");
    first.unmount();
    render(view);
    await screen.findByAltText("Thumbnail: 1-top.png");
    fireEvent.click(screen.getByRole("button"));
    expect((await screen.findByAltText("1-top.png")).getAttribute("src")).toBe(
      `data:image/png;base64,${png(1000)}`,
    );
    expect(calls(TRANSCRIPT_MEDIA_PIN_COMMAND)).toHaveLength(1);
  });

  test("opening a pending tile fetches the original immediately and ignores late thumbnail bytes", async () => {
    const pending = Promise.withResolvers<ReturnType<typeof pinResponse>>();
    invokeMock.mockImplementation(async (_name: string, args: { thumbnail?: boolean }) =>
      args.thumbnail ? pending.promise : pinResponse(png(1000)),
    );
    const { id, part } = pipelineImagePart("/tmp/test.png");
    render(
      <InMessage messageId={id}>
        <ImagePart part={part} />
      </InMessage>,
    );
    await waitFor(() => expect(calls(TRANSCRIPT_MEDIA_PIN_COMMAND)).toHaveLength(1));
    fireEvent.click(screen.getByRole("button"));
    const original = await screen.findByAltText("/tmp/test.png");
    expect(original.getAttribute("src")).toBe(`data:image/png;base64,${png(1000)}`);
    expect(calls(TRANSCRIPT_MEDIA_PIN_COMMAND)[1]?.[1]).toMatchObject({
      pipelineImage: { messageId: "original", messageIndex: 1, partIndex: 0 },
    });
    await act(async () => pending.resolve(pinResponse(png(60), { thumbnail: true })));
    expect(original.getAttribute("src")).toBe(`data:image/png;base64,${png(1000)}`);
    expect(screen.getByAltText("Thumbnail: /tmp/test.png").getAttribute("src")).toBe(
      `data:image/webp;base64,${png(60)}`,
    );
  });

  test("a deferred thumbnail cannot enter the tool detail cache as an original", async () => {
    const detailRef = `thumbnail-detail-${crypto.randomUUID()}`;
    const load = mock(async (ref: string, thumbnail?: boolean) =>
      thumbnail
        ? { detailRef: ref, thumbnail: true, fileDataUrl: `data:image/webp;base64,${png(60)}` }
        : { detailRef: ref, fileDataUrl: `data:image/png;base64,${png(1000)}` },
    );
    render(
      <InMessage>
        <ToolDetailLoaderContext.Provider value={load}>
          <FilePart path="shot.png" detailRef={detailRef} eagerPreview />
        </ToolDetailLoaderContext.Provider>
      </InMessage>,
    );
    await screen.findByAltText("Thumbnail: shot.png");
    expect(load.mock.calls).toEqual([[detailRef, true]]);
    expect(cachedToolDetails(detailRef)).toBeUndefined();
    fireEvent.click(screen.getByRole("button"));
    expect((await screen.findByAltText("shot.png")).getAttribute("src")).toBe(
      `data:image/png;base64,${png(1000)}`,
    );
    expect(load.mock.calls).toEqual([[detailRef, true], [detailRef]]);
  });

  test("an unavailable pipeline image is not read again when the transcript is projected again", async () => {
    invokeMock.mockImplementation(() => Promise.reject(new Error("unavailable")));
    const first = pipelineImagePart("/tmp/gone.png");
    const view = render(
      <InMessage messageId={first.id}>
        <ImagePart part={first.part} />
      </InMessage>,
    );
    await screen.findByText("preview unavailable");
    expect(calls("read_file_base64")).toHaveLength(0);
    await waitFor(() => expect(screen.getByRole("button").getAttribute("aria-busy")).toBe("false"));
    expect(calls(TRANSCRIPT_MEDIA_PIN_COMMAND)).toHaveLength(1);
    // A streaming refresh rebuilds every row: a new, equivalent hint object.
    for (let refresh = 0; refresh < 3; refresh += 1) {
      const next = pipelineImagePart("/tmp/gone.png");
      expect(next.part.pipelineImageRow).not.toBe(first.part.pipelineImageRow);
      view.rerender(
        <InMessage messageId={next.id}>
          <ImagePart part={next.part} />
        </InMessage>,
      );
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
    }
    expect(calls(TRANSCRIPT_MEDIA_PIN_COMMAND)).toHaveLength(1);
    expect(calls("read_file_base64")).toHaveLength(0);
    // An explicit click still retries.
    await act(async () => {
      fireEvent.click(screen.getByRole("button"));
    });
    await waitFor(() => expect(calls(TRANSCRIPT_MEDIA_PIN_COMMAND)).toHaveLength(2));
    expect(await screen.findByText(/the image is unavailable/)).toBeTruthy();
  });

  test("a Markdown image in a message is read through its pin and cached by it", async () => {
    let onDisk = png(100);
    invokeMock.mockImplementation((command: string) =>
      command === TRANSCRIPT_MEDIA_PIN_COMMAND
        ? Promise.resolve(pinResponse(onDisk))
        : Promise.resolve(),
    );
    const first = render(
      <InMessage>
        <MarkdownImage src={SHOT} alt="First load" />
      </InMessage>,
    );
    await waitFor(() => expect(imageSource()).toBe(`data:image/png;base64,${png(100)}`));
    expect(calls(TRANSCRIPT_MEDIA_PIN_COMMAND)).toEqual([
      [
        TRANSCRIPT_MEDIA_PIN_COMMAND,
        { environmentId: "env-1", logicalSessionKey: "tab-1", messageId: "m1", path: SHOT },
      ],
    ]);
    expect(calls("read_file_base64")).toEqual([]);
    first.unmount();

    // The agent retakes the screenshot. Scrolling back to the first message
    // shows its saved copy without asking again.
    onDisk = png(200);
    render(
      <InMessage>
        <MarkdownImage src={SHOT} alt="First load" />
      </InMessage>,
    );
    await waitFor(() => expect(imageSource()).toBe(`data:image/png;base64,${png(100)}`));
    expect(calls(TRANSCRIPT_MEDIA_PIN_COMMAND)).toHaveLength(1);
  });

  test("two messages naming the same file each ask for their own pin", async () => {
    invokeMock.mockImplementation((command: string, args: { messageId?: string }) =>
      command === TRANSCRIPT_MEDIA_PIN_COMMAND
        ? Promise.resolve(pinResponse(args.messageId === "m1" ? png(100) : png(200)))
        : Promise.resolve(),
    );
    render(
      <>
        <InMessage messageId="m1">
          <MarkdownImage src={SHOT} alt="Round one" />
        </InMessage>
        <InMessage messageId="m2">
          <MarkdownImage src={SHOT} alt="Round two" />
        </InMessage>
      </>,
    );
    await waitFor(() => expect(document.querySelectorAll("img")).toHaveLength(2));
    const sources = [...document.querySelectorAll("img")].map((image) => image.getAttribute("src"));
    expect(sources).toEqual([
      `data:image/png;base64,${png(100)}`,
      `data:image/png;base64,${png(200)}`,
    ]);
  });

  test("on a slow link a Markdown image is a reduced copy until it is opened", async () => {
    invokeMock.mockImplementation((command: string, args: { thumbnail?: boolean }) =>
      command === TRANSCRIPT_MEDIA_PIN_COMMAND
        ? Promise.resolve(
            args.thumbnail ? pinResponse(png(60), { thumbnail: true }) : pinResponse(png(900)),
          )
        : Promise.resolve(),
    );
    const requested = () =>
      calls(TRANSCRIPT_MEDIA_PIN_COMMAND).map(
        ([, args]) => (args as { thumbnail?: boolean }).thumbnail === true,
      );
    setDataSavingChosen(true);
    try {
      render(
        <InMessage>
          <MarkdownImage src={SHOT} alt="Wide" />
          <MarkdownImage src="/worktrees/app/output/drawing.svg" alt="Drawing" />
        </InMessage>,
      );
      // The vector file is asked for as it is: it is never resized.
      await waitFor(() => expect(requested()).toEqual([true, false]));
      await waitFor(() => expect(imageSource()).toContain(png(60)));

      fireEvent.click(screen.getByRole("button", { name: /^Open image: Wide/ }));
      await waitFor(() => expect(requested()).toEqual([true, false, false]));
      await waitFor(() =>
        expect(
          [...document.querySelectorAll("[role=dialog] img")].map((image) =>
            image.getAttribute("src"),
          ),
        ).toContain(`data:image/png;base64,${png(900)}`),
      );
    } finally {
      setDataSavingChosen(false);
    }
  });

  test("outside a message a file is read again on every mount", async () => {
    let onDisk = png(100);
    invokeMock.mockImplementation((command: string) =>
      command === "read_file_base64" ? Promise.resolve(onDisk) : Promise.resolve(),
    );
    const first = render(<MarkdownImage src={SHOT} alt="Detached" />);
    await waitFor(() => expect(imageSource()).toBe(`data:image/png;base64,${png(100)}`));
    first.unmount();

    onDisk = png(200);
    render(<MarkdownImage src={SHOT} alt="Detached" />);
    await waitFor(() => expect(imageSource()).toBe(`data:image/png;base64,${png(200)}`));
    expect(calls(TRANSCRIPT_MEDIA_PIN_COMMAND)).toEqual([]);
    expect(calls("read_file_base64")).toHaveLength(2);
  });

  test("a failed pin falls back to a direct read and is not cached", async () => {
    invokeMock.mockImplementation((command: string) =>
      command === TRANSCRIPT_MEDIA_PIN_COMMAND
        ? Promise.reject(new Error(`Unknown command: ${TRANSCRIPT_MEDIA_PIN_COMMAND}`))
        : command === "read_file_base64"
          ? Promise.resolve(png(100))
          : Promise.resolve(),
    );
    const first = render(
      <InMessage>
        <MarkdownImage src={SHOT} alt="Older backend" />
      </InMessage>,
    );
    await waitFor(() => expect(imageSource()).toBe(`data:image/png;base64,${png(100)}`));
    first.unmount();
    render(
      <InMessage>
        <MarkdownImage src={SHOT} alt="Older backend" />
      </InMessage>,
    );
    await waitFor(() => expect(imageSource()).not.toBeNull());
    expect(calls("read_file_base64")).toHaveLength(2);
  });

  for (const kind of ["Markdown", "attachment"] as const) {
    test.each(["quota", "missing"] as const)(
      `${kind} live pins reread changed bytes after remount (%s)`,
      async (reason) => {
        let onDisk = png(100);
        invokeMock.mockImplementation((command: string) =>
          command === TRANSCRIPT_MEDIA_PIN_COMMAND
            ? Promise.resolve(pinResponse(onDisk, { status: "live", reason }))
            : Promise.resolve(),
        );
        const view = () => (
          <InMessage>
            {kind === "Markdown" ? (
              <MarkdownImage src={SHOT} alt="Live" />
            ) : (
              <FilePart path={SHOT} eagerPreview />
            )}
          </InMessage>
        );
        const first = render(view());
        await waitFor(() => expect(imageSource()).toBe(`data:image/png;base64,${png(100)}`));
        expect(screen.getByText("Current file")).toBeTruthy();
        expect(
          readImagePreviewCache(mediaCacheKey({ path: SHOT }, { ...SCOPE, messageId: "m1" })),
        ).toBeNull();
        first.unmount();
        onDisk = png(200);
        render(view());
        await waitFor(() => expect(imageSource()).toBe(`data:image/png;base64,${png(200)}`));
        expect(screen.getByText("Current file")).toBeTruthy();
        expect(calls(TRANSCRIPT_MEDIA_PIN_COMMAND)).toHaveLength(2);
      },
    );
  }

  test.each(["quota", "missing"] as const)(
    "live deferred details bypass both browser caches (%s)",
    async (reason) => {
      const detailRef = `live-detail-${reason}`;
      let onDisk = png(100);
      const load = mock(async () => ({
        detailRef,
        fileDataUrl: `data:image/png;base64,${onDisk}`,
        fileSnapshot: { status: "live" as const, reason, capturedAt: MESSAGE_AT },
      }));
      const view = () => (
        <InMessage>
          <ToolDetailLoaderContext.Provider value={load}>
            <FilePart path="shot.png" detailRef={detailRef} eagerPreview />
          </ToolDetailLoaderContext.Provider>
        </InMessage>
      );
      const first = render(view());
      await waitFor(() => expect(imageSource()).toBe(`data:image/png;base64,${png(100)}`));
      expect(cachedToolDetails(detailRef)).toBeUndefined();
      expect(
        readImagePreviewCache(
          mediaCacheKey({ path: "shot.png", detailRef }, { ...SCOPE, messageId: "m1" }),
        ),
      ).toBeNull();
      first.unmount();
      onDisk = png(200);
      render(view());
      await waitFor(() => expect(imageSource()).toBe(`data:image/png;base64,${png(200)}`));
      expect(screen.getByText("Current file")).toBeTruthy();
      expect(load).toHaveBeenCalledTimes(2);
    },
  );

  test("labels a copy saved after the file changed", async () => {
    invokeMock.mockImplementation((command: string) =>
      command === TRANSCRIPT_MEDIA_PIN_COMMAND
        ? Promise.resolve(pinResponse(png(100), { fileModifiedAt: "2026-10-29T10:05:00.000Z" }))
        : Promise.resolve(),
    );
    const view = () => (
      <InMessage>
        <MarkdownImage src={SHOT} alt="Late" />
      </InMessage>
    );
    const first = render(view());
    await waitFor(() => expect(screen.getByText("Changed since")).toBeTruthy());
    expect(
      screen.getByRole("button", { name: /^Open image: Late\. The file changed after/ }),
    ).toBeTruthy();
    const explanation = screen.getByText("Changed since").getAttribute("title");
    expect(explanation).toContain("The file changed after this message");
    first.unmount();
    render(view());
    await waitFor(() =>
      expect(screen.getByText("Changed since").getAttribute("title")).toBe(explanation),
    );
    expect(calls(TRANSCRIPT_MEDIA_PIN_COMMAND)).toHaveLength(1);
  });

  function coordinatorMessage(path: string) {
    const scope = { ...SCOPE, environmentId: coordinatorRuntimeId("c1", "v1") };
    return (
      <RichTranscriptScopeContext.Provider value={scope}>
        <RichMessageContext.Provider
          value={{ messageId: "user-1", role: "user", createdAt: MESSAGE_AT }}
        >
          <FilePart path={path} filename="clipboard.png" eagerPreview />
        </RichMessageContext.Provider>
      </RichTranscriptScopeContext.Provider>
    );
  }

  test("a sent coordinator attachment shows its resized tile immediately and from the cache on remount", async () => {
    const path = "/app data/coordinator-attachments/c1/v1/staged.png";
    invokeMock.mockImplementation(async (command: string, args: { thumbnail?: boolean }) => {
      if (command !== TRANSCRIPT_MEDIA_PIN_COMMAND) throw new Error(`unexpected ${command}`);
      return args.thumbnail
        ? pinResponse(png(60), { thumbnail: true, fileModifiedAt: undefined })
        : pinResponse(png(1000), { fileModifiedAt: undefined });
    });
    const first = render(coordinatorMessage(path));
    await waitFor(() => expect(imageSource()).toBe(`data:image/webp;base64,${png(60)}`));
    first.unmount();
    render(coordinatorMessage(path));
    await waitFor(() => expect(imageSource()).toBe(`data:image/webp;base64,${png(60)}`));
    expect(screen.queryByText("Current file") === null).toBe(true);
    expect(screen.queryByText("Changed since") === null).toBe(true);
    // One tile pin for both mounts, and never the full file.
    expect(calls(TRANSCRIPT_MEDIA_PIN_COMMAND).map(([, args]) => args)).toEqual([
      {
        environmentId: coordinatorRuntimeId("c1", "v1"),
        logicalSessionKey: "tab-1",
        messageId: "user-1",
        path,
        thumbnail: true,
      },
    ]);
    expect(calls("read_file_base64")).toEqual([]);

    // Opening it shows the original, read once and pinned.
    fireEvent.click(screen.getByRole("button", { name: /clipboard\.png/ }));
    await waitFor(() =>
      expect(
        Array.from(document.querySelectorAll("img")).some(
          (image) => image.getAttribute("src") === `data:image/png;base64,${png(1000)}`,
        ),
      ).toBe(true),
    );
    expect(calls(TRANSCRIPT_MEDIA_PIN_COMMAND)).toHaveLength(2);
    expect(calls(TRANSCRIPT_MEDIA_PIN_COMMAND)[1]?.[1]).not.toHaveProperty("thumbnail");
    expect(calls("read_file_base64")).toEqual([]);
  });

  test("a sent coordinator attachment still shows on a node without coordinator pins", async () => {
    const path = "/app data/coordinator-attachments/c1/v1/staged.png";
    invokeMock.mockImplementation(async (command: string) => {
      if (command === "read_file_base64") return png(100);
      throw new Error("Environment not found");
    });
    const first = render(coordinatorMessage(path));
    await waitFor(() => expect(imageSource()).toBe(`data:image/png;base64,${png(100)}`));
    first.unmount();
    render(coordinatorMessage(path));
    await waitFor(() => expect(imageSource()).toBe(`data:image/png;base64,${png(100)}`));
    // A direct read is never cached, so each mount reads again.
    expect(calls(TRANSCRIPT_MEDIA_PIN_COMMAND)).toHaveLength(2);
    expect(calls("read_file_base64").map(([, args]) => args)).toEqual([
      { filePath: path },
      { filePath: path },
    ]);
  });

  test("an attachment thumbnail is pinned to its message and labels a live copy", async () => {
    invokeMock.mockImplementation((command: string) =>
      command === TRANSCRIPT_MEDIA_PIN_COMMAND
        ? Promise.resolve(pinResponse(png(100), { status: "live", reason: "quota" }))
        : Promise.resolve(),
    );
    render(
      <InMessage messageId="user-1">
        <FilePart path={SHOT} eagerPreview />
      </InMessage>,
    );
    await waitFor(() => expect(screen.getByText("Current file")).toBeTruthy());
    expect(calls(TRANSCRIPT_MEDIA_PIN_COMMAND)[0]?.[1]).toMatchObject({
      messageId: "user-1",
      path: SHOT,
    });
  });
  /** The synthesized Read preview's owner: it drops the row when the load fails. */
  function DroppingOwner({ part }: { part: ImagePartProps["part"] }) {
    const [dropped, setDropped] = useState(false);
    const drop = useCallback(() => setDropped(true), []);
    return dropped ? <span>row dropped</span> : <ImagePart part={part} onUnavailable={drop} />;
  }

  const full = (width = 1000) => `data:image/png;base64,${png(width)}`;
  const webp = (width = 60) => `data:image/webp;base64,${png(width)}`;
  type PinArgs = { thumbnail?: boolean; path?: string };

  test("a tile that fails after its original loaded keeps the viewer open and shows the original", async () => {
    const pending = Promise.withResolvers<never>();
    invokeMock.mockImplementation(async (_name: string, args: PinArgs) =>
      args.thumbnail ? pending.promise : pinResponse(png(1000)),
    );
    const { id, part } = pipelineImagePart("/tmp/late.png");
    render(
      <InMessage messageId={id}>
        <DroppingOwner part={part} />
      </InMessage>,
    );
    await waitFor(() => expect(calls(TRANSCRIPT_MEDIA_PIN_COMMAND)).toHaveLength(1));
    fireEvent.click(screen.getByRole("button"));
    expect((await screen.findByAltText("/tmp/late.png")).getAttribute("src")).toBe(full());
    await act(async () => pending.reject(new Error("Saved image storage could not be read")));
    expect(screen.queryByText("row dropped") === null).toBe(true);
    expect(screen.getByAltText("/tmp/late.png").getAttribute("src")).toBe(full());
    expect(screen.getByRole("button", { name: "Download original" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Close image preview" }));
    await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
    expect(screen.queryByText("row dropped") === null).toBe(true);
    expect(screen.getByAltText("Thumbnail: /tmp/late.png").getAttribute("src")).toBe(full());
  });

  test("a tile that fails while the viewer is open is dropped only once the viewer closes", async () => {
    const pending = Promise.withResolvers<never>();
    invokeMock.mockImplementation(async (_name: string, args: PinArgs) => {
      if (args.thumbnail) return pending.promise;
      throw new Error("gone");
    });
    const { id, part } = pipelineImagePart("/tmp/gone-too.png");
    render(
      <InMessage messageId={id}>
        <DroppingOwner part={part} />
      </InMessage>,
    );
    await waitFor(() => expect(calls(TRANSCRIPT_MEDIA_PIN_COMMAND)).toHaveLength(1));
    fireEvent.click(screen.getByRole("button"));
    await screen.findByText(/the image is unavailable/);
    await act(async () => pending.reject(new Error("gone")));
    expect(screen.queryByText("row dropped") === null).toBe(true);
    expect(screen.getByText(/the image is unavailable/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Close image preview" }));
    expect(await screen.findByText("row dropped")).toBeTruthy();
  });

  test.each(["lost saved copy", "failed pin and direct read"] as const)(
    "a pinned tile whose original comes from elsewhere (%s) is labelled in the viewer",
    async (variant) => {
      invokeMock.mockImplementation(async (name: string, args: PinArgs) => {
        if (name === "read_file_base64") return png(2000);
        if (name !== TRANSCRIPT_MEDIA_PIN_COMMAND) return undefined;
        if (args.thumbnail) return pinResponse(png(60), { thumbnail: true });
        if (variant === "lost saved copy") {
          return pinResponse(png(2000), { status: "live", reason: "missing" });
        }
        throw new Error("Saved image storage could not be read");
      });
      render(
        <InMessage>
          <FilePart path={SHOT} eagerPreview />
          <FilePart path="/worktrees/app/next.png" eagerPreview />
        </InMessage>,
      );
      await waitFor(() => expect(screen.getAllByRole("img")).toHaveLength(2));
      fireEvent.click(screen.getByRole("button", { name: "Open full image: 1-top.png" }));
      expect((await screen.findByAltText("1-top.png")).getAttribute("src")).toBe(full(2000));
      expect(screen.getByRole("note").textContent).toContain("no longer available");
      expect(screen.getByRole("button", { name: "Download current file" })).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Download original" }) === null).toBe(true);
      fireEvent.click(screen.getByRole("button", { name: "Next image" }));
      expect((await screen.findByAltText("next.png")).getAttribute("src")).toBe(full(2000));
      expect(screen.getByRole("note").textContent).toContain("may differ from the preview");
    },
  );

  test("a pinned original that matches its tile opens without a caveat", async () => {
    invokeMock.mockImplementation(async (_name: string, args: PinArgs) =>
      args.thumbnail ? pinResponse(png(60), { thumbnail: true }) : pinResponse(png(1000)),
    );
    render(
      <InMessage>
        <FilePart path={SHOT} eagerPreview />
      </InMessage>,
    );
    await screen.findByAltText("Thumbnail: 1-top.png");
    fireEvent.click(screen.getByRole("button"));
    expect((await screen.findByAltText("1-top.png")).getAttribute("src")).toBe(full());
    expect(screen.queryByRole("note") === null).toBe(true);
    expect(screen.getByRole("button", { name: "Download original" })).toBeTruthy();
  });

  test.each([false, true])(
    "a reused part that turns from a deferred tile into an inline original opens that original (tile pending: %p)",
    async (pendingTile) => {
      const detailRef = `reused-${crypto.randomUUID()}`;
      const tile = Promise.withResolvers<{
        detailRef: string;
        thumbnail: true;
        fileDataUrl: string;
      }>();
      if (!pendingTile) tile.resolve({ detailRef, thumbnail: true, fileDataUrl: webp() });
      const load = mock(async (ref: string, thumbnail?: boolean) =>
        thumbnail ? tile.promise : { detailRef: ref, fileDataUrl: full() },
      );
      const inline = full(500);
      const view = (fileUrl?: string) => (
        <InMessage>
          <ToolDetailLoaderContext.Provider value={load}>
            <FilePart path="shot.png" detailRef={detailRef} fileUrl={fileUrl} eagerPreview />
          </ToolDetailLoaderContext.Provider>
        </InMessage>
      );
      const { rerender } = render(view());
      if (pendingTile) await waitFor(() => expect(load.mock.calls).toHaveLength(1));
      else {
        await waitFor(() =>
          expect(screen.getByAltText("Thumbnail: shot.png").getAttribute("src")).toBe(webp()),
        );
      }
      rerender(view(inline));
      await waitFor(() =>
        expect(screen.getByAltText("Thumbnail: shot.png").getAttribute("src")).toBe(inline),
      );
      if (pendingTile) {
        await act(async () => tile.resolve({ detailRef, thumbnail: true, fileDataUrl: webp() }));
        expect(screen.getByAltText("Thumbnail: shot.png").getAttribute("src")).toBe(inline);
      }
      fireEvent.click(screen.getByRole("button"));
      expect((await screen.findByAltText("shot.png")).getAttribute("src")).toBe(inline);
      expect(screen.getByRole("button", { name: "Download original" })).toBeTruthy();
      expect(load.mock.calls).toEqual([[detailRef, true]]);
    },
  );

  describe("thumbnail failures", () => {
    let savedDelays: readonly number[] = [];
    beforeEach(() => {
      savedDelays = setThumbnailBusyRetryDelaysForTesting([]);
    });
    afterEach(() => {
      setThumbnailBusyRetryDelaysForTesting(savedDelays);
    });

    test("a busy node leaves a synthesized preview in place, and a remount asks again", async () => {
      let busy = true;
      invokeMock.mockImplementation(async (_name: string, args: PinArgs) => {
        if (busy) throw new Error(IMAGE_THUMBNAIL_FAILURES.busy);
        return args.thumbnail ? pinResponse(png(60), { thumbnail: true }) : pinResponse(png(1000));
      });
      const { id, part } = pipelineImagePart("/tmp/busy.png");
      const view = () => (
        <InMessage messageId={id}>
          <DroppingOwner part={part} />
        </InMessage>
      );
      const first = render(view());
      await waitFor(() => expect(calls(TRANSCRIPT_MEDIA_PIN_COMMAND)).toHaveLength(1));
      await waitFor(() =>
        expect(screen.getByRole("button").getAttribute("aria-busy")).toBe("false"),
      );
      expect(screen.queryByText("row dropped") === null).toBe(true);
      first.unmount();
      busy = false;
      render(view());
      expect((await screen.findByAltText("Thumbnail: /tmp/busy.png")).getAttribute("src")).toBe(
        webp(),
      );
      expect(calls(TRANSCRIPT_MEDIA_PIN_COMMAND)).toHaveLength(2);
    });

    test("a busy node's tile is asked again when it is clicked", async () => {
      let busy = true;
      invokeMock.mockImplementation(async (_name: string, args: PinArgs) => {
        if (busy && args.thumbnail) throw new Error(IMAGE_THUMBNAIL_FAILURES.busy);
        return args.thumbnail ? pinResponse(png(60), { thumbnail: true }) : pinResponse(png(1000));
      });
      render(
        <InMessage>
          <FilePart path={SHOT} eagerPreview />
        </InMessage>,
      );
      await screen.findByText("preview unavailable");
      busy = false;
      fireEvent.click(screen.getByRole("button"));
      expect((await screen.findByAltText("1-top.png")).getAttribute("src")).toBe(full());
      await waitFor(() =>
        expect(screen.getByAltText("Thumbnail: 1-top.png").getAttribute("src")).toBe(webp()),
      );
    });

    test("an image the node could not convert shows its original", async () => {
      invokeMock.mockImplementation(async (_name: string, args: PinArgs) => {
        if (args.thumbnail) throw new Error(IMAGE_THUMBNAIL_FAILURES.unavailable);
        return pinResponse(png(1000));
      });
      const { id, part } = pipelineImagePart("/tmp/odd.png");
      render(
        <InMessage messageId={id}>
          <DroppingOwner part={part} />
        </InMessage>,
      );
      expect((await screen.findByAltText("Thumbnail: /tmp/odd.png")).getAttribute("src")).toBe(
        full(),
      );
      expect(
        calls(TRANSCRIPT_MEDIA_PIN_COMMAND).map((call) => (call[1] as PinArgs).thumbnail),
      ).toEqual([true, undefined]);
    });

    test("an unsupported source still fails closed", async () => {
      invokeMock.mockRejectedValue(new Error(IMAGE_THUMBNAIL_FAILURES.unsupported));
      const { id, part } = pipelineImagePart("/tmp/disguised.png");
      render(
        <InMessage messageId={id}>
          <DroppingOwner part={part} />
        </InMessage>,
      );
      expect(await screen.findByText("row dropped")).toBeTruthy();
      expect(calls(TRANSCRIPT_MEDIA_PIN_COMMAND)).toHaveLength(1);
      expect(calls("read_file_base64")).toHaveLength(0);
    });

    test("an image above the decode ceiling says so on the tile and in the viewer", async () => {
      invokeMock.mockRejectedValue(new Error(IMAGE_THUMBNAIL_FAILURES.tooLarge));
      render(
        <InMessage>
          <FilePart path={SHOT} eagerPreview />
        </InMessage>,
      );
      expect(await screen.findByText("image too large to preview")).toBeTruthy();
      fireEvent.click(screen.getByRole("button"));
      expect(await screen.findByText(/the image is too large to preview/)).toBeTruthy();
      // The node already refused it: the original is not transferred.
      expect(calls(TRANSCRIPT_MEDIA_PIN_COMMAND)).toHaveLength(1);
    });

    test("an original above the decode ceiling says so in the viewer", async () => {
      invokeMock.mockImplementation(async (_name: string, args: PinArgs) =>
        args.thumbnail ? pinResponse(png(60), { thumbnail: true }) : pinResponse(png(5_000_000)),
      );
      render(
        <InMessage>
          <FilePart path={SHOT} eagerPreview />
        </InMessage>,
      );
      await screen.findByAltText("Thumbnail: 1-top.png");
      fireEvent.click(screen.getByRole("button"));
      expect(await screen.findByText(/the image is too large to preview/)).toBeTruthy();
    });
  });

  test.each([
    ["a vector path", { path: "/worktrees/app/icon.svg" }],
    ["a caption that hides a vector path", { path: "/worktrees/app/icon.svg", filename: "Image" }],
    [
      "an icon file URL",
      { path: "/worktrees/app/favicon", fileUrl: "file:///worktrees/app/favicon.ico" },
    ],
    ["a bitmap", { path: "/worktrees/app/shot.bmp" }],
    ["a TIFF", { path: "/worktrees/app/scan.tif" }],
  ])("%s keeps the browser's decoder and is never resized", async (_label, props) => {
    invokeMock.mockImplementation(async () => pinResponse(png(80)));
    render(
      <InMessage>
        <FilePart {...props} alwaysImage eagerPreview />
      </InMessage>,
    );
    await waitFor(() => expect(calls(TRANSCRIPT_MEDIA_PIN_COMMAND)).toHaveLength(1));
    expect((calls(TRANSCRIPT_MEDIA_PIN_COMMAND)[0]![1] as PinArgs).thumbnail).toBeUndefined();
  });

  test("inline data is shown as it is, never sent for a thumbnail", async () => {
    const inline = "data:image/png;base64,iVBORw0KGgo=";
    render(
      <InMessage>
        <FilePart path="shot.png" fileUrl={inline} eagerPreview />
      </InMessage>,
    );
    expect((await screen.findByAltText("Thumbnail: shot.png")).getAttribute("src")).toBe(inline);
    expect(calls(TRANSCRIPT_MEDIA_PIN_COMMAND)).toHaveLength(0);
  });

  test("a remote URL opens as it is, never sent for a thumbnail", async () => {
    const remote = "https://example.com/shot.png";
    render(
      <InMessage>
        <FilePart path="shot.png" fileUrl={remote} eagerPreview />
      </InMessage>,
    );
    fireEvent.click(screen.getByRole("button"));
    expect((await screen.findByAltText("shot.png")).getAttribute("src")).toBe(remote);
    expect(calls(TRANSCRIPT_MEDIA_PIN_COMMAND)).toHaveLength(0);
  });
});

describe("mediaSnapshotNote", () => {
  const pinned = { status: "pinned" as const, capturedAt: "2026-10-29T10:10:00.000Z" };

  test("says nothing for bytes that match their message", () => {
    expect(mediaSnapshotNote(undefined, MESSAGE_AT)).toBeNull();
    expect(mediaSnapshotNote(pinned, MESSAGE_AT)).toBeNull();
    expect(
      mediaSnapshotNote({ ...pinned, fileModifiedAt: "2026-10-29T09:00:00.000Z" }, MESSAGE_AT),
    ).toBeNull();
    // Within the clock slack.
    expect(
      mediaSnapshotNote({ ...pinned, fileModifiedAt: "2026-10-29T10:00:01.000Z" }, MESSAGE_AT),
    ).toBeNull();
    // No message clock: nothing to compare against.
    expect(
      mediaSnapshotNote({ ...pinned, fileModifiedAt: "2026-10-29T11:00:00.000Z" }, undefined),
    ).toBeNull();
  });

  test("flags a file changed after the message, and live bytes", () => {
    expect(
      mediaSnapshotNote({ ...pinned, fileModifiedAt: "2026-10-29T10:00:03.000Z" }, MESSAGE_AT)
        ?.kind,
    ).toBe("late");
    expect(mediaSnapshotNote({ ...pinned, status: "live", reason: "quota" }, MESSAGE_AT)).toEqual(
      expect.objectContaining({ kind: "live", text: "Current file" }),
    );
    expect(
      mediaSnapshotNote({ ...pinned, status: "live", reason: "missing" }, MESSAGE_AT)?.description,
    ).toContain("missing");
  });
});
