import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { invoke } from "@/lib/native/backend";
import { resetTranscriptArtifactCapabilities } from "@/hooks/useTranscriptArtifactCapabilities";
import { RichTranscriptScopeContext, type RichTranscriptScope } from "@/lib/chat/rich-identity";
import { clearImagePreviewCache } from "@/lib/chat/image-preview-cache";
import { clearMediaResolverInflight } from "@/lib/chat/rich-markdown/media-resolver";
import { parseBackendId } from "@orkestrator/protocol/federation";
import { cleanupNodeScopes, FakeNodeClient, renderInNodeScope } from "@/test/render-in-node-scope";
import { FilePreview } from "./FilePreview";

const invokeMock = invoke as unknown as ReturnType<typeof mock>;
const CONTENT_ORIGIN = "https://artifacts.example-usercontent.net";
const STREAM_URL = `${CONTENT_ORIGIN}/m/${"A".repeat(43)}`;
const MP4_HEADER_BASE64 = btoa("\u0000\u0000\u0000\u0018ftypmp42");
const SCOPE: RichTranscriptScope = {
  backendId: "backend-1",
  environmentId: "env-1",
  logicalSessionKey: "session-1",
  generation: "g1",
};

const realCreateObjectURL = URL.createObjectURL;
const realRevokeObjectURL = URL.revokeObjectURL;
const realPause = HTMLMediaElement.prototype.pause;
const pause = mock(() => {});

type Handler = (args: Record<string, unknown>) => Promise<unknown>;
let handlers: Record<string, Handler>;

function calls(command: string): Array<Record<string, unknown>> {
  return invokeMock.mock.calls
    .filter(([name]) => name === command)
    .map(([, args]) => (args ?? {}) as Record<string, unknown>);
}

function structured(code: string, message: string): Error {
  return new Error(JSON.stringify({ code, message, retryClass: "never" }));
}

function capabilities(contentOrigin: string | null) {
  return {
    backendId: "backend-1",
    authoring: true,
    previewRenderer: { available: true, isolation: "process" },
    liveInteractive: contentOrigin !== null,
    contentOrigin,
    rolloutFlags: { richMarkdown: true, artifactPublication: true, liveInteractive: true },
  };
}

function setBackend(
  overrides: Record<string, Handler> = {},
  contentOrigin: string | null = CONTENT_ORIGIN,
) {
  handlers = {
    transcript_artifact_capabilities: async () => capabilities(contentOrigin),
    transcript_media_open_stream: async () => ({
      url: STREAM_URL,
      mimeType: "video/mp4",
      byteLength: 64 * 1024 * 1024,
      expiresAt: new Date(Date.now() + 900_000).toISOString(),
      streamId: "stream-1",
    }),
    transcript_media_close_stream: async () => null,
    read_file_base64: async () => MP4_HEADER_BASE64,
    ...overrides,
  };
}

async function openPreview(
  reference: { path: string; containerId?: string },
  name: string,
  scope: RichTranscriptScope = SCOPE,
) {
  const view = render(
    <RichTranscriptScopeContext value={scope}>
      <FilePreview reference={reference} name={name} />
    </RichTranscriptScopeContext>,
  );
  fireEvent.click(screen.getByRole("button", { name: new RegExp(`^Preview file: ${name}`) }));
  // The capability snapshot loads once per connection, when a viewer needs it.
  await waitFor(() => expect(calls("transcript_artifact_capabilities").length).toBeGreaterThan(0));
  await act(async () => {});
  return view;
}

beforeEach(() => {
  resetTranscriptArtifactCapabilities();
  setBackend();
  invokeMock.mockReset();
  invokeMock.mockImplementation((command: string, args?: Record<string, unknown>) =>
    handlers[command] ? handlers[command]!(args ?? {}) : Promise.resolve(),
  );
  (URL as unknown as { createObjectURL: unknown }).createObjectURL = () => "blob:media-test";
  (URL as unknown as { revokeObjectURL: unknown }).revokeObjectURL = () => {};
  pause.mockClear();
  HTMLMediaElement.prototype.pause = pause;
});

afterEach(() => {
  cleanup();
  clearImagePreviewCache();
  clearMediaResolverInflight();
  resetTranscriptArtifactCapabilities();
  invokeMock.mockReset();
  invokeMock.mockImplementation(() => Promise.resolve());
  (URL as unknown as { createObjectURL: unknown }).createObjectURL = realCreateObjectURL;
  (URL as unknown as { revokeObjectURL: unknown }).revokeObjectURL = realRevokeObjectURL;
  HTMLMediaElement.prototype.pause = realPause;
});

describe("streamed file preview media", () => {
  test("streams a large video only after Load video and revokes it when the viewer closes", async () => {
    const view = await openPreview({ path: "/workspace-storage/big.mp4" }, "big.mp4");
    expect(screen.getByText(/not loaded until you choose Load video/)).toBeTruthy();
    await act(async () => {});
    expect(calls("transcript_media_open_stream")).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "Load video" }));
    await waitFor(() => expect(document.querySelector("video")).toBeTruthy());
    expect(calls("transcript_media_open_stream")).toEqual([
      { environmentId: "env-1", path: "/workspace-storage/big.mp4" },
    ]);
    const video = document.querySelector("video")!;
    expect(video.getAttribute("src")).toBe(STREAM_URL);
    expect(video.getAttribute("data-media-source")).toBe("stream");
    expect(video.getAttribute("preload")).toBe("metadata");
    expect(video.hasAttribute("autoplay")).toBe(false);
    // Above the 8 MiB inline bound, yet playable: no base64 read, no refusal.
    expect(screen.getByRole("dialog").textContent).toContain("64.0 MiB");
    expect(screen.queryByText(/inline playback limit/) === null).toBe(true);
    expect(calls("read_file_base64")).toHaveLength(0);

    view.unmount();
    expect(pause).toHaveBeenCalled();
    await waitFor(() =>
      expect(calls("transcript_media_close_stream")).toEqual([{ streamId: "stream-1" }]),
    );
  });

  test("a container file streams by its workspace-relative path", async () => {
    setBackend({
      transcript_media_open_stream: async () => ({
        url: STREAM_URL,
        mimeType: "audio/ogg",
        byteLength: 1024,
        expiresAt: new Date(Date.now() + 900_000).toISOString(),
        streamId: "stream-2",
      }),
    });
    await openPreview({ path: "/workspace/out/voice.ogg", containerId: "c0ffee" }, "voice.ogg");
    fireEvent.click(screen.getByRole("button", { name: "Load audio" }));
    await waitFor(() => expect(document.querySelector("audio")).toBeTruthy());
    expect(calls("transcript_media_open_stream")).toEqual([
      { environmentId: "env-1", path: "out/voice.ogg", containerId: "c0ffee" },
    ]);
    expect(document.querySelector("audio")!.getAttribute("src")).toBe(STREAM_URL);
    // A small streamed asset can still be downloaded; bytes are read only on request.
    expect(screen.getByRole("button", { name: "Download original" })).toBeTruthy();
    expect(calls("read_container_file_base64")).toHaveLength(0);
  });

  test("a detached transcript streams a host path without an environment", async () => {
    await openPreview({ path: "/workspace-storage/big.mp4" }, "big.mp4", {
      ...SCOPE,
      environmentId: "detached",
    });
    fireEvent.click(screen.getByRole("button", { name: "Load video" }));
    await waitFor(() => expect(document.querySelector("video")).toBeTruthy());
    expect(calls("transcript_media_open_stream")).toEqual([{ path: "/workspace-storage/big.mp4" }]);
    expect(document.querySelector("video")!.getAttribute("src")).toBe(STREAM_URL);
    expect(calls("read_file_base64")).toHaveLength(0);
  });

  test("a backend that predates environment-less streams falls back to base64", async () => {
    setBackend({
      transcript_media_open_stream: async () => {
        throw structured("invalid_input", "environmentId is required");
      },
    });
    await openPreview({ path: "/workspace-storage/clip.mp4" }, "clip.mp4", {
      ...SCOPE,
      environmentId: "detached",
    });
    fireEvent.click(screen.getByRole("button", { name: "Load video" }));
    await waitFor(() => expect(document.querySelector("video")).toBeTruthy());
    expect(calls("read_file_base64")).toHaveLength(1);
    expect(document.querySelector("video")!.getAttribute("src")).toBe("blob:media-test");
  });

  test("a detached container file keeps the base64 path", async () => {
    await openPreview({ path: "/workspace/out/clip.mp4", containerId: "c0ffee" }, "clip.mp4", {
      ...SCOPE,
      environmentId: "detached",
    });
    fireEvent.click(screen.getByRole("button", { name: "Load video" }));
    await waitFor(() => expect(calls("read_container_file_base64")).toHaveLength(1));
    expect(calls("transcript_media_open_stream")).toHaveLength(0);
  });

  test("without a content origin the bounded base64 path is used and nothing is streamed", async () => {
    setBackend({}, null);
    await openPreview({ path: "/workspace-storage/clip.mp4" }, "clip.mp4");
    fireEvent.click(screen.getByRole("button", { name: "Load video" }));
    await waitFor(() => expect(document.querySelector("video")).toBeTruthy());
    expect(calls("transcript_media_open_stream")).toHaveLength(0);
    expect(calls("read_file_base64")).toHaveLength(1);
    expect(document.querySelector("video")!.getAttribute("src")).toBe("blob:media-test");
    expect(document.querySelector("video")!.getAttribute("data-media-source")).toBe("inline");
  });

  test("a backend that cannot open a stream falls back to the bounded base64 path", async () => {
    setBackend({
      transcript_media_open_stream: async () => {
        throw structured("renderer_unavailable", "The artifact content origin is unavailable");
      },
    });
    await openPreview({ path: "/workspace-storage/clip.mp4" }, "clip.mp4");
    fireEvent.click(screen.getByRole("button", { name: "Load video" }));
    await waitFor(() => expect(document.querySelector("video")).toBeTruthy());
    expect(calls("transcript_media_open_stream")).toHaveLength(1);
    expect(calls("read_file_base64")).toHaveLength(1);
    expect(document.querySelector("video")!.getAttribute("src")).toBe("blob:media-test");
  });

  test("an unreachable stream falls back before metadata and its capability is closed", async () => {
    await openPreview({ path: "/workspace-storage/clip.mp4" }, "clip.mp4");
    fireEvent.click(screen.getByRole("button", { name: "Load video" }));
    await waitFor(() =>
      expect(document.querySelector("video")?.getAttribute("src")).toBe(STREAM_URL),
    );
    fireEvent.error(document.querySelector("video")!);
    await waitFor(() =>
      expect(document.querySelector("video")?.getAttribute("src")).toBe("blob:media-test"),
    );
    expect(calls("read_file_base64")).toHaveLength(1);
    await waitFor(() =>
      expect(calls("transcript_media_close_stream")).toEqual([{ streamId: "stream-1" }]),
    );
  });

  test("playback that stops after metadata offers Load again with a fresh stream", async () => {
    await openPreview({ path: "/workspace-storage/clip.mp4" }, "clip.mp4");
    fireEvent.click(screen.getByRole("button", { name: "Load video" }));
    await waitFor(() => expect(document.querySelector("video")).toBeTruthy());
    const video = document.querySelector("video")!;
    fireEvent.loadedMetadata(video);
    fireEvent.error(video);
    expect(await screen.findByText(/Playback stopped/)).toBeTruthy();
    expect(calls("read_file_base64")).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Load again" }));
    await waitFor(() => expect(calls("transcript_media_open_stream")).toHaveLength(2));
    await waitFor(() => expect(document.querySelector("video")).toBeTruthy());
  });

  test.each([
    ["policy_denied", /Access to this file was denied/, "denied"],
    ["not_found", /The file is unavailable/, "unavailable"],
    ["package_size_exceeded", /larger than the backend's read limit/, "too-large"],
    ["unsupported_kind", /not a playable audio or video type/, "unsupported"],
  ])("a %s stream refusal is shown and not retried through base64", async (code, text, state) => {
    setBackend({
      transcript_media_open_stream: async () => {
        throw structured(code, "refused");
      },
    });
    await openPreview({ path: "/workspace-storage/clip.mp4" }, "clip.mp4");
    fireEvent.click(screen.getByRole("button", { name: "Load video" }));
    const status = await screen.findByText(text);
    expect(status.getAttribute("data-media-state")).toBe(state);
    expect(calls("read_file_base64")).toHaveLength(0);
    expect(document.querySelector("video") === null).toBe(true);
  });

  test.each([
    {
      source: "host",
      reference: { path: "/workspace-storage/clip.mp4" },
      message: "The file is outside the environment's workspace",
      target: { environmentId: "env-1", path: "/workspace-storage/clip.mp4" },
    },
    {
      source: "container",
      reference: { path: "/workspace/out/clip.mp4", containerId: "c0ffee" },
      message: "The file is outside the container workspace",
      target: { environmentId: "env-1", path: "out/clip.mp4", containerId: "c0ffee" },
    },
  ])(
    "a $source confinement refusal shows workspace copy without base64 fallback",
    async ({ reference, message, target }) => {
      setBackend({
        transcript_media_open_stream: async () => {
          throw structured("policy_denied", message);
        },
      });
      await openPreview(reference, "clip.mp4");
      fireEvent.click(screen.getByRole("button", { name: "Load video" }));
      const status = await screen.findByText(/The file is outside previewable workspace storage/);
      expect(status.getAttribute("data-media-state")).toBe("outside-workspace");
      expect(calls("transcript_media_open_stream")).toEqual([target]);
      expect(calls("read_file_base64")).toHaveLength(0);
      expect(calls("read_container_file_base64")).toHaveLength(0);
      expect(document.querySelector("video") === null).toBe(true);
      expect(screen.queryByRole("button", { name: "Load video" }) === null).toBe(true);
    },
  );

  test("bytes that sniff as a non-playable type are not played and the stream is closed", async () => {
    setBackend({
      transcript_media_open_stream: async () => ({
        url: STREAM_URL,
        mimeType: "image/png",
        byteLength: 2048,
        expiresAt: new Date(Date.now() + 900_000).toISOString(),
        streamId: "stream-3",
      }),
    });
    await openPreview({ path: "/workspace-storage/clip.mp4" }, "clip.mp4");
    fireEvent.click(screen.getByRole("button", { name: "Load video" }));
    expect(await screen.findByText(/contents do not match its Video type/)).toBeTruthy();
    expect(document.querySelector("video") === null).toBe(true);
    await waitFor(() =>
      expect(calls("transcript_media_close_stream")).toEqual([{ streamId: "stream-3" }]),
    );
  });
});

describe("video streams reach the player through the command gateway", () => {
  const happyDOM = (window as unknown as { happyDOM: { setURL(url: string): void } }).happyDOM;
  const originalHref = window.location.href;
  const LOOPBACK_ORIGIN = "http://127.0.0.1:9999";
  const LOOPBACK_STREAM = `${LOOPBACK_ORIGIN}/m/${"A".repeat(43)}`;
  const ALIAS = "R".repeat(43);

  function loopbackStream(url = LOOPBACK_STREAM, mimeType = "video/mp4") {
    return async () => ({
      url,
      mimeType,
      byteLength: 64 * 1024 * 1024,
      expiresAt: new Date(Date.now() + 900_000).toISOString(),
      streamId: "stream-loop",
    });
  }

  beforeEach(() => happyDOM.setURL("http://100.64.0.5:8080/"));
  afterEach(() => {
    cleanupNodeScopes();
    happyDOM.setURL(originalHref);
  });

  test("a remote page streams a loopback-origin video through the gateway media route", async () => {
    setBackend({ transcript_media_open_stream: loopbackStream() }, LOOPBACK_ORIGIN);
    await openPreview({ path: "/workspace-storage/big.mp4" }, "big.mp4");
    fireEvent.click(screen.getByRole("button", { name: "Load video" }));
    await waitFor(() => expect(document.querySelector("video")).toBeTruthy());
    expect(document.querySelector("video")!.getAttribute("src")).toBe(
      `http://100.64.0.5:8080/__orkestrator/media/${"A".repeat(43)}`,
    );
    expect(calls("read_file_base64")).toHaveLength(0);
  });

  test("audio from an unreachable loopback origin keeps the bounded base64 path", async () => {
    setBackend({}, LOOPBACK_ORIGIN);
    await openPreview({ path: "/workspace-storage/voice.ogg" }, "voice.ogg");
    fireEvent.click(screen.getByRole("button", { name: "Load audio" }));
    await waitFor(() => expect(calls("read_file_base64")).toHaveLength(1));
    expect(calls("transcript_media_open_stream")).toHaveLength(0);
  });

  test("a stream URL the gateway cannot carry is closed and never played", async () => {
    setBackend(
      { transcript_media_open_stream: loopbackStream(`${LOOPBACK_ORIGIN}/private`) },
      LOOPBACK_ORIGIN,
    );
    await openPreview({ path: "/workspace-storage/big.mp4" }, "big.mp4");
    fireEvent.click(screen.getByRole("button", { name: "Load video" }));
    await waitFor(() =>
      expect(calls("transcript_media_close_stream")).toEqual([{ streamId: "stream-loop" }]),
    );
    await act(async () => {});
    expect(document.querySelector(`video[src^="${LOOPBACK_ORIGIN}"]`) === null).toBe(true);
    expect(calls("transcript_media_close_stream")).toHaveLength(1);
  });

  function leafClient() {
    return new FakeNodeClient({ nodeId: parseBackendId("bk_leaf") })
      .respond("transcript_artifact_capabilities", () => capabilities(LOOPBACK_ORIGIN))
      .respond("transcript_media_open_stream", loopbackStream())
      .respond("transcript_media_close_stream", (args: Readonly<Record<string, unknown>>) => {
        leafClosed.push(String(args.streamId));
        return null;
      });
  }
  let leafClosed: string[] = [];

  async function openLeafPreview(client: FakeNodeClient) {
    leafClosed = [];
    const view = renderInNodeScope(
      <RichTranscriptScopeContext value={SCOPE}>
        <FilePreview reference={{ path: "/workspace-storage/big.mp4" }} name="big.mp4" />
      </RichTranscriptScopeContext>,
      { client, role: "leaf" },
    );
    fireEvent.click(screen.getByRole("button", { name: /^Preview file: big.mp4/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Load video" }));
    return view;
  }

  test("a leaf transcript video plays through a command-origin relay alias", async () => {
    handlers.open_node_media_relay = async () => ALIAS;
    await openLeafPreview(leafClient());
    await waitFor(() =>
      expect(document.querySelector("video")?.getAttribute("src")).toBe(
        `http://100.64.0.5:8080/__orkestrator/media-relay/${ALIAS}`,
      ),
    );
    expect(calls("open_node_media_relay")).toEqual([
      { nodeId: "bk_leaf", path: `/m/${"A".repeat(43)}` },
    ]);
  });

  test("closing the viewer during the alias exchange closes the leaf stream", async () => {
    let finish!: (alias: string) => void;
    handlers.open_node_media_relay = () => new Promise<string>((done) => (finish = done));
    const view = await openLeafPreview(leafClient());
    await waitFor(() => expect(calls("open_node_media_relay")).toHaveLength(1));
    view.unmount();
    finish(ALIAS);
    await waitFor(() => expect(leafClosed).toEqual(["stream-loop"]));
  });

  test("a failed alias exchange closes the leaf stream once", async () => {
    handlers.open_node_media_relay = async () => {
      throw new Error("Node media unavailable");
    };
    await openLeafPreview(leafClient());
    await waitFor(() => expect(leafClosed).toEqual(["stream-loop"]));
    await act(async () => {});
    expect(leafClosed).toEqual(["stream-loop"]);
    expect(document.querySelector(`video[src^="${LOOPBACK_ORIGIN}"]`) === null).toBe(true);
  });
});
